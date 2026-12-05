# build-workflow: an always-on agent pipeline

This keeps at least one agent working on something valuable in the repos cloned under one folder (here `~/Desktop/Grind`), and needs your input only rarely. It applies Theo's "tokenmaxxing" workflow (see `breakdown.md`) to one always-on Linux machine, minus the multi-account proxy. Everything needed to rebuild it is in this repo; see **Set up from scratch**.

## How it works

```
          GitHub issues (the queue)                     T3 Code (the workers)
agent:ready ────────► task job ────► PR into main ───────► you merge
agent:improvement ──► implement ──► PR into agent/improvements ─► squash-merged by the agent
                                                   │
          free slot left? ──► plan job             └─► umbrella PR agent/improvements → main ─► you merge
          ("improvement turn") files the next agent:improvement issue
```

**The pump** (`agentctl tick`) runs every 10 minutes from a systemd user timer, and again immediately whenever a job finishes. It makes no LLM calls. On each run it:
1. Marks jobs that never started or stopped heartbeating as stalled, and frees their issues. It also removes the T3 worktrees of finished jobs (see *Worker threads' worktrees* below).
2. Reads your quota dashboard (`ai-quota-dashboard`, `127.0.0.1:7417`) and free RAM to decide how many workers may run (`maxWorkers`, 5 here). One run starts only as many new workers as free RAM can hold above `minFreeMemMb`, at about `memPerWorkerMb` each.
3. Fills free slots in priority order:
   1. **task:** issues you labeled `agent:ready`.
   2. **implement:** improvement issues filed by the planner.
   3. **plan:** with the slots 1 and 2 leave free, the improvement turn for the repo that has waited longest.
4. Launches each job as a fresh T3 thread through a T3 webhook. Each thread runs `agentctl job brief <id>` and follows the playbook it prints (`playbooks/`).

There is never more than one job per repo at a time. A task or improvement whose repo already has a job waits for that job, and the slot it can't use goes to the next item, or to a plan turn in another repo.

**The improvement turn** (`playbooks/plan.md`):
- The planner keeps a vision issue in each repo, labeled `agent:vision`, describing the repo's **ultimate form**: what it would be once its value is maximized. It also records an honest assessment of where the repo is today, a roadmap, and what only you can unblock. Roadmap items link the issues filed for them, and the pump refreshes their status on every tick (`#12 (📦 stacked)`, and `✅ Done — ` on an item once all its work has landed), so the roadmap doesn't go stale between plan turns.
- **The planner owns the product direction.** Besides fixes and features, it may change a repo's direction, redesign it completely, or widen or narrow its scope. It makes those product calls with **the council**, not with you:
  - It convenes the council (the `council` skill: Claude Opus, GPT Sol and Gemini at high effort) for every product decision: setting or changing the ultimate form, a direction change, redesign or scope change, choosing the next feature, or a product question it would otherwise have asked you. It doesn't for fixes, tests, CI, performance, refactors, or the next slice of a direction already chosen.
  - Each council's reasoning is posted on the vision issue as a `🤖 Council: <question>` comment: every member's recommendation and reasons, where they disagreed, and what was decided and why. The vision's **Direction** section states the current direction and links the council that set it. Issues that follow from it link the record too.
  - The planner weighs arguments, not votes. Without a majority of the members who answered it takes the most reversible option any member recommended. A missing member (an outage or an exhausted quota) doesn't stop the council: it runs with the others and the record names who was missing. Only when no member answers does the turn skip product decisions. A direction stays for at least 14 days unless your directives change or a landed slice shows it doesn't work.
  - Your directives and decisions still bind the council, and nothing reaches `main` until you merge the umbrella PR.
  - `agentctl council-check <job>` gates each council on a fresh reading: Claude quota ample or normal, the week not projected to run out early, and free RAM for three more agents. Low Codex quota just leaves the GPT member out, and low or unreadable Gemini quota the Gemini member: Antigravity gives no clean error when its Gemini quota is used up, it waits on a browser sign-in until T3 gives up after 5 minutes and starts it again, so that member would never answer. It gives the job a 45-minute lease: the pump's usual 60-minute stall timer only starts after it, so the job isn't counted as stalled while the council works. Without that, the turn makes no product decision and picks a fix, hardening, or the next slice instead. If the reason is the weekly projection, it files nothing new.
- Each turn it picks the single highest-value next step that an agent can actually do *here*: no new credentials, paid services or GUI steps, verifiable by tests, CI or a headless check, and small enough for one PR. A redesign or direction change is filed as slices, each leaving the product working, so you can merge the umbrella at any point.
- It files that step as an `agent:improvement` issue. The next pump tick hands the issue to an implement job.
- Anything only you can settle (credentials or accounts, spending, a deploy, production data, something irreversible outside the code, legal questions, personal content, going against your directives, a check in a GUI app) becomes its own `agent:decision` issue: one question, lettered options, and the agent's recommendation. Any job that gets stuck on such a question files one the same way. The vision issue's "Needs the owner" section just links them.
- Decisions already waiting for you stay yours. To hand one to the agents, answer "your call" or "let the council decide": the next plan turn settles it with the council.

**Decisions** (`src/decisions.ts`):
- The daily digest asks you every open `agent:decision` issue, numbered, with its options. Reply in the "🤖 Agent pipeline" thread (`3: B`, `3: B, but only on the PDF`, `resume#7: remove it`), or comment on the issue on GitHub. The pump picks up GitHub comments on its next run.
- Your answer is recorded word for word, through `agentctl decide`:
  - on the decision issue, which is then closed,
  - in the vision issue's **Owner decisions** section, as `you decided (#n): <question> → <answer>`, plus a Log line. Planners treat that section as binding, like Owner directives,
  - on every issue listed under the decision's `## Blocks`. Those issues lose `agent:needs-human`, so they're picked up again.
- **Then agents act on it.** Each answer stays pending until a plan job acts on it. Repos with pending answers get plan turns first, even while other work is queued and even after the daily plan cap. Quota pacing and the one-plan-at-a-time limit still apply. The plan job's brief lists the pending answers. For each one it does one of four things:
  - files the work, up to 3 issues per turn,
  - does a one-off action your answer explicitly asks for (cancel a run, close issues, publish a release, change visibility), the only exception to the agents' hard limits,
  - records a "no" in the vision,
  - or opens a `👤` `agent:needs-human` issue for anything only you can do.
- It reports what it handled with `agentctl job finish --decisions`. An answer left unhandled for 3 turns stops getting priority. If a job rewrote the vision issue while you answered, `agentctl job finish` puts your decision back.

**Before any vision work or implementation:**
- **Your checkout** in `~/Desktop/Grind` is brought in line with origin. If your local `main` is ahead, it's pushed; if it's behind, it's fast-forwarded. Nothing is merged or rebased, and uncommitted work is left alone. If it has diverged from origin, or a push fails, agents skip the repo and the digest tells you. Once you've fixed it by hand, the digest and the overview stop listing it: they recheck each stored problem with `git ls-remote` (read-only) and drop it when your `main` matches origin.
- **The stack** is checked first. `main` is merged into `agent/improvements` and checked for conflicts. Any conflict is resolved before anything else starts (`agentctl workspace` enforces this).

**The stack** (`playbooks/implement.md`):
- Each improvement is built on its own branch and opened as a PR. The agent then waits, with `agentctl pr-wait`, until **every** check and code review has finished: CI, Greptile, CodeRabbit, Copilot and the Codex connector. Only then does it change anything.
  - It fixes all findings in one round, pushes once, and waits again.
  - It squash-merges into `agent/improvements` only after a complete, clean round. Nothing is ever merged while a review is still running.
    The `agent/imp-N` branch is then deleted on GitHub and in the agent's clone. If a stale one is left behind, the next job on the repo sweeps it up.
  - If GitHub Actions refuses to start jobs (a private repo's included minutes or budget ran out, or a payment failed), pr-wait lists those checks under `notStarted` instead of as failures and exits 4 (`complete-ci-blocked`). The agent re-runs them once if the block may be over, and otherwise runs the same suites locally as their gate and says so on the PR. pr-wait records the block in `~/.agent-workflow/ci-blocked.json` with GitHub's own timestamps, and the digest and overview list the repo under "Needs you" until a job starts there again, for 3 days after the last refusal, or until the monthly reset on the 1st, whichever comes first. Agents don't file decisions about it.
  - If no reviewer actually reviews the code, it runs a local Codex review, or a fresh-context Claude subagent when Codex quota is low.
- Improvements keep stacking there behind one **umbrella PR** into `main`, which lists every change with `Closes #N`.
- When you merge the umbrella, the issues close and the next improvement starts a fresh stack from `main`.
- If `main` moves, the stack has `main` merged into it, never rebased. If that merge conflicts, an agent resolves it.

## What you do
- **Read the daily digest.** It posts at 09:00 in the "🤖 Agent pipeline" T3 thread, or you can run `agentctl digest` any time. It leads with anything that needs you.
- **Answer decisions** by replying to the digest in that thread, e.g. `3: B`. Any comment you write on an `agent:decision` issue on GitHub counts as your answer too, so ask follow-up questions in the T3 thread instead.
- **Merge umbrella PRs** when you like what's stacked. To drop a single change, revert its squash commit on `agent/improvements` first.
- **Hand an agent a task:** label any issue `agent:ready`. To ask for changes to its PR, comment on the issue and re-add `agent:ready`.
- **Steer the vision:** write in the vision issue's *Owner directives* section, or comment on it. The planner and the council treat what you write as binding. To see why a repo went a certain way, read the vision's *Direction* section and its `🤖 Council:` comments.
- **Unblock:** answer `agent:needs-human` issues, then remove the label. If one is waiting on a decision, the digest says so, and answering the decision unblocks it.
- **Stop a repo:** put `agent:paused` on its vision issue. Closing an umbrella PR without merging it pauses the repo automatically.
- **Stop everything:** `agentctl pause`. Running jobs finish; `agentctl resume` restarts. To exclude a repo permanently, add it to `exclude` in `config.json`.

## Safety rails
- **Isolation:** agents work in their own clones under `~/.agent-workflow/repos`, never in your checkouts in `~/Desktop/Grind`.
- **Nothing reaches `main` without you.** `agentctl stack merge` only merges `agent/imp-*` PRs into `agent/improvements` and refuses any other target.
- **Stacked work only lands on `main`.** Only a PR from `agent/improvements` into the default branch counts as the umbrella. One into any other branch is ignored: it doesn't restart the stack, close stacked issues or pause the repo. The stack restarts from `main` only once the umbrella's merge commit is on `main`, so the force-push that restarts it can't drop work that hasn't landed.
- **Memory:** heavy commands go through `agentctl heavy`. It runs one at a time machine-wide, waits for free RAM, and enforces a timeout.
- **Quota pacing:**
  - 20% of the weekly Claude limit is reserved for you (`quota.reservePct`), so the pump stops at 80% weekly use. You can change the reserve without editing `config.json`: see *Owner settings* below.
  - More than 10 points ahead of the weekly pace, or above 70% of the 5-hour window, only 1 worker runs.
  - Above 90% of the 5-hour window, or past the weekly budget, nothing launches.
  - **When the week is on track to run out early, no new improvement ideas are planned.** The projection uses the week-average burn rate, the same one ai-quota-dashboard uses for its "at this pace" line, so the pipeline agrees with what you see there. A busy few hours doesn't stop planning while the week as a whole is on track. Issues already filed by you or by the planner keep being implemented.
  - **No fresh quota reading counts the same way.** That covers the dashboard being down, being unreachable, or a reading more than 2 h old. No new ideas are planned, and filed issues continue with only 1 worker.
  - Subagent teams are allowed only when quota is ample.
- **Agent comments are marked.** Agents post through your GitHub account, so everything they write starts with 🤖. Your own comments (no 🤖) are treated as instructions.
- **Untrusted input:** webhook calls carry only a job id, which must exist on disk. A forged or replayed call can't start work.
- **Retries:** a job that stalls or fails twice marks its issue `agent:needs-human` instead of retrying forever.
- **Eligible repos only:** repos you own with issues enabled. This repo (`build-workflow`) is **permanently** out of scope, and that's enforced in code, not just in `config.json`. Discovery marks it ineligible, selection never picks it, and cloning, syncing, stacking and merging all refuse it.

## Set up from scratch
**You need:**
- **An always-on Linux machine** with a systemd user session. Enable lingering (`sudo loginctl enable-linger $USER`) so the timer keeps running when you're logged out.
- **[T3 Code](https://t3.codes)** running on it, with **T3 Connect remote access** turned on. The worker webhook URL comes from T3's relay.
- **Tools:**
  - `bun` and `git`
  - `gh`, logged in with the `repo` and `workflow` scopes
  - the Claude Code CLI (`claude`) and the Codex CLI (`codex`), both signed in
  - `flock` (util-linux) and `timeout` (coreutils)
- **Optional: [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI)** with your ChatGPT accounts signed in, so the Codex review can use all of them.
  - Set `review.proxyUrl` to its OpenAI-compatible URL (`http://127.0.0.1:8317/v1` here). Put one of its client API keys (`access.api-keys` in its config) in `~/.agent-workflow/secrets/cliproxyapi-key`, mode 600.
  - Codex then sends the review's model calls to the proxy. The proxy spreads them over the accounts and moves off one that hits its limit.
  - Without the URL or the key file, the review uses the Codex CLI's own login. If the proxy is down, the review fails and the worker falls back to a reviewer subagent.
- **Your repos** cloned side by side in one folder (`grindDir`).
- **Optional: a quota endpoint** at `quota.url` that returns `{"accounts":[{"provider":"claude"|"openai"|"antigravity","windows":[{"id","usedPct","resetsAt","windowSec"}]}]}`.
  - The owner runs `ai-quota-dashboard` for this. The Claude window ids are `five_hour` and `seven_day`; the Codex ones are `primary` and `secondary`. Antigravity's Gemini windows are the ones whose ids start with `gemini-`; Gemini 4 Argon's own `gemini-argon-*` bucket is ignored, since the council's Gemini member runs Gemini 4 Neon. Without a Gemini reading, councils run without the Gemini member. `seven_day` is required. A missing or null `five_hour` means the plan has no 5-hour cap (Anthropic stopped reporting one for Max in November 2026), so the 5-hour rules are skipped. If a 5-hour window comes back, as `five_hour` or as any model-scoped window 5 hours long, the fullest one applies again.
  - Codex review, and the council's GPT member, count as available while any `openai` account is under 85% of its 5-hour window and 90% of its weekly one, and hasn't hit its limit. Both go through CLIProxyAPI here, which uses whichever account has room.
  - Without the endpoint, quota counts as unknown and only 1 worker runs.

**Steps:**
1. **Clone and configure.** Clone this repo anywhere; it's always excluded from its own loop. Edit `config.json` (see the table below), especially `owners`, `grindDir` and `quota.url`.
2. **Run the tests.** `bun install` installs dev dependencies only (types and TypeScript). Then run `bun test` and `bun run typecheck`.
3. **Install.** `./install.sh` installs the `~/.local/bin/agentctl` wrapper, creates `~/.agent-workflow/`, and enables the `agent-pump` timer, with PATH taken from your machine. Until step 5, the pump just logs "not configured".
4. **Preview.** `agentctl repos --refresh` shows which repos are in scope, and `agentctl tick --dry-run` shows what would launch.
5. **Create the control thread in T3 Code.**
   1. Add this repo as a project.
   2. Open a thread on the **project root**, not a worktree, and name it "🤖 Agent pipeline".
   3. Set its model to what workers should run. Here that's Claude Opus 5.5, effort high, fast mode off.
   4. Send it the contents of [`t3/control-thread-bootstrap.md`](t3/control-thread-bootstrap.md). It creates the **Agent job** webhook schedule ([prompt](t3/agent-job-prompt.md)) and the 09:00 **Agent digest** ([prompt](t3/digest-prompt.md)), and saves the webhook URL to `~/.agent-workflow/secrets/webhook-url`.
6. **Start.** Every line of `agentctl doctor` should show ✓. Then run `agentctl kick` to start right away, or wait for the next timer run (at most 10 minutes).

**Changing the worker model later:** reconfigure the control thread, then send it [`t3/recreate-agent-job.md`](t3/recreate-agent-job.md). T3 copies model settings when a schedule is created, so the webhook has to be recreated.

**Machine notes:**
- Workers follow `~/.claude/CLAUDE.md` if it exists. Put machine rules there: what not to touch, how to publish previews, memory limits.
- The playbooks take the hostname and RAM from the machine itself.

## config.json
| Key | Meaning |
|---|---|
| `grindDir` | Folder containing your repo checkouts. Every clone there with a GitHub origin is a candidate. |
| `owners` | GitHub accounts whose repos are in scope. The first one is "the owner" whose non-🤖 comments are directives. |
| `exclude` | `owner/repo` slugs to leave alone. This repo is always excluded anyway. |
| `maxWorkers`, `maxConcurrentPlans` | Concurrency limits (5 and 1). Owner settings, see below. |
| `maxPlansPerDay` | Maximum plan launches per UTC day (12). Tasks, filed improvements and plan turns that act on your answered decisions continue after the cap. You can change it without editing this file: see *Owner settings* below. |
| `minFreeMemMb` | Don't launch jobs or heavy commands below this much free RAM. Owner setting. |
| `memPerWorkerMb` | Rough RAM per newly launched worker (500); limits how many workers one pump run starts at once. Owner setting. |
| `staleMinutes`, `launchTimeoutMinutes`, `maxAttempts` | When a job counts as stalled, and how many tries an issue gets before `agent:needs-human`. |
| `maxStackedPerRepo`, `planCooldownHours`, `stackBranch` | Size of the improvement stack, the planning cooldown after a failure, and the stack branch name. |
| `quota.*` | Dashboard URL, weekly reserve kept for you (`reservePct`), 5-hour thresholds, how far ahead of the weekly pace counts as tight (`aheadOfPacePct`), staleness limit. All but the URL are owner settings. |
| `review.*` | Model and effort for the local Codex review fallback (gpt-6.2-sol at xhigh), how long it may run before the worker uses a reviewer subagent instead (`timeoutMinutes`, 45), and `proxyUrl`, CLIProxyAPI's URL for it (see *You need*). |
| `prWait.*` | How long to wait for reviewers, the minimum wait, the "quiet" settle time, and the maximum fix rounds. |
| `heavyTimeoutMinutes` | Kill switch for a heavy command that runs too long. |

## Operating it
```
agentctl status          # active jobs, quota, last decision
agentctl decisions       # open agent:decision questions, numbered like the digest
agentctl overview        # per repo: open PRs, the umbrella and what's stacked in it, the queue, recent work, what needs you
agentctl decide 3 "B"    # record your answer (also: resume#7, owner/repo#7; answer on stdin if omitted)
agentctl tick --dry-run  # what it would launch right now
agentctl repos           # which repos are eligible and why
agentctl local-sync --all --check   # how your ~/Desktop/Grind checkouts compare with origin
agentctl doctor          # check the setup
journalctl --user -u agent-pump -n 50   # pump logs (also ~/.agent-workflow/logs/pump.log)
```
- **`agentctl overview --json`** feeds the quota dashboard's pipeline overview. It's read-only: it doesn't write `state.json`, `decisions.json`, `decisions-index.json` or job records, and doesn't touch GitHub labels or issues. It covers the in-scope repos from the pump's cached discovery, with one batched `gh api graphql` request for the repos and one for each label search, all sent at once. The searches go separately because GitHub ends a request after 10 seconds, and together they can pass that when its issue search is slow. If a search fails, the repos are still reported and "needs you" lists local items only. Its "needs you" list comes from the same function as the digest's (`src/attention.ts`), so the two always agree. Neither lists anything for repos excluded in `config.json`.
- **State** lives in `~/.agent-workflow/`: job records, clones, worktrees, logs, recorded decisions (`decisions.json`, plus the last digest's numbering in `decisions-index.json`), and, in `secrets/`, the webhook URL and CLIProxyAPI's key.
- **Settings** live in `config.json`: workers, memory floor, stale timeout, stack size cap, quota reserve, and the Codex review model.
- **Owner settings** override `config.json` at runtime without touching the repo. `agentctl set <name> <n>` (for example `agentctl set maxPlansPerDay 6` or `agentctl set reservePct 15`) validates a whole number and writes it to `~/.agent-workflow/settings.json`. Every `agentctl` command, including the pump's next tick, reads it on top of `config.json`. `agentctl settings [--json]` shows each value in effect, what `config.json` says, and how many plans launched today. The quota dashboard's pipeline settings use these two commands. A missing, unreadable or out-of-range entry in the file is ignored, so `config.json` applies. Tests read `config.json` only. The settings, all named flat in the file even when `config.json` keeps them under `quota`:

  | Setting | Range | Meaning |
  |---|---|---|
  | `maxPlansPerDay` | 0–100 | Plan launches per UTC day; 0 stops new plans. |
  | `reservePct` | 0–100 | Share of the weekly Claude limit kept for you (`quota.reservePct`). The pump launches nothing once weekly use reaches 100 minus the reserve, so 0 lets it use the whole week and 100 stops it. That needs a fresh Claude reading: without one (see *No fresh quota reading* above) the reserve isn't checked and filed issues continue with 1 worker. |
  | `maxWorkers` | 0–10 | Agents running at once when quota is normal; 0 launches nothing. |
  | `maxConcurrentPlans` | 0–10 | Planners running at once, within `maxWorkers`. 0 stops all planning, including plan turns that act on your answered decisions; `maxPlansPerDay` 0 stops only new plans. |
  | `fiveHourTightPct` | 0–100 | Claude 5-hour use at which only 1 agent runs (`quota.*`). Ignored while the account reports no 5-hour window. |
  | `aheadOfPacePct` | 0–100 | Points ahead of the weekly pace at which only 1 agent runs (`quota.*`). |
  | `fiveHourStopPct` | 0–100 | Claude 5-hour use at which nothing launches (`quota.*`). Ignored while the account reports no 5-hour window. |
  | `maxStaleMinutes` | 10–1440 | Age at which a quota reading counts as missing, so only 1 agent runs (`quota.*`). |
  | `minFreeMemMb` | 0–8000 | Free RAM below which no agent or heavy command starts. |
  | `memPerWorkerMb` | 100–4000 | RAM each new agent is expected to take; limits how many one pump run starts. |
- **Worker model:** Claude Opus 5.5, effort **high**, no fast mode. To change it, see "Changing the worker model later" above.
- **Worker threads' worktrees:** the "Agent job" schedule opens each worker thread in its own T3 worktree of this repo, under `~/.t3/worktrees/build-workflow/`, on a `t3/*` branch. Workers don't use it; they work in their own clones. So the pump removes it (`src/threads.ts`):
  - `agentctl job brief`, the worker's first command, records the thread's worktree on the job. Heartbeats record it too, if `brief` didn't (from wherever the worker ran `job beat`, `heavy`, `pr-wait` or `review`).
  - Once the job has been finished, blocked, failed or stalled for an hour, and no process runs in that worktree any more, the pump runs `git worktree remove` on it. A thread that is still going, or one you picked up again, keeps its worktree.
  - It also deletes the worktree's `t3/*` branch when that branch has no commits of its own. The thread's history stays in T3.
  - A worktree with local changes is kept and logged once (`thread worktree … kept`). Nothing outside the recorded worktrees is touched.

## Files
- `agentctl.ts`, `src/`: the pump and worker helpers (Bun + TypeScript, no runtime deps).
- `playbooks/`: what workers are told to do. `RUNBOOK.md` applies to every job, plus one file per mode.
- `systemd/`, `install.sh`: the timer and the `~/.local/bin/agentctl` wrapper.
- `t3/`: the exact T3 schedule prompts, the control-thread bootstrap message, and the message for recreating the webhook.
- `tests/`: unit tests for quota pacing and projection, job selection, the PR review gate (including checks GitHub refused to start), local checkout sync, the cleanup of worker threads' worktrees, decisions (parsing, answer expansion, vision recording, digest, plan priority), the overview and its shared "needs you" list, roadmap status badges, and the self-exclusion guard (`bun test`, `bun run typecheck`).
- `breakdown.md`: the video analysis this workflow is based on.
