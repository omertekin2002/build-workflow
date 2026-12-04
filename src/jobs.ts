import { readFileSync, writeFileSync } from "node:fs";
import { hostname, totalmem } from "node:os";
import { join } from "node:path";
import { PATHS, type Config } from "./config";
import { describePending, reconcileVision, settleDecisions } from "./decisions";
import { comment, editLabels } from "./github";
import { log, run } from "./sh";
import { ACTIVE, listJobs, loadJob, loadState, repoState, saveJob, saveState, type Job, type JobStatus } from "./store";
import { noteThreadWorktree } from "./threads";
import { removeWorkspace } from "./workspace";

export function render(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{([A-Z_]+)\}\}/g, (m, k) => vars[k] ?? m);
}

/** Sidebar name for the worker's T3 thread, e.g. "🤖 implement · fund-returns#2: unit-test the fetch script". */
export function threadTitle(job: Job): string {
  const name = job.repo.split("/")[1] ?? job.repo;
  const what = job.mode === "plan" ? "improvement turn" : (job.title ?? "").trim();
  const full = `🤖 ${job.mode} · ${name}${job.issue ? `#${job.issue}` : ""}${what ? `: ${what}` : ""}`;
  return full.length > 90 ? `${full.slice(0, 89).trimEnd()}…` : full;
}

export function jobVars(job: Job, cfg: Config): Record<string, string> {
  return {
    JOB_ID: job.id,
    MODE: job.mode,
    REPO: job.repo,
    ISSUE: job.issue ? String(job.issue) : "",
    ISSUE_REF: job.issue ? `${job.repo}#${job.issue}` : "none (this job files one)",
    DEFAULT_BRANCH: job.defaultBranch,
    STACK_BRANCH: cfg.stackBranch,
    QUOTA_STATE: job.quotaState,
    TEAM_ALLOWED: String(job.teamAllowed),
    CODEX_REVIEW: String(job.codexReview),
    OWNER: cfg.owners[0],
    ATTEMPT: String(job.attempt),
    MAX_ATTEMPTS: String(cfg.maxAttempts),
    MACHINE: hostname(),
    RAM_GB: (totalmem() / 1024 ** 3).toFixed(1),
    MIN_FREE_MB: String(cfg.minFreeMemMb),
    THREAD_TITLE: threadTitle(job),
    REPO_NAME: job.repo.split("/")[1] ?? job.repo,
    PENDING_DECISIONS: job.mode === "plan" ? describePending(job.repo) : "none",
  };
}

const stop = (msg: string) => ({ ok: false, text: `${msg}\nStop now and end your turn without doing anything else.` });

/** First thing every worker runs: claims the job and prints its full instructions. */
export function brief(id: string, cfg: Config): { ok: boolean; text: string } {
  let job: Job | null;
  try {
    job = loadJob(id);
  } catch {
    return stop("UNKNOWN JOB: that is not a valid job id.");
  }
  if (!job) return stop(`UNKNOWN JOB ${id}.`);
  if (job.status !== "launched") return stop(`JOB ${id} IS ALREADY ${job.status.toUpperCase()}: this is a duplicate run.`);
  const now = new Date().toISOString();
  Object.assign(job, { status: "running", startedAt: now, heartbeatAt: now });
  noteThreadWorktree(job); // the worker runs this first, in its thread's T3 worktree
  saveJob(job);
  const vars = jobVars(job, cfg);
  const read = (f: string) => readFileSync(join(PATHS.playbooks, f), "utf8");
  return { ok: true, text: render(`${read("RUNBOOK.md")}\n\n---\n\n${read(`${job.mode}.md`)}`, vars) };
}

/**
 * Only workers beat (`job beat`, and heavy, pr-wait and review for them), so `cwd` is where a worker ran
 * agentctl: a thread whose `job brief` didn't record its T3 worktree records it here.
 */
export function beat(id: string, note?: string, quiet = false, cwd = process.cwd()): { ok: boolean; text: string } {
  const job = loadJob(id);
  if (!job) return { ok: false, text: `STOP: unknown job ${id}` };
  if (job.status !== "running") return { ok: false, text: `STOP: job ${id} is ${job.status}. Stop working and end your turn.` };
  job.heartbeatAt = new Date().toISOString();
  noteThreadWorktree(job, cwd);
  if (note && !quiet) job.notes = [...(job.notes ?? []), `${job.heartbeatAt} ${note}`].slice(-40);
  saveJob(job);
  return { ok: true, text: "ok" };
}

export function kick() {
  writeFileSync(PATHS.kick, new Date().toISOString());
  run(["systemctl", "--user", "start", "--no-block", "agent-pump.service"]);
}

export function finish(id: string, status: JobStatus, summary: string, cfg: Config, filed: number[] = [], handled: number[] = []): string {
  const job = loadJob(id);
  if (!job) throw new Error(`unknown job ${id}`);
  if (["done", "failed", "blocked"].includes(job.status)) return `job ${id} was already finished (${job.status})`;
  const wasStalled = job.status === "stalled";
  Object.assign(job, { status, summary, finishedAt: new Date().toISOString(), filedIssue: filed[0], filedIssues: filed.length > 1 ? filed : undefined });
  saveJob(job);

  const state = loadState();
  const rs = repoState(state, job.repo);
  if (job.mode === "plan") {
    if (filed.length) rs.lastPlanIssue = Math.max(...filed);
    if (status !== "done") rs.cooldownUntil = new Date(Date.now() + cfg.planCooldownHours * 3_600_000).toISOString();
  }
  saveState(state);
  let settled = "";
  if (job.mode === "plan" && status !== "failed") {
    const s = settleDecisions(job.repo, handled, job.id);
    if (s.handled.length || s.left.length)
      settled = ` · decisions acted on: ${s.handled.map((n) => `#${n}`).join(", ") || "none"}${s.left.length ? `; still pending: ${s.left.map((n) => `#${n}`).join(", ")}` : ""}`;
  }

  if (job.issue) {
    try {
      if (status === "failed") {
        const fails = listJobs().filter((j) => j.repo === job.repo && j.issue === job.issue && ["failed", "stalled"].includes(j.status)).length;
        if (fails >= cfg.maxAttempts) {
          editLabels(job.repo, job.issue, ["agent:needs-human"], ["agent:working"]);
          comment(job.repo, job.issue, `🤖 Agent job \`${job.id}\` failed: ${summary}\n\nThat was attempt ${fails} of ${cfg.maxAttempts}, so the pipeline has stopped retrying. Remove \`agent:needs-human\` to let it try again.`);
        } else editLabels(job.repo, job.issue, [], ["agent:working"]);
      } else editLabels(job.repo, job.issue, [], ["agent:working"]);
    } catch (e) {
      log(`finish ${id}: label cleanup failed: ${(e as Error).message}`);
    }
  }
  if (job.mode !== "task") {
    // Plan and implement jobs rewrite the vision issue; put back any decision recorded meanwhile.
    try {
      reconcileVision(job.repo);
    } catch (e) {
      log(`finish ${id}: vision reconcile failed: ${(e as Error).message}`);
    }
  }
  removeWorkspace(job);
  log(`finished ${id}: ${status} — ${summary}`);
  kick();
  return `job ${id} finished as ${status}${settled}${wasStalled ? " (note: the pump had already marked it stalled; its issue may have been retried)" : ""}`;
}

export function describe(job: Job): string {
  const age = (iso?: string) => (iso ? `${Math.round((Date.now() - Date.parse(iso)) / 60_000)}m` : "-");
  const issue = job.issue ? `#${job.issue}` : "";
  return `${job.id}  ${job.status.padEnd(8)} ${job.mode.padEnd(9)} ${job.repo}${issue}  age ${age(job.createdAt)} beat ${age(job.heartbeatAt)}${job.summary ? `  — ${job.summary}` : ""}`;
}

export const activeJobs = () => listJobs().filter((j) => ACTIVE.includes(j.status));
