import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { PATHS } from "./config";

export type Result = { code: number; stdout: string; stderr: string };

export function run(cmd: string[], opts: { cwd?: string; input?: string; timeoutMs?: number } = {}): Result {
  const p = Bun.spawnSync(cmd, {
    cwd: opts.cwd,
    stdin: opts.input !== undefined ? Buffer.from(opts.input) : "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: opts.timeoutMs,
  });
  return { code: p.exitCode ?? 124, stdout: p.stdout.toString(), stderr: p.stderr.toString() };
}

/** `run` without blocking, so several commands can be in flight at once. */
export async function runAsync(cmd: string[], opts: { cwd?: string; input?: string; timeoutMs?: number } = {}): Promise<Result> {
  const p = Bun.spawn(cmd, {
    cwd: opts.cwd,
    stdin: opts.input !== undefined ? Buffer.from(opts.input) : "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: opts.timeoutMs,
  });
  const [stdout, stderr] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  await p.exited;
  return { code: p.exitCode ?? 124, stdout, stderr };
}

export function runOk(cmd: string[], opts: { cwd?: string; input?: string; timeoutMs?: number } = {}): string {
  const r = run(cmd, opts);
  if (r.code !== 0) throw new Error(`${cmd.join(" ")} failed (${r.code}): ${(r.stderr || r.stdout).trim()}`);
  return r.stdout;
}

export function log(msg: string) {
  const line = `${new Date().toISOString()} ${msg}`;
  console.error(line);
  try {
    mkdirSync(PATHS.logs, { recursive: true });
    appendFileSync(join(PATHS.logs, "pump.log"), line + "\n");
  } catch {}
}

export function memAvailableMb(): number {
  const text = require("node:fs").readFileSync("/proc/meminfo", "utf8") as string;
  const m = text.match(/^MemAvailable:\s+(\d+) kB/m);
  return m ? Math.round(Number(m[1]) / 1024) : 0;
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
