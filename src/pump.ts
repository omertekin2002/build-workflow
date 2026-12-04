import { existsSync, mkdirSync, readFileSync, rmdirSync, statSync } from "node:fs";
import { loadConfig, PATHS, type Config } from "./config";
import { pendingCounts, syncAnswers, urgentPending } from "./decisions";
import { comment, editLabels, ensureLabels, issueView, LABELS_VERSION, searchOpenIssues, type IssueRef } from "./github";
import { describe } from "./jobs";
import { syncLocalCheckout, type LocalSync } from "./localsync";
import { describeProjection, fetchQuota, projectWeek, type QuotaView } from "./quota";
import { allRepos } from "./repos";
import { reconcileRoadmaps } from "./roadmap";
import { selectLaunches, type Launch } from "./select";
import { reconcileUmbrellas } from "./stack";
import { log, memAvailableMb } from "./sh";
import { sweepThreadWorktrees } from "./threads";
import {
  ACTIVE, dayKey, ensureDirs, listJobs, loadState, newJobId, repoState, saveJob, saveState, writeJson,
  type Job, type RepoInfo, type State,
} from "./store";
import { removeWorkspace } from "./workspace";

export function readWebhook(): string | null {
  try {
    const url = readFileSync(PATHS.webhook, "utf8").trim();
    return url.startsWith("https://") ? url : null;
  } catch {
    return null;
  }
}

function acquireLock(): boolean {
  try {
    mkdirSync(PATHS.tickLock);
    return true;
  } catch {
    // A crashed tick can leave the lock behind; ticks never take 15 minutes.
    if (Date.now() - statSync(PATHS.tickLock).mtimeMs > 15 * 60_000) {
      rmdirSync(PATHS.tickLock);
      return acquireLock();
    }
    return false;
  }
}

export async function tick(opts: { dryRun?: boolean } = {}) {
  ensureDirs();
  if (!acquireLock()) return log("tick: another tick is running; skipping");
  try {
    // A worker that finishes mid-tick writes KICK; run another pass so its slot is refilled right away.
    for (let pass = 0; pass < 3; pass++) {
      const started = Date.now();
      await tickOnce(!!opts.dryRun);
      const kicked = existsSync(PATHS.kick) ? statSync(PATHS.kick).mtimeMs : 0;
      if (opts.dryRun || kicked < started) break;
    }
  } finally {
    rmdirSync(PATHS.tickLock);
  }
}

async function tickOnce(dryRun: boolean) {
  const cfg = loadConfig();
  const state = loadState();
  const now = Date.now();
  const status: Record<string, unknown> = { at: new Date(now).toISOString(), dryRun };
  const done = (decision: string) => {
    status.decision = decision;
    if (dryRun) console.log(JSON.stringify(status, null, 2));
    else {
      writeJson(PATHS.status, status);
      saveState(state);
    }
    log(`tick${dryRun ? " (dry run)" : ""}: ${decision}`);
  };

  if (!dryRun) {
    // Answers the owner wrote on decision issues on GitHub. Recorded even while paused (it only records),
    // and before selection, so the repo gets the next improvement turn.
    try {
      const got = syncAnswers(cfg, state);
      if (got.length) status.decisionsRecorded = got;
    } catch (e) {
      log(`decision sync failed: ${(e as Error).message}`);
    }
  }
  try {
    // Housekeeping, so it runs while paused too: remove finished workers' T3 worktrees.
    const swept = sweepThreadWorktrees(listJobs(), now, dryRun);
    if (swept.removed || swept.notes.length) {
      status.threadWorktrees = swept;
      if (!dryRun) {
        if (swept.removed) log(`thread worktrees: removed ${swept.removed}`);
        for (const n of swept.notes) log(`thread worktree ${n}`);
      }
    }
  } catch (e) {
    log(`thread worktree cleanup failed: ${(e as Error).message.split("\n")[0]}`);
  }
  if (existsSync(PATHS.paused) && !dryRun) return done("paused (agentctl resume to restart)");
  const webhook = readWebhook();
  if (!webhook && !dryRun) return done("not configured: no webhook URL in ~/.agent-workflow/secrets/webhook-url");
  if (!dryRun) reap(cfg, state, now);
  try {
    // Before the slot checks, so it runs while every worker is busy too.
    const fixed = reconcileUmbrellas(allRepos(cfg, state).filter((r) => r.eligible), cfg, dryRun);
    if (fixed.length) {
      status.umbrellas = fixed;
      if (!dryRun) for (const f of fixed) log(`umbrella: ${f}`);
    }
  } catch (e) {
    log(`umbrella check failed: ${(e as Error).message.split("\n")[0]}`);
  }
  try {
    // After the umbrella check, so issues it just closed show as done.
    const roadmaps = reconcileRoadmaps(allRepos(cfg, state).filter((r) => r.eligible).map((r) => r.slug), dryRun);
    if (roadmaps.length) {
      status.roadmaps = roadmaps;
      if (!dryRun) for (const r of roadmaps) log(`roadmap: ${r}`);
    }
  } catch (e) {
    log(`roadmap check failed: ${(e as Error).message.split("\n")[0]}`);
  }

  const jobs = listJobs();
  const active = jobs.filter((j) => ACTIVE.includes(j.status));
  const quota = await fetchQuota(cfg, now);
  const projection = projectWeek(quota, now);
  const mem = memAvailableMb();
  const limit = Math.min(cfg.maxWorkers, quota.maxWorkers);
  // Free memory is read once per tick, so don't start more workers than it can hold above the floor.
  const memSlots = Math.max(1, Math.floor((mem - cfg.minFreeMemMb) / (cfg.memPerWorkerMb ?? 500)));
  const slots = Math.min(limit - active.length, memSlots);
  Object.assign(status, { quota, projection: describeProjection(projection, quota.week?.budget), memMb: mem, limit, memSlots, slots, active: active.map(describe) });
  if (slots <= 0)
    return done(quota.state === "exhausted" ? `quota exhausted, waiting: ${quota.detail}` : cfg.maxWorkers <= 0 ? "maxWorkers is 0, so nothing launches" : "all worker slots busy");
  if (mem < cfg.minFreeMemMb) return done(`low memory: ${mem} MB free (< ${cfg.minFreeMemMb})`);

  const repos = allRepos(cfg, state).filter((r) => r.eligible);
  const search = (label: string): IssueRef[] => cfg.owners.flatMap((o) => searchOpenIssues(o, label));
  const ready = search("agent:ready");
  const improvements = search("agent:improvement");
  const stacked = search("agent:stacked");
  const pausedRepos = new Set(search("agent:paused").filter((i) => i.labels.includes("agent:vision")).map((i) => i.repo.toLowerCase()));
  const planBlocked = new Set<string>();
  const blockedRepos = new Set<string>();
  const synced = new Map<string, LocalSync>();
  const select = () =>
    selectLaunches({ cfg, now, slots, repos, jobs, ready, improvements, stacked, pausedRepos, planBlocked, blockedRepos, planAllowed: projection.planAllowed, answered: pendingCounts(), answeredUrgent: urgentPending(), state });

  // Pick launches, re-selecting whenever a candidate turns out to be unusable:
  //  - a plan whose repo's last filed improvement isn't stacked/closed yet (GitHub search can lag), or
  //  - a repo whose local checkout in ~/Desktop/Grind can't be brought in sync with origin.
  let sel = select();
  for (let i = 0; i < repos.length * 2 + 2; i++) {
    let retry = false;
    const plan = sel.launches.find((l) => l.mode === "plan");
    const last = plan && state.repos[plan.repo]?.lastPlanIssue;
    if (plan && last) {
      const v = issueView(plan.repo, last);
      if (v && v.state === "OPEN" && !v.labels.includes("agent:stacked")) {
        planBlocked.add(plan.repo.toLowerCase());
        retry = true;
      }
    }
    for (const l of retry ? [] : sel.launches) {
      const k = l.repo.toLowerCase();
      if (synced.has(k)) continue;
      // Local first: if the owner's checkout is ahead, push it; if behind, pull it. Dry runs only check.
      const res = syncLocalCheckout(repos.find((r) => r.slug === l.repo)!, dryRun);
      synced.set(k, res);
      if (!dryRun) repoState(state, l.repo).localSync = { status: res.status, detail: res.detail, at: new Date().toISOString() };
      if (!["in-sync", "no-local"].includes(res.status)) log(`local checkout ${l.repo}: ${res.status} — ${res.detail}`);
      if (res.blocking) {
        blockedRepos.add(k);
        retry = true;
        break;
      }
    }
    if (!retry) break;
    sel = select();
  }
  Object.assign(status, {
    pipelineEmpty: sel.pipelineEmpty,
    planAllowed: projection.planAllowed,
    queue: { ready: ready.length, improvements: improvements.length, stacked: stacked.length, pausedRepos: [...pausedRepos] },
    localSync: Object.fromEntries([...synced].map(([k, v]) => [k, `${v.status}: ${v.detail}`])),
    launches: sel.launches,
  });
  if (dryRun) return done(sel.launches.length ? `would launch ${sel.launches.length}` : "nothing to launch");
  let launched = 0;
  for (const l of sel.launches) if (await launch(cfg, state, l, quota, webhook!, repos)) launched++;
  for (const d of Object.keys(state.plansByDay)) if (Date.parse(d) < now - 14 * 86_400_000) delete state.plansByDay[d];
  const idleWhy = !sel.pipelineEmpty || projection.planAllowed
    ? ""
    : Number.isNaN(projection.projectedPct)
      ? ` (queue empty; no new improvement ideas without a fresh quota reading: ${quota.detail})`
      : " (queue empty; no new improvement ideas while the week is on track to run out early)";
  done(launched ? `launched ${launched} job(s)` : sel.launches.length ? "launch failed" : `nothing to launch${idleWhy}`);
}

async function launch(cfg: Config, state: State, l: Launch, quota: QuotaView, webhook: string, repos: RepoInfo[]): Promise<boolean> {
  const repo = repos.find((r) => r.slug === l.repo)!;
  const rs = repoState(state, repo.slug);
  const now = new Date().toISOString();
  if (rs.labelsVersion !== LABELS_VERSION) {
    ensureLabels(repo.slug);
    rs.labelsVersion = LABELS_VERSION;
  }
  const prior = l.issue ? listJobs().filter((j) => j.repo === repo.slug && j.issue === l.issue && ["failed", "stalled"].includes(j.status)).length : 0;
  const job: Job = {
    id: newJobId(l.mode, repo.slug, l.issue),
    mode: l.mode,
    repo: repo.slug,
    issue: l.issue,
    title: l.title,
    defaultBranch: repo.defaultBranch,
    status: "launched",
    attempt: prior + 1,
    quotaState: quota.state,
    teamAllowed: quota.teamAllowed,
    codexReview: quota.codexReview,
    createdAt: now,
    notes: [`${now} launched: ${l.reason}${l.title ? ` — ${l.title}` : ""}`],
  };
  saveJob(job);
  try {
    if (l.issue) editLabels(repo.slug, l.issue, ["agent:working"]);
    if (l.mode === "plan") {
      rs.lastPlannedAt = now;
      state.plansByDay[dayKey()] = (state.plansByDay[dayKey()] ?? 0) + 1;
    }
    const res = await fetch(webhook, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ job_id: job.id }),
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) throw new Error(`webhook HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    log(`launched ${job.id} (${l.reason})`);
    return true;
  } catch (e) {
    Object.assign(job, { status: "failed", finishedAt: new Date().toISOString(), summary: `launch failed: ${(e as Error).message}` });
    saveJob(job);
    if (l.issue) editLabels(repo.slug, l.issue, [], ["agent:working"]);
    log(`launch of ${job.id} failed: ${(e as Error).message}`);
    return false;
  }
}

/** Mark jobs whose thread never started or stopped heartbeating as stalled, and free their issues. */
function reap(cfg: Config, state: State, now: number) {
  for (const job of listJobs().filter((j) => ACTIVE.includes(j.status))) {
    // A plan job waiting on its council can't beat; council-check gave it a lease.
    const hb = Math.max(Date.parse(job.heartbeatAt ?? job.startedAt ?? job.createdAt), job.councilUntil ? Date.parse(job.councilUntil) : 0);
    let reason: string | null = null;
    if (job.status === "launched" && now - Date.parse(job.createdAt) > cfg.launchTimeoutMinutes * 60_000)
      reason = `its thread never started within ${cfg.launchTimeoutMinutes} min`;
    if (job.status === "running" && now - hb > cfg.staleMinutes * 60_000)
      reason = `no heartbeat for ${cfg.staleMinutes} min${job.councilUntil ? "; its council members may still be running" : ""}`;
    if (!reason) continue;
    Object.assign(job, { status: "stalled", finishedAt: new Date(now).toISOString(), summary: reason });
    saveJob(job);
    removeWorkspace(job);
    if (job.mode === "plan") repoState(state, job.repo).cooldownUntil = new Date(now + cfg.planCooldownHours * 3_600_000).toISOString();
    if (job.issue) {
      const fails = listJobs().filter((j) => j.repo === job.repo && j.issue === job.issue && ["failed", "stalled"].includes(j.status)).length;
      try {
        if (fails >= cfg.maxAttempts) {
          editLabels(job.repo, job.issue, ["agent:needs-human"], ["agent:working"]);
          comment(job.repo, job.issue, `🤖 Agent job \`${job.id}\` stalled (${reason}). That was attempt ${fails} of ${cfg.maxAttempts}, so the pipeline has stopped retrying. Remove \`agent:needs-human\` to let it try again.`);
        } else {
          editLabels(job.repo, job.issue, [], ["agent:working"]);
          comment(job.repo, job.issue, `🤖 Agent job \`${job.id}\` stalled (${reason}). It will be retried.`);
        }
      } catch (e) {
        log(`reap ${job.id}: label update failed: ${(e as Error).message}`);
      }
    }
    log(`reaped ${job.id}: ${reason}`);
  }
}
