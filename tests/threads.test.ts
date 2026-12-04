import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runOk } from "../src/sh";
import type { Job } from "../src/store";
import { dueThreadWorktrees, isInside, removeThreadWorktree, THREAD_WORKTREE_GRACE_MS, threadWorktreeOf } from "../src/threads";

// A repo standing in for build-workflow, with worktrees like the ones T3 opens for worker threads.
function setup() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "threads-")));
  const root = join(dir, "build-workflow");
  const git = (cwd: string, ...a: string[]) => runOk(["git", "-C", cwd, "-c", "user.email=t@t", "-c", "user.name=t", ...a]);
  runOk(["git", "init", "-q", "-b", "main", root]);
  writeFileSync(join(root, "a"), "a");
  git(root, "add", "a");
  git(root, "commit", "-qm", "a");
  const worktree = (name: string) => {
    const wt = join(dir, "worktrees", `t3-${name}`);
    git(root, "worktree", "add", "-q", "-b", `t3/${name}`, wt, "main");
    return wt;
  };
  const branches = () => git(root, "branch", "--list", "t3/*", "--format=%(refname:short)").trim().split("\n").filter(Boolean);
  return { dir, root, git, worktree, branches };
}

describe("thread worktrees", () => {
  test("only a linked worktree of the repo counts, from anywhere inside it", () => {
    const { dir, root, worktree } = setup();
    const wt = worktree("job");
    mkdirSync(join(wt, "sub"));
    expect(threadWorktreeOf(wt, root)).toBe(wt);
    expect(threadWorktreeOf(join(wt, "sub"), root)).toBe(wt);
    expect(threadWorktreeOf(root, root)).toBeNull(); // the pipeline's own checkout
    const other = join(dir, "other");
    runOk(["git", "init", "-q", other]);
    expect(threadWorktreeOf(other, root)).toBeNull(); // e.g. a job's clone of another repo
    expect(threadWorktreeOf(dir, root)).toBeNull(); // not git at all
  });

  test("removes a finished thread's worktree and its branch when the branch has nothing of its own", () => {
    const { root, worktree, branches } = setup();
    const wt = worktree("implement-game-109");
    expect(removeThreadWorktree(wt, true, root)).toEqual({ removed: true, detail: "would be removed with branch t3/implement-game-109" });
    expect(existsSync(wt)).toBe(true); // dry run
    expect(removeThreadWorktree(wt, false, root)).toEqual({ removed: true, detail: "removed with branch t3/implement-game-109" });
    expect(existsSync(wt)).toBe(false);
    expect(branches()).toEqual([]);
    expect(removeThreadWorktree(wt, false, root)).toEqual({ removed: true, detail: "already gone" });
  });

  test("keeps local changes, commits of their own and anything that isn't a thread worktree", () => {
    const { root, git, worktree, branches } = setup();
    const dirty = worktree("dirty");
    writeFileSync(join(dirty, "notes.txt"), "untracked");
    expect(removeThreadWorktree(dirty, false, root)).toEqual({ removed: false, detail: "kept: it has local changes (1 file(s))" });
    expect(existsSync(join(dirty, "notes.txt"))).toBe(true);

    const committed = worktree("committed");
    writeFileSync(join(committed, "b"), "b");
    git(committed, "add", "b");
    git(committed, "commit", "-qm", "b");
    expect(removeThreadWorktree(committed, false, root).detail).toBe("removed; kept branch t3/committed, which has commits of its own");
    expect(branches()).toEqual(["t3/committed", "t3/dirty"]);

    expect(removeThreadWorktree(root, false, root)).toEqual({ removed: false, detail: "kept: not a worktree of this repo" });
    expect(existsSync(join(root, "a"))).toBe(true);
  });

  test("a worktree goes an hour after its job finished, once nothing runs in it", () => {
    const now = Date.parse("2026-12-04T12:00:00Z");
    const ago = (ms: number) => new Date(now - ms).toISOString();
    const job = (id: string, extra: Partial<Job>): Job => ({
      id, mode: "implement", repo: "o/a", defaultBranch: "main", status: "done", attempt: 1, quotaState: "normal",
      teamAllowed: false, codexReview: true, createdAt: ago(3 * THREAD_WORKTREE_GRACE_MS), notes: [], threadWorktree: `/wt/t3-${id}`,
      finishedAt: ago(THREAD_WORKTREE_GRACE_MS), ...extra,
    });
    const jobs = [
      job("done", {}),
      job("stalled", { status: "stalled" }),
      job("recent", { finishedAt: ago(THREAD_WORKTREE_GRACE_MS - 60_000) }),
      job("running", { status: "running", finishedAt: undefined }),
      job("still-in-use", {}), // the owner continued the thread
      job("cleaned", { threadWorktreeCleanup: { at: ago(0), result: "removed" } }),
      job("unrecorded", { threadWorktree: undefined }),
    ];
    const due = dueThreadWorktrees(jobs, now, ["/home/u", "/wt/t3-still-in-use/src", "/wt/t3-done-other"]);
    expect(due.map((j) => j.id)).toEqual(["done", "stalled"]);
    expect(isInside("/wt/t3-a", "/wt/t3-a")).toBe(true);
    expect(isInside("/wt/t3-ab", "/wt/t3-a")).toBe(false);
  });
});
