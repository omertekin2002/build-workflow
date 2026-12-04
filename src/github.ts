import { run, runAsync, runOk, type Result } from "./sh";

export const LABELS: Record<string, { color: string; description: string }> = {
  "agent:ready": { color: "0E8A16", description: "Approved for an agent: it opens a PR to the default branch" },
  "agent:improvement": { color: "1D76DB", description: "Filed by the improvement agent; lands on agent/improvements" },
  "agent:working": { color: "FBCA04", description: "An agent job is working on this right now" },
  "agent:stacked": { color: "5319E7", description: "Merged into agent/improvements; closes when that PR merges" },
  "agent:review": { color: "C2E0C6", description: "An agent PR is open and waiting for your review" },
  "agent:needs-human": { color: "D93F0B", description: "The agent is blocked and needs your input" },
  "agent:decision": { color: "E99695", description: "An agent needs your decision: answer in the digest thread or comment here" },
  "agent:vision": { color: "0052CC", description: "The agent's 'ultimate form' vision and roadmap for this repo" },
  "agent:paused": { color: "000000", description: "Put on the vision issue to pause the improvement agent here" },
};

/** Bump when LABELS changes, so the pump re-creates labels in repos it already set up. */
export const LABELS_VERSION = 2;

export type IssueRef = { repo: string; number: number; title: string; labels: string[]; createdAt: string; updatedAt?: string; url: string; body?: string };

export function searchOpenIssues(owner: string, label: string, withBody = false): IssueRef[] {
  const out = runOk([
    "gh", "search", "issues", "--owner", owner, "--state", "open", "--label", label,
    "--json", `repository,number,title,labels,createdAt,updatedAt,url${withBody ? ",body" : ""}`, "--limit", "200",
  ]);
  return (JSON.parse(out) as any[]).map((i) => ({
    repo: i.repository.nameWithOwner,
    number: i.number,
    title: i.title,
    labels: (i.labels ?? []).map((l: any) => l.name),
    createdAt: i.createdAt,
    updatedAt: i.updatedAt,
    url: i.url,
    ...(withBody ? { body: i.body ?? "" } : {}),
  }));
}

export function issueView(repo: string, n: number): { state: string; labels: string[]; title: string; url: string } | null {
  const r = run(["gh", "issue", "view", String(n), "--repo", repo, "--json", "state,labels,title,url"]);
  if (r.code !== 0) return null;
  const j = JSON.parse(r.stdout);
  return { state: j.state, labels: j.labels.map((l: any) => l.name), title: j.title, url: j.url };
}

export function editLabels(repo: string, n: number, add: string[], remove: string[] = []) {
  const args = ["gh", "issue", "edit", String(n), "--repo", repo];
  for (const l of add) args.push("--add-label", l);
  for (const l of remove) args.push("--remove-label", l);
  const r = run(args);
  if (r.code !== 0 && remove.length && add.length === 0) return; // removing an absent label is fine
  if (r.code !== 0) throw new Error(`label edit on ${repo}#${n} failed: ${r.stderr.trim()}`);
}

export function comment(repo: string, n: number, body: string) {
  run(["gh", "issue", "comment", String(n), "--repo", repo, "--body-file", "-"], { input: body });
}

export function ensureLabels(repo: string) {
  for (const [name, { color, description }] of Object.entries(LABELS)) {
    run(["gh", "label", "create", name, "--repo", repo, "--color", color, "--description", description, "--force"]);
  }
}

export type PrInfo = { number: number; url: string; state: string; headRefOid: string; baseRefName: string; headRefName: string; mergeCommit?: { oid: string } | null };

export function prsForHead(repo: string, head: string, state: "open" | "all"): PrInfo[] {
  const out = runOk([
    "gh", "pr", "list", "--repo", repo, "--head", head, "--state", state,
    "--json", "number,url,state,headRefOid,baseRefName,headRefName,mergeCommit", "--limit", "10",
  ]);
  return (JSON.parse(out) as PrInfo[]).sort((a, b) => b.number - a.number);
}

export function prView(repo: string, n: number): PrInfo & { mergeable: string } {
  return JSON.parse(
    runOk(["gh", "pr", "view", String(n), "--repo", repo, "--json", "number,url,state,headRefOid,baseRefName,headRefName,mergeable"]),
  );
}

export type GraphqlResult = { data: Record<string, any> | null; errors: { message: string; path?: (string | number)[] }[] };

const GRAPHQL = ["gh", "api", "graphql", "--input", "-"];

function graphqlResult(r: Result): GraphqlResult {
  let body: any = null;
  try {
    body = JSON.parse(r.stdout);
  } catch {}
  if (!body || typeof body !== "object") throw new Error(`gh api graphql failed (${r.code}): ${(r.stderr || r.stdout).trim().slice(0, 300)}`);
  return { data: body.data ?? null, errors: Array.isArray(body.errors) ? body.errors : [] };
}

/** One `gh api graphql` call. Partial results come back with their errors; a failed call throws. */
export function graphql(query: string, timeoutMs = 60_000): GraphqlResult {
  return graphqlResult(run(GRAPHQL, { input: JSON.stringify({ query }), timeoutMs }));
}

/** `graphql` without blocking, for requests sent side by side. */
export async function graphqlAsync(query: string, timeoutMs = 60_000): Promise<GraphqlResult> {
  return graphqlResult(await runAsync(GRAPHQL, { input: JSON.stringify({ query }), timeoutMs }));
}
