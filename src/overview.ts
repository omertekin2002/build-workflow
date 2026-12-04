import { existsSync } from "node:fs";
import { PATHS, type Config } from "./config";
import { ownerAttention, type Attention } from "./attention";
import { clip, isExcluded, pendingDecisions, toDecisions, type Recorded } from "./decisions";
import { graphqlAsync, type GraphqlResult, type IssueRef } from "./github";
import { freshRepoStates } from "./localsync";
import { readCiBlocked, recentCiBlocked, type CiBlocked } from "./prwait";
import { readWebhook } from "./pump";
import { discoverRepos, isSelfRepo } from "./repos";
import { ACTIVE, listJobs, loadState, type Job, type RepoInfo, type State } from "./store";

/**
 * `agentctl overview --json`: the whole pipeline per in-scope repo, for the quota dashboard.
 * Read-only: it never writes state.json, decisions.json, decisions-index.json or job records, and never
 * edits GitHub. The repos come from one batched GraphQL request and each label search from its own, all
 * sent at once. "Needs you" is `ownerAttention`, the same function the digest renders, fed from the same
 * label searches.
 */

export const OVERVIEW_VERSION = 1;
const DAY = 86_400_000;
const SEARCHES = { needs: "agent:needs-human", review: "agent:review", stacked: "agent:stacked", decision: "agent:decision" } as const;
type SearchKind = keyof typeof SEARCHES;

const q = (s: string) => JSON.stringify(s);

export type OverviewQueries = { repos: string | null; searches: { label: string; query: string }[] };

/**
 * The GraphQL requests: one with a block per in-scope repo (r0, r1, …), and one for each of the digest's
 * label searches per owner (needs0, …). The searches go separately because GitHub ends a GraphQL request
 * after 10 seconds with HTTP 502, and when its issue search is slow they pass that together but not alone.
 */
export function overviewQueries(repos: string[], owners: string[], stackBranch: string, since: string): OverviewQueries {
  const repoBlocks = repos.map((slug, i) => {
    const [owner, name] = slug.split("/");
    return `r${i}: repository(owner: ${q(owner)}, name: ${q(name)}) {
    nameWithOwner url defaultBranchRef { name }
    openPrs: pullRequests(states: OPEN, first: 50, orderBy: {field: CREATED_AT, direction: DESC}) { totalCount nodes { ...Pr } }
    umbrellas: pullRequests(headRefName: ${q(stackBranch)}, first: 5, orderBy: {field: CREATED_AT, direction: DESC}) { nodes { number title url state isDraft createdAt mergedAt closedAt baseRefName } }
    stackMerged: pullRequests(baseRefName: ${q(stackBranch)}, states: MERGED, first: 50, orderBy: {field: UPDATED_AT, direction: DESC}) { nodes { number title url mergedAt headRefName } }
    merged: pullRequests(states: MERGED, first: 30, orderBy: {field: UPDATED_AT, direction: DESC}) { nodes { number title url mergedAt baseRefName headRefName } }
    openIssues: issues(states: OPEN, first: 100, orderBy: {field: CREATED_AT, direction: ASC}) { totalCount nodes { number title url createdAt updatedAt labels(first: 20) { nodes { name } } } }
    closedIssues: issues(states: CLOSED, first: 50, orderBy: {field: UPDATED_AT, direction: DESC}, filterBy: {since: ${q(since)}}) { nodes { number title url closedAt stateReason labels(first: 20) { nodes { name } } } }
  }`;
  });
  // Same queries as searchOpenIssues (the digest's source), so both see the same items.
  const searches = owners.flatMap((owner, j) =>
    (Object.entries(SEARCHES) as [SearchKind, string][]).map(([kind, label]) => ({
      label,
      query: `query {
  ${kind}${j}: search(type: ISSUE, first: 100, query: ${q(`label:${label} state:open type:issue user:${owner}`)}) { issueCount nodes { ...Hit${kind === "decision" ? " ... on Issue { body }" : ""} } }
}
fragment Hit on Issue { number title url createdAt updatedAt repository { nameWithOwner } labels(first: 20) { nodes { name } } }`,
    })));
  const repoQuery = `query {
  ${repoBlocks.join("\n  ")}
}
fragment Pr on PullRequest { number title url baseRefName headRefName isDraft createdAt updatedAt reviewDecision author { login } }`;
  return { repos: repoBlocks.length ? repoQuery : null, searches };
}

/** Sends the overview's requests side by side and joins the answers into the one record buildOverview reads. */
export async function askGithub(queries: OverviewQueries, send: (query: string) => Promise<GraphqlResult> = graphqlAsync): Promise<Pick<OverviewInput, "gh" | "ghErrors">> {
  const ask = async (what: string, query: string): Promise<GraphqlResult> => {
    try {
      return await send(query);
    } catch (e) {
      return { data: null, errors: [{ message: `${what}: ${(e as Error).message}` }] };
    }
  };
  const [repos, ...searches] = await Promise.all([
    queries.repos ? ask("repos", queries.repos) : { data: {}, errors: [] },
    ...queries.searches.map((s) => ask(`${s.label} search`, s.query)),
  ]);
  // A stacked issue is listed with its repo's umbrella PR, so searches without the repos would say that PR isn't open.
  const gh = repos.data ? Object.assign({}, repos.data, ...searches.map((s) => s.data ?? {})) : null;
  return { gh, ghErrors: [repos, ...searches].flatMap((r) => r.errors) };
}

// ---------------------------------------------------------------- output types

export type JobView = {
  id: string; mode: string; status: string; issue?: number; title?: string;
  createdAt: string; startedAt?: string; heartbeatAt?: string; finishedAt?: string; stale: boolean; summary?: string;
};
export type IssueState = "working" | "queued" | "blocked" | "decision" | "review" | "stacked" | "other";
export type IssueView = {
  number: number; title: string; url: string; labels: string[]; createdAt: string; updatedAt?: string; state: IssueState;
  queue?: "task" | "implement"; job?: JobView; pr?: { number: number; url: string }; waitingOn?: number[];
};
export type PrView = {
  number: number; title: string; url: string; base: string; head: string; isDraft: boolean; createdAt: string; updatedAt: string;
  author: string | null; reviewDecision: string | null; kind: "umbrella" | "improvement" | "task" | "other"; issue?: number;
};
export type RepoOverview = {
  slug: string; url: string; defaultBranch: string; available: boolean; error?: string;
  paused: boolean; vision: { number: number; title: string; url: string } | null;
  localSync: { status: string; detail: string; at: string } | null;
  /** Why queued work here isn't moving, when something is stopping it. */
  hold: string | null;
  umbrella: { number: number; title: string; url: string; isDraft: boolean; createdAt: string } | null;
  lastUmbrella: { number: number; url: string; state: string; mergedAt: string | null; closedAt: string | null } | null;
  stackedPrs: { number: number; title: string; url: string; mergedAt: string; issue?: number }[];
  openPrs: PrView[]; openPrCount: number;
  issues: Record<IssueState, IssueView[]>; openIssueCount: number; issuesTruncated: boolean;
  resolved: {
    issues: { number: number; title: string; url: string; closedAt: string; reason: string | null; labels: string[] }[];
    prs: { number: number; title: string; url: string; mergedAt: string; base: string; head: string; intoStack: boolean }[];
  };
  jobs: { active: JobView[]; recent: JobView[]; recentCount: number };
  attention: Attention[];
  pendingAnswers: { number: number; question: string; answer: string; at: string }[];
};
export type Overview = {
  version: number; generatedAt: string; owner: string; stackBranch: string; windowDays: number;
  paused: boolean; configured: boolean; reposCachedAt: string | null;
  github: { available: boolean; errors: string[]; truncated: string[] };
  attention: Attention[];
  /** Items the digest lists for repos it can't plan in (e.g. archived, not excluded); not shown here. */
  outOfScope: { attention: number };
  repos: RepoOverview[];
};

export type OverviewInput = {
  cfg: Config; now: number; windowDays: number;
  repos: RepoInfo[]; reposCachedAt: string | null;
  gh: Record<string, any> | null; ghErrors: { message: string; path?: (string | number)[] }[];
  jobs: Job[]; state: State; pending: Record<string, Recorded[]>;
  paused: boolean; configured: boolean;
  /** pr-wait's recent sightings of GitHub Actions refusing jobs (recentCiBlocked). */
  ciBlocked?: CiBlocked;
};

// ---------------------------------------------------------------- building it

const labelsOf = (n: any): string[] => (n?.labels?.nodes ?? []).map((l: any) => l?.name).filter(Boolean);
const toRef = (n: any): IssueRef => ({
  repo: n.repository?.nameWithOwner ?? "", number: n.number, title: n.title ?? "", labels: labelsOf(n),
  createdAt: n.createdAt ?? "", updatedAt: n.updatedAt, url: n.url ?? "", ...(typeof n.body === "string" ? { body: n.body } : {}),
});
const lc = (s: string) => s.toLowerCase();
const issueFromHead = (head: string, prefix: string) => {
  const m = head.match(new RegExp(`^${prefix}(\\d+)$`));
  return m ? Number(m[1]) : undefined;
};

export function jobView(j: Job, cfg: Config, now: number): JobView {
  const beat = Date.parse(j.heartbeatAt ?? j.startedAt ?? j.createdAt);
  const ref = j.status === "launched" ? Date.parse(j.createdAt) : Math.max(beat, j.councilUntil ? Date.parse(j.councilUntil) : 0);
  const limit = (j.status === "launched" ? cfg.launchTimeoutMinutes : cfg.staleMinutes) * 60_000;
  return {
    id: j.id, mode: j.mode, status: j.status, issue: j.issue, title: j.title,
    createdAt: j.createdAt, startedAt: j.startedAt, heartbeatAt: j.heartbeatAt, finishedAt: j.finishedAt,
    stale: ACTIVE.includes(j.status) && Number.isFinite(ref) && now - ref > limit,
    ...(j.summary ? { summary: clip(j.summary, 300) } : {}),
  };
}

/** Where an open issue sits in the pipeline, from its labels. */
export function issueState(labels: string[]): IssueState {
  const has = (l: string) => labels.includes(l);
  if (has("agent:decision")) return "decision";
  if (has("agent:needs-human")) return "blocked";
  if (has("agent:working")) return "working";
  if (has("agent:review")) return "review";
  if (has("agent:stacked")) return "stacked";
  if (has("agent:ready") || has("agent:improvement")) return "queued";
  return "other";
}

export function buildOverview(inp: OverviewInput): Overview {
  const { cfg, now, gh } = inp;
  const since = now - inp.windowDays * DAY;
  const inScope = new Set(inp.repos.map((r) => lc(r.slug)));
  const truncated: string[] = [];

  // "Needs you": the digest's inputs and the digest's function.
  const hits = (kind: SearchKind): IssueRef[] => cfg.owners.flatMap((_, j) => {
    const s = gh?.[`${kind}${j}`];
    if (s && s.issueCount > (s.nodes?.length ?? 0)) truncated.push(`${SEARCHES[kind]} search (${s.issueCount} results, first ${s.nodes.length} used)`);
    return (s?.nodes ?? []).filter((n: any) => n?.number).map(toRef);
  });
  const searchesOk = !!gh && cfg.owners.every((_, j) => (Object.keys(SEARCHES) as SearchKind[]).every((k) => gh[`${k}${j}`]));
  const blockOf = (slug: string) => {
    const i = inp.repos.findIndex((r) => lc(r.slug) === lc(slug));
    return i >= 0 ? gh?.[`r${i}`] ?? null : null;
  };
  // The umbrella is a PR from the stack into the default branch; one into any other branch lands nothing.
  const umbrellasOf = (node: any, def: string): any[] =>
    (node?.umbrellas?.nodes ?? []).filter((p: any) => p.baseRefName === (node?.defaultBranchRef?.name ?? def));
  const decisions = toDecisions(cfg, hits("decision"));
  const all = searchesOk
    ? ownerAttention({
      needs: hits("needs"), review: hits("review"), stacked: hits("stacked"), decisions, repoStates: inp.state.repos, ciBlocked: inp.ciBlocked,
      umbrellaFor: (repo) => {
        const def = inp.repos.find((r) => lc(r.slug) === lc(repo))?.defaultBranch ?? "";
        const open = umbrellasOf(blockOf(repo), def).find((p: any) => p.state === "OPEN");
        return open ? { number: open.number, url: open.url } : undefined;
      },
      excluded: (repo) => isExcluded(cfg, repo),
    })
    // Without GitHub only the local part of the digest's list is known.
    : ownerAttention({ needs: [], review: [], stacked: [], decisions: [], repoStates: inp.state.repos, ciBlocked: inp.ciBlocked, umbrellaFor: () => undefined, excluded: (repo) => isExcluded(cfg, repo) });
  const attention = all.filter((a) => inScope.has(lc(a.repo)));
  const blockedBy = new Map(attention.filter((a) => a.kind === "needs-human" && a.waitingOn).map((a) => [`${lc(a.repo)}#${a.number}`, a.waitingOn!]));

  const errorFor = (i: number) => inp.ghErrors.find((e) => e.path?.[0] === `r${i}`)?.message;
  const repos = inp.repos.map((r, i): RepoOverview => {
    const node = gh?.[`r${i}`] ?? null;
    const slug = r.slug;
    const rs = inp.state.repos[slug];
    const jobs = inp.jobs.filter((j) => lc(j.repo) === lc(slug));
    const active = jobs.filter((j) => ACTIVE.includes(j.status)).map((j) => jobView(j, cfg, now));
    const recentAll = jobs.filter((j) => j.finishedAt && Date.parse(j.finishedAt) >= since).sort((a, b) => b.finishedAt!.localeCompare(a.finishedAt!));
    const pendingAnswers = (inp.pending[slug] ?? []).map((d) => ({ number: d.number, question: clip(d.question, 200), answer: clip(d.answer, 300), at: d.at }));
    const base = {
      slug, url: `https://github.com/${slug}`, defaultBranch: r.defaultBranch, localSync: rs?.localSync ?? null,
      jobs: { active, recent: recentAll.slice(0, 8).map((j) => jobView(j, cfg, now)), recentCount: recentAll.length },
      attention: attention.filter((a) => lc(a.repo) === lc(slug)), pendingAnswers,
    };
    const localHold = rs?.localSync && ["diverged", "error"].includes(rs.localSync.status) ? "Agents skip this repo until your local checkout is reconciled with origin" : null;
    if (!node) {
      const empty = { working: [], queued: [], blocked: [], decision: [], review: [], stacked: [], other: [] };
      return {
        ...base, available: false, error: errorFor(i) ?? (gh ? "GitHub returned no data for this repo" : "GitHub unavailable"),
        paused: false, vision: null, hold: localHold, umbrella: null, lastUmbrella: null, stackedPrs: [], openPrs: [], openPrCount: 0,
        issues: empty, openIssueCount: 0, issuesTruncated: false, resolved: { issues: [], prs: [] },
      };
    }

    const umbrellas = umbrellasOf(node, r.defaultBranch);
    const openUmbrella = umbrellas.find((p) => p.state === "OPEN") ?? null;
    const lastUmbrella = umbrellas.find((p) => p.state !== "OPEN") ?? null;
    const lastMerged = umbrellas.find((p) => p.state === "MERGED");
    // Stacked = merged into the stack branch since the last umbrella landed (the stack restarts from main then).
    const cut = lastMerged?.mergedAt ? Date.parse(lastMerged.mergedAt) : 0;
    const stackedPrs = (node.stackMerged?.nodes ?? [])
      .filter((p: any) => p.mergedAt && Date.parse(p.mergedAt) > cut)
      .sort((a: any, b: any) => a.mergedAt.localeCompare(b.mergedAt))
      .map((p: any) => ({ number: p.number, title: p.title, url: p.url, mergedAt: p.mergedAt, issue: issueFromHead(p.headRefName ?? "", "agent/imp-") }));

    const openPrs: PrView[] = (node.openPrs?.nodes ?? []).map((p: any) => {
      const head = p.headRefName ?? "";
      const kind = head === cfg.stackBranch && p.baseRefName === (node.defaultBranchRef?.name ?? r.defaultBranch) ? "umbrella" : head.startsWith("agent/imp-") ? "improvement" : head.startsWith("agent/task-") ? "task" : "other";
      const issue = issueFromHead(head, "agent/imp-") ?? issueFromHead(head, "agent/task-");
      return {
        number: p.number, title: p.title, url: p.url, base: p.baseRefName, head, isDraft: !!p.isDraft, createdAt: p.createdAt, updatedAt: p.updatedAt,
        author: p.author?.login ?? null, reviewDecision: p.reviewDecision ?? null, kind, ...(issue ? { issue } : {}),
      };
    });
    openPrs.sort((a, b) => Number(b.kind === "umbrella") - Number(a.kind === "umbrella"));
    const prForIssue = new Map(openPrs.filter((p) => p.issue && p.kind !== "umbrella").map((p) => [p.issue!, { number: p.number, url: p.url }]));
    const jobForIssue = new Map(active.filter((j) => j.issue).map((j) => [j.issue!, j]));

    const openIssues: any[] = node.openIssues?.nodes ?? [];
    const visionNode = openIssues.filter((n) => labelsOf(n).includes("agent:vision")).sort((a, b) => a.number - b.number)[0];
    const issues: Record<IssueState, IssueView[]> = { working: [], queued: [], blocked: [], decision: [], review: [], stacked: [], other: [] };
    for (const n of openIssues) {
      const labels = labelsOf(n);
      if (labels.includes("agent:vision")) continue;
      const state = issueState(labels);
      const job = jobForIssue.get(n.number);
      const pr = prForIssue.get(n.number);
      const waitingOn = blockedBy.get(`${lc(slug)}#${n.number}`);
      issues[state].push({
        number: n.number, title: n.title, url: n.url, labels, createdAt: n.createdAt, updatedAt: n.updatedAt, state,
        ...(state === "queued" ? { queue: labels.includes("agent:ready") ? "task" as const : "implement" as const } : {}),
        ...(job ? { job } : {}), ...(pr ? { pr } : {}), ...(waitingOn ? { waitingOn } : {}),
      });
    }
    // The pump's order: owner-approved tasks first, then filed improvements, oldest first.
    issues.queued.sort((a, b) => Number(a.queue === "implement") - Number(b.queue === "implement") || a.createdAt.localeCompare(b.createdAt));

    const paused = !!visionNode && labelsOf(visionNode).includes("agent:paused");
    const rejected = !openUmbrella && lastUmbrella?.state === "CLOSED" && stackedPrs.length > 0;
    const busy = active[0];
    const hold = localHold
      ?? (paused ? "The improvement agent is paused here (agent:paused on the vision issue)" : null)
      ?? (rejected ? `Umbrella PR #${lastUmbrella.number} was closed without merging, so the improvement agent is paused here` : null)
      ?? (busy && issues.queued.length ? `One job per repo: queued work waits for ${busy.mode} job ${busy.id}` : null);

    const openTotal = node.openIssues?.totalCount ?? openIssues.length;
    if (openTotal > openIssues.length) truncated.push(`${slug} open issues (${openTotal}, first ${openIssues.length} shown)`);
    const recentIssues = (node.closedIssues?.nodes ?? [])
      .filter((n: any) => n.closedAt && Date.parse(n.closedAt) >= since)
      .sort((a: any, b: any) => b.closedAt.localeCompare(a.closedAt))
      .map((n: any) => ({ number: n.number, title: n.title, url: n.url, closedAt: n.closedAt, reason: n.stateReason ?? null, labels: labelsOf(n) }));
    const recentPrs = (node.merged?.nodes ?? [])
      .filter((p: any) => p.mergedAt && Date.parse(p.mergedAt) >= since)
      .sort((a: any, b: any) => b.mergedAt.localeCompare(a.mergedAt))
      .map((p: any) => ({ number: p.number, title: p.title, url: p.url, mergedAt: p.mergedAt, base: p.baseRefName, head: p.headRefName, intoStack: p.baseRefName === cfg.stackBranch }));

    return {
      ...base, available: true, ...(errorFor(i) ? { error: errorFor(i) } : {}),
      url: node.url ?? base.url, defaultBranch: node.defaultBranchRef?.name ?? r.defaultBranch,
      paused, vision: visionNode ? { number: visionNode.number, title: visionNode.title, url: visionNode.url } : null, hold,
      umbrella: openUmbrella ? { number: openUmbrella.number, title: openUmbrella.title, url: openUmbrella.url, isDraft: !!openUmbrella.isDraft, createdAt: openUmbrella.createdAt } : null,
      lastUmbrella: lastUmbrella ? { number: lastUmbrella.number, url: lastUmbrella.url, state: lastUmbrella.state, mergedAt: lastUmbrella.mergedAt ?? null, closedAt: lastUmbrella.closedAt ?? null } : null,
      stackedPrs, openPrs, openPrCount: node.openPrs?.totalCount ?? openPrs.length,
      issues, openIssueCount: openTotal, issuesTruncated: openTotal > openIssues.length,
      resolved: { issues: recentIssues, prs: recentPrs },
    };
  });

  return {
    version: OVERVIEW_VERSION, generatedAt: new Date(now).toISOString(), owner: cfg.owners[0], stackBranch: cfg.stackBranch, windowDays: inp.windowDays,
    paused: inp.paused, configured: inp.configured, reposCachedAt: inp.reposCachedAt,
    github: { available: searchesOk, errors: [...new Set(inp.ghErrors.map((e) => e.message))].slice(0, 10), truncated },
    attention, outOfScope: { attention: all.length - attention.length }, repos,
  };
}

/** In-scope repos: the pump's cached discovery (refreshed by the pump), never re-saved from here. */
export function scopeRepos(cfg: Config, state: State): { repos: RepoInfo[]; cachedAt: string | null } {
  const cached = state.repoCache;
  const list = cached?.repos ?? discoverRepos(cfg);
  const repos = list
    .filter((r) => r.eligible && !isExcluded(cfg, r.slug) && !isSelfRepo(r.slug))
    .sort((a, b) => a.slug.localeCompare(b.slug, undefined, { sensitivity: "base" }));
  return { repos, cachedAt: cached?.at ?? null };
}

export async function collectOverview(cfg: Config, windowDays = 7): Promise<Overview> {
  const now = Date.now();
  const stored = loadState(); // read only: never saved
  const { repos, cachedAt } = scopeRepos(cfg, stored);
  // A checkout the owner has fixed since the pump last synced it shouldn't still be listed as needing them.
  const state = { ...stored, repos: freshRepoStates(stored.repos, repos) };
  const { gh, ghErrors } = await askGithub(overviewQueries(repos.map((x) => x.slug), cfg.owners, cfg.stackBranch, new Date(now - windowDays * DAY).toISOString()));
  return buildOverview({
    cfg, now, windowDays, repos, reposCachedAt: cachedAt, gh, ghErrors, jobs: listJobs(), state,
    pending: Object.fromEntries(Object.entries(pendingDecisions()).filter(([r]) => !isExcluded(cfg, r))),
    paused: existsSync(PATHS.paused), configured: !!readWebhook(), ciBlocked: recentCiBlocked(readCiBlocked(), now),
  });
}
