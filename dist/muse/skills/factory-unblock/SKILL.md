---
name: factory-unblock
description: "Re-examine held (ai:blocked) tickets for new evidence and release the ones that no longer need a human. Invoke only when the user explicitly asks to run /factory-unblock or the factory-unblock workflow."
---

# factory-unblock

The user's accompanying request is this workflow's argument string. Wherever these instructions refer to `$ARGUMENTS`, interpret it as that request.

Re-examine the `ai:blocked` holds for the repository I'm currently in: some blockers resolve without anyone commenting on the ticket — the dependency merged, the credential got documented, the code moved on — and this sweep is what notices. Resolve the team from the repo via `config/repos.yaml` (`docs/protocol.md` §1). Use `factory ticket`; on failure retry once then fall back to `factory ticket raw` per the floor.

Target: every open ticket in `Blocked` or `Triage` carrying `ai:blocked`, **oldest hold first** — the longest-stuck ticket has waited longest for this look. Interpret $ARGUMENTS as specific issue IDs or a max count; default is up to 10.

Tickets whose question has already been **answered by a reply** are the triage stage's job (the orchestrator's reply-detection gate resurfaces them) — if you find one, handle it exactly as `factory-triage` would rather than skipping it, but it counts against your cap.

## Claim what you are examining

Same protocol as triage: before working an issue, set `assignee` to yourself and add `ai:in-progress` + `agent:<your-harness>`; leave the state alone. Remove `ai:in-progress` when you finish that issue. One at a time, not a batch up front.

For each held ticket:

1. **Reconstruct the hold** — read the blocking comment, the newest `## Backlog Review Receipt` (`Disposition`: `confirmed` | `monitor` | `blocked` | `retired`, `Evidence`, `Review again when`, `Reviewed at`), and what it says is missing. **Labels alone never hide tickets**: a `backlog-reviewed` label without a valid `## Backlog Review Receipt` does not skip re-examination. If the hold never stated what it needs, treat that as the finding: comment the specific question it should have asked, re-add `ai:blocked` (remove first if present — the fresh label event resets the orchestrator's reply clock), and move on.
2. **Hunt for new or overlooked local evidence** — can this hold be resolved without waiting on the AFK human?
   - a verified human answer is already on the ticket or in linked docs/issues;
   - a blocking/related ticket has since moved to Done, a dependency cleared, or the referenced PR merged;
   - the answer now exists in the repo's `docs/product-decisions.md`, `docs/`, the Linear project Overview, or a newer ticket in the same area;
   - a missing credential/env detail is now in the repo's `docs/` or the operator's runbook;
   - the code moved enough that the premise of the hold is gone (verify in the actual codebase — read-only), or a backlog review receipt's `Review again when` trigger fired / new evidence invalidated its `Disposition`;
   - the hold was an avoidable engineering or convention question (not a genuine user-visible product fork, missing credential, or `Never auto-merge` security boundary) whose answer is directly provable from `origin/<base>` code, tests, or repo conventions.
3. **With verified answers or cleared dependencies: release the hold and refresh the receipt.** Remove `ai:blocked`, comment citing the evidence (link the ticket/PR/doc/ref), and **when a ticket carries a backlog review receipt and its disposition changes, post a refreshed `## Backlog Review Receipt`** recording the updated `Disposition` (`confirmed` | `monitor` | `blocked` | `retired`), `Evidence`, `Review again when`, and `Reviewed at: <YYYY-MM-DD> (<origin/base short SHA>)` (newest receipt governs). Then re-run triage's promote-or-hold: **dispatch eligibility stays independent** of any backlog review receipt or label — promote to `Todo` + `ai:agent-ready` (preserving an existing `tier:*` label or assigning one per the triage sizing rule) only if all five §5 sections are verified against `origin/<base>`; otherwise transition the state to `Triage` (or `Backlog` for `monitor` dispositions) so the next triage tick handles it cleanly. Never promote on a guess — a wrongly released hold hands an implementation agent a question a human was supposed to answer.
4. **Without evidence: leave silently.** No comment, no label churn, no re-stating the question. A sweep that re-derives the same hold on every run is the exact pathology this pipeline keeps having to un-learn (CLNT-504 collected ten identical hold comments). The ticket stays exactly as it was.

Do **not** start implementing anything, and never remove `ai:blocked` just because the hold is old — age is not evidence.

Finish with one batch report: a table of every ticket examined (identifier, held since, verdict: `released → todo` / `released → triage` / `answered, handled` / `still held` + one-line reason), followed by the count of holds that remain waiting on a human. One message, not a ping per ticket.
