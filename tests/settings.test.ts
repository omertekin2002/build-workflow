import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configValue, readConfig, OWNER_SETTINGS, parseOwnerSetting, readOwnerSettings, writeOwnerSetting } from "../src/config";

const dir = () => mkdtempSync(join(tmpdir(), "settings-test-"));

describe("owner settings", () => {
  test("validate whole numbers in range", () => {
    expect(parseOwnerSetting("maxPlansPerDay", "6")).toBe(6);
    expect(parseOwnerSetting("maxPlansPerDay", 0)).toBe(0);
    expect(parseOwnerSetting("maxPlansPerDay", 100)).toBe(100);
    for (const bad of [-1, 101, 2.5, "", "6x", "1e1", null, undefined]) expect(typeof parseOwnerSetting("maxPlansPerDay", bad)).toBe("string");
    expect(parseOwnerSetting("reservePct", "15")).toBe(15);
    for (const bad of [-1, 101, 12.5, "15%"]) expect(typeof parseOwnerSetting("reservePct", bad)).toBe("string");
  });

  test("reservePct overrides quota.reservePct and leaves the rest of quota alone", () => {
    const file = join(dir(), "settings.json");
    const base = readConfig(undefined, null, null);
    writeOwnerSetting("reservePct", 7, file);
    writeOwnerSetting("maxPlansPerDay", 4, file);
    expect(readOwnerSettings(file)).toEqual({ reservePct: 7, maxPlansPerDay: 4 });
    const cfg = readConfig(undefined, file, null);
    expect(cfg.quota).toEqual({ ...base.quota, reservePct: 7 });
    expect((cfg as Record<string, unknown>).reservePct).toBeUndefined();
    expect(configValue(cfg, "reservePct")).toBe(7);
    expect(configValue(cfg, "maxPlansPerDay")).toBe(4);
  });

  test("every owner setting reads its config.json value, and an override lands where the pump reads it", () => {
    const base = readConfig(undefined, null, null);
    for (const name of Object.keys(OWNER_SETTINGS) as (keyof typeof OWNER_SETTINGS)[]) {
      const { min, max } = OWNER_SETTINGS[name];
      const v = configValue(base, name);
      expect(Number.isInteger(v) && v >= min && v <= max).toBe(true);
      const file = join(dir(), "settings.json");
      const next = v === max ? min : v + 1;
      writeOwnerSetting(name, next, file);
      const cfg = readConfig(undefined, file, null);
      expect(configValue(cfg, name)).toBe(next);
      expect(Object.keys(cfg).sort()).toEqual(Object.keys(base).sort());
      expect(Object.keys(cfg.quota).sort()).toEqual(Object.keys(base.quota).sort());
    }
    const file = join(dir(), "settings.json");
    writeOwnerSetting("maxWorkers", 2, file);
    writeOwnerSetting("fiveHourStopPct", 80, file);
    const cfg = readConfig(undefined, file, null);
    expect(cfg.maxWorkers).toBe(2);
    expect(cfg.quota.fiveHourStopPct).toBe(80);
    expect(typeof parseOwnerSetting("maxStaleMinutes", 5)).toBe("string");
    expect(typeof parseOwnerSetting("memPerWorkerMb", 0)).toBe("string");
  });

  test("override config.json; bad files and entries are ignored", () => {
    const d = dir();
    const file = join(d, "settings.json");
    expect(readConfig(undefined, file, null).maxPlansPerDay).toBe(readConfig(undefined, null, null).maxPlansPerDay);
    writeOwnerSetting("maxPlansPerDay", 3, file);
    expect(readConfig(undefined, file, null).maxPlansPerDay).toBe(3);
    writeFileSync(file, JSON.stringify({ maxPlansPerDay: 500, maxWorkers: 99 }));
    expect(readOwnerSettings(file)).toEqual({});
    expect(readConfig(undefined, file, null).maxWorkers).toBe(readConfig(undefined, null, null).maxWorkers);
    writeFileSync(file, "{not json");
    expect(readOwnerSettings(file)).toEqual({});
  });
});
