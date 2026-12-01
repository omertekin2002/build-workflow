import { blockedByDecisions, type Decision } from "./decisions";
import type { IssueRef } from "./github";
import { syncProblem } from "./localsync";
import type { CiBlocked } from "./prwait";
import type { RepoState } from "./store";

/**
 * What needs the owner. One definition, shared by `agentctl digest` (markdown) and `agentctl overview`
 * (the dashboard), so the two can't drift:
 *  - agent:needs-human issues (noting the open decision that blocks one, if any)
 *  - local checkouts that couldn't be brought in line with origin
 *  - repos where GitHub Actions refused to start jobs (billing), as seen by pr-wait
 *  - open agent:decision questions
 *  - umbrella PRs for repos with stacked improvements, and agent:review PRs
 * Repos in the config's `exclude` list are left out of all of these.
 */
export type AttentionKind = "needs-human" | "local-checkout" | "ci-blocked" | "decision" | "umbrella" | "review";

export type Attention = {
  kind: AttentionKind;
  repo: string;
  /** Issue number (needs-human, decision, review), umbrella PR number, or the PR where CI was refused (ci-blocked). */
  number?: number;
  url?: string;
  title: string;
  /** The exact thing the owner should do. */
  action: string;
  /** needs-human: open decisions that block it. */
  waitingOn?: number[];
  /** local-checkout: agents skip the repo until it's fixed. */
  blocking?: boolean;
  /** local-checkout: the sync result. ci-blocked: since when, and which checks. */
  detail?: string;
  /** decision */
  urgent?: boolean;
  options?: string[];
  recommendation?: string;
  /** umbrella: stacked improvements waiting in it. */
  stacked?: number;
};

export type AttentionInput = {
  needs: IssueRef[];
  review: IssueRef[];
  stacked: IssueRef[];
  decisions: Decision[]; // already sorted (sortDecisions) and filtered to in-scope repos (openDecisions)
  repoStates: Record<string, RepoState>;
  /** pr-wait's recent sightings of GitHub Actions refusing jobs (recentCiBlocked). */
  ciBlocked?: CiBlocked;
  /** The open umbrella PR for a repo, if any. Only called for repos with stacked improvements. */
  umbrellaFor: (repo: string) => { number: number; url: string } | undefined;
  /** Repos taken out of the pipeline's scope (config `exclude`): nothing of theirs is listed. */
  excluded?: (repo: string) => boolean;
};

const refs = (ns: number[]) => ns.map((n) => `#${n}`).join(", ");

export function ownerAttention(inp: AttentionInput): Attention[] {
  const out: Attention[] = [];
  const skip = inp.excluded ?? (() => false);
  const waiting = blockedByDecisions(inp.decisions);
  for (const i of inp.needs) {
    if (skip(i.repo)) continue;
    const on = waiting.get(`${i.repo.toLowerCase()}#${i.number}`);
    out.push({
      kind: "needs-human", repo: i.repo, number: i.number, url: i.url, title: i.title,
      action: on
        ? `Answer decision ${refs(on)}: that unblocks it`
        : "Do what the issue asks or reply there, then remove the agent:needs-human label",
      ...(on ? { waitingOn: on } : {}),
    });
  }
  for (const [slug, r] of Object.entries(inp.repoStates)) {
    if (skip(slug) || !syncProblem(r.localSync)) continue;
    const blocking = r.localSync!.status !== "behind-dirty";
    out.push({
      kind: "local-checkout", repo: slug, title: "Local checkout out of sync with origin", detail: r.localSync!.detail, blocking,
      action: blocking
        ? "Reconcile your local checkout with origin (merge or rebase, then push): agents skip this repo until then"
        : "Commit or stash the local changes so your checkout can fast-forward",
    });
  }
  for (const [slug, e] of Object.entries(inp.ciBlocked ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
    if (skip(slug)) continue;
    const at = (iso?: string) => (iso ? `${iso.slice(0, 16).replace("T", " ")} UTC` : "an unknown time");
    out.push({
      kind: "ci-blocked", repo: slug, ...(e.pr ? { number: e.pr, url: `https://github.com/${slug}/pull/${e.pr}` } : {}),
      title: "GitHub Actions is refusing to start CI jobs (included minutes or budget used up, or a payment failed)",
      detail: `Since ${at(e.since ?? e.lastSeen)}, last refused ${at(e.lastSeen)}${e.pr ? ` on PR #${e.pr}` : ""}${e.checks?.length ? `: ${e.checks.join(", ")}` : ""}`,
      action: "Add or raise an Actions budget at github.com/settings/billing (Budgets and alerts), or wait for the reset on the 1st. Agents verify locally meanwhile",
    });
  }
  for (const d of inp.decisions) {
    out.push({
      kind: "decision", repo: d.repo, number: d.number, url: d.url, title: d.question, urgent: d.urgent, options: d.options, recommendation: d.recommendation,
      action: `Answer it: comment on the issue, or reply in the 🤖 Agent pipeline thread (agentctl decide ${d.repo.split("/")[1]}#${d.number} "<answer>")`,
    });
  }
  for (const repo of [...new Set(inp.stacked.map((i) => i.repo))].filter((r) => !skip(r)).sort()) {
    const n = inp.stacked.filter((i) => i.repo === repo).length;
    const pr = inp.umbrellaFor(repo);
    out.push(pr
      ? { kind: "umbrella", repo, number: pr.number, url: pr.url, title: `${n} stacked improvement(s)`, stacked: n, action: `Review and merge umbrella PR #${pr.number} to land them` }
      : { kind: "umbrella", repo, title: `${n} stacked improvement(s)`, stacked: n, action: "Nothing to merge yet: the umbrella PR isn't open" });
  }
  for (const i of inp.review) {
    if (skip(i.repo)) continue;
    out.push({ kind: "review", repo: i.repo, number: i.number, url: i.url, title: i.title, action: "Review and merge the agent's PR for this issue" });
  }
  return out;
}
