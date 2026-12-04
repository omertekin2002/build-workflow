import { existsSync } from "node:fs";
import { PATHS, type Config } from "./config";
import { ownerAttention, type Attention } from "./attention";
import { isExcluded, openDecisions, pendingDecisions, renderDecisions, saveIndex } from "./decisions";
import { prsForHead, searchOpenIssues } from "./github";
import { readCiBlocked, recentCiBlocked } from "./prwait";
import { freshRepoStates } from "./localsync";
import { describeProjection, fetchQuota, projectWeek } from "./quota";
import { ACTIVE, listJobs, loadState, readJson } from "./store";
import { readWebhook } from "./pump";

const ICON: Record<string, string> = { done: "✅", blocked: "⛔", failed: "❌", stalled: "💤", running: "🏃", launched: "🚀" };

/** Morning summary: what needs the owner first (blockers, then decisions to make), then what's ready to merge, then what happened. */
export async function digest(cfg: Config, hours = 24): Promise<string> {
  const since = Date.now() - hours * 3_600_000;
  const jobs = listJobs();
  const finished = jobs.filter((j) => j.finishedAt && Date.parse(j.finishedAt) >= since);
  const active = jobs.filter((j) => ACTIVE.includes(j.status));
  const search = (label: string) => cfg.owners.flatMap((o) => searchOpenIssues(o, label));
  const needs = search("agent:needs-human");
  const review = search("agent:review");
  const stacked = search("agent:stacked");
  const decisions = openDecisions(cfg);
  saveIndex(decisions);
  const quota = await fetchQuota(cfg);
  const status = readJson<Record<string, any>>(PATHS.status, {});

  const out: string[] = [`# 🤖 Agent digest — ${new Date().toISOString().slice(0, 16).replace("T", " ")}`, ""];
  if (existsSync(PATHS.paused)) out.push("> ⏸ **The pipeline is paused.** Run `agentctl resume` to restart it.", "");
  if (!readWebhook()) out.push("> ⚠️ **Not configured:** no webhook URL, so no jobs can launch.", "");

  const state = loadState();
  const attention = ownerAttention({
    needs, review, stacked, decisions, repoStates: freshRepoStates(state.repos, state.repoCache?.repos ?? []),
    ciBlocked: recentCiBlocked(readCiBlocked(), Date.now()),
    // The umbrella is the PR from the stack into the default branch; a stray one into another branch isn't.
    umbrellaFor: (repo) => {
      const def = state.repoCache?.repos.find((r) => r.slug.toLowerCase() === repo.toLowerCase())?.defaultBranch;
      return prsForHead(repo, cfg.stackBranch, "open").find((p) => !def || p.baseRefName === def);
    },
    excluded: (repo) => isExcluded(cfg, repo),
  });
  const of = <K extends Attention["kind"]>(kind: K) => attention.filter((a) => a.kind === kind);
  const needsYou = [...of("needs-human"), ...of("local-checkout"), ...of("ci-blocked")];
  out.push(`## ⚠️ Needs you (${needsYou.length})`);
  for (const a of needsYou) {
    out.push(a.kind === "needs-human"
      ? `- [${a.repo}#${a.number}](${a.url}) ${a.title}${a.waitingOn ? ` — waiting on your decision ${a.waitingOn.map((n) => `#${n}`).join(", ")} below` : ""}`
      : a.kind === "ci-blocked"
        ? `- **${a.repo}**: ${a.title}. ${a.detail}${a.url ? ` ([PR #${a.number}](${a.url}))` : ""}. ${a.action}.`
        : `- **${a.repo}** local checkout: ${a.detail}${a.blocking ? " — agents skip this repo until it's fixed" : ""}`);
  }
  if (!needsYou.length) out.push("- nothing");
  out.push("");

  out.push(...renderDecisions(decisions));
  const pending = Object.entries(pendingDecisions()).filter(([r]) => !isExcluded(cfg, r));
  if (pending.length) {
    const n = pending.reduce((a, [, v]) => a + v.length, 0);
    out.splice(out.length - 1, 0, `_Agents are acting on ${n} answer(s) you already gave: ${pending.map(([r, v]) => `${r.split("/")[1]} (${v.map((d) => `#${d.number}`).join(", ")})`).join("; ")}._`);
  }

  out.push(`## 👀 Ready for your review`);
  for (const a of of("umbrella")) out.push(a.url ? `- **${a.repo}**: [${a.title}](${a.url}) — merge to land them` : `- **${a.repo}**: ${a.title} (umbrella PR not open yet)`);
  for (const a of of("review")) out.push(`- [${a.repo}#${a.number}](${a.url}) ${a.title} — agent PR waiting for you`);
  if (!of("umbrella").length && !of("review").length) out.push("- nothing");
  out.push("");

  out.push(`## Last ${hours}h (${finished.length} job(s) finished)`);
  out.push(...(finished.length
    ? finished.map((j) => `- ${ICON[j.status] ?? "•"} ${j.mode} **${j.repo}**${j.issue ? `#${j.issue}` : j.filedIssue ? ` → filed ${(j.filedIssues ?? [j.filedIssue]).map((n) => `#${n}`).join(", ")}` : ""}: ${j.summary ?? ""}`)
    : ["- no jobs finished"]), "");

  out.push(`## Running now (${active.length})`);
  out.push(...(active.length ? active.map((j) => `- ${ICON[j.status]} ${j.mode} **${j.repo}**${j.issue ? `#${j.issue}` : ""} (started ${j.createdAt.slice(11, 16)} UTC)`) : ["- idle"]), "");

  out.push(`## Capacity`);
  out.push(`- Quota: **${quota.state}** — ${quota.detail}`);
  out.push(`- Weekly projection: ${describeProjection(projectWeek(quota, Date.now()), quota.week?.budget)}`);
  if (status.decision) out.push(`- Last pump decision (${String(status.at).slice(11, 16)} UTC): ${status.decision}`);
  return out.join("\n");
}
