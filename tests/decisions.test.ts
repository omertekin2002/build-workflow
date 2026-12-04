import { afterAll, describe, expect, test } from "bun:test";
import { loadConfig } from "../src/config";
import {
  clip, cleanTitle, expandAnswer, ownerAnswer, parseDecision, recordInVision, renderDecisions, resolveRef, sortDecisions, type Decision,
} from "../src/decisions";
import { selectLaunches, type SelectInput } from "../src/select";
import type { RepoInfo } from "../src/store";

const cfg = loadConfig(undefined, null); // config.json only, not the live owner settings

const BODY = `## Question
Should the phone number stay in the public repo and on the public PDF?

## Options
- **A:** Keep it in both.
- **B:** Remove it from both.
- **C:** Keep it on the PDF only.

## Recommendation
B: keeps personal data out of the public repo.

## Why it matters
Vision: #1, roadmap 10.

## Blocks
#8 and #12

## Context
See main.tex.`;

const VISION = `## What it is
A résumé.

## Roadmap
1. [needs owner: #4] phone number

## Needs the owner
- ❓ #4 Should the phone number stay public?
- ❓ #40 Turkish edition?

## Owner directives
_(empty: write instructions for the agent here)_

## Log
- 2026-10-21: filed #2`;

describe("parseDecision", () => {
  test("reads question, options (relettered), recommendation and blocked issues", () => {
    const d = parseDecision("❓ Phone number?", BODY);
    expect(d.question).toBe("Should the phone number stay in the public repo and on the public PDF?");
    expect(d.options).toEqual(["Keep it in both.", "Remove it from both.", "Keep it on the PDF only."]);
    expect(d.recommendation).toBe("B: keeps personal data out of the public repo.");
    expect(d.blocks).toEqual([8, 12]);
  });
  test("falls back to the title when the body has no Question section", () => {
    expect(parseDecision("❓ [urgent] Redact the public dashboard?", "free text").question).toBe("Redact the public dashboard?");
    expect(cleanTitle("❓ [urgent] X?")).toBe("X?");
  });
  test("'none' under Blocks blocks nothing", () => {
    expect(parseDecision("t", "## Blocks\nnone").blocks).toEqual([]);
  });
});

describe("expandAnswer", () => {
  const opts = ["Keep it in both.", "Remove it from both."];
  test("a bare letter becomes the option it names", () => {
    expect(expandAnswer("b", opts)).toBe("B: Remove it from both.");
    expect(expandAnswer("Option A", opts)).toBe("A: Keep it in both.");
  });
  test("a letter with a remark keeps the remark", () => {
    expect(expandAnswer("B, but only on the PDF", opts)).toBe("B: Remove it from both. — but only on the PDF");
    expect(expandAnswer("A: for now", opts)).toBe("A: Keep it in both. — for now");
  });
  test("an answer that is already expanded is left alone", () => {
    expect(expandAnswer("B: Remove it from both. — but only on the PDF", opts)).toBe("B: Remove it from both. — but only on the PDF");
  });
  test("free text, and letters with no matching option, stay as written", () => {
    expect(expandAnswer("A bit more context please", opts)).toBe("A bit more context please");
    expect(expandAnswer("D", opts)).toBe("D");
    expect(expandAnswer("remove it", opts)).toBe("remove it");
  });
});

describe("recordInVision", () => {
  const d = { number: 4, question: "Should the phone number stay public?", answer: "B: Remove it from both.", date: "2026-10-26" };
  test("adds an Owner decisions section after the directives, drops the Needs-the-owner line, logs it", () => {
    const out = recordInVision(VISION, d);
    expect(out).toContain("## Owner decisions\n\n- **2026-10-26 — you decided (#4):** Should the phone number stay public? → **B: Remove it from both.**\n\n## Log");
    expect(out.indexOf("## Owner directives")).toBeLessThan(out.indexOf("## Owner decisions"));
    expect(out).not.toContain("- ❓ #4 ");
    expect(out).toContain("- ❓ #40 Turkish edition?"); // #40 is not #4
    expect(out).toContain("- 2026-10-21: filed #2\n- 2026-10-26: you decided #4: B: Remove it from both.");
    expect(out).toContain("_(empty: write instructions for the agent here)_"); // directives untouched
  });
  test("is idempotent per decision and appends later ones in order", () => {
    const once = recordInVision(VISION, d);
    expect(recordInVision(once, d)).toBe(once);
    const twice = recordInVision(once, { ...d, number: 40, question: "Turkish edition?", answer: "No" });
    const section = twice.slice(twice.indexOf("## Owner decisions"), twice.indexOf("## Log"));
    expect(section.match(/you decided/g)).toHaveLength(2);
    expect(section.indexOf("(#4)")).toBeLessThan(section.indexOf("(#40)"));
  });
  test("replaces the placeholder in an existing section and flattens multi-line answers", () => {
    const body = "## Owner decisions\n_(none yet: answers you give to `agent:decision` issues are recorded here)_\n\n## Log\n";
    const out = recordInVision(body, { ...d, answer: "Remove it.\nAlso from the README." });
    expect(out).not.toContain("none yet");
    expect(out).toContain("→ **Remove it. / Also from the README.**");
  });
  test("works on a vision issue with no directives or log section", () => {
    expect(recordInVision("## What it is\nx", d)).toContain("## What it is\nx\n\n## Owner decisions\n\n- **2026-10-26");
  });
});

describe("resolveRef", () => {
  const known = ["omertekin2002/resume", "omertekin2002/SignLoop"];
  test("accepts repo#n (any case), owner/repo#n and issue URLs", () => {
    expect(resolveRef(cfg, "resume#7", known)).toEqual({ repo: "omertekin2002/resume", number: 7 });
    expect(resolveRef(cfg, "signloop#31", known)).toEqual({ repo: "omertekin2002/SignLoop", number: 31 });
    expect(resolveRef(cfg, "omertekin2002/resume#7", known)).toEqual({ repo: "omertekin2002/resume", number: 7 });
    expect(resolveRef(cfg, "https://github.com/omertekin2002/resume/issues/7", known)).toEqual({ repo: "omertekin2002/resume", number: 7 });
  });
  test("rejects anything else", () => {
    expect(() => resolveRef(cfg, "resume 7", known)).toThrow();
    expect(() => resolveRef(cfg, "rm -rf /#1", known)).toThrow();
  });
});

describe("ownerAnswer", () => {
  const c = (author: string, body: string) => ({ author, body, createdAt: "2026-10-26T00:00:00Z" });
  test("takes the owner's latest comment, ignoring agents' 🤖 comments and other people", () => {
    expect(ownerAnswer([c("me", "B please"), c("me", "🤖 noted"), c("someone", "A!")], "me")).toBe("B please");
    expect(ownerAnswer([c("me", "🤖 started")], "me")).toBeNull();
  });
  test("unwraps an answer relayed by agentctl decide", () => {
    expect(ownerAnswer([c("me", "**Decision:** B: Remove it.\n\n_@me answered this in the agent digest thread on 2026-10-26._")], "me")).toBe("B: Remove it.");
  });
});

const dec = (repo: string, number: number, over: Partial<Decision> = {}): Decision => ({
  repo, number, title: `❓ q${number}`, labels: ["agent:decision"], createdAt: `2026-10-${10 + number}T00:00:00Z`, url: `https://github.com/${repo}/issues/${number}`,
  question: `q${number}?`, options: [], recommendation: "", blocks: [], urgent: false, ...over,
});

describe("digest decisions", () => {
  test("repos with an urgent decision come first, without repeating repo headers", () => {
    const list = sortDecisions([dec("o/a", 1), dec("o/b", 2), dec("o/a", 3), dec("o/b", 4, { urgent: true })]);
    expect(list.map((d) => `${d.repo}#${d.number}`)).toEqual(["o/b#4", "o/b#2", "o/a#1", "o/a#3"]);
    const text = renderDecisions(list).join("\n");
    expect(text.match(/\*\*b\*\*/g)).toHaveLength(1);
    expect(text).toContain("1. 🔥 **q4?**");
  });
  test("shows options by letter and the agent's suggestion", () => {
    const text = renderDecisions([dec("o/a", 1, { options: ["Keep", "Remove"], recommendation: "B: privacy" })]).join("\n");
    expect(text).toContain("## ❓ Decisions for you (1)");
    expect(text).toContain("   - A: Keep\n   - B: Remove\n   - _Agent suggests:_ B: privacy");
  });
  test("clips long options at a word boundary", () => {
    expect(clip("short")).toBe("short");
    const long = "word ".repeat(60).trim();
    const c = clip(long);
    expect(c.length).toBeLessThanOrEqual(160);
    expect(c.endsWith("word…")).toBe(true);
  });
  test("past the detailed ones, decisions get one line with short options and the suggested letter", () => {
    const list = [dec("o/a", 1, { options: ["Keep"], recommendation: "A" }), dec("o/a", 2, { options: ["Keep it as it is today", "Remove"], recommendation: "B: privacy" })];
    const text = renderDecisions(list, 1).join("\n");
    expect(text).toContain("1. **q1?** ([#1](https://github.com/o/a/issues/1))\n   - A: Keep");
    expect(text).toContain("2. **q2?** ([#2](https://github.com/o/a/issues/2)) — A: Keep it as it is today · B: Remove _(suggests B)_");
  });
  test("says so when nothing is waiting", () => {
    expect(renderDecisions([])).toContain("- nothing to decide");
  });
});

describe("acting on answered decisions", () => {
  const repo = (slug: string): RepoInfo => ({ slug, localPath: `/x/${slug}`, defaultBranch: "main", hasWorkflows: false, pushedAt: "2026-10-01", eligible: true });
  const NOW = Date.parse("2026-10-26T12:00:00Z");
  const base = (over: Partial<SelectInput> = {}): SelectInput => ({
    cfg, now: NOW, slots: 1, repos: [repo("o/a"), repo("o/b")], jobs: [], ready: [], improvements: [], stacked: [],
    pausedRepos: new Set(), planBlocked: new Set(), blockedRepos: new Set(), planAllowed: true, answered: { "o/b": 2 },
    state: { repos: { "o/a": { lastPlannedAt: "2026-10-25T00:00:00Z" }, "o/b": { lastPlannedAt: "2026-10-26T08:00:00Z" } }, plansByDay: {} },
    ...over,
  });
  const capped = { [new Date(NOW).toISOString().slice(0, 10)]: cfg.maxPlansPerDay + 5 };
  test("a repo with answers waiting is planned before one that has waited longer", () => {
    expect(selectLaunches(base()).launches).toEqual([{ mode: "plan", repo: "o/b", reason: "acting on 2 owner decision(s)" }]);
  });
  test("answers to urgent decisions go first", () => {
    const r = selectLaunches(base({ repos: [repo("o/a"), repo("o/b"), repo("o/c")], answered: { "o/b": 2, "o/c": 1 }, answeredUrgent: new Set(["o/c"]) }));
    expect(r.launches.map((l) => l.repo)).toEqual(["o/c"]);
  });
  test("it skips the daily plan cap, while ordinary turns still respect it", () => {
    const state = { ...base().state, plansByDay: capped };
    expect(selectLaunches(base({ state })).launches.map((l) => l.repo)).toEqual(["o/b"]);
    expect(selectLaunches(base({ state, answered: {} })).launches).toEqual([]);
  });
  test("it fills a slot the queued work leaves free, like an ordinary turn, but never takes one from it", () => {
    const improvements = [{ repo: "o/a", number: 9, title: "x", labels: ["agent:improvement"], createdAt: "2026-10-01T00:00:00Z", url: "u" }];
    expect(selectLaunches(base({ slots: 2, improvements })).launches.map((l) => `${l.mode} ${l.repo}: ${l.reason}`))
      .toEqual(["implement o/a: filed improvement", "plan o/b: acting on 2 owner decision(s)"]);
    expect(selectLaunches(base({ slots: 2, improvements, answered: {} })).launches.map((l) => `${l.mode} ${l.repo}: ${l.reason}`))
      .toEqual(["implement o/a: filed improvement", "plan o/b: improvement turn"]);
    expect(selectLaunches(base({ slots: 1, improvements })).launches.map((l) => l.mode)).toEqual(["implement"]);
  });
  test("it still respects quota pacing and the one-plan-at-a-time limit", () => {
    expect(selectLaunches(base({ planAllowed: false })).launches).toEqual([]);
    const running = { id: "j-x-1234", mode: "plan" as const, repo: "o/a", defaultBranch: "main", status: "running" as const, attempt: 1, quotaState: "normal" as const, teamAllowed: false, codexReview: true, createdAt: new Date(NOW - 60_000).toISOString(), notes: [] };
    expect(selectLaunches(base({ slots: 2, jobs: [running] })).launches).toEqual([]);
  });
});

describe("settling decisions after a plan turn", async () => {
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const before = process.env.AGENT_HOME;
  process.env.AGENT_HOME = mkdtempSync(join(tmpdir(), "decisions-test-"));
  afterAll(() => {
    if (before === undefined) delete process.env.AGENT_HOME;
    else process.env.AGENT_HOME = before;
  });
  const d = await import("../src/decisions");
  const rec = (number: number) => ({ number, at: "2026-10-26T12:00:00Z", question: `q${number}?`, answer: `a${number}` });
  writeFileSync(join(process.env.AGENT_HOME!, "decisions.json"), JSON.stringify({ repos: { "o/a": { decidedAt: "2026-10-26T12:00:00Z", decided: [rec(1), rec(2)] } } }));
  test("pending decisions are listed for the plan brief", () => {
    expect(d.pendingCounts()).toEqual({ "o/a": 2 });
    expect(d.describePending("o/a")).toBe("- #1 (answered 2026-10-26): q1?\n  → **a1**\n- #2 (answered 2026-10-26): q2?\n  → **a2**");
    expect(d.describePending("o/b")).toBe("none");
  });
  test("handled ones stop being pending; the rest count a turn and drop out after the limit", () => {
    expect(d.settleDecisions("o/a", [1], "job-1")).toEqual({ handled: [1], left: [2] });
    expect(d.pendingCounts()).toEqual({ "o/a": 1 });
    for (let i = 1; i < d.MAX_DECISION_TURNS; i++) d.settleDecisions("o/a", [], `job-${i + 1}`);
    expect(d.pendingCounts()).toEqual({});
  });
});
