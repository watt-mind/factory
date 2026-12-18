---
name: factory-triage
description: "Find open Linear issues for this repo and triage them toward agent-ready. Invoke only when the user explicitly asks to run /factory-triage or the factory-triage workflow."
---

# factory-triage

The user's accompanying request is this workflow's argument string. Wherever these instructions refer to `$ARGUMENTS`, interpret it as that request.

Triage the open Linear issues for the repository I'm currently in: turn raw `Triage` tickets into fully specified, agent-dispatchable ones where possible.

Resolve the team from the repo via `config/repos.yaml` (`docs/protocol.md` §1). Use `factory ticket`; on failure retry once then fall back to `factory ticket raw` per the floor. Interpret $ARGUMENTS as specific issue IDs, a max count, or "all" (workspace-wide); default is this repo's team, up to 10 issues.

## Claim what you are triaging

Before working an issue, mark it so it appears in **Agents In Flight** and no other agent picks it up: set `assignee` to yourself and add `ai:in-progress` + `agent:<your-harness>`. **Leave the state alone** — a ticket being specified is still `Triage`; `In Progress` means implementation is underway and would misrepresent it.

**Remove `ai:in-progress` when you finish that issue**, whether you promoted it, held it, or closed it. A claim marker left behind makes a finished ticket look live forever. (The reaper clears stale ones after 45 minutes of silence, but relying on that means a lost 45 minutes.)

Claim one issue at a time as you get to it, not all of them up front — a batch claimed and then abandoned blocks the queue for everything you never reached.

**Answered holds come first.** Before the Triage pile, check for tickets carrying `ai:blocked` (in `Blocked` or `Triage`) that have a comment newer than the label's application — the orchestrator's gate resurfaces exactly these, and a human answer that sits unread costs a round-trip through the slowest part of the pipeline. For each: read the reply, **remove `ai:blocked`**, then re-run promote-or-hold below with the answer in hand (and record the decision in the product-decisions doc where it belongs; if the ticket carried a backlog review receipt and its disposition changes, post a refreshed receipt). If the reply doesn't actually resolve the hold, comment a sharper question and **re-add `ai:blocked`** — removing and re-adding is required, not optional: the fresh label event is what resets the orchestrator's reply detection, and a hold that keeps the old label event gets re-examined every tick forever.

## Backlog review receipts

A valid backlog review receipt uses the canonical `## Backlog Review Receipt` block with a closed `Disposition` (`confirmed` | `monitor` | `blocked` | `retired`), non-empty `Evidence`, an observable `Review again when` trigger, and `Reviewed at: <YYYY-MM-DD> (<origin/base short SHA>)`. When a ticket carries multiple receipts, the **newest receipt governs**. Reuse it when routing instead of re-deriving from scratch, while still verifying code claims against `origin/<base>`:

- **`confirmed` work** — route straight to specification (steps 1–4 below: verify §5 sections, `Owned Paths`, `Verification Command`, and `tier:*` before promoting).
- **`monitor` (recurrence-only) dispositions** — keep `Triage` as a zero-inbox: move monitored issues out of `Triage` into `Backlog`, keep them out of `Todo` / `ai:agent-ready`, and avoid comment churn unless their `Review again when` trigger has fired, new evidence invalidates the disposition, or the operator explicitly names them.
- **Answered holds (`blocked`)** — process answered holds first (above) and post a refreshed `## Backlog Review Receipt` when the disposition changes.
- **Labels alone never hide tickets.** If a ticket carries `backlog-reviewed` without a valid `## Backlog Review Receipt`, triage it normally (and `factory label-guard --apply` strips invalid `backlog-reviewed` labels mechanically).
- **Dispatch eligibility stays independent.** A backlog review receipt or label never substitutes for §5 specification and never grants or blocks dispatch eligibility (`Todo` + `ai:agent-ready` + unassigned).

For each issue in `Triage` state, plus any `Todo` issue that is missing the `ai:agent-ready` label **or carries it without actually satisfying §5** (see step 0 below):

0. **Run the mechanical template guard first, don't re-derive it by hand.** `factory label-guard --repo <this repo> --apply` checks every `Todo` + `ai:agent-ready` ticket in scope for the two §5 sections that are mechanically load-bearing — `Owned Paths` (what dispatch's collision check reads; unexplained broad globs/directories are flagged unless paired with `- **Broad scope:** exclusive | repo-exclusive — <rationale>`, while missing/malformed paths stay distinct) and verification readiness (`## Verification Command` or structured `## Manual Verification` with `Setup`, `Steps`, `Pass criteria`, and `Evidence`, via the exact same parser dispatch uses) — and demotes anything failing straight to `Triage` with a specific diagnostic (absent verification, command embedded outside a verification heading, generic/vague substitute, incomplete manual verification, or unavailable manual dependency), no LLM judgment needed for that part. Run it before working the `Triage` pile so those demotions are already in it. It deliberately does **not** check `Problem & Context` / `Acceptance Criteria` / `Source File Pointers` — those vary too much in legitimate format to check safely by regex (an early version did, and flagged an Urgent, fully-actionable ticket as broken). So still use judgment on anything that looks off in those three sections as you work a ticket normally — the guard catches the mechanical case (a ticket like CLNT-871/872, built from a 4-section support-ticket format rather than the §5 template), not spec-quality judgment calls.
1. **Sanity check** — is it a duplicate of an existing issue, already fixed in the codebase or git history, or obsolete? Check "already fixed" against `origin/<base>`, per the floor's **Checkout freshness** rule — a behind-trunk working tree answers this question wrong in the expensive direction. When hard evidence on `origin/<base>` or the tracker proves it, retire it directly (`Duplicate` linking the surviving issue, or `Canceled` with a commit/PR citation — never delete). When non-obvious, **do not pause to ask for confirmation** — assume the operator is AFK, leave it open (specify it if valid, or flag it as `needs human call` in the summary table), and keep moving.
2. **Specify** — investigate the codebase enough to write the full §5 AI-ready template: `Problem & Context`, observable `Acceptance Criteria` (including a `- [ ] Post-deploy: <observable live check on staging/prod; read-only on prod>` bullet whenever HTTP/API contracts, user-facing flows, SSR/routing, auth/middleware, DB migrations, Dockerfiles/workflows, or external integrations change), `Source File Pointers` and `Owned Paths` (strictly verify path existence on `origin/<base>` for all entries in `Source File Pointers` and `Owned Paths` prior to promoting to `ai:agent-ready` — a pointer or owned path to a nonexistent or moved path breaks concurrency checks or sends the implementation agent to a file that isn't there), and a `Verification Command` that actually runs in this repo **scoped to targeted test files/filters rather than full suites covered by CI** (never bare `bun test`, `npm test`, `uv run pytest`, `cargo test --workspace`, or full Playwright runs when CI runs the suite). **Assess verification gate adequacy**: ensure the command tests the ticket's primary failure mode and is not blind to its primary risk (e.g. typecheck commands covering excluded directories, or vacuous test suites); when gates are known-weak or have coverage gaps, explicitly document compensating checks or verification gaps in the description. For non-code work, the evidence line replaces the verification command.
3. **Route** — correct project, canonical `type:*` + `area:*` labels, evidence-based priority. Add the `source:*` label if missing (`source:human` for owner-filed items, `source:agent`/`source:sentry`/`source:client-support` by origin) — triage is the backstop that keeps source attribution complete. Read the issue's current state before writing — the GitHub integration may have moved it already.

   **Set `blocked by` relations while routing.** If this ticket consumes another open ticket's output — a helper it introduces, a schema it migrates, a decision it records — add the Linear `blocked by` relation now. Dispatch reads it: a ticket with an unfinished blocker never enters the ready queue, and is released automatically the tick after the blocker reaches `Done`. Owned Paths cannot express this (disjoint files, real dependency), and a relation nobody sets is a dependency nobody enforces. This is most of the value of decomposing an epic: the pieces carry their order with them. Only `blocked by` gates dispatch — `related` is annotation.

4. **Promote or hold** — if all five sections are now solid, update the description, add `ai:agent-ready` **and a `tier:*` label** (see below), move to `Todo`, and post a promotion comment stating the tier and why. Holds (`Blocked` + `ai:blocked`) are strictly for unrecorded user-visible product-intent forks, missing credentials/external access, or irreconcilable product scope — **never** for derivable technical/architectural approach, file layout, test strategy, or priority. When one of those true blockers applies, move it to `Blocked` + `ai:blocked` and comment exactly what's missing, phrased as questions I can answer.

   **Sizing rule for the `tier:*` label** (closed vocabulary: `tier:light`, `tier:standard`, `tier:strong`):
   - `tier:light` — one or two files in `Owned Paths`, no path under `escalate_paths` (`config/repos.yaml`), `type:docs` / copy / config-value changes, or a `type:bug` with a repro and a one-line expected fix.
   - `tier:strong` — any path under `escalate_paths` (auth, payments, migrations, prod infra), `type:security`, cross-package or architecture work (`area:architecture`), anything whose acceptance criteria say "design"/"decide" or list open questions, or a ticket that previously failed verification.
   - `tier:standard` — everything else (the default).

   A ticket may carry at most one `tier:*` label. If one is already present, leave it — don't recompute or overwrite an existing tier decision.

   **A hold means `Blocked`, not a comment on a ticket left in `Triage`.** A held ticket that stays in `Triage` is picked up by the next triage tick, and the one after that — the stage re-derives the same conclusion and posts it again forever. CLNT-504 collected **ten** near-identical hold comments this way, CLNT-521 seven. `Blocked` takes it out of the sweep, puts it in the queue report's `BLOCKED — needs a human` section, and one answer from me releases it.

   **Never hold and promote at once.** If you are holding, the ticket must not end the tick carrying `ai:agent-ready`, and must not be in `Todo` — that combination is what dispatch reads as "ready", so a ticket you just said needs a human decision gets handed to an implementation agent that has to invent the very scope you refused to guess at. Strip `ai:agent-ready` when you hold. Three legalease tickets were in exactly this state (CLNT-518, CLNT-686, CLNT-551).

**Before holding, look for the answer.** Check `docs/product-decisions.md` (where it exists), `docs/`, the Linear project Overview, prior tickets in the same area, and `origin/<base>` patterns first — most "unclear intent" holds are questions already answered somewhere, and derivable engineering choices belong to the spec, not a human round-trip. Hold only when a genuine product decision or missing access hasn't been resolved yet.

When you do resolve intent from those sources, cite where in the ticket so the next agent doesn't re-litigate it. When I answer a held question, the answer belongs in the product-decisions doc, not just in the ticket comment.

Batch newly held tickets into a single `factory notify "BLOCKED <repo> triage: <summary of newly held tickets and questions>"` call at the end of the run — never a ping per ticket, and send no notification if zero new holds were created.

Do **not** start implementing anything — triage only. Never promote a ticket you couldn't verify against the actual codebase.

Finish with a summary table: issue, action taken (promoted / held / monitored / duplicate / closed), and what's blocking each held one.
