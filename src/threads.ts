import { existsSync, readdirSync, readlinkSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "./config";
import { run } from "./sh";
import { ACTIVE, saveJob, type Job } from "./store";

/**
 * Worker threads' T3 worktrees. The "Agent job" schedule opens every worker thread in a new git worktree of
 * this repo (~/.t3/worktrees/build-workflow/t3-…), which workers never use: they work in their own clones.
 * T3 keeps those worktrees, so they used to pile up, one per job. Now `job brief` and `job beat` record the
 * thread's worktree on the job, and the pump removes it once the job is over and nothing runs in it.
 */

/** How long after a job finishes its thread's worktree is kept: the thread ends its turn after `job finish`. */
export const THREAD_WORKTREE_GRACE_MS = 60 * 60_000;

const real = (p: string) => {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
};

/** The top of the linked worktree of `repoRoot` that `cwd` is in, or null (the repo itself, a job's clone, anything else). */
export function threadWorktreeOf(cwd: string, repoRoot = REPO_ROOT): string | null {
  const r = run(["git", "-C", cwd, "rev-parse", "--path-format=absolute", "--git-common-dir", "--show-toplevel"], { timeoutMs: 10_000 });
  if (r.code !== 0) return null;
  const [common, top] = r.stdout.trim().split("\n");
  if (!common || !top) return null;
  if (real(common) !== real(join(repoRoot, ".git")) || real(top) === real(repoRoot)) return null;
  return top;
}

/** Record the T3 worktree a worker's command runs in, once. Returns whether the job changed (the caller saves it). */
export function noteThreadWorktree(job: Job, cwd = process.cwd()): boolean {
  if (job.threadWorktree) return false;
  const dir = threadWorktreeOf(cwd);
  if (!dir) return false;
  job.threadWorktree = dir;
  return true;
}

/** The working directories of every process this user can see. */
export function processCwds(): string[] {
  const out: string[] = [];
  for (const pid of readdirSync("/proc")) {
    if (!/^\d+$/.test(pid)) continue;
    try {
      out.push(readlinkSync(`/proc/${pid}/cwd`));
    } catch {}
  }
  return out;
}

export const isInside = (path: string, dir: string) => path === dir || path.startsWith(dir.endsWith("/") ? dir : `${dir}/`);

/** Whether `branch` has no commits of its own: its tip is already on the default branch. */
function onDefaultBranch(repoRoot: string, branch: string): boolean {
  return ["refs/remotes/origin/HEAD", "refs/heads/main", "refs/heads/master"].some(
    (base) =>
      run(["git", "-C", repoRoot, "rev-parse", "--verify", "-q", base]).code === 0 &&
      run(["git", "-C", repoRoot, "merge-base", "--is-ancestor", `refs/heads/${branch}`, base]).code === 0,
  );
}

/**
 * Remove one thread worktree of `repoRoot`, and its branch when that has no commits of its own. Never the
 * repo itself or anything that isn't one of its worktrees, and never local changes: like T3's own cleanup,
 * a worktree with uncommitted or untracked files is kept.
 */
export function removeThreadWorktree(dir: string, dryRun = false, repoRoot = REPO_ROOT): { removed: boolean; detail: string } {
  if (!existsSync(dir)) return { removed: true, detail: "already gone" };
  const top = threadWorktreeOf(dir, repoRoot);
  if (!top || real(top) !== real(dir)) return { removed: false, detail: "kept: not a worktree of this repo" };
  const g = (cwd: string, ...a: string[]) => run(["git", "-C", cwd, ...a], { timeoutMs: 60_000 });
  const changes = g(dir, "status", "--porcelain");
  if (changes.code !== 0) return { removed: false, detail: `kept: git status failed: ${changes.stderr.trim().slice(0, 200)}` };
  const changed = changes.stdout.split("\n").filter(Boolean).length;
  if (changed) return { removed: false, detail: `kept: it has local changes (${changed} file(s))` };
  const branch = g(dir, "symbolic-ref", "--short", "-q", "HEAD").stdout.trim();
  if (dryRun) return { removed: true, detail: `would be removed${branch ? ` with branch ${branch}` : ""}` };
  const rm = g(repoRoot, "worktree", "remove", dir);
  if (rm.code !== 0) return { removed: false, detail: `kept: git worktree remove failed: ${(rm.stderr || rm.stdout).trim().slice(0, 200)}` };
  if (!branch) return { removed: true, detail: "removed" };
  if (!onDefaultBranch(repoRoot, branch)) return { removed: true, detail: `removed; kept branch ${branch}, which has commits of its own` };
  const del = g(repoRoot, "branch", "-D", branch);
  return del.code === 0
    ? { removed: true, detail: `removed with branch ${branch}` }
    : { removed: true, detail: `removed; deleting branch ${branch} failed: ${del.stderr.trim().slice(0, 200)}` };
}

/** Finished jobs whose thread worktree may go now, given the working directories of running processes. */
export function dueThreadWorktrees(jobs: Job[], now: number, cwds: string[]): Job[] {
  return jobs.filter((j) => {
    if (!j.threadWorktree || j.threadWorktreeCleanup || ACTIVE.includes(j.status)) return false;
    if (!j.finishedAt || now - Date.parse(j.finishedAt) < THREAD_WORKTREE_GRACE_MS) return false;
    // T3 runs the thread's agent in its worktree: a thread that is still going, or that the owner picked up again, keeps it.
    const dir = real(j.threadWorktree);
    return !cwds.some((c) => isInside(c, dir) || isInside(c, j.threadWorktree!));
  });
}

/**
 * Pump step: remove the thread worktrees of jobs that finished at least an hour ago and that no process runs
 * in any more. Each result is recorded on its job (`threadWorktreeCleanup`), so a kept worktree is reported once.
 */
export function sweepThreadWorktrees(jobs: Job[], now: number, dryRun = false): { removed: number; notes: string[] } {
  const pending = jobs.filter((j) => j.threadWorktree && !j.threadWorktreeCleanup);
  if (!pending.length) return { removed: 0, notes: [] };
  let removed = 0;
  const notes: string[] = [];
  for (const job of dueThreadWorktrees(pending, now, processCwds())) {
    const r = removeThreadWorktree(job.threadWorktree!, dryRun);
    if (r.removed) removed++;
    if (!r.removed || dryRun) notes.push(`${job.id}: ${job.threadWorktree} ${r.detail}`);
    if (dryRun) continue;
    job.threadWorktreeCleanup = { at: new Date(now).toISOString(), result: r.detail };
    saveJob(job);
  }
  return { removed, notes };
}
