---
name: council
description: Convene a council of three strong models from three providers (Claude Opus, GPT Sol, Gemini) for independent, read-only advice on one question. Use when a playbook or the user asks for "the council" or /council, such as the build-workflow planner's product decisions.
---

# Council

A council is one round of independent advice from three delegates, one per provider. Each member gets the same brief, works read-only, and answers once. You weigh their answers yourself; they never edit files or post anywhere.

## Members

| Member | Provider (from `orchestrator_capabilities`) | Model | Setting |
|---|---|---|---|
| Claude | the Claude provider (`claudeAgent`) | Claude Opus, newest listed (`claude-opus-5-5`) | `effort: high`, fast mode off |
| GPT | the Codex provider that is enabled and can run child tasks | the newest `gpt-*-sol` model listed (`gpt-6.2-sol`) | `reasoningEffort: high` |
| Gemini | the Antigravity provider | `gemini-4-neon` | `thought_level: high` |

## Steps

1. Call `orchestrator_capabilities` once. A member whose provider is missing, disabled or can't run child tasks is left out; note why. Never swap in a different model or provider for a missing member.
2. If the caller says to skip a member (for example `agentctl council-check` names the GPT or Gemini member), leave it out and keep the reason for the record.
3. Write one brief and give the same text to every member. It must contain the question, the candidate answers (always including "stay the course"), the evidence and any binding constraints, what you need back (recommended option, reasoning, main risks, first PR-sized slice), and the rules: read only, edit nothing, commit nothing, post nothing to GitHub or anywhere else, answer within about 20 minutes.
4. Start every available member at once: one `delegate_task` per member, in parallel, read-only, in the same checkout you were given (no worktree). Follow each run's `next`; don't poll.
5. Collect the answers. Cancel (`task_cancel`) any member still running after 40 minutes and record it as missing. If no member answers, the council is unavailable for that question.
6. Hand back, for each member: the model name, its recommendation and key reasons, or why it was missing; then where the members disagreed. The caller decides and records the outcome (the build-workflow plan playbook says where and how).

This is advice, not a code review: no fixing, scoring, repeated rounds or PR descriptions.
