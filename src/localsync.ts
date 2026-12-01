import { existsSync } from "node:fs";
import { join } from "node:path";
import { run } from "./sh";
import { isSelfRepo } from "./repos";
import type { RepoInfo } from "./store";

export type LocalSyncStatus = "in-sync" | "pushed" | "pulled" | "would-push" | "would-pull" | "diverged" | "behind-dirty" | "no-local" | "error";
export type LocalSync = { status: LocalSyncStatus; detail: string; ahead: number; behind: number; blocking: boolean };

/**
 * Make the owner's checkout in grindDir agree with origin before an agent builds on origin.
 * - local default branch ahead of origin  -> push it (plain push, never forced)
 * - behind                                -> fast-forward it (never merge or rebase; uncommitted work is left alone)
 * - diverged, or a push that fails        -> blocking: no agent works on the repo until the owner reconciles it
 * With checkOnly, nothing is pushed or pulled (used by dry runs and `agentctl local-sync --check`).
 */
export function syncLocalCheckout(repo: RepoInfo, checkOnly = false): LocalSync {
  const path = repo.localPath;
  const def = repo.defaultBranch;
  const out = (status: LocalSyncStatus, detail: string, ahead = 0, behind = 0, blocking = false): LocalSync => ({ status, detail, ahead, behind, blocking });
  if (isSelfRepo(repo.slug) || isSelfRepo(path)) return out("error", "refusing: this is the agent pipeline's own repo, which is permanently out of scope", 0, 0, true);
  if (!existsSync(join(path, ".git"))) return out("no-local", "no local checkout");
  const g = (...a: string[]) => run(["git", "-C", path, ...a], { timeoutMs: 5 * 60_000 });

  const f = g("fetch", "origin", "--prune", "--quiet");
  if (f.code !== 0) return out("error", `git fetch failed: ${f.stderr.trim().slice(0, 300)}`, 0, 0, true);
  if (g("rev-parse", "--verify", "--quiet", `refs/heads/${def}`).code !== 0) return out("no-local", `the local checkout has no ${def} branch`);
  if (g("rev-parse", "--verify", "--quiet", `refs/remotes/origin/${def}`).code !== 0) return out("error", `origin/${def} not found`, 0, 0, true);

  const ahead = Number(g("rev-list", "--count", `origin/${def}..refs/heads/${def}`).stdout.trim());
  const behind = Number(g("rev-list", "--count", `refs/heads/${def}..origin/${def}`).stdout.trim());
  if (!ahead && !behind) return out("in-sync", `local ${def} matches origin`);
  if (ahead && behind)
    return out("diverged", `local ${def} is ${ahead} commit(s) ahead and ${behind} behind origin/${def} in ${path}: merge or rebase it and push`, ahead, behind, true);

  if (ahead) {
    if (checkOnly) return out("would-push", `local ${def} is ${ahead} commit(s) ahead of origin`, ahead, 0);
    const p = g("push", "origin", `refs/heads/${def}:refs/heads/${def}`);
    return p.code === 0
      ? out("pushed", `pushed ${ahead} local commit(s) on ${def} to origin`, ahead, 0)
      : out("error", `pushing local ${def} failed: ${(p.stderr || p.stdout).trim().slice(-300)}`, ahead, 0, true);
  }

  if (checkOnly) return out("would-pull", `local ${def} is ${behind} commit(s) behind origin`, 0, behind);
  const head = g("symbolic-ref", "--short", "-q", "HEAD").stdout.trim();
  const ff = head === def ? g("merge", "--ff-only", "--quiet", `origin/${def}`) : g("fetch", "origin", `${def}:${def}`);
  return ff.code === 0
    ? out("pulled", `fast-forwarded local ${def} by ${behind} commit(s)`, 0, behind)
    : out("behind-dirty", `local ${def} is ${behind} commit(s) behind origin but couldn't fast-forward (uncommitted changes or a worktree in the way): ${(ff.stderr || ff.stdout).trim().slice(-200)}`, 0, behind);
}

export const syncProblem = (s?: { status: string }) => !!s && ["diverged", "error", "behind-dirty"].includes(s.status);

/**
 * Read-only recheck of a stored sync problem. The owner often fixes a checkout by hand, but the stored result
 * only changes when the pump next picks the repo, so the overview and the digest would keep showing a fixed problem.
 * Never fetches, pushes or pulls: it compares local <def> with origin's tip from `git ls-remote`.
 * Returns a result only when the problem is gone (in sync, or no checkout any more); null means keep the stored one.
 */
export function recheckLocalSync(repo: RepoInfo): LocalSync | null {
  const path = repo.localPath;
  const def = repo.defaultBranch;
  if (isSelfRepo(repo.slug) || isSelfRepo(path)) return null;
  const done = (status: LocalSyncStatus, detail: string): LocalSync => ({ status, detail, ahead: 0, behind: 0, blocking: false });
  if (!existsSync(join(path, ".git"))) return done("no-local", "no local checkout");
  const g = (...a: string[]) => run(["git", "-C", path, ...a], { timeoutMs: 30_000 });
  const local = g("rev-parse", "--verify", "--quiet", `refs/heads/${def}`);
  if (local.code !== 0) return done("no-local", `the local checkout has no ${def} branch`);
  const remote = g("ls-remote", "--exit-code", "origin", `refs/heads/${def}`);
  if (remote.code !== 0) return null;
  return remote.stdout.split(/\s/)[0] === local.stdout.trim() ? done("in-sync", `local ${def} matches origin`) : null;
}

/** Stored repo states with the sync problems that have since been fixed replaced by a fresh reading. Doesn't modify `states`. */
export function freshRepoStates<S extends { localSync?: { status: string; detail: string; at: string } }>(
  states: Record<string, S>, repos: RepoInfo[], now = new Date(),
): Record<string, S> {
  const out = { ...states };
  for (const [slug, s] of Object.entries(states)) {
    if (!syncProblem(s.localSync)) continue;
    const repo = repos.find((r) => r.slug.toLowerCase() === slug.toLowerCase());
    const res = repo && recheckLocalSync(repo);
    if (res) out[slug] = { ...s, localSync: { status: res.status, detail: res.detail, at: now.toISOString() } };
  }
  return out;
}
