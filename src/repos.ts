import { existsSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT, type Config } from "./config";
import { run } from "./sh";
import type { RepoInfo, State } from "./store";

const CACHE_MS = 6 * 3_600_000;

export function parseSlug(url: string): string | null {
  const m = url.trim().match(/github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/);
  return m ? `${m[1]}/${m[2]}` : null;
}

/**
 * The pipeline's own repo (build-workflow) is never in scope for the improvement loop, whatever
 * the config says: no planning, tasks, stacking, cloning, or syncing of it, ever.
 * It's known by every GitHub remote of this checkout, so a fork (origin) and the repo it was
 * forked from (upstream) are both out of scope.
 */
let selfSlugsCache: string[] | undefined;
export function selfSlugs(): string[] {
  if (selfSlugsCache === undefined) {
    const urls = run(["git", "-C", REPO_ROOT, "config", "--get-regexp", "^remote\\..*\\.url$"]).stdout;
    const slugs = urls.split("\n").map((line) => parseSlug(line.split(/\s+/)[1] ?? "")).filter((s): s is string => !!s);
    selfSlugsCache = [...new Set(slugs.map((s) => s.toLowerCase()))];
  }
  return selfSlugsCache;
}

const realpath = (p: string) => {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
};

export function isSelfRepo(slugOrPath: string): boolean {
  if (selfSlugs().includes(slugOrPath.toLowerCase())) return true;
  return slugOrPath.startsWith("/") && realpath(slugOrPath) === realpath(REPO_ROOT);
}

export function assertNotSelf(slugOrPath: string) {
  if (isSelfRepo(slugOrPath)) throw new Error(`refusing: ${slugOrPath} is the agent pipeline's own repo, which is permanently out of scope`);
}

/** Repos cloned in grindDir whose origin the owner controls, checked against GitHub. */
export function discoverRepos(cfg: Config): RepoInfo[] {
  const out: RepoInfo[] = [];
  for (const name of readdirSync(cfg.grindDir).sort()) {
    const localPath = join(cfg.grindDir, name);
    if (!existsSync(join(localPath, ".git"))) continue;
    const url = run(["git", "-C", localPath, "remote", "get-url", "origin"]).stdout;
    const slug = parseSlug(url);
    const base = { localPath, defaultBranch: "main", hasWorkflows: false, pushedAt: "" };
    if (!slug) {
      out.push({ ...base, slug: `local/${name}`, eligible: false, reason: "no GitHub origin" });
      continue;
    }
    if (isSelfRepo(slug) || isSelfRepo(localPath)) {
      out.push({ ...base, slug, eligible: false, reason: "the pipeline's own repo (always out of scope)" });
      continue;
    }
    const owner = slug.split("/")[0];
    if (!cfg.owners.some((o) => o.toLowerCase() === owner.toLowerCase())) {
      out.push({ ...base, slug, eligible: false, reason: `owned by ${owner}, not you` });
      continue;
    }
    if (cfg.exclude.some((x) => x.toLowerCase() === slug.toLowerCase())) {
      out.push({ ...base, slug, eligible: false, reason: "excluded in config" });
      continue;
    }
    const r = run(["gh", "repo", "view", slug, "--json", "nameWithOwner,isArchived,hasIssuesEnabled,viewerPermission,defaultBranchRef,pushedAt"]);
    if (r.code !== 0) {
      out.push({ ...base, slug, eligible: false, reason: `gh repo view failed: ${r.stderr.trim().slice(0, 80)}` });
      continue;
    }
    const j = JSON.parse(r.stdout);
    const info: RepoInfo = {
      slug: j.nameWithOwner,
      localPath,
      defaultBranch: j.defaultBranchRef?.name ?? "main",
      hasWorkflows: existsSync(join(localPath, ".github", "workflows")),
      pushedAt: j.pushedAt ?? "",
      eligible: true,
    };
    if (j.isArchived) Object.assign(info, { eligible: false, reason: "archived" });
    else if (!j.hasIssuesEnabled) Object.assign(info, { eligible: false, reason: "issues are disabled" });
    else if (!["ADMIN", "MAINTAIN", "WRITE"].includes(j.viewerPermission)) Object.assign(info, { eligible: false, reason: `permission ${j.viewerPermission}` });
    out.push(info);
  }
  return out;
}

export function allRepos(cfg: Config, state: State, refresh = false): RepoInfo[] {
  const c = state.repoCache;
  if (!refresh && c && Date.now() - Date.parse(c.at) < CACHE_MS) return c.repos;
  const repos = discoverRepos(cfg);
  state.repoCache = { at: new Date().toISOString(), repos };
  return repos;
}

export function findRepo(cfg: Config, state: State, slug: string): RepoInfo | undefined {
  const hit = (list: RepoInfo[]) => list.find((r) => r.slug.toLowerCase() === slug.toLowerCase());
  return hit(allRepos(cfg, state)) ?? hit(allRepos(cfg, state, true));
}
