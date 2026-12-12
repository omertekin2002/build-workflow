import { describe, expect, test } from "bun:test";
import { loadConfig } from "../src/config";
import type { IssueRef } from "../src/github";
import { reviewCommand } from "../src/helpers";
import { render } from "../src/jobs";
import { assessQuota, projectWeek } from "../src/quota";
import { parseSlug } from "../src/repos";
import { selectLaunches, type SelectInput } from "../src/select";
import { JOB_ID_RE, newJobId, slugify, type Job, type RepoInfo } from "../src/store";

const cfg = loadConfig(undefined, null); // config.json only, not the live owner settings
const NOW = Date.parse("2026-10-20T12:00:00Z");
const H = 3_600_000;

const quotaData = (fiveUsed: number, weekUsed: number, weekLeftH: number, codex = { five: 10, week: 10 }) => ({
  accounts: [
    {
      provider: "claude",
      fetchedAt: NOW,
      windows: [
        { id: "five_hour", usedPct: fiveUsed, resetsAt: NOW + 2 * H, windowSec: 18000 },
        { id: "seven_day", usedPct: weekUsed, resetsAt: NOW + weekLeftH * H, windowSec: 604800 },
      ],
    },
    {
      provider: "openai",
      fetchedAt: NOW,
      windows: [
        { id: "primary", usedPct: codex.five, resetsAt: NOW + H, windowSec: 18000 },
        { id: "secondary", usedPct: codex.week, resetsAt: NOW + 100 * H, windowSec: 604800 },
      ],
    },
  ],
});

describe("assessQuota", () => {
  test("unknown when the dashboard has no Claude account", () => {
    expect(assessQuota({ accounts: [] }, NOW, cfg).state).toBe("unknown");
  });
  test("exhausted at the 5-hour stop line or the weekly budget", () => {
    expect(assessQuota(quotaData(95, 10, 100), NOW, cfg).state).toBe("exhausted");
    expect(assessQuota(quotaData(5, 81, 100), NOW, cfg).maxWorkers).toBe(0);
  });
  test("tight when ahead of the weekly pace", () => {
    // 2 days into the week: pace = 80 * 2/7 ≈ 23%; 45% used is well ahead of it.
    const q = assessQuota(quotaData(5, 45, 120), NOW, cfg);
    expect(q.state).toBe("tight");
    expect(q.maxWorkers).toBe(1);
  });
  test("ample when far under pace, and near the reset with budget left", () => {
    expect(assessQuota(quotaData(5, 10, 24), NOW, cfg).state).toBe("ample"); // pace ≈ 69%
    expect(assessQuota(quotaData(5, 50, 10), NOW, cfg).teamAllowed).toBe(true); // reset in 10h, 30 pts unused
  });
  test("5-hour thresholds, even at 0, don't apply when the account reports no 5-hour window", () => {
    const noFive: any = quotaData(5, 10, 24);
    noFive.accounts[0].windows = noFive.accounts[0].windows.filter((w: { id: string }) => w.id !== "five_hour");
    const zero = { ...cfg, quota: { ...cfg.quota, fiveHourStopPct: 0, fiveHourTightPct: 0 } };
    expect(assessQuota(noFive, NOW, zero).state).toBe("ample");
    expect(assessQuota(quotaData(5, 10, 24), NOW, zero).state).toBe("exhausted"); // with a 5-hour window, 0 means always
  });
  test("aheadOfPacePct sets how far ahead of the weekly pace counts as tight", () => {
    // 2 days into the week: pace ≈ 23%; 30% used is 7 points ahead.
    expect(assessQuota(quotaData(5, 30, 120), NOW, cfg).state).toBe("normal");
    expect(assessQuota(quotaData(5, 30, 120), NOW, { ...cfg, quota: { ...cfg.quota, aheadOfPacePct: 5 } }).state).toBe("tight");
  });
  test("codex review is gated on Codex quota", () => {
    expect(assessQuota(quotaData(5, 30, 80, { five: 90, week: 10 }), NOW, cfg).codexReview).toBe(false);
    expect(assessQuota(quotaData(5, 30, 80), NOW, cfg).codexReview).toBe(true);
  });
  test("codex review stays available while any ChatGPT account has room (CLIProxyAPI moves off a full one)", () => {
    const twoAccounts = (second: { five: number; week: number; limitReached?: boolean }, first = { five: 90, week: 10 }) => {
      const d: any = quotaData(5, 30, 80, first);
      d.accounts.push({
        provider: "openai",
        fetchedAt: NOW,
        limitReached: second.limitReached,
        windows: [
          { id: "primary", usedPct: second.five, resetsAt: NOW + H, windowSec: 18000 },
          { id: "secondary", usedPct: second.week, resetsAt: NOW + 100 * H, windowSec: 604800 },
        ],
      });
      return assessQuota(d, NOW, cfg);
    };
    const q = twoAccounts({ five: 20, week: 30 });
    expect(q.codexReview).toBe(true); // the first account is over the 5-hour line, the second isn't
    expect(q.detail).toContain("Codex 5h 90% · week 10% | 5h 20% · week 30%");
    expect(twoAccounts({ five: 20, week: 95 }).codexReview).toBe(false); // both full
    expect(twoAccounts({ five: 20, week: 30, limitReached: true }).codexReview).toBe(false);
    expect(assessQuota({ accounts: quotaData(5, 30, 80).accounts.slice(0, 1) }, NOW, cfg).codexReview).toBe(false); // no ChatGPT account
  });
  test("the Gemini council member is left out when Gemini quota is low or unreadable", () => {
    // Shaped like ai-quota-dashboard's Antigravity account.
    const withGemini = (windows: { id: string; usedPct: number | null; windowSec: number | null }[], extra = {}) => {
      const d: any = quotaData(5, 30, 80);
      d.accounts.push({ provider: "antigravity", fetchedAt: NOW, windows: windows.map((w) => ({ resetsAt: NOW + 50 * H, ...w })), ...extra });
      return assessQuota(d, NOW, cfg).geminiSkip;
    };
    const ok = [
      { id: "3p-weekly", usedPct: 100, windowSec: 604800 },
      { id: "gemini-5h", usedPct: 20, windowSec: 18000 },
      { id: "gemini-weekly", usedPct: 60, windowSec: 604800 },
    ];
    // Room left; Claude & GPT through Antigravity being full (limitReached) doesn't matter here.
    expect(withGemini(ok, { limitReached: true })).toBeUndefined();
    // The reading from 2026-11-20, when the Gemini member hung on a sign-in prompt instead of answering.
    expect(withGemini([...ok.slice(0, 2), { id: "gemini-weekly", usedPct: 98.5586495, windowSec: 604800 }])).toBe("Gemini weekly 99% used");
    expect(withGemini([ok[0], { id: "gemini-5h", usedPct: 85, windowSec: 18000 }, ok[2]])).toBe("Gemini 5h 85% used");
    expect(withGemini([ok[0], ok[1], { id: "gemini-weekly", usedPct: 89.9, windowSec: 604800 }])).toBeUndefined();
    // Gemini 4 Argon has its own bucket; the member runs Gemini 4 Neon.
    expect(withGemini([...ok, { id: "gemini-argon-wtu-weekly", usedPct: 99, windowSec: 604800 }])).toBeUndefined();
    // No reading: no Antigravity account, a login error with no windows, or only empty Gemini windows.
    expect(assessQuota(quotaData(5, 30, 80), NOW, cfg).geminiSkip).toBe("no Gemini quota reading");
    expect(withGemini([], { error: "Google login expired" })).toBe("no Gemini quota reading");
    expect(withGemini([{ id: "gemini-weekly", usedPct: null, windowSec: 604800 }])).toBe("no Gemini quota reading");
  });
  test("stale readings are unknown", () => {
    const d = quotaData(5, 30, 80);
    d.accounts[0].fetchedAt = NOW - 5 * H;
    expect(assessQuota(d, NOW, cfg).state).toBe("unknown");
  });
});

const repo = (slug: string, extra: Partial<RepoInfo> = {}): RepoInfo => ({
  slug, localPath: `/x/${slug}`, defaultBranch: "main", hasWorkflows: false, pushedAt: "2026-10-01", eligible: true, ...extra,
});
const issue = (r: string, n: number, labels: string[], createdAt = "2026-10-01T00:00:00Z"): IssueRef => ({
  repo: r, number: n, title: `issue ${n}`, labels, createdAt, url: `https://github.com/${r}/issues/${n}`,
});
const job = (r: string, extra: Partial<Job> = {}): Job => ({
  id: `j-${r.replace("/", "-")}-${Math.random().toString(36).slice(2, 6)}`, mode: "implement", repo: r, defaultBranch: "main",
  status: "running", attempt: 1, quotaState: "normal", teamAllowed: false, codexReview: true, createdAt: new Date(NOW - H).toISOString(), notes: [], ...extra,
});
const base = (over: Partial<SelectInput> = {}): SelectInput => ({
  cfg, now: NOW, slots: 2, repos: [repo("o/a"), repo("o/b"), repo("o/c")], jobs: [], ready: [], improvements: [], stacked: [],
  pausedRepos: new Set(), planBlocked: new Set(), blockedRepos: new Set(), planAllowed: true, state: { repos: {}, plansByDay: {} }, ...over,
});

describe("selectLaunches", () => {
  test("owner-approved tasks come before improvements, one job per repo", () => {
    const { launches, waiting } = selectLaunches(base({
      ready: [issue("o/a", 1, ["agent:ready"])],
      improvements: [issue("o/a", 2, ["agent:improvement"]), issue("o/b", 3, ["agent:improvement"])],
    }));
    expect(waiting).toEqual(["o/a#2"]);
    expect(launches.map((l) => `${l.mode}:${l.repo}#${l.issue}`)).toEqual(["task:o/a#1", "implement:o/b#3"]);
  });
  test("skips claimed, stacked, blocked, busy and recently handled issues", () => {
    const { launches } = selectLaunches(base({
      jobs: [job("o/c", { status: "running" }), job("o/b", { status: "done", issue: 9, finishedAt: new Date(NOW - 5 * 60_000).toISOString() })],
      improvements: [
        issue("o/a", 1, ["agent:improvement", "agent:working"]),
        issue("o/a", 2, ["agent:improvement", "agent:stacked"]),
        issue("o/a", 3, ["agent:improvement", "agent:needs-human"]),
        issue("o/b", 9, ["agent:improvement"]), // finished 5 min ago: search may lag
        issue("o/c", 4, ["agent:improvement"]), // repo busy
      ],
    }));
    expect(launches.filter((l) => l.mode !== "plan")).toEqual([]);
  });
  test("improvement turns: never-planned repos first, then CI and activity", () => {
    const { launches } = selectLaunches(base({
      repos: [repo("o/a"), repo("o/b", { hasWorkflows: true }), repo("o/c", { pushedAt: "2026-10-19" })],
      state: { repos: { "o/a": { lastPlannedAt: "2026-10-19T00:00:00Z" } }, plansByDay: {} },
    }));
    expect(launches).toEqual([{ mode: "plan", repo: "o/b", reason: "improvement turn" }]); // maxConcurrentPlans = 1
  });
  test("work waiting behind a job in its own repo doesn't hold back improvement turns elsewhere", () => {
    // o/a runs #1; #2 (filed in the same turn) can't start until it finishes. The free slot goes to a plan.
    const { launches, waiting } = selectLaunches(base({
      jobs: [job("o/a", { issue: 1 })],
      improvements: [issue("o/a", 1, ["agent:improvement", "agent:working"]), issue("o/a", 2, ["agent:improvement"])],
    }));
    expect(waiting).toEqual(["o/a#2"]);
    expect(launches).toEqual([{ mode: "plan", repo: "o/b", reason: "improvement turn" }]);
  });
  test("a plan can take a slot an improvement left free in the same tick", () => {
    const { launches } = selectLaunches(base({ improvements: [issue("o/a", 1, ["agent:improvement"])] }));
    expect(launches.map((l) => `${l.mode}:${l.repo}`)).toEqual(["implement:o/a", "plan:o/b"]);
  });
  test("work waiting for a free slot still comes before any improvement turn", () => {
    const { launches, waiting } = selectLaunches(base({
      slots: 1,
      improvements: [issue("o/a", 1, ["agent:improvement"]), issue("o/b", 2, ["agent:improvement"])],
    }));
    expect(waiting).toEqual([]);
    expect(launches.map((l) => `${l.mode}:${l.repo}#${l.issue}`)).toEqual(["implement:o/a#1"]);
  });
  test("no improvement turn while a filed improvement is unstacked, the stack is full, or the repo is paused", () => {
    const stacked = Array.from({ length: cfg.maxStackedPerRepo }, (_, i) => issue("o/b", 100 + i, ["agent:stacked"]));
    const { launches } = selectLaunches(base({
      improvements: [issue("o/a", 1, ["agent:improvement", "agent:working"])],
      jobs: [job("o/a", { issue: 1 })],
      stacked,
      pausedRepos: new Set(["o/c"]),
    }));
    expect(launches).toEqual([]);
  });
  test("allows the last daily plan, then stops at or above the cap", () => {
    const day = new Date(NOW).toISOString().slice(0, 10);
    const r = selectLaunches(base({ state: { repos: {}, plansByDay: { [day]: cfg.maxPlansPerDay - 1 } } }));
    expect(r.launches).toEqual([{ mode: "plan", repo: "o/a", reason: "improvement turn" }]);
    for (const count of [cfg.maxPlansPerDay, cfg.maxPlansPerDay + 1]) {
      expect(selectLaunches(base({ state: { repos: {}, plansByDay: { [day]: count } } })).launches).toEqual([]);
    }
  });
  test("does not exceed the daily cap when several plan slots are free", () => {
    const day = new Date(NOW).toISOString().slice(0, 10);
    const r = selectLaunches(base({
      cfg: { ...cfg, maxConcurrentPlans: 3 }, slots: 3,
      state: { repos: {}, plansByDay: { [day]: cfg.maxPlansPerDay - 1 } },
    }));
    expect(r.launches).toHaveLength(1);
    expect(r.launches[0].mode).toBe("plan");
  });
  test("the daily plan allowance resets at midnight UTC", () => {
    const state = { repos: {}, plansByDay: { "2026-10-20": cfg.maxPlansPerDay } };
    expect(selectLaunches(base({ now: Date.parse("2026-10-20T23:59:59Z"), state })).launches).toEqual([]);
    expect(selectLaunches(base({ now: Date.parse("2026-10-21T00:00:00Z"), state })).launches.map((l) => l.mode)).toEqual(["plan"]);
  });
  test("tasks and filed improvements still launch after the daily plan cap", () => {
    const day = new Date(NOW).toISOString().slice(0, 10);
    const r = selectLaunches(base({
      state: { repos: {}, plansByDay: { [day]: cfg.maxPlansPerDay } },
      ready: [issue("o/a", 1, ["agent:ready"])],
      improvements: [issue("o/b", 2, ["agent:improvement"])],
    }));
    expect(r.launches.map((l) => l.mode)).toEqual(["task", "implement"]);
  });
  test("respects concurrent plan limits", () => {
    const jobs = Array.from({ length: cfg.maxConcurrentPlans }, () => job("o/a", { mode: "plan" }));
    expect(selectLaunches(base({ jobs })).launches).toEqual([]);
  });
  test("respects plan cooldowns", () => {
    const cool = new Date(NOW + H).toISOString();
    const r = selectLaunches(base({ repos: [repo("o/a")], state: { repos: { "o/a": { cooldownUntil: cool } }, plansByDay: {} } }));
    expect(r.launches).toEqual([]);
  });
  test("no launches without free slots", () => {
    expect(selectLaunches(base({ slots: 0, ready: [issue("o/a", 1, ["agent:ready"])] })).launches).toEqual([]);
  });
});

describe("helpers", () => {
  test("parseSlug handles https and ssh remotes", () => {
    expect(parseSlug("https://github.com/omertekin2002/SignLoop.git\n")).toBe("omertekin2002/SignLoop");
    expect(parseSlug("git@github.com:o/repo.name.git")).toBe("o/repo.name");
    expect(parseSlug("https://gitlab.com/o/r")).toBeNull();
  });
  test("job ids are valid and filesystem-safe", () => {
    const id = newJobId("implement", "omertekin2002/omertekin2002.github.io", 42, new Date(NOW));
    expect(JOB_ID_RE.test(id)).toBe(true);
    expect(id.startsWith("20261020-1200-implement-omertekin2002-github")).toBe(true);
    expect(JOB_ID_RE.test("../../etc/passwd")).toBe(false);
  });
  test("slugify and render", () => {
    expect(slugify("Fix: the Thing!! (v2)")).toBe("fix-the-thing-v2");
    expect(render("{{A}} and {{B}} and {{MISSING}}", { A: "1", B: "2" })).toBe("1 and 2 and {{MISSING}}");
  });
});

describe("weekly projection gates new improvement ideas", () => {
  test("week average: on track to run out early -> no new plans", () => {
    // 49% used with 123h left of 168h: ~1.09%/h -> ~183% projected, budget 80%.
    const v = assessQuota(quotaData(10, 49, 123), NOW, cfg);
    const p = projectWeek(v, NOW);
    expect(p.basis).toBe("week average");
    expect(p.projectedPct).toBeGreaterThan(150);
    expect(p.planAllowed).toBe(false);
  });
  test("the rate is the dashboard's: used over the elapsed part of the week", () => {
    // 60% used with 108h left: 60% / 60h elapsed = 1%/h -> 168% projected.
    const p = projectWeek(assessQuota(quotaData(7, 60, 108), NOW, cfg), NOW);
    expect(p.ratePerHour).toBeCloseTo(1, 3);
    expect(p.projectedPct).toBeCloseTo(168, 3);
    expect(p.planAllowed).toBe(false);
  });
  test("a light week allows planning", () => {
    // 2026-11-20: 32% used with 53h left: the week average (~0.28%/h) projects ~47%, under the 80% budget,
    // even though the last 12h ran at 0.93%/h.
    const p = projectWeek(assessQuota(quotaData(10, 32, 53), NOW, cfg), NOW);
    expect(p.projectedPct).toBeCloseTo(32 + (32 / 115) * 53, 3);
    expect(p.planAllowed).toBe(true);
  });
  test("selection: no plan when planAllowed is false, but filed issues still launch", () => {
    expect(selectLaunches(base({ planAllowed: false })).launches).toEqual([]);
    const r = selectLaunches(base({ planAllowed: false, improvements: [issue("o/a", 5, ["agent:improvement"])], ready: [issue("o/b", 6, ["agent:ready"])] }));
    expect(r.launches.map((l) => l.mode).sort()).toEqual(["implement", "task"]);
  });
  test("selection: blocked repos (local checkout diverged) get no job of any kind", () => {
    const r = selectLaunches(base({ blockedRepos: new Set(["o/a", "o/b", "o/c"]), ready: [issue("o/a", 1, ["agent:ready"])] }));
    expect(r.launches).toEqual([]);
  });
});

describe("the pipeline's own repo is always out of scope", () => {
  const SELF = "omertekin2002/build-workflow";
  test("identified from its git remote and its path, case-insensitively", async () => {
    const { isSelfRepo } = await import("../src/repos");
    const { REPO_ROOT } = await import("../src/config");
    expect(isSelfRepo(SELF)).toBe(true);
    expect(isSelfRepo("OmerTekin2002/Build-Workflow")).toBe(true);
    expect(isSelfRepo(REPO_ROOT)).toBe(true);
    expect(isSelfRepo("omertekin2002/SignLoop")).toBe(false);
  });
  test("selection never picks it, even if it's marked eligible and has queued issues", () => {
    const r = selectLaunches(base({
      repos: [repo(SELF)],
      ready: [issue(SELF, 1, ["agent:ready"])],
      improvements: [issue(SELF, 2, ["agent:improvement"])],
    }));
    expect(r.launches).toEqual([]);
  });
  test("git-touching helpers refuse it", async () => {
    const { ensureClone } = await import("../src/workspace");
    const { syncLocalCheckout } = await import("../src/localsync");
    const { REPO_ROOT } = await import("../src/config");
    expect(() => ensureClone(SELF)).toThrow(/out of scope/);
    const res = syncLocalCheckout({ ...repo(SELF), localPath: REPO_ROOT });
    expect(res.blocking).toBe(true);
    expect(res.detail).toMatch(/out of scope/);
  });
});

describe("worker thread titles", () => {
  test("say what the job is doing, and stay short", async () => {
    const { threadTitle } = await import("../src/jobs");
    expect(threadTitle(job("omertekin2002/fund-returns", { issue: 2, title: "test: unit-test the TEFAS fetch script" })))
      .toBe("🤖 implement · fund-returns#2: test: unit-test the TEFAS fetch script");
    expect(threadTitle(job("omertekin2002/SignLoop", { mode: "plan" }))).toBe("🤖 plan · SignLoop: improvement turn");
    const long = threadTitle(job("o/r", { mode: "task", issue: 9, title: "x".repeat(200) }));
    expect(long.length).toBeLessThanOrEqual(90);
    expect(long.endsWith("…")).toBe(true);
  });
});

describe("Claude uses only the overall weekly and optional 5-hour windows", () => {
  const withWindows = (windows: object[], limitReached = false) => ({
    accounts: [{ provider: "claude", fetchedAt: NOW, windows, limitReached }, quotaData(5, 10, 100).accounts[1]],
  });
  const week = (used: number, leftH = 100) => ({ id: "seven_day", usedPct: used, resetsAt: NOW + leftH * H, windowSec: 604800 });

  test("a full Fable week sets the dashboard flag but leaves workers and planning available", () => {
    const fullBudget = { ...cfg, quota: { ...cfg.quota, reservePct: 0 } };
    const data = withWindows([week(71, 30), { ...week(100, 30), id: "weekly_fable" }], true);
    const v = assessQuota(data, NOW, fullBudget);
    expect(v.state).toBe("normal");
    expect(v.maxWorkers).toBe(cfg.maxWorkers);
    expect(v.detail).toContain("no 5h limit");
    expect(projectWeek(v, NOW).planAllowed).toBe(true);
  });
  test("the weekly budget still stops launches without a 5-hour window", () => {
    expect(assessQuota(withWindows([week(85)]), NOW, cfg).state).toBe("exhausted");
  });
  test("a five_hour window without a reading is ignored", () => {
    const v = assessQuota(withWindows([{ id: "five_hour", usedPct: null, resetsAt: null, windowSec: 18000 }, week(10)]), NOW, cfg);
    expect(v.state).toBe("ample");
    expect(v.detail).toContain("no 5h limit");
  });
  test("a 5-hour limit that comes back still stops and throttles launches", () => {
    expect(assessQuota(withWindows([{ id: "five_hour", usedPct: 95, resetsAt: NOW + H, windowSec: 18000 }, week(10)]), NOW, cfg).state).toBe("exhausted");
    expect(assessQuota(withWindows([{ id: "five_hour", usedPct: 75, resetsAt: NOW + H, windowSec: 18000 }, week(10)]), NOW, cfg).state).toBe("tight");
  });
  test("a model-specific session cannot supply or override the overall 5-hour reading", () => {
    const session = { id: "session_fable", usedPct: 93, resetsAt: NOW + H, windowSec: 18000 };
    const overall = { ...session, id: "five_hour", usedPct: 20 };
    for (const windows of [[week(10)], [week(10), overall]]) {
      expect(assessQuota(withWindows([session, ...windows]), NOW, cfg))
        .toEqual(assessQuota(withWindows(windows), NOW, cfg));
    }
  });
  test("without a weekly window the reading is unknown", () => {
    const v = assessQuota(withWindows([{ id: "five_hour", usedPct: 10, resetsAt: NOW + H, windowSec: 18000 }]), NOW, cfg);
    expect(v.state).toBe("unknown");
    expect(v.detail).toBe("Claude weekly quota window missing");
  });
});

describe("no fresh quota reading is treated conservatively", () => {
  test("dashboard missing or stale: no new improvement ideas, 1 worker for filed issues", () => {
    for (const data of [{ accounts: [] }, (() => { const d = quotaData(5, 10, 100); d.accounts[0].fetchedAt = NOW - 5 * H; return d; })()]) {
      const v = assessQuota(data, NOW, cfg);
      expect(v.state).toBe("unknown");
      expect(v.maxWorkers).toBe(1);
      const p = projectWeek(v, NOW);
      expect(p.planAllowed).toBe(false);
    }
  });
  test("an unreachable dashboard behaves the same", async () => {
    const { fetchQuota } = await import("../src/quota");
    const v = await fetchQuota({ ...cfg, quota: { ...cfg.quota, url: "http://127.0.0.1:9/nope" } });
    expect(v.state).toBe("unknown");
    expect(projectWeek(v, NOW).planAllowed).toBe(false);
  });
});

describe("reviewCommand", () => {
  const withProxy = { ...cfg, review: { ...cfg.review, proxyUrl: "http://127.0.0.1:8317/v1" } };
  test("routes the Codex review through CLIProxyAPI when the URL and key are set", () => {
    const { cmd, env, viaProxy } = reviewCommand("origin/main", withProxy, "sk-test");
    expect(viaProxy).toBe(true);
    expect(cmd.slice(4, 8)).toEqual(["codex", "review", "--base", "origin/main"]);
    expect(cmd).toContain(`model="${cfg.review.codexModel}"`);
    expect(cmd).toContain(`model_provider="cliproxyapi"`);
    expect(cmd).toContain(`model_providers.cliproxyapi.base_url="http://127.0.0.1:8317/v1"`);
    expect(cmd).toContain(`model_providers.cliproxyapi.env_key="CLIPROXYAPI_KEY"`);
    expect(env).toEqual({ CLIPROXYAPI_KEY: "sk-test" });
    expect(cmd.join(" ")).not.toContain("sk-test"); // the key goes in the environment, not on the command line
  });
  test("uses the Codex CLI's own login without a URL or a key", () => {
    for (const [c, key] of [[withProxy, null], [{ ...cfg, review: { ...cfg.review, proxyUrl: "" } }, "sk-test"]] as const) {
      const { cmd, env, viaProxy } = reviewCommand("main", c, key);
      expect(viaProxy).toBe(false);
      expect(env).toEqual({});
      expect(cmd.some((a) => a.includes("model_provider"))).toBe(false);
    }
  });
});
