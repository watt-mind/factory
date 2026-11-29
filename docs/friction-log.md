# Friction log

Things that repeatedly cost the factory time, and what was done about them.

**This list should shrink.** An entry is not a note to remember — it is an open defect in the harness. When it is fixed, the entry stays with status `fixed` so nobody re-discovers it and re-proposes the same thing.

**Rejections are recorded too**, with the reason. A log of only open items invites the same suggestion every month.

Evidence comes from `bun orchestrator/friction.mjs`, which reads the JSONL transcripts orchestrator runs write to `~/.factory/logs/`. Interactive harness sessions (no `FACTORY_RUN_ID`) capture friction via `/factory-friction` into Linear — usually `Triage`/`FIP:` items with a `## Session friction` block. Curation happens in `/factory-retro`, which merges transcript repeats with those session filings.

## How to add an entry

Only two things qualify: a failure shape seen in **more than one run** (transcript or session filing), or a cost paid **per ticket that could be paid once**. One-offs don't belong here — a rule everyone must read forever is a real cost, and it should buy more than one saved minute.

Prefer removing the need over documenting the workaround. An env var or a script default beats a rule an agent has to remember.

**Session friction** (`/factory-friction`): file to Linear `Triage` when observed; promote to this log only after `/factory-retro` confirms it is a repeat or a per-ticket sink worth fixing.

---

## Open

### F-8 · Agents `sleep` to wait for CI instead of watching it

**Seen:** `sleep 150; gh pr checks 166`, `sleep 180; echo done`, `sleep 60; echo done` across multiple runs. Regressed heavily in the Nov 2026 4-day trace mine (263 sessions / 54,501 tool calls): Claude ran 2,620 `sleep N` calls and 1,221 `gh pr checks` calls vs. 106 `factory wait-ci` calls, causing 29 GitHub `HTTP 403: API rate limit exceeded` failures; Antigravity ran 166 `sleep N` calls and 10 `gh pr checks` calls vs. 3 `factory wait-ci`.

A fixed sleep is a guess: too long wastes wall clock in a process holding a concurrency slot, too short means a re-poll. Select the pushed SHA's CI workflow with `factory wait-ci --pr <N>` (REST-only, 60s poll interval, F-15 all-check-runs gate) rather than GraphQL-backed `gh pr checks`.

**Fix:** Upgraded from prose-only to a mechanical PreToolUse hook (`tools/guard-hook.mjs` / `factory guard-hook`, emitted to `plugins/core/hooks/hooks.json`, GH-2488) that denies `gh pr checks` and fixed `sleep > 5s` calls, redirecting agents to `factory wait-ci` and `factory wait-url`.

**Status:** mechanically guarded (GH-2488) — watch the next trace window to confirm `gh pr checks` and GitHub 403 rate-limit hits drop to zero.

### F-9 · Fixed sleeps waiting for dev servers or deploys to boot

**Seen:** `wasp start ... & sleep 60; tail log`, `astro dev & sleep 12; cat log`, `sleep 75; tail`; Nov 2026 trace mine also showed `sleep 15; curl .../version.json` loops during deploy verification.

Same shape as F-8 but for local processes and live deploy URLs, and the guess is worse: boot and rollout times vary widely.

**Fix:** Added `factory wait-url <url> [--expect-status <200|2xx>] [--expect-contains <sha>] [--interval 3] [--timeout 180]` (`tools/wait-url.mjs`, GH-2488) alongside the PreToolUse guard hook blocking fixed `sleep > 5s`.

**Status:** fixed mechanically (GH-2488).

### F-10 · A harness timeout is not a slot guarantee

**Seen:** agy triage, `status: ERROR / "timeout waiting for response"` at 231s — its 5-minute print default, 68 tool calls in, cut off mid-summary. Work completed; report lost.

Raising `--print-timeout` alone would trade a short hang for a long one: a wedged run holds its slot for whatever the new timeout is. Two different jobs — the harness timeout should error _cleanly_, the factory timeout should _guarantee the slot frees_.

**Fix:** `limits.max_run_minutes` (45) in `policy.yaml`, enforced with `timeout -k 30s` in both `run-agent.sh` and `tick.mjs`; the harness timeout is set two minutes below it so it reports first. **Status: fixed.**

### F-11 · Orphaned agent Chrome blocks the shared profile

**Seen:** `browser is already running for .../chrome-profile` — ×43 `list_pages`, ×35 `new_page`, ×17 `navigate_page` across 20+ runs (friction.mjs, Aug 2026). Killed runs leave Chrome reparented to launchd; SingletonLock blocks every later session using the legacy shared profile.

**Fix:** `orchestrator/chrome-sweep.mjs` existed but was manual-only. Wired into `tick.mjs` to run `--apply` before each dispatch pass (Aug 2026 retro).

**Status:** fixed — watch whether profile-lock errors drop in the next friction window.

### F-12 · Agents use the schpet `linear` CLI or Linear MCP writes instead of `tools/ticket.mjs`

**Seen:** `linear issue comment CLNT-526 --body` (×23), `linear issue query ...` (×28), plus ×18 Linear MCP `list_issues` validation failures. Regressed in the Nov 2026 4-day trace mine: Claude made 1,857 Linear MCP calls with 55 errors (×10 `type:chore`, ×10 `type:improvement`, ×5 `agent:claude`, ×3 `type:tech-debt`, ×4 `save_comment` schema errors) vs. 0 errors across 80 Antigravity `factory ticket` calls.

**Fix:** Mechanical PreToolUse hook (`tools/guard-hook.mjs` / `plugins/core/hooks/hooks.json`, GH-2488) now denies `mcp__plugin_linear_linear__save_issue` / `save_comment` / `create_issue` / `update_issue` and redirects agents to `factory ticket`.

**Status:** mechanically guarded (GH-2488).

### F-16 · Mutating `git stash` used inside agent worktrees

**Seen:** 22 mutating `git stash` calls (e.g. `git stash -q -u`) across 15 Claude sessions in the Nov 2026 4-day trace mine despite the floor rule forbidding `git stash` in worktrees. Because `.git/refs/stash` is repo-global, a stash pop in one worktree silently steals uncommitted changes from another concurrent worktree.

**Fix:** Mechanical PreToolUse hook (`tools/guard-hook.mjs`, GH-2488) denies `git rebase --autostash` everywhere and denies mutating `git stash` (anything other than `list`/`show`) whenever the target checkout is a git worktree (`.git` is a file).

**Status:** mechanically guarded (GH-2488).

### F-17 · Non-interactive `git` commands hang waiting for an editor

**Seen:** 24 `hint: Waiting for your editor to close the file...` hits across Antigravity sessions in the Nov 2026 4-day trace mine when `git commit`, `git merge`, or `git rebase --continue` ran without `-m` / `--no-edit`.

**Fix:** `runners/run-agent.sh` and `event-runtime/lib/adapters/child-env.mjs` (`safeChildEnvironment`) now default `GIT_EDITOR=true`, `GIT_SEQUENCE_EDITOR=true`, and `GIT_TERMINAL_PROMPT=0` for headless agent runs (GH-2488).

**Status:** fixed (GH-2488).

### F-13 · legalease CI workflow repeat failures

**Seen:** ci.mjs — legalease / CI ×25 failures in 14d, ↑152% slower (median ~7.8min). Recent sample: e2e `test_create_person_appears_in_list` timeout on `table` selector (run 31330944885).

**Fix:** filed [CLNT-1345](https://linear.app/watt-mind/issue/CLNT-1345) — product-repo fix in workflow/tests.

**Status:** filed, Triage.

### F-14 · bj29 E2E / smoke CI repeat failures

**Seen:** ci.mjs — bj29 / E2E ×18 failures (↑29% slower), Smoke Verification ×13 (↑251% slower).

**Fix:** filed [CLNT-1346](https://linear.app/watt-mind/issue/CLNT-1346).

**Status:** filed, Triage.

---

## Fixed

### F-15 · `/factory-merge`'s pre-merge gate accepted a false-green `gh run watch` — `fixed` (WM-1106)

On 2026-09-15 the merge agent merged legalease PR #1170 while two check runs on its head were `failure`: `gh run watch --exit-status` on one workflow run had returned 0 (a run superseded by a newer push exits 0 without ever going green), and the merge one-liner asserted only that the head SHA matched the reviewed one — it never re-checked the check-run summary at merge time. Develop's unit job went red until PR #1171 fixed it forward.

**Fix:** `.claude/commands/factory-merge.md` step 4.3 now states the pre-merge gate as one shell condition — head SHA match **and** a `check-runs` summary with no `failure`/`in_progress`/`queued`/`cancelled`/`timed_out`/`action_required` entries — with two rules spelled out: a `gh run watch` exit code is never a merge input, and a cancelled run on an older (superseded) head is not a red, but a `failure` from any workflow on the current head is. `/merge` shares the same bar; this repo has no `.claude/commands/merge.md` of its own, so the equivalent user-level command file needs the same block by hand.

**Status:** fixed.

### F-1 · zsh glob-expands unquoted `--include=*.ts` — `fixed` (OPS-41)

`(eval):1: no matches found: --include=*.ts` — zsh expands `*.ts` against the current directory and errors when nothing matches, killing the command before grep runs. Fixed as a floor rule (§Shell globs): quote glob arguments. The preferred fix — `NO_NOMATCH` for agent shells — isn't reachable from the runner: it's a zsh `setopt`, not an environment variable, and the harness's Bash tool starts shells from the user's own profile. If unquoted globs persist in transcripts, the next step is setting it in `~/.zshenv`.

### F-2 · `gh pr merge --delete-branch` fails while the worktree exists — `fixed` (OPS-41)

Git refuses to delete a branch checked out in a worktree, so the flag failed on every worktree-based merge. `factory-merge.md` now orders cleanup explicitly: worktree-down first, then delete the branch, and says not to use `--delete-branch`.

### F-3 · Non-canonical Linear labels are attempted — `fixed` (OPS-41)

`Could not resolve label(s): "type:chore"`. The eight canonical `type:*` values are now in `shared/floor.md` (§Linear labels), where every harness sees them.

### F-4 · Stale warm cache made every worktree pay a full compile — `fixed`

Template 99 commits behind turned worktree setup into ~3 min each; three tickets meant ~9 minutes before any code was written. Now `tick.mjs` checks staleness after claiming and refreshes once when it pays (2+ tickets, ≥15 commits behind). See [architecture §2.6](architecture.md).

### F-5 · `ANTHROPIC_API_KEY` silently billed the API and disabled connectors — `fixed`

Runs were billed per token instead of drawing on the subscription, and claude.ai connectors — including the Linear MCP — were disabled without anyone noticing. `run-agent.sh`, `tick.mjs`, `child-env.mjs`, and `factory review` scrub it for child runs; after the Nov 2026 trace mine showed 10 remaining hits from direct shell `claude` invocations in Antigravity sessions, `tools/guard-hook.mjs` (GH-2488) also blocks direct `claude` shell calls while `ANTHROPIC_API_KEY` is set unless explicitly scrubbed.

### F-6 · Unknown slash commands reported success — `fixed`

`subtype:"success"` with `num_turns:0` and `result:"Unknown command"` was treated as ok. Success detection now requires turns > 0 and no unknown-command reply, and names the fix. The underlying cause — commands never installed into the repo — is handled by `bun build/emit.mjs --link-repos`.

### F-7 · `Owned Paths` in fenced code blocks parsed as empty — `fixed`

A correctly specced ticket was undispatchable because the parser only read bullet lists. It now accepts bullets, fenced blocks and indented code. This one is worth remembering as a _shape_: a strict parser silently turning good input into no input looks like an upstream failure, not a parser bug.

---

## Rejected

### R-1 · Per-ticket `claude` processes should run on separate machines

Considered during the cloud/local split. Rejected for now: the binding constraint is the subscription usage window, which is per-account and does not improve by spreading across machines. Revisit only if wall-clock CPU contention — not tokens — becomes the limit.

### R-2 · Automatically pull the main checkout before triage

Rejected. The main checkout routinely holds uncommitted human work; rebasing under someone to save a slightly stale spec is a far worse trade. The runner fetches and reports `behind`/`uncommitted` instead, and leaves the decision to a human.

### R-3 · Screenshot context burn needs a harness block

Rejected for now (Aug 2026 retro). `take_screenshot` dominates context re-sent (576× payload vs 7× for `take_snapshot`), but the floor already mandates snapshot-first and the factory MCP config serves capped webp. Blocking screenshots entirely would break legitimate visual QA. Revisit if screenshot calls don't drop after chrome-sweep reduces retry loops.

### R-4 · coach-wattz Build and Deploy ↑310% slower

Rejected as a factory FIP (Aug 2026 retro). Real trend (median 9.2min, ×5 failures), but coach-wattz is `report_only` in repos.yaml — no agent dispatch, no factory-merge wait time. Belongs in CW team's own CI triage when they next touch deploy, not OPS.

### R-5 · cashsaas CI ×13 repeat failures

Rejected as immediate factory action (Aug 2026 retro). Repeat failures are real but cashsaas has its own workflow; file a CLNT ticket only when an agent is actively dispatching there and merge is blocked. Not filed this retro — lower dispatch volume than legalease/bj29.
