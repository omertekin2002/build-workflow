import { describe, expect, test } from "bun:test";
import { readConfig } from "../src/config";
import { councilVerdict, COUNCIL_SIZE } from "../src/council";
import type { QuotaView } from "../src/quota";

const cfg = readConfig(undefined, null, null); // config.json only, not this machine's config or the live owner settings
const enough = cfg.minFreeMemMb + COUNCIL_SIZE * (cfg.memPerWorkerMb ?? 500);
const open_ = { planAllowed: true };
const view = (state: QuotaView["state"], codexReview = true, geminiSkip?: string): QuotaView => ({ state, maxWorkers: 5, teamAllowed: state === "ample", codexReview, geminiSkip, detail: "test" });

describe("councilVerdict", () => {
  test("convenes with ample or normal Claude quota, Codex room and enough RAM", () => {
    expect(councilVerdict(view("ample"), open_, enough, cfg).ok).toBe(true);
    expect(councilVerdict(view("normal"), open_, enough, cfg).ok).toBe(true);
  });
  test("not with tight, exhausted or unknown Claude quota", () => {
    for (const s of ["tight", "exhausted", "unknown"] as const) expect(councilVerdict(view(s), open_, enough, cfg).ok).toBe(false);
  });
  test("not when the week is on track to run out early", () => {
    const v = councilVerdict(view("ample"), { planAllowed: false }, enough, cfg);
    expect(v.ok).toBe(false);
    expect(v.noNewIdeas).toBe(true);
    // The projection wins over a tight quota, so the planner files nothing of its own.
    expect(councilVerdict(view("tight"), { planAllowed: false }, enough, cfg).noNewIdeas).toBe(true);
  });
  test("still convenes when Codex quota is low, without the GPT member", () => {
    const v = councilVerdict(view("ample", false), open_, enough, cfg);
    expect(v.ok).toBe(true);
    expect(v.skip).toEqual(["GPT"]);
    expect(v.why).toContain("skip the GPT member: Codex quota is low");
  });
  test("still convenes when Gemini quota is low, without the Gemini member, and says why", () => {
    const v = councilVerdict(view("normal", true, "Gemini weekly 99% used"), open_, enough, cfg);
    expect(v.ok).toBe(true);
    expect(v.skip).toEqual(["Gemini"]);
    expect(v.why).toBe(`quota normal, ${enough} MB free; skip the Gemini member: Gemini weekly 99% used`);
  });
  test("names both members when Codex and Gemini are both low", () => {
    const v = councilVerdict(view("ample", false, "no Gemini quota reading"), open_, enough, cfg);
    expect(v.ok).toBe(true);
    expect(v.skip).toEqual(["GPT", "Gemini"]);
    expect(v.why).toContain("skip the GPT member: Codex quota is low; skip the Gemini member: no Gemini quota reading");
  });
  test("skips no one when every member has room", () => {
    const v = councilVerdict(view("ample"), open_, enough, cfg);
    expect(v.skip).toBeUndefined();
    expect(v.why).toBe(`quota ample, ${enough} MB free`);
  });
  test("not without RAM for three more agents above the floor", () => {
    const v = councilVerdict(view("ample"), open_, enough - 1, cfg);
    expect(v.ok).toBe(false);
    expect(v.why).toContain(`${enough} MB`);
  });
});
