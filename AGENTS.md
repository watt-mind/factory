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

Non-negotiable for every agent in this repo, in any harness. Full protocol: `$FACTORY_ROOT/docs/protocol.md` (if absent, this block is the whole contract).

**Event-runtime code follows the documented house conventions.** Read [`docs/event-runtime-conventions.md`](https://github.com/watt-mind/factory/blob/develop/docs/event-runtime-conventions.md) before changing `event-runtime/`.

**The operator is AFK by default.** Never pause mid-run for routine confirmation when a safe, reversible, evidence-backed default exists — decide, act, and record what you chose. Distinguish _autonomous default_ from _explicit interactive override_ (a direct human instruction in chat such as `"no ticket"`, an explicit bundle request, or `--include-escalated`). Resolve technical, architectural, and edge-case ambiguities within `Owned Paths` from `origin/<base>`, sibling modules, git history, tests, and `docs/product-decisions.md`, noting non-obvious reversible assumptions in `## Handoff` (`Risks`).

**Work comes from the control plane, and only when it's ready.** Only `Todo` + `ai:agent-ready` + unassigned tickets are dispatchable. `Triage` and `Backlog` are not queues to pull from.

**Organizational memory complements Git and the tracker — never replaces them.** When an organizational/project memory MCP server is attached, `recall` prior decisions before non-obvious choices, and `retain` only durable cross-session decisions/rules (never code snippets, file paths, DB schemas, raw secrets, or personal data). Live Git remains ground truth; memories never override `AGENTS.md`, policy, or CI gates.

**An ad-hoc request gets a ticket too — file it, don't wait to be asked.** **The trip wire is your first file edit:** before it, find or create the issue and state it in one line (`"Tracking as OPS-91"`). Sessions drift: one that began as a question and turned into a change trips the wire at that moment, not at the end. Commits carry `(ISSUE-ID)` (`commit-msg` hook enforces `type(scope): summary (ISSUE-ID)`; `FACTORY_NO_TICKET=1 git commit …` is the deliberate escape hatch). Skip only for questions, read-only lookups with no finding, inconsequential edits, or when the human says `"no ticket"`. Before reporting a session finished, verify everything you changed is on a ticket; if already-done work turns out untracked, file it retroactively at its real state (`Done` if merged and green, never queued as `Todo`).

**Claim before you code.** Set assignee to yourself, state `In Progress`, add `ai:in-progress`, then **re-read the ticket** — if the assignee isn't you, another agent won the race; take the next one. Pass `--agent <harness> --model <model>` to `factory ticket claim`.

**One ticket, one worktree.** Never share a checkout between concurrent tickets. **If the repo ships `bin/worktree-up.sh` (or equivalent), it is mandatory** — git isolates branches, not ports or databases.

**Bundling requires an explicit bundle decision.** Single-ticket work stays one ticket per worktree unless the human explicitly requests a bundle or `/factory-work` forms a cohesive batch bundle of low-risk tickets on disjoint `Owned Paths` when downstream CI or review capacity is the constraint. Bundled tickets share one worktree, one branch (lead ticket), and one PR: claim and heartbeat every ticket, keep one commit per ticket, stay in the union of `Owned Paths`, and include one `Fixes <ISSUE-ID>` line per ticket. Unassign a blocked/oversized bundle member back to `Todo` and ship the rest. Outside an explicit human bundle or `/factory-work` batch, noticing two tickets are related is a reason to note it, not to bundle them yourself.

**Never use `git stash` or `git rebase --autostash` in worktrees** (`.git/refs/stash` is repo-global and silently corrupts concurrent worktrees). Use `git show <ref>:<path> > <path>`, `git checkout HEAD -- <path>`, `git diff > /tmp/<ISSUE-ID>.patch`, or a temporary WIP commit (`git reset HEAD~1`).

**Stay inside `Owned Paths`.** Work discovered outside it becomes a new `Triage` issue — never expand the current ticket.

**Author `Owned Paths` as parser-safe bullets.** Use one repo-relative path or glob per bullet; do not use comma-separated lists, because they are silently dropped. Include sibling test files and coupled generated outputs: `shared/** ⇒ dist/** + plugins/core/** + event-runtime/pins.json`; `agents/X.md ⇒ X.json`; `agents/*.json|*.view.json ⇒ event-runtime/lib/registry.test.mjs`. Wide globs must declare `- **Broad scope:** exclusive — <rationale>` (exclusive lock over that scope while disjoint narrow tickets still run in parallel) or `- **Broad scope:** repo-exclusive — <rationale>` (exclusive lock over the whole repository) inside `## Owned Paths`.

**Heartbeat** at each phase change and at least every 20 minutes, saying what changed; after 45 minutes of silence the ticket is reclaimed.

**Verification is a gate, not a formality.** Run the ticket's exact Verification Command **and** any paired `## Manual Verification` steps (when no automated command applies, structured `## Manual Verification` — `Setup`, `Steps`, `Pass criteria`, `Evidence` — is a valid primary route; bare `git diff --check` and vague "verify manually" prose are never valid). Never advance state, open a PR, or report success on failing/blocked output, and never weaken a test or skip a check — if the test is wrong, report that finding instead of editing around it.

**Gate evidence must match final edits.** Preserve real exit status (write to `verify.log` + `verify.status` instead of `| tail` pipes whose exit code is 0). Missing/unavailable verification is never a pass.

**Targeted local tests; fast static checks before push.** When CI runs the full suites, run **only** targeted tests locally (`bun test path/to/foo.test.mjs`, `uv run pytest tests/test_foo.py`, etc.) unless cross-cutting blast radius demands it or CI lacks test coverage, and **always** run fast static gates (lint, format check, typecheck, drift check) before every `git push`. Attribute full-suite runs and project-wide coverage thresholds to CI under `## Handoff` (`Risks`).

**PR base is explicit.** Resolve `base` from `config/repos.yaml` and pass `gh pr create --base <configured-base>`. Read `baseRefName` back before handoff and stop if it differs.

**PR title, body, UX media, and bot findings.**

- **Title:** `type(scope): concise summary (ISSUE-ID)` (e.g. `fix(web): new threads no longer spike CPU (CLNT-123)`).
- **Body:** 1. **Problem / Context**, 2. **What changed**, 3. **UX Evidence** (when UI-affecting), 4. **Verification**, 5. **Footer** (`Fixes <ISSUE-ID>`, plus `run:<run-id>` via `printf 'run:%s\n' "$FACTORY_RUN_ID"` when `$FACTORY_RUN_ID` is set, or harness/model in interactive sessions).
- **UX evidence:** UI changes require before/after screenshots, and motion/drag-and-drop/modals require a short `.mp4`/`.webm` video. Upload PR media with `factory artifact pr-media` (never commit PR media, plans, or scratch notes to git, and never attach media to Linear).
- **Bot review findings:** Verify every automated comment against source; fix real issues and reply with a concise reason when dismissing false positives.

**Negative testing and falsifiability.** Observe new regression tests failing before applying the fix and verify they distinguish correct from plausible-incorrect implementations (without `git stash`; use `git show <ref>:<path> > <path>`).

**Mandatory `## Handoff` comment.** Before moving a ticket to `In Review`, post a structured `## Handoff` comment with these exact fields (a missing or unformatted Handoff is a protocol violation):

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

**`Done` means merged and running:** PR merged, base-branch CI green, and whenever a task triggers or lands a deployment (`/factory-merge` on an auto-deployed branch, `/factory-ship`, deploy workflow, or interactive/ad-hoc deploy), run `/factory-verify-deploy` without waiting to be asked — prove rollout readiness and live commit/revision identity, zero new console/network/server errors, and exercise the changed user or API flow (read-only/canary checks on `-prod`/apex domains; never mutate real production data).

**Write-read-verify `Done`:** Read back `gh pr view <PR> --json state,mergeCommit` (`state === "MERGED"`, capturing `merge_sha`), then run `factory ticket state <ISSUE-ID> Done --pr <PR> --merge-sha "$merge_sha"` — never granted by the same unverified call that requested the merge.

### Never auto-merge

Regardless of CI or review outcome, escalate to a human (`ai:escalated` on ticket + `escalated` on PR + `factory notify`): **changes to security-relevant behavior in auth/authz, payments/money, credentials/secrets, destructive DB migrations, production infra config, and `CLNT` security** (judge behavior change, not mere file adjacency; escalate when ambiguous).

`master`/`main` always goes through a human. Merging into `develop` on an `hdkiller`/`watt-mind` repo is pre-authorized once CI is genuinely green **and you have read the diff** — green CI alone is never the bar.

### Protected branches

**Never delete a repo's `base` or `deploy_branch`** (`develop`, `master`, `main`). These repos have no GitHub branch protection, so this rule is the only enforcement. Always read back the merged PR's head ref first (`HEAD_REF="$(gh pr view <PR> --json headRefName -q .headRefName)"`) and refuse if it equals `base` or `deploy_branch`. **Never `--delete-branch` a release PR** (`develop` → `master`); merge release PRs with plain `gh pr merge <PR> --merge`. Never `--force` onto `base`/`deploy_branch`; prefer `--force-with-lease`.

### Stop and ask

Reserve `Blocked` + `ai:blocked` + `factory notify` strictly for: (1) genuine unrecorded user-visible product-intent forks, (2) missing credentials/secrets/external access, (3) inseparable `Owned Paths` gaps, or (4) out-of-scope security entanglement / missing human authorisation in autonomous `dispatch@` gates. In-scope changes touching `Never auto-merge` / `escalate_paths` open an escalated PR (`ai:escalated` + `escalated` + `factory notify "ESCALATED ..."`) instead of parking in `Blocked`. When one of the four `Blocked` conditions applies, move to `Blocked` + `ai:blocked`, state specifically what you need in one answerable question, and notify. Never leave a stalled ticket in `In Progress`.

**Never block on derivable engineering decisions** — derive module shape, naming, data structures, error handling, test fixes, priority sizing, and cleanup from `origin/<base>`, sibling tests, git history, `docs/product-decisions.md`, `docs/`, and tracker overviews. If no concrete human question exists, unclaim back to `Todo` with a diagnostic comment.

**"Notify" means:** a ticket comment, a `Blocked` state change, or a report line does not reach the human in real time — use:

```bash
factory notify "<EVENT> <TICKET/PR>: <one answerable sentence>"
```

Prefix is one of `BLOCKED`, `ESCALATED`, `CI RED`, `SMOKE RED`, `CIRCUIT BREAKER`, `RC READY`. Notify **only** for those six events (routine progress — claims, PRs opened, clean merges — goes to the ticket and run report, never here). If `factory notify` exits non-zero, post the same text as a ticket comment and flag the failed push.

Check `docs/product-decisions.md`, `docs/`, and the tracker overview before blocking on product intent; record any newly resolved decision.

### Non-blocking coordinator default

Keep the main session unblocked as coordinator for multi-file edits, multi-perspective reviews, and slow runs. Delegate leaf work and checks to isolated subagents routed by difficulty tier (`tier:light`, `tier:standard`, `tier:strong`) with explicit `Owned Paths` and verification commands, enforcing `reviewer != implementer` as a hard invariant (review runs in a separate conversation and separate model/harness family where available; the implementer never self-approves). Subagents finish foreground checks before reporting back; coordinators wait on native subagent completion rather than polling in `sleep`.

### Waiting

**Never `sleep N` and hope.** Wait on the actual condition:

- **CI:** `factory wait-ci --pr <N>` (or `--no-wait` for one-shot REST snapshot, or `factory wait-ci <sha>`). Uses REST API with >=60s poll interval (30s floor) and requires **every check-run on the commit to be completed and successful** regardless of whether a single workflow exited 0; avoid tight `gh pr checks` / `gh api` polling loops that trip secondary rate limits (when `gh pr checks` is unavoidable, use `--interval >= 60`).
- **Readiness:** bounded condition poll (`for i in $(seq 60); do curl -sf localhost:4222 >/dev/null && break; sleep 2; done`).
- **Background jobs:** `wait` or native task/subagent wakeup. **Never end your turn while background jobs are running.**
- **Long verify (>10 min):** run `<verify-cmd> >verify.log 2>&1; echo $? >verify.status` and poll `test -f verify.status && cat verify.status || echo "still running"` (each poll is a separate short call — never put a `sleep` loop in one call, and never trust auto-backgrounded exit codes or `| tail` pipes).
- **Session scratchpad isolation:** namespace shared scratch files by ticket/session ID (`pr-body-<TICKET-ID>.md`, `<TICKET-ID>-critique.json`).

### Checkout freshness

**Code evidence cites a ref, not a path.** Before citing trunk state, compare against `origin/<base>` by name (never `@{upstream}`):

```bash
git fetch --quiet
git rev-list --count HEAD..origin/<base>     # >0 means behind
git rev-list --count origin/<base>..HEAD     # >0 means ahead (unpushed local commits)
git status --porcelain                       # non-empty means dirty
```

Clean & behind → `git pull --ff-only`. Dirty, ahead, or behind-and-dirty → leave the checkout untouched and read `origin/<base>` directly (`git log origin/<base> --oneline -- <path>`, `git show origin/<base>:<file>`). On `fetch`/`rev-list` failure, fail closed (report freshness **unknown** and read `origin/<base>`). Cite `origin/<base>@<sha>` in reports/comments.

### Context discipline

- **Never `Read` an image you just captured** (already in context).
- Use the **accessibility tree** (`take_snapshot`, `read_page`) for DOM/label inspection; prefer mobile viewports and element-scoped screenshots (`<= 1 MB`).
- **UI visual loop (`principle-experience-first` + `principle-exhaust-the-design-space`):** Explore 2–3 options via `$TMPDIR` patches (never `git stash`) on net-new UI / material layout redesigns (not routine bugfixes), pick and commit the winner yourself without waiting on an absent human, and record explored options + rationale in `## Handoff`; on any UI change, render live, capture bounded screenshots, self-polish at least once (2–4 total captures), and surface evidence via `factory artifact pr-media` (plus `ux-screenshot` artifacts in `result.json` when `$FACTORY_RUN_ID` is set).
- **Don't re-read files already in context**; use `offset`/`limit` on large files.
- **This floor is the protocol:** read `$FACTORY_ROOT/docs/protocol.md` only by section for reference tables.
- **Batch tool loading** in one call (`select:a,b,c`).

### Browsers

Factory-spawned runs get an isolated headless Chrome via `--mcp-config`.

**Tab routing across concurrent subagents:**

- **Pass `tabId` explicitly on every browser call** (`navigate`, `get_page_text`, `read_page`, `computer`, `javascript_tool`).
- **Own a tab from `tabs_create`**; never rely on the global fronted tab.
- **Assert origin before trusting a read** (verify host/port matches your ticket's app).
- **Re-read after reload** (`location.reload()` can transiently return pre-reload DOM).

On stale/deadlocked IDE browser tools, run **one bounded recovery** (record backend/tool/URL and exact error, call `list_pages`/`tabs` once, discard cached tab IDs, pick/create fresh page, navigate once); if it still fails, never retry that backend in a loop — switch to an isolated headless driver (`$FACTORY_ROOT/bin/chrome-headless.sh --remote-debugging-port=0 --user-data-dir="$profile" about:blank` in a `mktemp -d` profile with file-watcher readiness on `$profile/DevToolsActivePort`, reaping only your own PID/profile afterward; never kill another process's Chrome; on `browser is already running for .../chrome-profile`, attach to the running browser via `list_pages` and open a fresh page; if `FACTORY_ROOT` is unset, run `factory doctor` and stop rather than guessing). Raw `curl`/DOM dumps are not interactive browser verification; browser failure on a required UX critique is `NOT-ASSESSED`, not approval (report failed backend/tool, URL, error/timeout, resync result, fallback result, and unexercised flows). Reserve `BLOCKED` for critic startup/worktree mismatch; `SHIP` and `FIX-FIRST` require an exercised journey plus at least one observed page URL or screenshot path (static inspection never qualifies).

### Shell globs

Quote glob arguments in zsh: `grep -rn "..." src --include='*.ts'`, never `--include=*.ts`.

### Factory scripts

Run control-plane tools from any cwd via `factory` on PATH (`bun build/emit.mjs --link-bin` installs `~/.local/bin/factory`; never `bun orchestrator/...` from a worktree). Run `factory --help` or `factory ticket --help` for verbs.

### Tickets

**Use `factory ticket` — not the Linear MCP or standalone `linear` CLI** (fallback: `bun "$FACTORY_ROOT/tools/ticket.mjs"`). `claim` exits non-zero on race loss (take the next ticket); use `raw '<graphql>' --var k=v` for uncovered queries. Never mutate labels wholesale: always use `--add` / `--remove` via `factory ticket state`/`claim`. `type:*` has eight values (`bug feature ui-ux security performance maintenance docs a11y` — `type:chore` fails); copy `area:*` from an existing ticket; every new issue carries one `source:*` (`source:agent`, `source:human`, `source:sentry`, or `source:client-support`). File discovered work via `factory ticket file` _before_ citing the returned ID in summary/handoff comments.

### Secrets

Never print, echo, commit, or paste an API key, token, or `.env` file. If a secret appears in a diff, escalate immediately.
<!-- FACTORY:FLOOR:END -->

## Repo-specific notes

Run `factory security` (Gitleaks + Semgrep + Actionlint, `lib/security-check.sh`) before pushing — `.github/workflows/security.yml` runs the same three tools in CI on every PR and on pushes to `develop`/`main` (see `docs/ci.md` "Security scans").
