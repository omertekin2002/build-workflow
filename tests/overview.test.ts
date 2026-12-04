import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ownerAttention } from "../src/attention";
import { loadConfig, REPO_ROOT } from "../src/config";
import type { Decision } from "../src/decisions";
import type { IssueRef } from "../src/github";
import { askGithub, buildOverview, issueState, jobView, overviewQueries, type OverviewInput } from "../src/overview";
import type { Job, RepoInfo } from "../src/store";

const cfg = { ...loadConfig(undefined, null), owners: ["o"], exclude: ["o/gone"], stackBranch: "agent/improvements", staleMinutes: 60, launchTimeoutMinutes: 15 };
const NOW = Date.parse("2026-10-26T12:00:00Z");
const iso = (hoursAgo: number) => new Date(NOW - hoursAgo * 3_600_000).toISOString();

const ref = (repo: string, number: number, labels: string[] = [], over: Partial<IssueRef> = {}): IssueRef =>
  ({ repo, number, title: `t${number}`, labels, createdAt: iso(100 - number), url: `https://github.com/${repo}/issues/${number}`, ...over });
const dec = (repo: string, number: number, over: Partial<Decision> = {}): Decision =>
  ({ ...ref(repo, number, ["agent:decision"]), question: `q${number}?`, options: ["Keep", "Remove"], recommendation: "B", blocks: [], urgent: false, ...over });

describe("ownerAttention (shared with the digest)", () => {
  test("lists blockers, local checkouts, decisions, umbrellas and reviews, in the digest's order, with an action each", () => {
    const a = ownerAttention({
      needs: [ref("o/a", 8, ["agent:needs-human"]), ref("o/a", 9, ["agent:needs-human"])],
      review: [ref("o/b", 3, ["agent:review"])],
      stacked: [ref("o/b", 5), ref("o/a", 6), ref("o/a", 7)],
      decisions: [dec("o/a", 4, { blocks: [8] })],
      repoStates: {
        "o/a": { localSync: { status: "diverged", detail: "local main is 1 ahead and 2 behind", at: iso(1) } },
        "o/b": { localSync: { status: "behind-dirty", detail: "uncommitted changes", at: iso(1) } },
        "o/c": { localSync: { status: "in-sync", detail: "ok", at: iso(1) } },
      },
      umbrellaFor: (repo) => (repo === "o/a" ? { number: 12, url: "https://github.com/o/a/pull/12" } : undefined),
    });
    expect(a.map((x) => `${x.kind} ${x.repo}${x.number ? `#${x.number}` : ""}`)).toEqual([
      "needs-human o/a#8", "needs-human o/a#9", "local-checkout o/a", "local-checkout o/b", "decision o/a#4", "umbrella o/a#12", "umbrella o/b", "review o/b#3",
    ]);
    expect(a[0]).toMatchObject({ waitingOn: [4], action: "Answer decision #4: that unblocks it" });
    expect(a[1].waitingOn).toBeUndefined();
    expect(a[2]).toMatchObject({ blocking: true, detail: "local main is 1 ahead and 2 behind" });
    expect(a[3].blocking).toBe(false);
    expect(a[4].action).toContain('agentctl decide a#4 "<answer>"');
    expect(a[5]).toMatchObject({ stacked: 2, title: "2 stacked improvement(s)", action: "Review and merge umbrella PR #12 to land them" });
    expect(a[6]).toMatchObject({ stacked: 1, action: "Nothing to merge yet: the umbrella PR isn't open" });
    expect(a[6].url).toBeUndefined();
    for (const x of a) expect(x.action.length).toBeGreaterThan(10);
  });
});

describe("overview queries", () => {
  const queries = overviewQueries(["o/a", 'o/we"ird'], ["o"], "agent/improvements", "2026-10-19T12:00:00.000Z");
  test("one request with a block per repo, with names quoted", () => {
    const text = queries.repos!;
    expect(text).toContain('r0: repository(owner: "o", name: "a")');
    expect(text).toContain('r1: repository(owner: "o", name: "we\\"ird")');
    expect(text).toContain('headRefName: "agent/improvements"');
    expect(text).toContain('filterBy: {since: "2026-10-19T12:00:00.000Z"}');
    expect(text).not.toContain("search(");
    expect(overviewQueries([], ["o"], "agent/improvements", "2026-10-19T12:00:00.000Z").repos).toBeNull(); // `query { }` isn't valid GraphQL
  });
  test("each of the digest's label searches is its own request", () => {
    expect(queries.searches.map((s) => s.label)).toEqual(["agent:needs-human", "agent:review", "agent:stacked", "agent:decision"]);
    // The same query gh search issues --owner o --state open --label … sends for the digest.
    expect(queries.searches[0].query).toContain('needs0: search(type: ISSUE, first: 100, query: "label:agent:needs-human state:open type:issue user:o")');
    expect(queries.searches[3].query).toMatch(/decision0: search\([^\n]*\.\.\.Hit \.\.\. on Issue \{ body \}/);
    for (const s of queries.searches) {
      expect(s.query.match(/search\(/g)).toHaveLength(1);
      expect(s.query).not.toContain("repository(");
      // GitHub rejects a request that defines a fragment it doesn't use, or uses one it doesn't define.
      expect(s.query).toContain("fragment Hit on Issue");
      expect(s.query).not.toContain("fragment Pr");
    }
    expect(queries.repos).toContain("fragment Pr on PullRequest");
    expect(queries.repos).not.toContain("fragment Hit");
    expect(overviewQueries(["o/a"], ["o", "p"], "agent/improvements", "2026-10-19T12:00:00.000Z").searches.map((s) => s.query.match(/(\w+): search/)![1]))
      .toEqual(["needs0", "review0", "stacked0", "decision0", "needs1", "review1", "stacked1", "decision1"]);
  });
});

describe("issue states and jobs", () => {
  test("labels map to one pipeline state, the most urgent first", () => {
    expect(issueState(["agent:improvement", "agent:needs-human", "agent:working"])).toBe("blocked");
    expect(issueState(["agent:decision"])).toBe("decision");
    expect(issueState(["agent:improvement", "agent:working"])).toBe("working");
    expect(issueState(["agent:improvement", "agent:stacked"])).toBe("stacked");
    expect(issueState(["agent:ready"])).toBe("queued");
    expect(issueState(["bug"])).toBe("other");
  });
  test("jobs past the pump's deadlines are stale; finished ones never are", () => {
    const job = (status: Job["status"], over: Partial<Job> = {}): Job => ({ id: "j-test-1", mode: "implement", repo: "o/a", defaultBranch: "main", status, attempt: 1, quotaState: "normal", teamAllowed: false, codexReview: true, createdAt: iso(2), notes: ["PRIVATE"], ...over });
    expect(jobView(job("launched", { createdAt: iso(0.5) }), cfg, NOW).stale).toBe(true);
    expect(jobView(job("running", { heartbeatAt: iso(0.5) }), cfg, NOW).stale).toBe(false);
    expect(jobView(job("running", { heartbeatAt: iso(1.5) }), cfg, NOW).stale).toBe(true);
    expect(jobView(job("done", { finishedAt: iso(1) }), cfg, NOW).stale).toBe(false);
    expect(JSON.stringify(jobView(job("running"), cfg, NOW))).not.toContain("PRIVATE");
  });
});

describe("buildOverview", () => {
  const repo = (slug: string): RepoInfo => ({ slug, localPath: `/x/${slug}`, defaultBranch: "main", hasWorkflows: false, pushedAt: "", eligible: true });
  const labels = (...names: string[]) => ({ nodes: names.map((name) => ({ name })) });
  const issue = (n: number, ...l: string[]) => ({ number: n, title: `i${n}`, url: `https://github.com/o/a/issues/${n}`, createdAt: iso(100 - n), updatedAt: iso(1), labels: labels(...l) });
  const hit = (repo: string, n: number, ...l: string[]) => ({ ...issue(n, ...l), url: `https://github.com/${repo}/issues/${n}`, repository: { nameWithOwner: repo } });
  const pr = (n: number, head: string, base = "main") => ({ number: n, title: `p${n}`, url: `https://github.com/o/a/pull/${n}`, headRefName: head, baseRefName: base, isDraft: false, createdAt: iso(5), updatedAt: iso(1), author: { login: "o" }, reviewDecision: null });
  const search = (...nodes: any[]) => ({ issueCount: nodes.length, nodes });
  const running: Job = { id: "20261026-1100-implement-a-9-abcd", mode: "implement", repo: "o/a", issue: 9, defaultBranch: "main", status: "running", attempt: 1, quotaState: "normal", teamAllowed: false, codexReview: true, createdAt: iso(1), heartbeatAt: iso(0.1), notes: [] };
  const finished: Job = { ...running, id: "20261020-1100-plan-a-wxyz", mode: "plan", issue: undefined, status: "done", createdAt: iso(30), finishedAt: iso(29), summary: "filed #9" };
  const old: Job = { ...finished, id: "20261001-1100-plan-a-old1", finishedAt: iso(24 * 20) };

  const gh: Record<string, any> = {
    r0: {
      nameWithOwner: "o/a", url: "https://github.com/o/a", defaultBranchRef: { name: "main" },
      openPrs: { totalCount: 4, nodes: [pr(22, "agent/improvements", "release"), pr(21, "agent/imp-9", "agent/improvements"), pr(20, "agent/improvements"), pr(19, "feature")] },
      umbrellas: { nodes: [
        // A PR from the stack into another branch isn't the umbrella: merging it lands nothing on main.
        { number: 22, title: "stray", url: "https://github.com/o/a/pull/22", state: "OPEN", isDraft: false, createdAt: iso(2), mergedAt: null, closedAt: null, baseRefName: "release" },
        { number: 20, title: "🤖 Agent improvements (2 stacked)", url: "https://github.com/o/a/pull/20", state: "OPEN", isDraft: false, createdAt: iso(10), mergedAt: null, closedAt: null, baseRefName: "main" },
        { number: 15, title: "stray, merged", url: "https://github.com/o/a/pull/15", state: "MERGED", isDraft: false, createdAt: iso(30), mergedAt: iso(20), closedAt: iso(20), baseRefName: "release" },
        { number: 10, title: "old", url: "https://github.com/o/a/pull/10", state: "MERGED", isDraft: false, createdAt: iso(200), mergedAt: iso(50), closedAt: iso(50), baseRefName: "main" },
      ] },
      stackMerged: { nodes: [
        { number: 18, title: "p18", url: "https://github.com/o/a/pull/18", mergedAt: iso(3), headRefName: "agent/imp-7" },
        { number: 17, title: "p17", url: "https://github.com/o/a/pull/17", mergedAt: iso(8), headRefName: "agent/imp-6" },
        { number: 9, title: "landed already", url: "https://github.com/o/a/pull/9", mergedAt: iso(60), headRefName: "agent/imp-3" },
      ] },
      merged: { nodes: [
        { number: 18, title: "p18", url: "u", mergedAt: iso(3), baseRefName: "agent/improvements", headRefName: "agent/imp-7" },
        { number: 10, title: "old", url: "u", mergedAt: iso(50), baseRefName: "main", headRefName: "agent/improvements" },
        { number: 2, title: "ancient", url: "u", mergedAt: iso(24 * 30), baseRefName: "main", headRefName: "x" },
      ] },
      openIssues: { totalCount: 8, nodes: [
        issue(1, "agent:vision"), issue(6, "agent:improvement", "agent:stacked"), issue(7, "agent:improvement", "agent:stacked"),
        issue(8, "agent:needs-human"), issue(9, "agent:improvement", "agent:working"), issue(11, "agent:improvement"), issue(12, "agent:ready"), issue(13, "bug"),
      ] },
      closedIssues: { nodes: [
        { number: 5, title: "decided", url: "u", closedAt: iso(2), stateReason: "COMPLETED", labels: labels("agent:decision") },
        { number: 4, title: "long ago", url: "u", closedAt: iso(24 * 10), stateReason: "COMPLETED", labels: labels() },
      ] },
    },
    needs0: search(hit("o/a", 8, "agent:needs-human"), hit("o/gone", 3, "agent:needs-human")),
    review0: search(),
    stacked0: search(hit("o/a", 6, "agent:stacked"), hit("o/a", 7, "agent:stacked"), hit("o/gone", 4, "agent:stacked")),
    decision0: search({ ...hit("o/a", 14, "agent:decision"), title: "❓ Keep it?", body: "## Question\nKeep it?\n\n## Options\n- A: yes\n- B: no\n\n## Blocks\n#8" }, { ...hit("o/gone", 2, "agent:decision"), body: "" }),
  };
  const input = (over: Partial<OverviewInput> = {}): OverviewInput => ({
    cfg, now: NOW, windowDays: 7, repos: [repo("o/a"), repo("o/b")], reposCachedAt: iso(1), gh, ghErrors: [{ message: "Could not resolve to a Repository with the name 'o/b'.", path: ["r1"] }],
    jobs: [running, finished, old], state: { repos: { "o/a": { localSync: { status: "in-sync", detail: "ok", at: iso(1) } } }, plansByDay: {} },
    pending: { "o/a": [{ number: 5, at: iso(2), question: "Keep it?", answer: "A: yes" }] }, paused: false, configured: true, ...over,
  });

  test("needs-you matches the digest's list, minus repos outside the pipeline's scope", () => {
    const o = buildOverview(input());
    expect(o.attention.map((a) => `${a.kind} ${a.repo}#${a.number}`)).toEqual(["needs-human o/a#8", "decision o/a#14", "umbrella o/a#20"]);
    expect(o.attention[0].waitingOn).toEqual([14]);
    expect(o.outOfScope.attention).toBe(0); // o/gone is excluded, so the digest leaves out its needs-human, umbrella and decision too
    expect(JSON.stringify(o)).not.toContain("o/gone");
    expect(o.github).toEqual({ available: true, errors: ["Could not resolve to a Repository with the name 'o/b'."], truncated: [] });
  });

  test("per repo: umbrella first, what's stacked since the last merged umbrella, the queue, and links between issues, jobs and PRs", () => {
    const a = buildOverview(input()).repos[0];
    expect(a.available).toBe(true);
    expect(a.vision).toEqual({ number: 1, title: "i1", url: "https://github.com/o/a/issues/1" });
    expect(a.openPrs.map((p) => `${p.number} ${p.kind}${p.issue ? ` #${p.issue}` : ""}`)).toEqual(["20 umbrella", "22 other", "21 improvement #9", "19 other"]);
    expect(a.umbrella?.number).toBe(20);
    expect(a.lastUmbrella).toMatchObject({ number: 10, state: "MERGED" });
    expect(a.stackedPrs.map((p) => [p.number, p.issue])).toEqual([[17, 6], [18, 7]]);
    expect(a.issues.stacked.map((i) => i.number)).toEqual([6, 7]);
    expect(a.issues.working[0]).toMatchObject({ number: 9, job: { id: running.id, stale: false }, pr: { number: 21 } });
    expect(a.issues.queued.map((i) => `${i.number} ${i.queue}`)).toEqual(["12 task", "11 implement"]); // the pump's order
    expect(a.issues.blocked[0]).toMatchObject({ number: 8, waitingOn: [14] });
    expect(a.issues.other.map((i) => i.number)).toEqual([13]);
    expect(a.hold).toBe(`One job per repo: queued work waits for implement job ${running.id}`);
    expect(a.resolved.issues.map((i) => i.number)).toEqual([5]);
    expect(a.resolved.prs.map((p) => `${p.number} ${p.intoStack}`)).toEqual(["18 true", "10 false"]);
    expect(a.jobs.active.map((j) => j.id)).toEqual([running.id]);
    expect(a.jobs.recent.map((j) => j.id)).toEqual([finished.id]);
    expect(a.pendingAnswers).toEqual([{ number: 5, question: "Keep it?", answer: "A: yes", at: iso(2) }]);
    expect(a.attention.map((x) => x.kind)).toEqual(["needs-human", "decision", "umbrella"]);
  });

  test("a repo GitHub returned nothing for is unavailable, with the reason, but keeps its local readings", () => {
    const b = buildOverview(input({ jobs: [{ ...running, repo: "o/b" }] })).repos[1];
    expect(b).toMatchObject({ slug: "o/b", available: false, error: "Could not resolve to a Repository with the name 'o/b'.", umbrella: null, openPrs: [] });
    expect(b.jobs.active).toHaveLength(1);
  });

  test("paused and rejected stacks say why the queue isn't moving", () => {
    const paused = structuredClone(gh);
    paused.r0.openIssues.nodes[0].labels = labels("agent:vision", "agent:paused");
    expect(buildOverview(input({ gh: paused, jobs: [] })).repos[0]).toMatchObject({ paused: true, hold: "The improvement agent is paused here (agent:paused on the vision issue)" });
    const rejected = structuredClone(gh);
    rejected.r0.umbrellas.nodes = rejected.r0.umbrellas.nodes.map((p: any) => (p.number === 20 ? { ...p, state: "CLOSED", closedAt: iso(1) } : p));
    expect(buildOverview(input({ gh: rejected, jobs: [] })).repos[0].hold).toBe("Umbrella PR #20 was closed without merging, so the improvement agent is paused here");
    const diverged = input({ jobs: [], state: { repos: { "o/a": { localSync: { status: "diverged", detail: "1 ahead, 1 behind", at: iso(1) } } }, plansByDay: {} } });
    const o = buildOverview(diverged);
    expect(o.repos[0].hold).toBe("Agents skip this repo until your local checkout is reconciled with origin");
    expect(o.attention.some((a) => a.kind === "local-checkout" && a.blocking)).toBe(true);
  });

  test("without GitHub: every repo is unavailable and only local items are listed", () => {
    const o = buildOverview(input({ gh: null, ghErrors: [{ message: "gh api graphql failed (1): network down" }],
      state: { repos: { "o/a": { localSync: { status: "error", detail: "git fetch failed", at: iso(1) } } }, plansByDay: {} } }));
    expect(o.github.available).toBe(false);
    expect(o.github.errors).toEqual(["gh api graphql failed (1): network down"]);
    expect(o.repos.every((r) => !r.available && r.error === "GitHub unavailable")).toBe(true);
    expect(o.attention.map((a) => a.kind)).toEqual(["local-checkout"]);
    expect(o.repos[0].jobs.active).toHaveLength(1);
  });

  describe("askGithub: the separate answers joined into one record", () => {
    const queries = overviewQueries(["o/a", "o/b"], ["o"], "agent/improvements", iso(24 * 7));
    const keyOf = (query: string) => query.match(/(\w+): search/)?.[1];
    const answer = (query: string) => {
      const key = keyOf(query);
      return key ? { data: { [key]: gh[key] }, errors: [] } : { data: { r0: gh.r0, r1: null }, errors: [{ message: "Could not resolve to a Repository with the name 'o/b'.", path: ["r1"] }] };
    };
    const failing = (...keys: string[]) => async (query: string) => {
      if (keys.includes(keyOf(query) ?? "repos")) throw new Error("gh api graphql failed (1): gh: HTTP 502");
      return answer(query);
    };

    test("every request answered: the same overview as one record with everything in it", async () => {
      const sent: string[] = [];
      const joined = await askGithub(queries, async (query) => (sent.push(query), answer(query)));
      expect(sent).toHaveLength(5);
      expect(buildOverview(input(joined))).toEqual(buildOverview(input()));
    });

    test("a search that fails leaves the repos as they are, and \"needs you\" with local items only", async () => {
      const o = buildOverview(input({ ...(await askGithub(queries, failing("stacked0"))),
        state: { repos: { "o/a": { localSync: { status: "error", detail: "git fetch failed", at: iso(1) } } }, plansByDay: {} } }));
      expect(o.github).toEqual({ available: false, errors: ["Could not resolve to a Repository with the name 'o/b'.", "agent:stacked search: gh api graphql failed (1): gh: HTTP 502"], truncated: [] });
      expect(o.attention.map((a) => a.kind)).toEqual(["local-checkout"]);
      expect(o.repos[0]).toMatchObject({ available: true, umbrella: { number: 20 }, openPrCount: 4 });
      expect(o.repos[0].issues.stacked.map((i) => i.number)).toEqual([6, 7]);
    });

    test("without the repos the searches aren't used: they'd list stacked work as having no umbrella PR", async () => {
      const joined = await askGithub(queries, failing("repos"));
      expect(joined).toEqual({ gh: null, ghErrors: [{ message: "repos: gh api graphql failed (1): gh: HTTP 502" }] });
      const o = buildOverview(input(joined));
      expect(o.github.available).toBe(false);
      expect(o.attention).toEqual([]);
    });

    test("no repos in scope: only the searches are sent", async () => {
      const sent: string[] = [];
      const joined = await askGithub(overviewQueries([], ["o"], "agent/improvements", iso(24 * 7)), async (query) => (sent.push(query), answer(query)));
      expect(sent).toHaveLength(4);
      expect(Object.keys(joined.gh!).sort()).toEqual(["decision0", "needs0", "review0", "stacked0"]);
      expect(joined.ghErrors).toEqual([]);
    });
  });

  test("a search with more results than it returned is reported as truncated", () => {
    const big = { ...gh, needs0: { ...gh.needs0, issueCount: 250 } };
    expect(buildOverview(input({ gh: big })).github.truncated).toEqual(["agent:needs-human search (250 results, first 2 used)"]);
  });
});

describe("overview is read-only", () => {
  test("it never writes pipeline state or edits GitHub", () => {
    const src = ["src/overview.ts", "src/attention.ts"].map((f) => readFileSync(join(REPO_ROOT, f), "utf8")).join("\n");
    for (const w of ["writeJson", "saveState", "saveIndex", "saveJob", "settleDecisions", "editLabels", "comment(", "writeFileSync", "runOk(", "syncLocalCheckout"]) expect(src).not.toContain(w);
  });
});
