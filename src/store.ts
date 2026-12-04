import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AGENT_HOME, PATHS } from "./config";
import type { QuotaState } from "./quota";

export type JobMode = "task" | "plan" | "implement";
export type JobStatus = "launched" | "running" | "done" | "failed" | "blocked" | "stalled";
export const ACTIVE: JobStatus[] = ["launched", "running"];

export type Job = {
  id: string;
  mode: JobMode;
  repo: string;
  issue?: number;
  title?: string; // issue title at launch, used for the worker thread's name
  defaultBranch: string;
  status: JobStatus;
  attempt: number;
  quotaState: QuotaState;
  teamAllowed: boolean;
  codexReview: boolean;
  createdAt: string;
  startedAt?: string;
  heartbeatAt?: string;
  councilUntil?: string; // set by council-check: stall detection counts staleMinutes from this, not from the last heartbeat
  finishedAt?: string;
  summary?: string;
  filedIssue?: number;
  filedIssues?: number[]; // when a plan job filed more than one
  notes: string[];
  workspace?: { path: string; branch: string | null; base: string };
  /** The T3 worktree the worker's thread runs in (src/threads.ts); the pump removes it after the job. */
  threadWorktree?: string;
  threadWorktreeCleanup?: { at: string; result: string };
};

export type RepoState = {
  lastPlannedAt?: string;
  lastPlanIssue?: number;
  cooldownUntil?: string;
  /** LABELS_VERSION last created in this repo. */
  labelsVersion?: number;
  /** Last result of syncing the owner's checkout in ~/Desktop/Grind with origin. */
  localSync?: { status: string; detail: string; at: string };
};

export type RepoInfo = {
  slug: string;
  localPath: string;
  defaultBranch: string;
  hasWorkflows: boolean;
  pushedAt: string;
  eligible: boolean;
  reason?: string;
};

export type State = {
  repos: Record<string, RepoState>;
  plansByDay: Record<string, number>;
  repoCache?: { at: string; repos: RepoInfo[] };
  /** updatedAt of each open agent:decision issue when the pump last checked it for an owner answer. */
  decisionSeen?: Record<string, string>;
};

export const JOB_ID_RE = /^[a-z0-9][a-z0-9-]{5,100}$/;

export function ensureDirs() {
  for (const d of [AGENT_HOME, PATHS.jobs, PATHS.repos, PATHS.worktrees, PATHS.logs, PATHS.secrets]) {
    mkdirSync(d, { recursive: true, mode: 0o700 });
  }
}

export function readJson<T>(path: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return fallback;
  }
}

export function writeJson(path: string, data: unknown) {
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n");
  renameSync(tmp, path);
}

export function jobPath(id: string): string {
  if (!JOB_ID_RE.test(id)) throw new Error(`invalid job id: ${JSON.stringify(id)}`);
  return join(PATHS.jobs, `${id}.json`);
}

export function loadJob(id: string): Job | null {
  const p = jobPath(id);
  return existsSync(p) ? readJson<Job | null>(p, null) : null;
}

export function saveJob(job: Job) {
  writeJson(jobPath(job.id), job);
}

export function listJobs(): Job[] {
  if (!existsSync(PATHS.jobs)) return [];
  return readdirSync(PATHS.jobs)
    .filter((f) => f.endsWith(".json"))
    .map((f) => readJson<Job | null>(join(PATHS.jobs, f), null))
    .filter((j): j is Job => j !== null)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export function loadState(): State {
  const s = readJson<State>(PATHS.state, { repos: {}, plansByDay: {} });
  s.repos ??= {};
  s.plansByDay ??= {};
  return s;
}

export function saveState(s: State) {
  writeJson(PATHS.state, s);
}

export function repoState(s: State, slug: string): RepoState {
  return (s.repos[slug] ??= {});
}

export function slugify(text: string, max = 24): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, max)
    .replace(/-+$/g, "");
}

export function newJobId(mode: JobMode, repo: string, issue: number | undefined, now = new Date()): string {
  const stamp = now.toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 13).toLowerCase();
  const name = slugify(repo.split("/")[1] ?? repo);
  const rand = Math.random().toString(36).slice(2, 6);
  return [stamp, mode, name, issue ? String(issue) : null, rand].filter(Boolean).join("-");
}

export const dayKey = (d = new Date()) => d.toISOString().slice(0, 10);
