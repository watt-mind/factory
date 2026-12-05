## Commands

- `bun run lint` — ESLint over root JS and `event-runtime/web` TSX (`bun run lint:fix` to autofix). CI runs it with a `--max-warnings` ratchet (WM-607); see `docs/ci.md`.
- `bun test --timeout 20000 --max-concurrency=4 event-runtime/lib` — fast unit tests.
- `bun run check` — generated-tree drift check (`shared/` vs. emitted output).

<!-- FACTORY:FLOOR:BEGIN -->
<!-- Generated from watt-mind/factory shared/floor.md. Do not edit here — edit
     the source and re-run `node build/emit.mjs`, or your change is lost on the
     next sync. Keep the source prettier-canonical (`npx prettier -w`): some
     repos run prettier on *.md in pre-commit hooks, and any construct prettier
     rewrites (e.g. *emphasis* -> _emphasis_) makes --check read those repos as
     perpetually stale. -->

## Agent operating floor

Non-negotiable for every agent in this repo, in any harness. Full protocol: `$FACTORY_ROOT/docs/protocol.md`. If that path doesn't exist where you're running (a cloud sandbox, someone else's machine), this block is the whole contract — follow it as written and don't infer the rest.

**Event-runtime code follows the documented house conventions.** For module shape, dependency injection, adapter contracts, fail-closed boundaries, and tests, read [`docs/event-runtime-conventions.md`](https://github.com/watt-mind/factory/blob/develop/docs/event-runtime-conventions.md) before changing `event-runtime/`.

**The operator is AFK by default.** Assume no human will read your session output for hours; never pause mid-run for routine confirmation when a safe, reversible, evidence-backed default exists — decide, act, and record what you chose. Distinguish _autonomous default_ from _explicit interactive override_ (a direct human instruction in chat such as `"no ticket"`, an explicit bundle request, or passing `--include-escalated`). Resolve technical, architectural, and edge-case ambiguities within `Owned Paths` from `origin/<base>` conventions, sibling modules, git history, tests, and `docs/product-decisions.md`, noting non-obvious reversible assumptions in your ticket comment and `## Handoff` (`Risks`).

**Work comes from the control plane, and only when it's ready.** A ticket is dispatchable only if it is `Todo` + `ai:agent-ready` + unassigned. `Triage` and `Backlog` are not queues to pull from.

**Organizational memory complements Git and the tracker — never replaces them.** When an organizational or project memory MCP server is attached, `recall` relevant product, business, and architectural decisions before designing or making non-obvious choices. Only `retain` durable cross-session decisions, domain rules, stakeholder context, and operational lessons — never code snippets, file paths, DB schemas, raw secrets, or personal data. Live Git remains ground truth for code and infrastructure specs; memories never override `AGENTS.md`, policy, or CI gates.

**An ad-hoc request gets a ticket too — file it, don't wait to be asked.** A request typed into a chat session is not exempt from the control plane; if it isn't tracked, it is invisible to every other agent and to tomorrow. **The trip wire is your first file edit:** before it, either find the issue that already covers this or create one, and say in one line which it is ("Tracking as OPS-91"). Commits still carry their `(ISSUE-ID)`. Skip the ticket only for ordinary questions, read-only lookups with no actionable finding, and inconsequential edits — and the human can always say "no ticket", which settles it. Sessions drift: one that began as a question and turned into a change trips the wire at that moment, not at the end.

**A local `commit-msg` hook enforces `type(scope): summary (ISSUE-ID)` (WM-609)** — `FACTORY_NO_TICKET=1 git commit …` is the deliberate escape hatch for a commit that genuinely has no ticket.

**Retroactive capture is the backstop, not the plan.** If you notice partway through, or while wrapping up, that work already done has no issue, file it _then_ — with the commits or PR linked and the state set to where the work actually is (`Done` if it is already merged and green), never dressed up as queued work. Before reporting a session finished, check that everything you changed is on a ticket. A late ticket beats an invisible change; both are worse than filing up front.

**Claim before you code.** Set assignee to yourself, state `In Progress`, add `ai:in-progress`, then **re-read the ticket** — if the assignee isn't you, another agent won the race; take the next one. This read-back is the entire concurrency control. When claiming via `factory ticket claim`, pass `--agent <harness> --model <model>` so exact model attribution is recorded without creating ephemeral model labels.

**One ticket, one worktree.** Never share a checkout between concurrent tickets. **If the repo ships a worktree script (`bin/worktree-up.sh` or equivalent), it is mandatory** — git isolates branches, not ports or databases, and a migration against a shared dev database destroys another agent's work silently.

**Bundling several tickets into one worktree requires an explicit bundle decision.** Ad-hoc and single-ticket work stays one ticket per worktree unless the human explicitly requests a bundle or `/factory-work` forms a cohesive batch bundle of low-risk tickets on disjoint `Owned Paths` when downstream CI or review capacity is the constraint. Bundled tickets share one worktree, one branch (named after the lead ticket), and one PR/CI slot: claim _every_ ticket in the bundle and heartbeat all of them, keep one commit per ticket, scope edits to the union of their `Owned Paths`, and include one `Fixes <ISSUE-ID>` line per ticket in the PR body. If one ticket in the bundle turns out to be bigger than it looked or gets blocked, unassign it back to `Todo` and ship the rest instead of stalling the others behind it. Outside an explicit human bundle or `/factory-work` batch, noticing that two tickets are related is a reason to note it, not to bundle them yourself.

**Never use `git stash` or `git rebase --autostash` in worktrees.** The `git stash` stack is repository-global, not isolated per worktree (`.git/refs/stash`). Running `git stash`, `git stash pop`, or `git rebase --autostash` in one worktree will push to or pop from a stack shared across all concurrent agent worktrees. If `git stash push <path>` runs on clean/committed files, it is a no-op that exits 0 without creating a stash entry, and a subsequent `git stash pop` silently pops another agent's stashed uncommitted changes into your worktree, causing silent cross-session data loss and corruption. Strictly avoid `git stash` and `--autostash` in agent worktrees. Use safe alternatives instead:

- Temporarily test pre-fix state: `git show <ref>:<path> > <path>`
- Restore working state: `git checkout HEAD -- <path>`
- Save work in progress: save a patch via `git diff > /tmp/<ISSUE-ID>.patch` (restore with `git apply /tmp/<ISSUE-ID>.patch`) or create a temporary WIP commit on the branch (`git commit -m "wip"`, undo later with `git reset HEAD~1`).

**Stay inside `Owned Paths`.** That glob set is what makes parallel work safe; the dispatcher refuses to run two tickets whose sets intersect. Work discovered outside it becomes a new `Triage` issue — it never expands the current ticket.

**Author `Owned Paths` as parser-safe bullets.** Use one repo-relative path or glob per bullet; do not use comma-separated lists, because they are silently dropped. Include sibling test files, and close generated or coupled inputs: `shared/** ⇒ dist/** + plugins/core/** + event-runtime/pins.json`; `agents/X.md ⇒ X.json`; `agents/*.json|*.view.json ⇒ event-runtime/lib/registry.test.mjs`. When a legitimately wide glob/directory cannot be narrowed to concrete files, declare `- **Broad scope:** exclusive — <rationale>` (exclusive lock over that scope while disjoint narrow tickets still run in parallel) or `- **Broad scope:** repo-exclusive — <rationale>` (exclusive lock over the repository) inside `## Owned Paths`.

**Heartbeat** at each phase change (claimed → implemented → verified → PR open) and at least every 20 minutes, saying what changed. After 45 minutes of silence the ticket is reclaimed.

**Verification is a gate, not a formality.** Run the ticket's exact Verification Command (and any paired `## Manual Verification` steps). When no meaningful automated command exists, a structured `## Manual Verification` section (`Setup`, `Steps`, `Pass criteria`, `Evidence`) is a valid primary route; generic checks (e.g. bare `git diff --check`) and vague "verify manually" prose are never valid substitutes. Never advance state, open a PR, or report success on failing or blocked output. Never weaken a test or skip a check to get green — if the test is wrong, that's a finding to report, not to edit around.

**Gate evidence must match the final relevant edits.** Run the ticket's verification and applicable checks before pushing; preserve the actual test/build/lint exit status when capturing output. Prefer redirecting output to a log and reading it afterward. If a pipeline is necessary, explicitly propagate failures from the gate command; success from `tee` or `tail` is not evidence. Follow the repository's supported test-selection and evidence-reuse policy rather than requiring duplicate broad suites for proven unchanged inputs. Missing or unavailable verification is never a pass.

**Targeted local tests; fast static checks before push.** When CI already runs the repository's test suites, run **only** the targeted unit, integration, or E2E test files/cases covering your change locally (e.g. `bun test path/to/foo.test.mjs`, `uv run pytest tests/test_foo.py`, `cargo test -p crate test_name`, or a single Playwright spec) — never run full unit or E2E suites locally unless cross-cutting blast radius genuinely requires it or CI lacks test coverage; conversely, **always** run fast, low-CPU static gates (lint, format check, typecheck, generated-tree drift check, framework system check) locally before every `git push` so trivial static failures never burn a CI cycle. Ticket-level verification runs focused test commands only: attribute full-suite runs and project-wide coverage thresholds to CI, and record deferred full-suite checks explicitly under `Risks` in `## Handoff` rather than omitting them or running full suites locally unless cross-cutting blast radius demands it.

**PR base is explicit.** Resolve the repository's `base` from `config/repos.yaml` and always create ticket PRs with `gh pr create --base <configured-base> ...`; GitHub's default branch is not a fallback. Read the opened PR's `baseRefName` back before handoff and stop if it differs from the configured base.

**PR title, body, UX media, and bot findings.**

- **Title:** Conventional commit in plain language with the ticket ID: `type(scope): concise summary (ISSUE-ID)` (e.g. `fix(web): new threads no longer spike CPU (CLNT-123)`).
- **Body:** Keep it scannable and non-redundant — the diff already lists every symbol. Structure:
  1. **Problem / Context** (1–2 sentences on why this change exists).
  2. **What changed** (concise behavior bullets, not a file-by-file symbol catalog).
  3. **UX Evidence** (required for UI-affecting PRs — see below).
  4. **Verification** (exact command + pass summary).
  5. **Footer** (always at the bottom): `Fixes <ISSUE-ID>` (one line per ticket in a bundle), followed by `run:<run-id>` in dispatched runs (when `$FACTORY_RUN_ID` is set) or the model and harness that did the work in interactive sessions.
- **UX evidence (images & short videos):** UI changes require before/after screenshots; motion, drag-and-drop, modals, or timing-sensitive interactions require a short video (`.mp4`/`.webm`). Upload PR media with `factory artifact pr-media` (alias `factory pr-media`, backed by `artifacts.watt-mind.com`) — **never commit PR-only screenshots, videos, implementation plans, or scratch notes to git**.
- **Bot review findings:** Verify every automated review comment against the source; fix real issues, and reply with a concise written reason when dismissing false positives. Never blindly apply or silently ignore bot findings.

**Negative testing and falsifiability.** New regression tests must be observed failing before applying the fix to prove they test the actual failure mode and are not vacuous. Verify that tests distinguish correct implementations from plausible incorrect ones (without using `git stash`; use safe per-file reverts such as `git show <ref>:<path> > <path>`). A test that passes before the fix is applied tests nothing.

**Mandatory `## Handoff` comment.** Before moving a ticket to `In Review`, post a structured `## Handoff` comment on the ticket with these exact fields:

```
## Handoff
- PR: <url>
- Model: <harness> / <model>
- Verification: `<the ticket's exact command>` — pass, <one-line result summary>
- Manual verification: pass | fail | blocked — <recorded evidence, or omit when not applicable>
- UX critique: required — SHIP | required — FIX-FIRST resolved in <n> round(s) | skipped — <reason>
- Files: <n> changed, all within Owned Paths   (or: exceptions listed with why)
- Risks: <what the reviewer should look at first, including any reversible engineering assumptions made without blocking, or "none known">
```

Posting this structured comment is a mandatory prerequisite before advancing a ticket to `In Review`. The merge stage reviews directly from this comment; a vague Handoff slows review, and a missing or unformatted one is a protocol violation.

**`Done` means merged and running:** PR merged, base-branch CI green after the merge, and end-to-end post-deploy verification green whenever a task triggers or lands a deployment (via `/factory-merge` on an auto-deployed branch, `/factory-ship`, a deploy workflow, or an interactive/ad-hoc deploy): run `/factory-verify-deploy` without waiting to be asked — (1) prove rollout readiness and live commit/revision identity, (2) confirm zero new console, network, or server/container errors, and (3) exercise the changed user or API flow against the live URL (full flow on staging/dev; strictly read-only or designated canary checks on `-prod`/apex domains — never mutate real production data).

**Write-read-verify `Done`:** Marking a ticket `Done` requires an observed merge commit SHA read back from the merged PR (`gh pr view <PR> --json state,mergeCommit` confirming `state === "MERGED"` and capturing `merge_sha`, then `factory ticket state <ISSUE-ID> Done --pr <PR> --merge-sha "$merge_sha"`), never granted by the same unverified call that requested the merge.

### Never auto-merge

Regardless of CI or review outcome, these come back to a human with findings: **auth/authz, payments or money movement, credential and secret handling, destructive DB migrations, production infra config, and `CLNT` security behavior.** When escalating, add `ai:escalated` to the ticket — that's what surfaces it in the human's "My Decisions Needed" view — and notify (see below).

The test is whether the diff **changes security-relevant behavior**, not whether a file sits near security code — read as file-adjacency this list swallows every PR in an app where auth is everywhere, and that trains everyone to rubber-stamp it. When it's genuinely ambiguous, escalate: a false escalation costs one message, a wrong merge costs a client incident.

`master`/`main` always goes through a human. Merging into `develop` on an `hdkiller`/`watt-mind` repo is pre-authorized once CI is genuinely green **and you have read the diff** — green CI alone is never the bar.

### Protected branches

**Never delete a branch that is any repo's `base` or `deploy_branch`** — `develop`, `master`, `main`. These repos have no GitHub branch protection (the plan doesn't include it), so this rule is the only thing enforcing it. `origin/develop` has been deleted by factory cleanup more than once.

Deleting it is not a tidy-up that someone can undo in a minute: it orphans every open PR targeting it, breaks `git log origin/master..origin/develop` (the ship-list source of truth), and leaves the next dispatch with no base to branch worktrees from.

Two rules, both mechanical:

**Delete only the head ref of the PR you just merged, and read the name back rather than assuming it:**

```bash
HEAD_REF="$(gh pr view <PR> --json headRefName -q .headRefName)"
```

A branch name you inferred from the ticket ID, or carried over from an earlier PR in the batch, is the one that deletes the wrong thing. If `$HEAD_REF` equals the repo's `base` or `deploy_branch`, do not delete it — that is not an edge case to handle, it is a sign you are looking at the wrong PR.

**Never `--delete-branch` a release PR.** A release PR is `develop` → `master`, so its head **is** `develop` and the flag does exactly what it says. Release PRs are merged with a plain `gh pr merge <PR> --merge`.

Same care for force-pushes: never `--force` onto a `base` or `deploy_branch`, and prefer `--force-with-lease` anywhere you do force.

### Stop and ask

Reserve `Blocked` + `ai:blocked` + `factory notify` strictly for: (1) genuine unrecorded user-visible product-intent forks, (2) missing credentials, secrets, or external access, (3) inseparable `Owned Paths` gaps, or (4) out-of-scope security entanglement or missing human authorisation in autonomous `dispatch@` gates. For in-scope `/factory-ticket` or `/factory-work` changes that touch `Never auto-merge` or `escalate_paths` surfaces, implement, verify, and open an escalated PR (`ai:escalated` on the ticket + `escalated` on the GitHub PR + `factory notify "ESCALATED ..."`) for human review without auto-merging; reserve pre-push `Blocked` + `ai:blocked` holds for out-of-scope security entanglement, missing human authorisation in autonomous `dispatch@` gates, unrecorded product intent, or missing credentials. When one of those four `Blocked` conditions applies, move the ticket to `Blocked` + `ai:blocked`, say specifically what you need in one answerable question, and notify. Never leave a stalled ticket sitting in `In Progress`.

**Never block on derivable engineering decisions** — module shape, naming, data structures, error handling, test fixes, priority sizing, or cleanup are derived from `origin/<base>`, sibling tests, git history, `docs/product-decisions.md`, `docs/`, and the tracker project overview. If an agent fails to produce a valid fix with no concrete human question, unclaim the ticket back to `Todo` with a diagnostic comment rather than parking it in `Blocked`.

**"Notify" means exactly this command** — a ticket comment, a `Blocked` state change, or a line in your final report does not reach the human in real time:

```bash
factory notify "<EVENT> <TICKET/PR>: <one answerable sentence>"
```

Event prefix is one of `BLOCKED`, `ESCALATED`, `CI RED`, `SMOKE RED`, `CIRCUIT BREAKER`, `RC READY`. It pushes a Telegram message to the human and exits non-zero on failure — if it fails, post the same text as a ticket comment and flag the failed push in your report. Notify only for those six events; routine progress (claims, PRs opened, clean merges) goes to the ticket and the run report, never here.

Before blocking on product intent, check whether it's already written down — the repo's `docs/product-decisions.md`, `docs/`, or the tracker project overview. If you resolve a decision that wasn't recorded, record it.

### Non-blocking coordinator default

For multi-file edits, multi-perspective reviews, or slow test and build runs, keep the main session unblocked as coordinator. Delegate leaf implementation, codebase exploration, and checks to isolated subagents routed by difficulty tier (`tier:light`, `tier:standard`, `tier:strong`) with explicit `Owned Paths` and verification commands, reserving main context for steering, cross-slice seams, and final gates. Enforce `reviewer != implementer` as a hard invariant: the implementing agent never silently self-approves its own diff; review runs in a separate agent conversation (and a separate model or harness family where available). Subagents complete their foreground checks before reporting back; coordinators wait on native subagent completion rather than polling or spinning in `sleep`.

### Waiting

**Never `sleep N` and hope.** A fixed sleep is either too long (dead wall-clock in a process that is holding a slot) or too short (a flaky check that then gets retried). Wait on the actual condition instead.

**For CI:**

```bash
# Watch all REST check-runs on a PR (follows head SHA updates on push,
# polls at >=60s interval, and enforces the F-15 all-check-runs gate):
factory wait-ci --pr <N>

# Watch multiple PRs on one shared REST tick, or take a one-shot REST snapshot:
factory wait-ci --pr <N1> --pr <N2>
factory wait-ci --pr <N> --no-wait

# Watch a specific commit SHA (e.g. base branch after merge):
factory wait-ci <sha>
```

`factory wait-ci` uses GitHub's REST API exclusively (`repos/<owner>/<repo>/pulls/<N>`, `gh run list`/`gh run watch`, and paginated `repos/<owner>/<repo>/commits/<sha>/check-runs`) with a 60-second poll interval (30s minimum floor) and enforces the F-15 gate: every check-run on the commit must be completed and successful, regardless of whether a single workflow run exited 0. Do not default to the GraphQL-backed `gh pr checks` waiter: it polls every 10 seconds by default and can exhaust the shared GraphQL budget. Use `factory wait-ci --pr <N> --no-wait` for a one-shot REST snapshot instead of `gh pr checks`.

**For a dev server, migration, or anything with an observable ready state** — poll the condition on a short interval with a bounded ceiling, so it returns as soon as it is up and still terminates if it never is:

```bash
for i in $(seq 60); do curl -sf localhost:4222 >/dev/null && break; sleep 2; done
```

**For a background job you started**, wait on the process (`wait`, or the harness's own background-task mechanism) rather than guessing how long it takes.

**Never end your turn while background jobs are running.** Subagents must not park mid-flow or yield prematurely while waiting for slow commands, test suites, or background sub-processes. When an agent yields without active foreground execution, the orchestrator cannot distinguish between an agent legitimately waiting on slow work, an agent stalled needing a nudge, or an agent finished but under-reporting. Block on readiness (e.g. `factory wait-ci --pr <N>`, `wait <pid>`, or bounded polling) until the work is complete before completing your turn.

**Long-running verify commands: use the status-file idiom.** The Bash tool auto-backgrounds any foreground command that outlives its `timeout` (max 600000ms) — even one launched with `run_in_background` left false and an explicit large timeout. The auto-backgrounded call's framing exit code is not the command's exit code, so a `0` there proves nothing. For any verify command expected to exceed ~10 minutes, never trust the framing exit code; run the command so its own exit code is written to a status file, with output directed to a log file, then poll for the status file with repeated short Bash calls:

```bash
<verify-cmd> >verify.log 2>&1; echo $? >verify.status
```

```bash
test -f verify.status && cat verify.status || echo "still running"
```

Once the status file exists, its content is the command's real exit code — read the log file (`tail -30 verify.log`) for the summary. Each poll is a separate short call that returns immediately; never put a `sleep` loop in a single blocked call to wait one out.

Do not judge a long test run through `| tail -N` pipe framing either: piped stdout is fully buffered while the test runner's progress and summary on stderr are not, so the buffered stdout flushes at process exit and pushes the real summary out of the tail window — and the pipeline's exit code is the last command's (`tail`'s, always 0), not the test run's. That is a false-pass trap. Direct output to a log file and read the status file instead.

**GitHub Actions secondary rate limits.** Avoid rapid, unthrottled polling of GitHub's Actions and jobs APIs (e.g. tight loops calling `gh run view` or `gh api`). Aggressive polling triggers GitHub's secondary rate limits and blocks the harness. Prefer `factory wait-ci` (REST-only, 60s default interval, 30s floor); the GraphQL-backed `gh pr checks` fallback must use an interval of at least 60 seconds when unavoidable.

**Session scratchpad isolation.** Never use generic shared filenames (such as `pr-body.md` or `scratch/critique.json`) across concurrent tasks. Reviewer, implementer, and critic agents operating in shared session scratchpads must namespace all temporary files by ticket ID or session identifier (e.g. `pr-body-<TICKET-ID>.md`, `<TICKET-ID>-critique.json`) to prevent cross-agent collisions and silent overwrites.

Measured on real runs: single `sleep 180` and `sleep 75` calls, plus a `sleep 60` after starting a dev server that was ready in a fraction of that. Each one is a per-ticket process sitting idle while holding a concurrency slot.

### Checkout freshness

**Code evidence cites a ref, not a path.** Any claim about what the code currently does — "already shipped", "that flow no longer exists", "the acceptance criteria are met" — is a claim about the trunk, and the main checkout is not the trunk. It is a working copy that may be behind, may be ahead of what's pushed, and may hold someone's uncommitted work. Before you read the tree as evidence, compare against `origin/<base>` by name — never `@{upstream}`, which depends on tracking config the checkout may not have and silently compares against the wrong branch (or none) when it doesn't:

```bash
git fetch --quiet
git rev-list --count HEAD..origin/<base>     # >0 means behind
git rev-list --count origin/<base>..HEAD     # >0 means ahead (unpushed local commits)
git status --porcelain                       # non-empty means dirty
```

The tree is trustworthy only when all three come back clean — not behind, not ahead, not dirty. Behind and otherwise **clean** → `git pull --ff-only`; it cannot create a merge commit or lose work, so it is safe to do unattended. **Dirty, or ahead, or behind-and-dirty** → leave the checkout alone and read the remote ref instead:

```bash
git log origin/<base> --oneline -- <path>   # was it actually shipped?
git show origin/<base>:<file>               # what does it say now?
```

Ahead-only (clean, not behind, but carrying unpushed commits) still routes to `origin/<base>` — those commits are real, but they are not what "shipped" means to anyone reading the remote, so evidence has to come from the ref others can check.

**A failed `git fetch` or a failed `rev-list` is not "assume clean."** No network, no configured remote, a renamed base branch — any of these make the comparison fail, and letting a non-zero exit fall through to a default of `0` reads as "not behind" when the honest answer is "don't know." Fail closed: on failure, report freshness as **unknown**, say so in the report, and fall back to reading `origin/<base>` directly rather than trusting the tree.

Never pull over uncommitted work to get a fresher read — those files are a human's in-flight change, and losing them costs far more than a slightly stale spec. Reading `origin/<base>` gets the same correctness without touching the tree.

Then **name the ref your evidence came from** in the report or the ticket comment. `origin/develop@a1b2c3d` is checkable by the next reader; "I read the file" is not.

Dispatch is exempt — the worktree script branches from `origin/<base>`, so ticket work always starts current. The exposure is the read-only stages (sweep, triage, audit), which read the main checkout: against a stale one, a shipped feature reads as unshipped and an overtaken ticket keeps its place in the queue.

### Context discipline

A tool result is not paid for once. It stays in the context window and is re-sent on every later turn, so a large payload early in a long run is charged dozens of times. Measured across 485 real runs: 193MB of tool output became **10.1GB** of re-sent context, and **74% of that was images**.

**Screenshots are expensive in context — capture boundedly, never blindly.** A full-page PNG averages 199KB — roughly a hundred times a typical command's output, and it stays resident for the rest of the session.

- **Never `Read` an image you just captured.** The capture already put it in context; reading the file back doubles it for nothing. This was 572 payloads across the measured runs.
- Use the **accessibility tree** (`take_snapshot`, `read_page`) for structural DOM/label navigation — labels, hierarchy, focus order, presence of an element. It averages 7KB against 199KB and is more precise for those questions. Prefer a **mobile viewport** and a **specific element** over a full desktop page when capturing screenshots.
- **Mandatory UI visual loop (`principle-experience-first` + `principle-exhaust-the-design-space`):**
  1. On net-new UI surfaces, material layout redesigns, or explicit design-exploration requests (never routine bugfixes), explore 2–3 distinct layout/interaction options (`principle-exhaust-the-design-space`, using `$TMPDIR` patches, never `git stash`), autonomously select and commit only the winner without pausing on an AFK human, and record the options + rationale in the ticket comment / `## Handoff` (or interactive summary).
  2. On **any** UI-affecting change, render the live UI, capture a bounded screenshot (prefer mobile viewport / element scope), critique visual hierarchy, spacing rhythm, alignment, contrast, truncation, and states coldly (`principle-experience-first`), and iterate **at least once** to polish rough first-draft UI (capping total captures to 2–4 bounded screenshots, `≤ 1 MB` each).
  3. Surface screenshots and short videos by default (never commit to git or attach to Linear): upload PR visual evidence with `factory artifact pr-media` (alias `factory pr-media`, using `--before`/`--after` for UI diffs and `.mp4`/`.webm` for motion/drag-and-drop/modals) so GitHub renders it inline in `## UX Evidence`; in dispatched runs (`$FACTORY_RUN_ID` set), also declare 1–4 `ux-screenshot` artifacts in `result.json` (falling back to `$FACTORY_WEB_URL/api/artifacts/<sha256>` or a concrete transport exception only if remote upload is unavailable).

**Don't re-read what you have already read.** 285 duplicate reads of an identical path inside a single run were measured. If you read a file, it is still in your context — scroll back rather than re-reading. For a large file, `offset`/`limit` the part you need instead of pulling all of it.

**This floor is the protocol.** Do not `cat` `$FACTORY_ROOT/docs/protocol.md` for something answered above — it was re-read 156 times across 96 runs for rules already written here. Go to it only for the reference tables (routing, labels, the five-section template, adapter verbs), and read the specific section, not the file.

**Batch tool loading.** When tools must be loaded before use, request every tool the task needs in **one** call (`select:a,b,c`). Each extra call is a full round trip that re-sends the whole context.

### Browsers

Factory-spawned sessions get their **own isolated headless Chrome** (via `--mcp-config`, `config/mcp/claude.json` in the factory repo) — a temp profile per session, screenshots served as capped webp. There is nothing to share and nothing to fight over.

**Tab routing across concurrent subagents.** In harnesses sharing a browser pane (e.g. Claude Browser pane), all subagents in a session share a single flat tab pool and one global fronted tab. Calls omitting `tabId` race on whatever tab a sibling fronted, silently reading or writing another ticket's app (misdiagnosed as product or auth bugs).

- **Pass `tabId` explicitly on every browser call** — `navigate`, `get_page_text`, `read_page`, `computer`, `javascript_tool`. Explicit `tabId` routes correctly; omitting it targets the fronted tab, which any sibling can steal.
- **Own a tab from `tabs_create`** and never rely on the fronted tab — fronting is global mutable state.
- **Assert origin before trusting a read** — verify the host/port in the page output matches your ticket's app before acting on page text or screenshots.
- **Re-read after reload** — reading immediately after `location.reload()` can return the pre-reload DOM; take a second read before concluding a session or auth state is invalid.

If an IDE browser tool reports a stale/missing tab, its tab listing disagrees with navigation, or a call deadlocks, use **one bounded recovery**: record the backend/tool/URL and exact error (or the harness timeout with no result), call `list_pages`/`tabs` once, discard every cached tab ID, select or create a page from the fresh result, and navigate once. If listing and navigation still disagree or either call times out, that browser backend is unavailable — never retry it in a loop.

Use an independent isolated headless backend when the harness provides one (the factory Chrome DevTools MCP or Pi `chrome_devtools_*`), rather than reusing the broken IDE registry. Let the backend own the browser lifecycle whenever possible. On display-less Linux, launch through the factory wrapper. If `FACTORY_ROOT` is unset, do not guess its location: run `factory doctor`, record that the fallback is not configured, and stop browser recovery. For a CDP-capable fallback driver, kept in one managed shell session:

```bash
profile="$(mktemp -d "${TMPDIR:-/tmp}/factory-browser.XXXXXX")"
"$FACTORY_ROOT/bin/chrome-headless.sh" --remote-debugging-port=0 \
  --user-data-dir="$profile" about:blank >"$profile/chrome.log" 2>&1 &
chrome_pid=$!
bun -e 'import { existsSync, watch } from "node:fs"; const [file, dir] = process.argv.slice(1); if (existsSync(file)) process.exit(0); const timer = setTimeout(() => process.exit(1), 10000); const watcher = watch(dir, () => { if (existsSync(file)) { clearTimeout(timer); watcher.close(); process.exit(0); } });' \
  "$profile/DevToolsActivePort" "$profile"
```

The file watcher is the bounded readiness gate; never replace it with a fixed sleep. Attach the fallback driver using `$profile/DevToolsActivePort`. If readiness or attachment fails, preserve the exact error and the last lines of `$profile/chrome.log`, then clean up. After failure or after the review, stop and reap only that child and remove only the profile created above: `kill "$chrome_pid" 2>/dev/null || true; wait "$chrome_pid" 2>/dev/null || true; rm -rf -- "$profile"`. A raw `curl`, DOM dump, source read, or bare headless screenshot is not an interactive browser fallback and cannot support a UX verdict. If no independent driver exists or launch/attach fails, stop browser recovery and continue only with non-browser verification.

**Never kill another process's Chrome or delete another profile**; a killed browser mid-flight destroys another agent's verification run. `browser is already running for .../chrome-profile` means you are outside the factory config (interactive session, older harness) where the profile is shared — attach to the running browser (`list_pages`, then work in your own fresh page) rather than fighting the lock.

For a required UX critique, browser failure is `NOT-ASSESSED`, not approval. Report the failed backend/tool, requested URL, exact error or timeout, registry-resync result, fallback launch/attach result, and unexercised flows. Reserve `BLOCKED` for the critic's startup worktree/shell mismatch. `SHIP` and `FIX-FIRST` require an exercised journey plus at least one observed page URL or screenshot path; static inspection never qualifies.

### Shell globs

Quote glob arguments: `grep -rn "..." src --include='*.ts'`, never `--include=*.ts`. zsh expands the unquoted form against the current directory and **errors** when nothing matches there, killing the command before grep runs. Seen repeatedly in real transcripts.

### Factory scripts

Mechanical factory tools run from **any cwd** via the `factory` CLI on PATH — product checkouts and worktrees do not contain `orchestrator/` or `tools/`.

```bash
factory ticket get CLNT-616
factory queue --repo bj29
factory next --repo bj29
factory label-guard --repo bj29 --apply
```

Install once: `bun build/emit.mjs --link-bin` (symlinks `~/Develop/factory/bin/factory` → `~/.local/bin/factory`). `factory notify` is the cwd-independent wrapper around the human interrupt channel. Never `bun orchestrator/...` from a worktree — that path is not there.

### Tickets

**Use `factory ticket` — not the Linear MCP, and not the standalone `linear` CLI.** The MCP fails input validation often enough that 96 measured runs fell through to a hand-rolled GraphQL fallback; the schpet `linear` CLI fails differently (`linear issue comment CLNT-526 --body` is wrong syntax — it needs `comment add`; `linear issue query` with hand-rolled filters errors on type coercion). Both waste turns. The factory tool is in git, has the protocol's guardrails built in, and its claim verb performs the read-back that _is_ the concurrency control.

You work in a worktree, not in the factory checkout. **`factory ticket` resolves the checkout itself**; headless runs also set `$FACTORY_ROOT`. Fallback when the CLI is missing: `bun "$FACTORY_ROOT/tools/ticket.mjs"`.

```bash
factory ticket get CLNT-616                              # ticket, state, labels, criteria
factory ticket claim CLNT-616 --agent claude             # assign + In Progress + labels + read-back
factory ticket comment CLNT-616 "..."                    # the heartbeat
factory ticket state CLNT-616 "In Review" --add ai:needs-review
factory ticket file --team CLNT --title "..." --body "..." --type bug
factory ticket queue --team CLNT                         # what is dispatchable
```

`claim` **exits non-zero when another agent won the race** — that is not a retry, it means take the next ticket. For anything the verbs do not cover, `raw '<graphql>' --var k=v` beats inventing a new flag.

**Attribution.** Factory runs set `$FACTORY_RUN_ID`. Comments and issues filed through `tools/ticket.mjs` are stamped with it automatically; the one surface the tool cannot reach is GitHub, so end every PR body with a concrete final `run:<run-id>` line (after `Fixes <ISSUE-ID>`): append it with `printf 'run:%s\n' "$FACTORY_RUN_ID"`, never paste the literal variable reference. That line joins the PR back to its transcript and metrics row when someone asks "which run produced this?". Unset (interactive session) — omit it.

**Labels are replaced wholesale, never merged.** Always go through `--add` / `--remove` via `factory ticket state` or `factory ticket claim`; a hand-written mutation or `linear issue update -l` that passes only the labels you want added silently replaces the entire label set, stripping `type:*`, `area:*`, `source:*`, and other existing taxonomy labels from the ticket. `type:*` has exactly eight values: `bug feature ui-ux security performance maintenance docs a11y` — `type:chore` fails. `area:*` is per-team; copy an existing ticket in the project rather than inventing one. Every new issue carries exactly one `source:*`: `source:agent` for work you discover yourself, `source:human` for a direct request, `source:sentry` / `source:client-support` for those intake paths.

**Strict order of operations for discovered work.** Discovered work filed during a merge review or ticket session cannot have its ticket ID known prior to creation. Pre-writing cross-references in summary or handoff comments before filing causes fake or broken identifiers. Follow this strict order: file follow-ups first via `factory ticket file`, collect the returned issue identifiers, and then author summary and handoff comments referencing those real IDs.

### Secrets

Never print, echo, commit, or paste an API key, token, or `.env` file — not into a transcript, a PR, a ticket comment, or a log. Scripts read credentials themselves. If a secret appears in a diff, that's an escalation, not a cleanup.
<!-- FACTORY:FLOOR:END -->

## Repo-specific notes

Run `factory security` (Gitleaks + Semgrep + Actionlint, `lib/security-check.sh`) before pushing — `.github/workflows/security.yml` runs the same three tools in CI on every PR and on pushes to `develop`/`main` (see `docs/ci.md` "Security scans").
