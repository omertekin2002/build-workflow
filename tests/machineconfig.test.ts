import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { initMachineConfig, readConfig, readMachineConfig, writeOwnerSetting } from "../src/config";

const dir = () => mkdtempSync(join(tmpdir(), "machine-config-test-"));
const write = (value: unknown) => {
  const file = join(dir(), "config.json");
  writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value));
  return file;
};

describe("the repo's config.json", () => {
  test("names no account, repo or folder, so anyone can run a clone of it", () => {
    const cfg = readConfig(undefined, null, null);
    expect(cfg.grindDir).toBe("");
    expect(cfg.owners).toEqual([]);
    expect(cfg.exclude).toEqual([]);
    expect(readFileSync(join(import.meta.dir, "..", "config.json"), "utf8")).not.toMatch(/grindDir|owners|exclude|~\//);
  });
});

describe("this machine's config", () => {
  test("sets the repos folder, the owners and the excluded repos", () => {
    const cfg = readConfig(undefined, null, write({ grindDir: "~/code", owners: ["alice", "alice-org"], exclude: ["alice/private"] }));
    expect(cfg.grindDir).toBe(join(homedir(), "code"));
    expect(cfg.owners).toEqual(["alice", "alice-org"]);
    expect(cfg.exclude).toEqual(["alice/private"]);
  });

  test("overrides any config.json value, one level deep, under the owner's settings", () => {
    const base = readConfig(undefined, null, null);
    const machine = write({ maxWorkers: 2, quota: { url: "http://127.0.0.1:1/quotas" }, stackBranch: "bot/stack" });
    const cfg = readConfig(undefined, null, machine);
    expect(cfg.maxWorkers).toBe(2);
    expect(cfg.stackBranch).toBe("bot/stack");
    expect(cfg.quota).toEqual({ ...base.quota, url: "http://127.0.0.1:1/quotas" });
    const settings = join(dir(), "settings.json");
    writeOwnerSetting("maxWorkers", 7, settings);
    expect(readConfig(undefined, settings, machine).maxWorkers).toBe(7);
  });

  test("is optional, but a broken one is an error rather than a silent return to the defaults", () => {
    expect(readMachineConfig(join(dir(), "missing.json"))).toEqual({});
    expect(() => readConfig(undefined, null, write("{ not json"))).toThrow(/isn't valid JSON/);
    expect(() => readConfig(undefined, null, write([]))).toThrow(/JSON object/);
    expect(() => readConfig(undefined, null, write({ owners: "alice" }))).toThrow(/"owners" must be a list/);
    expect(() => readConfig(undefined, null, write({ exclude: [1] }))).toThrow(/"exclude" must be a list/);
    expect(() => readConfig(undefined, null, write({ grindDir: 5 }))).toThrow(/"grindDir"/);
  });
});

describe("agentctl init", () => {
  const login = () => "alice";

  test("writes the folder, the gh account as the owner and an empty exclude list", () => {
    const file = join(dir(), "config.json");
    const repos = dir();
    expect(initMachineConfig(repos, file, login)).toEqual({ grindDir: repos, owners: ["alice"], exclude: [] });
    expect(readConfig(undefined, null, file)).toMatchObject({ grindDir: repos, owners: ["alice"], exclude: [] });
  });

  test("keeps what the file already says, and a new folder replaces only grindDir", () => {
    const repos = dir();
    const file = write({ grindDir: "/old", owners: ["bob", "bob-org"], exclude: ["bob/x"], maxWorkers: 2 });
    const never = () => {
      throw new Error("gh must not be asked when owners is set");
    };
    expect(initMachineConfig(undefined, file, never)).toEqual({ grindDir: "/old", owners: ["bob", "bob-org"], exclude: ["bob/x"], maxWorkers: 2 });
    expect(initMachineConfig(repos, file, never)).toEqual({ grindDir: repos, owners: ["bob", "bob-org"], exclude: ["bob/x"], maxWorkers: 2 });
  });

  test("keeps a ~ path as typed", () => {
    expect(initMachineConfig("~", join(dir(), "config.json"), login).grindDir).toBe("~");
  });

  test("needs a folder the first time, and one that exists", () => {
    const file = join(dir(), "config.json");
    expect(() => initMachineConfig(undefined, file, login)).toThrow(/agentctl init <folder>/);
    expect(() => initMachineConfig(join(dir(), "nope"), file, login)).toThrow(/is not a folder/);
    expect(() => readFileSync(file)).toThrow();
  });
});
