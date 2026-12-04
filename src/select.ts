import type { Config } from "./config";
import type { IssueRef } from "./github";
import { isSelfRepo } from "./repos";
import { ACTIVE, dayKey, type Job, type JobMode, type RepoInfo, type State } from "./store";

export type Launch = { mode: JobMode; repo: string; issue?: number; title?: string; reason: string };

export type SelectInput = {
  cfg: Config;
  now: number;
  slots: number;
  repos: RepoInfo[]; // eligible repos only
  jobs: Job[]; // all known jobs (active and finished)
  ready: IssueRef[]; // open agent:ready
  improvements: IssueRef[]; // open agent:improvement
  stacked: IssueRef[]; // open agent:stacked
  pausedRepos: Set<string>; // repos whose vision issue carries agent:paused
  planBlocked: Set<string>; // repos whose last filed improvement isn't stacked/closed yet
  blockedRepos: Set<string>; // repos that can't take any job right now (e.g. the owner's checkout diverged from origin)
  planAllowed: boolean; // false when weekly quota is on track to run out early: no new improvement ideas
  answered?: Record<string, number>; // repo slug -> owner decisions answered but not yet acted on
  answeredUrgent?: Set<string>; // repos among those whose pending answers include an urgent decision
  state: State;
};

const RECENT_MS = 20 * 60_000;
const key = (repo: string, n: number) => `${repo.toLowerCase()}#${n}`;
const has = (labels: string[], ...names: string[]) => names.some((n) => labels.includes(n));

/**
 * Decide what to launch this tick. Priority:
 *   1. task      - owner-approved issues (agent:ready)
 *   2. implement - filed improvements not yet stacked (agent:improvement)
 *   3. plan      - acting on owner decisions: for repos with answered decisions not yet acted on.
 *                  Not limited by the daily plan cap.
 *   4. plan      - the improvement turn for the next repo, within the daily plan cap
 * Plans only get the slots that 1 and 2 leave free. At most one active job per repo, so stacked work never
 * races itself: a task or improvement whose repo already has a job waits for that job, not for a slot, and
 * doesn't hold back improvement turns in other repos (`waiting` lists them).
 */
export function selectLaunches(inp: SelectInput): { launches: Launch[]; waiting: string[] } {
  const { cfg, now, jobs } = inp;
  const eligible = new Map(inp.repos.filter((r) => !isSelfRepo(r.slug)).map((r) => [r.slug.toLowerCase(), r]));
  const active = jobs.filter((j) => ACTIVE.includes(j.status));
  const busy = new Set(active.map((j) => j.repo.toLowerCase()));

  // Issues handled very recently are skipped: GitHub search can lag behind our own label edits.
  // Repeated failures are gated by the agent:needs-human label (set by reap/finish), so the owner
  // can allow another try just by removing that label.
  const recent = new Set<string>();
  for (const j of jobs) {
    if (!j.issue) continue;
    const finished = j.finishedAt ? Date.parse(j.finishedAt) : 0;
    if (ACTIVE.includes(j.status) || now - finished < RECENT_MS) recent.add(key(j.repo, j.issue));
  }
  const actionable = (i: IssueRef, blockers: string[]) =>
    eligible.has(i.repo.toLowerCase()) &&
    !inp.blockedRepos.has(i.repo.toLowerCase()) &&
    !has(i.labels, ...blockers) &&
    !recent.has(key(i.repo, i.number));

  const byAge = (a: IssueRef, b: IssueRef) => a.createdAt.localeCompare(b.createdAt);
  const tasks = inp.ready.filter((i) => actionable(i, ["agent:working", "agent:needs-human", "agent:review"])).sort(byAge);
  const impls = inp.improvements
    .filter((i) => !inp.pausedRepos.has(i.repo.toLowerCase()))
    .filter((i) => actionable(i, ["agent:working", "agent:stacked", "agent:needs-human"]))
    .sort(byAge);

  const launches: Launch[] = [];
  const queue: Launch[] = [
    ...tasks.map((i) => ({ mode: "task" as const, repo: eligible.get(i.repo.toLowerCase())!.slug, issue: i.number, title: i.title, reason: "owner-approved issue" })),
    ...impls.map((i) => ({ mode: "implement" as const, repo: eligible.get(i.repo.toLowerCase())!.slug, issue: i.number, title: i.title, reason: "filed improvement" })),
  ];
  const waiting: string[] = [];
  for (const l of queue) {
    if (busy.has(l.repo.toLowerCase())) {
      waiting.push(`${l.repo}#${l.issue}`);
      continue;
    }
    if (launches.length >= inp.slots) continue;
    launches.push(l);
    busy.add(l.repo.toLowerCase());
  }
  // Out of slots: queued tasks and improvements come before any improvement turn.
  if (launches.length >= inp.slots) return { launches, waiting };

  // The improvement turn. Already-filed issues (above) keep going even when quota is tight;
  // only new planning waits for the weekly projection to fit the budget again.
  if (!inp.planAllowed) return { launches, waiting };
  const activePlans = active.filter((j) => j.mode === "plan").length;
  const plansToday = inp.state.plansByDay[dayKey(new Date(now))] ?? 0;
  if (activePlans >= cfg.maxConcurrentPlans) return { launches, waiting };
  // Owner decisions waiting to be acted on are the owner's own work, like tasks: they skip the daily cap.
  const answered = (r: RepoInfo) => (inp.answered?.[r.slug] ?? 0) > 0;

  const count = (list: IssueRef[]) => {
    const m = new Map<string, number>();
    for (const i of list) m.set(i.repo.toLowerCase(), (m.get(i.repo.toLowerCase()) ?? 0) + 1);
    return m;
  };
  const unstacked = count(inp.improvements.filter((i) => !i.labels.includes("agent:stacked")));
  const stackedCount = count(inp.stacked);

  const candidates = inp.repos.filter((r) => {
    const s = r.slug.toLowerCase();
    if (isSelfRepo(r.slug)) return false;
    const rs = inp.state.repos[r.slug];
    if (busy.has(s) || inp.pausedRepos.has(s) || inp.planBlocked.has(s) || inp.blockedRepos.has(s)) return false;
    if ((unstacked.get(s) ?? 0) > 0) return false;
    if ((stackedCount.get(s) ?? 0) >= cfg.maxStackedPerRepo) return false;
    if (rs?.cooldownUntil && Date.parse(rs.cooldownUntil) > now) return false;
    return true;
  });
  candidates.sort((a, b) => {
    if (answered(a) !== answered(b)) return answered(a) ? -1 : 1;
    const ua = !!inp.answeredUrgent?.has(a.slug);
    if (ua !== !!inp.answeredUrgent?.has(b.slug)) return ua ? -1 : 1;
    const la = inp.state.repos[a.slug]?.lastPlannedAt ?? "";
    const lb = inp.state.repos[b.slug]?.lastPlannedAt ?? "";
    if (la !== lb) return la.localeCompare(lb); // never planned ("") first, then least recently planned
    if (a.hasWorkflows !== b.hasWorkflows) return a.hasWorkflows ? -1 : 1; // CI makes changes safer to verify
    return b.pushedAt.localeCompare(a.pushedAt); // then the most active repos
  });
  let room = Math.min(inp.slots - launches.length, cfg.maxConcurrentPlans - activePlans);
  let capLeft = cfg.maxPlansPerDay - plansToday;
  for (const r of candidates) {
    if (room <= 0) break;
    if (answered(r)) {
      launches.push({ mode: "plan", repo: r.slug, reason: `acting on ${inp.answered![r.slug]} owner decision(s)` });
    } else {
      // Ordinary improvement turns: within the daily cap.
      if (capLeft <= 0) continue;
      launches.push({ mode: "plan", repo: r.slug, reason: "improvement turn" });
      capLeft--;
    }
    room--;
  }
  return { launches, waiting };
}
