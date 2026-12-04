import { describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runOk } from "../src/sh";
import { landedThrough, landedIssues, missingFromUmbrella, parseUmbrellaFacts, umbrellaEntries, umbrellaFactsQuery, type UmbrellaFacts } from "../src/stack";

const at = (h: number) => `2026-10-26T${String(h).padStart(2, "0")}:00:00Z`;
const umbrella = (number: number, state: string, mergedAt: string | null = null, body = "") => ({ number, url: `u${number}`, state, body, mergedAt });
const pr = (number: number, issue: number, mergedAt: string) => ({ number, title: `t${issue}`, issue, mergedAt });
const facts = (over: Partial<UmbrellaFacts>): UmbrellaFacts => ({ labeled: [], umbrellas: [], stackedPrs: [], ...over });

describe("umbrella bookkeeping", () => {
  test("the query reads repository connections, not search, and parses issue numbers from agent/imp-* heads", () => {
    const query = umbrellaFactsQuery([{ slug: "o/a", defaultBranch: "main" }, { slug: "o/b", defaultBranch: "master" }], "agent/improvements");
    expect(query).toContain('issues(labels: ["agent:stacked"], states: OPEN');
    // Only a PR from the stack into the repo's default branch is its umbrella.
    expect(query).toContain('r0: repository(owner: "o", name: "a")');
    expect(query).toContain('umbrellas: pullRequests(headRefName: "agent/improvements", baseRefName: "main",');
    expect(query).toContain('umbrellas: pullRequests(headRefName: "agent/improvements", baseRefName: "master",');
    expect(query).not.toContain("search(");
    const f = parseUmbrellaFacts({
      labeled: { nodes: [{ number: 8, title: "docs" }] },
      umbrellas: { nodes: [{ number: 4, url: "u4", state: "MERGED", body: "Closes #2", mergedAt: at(19) }] },
      stackMerged: { nodes: [{ number: 9, title: "docs", headRefName: "agent/imp-8", mergedAt: at(14) }, { number: 10, title: "x", headRefName: "agent/stack-sync-3", mergedAt: at(15) }] },
    })!;
    expect(f.stackedPrs.map((p) => p.issue)).toEqual([8, undefined]);
    expect(parseUmbrellaFacts(null)).toBeNull();
  });

  test("an issue stacked before the umbrella merged, but missing from it, has landed", () => {
    // ai-quota-dashboard on 2026-10-26: #9 (issue #8) stacked at 14:24, umbrella #4 listed only #2 and #5, merged at 19:07.
    const f = facts({ labeled: [{ number: 8, title: "docs" }], umbrellas: [umbrella(4, "MERGED", at(19))], stackedPrs: [pr(9, 8, at(14)), pr(6, 5, at(7))] });
    expect(landedIssues(f)).toEqual([{ number: 8, pr: 9, umbrella: 4 }]);
    expect(umbrellaEntries(f)).toEqual([]);
  });

  test("an issue stacked again after the umbrella merged hasn't landed", () => {
    const f = facts({ labeled: [{ number: 8, title: "docs" }], umbrellas: [umbrella(4, "MERGED", at(12))], stackedPrs: [pr(11, 8, at(13)), pr(9, 8, at(10))] });
    expect(landedIssues(f)).toEqual([]);
    expect(umbrellaEntries(f).map((e) => e.number)).toEqual([8]);
  });

  test("nothing has landed before any umbrella merged", () => {
    expect(landedIssues(facts({ labeled: [{ number: 8, title: "d" }], umbrellas: [umbrella(4, "OPEN")], stackedPrs: [pr(9, 8, at(14))] }))).toEqual([]);
    expect(landedIssues(facts({ labeled: [{ number: 8, title: "d" }], umbrellas: [umbrella(4, "CLOSED")], stackedPrs: [pr(9, 8, at(14))] }))).toEqual([]);
  });

  test("the umbrella lists PRs stacked since the last merge even before their issue's label shows up", () => {
    const f = facts({
      labeled: [{ number: 2, title: "parsing" }],
      umbrellas: [umbrella(12, "OPEN"), umbrella(4, "MERGED", at(10))],
      stackedPrs: [pr(13, 8, at(14)), pr(3, 2, at(11)), pr(9, 7, at(9))],
    });
    expect(umbrellaEntries(f)).toEqual([{ number: 2, title: "parsing" }, { number: 8, title: "t8" }]);
  });

  test("a body missing a stacked issue needs a refresh", () => {
    const body = "## Stacked improvements\n- Closes #2 — a\n- Closes #5 — b\n\nVision and roadmap: #1";
    expect(missingFromUmbrella(body, [{ number: 2 }, { number: 5 }, { number: 8 }])).toEqual([8]);
    expect(missingFromUmbrella(body, [{ number: 2 }, { number: 5 }])).toEqual([]);
    expect(missingFromUmbrella("- Closes #25 — c", [{ number: 2 }])).toEqual([2]);
  });
});

describe("restarting the stack", () => {
  // A clone whose origin/main and origin/agent/improvements are set by hand, like after a fetch.
  function setup() {
    const clone = join(realpathSync(mkdtempSync(join(tmpdir(), "stack-"))), "clone");
    const git = (...a: string[]) => runOk(["git", "-C", clone, "-c", "user.email=t@t", "-c", "user.name=t", ...a]).trim();
    runOk(["git", "init", "-q", "-b", "main", clone]);
    const commit = (file: string) => {
      writeFileSync(join(clone, file), file);
      git("add", file);
      git("commit", "-qm", file);
      return git("rev-parse", "HEAD");
    };
    const base = commit("a");
    const stacked = commit("b"); // an improvement on the stack
    const setRemote = (branch: string, oid: string) => git("update-ref", `refs/remotes/origin/${branch}`, oid);
    setRemote("agent/improvements", stacked);
    return { clone, git, commit, base, stacked, setRemote };
  }
  const umbrella = (over: Record<string, unknown>) => ({ state: "MERGED", baseRefName: "main", headRefOid: "", mergeCommit: null, ...over }) as any;

  test("only once the umbrella's merge is on the default branch", () => {
    const { clone, git, commit, base, stacked, setRemote } = setup();
    git("checkout", "-q", "-b", "release", base);
    const intoRelease = commit("c"); // a PR from the stack merged into some other branch
    setRemote("main", base);
    expect(landedThrough(clone, "agent/improvements", "main", umbrella({ baseRefName: "release", headRefOid: stacked, mergeCommit: { oid: intoRelease } }))).toBe(false);
    // Says it merged into main, but main doesn't have the merge (not fetched yet, or main was reset).
    expect(landedThrough(clone, "agent/improvements", "main", umbrella({ headRefOid: stacked, mergeCommit: { oid: intoRelease } }))).toBe(false);
    expect(landedThrough(clone, "agent/improvements", "main", umbrella({ headRefOid: stacked }))).toBe(false);
    setRemote("main", stacked); // merged into main
    expect(landedThrough(clone, "agent/improvements", "main", umbrella({ headRefOid: stacked, mergeCommit: { oid: stacked } }))).toBe(true);
    expect(landedThrough(clone, "agent/improvements", "main", umbrella({ state: "CLOSED", headRefOid: stacked, mergeCommit: { oid: stacked } }))).toBe(false);
  });

  test("not when the stack moved after the umbrella merged", () => {
    const { clone, git, commit, stacked, setRemote } = setup();
    setRemote("main", stacked);
    git("checkout", "-q", "-b", "later", stacked);
    setRemote("agent/improvements", commit("d")); // stacked after the owner merged
    expect(landedThrough(clone, "agent/improvements", "main", umbrella({ headRefOid: stacked, mergeCommit: { oid: stacked } }))).toBe(false);
  });
});
