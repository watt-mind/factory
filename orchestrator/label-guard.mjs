#!/usr/bin/env bun
/**
 * Mechanical linear.md §5-template guard for `ai:agent-ready` tickets.
 *
 * `ai:agent-ready` is supposed to mean "has all five §5 sections", but
 * nothing ever enforced that -- a ticket built from a different template can
 * carry the label without meeting it. CLNT-871/872 did exactly this: created
 * via the 4-section Frappe support-ticket ingestion format
 * (frappe-agent-protocol.md §12), landed as Todo + ai:agent-ready + unassigned
 * -- which reads as dispatchable -- with no Owned Paths (so dispatch's
 * collision check has nothing to compare) and no Verification Command (so
 * "done" has no test to run).
 *
 * Checking for five markdown sections is a string match, not a judgment call
 * -- it doesn't need an agent. This runs BEFORE the triage stage so the triage
 * agent only spends investigation budget on tickets that genuinely need
 * (re-)specification, not on re-deriving a header check by hand every pass.
 *
 * Dry-run by default. Nothing is written without --apply.
 *
 *     bun orchestrator/label-guard.mjs                    # show violations
 *     bun orchestrator/label-guard.mjs --apply             # demote them
 *     bun orchestrator/label-guard.mjs --repo legalease
 *     bun orchestrator/label-guard.mjs --repo legalease --apply
 */
import { loadControlPlane } from "../lib/control-plane/index.mjs";
import { loadRepos } from "../event-runtime/lib/repos.mjs";
import { readyPinStatus } from "../lib/queue-summary.mjs";
import {
  BACKLOG_REVIEW_LABEL,
  hasBacklogReviewedLabel,
  latestBacklogReviewReceipt,
} from "../lib/backlog-review-receipt.mjs";
import {
  analyzeOwnedPathsScope,
  duplicateOwnedPathsSections,
  parseOwnedPaths,
  parseVerificationSpec,
  ticketSections,
  ownedPathsClosureGaps,
  readPinManifestRequirements,
  formatOwnedPathClosureGaps,
} from "./owned-paths.mjs";

const AI_AGENT_READY = "ai:agent-ready";

/**
 * Which linear.md §5 sections a description is missing. [] means it passes.
 *
 * Owned Paths is checked with the real parser (owned-paths.mjs), not a header
 * scan, because that is what dispatch actually reads at claim time -- a
 * heading with unparseable content underneath is exactly as useless to
 * dispatch as no heading at all. Acceptance Criteria requires an actual
 * checkbox, not just a heading, because a prose task list under that heading
 * ("Technical Tasks:") isn't the observable checklist §5 asks for.
 */
// "None", "N/A", or "no ... path(s)" within a short span -- covers "None in
// this repo", "No repository paths", "None — infra/deploy verification only".
const NOT_APPLICABLE =
  /\b(none|n\/a|not applicable)\b|\bno\b[^.]{0,30}\bpaths?\b/i;

/**
 * Which of the two *mechanically load-bearing* §5 sections a description is
 * missing. [] means it passes.
 *
 * Deliberately narrower than the full five-section §5 template. An early
 * version also checked Problem & Context, Acceptance Criteria, and Source
 * File Pointers -- against real workspace tickets that produced five false
 * positives (including an Urgent, fully-actionable security ticket) for every
 * two genuine catches, because legitimate tickets vary a lot in how they
 * write context, criteria, and file pointers (agent-surfaced PR findings,
 * evidence-only tickets, non-code infra verification). Owned Paths and
 * Verification Command don't have that problem: one is what dispatch's
 * collision check actually reads, the other is what "done" actually runs, so
 * "missing" is unambiguous rather than a style judgment. A false demotion
 * here costs real disruption to a ready ticket, so this errs toward
 * precision -- catching CLNT-871/872-shaped tickets, not flagging format
 * variation.
 */
export function templateGaps(description = "") {
  // Same duplicate-heading rule as parseOwnedPaths: every matching block
  // counts, so an appended respec cannot disagree with dispatch about which
  // copy is authoritative.
  const secs = ticketSections(description);
  const gaps = [];

  // A non-code ticket (deploy/env-var/business change) legitimately has no
  // repo paths -- linear.md's non-code exception applies here too. Accept an
  // explicit "not applicable" declaration in the section body.
  const ownedNA = secs.some(
    (s) => /\bowned\s+paths\b/i.test(s.heading) && NOT_APPLICABLE.test(s.body),
  );
  if (!parseOwnedPaths(description).length && !ownedNA)
    gaps.push("Owned Paths");

  // Verification uses the same shared parser/contract as promotion validation
  // and dispatch/handoff preflight (`parseVerificationSpec`), so a ticket
  // cannot pass label-guard and then fail dispatch for an unparseable,
  // embedded, generic, or incomplete verification section.
  const verificationSpec = parseVerificationSpec(description);
  if (!verificationSpec.ok) {
    gaps.push(
      verificationSpec.status === "missing_verification"
        ? "Verification Command"
        : `Verification Command: ${verificationSpec.diagnostic}`,
    );
  }

  return gaps;
}

/**
 * Return the structured verification readiness finding for a ticket
 * description, or null when the verification contract is satisfied.
 */
export function verificationReadinessGap(description = "") {
  const spec = parseVerificationSpec(description);
  if (spec.ok) return null;
  return { status: spec.status, diagnostic: spec.diagnostic, spec };
}

/**
 * Extract allowlisted closure globs (e.g. `dist/**`, `plugins/core/**`) from a
 * repo's `ownedPathsPolicy` so legitimate generated-tree closures are not
 * flagged as overly broad.
 */
export function repoClosureAllowGlobs(repo) {
  const direct = repo?.ownedPathsPolicy?.direct;
  if (!Array.isArray(direct)) return [];
  return direct.flatMap((rule) =>
    Array.isArray(rule?.requires) ? rule.requires : [],
  );
}

/**
 * Flag unexplained broad Owned Paths entries (globs/directories outside repo
 * closure allowlist) and duplicate `## Owned Paths` headings (which union old
 * broad globs when respec'd via append).
 *
 * Tickets with an explicitly explained broad scope (`- **Broad scope:**
 * exclusive | repo-exclusive — <rationale>`) are NOT blocked by width alone;
 * dispatch enforces exclusive ownership over that scope or repository instead.
 * Missing/malformed Owned Paths remain distinct and are handled by `templateGaps`.
 */
export function ownedPathsBreadthGaps(description = "", repo = null) {
  const gaps = [];
  const scope = analyzeOwnedPathsScope(description, {
    allowGlobs: repoClosureAllowGlobs(repo),
  });
  if (scope.kind === "broad_unexplained") {
    const detail = scope.declaration.diagnostic
      ? `${scope.declaration.diagnostic}; paths: ${scope.broadPaths.join(", ")}`
      : `Broad Owned Paths without explicit exclusive rationale — narrow to concrete files or declare \`- **Broad scope:** exclusive | repo-exclusive — <rationale>\`: ${scope.broadPaths.join(", ")}`;
    gaps.push(detail);
  }
  const dupCount = duplicateOwnedPathsSections(description);
  if (dupCount) {
    gaps.push(
      `Duplicate Owned Paths headings (${dupCount} blocks are unioned — consolidate with \`factory ticket detail --replace\`)`,
    );
  }
  return gaps;
}

function ownedPathsClosureCheck(description = "", repo, manifestCache) {
  const owned = parseOwnedPaths(description);
  const ownedPolicy = repo?.ownedPathsPolicy;
  if (!ownedPolicy) return { messages: [], gaps: [] };

  let cached = manifestCache.get(repo.name);
  if (!cached) {
    const requirements = ownedPolicy.pinManifests?.length
      ? readPinManifestRequirements(repo.path, ownedPolicy.pinManifests)
      : [];
    cached = { requirements, messagesByOwned: new Map() };
    manifestCache.set(repo.name, cached);
  }

  const key = JSON.stringify(owned.sort());
  if (cached.messagesByOwned.has(key))
    return { messages: cached.messagesByOwned.get(key), gaps: [] };

  const gaps = ownedPathsClosureGaps({
    ownedPaths: owned,
    ownedPathsPolicy: ownedPolicy,
    pinManifestRequirements: cached.requirements,
  });

  const messages = formatOwnedPathClosureGaps(gaps);
  cached.messagesByOwned.set(key, messages);
  return { messages, gaps };
}

/** Convert closure errors into an issue-level guard message without aborting a scan. */
export function ownedPathsClosureGuard(
  description = "",
  repo,
  manifestCache = new Map(),
) {
  try {
    return ownedPathsClosureCheck(description, repo, manifestCache);
  } catch (err) {
    return {
      messages: [
        `Owned Paths Closure: ${err.code ? `${err.code}: ` : ""}${err.message || String(err)}`,
      ],
      gaps: [],
    };
  }
}

export async function fetchReadyIssues(
  repo,
  resolveControlPlane = loadControlPlane,
) {
  return resolveControlPlane({ repoName: repo.name }).listDispatchable({
    team: repo.team,
    project: repo.project,
  });
}

/** Read and classify a ready pin without turning a tracker outage into stale. */
export async function readyPinGuard(issue, listComments) {
  try {
    return readyPinStatus(
      issue.description ?? "",
      await listComments(issue.identifier),
    );
  } catch {
    return "unreadable";
  }
}

/**
 * Verify that a `backlog-reviewed` ticket carries a valid newest
 * `## Backlog Review Receipt` block. Fails closed to `unreadable` on tracker
 * comment read errors so outages never strip valid labels.
 */
export async function backlogReviewReceiptGuard(issue, listComments) {
  try {
    const comments = await listComments(issue.identifier);
    return latestBacklogReviewReceipt(comments, issue.description ?? "");
  } catch {
    return {
      status: "unreadable",
      receipt: null,
      missingFields: [],
      invalidDisposition: null,
      source: null,
    };
  }
}

/**
 * Strip `backlog-reviewed` when no valid `## Backlog Review Receipt` exists.
 * Dispatch eligibility (`Todo` / `ai:agent-ready`) is left strictly untouched.
 */
export async function stripInvalidBacklogReviewed(
  issue,
  repo,
  finding,
  apply,
  resolveControlPlane = loadControlPlane,
) {
  if (!apply) return;

  const reasons = [];
  if (finding?.missingFields?.length) {
    reasons.push(`missing field(s): ${finding.missingFields.join(", ")}`);
  }
  if (finding?.invalidDisposition) {
    reasons.push(
      `invalid Disposition "${finding.invalidDisposition}" (expected: confirmed | monitor | blocked | retired)`,
    );
  }
  const detail = reasons.length
    ? reasons.join("; ")
    : "no valid `## Backlog Review Receipt` block found";

  const body =
    `**Removed \`${BACKLOG_REVIEW_LABEL}\` by the mechanical receipt guard.**\n\n` +
    `Labels alone never hide tickets: this issue carried \`${BACKLOG_REVIEW_LABEL}\`, ` +
    `but its latest backlog review receipt is invalid (${detail}).\n\n` +
    `Dispatch eligibility (\`Todo\` / \`ai:agent-ready\`) was left unchanged. ` +
    `Post a valid \`## Backlog Review Receipt\` block before re-adding \`${BACKLOG_REVIEW_LABEL}\`.`;

  const cp = resolveControlPlane({ repoName: repo.name });
  await cp.updateLabels(issue.identifier, { remove: [BACKLOG_REVIEW_LABEL] });
  await cp.comment(issue.identifier, body);
}

export async function demote(
  issue,
  repo,
  gaps,
  apply,
  resolveControlPlane = loadControlPlane,
) {
  if (!apply) return;

  const body =
    `**Demoted by the \`ai:agent-ready\` template guard.**\n\n` +
    `This ticket was labeled \`ai:agent-ready\` and in \`Todo\`, but its description is missing ` +
    `linear.md §5 section(s) required for that label:\n\n` +
    gaps.map((g) => `- **${g}**`).join("\n") +
    `\n\nMoved back to \`Triage\` and the label was removed so it isn't picked up for dispatch. ` +
    `A triage pass needs to add the missing section(s) before re-labeling \`ai:agent-ready\`.`;

  const cp = resolveControlPlane({ repoName: repo.name });
  await cp.transition(issue.identifier, "Triage", {
    remove: [AI_AGENT_READY],
    demotionComment: body,
  });
}

export function parseArgs(argv = process.argv.slice(2)) {
  const apply = argv.includes("--apply");
  const val = (f) => {
    const i = argv.indexOf(f);
    return i === -1 ? null : argv[i + 1];
  };
  const repos = (val("--repo") || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return { apply, repos };
}

export async function main(
  argv = process.argv.slice(2),
  {
    resolveControlPlane = loadControlPlane,
    resolveRepos = () => [...loadRepos().values()],
  } = {},
) {
  const args = parseArgs(argv);
  const allRepos = resolveRepos().filter(
    (r) => !args.repos.length || args.repos.includes(r.name),
  );
  const repos = allRepos.map((r) => ({
    name: r.name,
    team: r.team,
    project: r.project,
    ownedPathsPolicy: r.ownedPathsPolicy,
    path: r.path,
  }));

  if (!repos.length) {
    console.error(
      args.repos.length
        ? `no repo named "${args.repos.join(",")}" in config/repos.yaml`
        : "no repos configured",
    );
    process.exit(2);
  }

  console.log(
    `=== ai:agent-ready template guard [${args.apply ? "APPLY" : "DRY RUN"}] ===\n`,
  );

  let violations = 0;

  for (const repo of repos) {
    const issues = await fetchReadyIssues(repo, resolveControlPlane);
    const controlPlane = resolveControlPlane({ repoName: repo.name });
    const closureRequirements = new Map();
    const bad = (
      await Promise.all(
        issues.map(async (issue) => {
          const gapNames = [...templateGaps(issue.description ?? "")];
          gapNames.push(
            ...ownedPathsBreadthGaps(issue.description ?? "", repo),
          );
          const closure = ownedPathsClosureGuard(
            issue.description ?? "",
            repo,
            closureRequirements,
          );
          gapNames.push(...closure.messages);
          return {
            issue,
            gaps: gapNames,
            pinStatus: await readyPinGuard(
              issue,
              controlPlane.listComments.bind(controlPlane),
            ),
          };
        }),
      )
    ).filter(
      ({ gaps, pinStatus }) =>
        gaps.length || pinStatus === "stale" || pinStatus === "unreadable",
    );

    console.log(
      `${repo.name}  ${repo.team} / ${repo.project}  --  ${issues.length} ai:agent-ready ticket(s), ${bad.length} guard finding(s)`,
    );

    if (bad.length) {
      violations += bad.length;

      for (const { issue, gaps, pinStatus } of bad) {
        console.log(
          `  ${issue.identifier.padEnd(10)} ${issue.title.slice(0, 60)}`,
        );
        for (const g of gaps) console.log(`      missing: ${g}`);
        if (pinStatus === "stale")
          console.log("      stale: Ready Pin (body changed after promotion)");
        // A comment feed that could not be read is neither fresh nor stale;
        // say so rather than silently passing the ticket as clean.
        if (pinStatus === "unreadable")
          console.log(
            "      unreadable: Ready Pin (comment feed could not be read; re-run)",
          );

        // `--apply` retains its existing structural-template demotion behavior,
        // but a stale pin is reported only. Re-stamping it automatically would
        // erase the approval-boundary signal the pin was introduced to keep.
        if (args.apply && gaps.length) {
          try {
            await demote(issue, repo, gaps, true, resolveControlPlane);
            console.log(`      -> demoted to Triage, ai:agent-ready removed`);
          } catch (err) {
            console.log(`      ! failed: ${err.message || err}`);
          }
        }
      }
    }

    // Mechanical backlog-review receipt guard: labels alone never hide tickets.
    if (typeof controlPlane.listTickets === "function") {
      const openTickets = await controlPlane.listTickets({
        team: repo.team,
        project: repo.project,
      });
      const labeled = openTickets.filter((t) =>
        hasBacklogReviewedLabel(t.labels),
      );
      const badReceipts = (
        await Promise.all(
          labeled.map(async (issue) => ({
            issue,
            finding: await backlogReviewReceiptGuard(
              issue,
              controlPlane.listComments.bind(controlPlane),
            ),
          })),
        )
      ).filter(({ finding }) => finding.status !== "valid");

      if (badReceipts.length) {
        violations += badReceipts.length;
        console.log(
          `${repo.name}  ${repo.team} / ${repo.project}  --  ${labeled.length} ${BACKLOG_REVIEW_LABEL} ticket(s), ${badReceipts.length} receipt finding(s)`,
        );
        for (const { issue, finding } of badReceipts) {
          console.log(
            `  ${issue.identifier.padEnd(10)} ${issue.title.slice(0, 60)}`,
          );
          if (finding.status === "unreadable") {
            console.log(
              "      unreadable: Backlog Review Receipt (comment feed could not be read; re-run)",
            );
            continue;
          }
          if (finding.missingFields.length) {
            console.log(
              `      missing receipt field(s): ${finding.missingFields.join(", ")}`,
            );
          }
          if (finding.invalidDisposition) {
            console.log(
              `      invalid receipt Disposition: ${finding.invalidDisposition}`,
            );
          }
          if (args.apply) {
            try {
              await stripInvalidBacklogReviewed(
                issue,
                repo,
                finding,
                true,
                resolveControlPlane,
              );
              console.log(`      -> removed ${BACKLOG_REVIEW_LABEL}`);
            } catch (err) {
              console.log(`      ! failed: ${err.message || err}`);
            }
          }
        }
      }
    }
  }

  console.log(`\n=== Guard findings: ${violations} ===`);
  if (!args.apply && violations)
    console.log(
      "Run with --apply to demote structural gaps; re-promote stale pins after review.",
    );
}

if (import.meta.main || process.argv[1]?.endsWith("label-guard.mjs")) {
  main().catch((err) => {
    console.error(`Linear API error: ${err.message || err}`);
    process.exit(1);
  });
}
