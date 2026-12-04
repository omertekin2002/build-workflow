import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PATHS, type Config } from "./config";
import { graphql, prsForHead, prView, type PrInfo } from "./github";
import { run, runOk } from "./sh";
import { assertNotSelf } from "./repos";
import { saveJob, type Job } from "./store";
import { clonePath, deleteLocalBranch, ensureClone, prepareWorkspace, remoteHas, removeWorktreePath } from "./workspace";

export class StackBlocked extends Error {
  constructor(public code: "STACK_CONFLICT" | "STACK_REJECTED", message: string) {
    super(message);
  }
}

/**
 * The workspace step for every job. Plan and implement jobs first bring the improvement stack up to date
 * with the default branch and check it for conflicts; no vision work or implementation starts until the
 * stack merges cleanly with the default branch.
 */
export function prepareJobWorkspace(job: Job, cfg: Config): NonNullable<Job["workspace"]> & { stack?: StackStatus } {
  assertNotSelf(job.repo);
  if (job.mode === "task" || (job.workspace && existsSync(job.workspace.path))) return prepareWorkspace(job, cfg);
  const st = prepareStack(job.repo, job.defaultBranch, cfg);
  job.notes = [...(job.notes ?? []), `${new Date().toISOString()} stack ${st.status}${st.detail ? `: ${st.detail.split("\n")[0]}` : ""}`].slice(-40);
  saveJob(job);
  if (st.status === "conflict")
    throw new StackBlocked(
      "STACK_CONFLICT",
      [
        `New commits on ${st.defaultBranch} conflict with ${st.stackBranch}. Resolve this before any other work:`,
        `  1. agentctl stack sync ${job.id}    (prints a worktree path with the merge in progress and the conflicted files)`,
        `  2. resolve the conflicts there, keeping the intent of both sides`,
        `  3. run the relevant tests with agentctl heavy`,
        `  4. git add <files> && git commit --no-edit`,
        `  5. agentctl stack push-sync ${job.id}`,
        `  6. agentctl workspace ${job.id}    (again)`,
        "",
        st.detail ?? "",
      ].join("\n"),
    );
  if (st.status === "rejected")
    throw new StackBlocked(
      "STACK_REJECTED",
      `The owner closed umbrella PR #${st.umbrella?.number} without merging it, so the improvement agent is paused for this repo. Don't plan or implement anything: add the agent:paused label to the vision issue, comment there asking whether to resume and what to change, take the needs-human path for this job's issue (if it has one), and finish with --status blocked.`,
    );
  return { ...prepareWorkspace(job, cfg), stack: st };
}

/**
 * The improvement stack: one long-lived branch per repo (cfg.stackBranch) that agents squash-merge
 * reviewed improvements into, plus one "umbrella" PR from it into the default branch. Only the owner
 * merges the umbrella. These helpers keep the branch healthy so workers don't hand-roll git.
 */
export type StackStatus = {
  status: "ok" | "created" | "synced" | "reset" | "conflict" | "rejected";
  stackBranch: string;
  defaultBranch: string;
  ahead?: number;
  behind?: number;
  umbrella?: { number: number; url: string; state: string };
  detail?: string;
};

const count = (clone: string, range: string) => Number(runOk(["git", "-C", clone, "rev-list", "--count", range]).trim());
const fetch = (clone: string) => runOk(["git", "-C", clone, "fetch", "origin", "--prune", "--quiet"]);

/**
 * Whether the stack's work landed through `umbrella`: it merged into the default branch, its merge commit
 * is on origin/<def>, and the stack hasn't moved since. Only then may the stack restart from the default
 * branch, because the restart is a force-push and would drop anything that didn't land.
 */
export function landedThrough(clone: string, stack: string, def: string, umbrella: Pick<PrInfo, "state" | "baseRefName" | "headRefOid" | "mergeCommit">): boolean {
  if (umbrella.state !== "MERGED" || umbrella.baseRefName !== def || !umbrella.mergeCommit?.oid) return false;
  const head = run(["git", "-C", clone, "rev-parse", "--verify", "-q", `origin/${stack}`]).stdout.trim();
  return head === umbrella.headRefOid && run(["git", "-C", clone, "merge-base", "--is-ancestor", umbrella.mergeCommit.oid, `origin/${def}`]).code === 0;
}

export function prepareStack(slug: string, def: string, cfg: Config): StackStatus {
  const stack = cfg.stackBranch;
  const base: StackStatus = { status: "ok", stackBranch: stack, defaultBranch: def };
  // Only a PR from the stack into the default branch is the umbrella: merging or closing one into any other
  // branch lands nothing, so it neither restarts the stack nor pauses the repo. Read before fetching, so a
  // merge GitHub reports is already in the clone.
  const latest = prsForHead(slug, stack, "all").find((p) => p.baseRefName === def);
  const clone = ensureClone(slug);
  const umbrella = latest ? { number: latest.number, url: latest.url, state: latest.state } : undefined;

  if (!remoteHas(clone, stack)) {
    runOk(["git", "-C", clone, "push", "--quiet", "origin", `refs/remotes/origin/${def}:refs/heads/${stack}`]);
    fetch(clone);
    return { ...base, status: "created", ahead: 0, behind: 0, detail: `created ${stack} from ${def}` };
  }

  const ahead = count(clone, `origin/${def}..origin/${stack}`);
  if (latest?.state === "CLOSED" && ahead > 0) {
    return { ...base, status: "rejected", ahead, umbrella, detail: `umbrella PR #${latest.number} was closed without merging` };
  }
  if (latest && landedThrough(clone, stack, def, latest)) {
    // Everything on the stack landed (often squash-merged): start a fresh stack from the default branch.
    runOk(["git", "-C", clone, "push", "--quiet", "--force", "origin", `refs/remotes/origin/${def}:refs/heads/${stack}`]);
    fetch(clone);
    return { ...base, status: "reset", ahead: 0, behind: 0, umbrella, detail: `umbrella #${latest.number} merged; restarted ${stack} from ${def}` };
  }

  const behind = count(clone, `origin/${stack}..origin/${def}`);
  if (behind === 0) return { ...base, status: "ok", ahead, behind, umbrella };

  // The default branch moved: merge it into the stack (never rebase; the stack is shared history).
  const tmp = join(PATHS.worktrees, `stack-sync-${slug.replace("/", "-")}-${Date.now()}`);
  runOk(["git", "-C", clone, "worktree", "add", "--detach", tmp, `origin/${stack}`]);
  try {
    const m = run(["git", "-C", tmp, "merge", "--no-ff", "--no-edit", "-m", `Merge ${def} into ${stack}`, `origin/${def}`]);
    if (m.code !== 0) {
      run(["git", "-C", tmp, "merge", "--abort"]);
      return { ...base, status: "conflict", ahead, behind, umbrella, detail: (m.stdout + m.stderr).trim().slice(-1500) };
    }
    runOk(["git", "-C", tmp, "push", "--quiet", "origin", `HEAD:refs/heads/${stack}`]);
    fetch(clone);
    return { ...base, status: "synced", ahead, behind, umbrella, detail: `merged ${behind} new ${def} commit(s) into ${stack}` };
  } finally {
    removeWorktreePath(slug, tmp);
  }
}

/** For a `conflict`: a worktree with the merge of the default branch into the stack left in progress. */
export function syncWorktree(job: Job, cfg: Config): { path: string; conflicted: string[] } {
  const clone = ensureClone(job.repo);
  const path = join(PATHS.worktrees, `${job.id}-sync`);
  if (!existsSync(path)) {
    runOk(["git", "-C", clone, "worktree", "add", "-B", `agent/stack-sync-${job.issue ?? "x"}`, path, `origin/${cfg.stackBranch}`]);
    run(["git", "-C", path, "merge", "--no-ff", "--no-edit", "-m", `Merge ${job.defaultBranch} into ${cfg.stackBranch}`, `origin/${job.defaultBranch}`]);
  }
  const conflicted = runOk(["git", "-C", path, "diff", "--name-only", "--diff-filter=U"]).trim().split("\n").filter(Boolean);
  return { path, conflicted };
}

/** Push a resolved sync worktree to the stack branch, but only as a fast-forward that contains the default branch. */
export function pushSync(job: Job, cfg: Config): string {
  const path = join(PATHS.worktrees, `${job.id}-sync`);
  if (!existsSync(path)) throw new Error("no sync worktree for this job (run `agentctl stack sync <job-id>` first)");
  if (run(["git", "-C", path, "rev-parse", "-q", "--verify", "MERGE_HEAD"]).code === 0) throw new Error("the merge is still in progress: resolve, `git add`, and `git commit` first");
  if (runOk(["git", "-C", path, "status", "--porcelain"]).trim()) throw new Error("the sync worktree has uncommitted changes");
  runOk(["git", "-C", path, "fetch", "origin", "--quiet"]);
  for (const ref of [`origin/${cfg.stackBranch}`, `origin/${job.defaultBranch}`]) {
    if (run(["git", "-C", path, "merge-base", "--is-ancestor", ref, "HEAD"]).code !== 0) throw new Error(`HEAD does not contain ${ref}; refusing to push`);
  }
  runOk(["git", "-C", path, "push", "--quiet", "origin", `HEAD:refs/heads/${cfg.stackBranch}`]);
  removeWorktreePath(job.repo, path);
  return `pushed the resolved merge to ${cfg.stackBranch}`;
}

/** Squash-merge an improvement PR into the stack. Refuses anything that targets another branch. */
export function mergeIntoStack(slug: string, pr: number, cfg: Config): string {
  assertNotSelf(slug);
  const v = prView(slug, pr);
  if (v.baseRefName !== cfg.stackBranch) throw new Error(`refusing: PR #${pr} targets ${v.baseRefName}, not ${cfg.stackBranch}`);
  if (!v.headRefName.startsWith("agent/imp-")) throw new Error(`refusing: PR #${pr} head ${v.headRefName} is not an agent/imp-* branch`);
  if (v.state !== "OPEN") throw new Error(`PR #${pr} is ${v.state}`);
  runOk(["gh", "pr", "merge", String(pr), "--repo", slug, "--squash"], { cwd: tmpdir() });
  run(["gh", "api", "-X", "DELETE", `repos/${slug}/git/refs/heads/${v.headRefName}`]);
  const clone = clonePath(slug);
  run(["git", "-C", clone, "fetch", "origin", "--prune", "--quiet"]);
  deleteLocalBranch(clone, v.headRefName);
  return `squash-merged #${pr} into ${cfg.stackBranch}`;
}

// ---------------------------------------------------------------- umbrella bookkeeping

/**
 * What the umbrella's issue list is built from. Read with `gh api graphql` repository connections, not
 * GitHub search: search lags label edits by seconds to minutes, and a `stack pr` run right after
 * labeling once left an issue out of the umbrella, so merging the umbrella didn't close it.
 */
export type UmbrellaFacts = {
  labeled: { number: number; title: string }[]; // open issues labeled agent:stacked
  umbrellas: { number: number; url: string; state: string; body: string; mergedAt: string | null }[]; // PRs from the stack into the default branch, newest first
  stackedPrs: { number: number; title: string; issue?: number; mergedAt: string }[]; // PRs merged into the stack
};

const q = (s: string) => JSON.stringify(s);

export function umbrellaFactsQuery(repos: { slug: string; defaultBranch: string }[], stackBranch: string): string {
  const blocks = repos.map(({ slug, defaultBranch }, i) => {
    const [owner, name] = slug.split("/");
    return `r${i}: repository(owner: ${q(owner)}, name: ${q(name)}) {
    labeled: issues(labels: ["agent:stacked"], states: OPEN, first: 100) { nodes { number title } }
    umbrellas: pullRequests(headRefName: ${q(stackBranch)}, baseRefName: ${q(defaultBranch)}, first: 5, orderBy: {field: CREATED_AT, direction: DESC}) { nodes { number url state body mergedAt } }
    stackMerged: pullRequests(baseRefName: ${q(stackBranch)}, states: MERGED, first: 100, orderBy: {field: UPDATED_AT, direction: DESC}) { nodes { number title headRefName mergedAt } }
  }`;
  });
  return `query {\n  ${blocks.join("\n  ")}\n}`;
}

export function parseUmbrellaFacts(node: any): UmbrellaFacts | null {
  if (!node) return null;
  return {
    labeled: (node.labeled?.nodes ?? []).map((i: any) => ({ number: i.number, title: i.title ?? "" })),
    umbrellas: (node.umbrellas?.nodes ?? []).map((p: any) => ({ number: p.number, url: p.url, state: p.state, body: p.body ?? "", mergedAt: p.mergedAt ?? null })),
    stackedPrs: (node.stackMerged?.nodes ?? []).map((p: any) => {
      const m = String(p.headRefName ?? "").match(/^agent\/imp-(\d+)$/);
      return { number: p.number, title: p.title ?? "", mergedAt: p.mergedAt, ...(m ? { issue: Number(m[1]) } : {}) };
    }),
  };
}

/** Umbrella facts for several repos in one GraphQL call; a repo GitHub returned nothing for maps to null. */
export function readUmbrellaFacts(repos: { slug: string; defaultBranch: string }[], cfg: Config): (UmbrellaFacts | null)[] {
  if (!repos.length) return [];
  const { data } = graphql(umbrellaFactsQuery(repos, cfg.stackBranch));
  return repos.map((_, i) => parseUmbrellaFacts(data?.[`r${i}`]));
}

const lastMerged = (f: UmbrellaFacts) => f.umbrellas.find((u) => u.state === "MERGED" && u.mergedAt);

/**
 * Open agent:stacked issues that already reached the default branch: their PR was stacked before the
 * last umbrella merged, and nothing for them was stacked since. The umbrella closes the issues it lists,
 * so these are the ones it missed.
 */
export function landedIssues(f: UmbrellaFacts): { number: number; pr: number; umbrella: number }[] {
  const last = lastMerged(f);
  if (!last) return [];
  return f.labeled.flatMap((i) => {
    const prs = f.stackedPrs.filter((p) => p.issue === i.number);
    const before = prs.find((p) => p.mergedAt <= last.mergedAt!);
    return before && !prs.some((p) => p.mergedAt > last.mergedAt!) ? [{ number: i.number, pr: before.number, umbrella: last.number }] : [];
  });
}

/**
 * The issues the umbrella should close: every open agent:stacked issue, plus any issue whose PR was
 * stacked since the last umbrella merged (in case its label is missing), minus the ones already landed.
 */
export function umbrellaEntries(f: UmbrellaFacts): { number: number; title: string }[] {
  const since = lastMerged(f)?.mergedAt;
  const landed = new Set(landedIssues(f).map((l) => l.number));
  const out = new Map(f.labeled.map((i) => [i.number, i]));
  for (const p of f.stackedPrs) if (p.issue && (!since || p.mergedAt > since) && !out.has(p.issue)) out.set(p.issue, { number: p.issue, title: p.title });
  return [...out.values()].filter((i) => !landed.has(i.number)).sort((a, b) => a.number - b.number);
}

/** Entries an umbrella PR body doesn't close yet. */
export function missingFromUmbrella(body: string, entries: { number: number }[]): number[] {
  const listed = new Set([...body.matchAll(/\bCloses #(\d+)\b/gi)].map((m) => Number(m[1])));
  return entries.map((e) => e.number).filter((n) => !listed.has(n));
}

/** Create or refresh the umbrella PR (stack -> default) listing every stacked improvement. */
export function ensureUmbrella(slug: string, def: string, cfg: Config, facts?: UmbrellaFacts): { number: number; url: string; created: boolean; stacked: number } | null {
  const clone = ensureClone(slug);
  const stack = cfg.stackBranch;
  if (!remoteHas(clone, stack) || count(clone, `origin/${def}..origin/${stack}`) === 0) return null;
  const f = facts ?? readUmbrellaFacts([{ slug, defaultBranch: def }], cfg)[0];
  if (!f) throw new Error(`GitHub returned nothing for ${slug}`);
  const stacked = umbrellaEntries(f);
  const vision = JSON.parse(runOk(["gh", "issue", "list", "--repo", slug, "--label", "agent:vision", "--state", "open", "--json", "number", "--limit", "1"]))[0];
  const body = [
    `Improvements made by the build-workflow improvement agent. Each one was filed as an issue, implemented in its own PR into \`${stack}\`, reviewed by a second model, and verified before it was stacked here.`,
    "",
    `**Merging this PR lands all of them on \`${def}\`.** The issues below then close automatically. To drop a change, revert its squash commit on \`${stack}\` before merging. Closing this PR without merging pauses the improvement agent for this repo.`,
    "",
    "## Stacked improvements",
    ...(stacked.length ? stacked.map((i) => `- Closes #${i.number} — ${i.title}`) : ["- (none labeled yet)"]),
    "",
    vision ? `Vision and roadmap: #${vision.number}` : "",
    "",
    "🤖 Generated with [Claude Code](https://claude.com/claude-code)",
  ].join("\n");
  const title = `🤖 Agent improvements (${stacked.length} stacked)`;
  const open = f.umbrellas.find((u) => u.state === "OPEN");
  if (open) {
    runOk(["gh", "pr", "edit", String(open.number), "--repo", slug, "--title", title, "--body-file", "-"], { input: body, cwd: tmpdir() });
    return { number: open.number, url: open.url, created: false, stacked: stacked.length };
  }
  const url = runOk(["gh", "pr", "create", "--repo", slug, "--base", def, "--head", stack, "--title", title, "--body-file", "-"], {
    input: body,
    cwd: tmpdir(),
  }).trim();
  return { number: Number(url.split("/").pop()), url, created: true, stacked: stacked.length };
}

/**
 * Pump step: keep umbrella PRs in line with what's stacked. Refreshes an open umbrella whose body misses
 * a stacked issue, and closes stacked issues an already-merged umbrella should have closed.
 */
export function reconcileUmbrellas(repos: { slug: string; defaultBranch: string }[], cfg: Config, dryRun = false): string[] {
  const facts = readUmbrellaFacts(repos, cfg);
  const out: string[] = [];
  repos.forEach((r, i) => {
    const f = facts[i];
    if (!f) return;
    try {
      for (const l of landedIssues(f)) {
        out.push(`${r.slug}#${l.number}: closed, landed with umbrella #${l.umbrella}`);
        if (dryRun) continue;
        runOk(["gh", "issue", "close", String(l.number), "--repo", r.slug, "--reason", "completed", "--comment",
          `🤖 This landed on \`${r.defaultBranch}\` when umbrella PR #${l.umbrella} merged (it was stacked via #${l.pr}). The umbrella didn't list it, so GitHub didn't close it; closing it now.`]);
      }
      const open = f.umbrellas.find((u) => u.state === "OPEN");
      const missing = open ? missingFromUmbrella(open.body, umbrellaEntries(f)) : [];
      if (open && missing.length) {
        out.push(`${r.slug}: umbrella #${open.number} refreshed to add ${missing.map((n) => `#${n}`).join(", ")}`);
        if (!dryRun) ensureUmbrella(r.slug, r.defaultBranch, cfg, f);
      }
    } catch (e) {
      out.push(`${r.slug}: umbrella check failed: ${(e as Error).message.split("\n")[0]}`);
    }
  });
  return out;
}
