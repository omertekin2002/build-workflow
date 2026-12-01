import { existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { PATHS, type Config } from "./config";
import { run, runOk } from "./sh";
import { assertNotSelf } from "./repos";
import { saveJob, type Job } from "./store";

/** Agents work in their own clones, never in the owner's checkouts under grindDir. */
export function clonePath(slug: string): string {
  const [owner, name] = slug.split("/");
  return join(PATHS.repos, owner, name);
}

export function ensureClone(slug: string): string {
  assertNotSelf(slug);
  const dir = clonePath(slug);
  if (!existsSync(join(dir, ".git"))) {
    mkdirSync(dirname(dir), { recursive: true });
    runOk(["gh", "repo", "clone", slug, dir, "--", "--filter=blob:none", "--quiet"], { timeoutMs: 20 * 60_000 });
  } else {
    runOk(["git", "-C", dir, "fetch", "origin", "--prune", "--quiet"], { timeoutMs: 10 * 60_000 });
  }
  run(["git", "-C", dir, "worktree", "prune"]);
  pruneMergedBranches(dir);
  return dir;
}

const localBranches = (clone: string, pattern: string) =>
  run(["git", "-C", clone, "for-each-ref", "--format=%(refname:short)%09%(upstream:track)%09%(worktreepath)", pattern]).stdout
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      const [name, track, worktree] = l.split("\t");
      return { name, gone: track === "[gone]", worktree };
    });

/** Delete a local branch of the clone, detaching the worktree that has it checked out (its files stay as they are). */
export function deleteLocalBranch(clone: string, branch: string): boolean {
  const b = localBranches(clone, `refs/heads/${branch}`).find((x) => x.name === branch);
  if (!b) return false;
  if (b.worktree) run(["git", "-C", b.worktree, "checkout", "--quiet", "--detach"]);
  return run(["git", "-C", clone, "branch", "-D", branch]).code === 0;
}

/**
 * Sweep up local agent/imp-* branches whose PR was merged into the stack but which `agentctl stack merge`
 * didn't delete (older merges, or a merge done by hand). Merging deletes the branch on origin, so its
 * upstream shows as gone. Branches still on origin, and any checked out in a worktree, are kept.
 */
export function pruneMergedBranches(clone: string): string[] {
  const gone = localBranches(clone, "refs/heads/agent/imp-*").filter((b) => b.gone && !b.worktree);
  return gone.map((b) => b.name).filter((name) => run(["git", "-C", clone, "branch", "-D", name]).code === 0);
}

export function remoteHas(clone: string, branch: string): boolean {
  return run(["git", "-C", clone, "rev-parse", "--verify", "--quiet", `refs/remotes/origin/${branch}`]).code === 0;
}

export function branchFor(job: Job): string | null {
  if (job.mode === "task") return `agent/task-${job.issue}`;
  if (job.mode === "implement") return `agent/imp-${job.issue}`;
  return null;
}

export function prepareWorkspace(job: Job, cfg: Config): NonNullable<Job["workspace"]> {
  if (job.workspace && existsSync(job.workspace.path)) return job.workspace;
  const clone = ensureClone(job.repo);
  const path = join(PATHS.worktrees, job.id);
  let ws: NonNullable<Job["workspace"]>;
  if (job.mode === "plan") {
    // Plan against what the repo will look like once the stack lands.
    const base = remoteHas(clone, cfg.stackBranch) ? `origin/${cfg.stackBranch}` : `origin/${job.defaultBranch}`;
    runOk(["git", "-C", clone, "worktree", "add", "--detach", path, base]);
    ws = { path, branch: null, base };
  } else {
    if (!job.issue) throw new Error(`${job.mode} job has no issue`);
    const parent = job.mode === "task" ? job.defaultBranch : cfg.stackBranch;
    if (!remoteHas(clone, parent)) throw new Error(`origin/${parent} does not exist${job.mode === "implement" ? " (run `agentctl stack prepare` first)" : ""}`);
    const branch = branchFor(job)!;
    // A previous attempt may have pushed this branch (and opened a PR): continue from it.
    const start = remoteHas(clone, branch) ? `origin/${branch}` : `origin/${parent}`;
    runOk(["git", "-C", clone, "worktree", "add", "-B", branch, path, start]);
    ws = { path, branch, base: `origin/${parent}` };
  }
  job.workspace = ws;
  saveJob(job);
  return ws;
}

export function removeWorktreePath(slug: string, path: string) {
  const clone = clonePath(slug);
  if (existsSync(clone)) run(["git", "-C", clone, "worktree", "remove", "--force", path]);
  if (existsSync(path)) rmSync(path, { recursive: true, force: true });
  if (existsSync(clone)) run(["git", "-C", clone, "worktree", "prune"]);
}

export function removeWorkspace(job: Job) {
  if (job.workspace) removeWorktreePath(job.repo, job.workspace.path);
  const sync = join(PATHS.worktrees, `${job.id}-sync`);
  if (existsSync(sync)) removeWorktreePath(job.repo, sync);
}
