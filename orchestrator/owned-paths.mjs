/**
 * Owned Paths collision detection.
 *
 * Two tickets may run concurrently only when their `Owned Paths` glob sets are
 * disjoint. This replaces title-keyword matching, which both over- and
 * under-fires: "Fix login button copy" and "Rewrite auth middleware" share the
 * keyword "auth"-adjacent vocabulary while touching unrelated files, and
 * "Onboarding wizard polish" collides with "Profile page spacing" without
 * sharing a single word.
 *
 * `Owned Paths` is a mandatory section of every ai:agent-ready ticket
 * (linear.md §5), so the machine-readable answer already exists — parse it
 * rather than guessing from prose.
 *
 * Deliberately dependency-free: this runs from launchd with the system node and
 * must not require an install step to work.
 *
 * Glob expansion supports `**`, `*`, `?`, and recursive `{a,b}` brace
 * alternation. Wildcards remain glob syntax inside each brace branch; malformed
 * brace expressions are refused rather than being passed through to RegExp.
 */

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";

/** Inputs whose changes alter the zero-pack merged registry digest. */
export const REGISTRY_INPUT_GLOBS = [
  "event-runtime/agents/**",
  "event-runtime/event-types.json",
  "event-runtime/edges.json",
  "event-runtime/schedules.json",
];

/** The tracked zero-pack registry digest baseline. */
export const REGISTRY_DIGEST_BASELINE_PATH =
  "event-runtime/lib/registry.test.mjs";

/**
 * Split level 2–4 Markdown headings into their sections.
 *
 * Bodies are returned untrimmed (an indented Owned Paths code block must keep
 * its leading whitespace); callers that gate on "has content" must trim.
 *
 * Duplicate headings are UNIONED, never first-match. `ticket detail` appends
 * by default, so a respec through the CLI leaves two copies of a §5 section
 * in the body; every §5 reader (dispatch, handoff verification, the template
 * guard) reads all matching blocks in document order so the appended copy
 * takes effect instead of being silently ignored. See {@link parseOwnedPaths}
 * and {@link parseVerificationCommand}.
 */
export function ticketSections(description = "") {
  return String(description ?? "")
    .split(/^#{2,4}\s+/m)
    .slice(1)
    .map((section) => {
      const nl = section.indexOf("\n");
      return {
        heading: (nl === -1 ? section : section.slice(0, nl)).trim(),
        // Preserve leading indentation: an Owned Paths block may be an
        // indented Markdown code block, which would stop parsing if trimmed.
        body: nl === -1 ? "" : section.slice(nl + 1),
      };
    });
}

/** Every ticket section whose heading matches, in document order. */
export function matchingTicketSections(description = "", matchesHeading) {
  return ticketSections(description).filter((section) =>
    matchesHeading(section.heading),
  );
}

/**
 * Extract the Owned Paths bullet list (levels 2-4) from a Linear issue description.
 *
 * Duplicate `Owned Paths` headings are unioned: every matching block is read,
 * the paths are deduplicated, and order is first occurrence in the body. A
 * respec appended with `ticket detail` therefore widens scope to cover both
 * the old and the new block — never silently narrower than either. With a
 * single heading the result is byte-identical to reading that block alone.
 * Returns [] when the section is missing or fails to parse — for dispatch,
 * use `effectiveOwnedPaths`, which turns that into "collides with
 * everything" rather than "not dispatchable".
 */
const BROAD_SCOPE_LINE_RE =
  /^(?:[-*]\s+)?(?:\*\*)?(?:Broad\s+scope|Exclusive\s+scope|Scope\s+rationale)(?:\*\*)?\s*:?\s*(?:\*\*)?\s*:?\s*(.+)$/i;

const BROAD_SCOPE_VALUE_RE =
  /^(repo(?:sitory)?[- ]exclusive|scope[- ]exclusive|exclusive)(?:\s*(?:—|–|-|:)\s*(.+))?$/i;

const BROAD_SCOPE_PLACEHOLDER_RE =
  /^(?:tbd|todo|none|n\/a|broad|wide|needed|required|yes)\.?$/i;

export function parseOwnedPaths(description = "") {
  const sections = matchingTicketSections(description, (heading) =>
    /\bOwned Paths\b/i.test(heading),
  );
  if (!sections.length) return [];
  const body = sections.map((section) => section.body).join("\n");

  // Real tickets write this section three different ways — bullet lists, fenced
  // code blocks, and indented code — often mixing them with prose ("Plus, only
  // if you add coverage below:"). Reading only bullets rejected a perfectly
  // good spec and made the ticket undispatchable, which looks like a triage
  // failure and isn't. Accept all three, then filter to things shaped like
  // paths.
  const out = [];
  let inFence = false;

  for (const raw of body.split("\n")) {
    if (/^\s*```/.test(raw)) {
      inFence = !inFence;
      continue;
    }
    const line = raw.trim();
    if (!line) continue;

    if (inFence) {
      out.push(line);
      continue;
    }
    if (BROAD_SCOPE_LINE_RE.test(line)) continue;
    if (/^[-*]\s+/.test(line)) {
      out.push(line.replace(/^[-*]\s*/, ""));
      continue;
    }
    if (/^ {4,}\S/.test(raw)) out.push(line); // indented code block
  }

  return (
    out
      .flatMap((line) => {
        // Handle comma-separated backticked paths like "`src/a.ts`, `src/b.ts`"
        const backticked = [...line.matchAll(/`([^`]+)`/g)].map((m) =>
          m[1].trim(),
        );
        if (backticked.length >= 2) return backticked;
        // Handle a single backticked path followed by inline prose ("`src/a.ts` — fix bug")
        const leadingBacktick = line.match(
          /^`([^`]+)`(?:\s*(?:—|–|-|:|\([^()]*\)).*)?$/,
        );
        if (leadingBacktick) return [leadingBacktick[1].trim()];
        return [line];
      })
      .map((s) => s.replace(/`/g, "").replace(/[,;]$/, "").trim())
      // Tickets routinely annotate a path with its change kind — "(new)",
      // "(modified)", "(deleted)" — right after the backtick. Left in place that
      // annotation is prose, not part of the path, and used to sink the whole
      // line: `foo.ts (new)` has a space, so it read as prose and got dropped,
      // silently downgrading a perfectly good path to "no Owned Paths".
      .map((s) => s.replace(/\s*\([^()]*\)\s*$/, "").trim())
      .filter(Boolean)
      .filter((s) => !s.startsWith("#"))
      // A path has no spaces and looks like a path: a separator, a wildcard, or an
      // extension. This drops the prose that legitimately appears in the section.
      .filter(
        (s) =>
          !/\s/.test(s) &&
          (s.includes("/") || s.includes("*") || /\.[a-z0-9]+$/i.test(s)),
      )
      // Union semantics: a path repeated across duplicate blocks counts once,
      // keeping its first position.
      .filter((s, i, all) => all.indexOf(s) === i)
  );
}

/**
 * Owned Paths for collision/dispatch purposes.
 *
 * When a ticket has no parseable Owned Paths (e.g. legacy tickets or non-code
 * `None in this repo` tickets), returns `[]` rather than the whole-repo `**`
 * sentinel so unparseable tickets do not silently lock the entire repository
 * and serialize unrelated parallel work (GH-2492). Callers that require parsed
 * Owned Paths (such as `label-guard` and `planner`) check `parseOwnedPaths`
 * directly.
 */
export function effectiveOwnedPaths(description = "") {
  return parseOwnedPaths(description);
}

/**
 * Return true when an Owned Paths entry is overly broad for parallel dispatch
 * (a glob wildcard or bare directory), unless explicitly allowlisted by repo
 * closure policy (e.g. `dist/**`, `plugins/core/**`).
 */
export function isBroadOwnedPath(pattern, { allowGlobs = [] } = {}) {
  const clean = String(pattern ?? "")
    .trim()
    .replace(/^\.\//, "");
  if (!clean) return false;
  const normalizedAllow = new Set(
    allowGlobs.map((g) => String(g).trim().replace(/^\.\//, "")),
  );
  if (normalizedAllow.has(clean)) return false;
  if (isMatchEverythingGlob(clean)) return true;
  if (/[*?[\]{}]/.test(clean)) return true;
  if (clean.endsWith("/")) return true;
  const base = path.posix.basename(clean);
  // Bare directory with no file extension (except well-known extensionless root files)
  const KNOWN_EXTENSIONLESS = new Set([
    "Dockerfile",
    "Makefile",
    "Procfile",
    "Jenkinsfile",
    "LICENSE",
    "NOTICE",
    "README",
  ]);
  if (!base.includes(".") && !KNOWN_EXTENSIONLESS.has(base)) return true;
  return false;
}

/** Return overly broad Owned Paths entries in a ticket description. */
export function broadOwnedPaths(description = "", opts = {}) {
  return parseOwnedPaths(description).filter((p) => isBroadOwnedPath(p, opts));
}

/**
 * Parse an explicit broad-scope declaration inside `## Owned Paths` (or an
 * explicit `## Broad Scope` section):
 *   - **Broad scope:** exclusive — <rationale>
 *   - **Broad scope:** repo-exclusive — <rationale>
 */
export function parseBroadOwnedPathsDeclaration(description = "") {
  const sections = matchingTicketSections(
    description,
    (heading) =>
      /\bOwned\s+Paths\b/i.test(heading) || /\bBroad\s+Scope\b/i.test(heading),
  );
  let declared = false;
  let lastDiagnostic = null;

  for (const section of sections) {
    let inFence = false;
    for (const raw of String(section.body ?? "").split("\n")) {
      if (/^\s*```/.test(raw)) {
        inFence = !inFence;
        continue;
      }
      if (inFence) continue;
      const line = raw.trim();
      if (!line) continue;
      const match = BROAD_SCOPE_LINE_RE.exec(line);
      if (!match) continue;
      declared = true;
      const rest = (match[1] ?? "").trim();
      const valMatch = BROAD_SCOPE_VALUE_RE.exec(rest);
      if (!valMatch) {
        lastDiagnostic =
          "Broad scope declaration must specify `exclusive` or `repo-exclusive` followed by a rationale (e.g. `- **Broad scope:** exclusive — <why broad scope is required>`)";
        continue;
      }
      const rawMode = valMatch[1].toLowerCase();
      const mode = rawMode.startsWith("repo") ? "repo-exclusive" : "exclusive";
      const rationale = (valMatch[2] ?? "").trim();
      if (
        !rationale ||
        rationale.length < 6 ||
        BROAD_SCOPE_PLACEHOLDER_RE.test(rationale)
      ) {
        lastDiagnostic = `Broad scope (${mode}) requires a concrete rationale explaining why narrower file-level paths are not feasible`;
        continue;
      }
      return {
        declared: true,
        valid: true,
        mode,
        rationale,
        diagnostic: null,
      };
    }
  }

  return {
    declared,
    valid: false,
    mode: null,
    rationale: null,
    diagnostic: lastDiagnostic,
  };
}

/**
 * Classify a ticket's Owned Paths scope into four distinct states:
 * - `missing_or_malformed`: no parseable Owned Paths (distinct from broad scope)
 * - `narrow`: concrete file paths (or repo closure-allowlisted globs) only
 * - `broad_explained`: broad path(s) paired with an explicit valid Broad scope
 *   declaration (`exclusive` for the declared scope, or `repo-exclusive` for
 *   the entire repository)
 * - `broad_unexplained`: broad path(s) without a valid Broad scope declaration
 */
export function analyzeOwnedPathsScope(
  description = "",
  { allowGlobs = [] } = {},
) {
  const paths = parseOwnedPaths(description);
  const declaration = parseBroadOwnedPathsDeclaration(description);
  if (!paths.length) {
    return {
      kind: "missing_or_malformed",
      paths: [],
      broadPaths: [],
      declaration,
      exclusiveMode: null,
      collisionPaths: [],
      rationale: null,
    };
  }
  const broadPaths = paths.filter((p) => isBroadOwnedPath(p, { allowGlobs }));
  if (!broadPaths.length) {
    return {
      kind: "narrow",
      paths,
      broadPaths: [],
      declaration,
      exclusiveMode: null,
      collisionPaths: paths,
      rationale: null,
    };
  }
  if (declaration.valid) {
    const exclusiveMode = declaration.mode;
    return {
      kind: "broad_explained",
      paths,
      broadPaths,
      declaration,
      exclusiveMode,
      collisionPaths: exclusiveMode === "repo-exclusive" ? ["**"] : paths,
      rationale: declaration.rationale,
    };
  }
  return {
    kind: "broad_unexplained",
    paths,
    broadPaths,
    declaration,
    exclusiveMode: null,
    collisionPaths: paths,
    rationale: null,
  };
}

/**
 * Return the collision lock scope for a ticket: `["**"]` for an explicitly
 * explained `repo-exclusive` broad scope, parsed paths for narrow or
 * scope-exclusive tickets, and `[]` for missing/malformed Owned Paths.
 */
export function effectiveCollisionPaths(description = "", opts = {}) {
  return analyzeOwnedPathsScope(description, opts).collisionPaths;
}

/** Count `## Owned Paths` headings when duplicated (> 1), else 0. */
export function duplicateOwnedPathsSections(description = "") {
  const count = matchingTicketSections(description, (heading) =>
    /\bOwned Paths\b/i.test(heading),
  ).length;
  return count > 1 ? count : 0;
}

/**
 * Summarize lock contention between running (`inProgress`) and `ready` tickets.
 * Returns blockers sorted by how many ready tickets they collide with, keeping
 * explained exclusive/repo-exclusive locks distinct from unexplained broad
 * paths and missing/malformed Owned Paths.
 */
export function ownedPathsContention(
  inProgress = [],
  ready = [],
  { allowGlobs = [] } = {},
) {
  const analyze = (t, state) => {
    const scope = analyzeOwnedPathsScope(t.description ?? "", { allowGlobs });
    return {
      identifier: t.identifier,
      title: t.title ?? "",
      state,
      scope,
      paths: scope.collisionPaths,
    };
  };

  const active = [
    ...inProgress.map((t) => analyze(t, "in_progress")),
    ...ready.map((t) => analyze(t, "ready")),
  ].filter((t) => t.paths.length > 0);

  const readyAnalyzed = ready.map((t) => analyze(t, "ready"));

  const blockers = [];
  for (const holder of active) {
    const colliding = [];
    for (const target of readyAnalyzed) {
      if (target.identifier === holder.identifier) continue;
      const holderRepoExclusive =
        holder.scope.exclusiveMode === "repo-exclusive";
      const targetRepoExclusive =
        target.scope.exclusiveMode === "repo-exclusive";
      const collides =
        holderRepoExclusive ||
        targetRepoExclusive ||
        (target.paths.length > 0 && pathsCollide(holder.paths, target.paths));
      if (collides) {
        colliding.push(target.identifier);
      }
    }
    if (colliding.length) {
      blockers.push({
        identifier: holder.identifier,
        state: holder.state,
        scopeKind: holder.scope.kind,
        exclusiveMode: holder.scope.exclusiveMode,
        broadExplained: holder.scope.kind === "broad_explained",
        rationale: holder.scope.rationale,
        broadPaths: holder.scope.broadPaths,
        collidesWith: colliding,
      });
    }
  }
  blockers.sort((a, b) => b.collidesWith.length - a.collidesWith.length);
  return blockers;
}

const VERIFICATION_COMMAND_HEADING_RE =
  /^(?:\d+[.)]\s+)?Verification(?:\s+Command)?\s*:?\s*$/i;
const MANUAL_VERIFICATION_HEADING_RE =
  /^(?:\d+[.)]\s+)?Manual\s+Verification\s*:?\s*$/i;
const EVIDENCE_REQUIRED_HEADING_RE = /\bevidence\b.*\b(required|line)\b/i;

export const MANUAL_VERIFICATION_REQUIRED_FIELDS = Object.freeze([
  "Setup",
  "Steps",
  "Pass criteria",
  "Evidence",
]);

const GENERIC_COMMAND_SEGMENT_RE =
  /^(?:git\s+diff\s+--check(?:\s+\S+)*|git\s+diff\s+--stat(?:\s+\S+)*|git\s+status(?:\s+--short)?|:)$/i;

const VAGUE_MANUAL_RE =
  /^(?:verify|test|check|validate|qa|inspect|eyeball)(?:\s+it)?(?:\s+manually|\s+in\s+(?:the\s+)?browser|\s+locally)?\.?$|^manual(?:\s+(?:qa|check|verification|testing|test))?\.?$|^(?:tbd|todo|none|n\/a)\.?$/i;

const EMBEDDED_COMMAND_RE =
  /^(?:(?:[A-Z_][A-Z0-9_]*=\S+\s+)*(?:cd\s+\S+\s*&&\s*)?(?:bun|npm|npx|pnpm|yarn|pytest|uv\s+run|cargo|go\s+test|vitest|playwright|jest|eslint|tsc|bash|sh|python3?|node|make|factory|\.\/\S+)\b.+)$/i;

const MANUAL_FIELD_ALIASES = [
  {
    key: "setup",
    label: "Setup",
    re: /^(?:setup(?:\s*[/&]\s*(?:environment|test\s+data))?|environment(?:\s*[/&]\s*test\s+data)?|preconditions?)$/i,
  },
  {
    key: "steps",
    label: "Steps",
    re: /^(?:steps?|reproducible\s+steps?|procedure|walkthrough)$/i,
  },
  {
    key: "passCriteria",
    label: "Pass criteria",
    re: /^(?:pass\s+criteria|observable\s+pass\s+criteria|expected(?:\s+(?:result|behavior|outcome))?)$/i,
  },
  {
    key: "evidence",
    label: "Evidence",
    re: /^(?:evidence(?:\s+(?:to\s+(?:record|attach)|required))?|artifacts?)$/i,
  },
  {
    key: "performer",
    label: "Performer",
    re: /^(?:performer|owner|reviewer|assigned\s+lane|verified\s+by)$/i,
  },
  {
    key: "unavailableDependency",
    label: "Unavailable dependency",
    re: /^(?:unavailable(?:\s+dependency)?|blocked\s+on|human\s+dependency|external\s+dependency)$/i,
  },
  {
    key: "dependency",
    label: "Dependency",
    re: /^(?:dependenc(?:y|ies)|requires?)$/i,
  },
];

const UNAVAILABLE_DEPENDENCY_HINT_RE =
  /\b(?:unavailable|not\s+available|no\s+access|missing\s+(?:credentials?|device|access|environment)|human[-\s]only|requires?\s+(?:a\s+)?(?:physical\s+device|human\s+(?:decision|approval|sign-?off)|production\s+credentials?)|cannot\s+be\s+performed\s+by\s+(?:an?\s+)?agent)\b/i;

const PLACEHOLDER_VALUE_RE =
  /^(?:tbd|todo|none|n\/a|verify\s+manually|manual\s+(?:qa|check|verification)|-\s*)\.?$/i;

function isGenericOrVagueCommand(command) {
  const normalized = normalizeCommandLine(command);
  if (!normalized) return true;
  if (VAGUE_MANUAL_RE.test(normalized)) return true;
  const segments = normalized
    .split(/\s*&&\s*/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (!segments.length) return true;
  return segments.every(
    (seg) => GENERIC_COMMAND_SEGMENT_RE.test(seg) || VAGUE_MANUAL_RE.test(seg),
  );
}

function isVagueProseBody(sectionBody) {
  const lines = String(sectionBody ?? "")
    .split("\n")
    .map((l) => l.trim().replace(/^[-*]\s+/, ""))
    .filter(Boolean);
  if (!lines.length) return false;
  return lines.some(
    (line) =>
      VAGUE_MANUAL_RE.test(line) ||
      /\b(?:verify|check|test)\s+manually\b/i.test(line) ||
      /\bmanual\s+(?:qa|verification|check)\b/i.test(line),
  );
}

function matchManualFieldLabel(rawLabel) {
  const cleaned = String(rawLabel ?? "")
    .replace(/^\*\*|\*\*$/g, "")
    .replace(/^`|`$/g, "")
    .replace(/:$/, "")
    .trim();
  for (const alias of MANUAL_FIELD_ALIASES) {
    if (alias.re.test(cleaned)) return alias;
  }
  return null;
}

function parseManualVerificationSections(sections) {
  if (!sections.length) return null;
  const fields = {
    setup: null,
    steps: null,
    passCriteria: null,
    evidence: null,
  };
  let performer = null;
  let unavailableDependency = null;

  const appendField = (key, value) => {
    const trimmed = String(value ?? "").trim();
    if (!trimmed) return;
    if (key === "performer") {
      performer = performer ? `${performer}; ${trimmed}` : trimmed;
      return;
    }
    if (key === "unavailableDependency") {
      if (!/^(?:none|n\/a|no)\.?$/i.test(trimmed)) {
        unavailableDependency = unavailableDependency
          ? `${unavailableDependency}; ${trimmed}`
          : trimmed;
      }
      return;
    }
    if (key === "dependency") {
      if (UNAVAILABLE_DEPENDENCY_HINT_RE.test(trimmed)) {
        unavailableDependency = unavailableDependency
          ? `${unavailableDependency}; ${trimmed}`
          : trimmed;
      }
      return;
    }
    fields[key] = fields[key] ? `${fields[key]}\n${trimmed}` : trimmed;
  };

  for (const section of sections) {
    let activeKey = null;
    for (const raw of String(section.body ?? "").split("\n")) {
      const trimmed = raw.trim();
      if (!trimmed) continue;

      const labelMatch =
        /^(?:[-*]\s+)?(?:\*\*([^*\n]+?):?\*\*\s*:?|`([^`\n]+?):?`\s*:?|([A-Za-z][A-Za-z0-9 /&_-]{1,36})\s*:)\s*(.*)$/.exec(
          trimmed,
        );
      if (labelMatch) {
        const rawLabel = labelMatch[1] ?? labelMatch[2] ?? labelMatch[3] ?? "";
        const alias = matchManualFieldLabel(rawLabel);
        if (alias) {
          activeKey = alias.key;
          const rest = (labelMatch[4] ?? "").trim();
          if (rest) appendField(activeKey, rest);
          continue;
        }
      }

      if (activeKey) {
        appendField(activeKey, trimmed);
      }
    }
  }

  if (
    !unavailableDependency &&
    ((fields.setup && UNAVAILABLE_DEPENDENCY_HINT_RE.test(fields.setup)) ||
      (performer && UNAVAILABLE_DEPENDENCY_HINT_RE.test(performer)))
  ) {
    unavailableDependency =
      (performer && UNAVAILABLE_DEPENDENCY_HINT_RE.test(performer)
        ? performer
        : fields.setup) ?? null;
  }

  const missingFields = [];
  for (const required of [
    { key: "setup", label: "Setup" },
    { key: "steps", label: "Steps" },
    { key: "passCriteria", label: "Pass criteria" },
    { key: "evidence", label: "Evidence" },
  ]) {
    const val = fields[required.key];
    if (!val || PLACEHOLDER_VALUE_RE.test(val.trim())) {
      missingFields.push(required.label);
    }
  }

  return {
    present: true,
    complete: missingFields.length === 0,
    fields,
    missingFields,
    performer,
    unavailableDependency,
  };
}

function findEmbeddedCommandsOutsideVerification(description = "") {
  const embedded = [];
  const seen = new Set();
  const sections = ticketSections(description);

  for (const section of sections) {
    const heading = section.heading.trim();
    if (
      VERIFICATION_COMMAND_HEADING_RE.test(heading) ||
      MANUAL_VERIFICATION_HEADING_RE.test(heading) ||
      EVIDENCE_REQUIRED_HEADING_RE.test(heading) ||
      /\bOwned\s+Paths\b/i.test(heading)
    ) {
      continue;
    }

    const body = String(section.body ?? "");
    const lines = body.split("\n");
    let inFence = false;
    let fenceLines = [];

    const record = (candidate) => {
      const normalized = normalizeCommandLine(candidate);
      if (
        !normalized ||
        !EMBEDDED_COMMAND_RE.test(normalized) ||
        isGenericOrVagueCommand(normalized)
      ) {
        return;
      }
      const key = `${heading}::${normalized}`;
      if (seen.has(key)) return;
      seen.add(key);
      embedded.push({ heading, command: normalized });
    };

    for (const raw of lines) {
      if (/^\s*```/.test(raw)) {
        if (inFence) {
          const joined = joinCommandLines(fenceLines);
          if (joined) record(joined);
          fenceLines = [];
          inFence = false;
        } else {
          inFence = true;
          fenceLines = [];
        }
        continue;
      }
      if (inFence) {
        fenceLines.push(raw);
        continue;
      }
      const tickMatches = raw.matchAll(/`([^`\n]+)`/g);
      for (const m of tickMatches) {
        record(m[1]);
      }
    }
  }

  return embedded;
}

/**
 * Shared verification readiness contract used by ready-ticket templates,
 * promotion validation (`label-guard.mjs`, `tools/ticket.mjs`), and
 * dispatch/handoff preflight (`worker.mjs`, `verify.mjs`).
 *
 * Supports:
 * - Targeted runnable command under `## Verification Command` / `## Verification`
 *   (optionally paired with `## Manual Verification` for explicit manual QA)
 * - Structured `## Manual Verification` (Setup, Steps, Pass criteria, Evidence)
 *   as a first-class route when no meaningful command exists
 * - Legacy non-code `## Evidence Required` / `## Evidence line`
 *
 * Returns distinct actionable diagnostics for absent verification, commands
 * embedded outside a supported verification section, generic/vague substitutes,
 * incomplete manual verification sections, and unavailable manual dependencies.
 */
export function parseVerificationSpec(description = "") {
  const commandSections = matchingTicketSections(description, (heading) =>
    VERIFICATION_COMMAND_HEADING_RE.test(heading.trim()),
  );
  const manualSections = matchingTicketSections(description, (heading) =>
    MANUAL_VERIFICATION_HEADING_RE.test(heading.trim()),
  );
  const evidenceSections = matchingTicketSections(description, (heading) =>
    EVIDENCE_REQUIRED_HEADING_RE.test(heading.trim()),
  );

  const manual = parseManualVerificationSections(manualSections);

  const validCommands = [];
  let genericOrVagueCandidate = null;
  let sawNonEmptyCommandSection = false;

  for (const section of commandSections) {
    if (section.body.trim().length > 0) sawNonEmptyCommandSection = true;
    const rawCommand = parseVerificationSection(section.body);
    if (rawCommand) {
      if (isGenericOrVagueCommand(rawCommand)) {
        if (!genericOrVagueCandidate) genericOrVagueCandidate = rawCommand;
      } else if (!validCommands.includes(rawCommand)) {
        validCommands.push(rawCommand);
      }
    } else if (isVagueProseBody(section.body)) {
      if (!genericOrVagueCandidate) {
        genericOrVagueCandidate = section.body
          .trim()
          .split("\n")[0]
          .trim()
          .slice(0, 80);
      }
    }
  }

  const command =
    validCommands.length === 0
      ? null
      : validCommands.length === 1
        ? validCommands[0]
        : validCommands.join(" && ");

  if (command) {
    return {
      ok: true,
      mode: "command",
      status: "ok",
      command,
      manual,
      embeddedCommands: [],
      diagnostic: null,
    };
  }

  if (manual) {
    if (manual.unavailableDependency) {
      return {
        ok: false,
        mode: null,
        status: "manual_dependency_unavailable",
        command: null,
        manual,
        embeddedCommands: [],
        diagnostic: `Manual Verification requires unavailable dependency: ${manual.unavailableDependency}`,
      };
    }
    if (!manual.complete) {
      return {
        ok: false,
        mode: null,
        status: "incomplete_manual_verification",
        command: null,
        manual,
        embeddedCommands: [],
        diagnostic: `Incomplete Manual Verification — missing required field(s): ${manual.missingFields.join(", ")} (required: ${MANUAL_VERIFICATION_REQUIRED_FIELDS.join(", ")})`,
      };
    }
    return {
      ok: true,
      mode: "manual",
      status: "ok",
      command: null,
      manual,
      embeddedCommands: [],
      diagnostic: null,
    };
  }

  const hasValidEvidence = evidenceSections.some(
    (s) => s.body.trim().length > 0 && !isVagueProseBody(s.body),
  );
  if (hasValidEvidence) {
    return {
      ok: true,
      mode: "evidence",
      status: "ok",
      command: null,
      manual: null,
      embeddedCommands: [],
      diagnostic: null,
    };
  }

  const embeddedCommands = findEmbeddedCommandsOutsideVerification(description);

  if (genericOrVagueCandidate) {
    return {
      ok: false,
      mode: null,
      status: "generic_or_vague_verification",
      command: null,
      manual: null,
      embeddedCommands,
      diagnostic: `Verification section uses a generic or vague substitute (${JSON.stringify(genericOrVagueCandidate)}) — provide a targeted runnable command under ## Verification Command or a structured ## Manual Verification section (${MANUAL_VERIFICATION_REQUIRED_FIELDS.join(", ")})`,
    };
  }

  if (embeddedCommands.length > 0) {
    const first = embeddedCommands[0];
    return {
      ok: false,
      mode: null,
      status: "embedded_outside_verification_section",
      command: null,
      manual: null,
      embeddedCommands,
      diagnostic: `Verification command is embedded outside a supported verification section (found in "${first.heading}": \`${first.command}\`) — validate it against the checkout and move it under ## Verification Command`,
    };
  }

  const detail = sawNonEmptyCommandSection
    ? "Verification Command section has no runnable command"
    : "no Verification Command or structured Manual Verification section found";

  return {
    ok: false,
    mode: null,
    status: "missing_verification",
    command: null,
    manual: null,
    embeddedCommands: [],
    diagnostic: `Missing verification (${detail}) — add a targeted runnable command under ## Verification Command or a structured ## Manual Verification section (${MANUAL_VERIFICATION_REQUIRED_FIELDS.join(", ")})`,
  };
}

/**
 * Extract the ticket's Verification Command (WM-718) from a Linear/GitHub issue
 * description via the shared {@link parseVerificationSpec} contract.
 */
export function parseVerificationCommand(description = "") {
  const spec = parseVerificationSpec(description);
  return spec.mode === "command" ? spec.command : null;
}

/**
 * Parse a recorded manual verification outcome and evidence from a Handoff
 * comment, PR body, or verification summary line:
 *   `- Manual verification: pass — <evidence>`
 *   `- Manual verification: fail — <evidence>`
 *   `- Manual verification: blocked — <reason/dependency>`
 */
export function parseManualVerificationOutcome(text = "") {
  const source = String(text ?? "");
  const match =
    /^[ \t]*(?:[-*]\s+)?(?:\*\*)?Manual\s+verification(?:\*\*)?\s*:\s*(pass|fail|blocked)\b(?:\s*(?:—|--|-|:)\s*(.+))?$/im.exec(
      source,
    );
  if (!match) {
    return { outcome: null, evidence: null };
  }
  const outcome = match[1].toLowerCase();
  const evidence = (match[2] ?? "").trim() || null;
  return { outcome, evidence };
}

const UNEXECUTABLE_COMMAND_RE =
  /\b(?:command not found|not found|no such file or directory|cannot find module|script not found|missing script:|permission denied|enoent|eacces)\b/i;

/**
 * Distinguish a Verification Command that could not execute where verified
 * (missing binary, exit 127/126, missing script or test path) from a genuine
 * test assertion failure.
 */
export function diagnoseVerificationCommandExecution(observation) {
  if (!observation || observation.passed) return null;
  const exitCode = observation.exitCode;
  const output = String(observation.output ?? observation.stderr ?? "");
  const isUnexecutable =
    exitCode === 127 ||
    exitCode === 126 ||
    observation.code === "ENOENT" ||
    observation.code === "EACCES" ||
    UNEXECUTABLE_COMMAND_RE.test(output);
  if (!isUnexecutable) return null;
  const excerpt =
    output
      .split("\n")
      .map((l) => l.trim())
      .find((l) => l && UNEXECUTABLE_COMMAND_RE.test(l)) ??
    output
      .split("\n")
      .map((l) => l.trim())
      .find(Boolean) ??
    `exit ${exitCode ?? "unknown"}`;
  return {
    code: "verification_command_unexecutable",
    detail: `Verification Command could not execute where verified (${excerpt.slice(0, 180)})`,
  };
}

function parseVerificationSection(sectionBody) {
  const body = sectionBody.split("\n");
  const fenced = [];
  let inFence = false;
  let sawFence = false;
  for (const raw of body) {
    if (/^\s*```/.test(raw)) {
      if (inFence) break;
      inFence = true;
      sawFence = true;
      continue;
    }
    if (inFence) fenced.push(raw);
  }
  if (sawFence) return joinCommandLines(fenced);

  for (const raw of body) {
    const line = raw.trim();
    if (!line) continue;
    const ticked = /^`([^`]+)`\.?$/.exec(line);
    if (ticked) return normalizeCommandLine(ticked[1]);
    // A bare line: accept only when it does not read as prose.
    if (/[.!?]$/.test(line) && !/\)$/.test(line)) return null;
    return normalizeCommandLine(line) || null;
  }
  return null;
}

function normalizeCommandLine(line) {
  return String(line ?? "")
    .trim()
    .replace(/^\$\s+/, "")
    .trim();
}

function joinCommandLines(lines) {
  const commands = [];
  let pending = "";
  for (const raw of lines) {
    let line = raw.replace(/\s+$/, "");
    if (!line.trim()) continue;
    if (!pending && /^\s*#/.test(line)) continue;
    line = pending ? `${pending} ${line.trim()}` : normalizeCommandLine(line);
    if (line.endsWith("\\")) {
      pending = line.slice(0, -1).trimEnd();
      continue;
    }
    pending = "";
    if (line) commands.push(line);
  }
  if (pending) commands.push(pending);
  if (commands.length === 0) return null;
  return commands.length === 1 ? commands[0] : commands.join(" && ");
}

/** Escape regex metacharacters that are not glob syntax. */
function escapeLiteral(s) {
  return s.replace(/[.+^${}()|[\]\\]/g, "\\$&");
}

/** An Owned Paths glob is structurally invalid and must be refused. */
export class OwnedPathsPatternError extends Error {
  constructor(pattern, reason) {
    super(`invalid Owned Paths glob ${JSON.stringify(pattern)}: ${reason}`);
    this.name = "OwnedPathsPatternError";
    this.code = "invalid_owned_paths_glob";
    this.pattern = pattern;
  }
}

/** A closure policy was supplied by a caller but does not have a safe shape. */
export class OwnedPathsPolicyError extends Error {
  constructor(reason) {
    super(`invalid Owned Paths policy registryDigest: ${reason}`);
    this.name = "OwnedPathsPolicyError";
    this.code = "invalid_owned_paths_policy";
  }
}

function compileBraceAlternation(glob, start) {
  const alternatives = [];
  let index = start;

  while (true) {
    const branch = compileGlob(glob, index, new Set([",", "}"]));
    alternatives.push(branch.source);
    index = branch.index;

    if (index === glob.length) {
      throw new OwnedPathsPatternError(glob, "unclosed brace alternation");
    }
    if (glob[index] === "}") {
      return { source: `(?:${alternatives.join("|")})`, index: index + 1 };
    }
    index += 1; // comma: begin the next alternative
  }
}

/** Compile glob syntax until the end or one of the caller's delimiters. */
function compileGlob(glob, start = 0, delimiters = new Set()) {
  let source = "";
  let index = start;

  while (index < glob.length) {
    const c = glob[index];
    if (delimiters.has(c)) break;

    if (c === "*") {
      if (glob[index + 1] === "*") {
        // `**/` should also match zero segments, so `a/**/b.ts` matches `a/b.ts`.
        if (glob[index + 2] === "/") {
          source += "(?:.*/)?";
          index += 3;
        } else {
          source += ".*";
          index += 2;
        }
      } else {
        source += "[^/]*";
        index += 1;
      }
    } else if (c === "?") {
      source += "[^/]";
      index += 1;
    } else if (c === "{") {
      const brace = compileBraceAlternation(glob, index + 1);
      source += brace.source;
      index = brace.index;
    } else if (c === "}") {
      throw new OwnedPathsPatternError(glob, "unmatched closing brace");
    } else {
      source += escapeLiteral(c);
      index += 1;
    }
  }

  return { source, index };
}

/**
 * Compile a glob to a RegExp.
 *
 * Supports the subset that actually appears in Owned Paths: `**` (any depth,
 * including none), `*` (one segment), `?`, and `{a,b}` alternation. A trailing
 * `/` or a bare directory means "everything under it".
 *
 * The compilation is pure by default: no filesystem is consulted and the
 * process CWD is never read, so the same glob always compiles to the same
 * matcher. Pass an explicit `repoRoot` to opt into root-anchoring a bare
 * filename that names a real file at that root (see below). Callers that
 * cannot name a repository root — the escalate gate among them — must keep
 * the pure behaviour: silently narrowing a matcher against whatever happens
 * to sit in an ambient directory would drop escalations.
 *
 * @param {string} glob
 * @param {{ repoRoot?: string }} [options] `repoRoot` is the absolute path of
 *   the repository the glob is written against.
 */
export function globToRegExp(glob, { repoRoot } = {}) {
  if (typeof glob !== "string") {
    throw new OwnedPathsPatternError(glob, "pattern must be a string");
  }
  let g = glob.trim().replace(/^\.\//, "");
  // A bare filename with an extension is ambiguous in an Owned Paths list:
  // unlike a repo-relative path, it does not identify which directory holds
  // the file. Treat it as a basename matcher so handoff verification does not
  // report a false deviation merely because the ticket omitted that directory.
  //
  // When the caller names the repository root, that ambiguity can be resolved:
  // if a file by that name really sits at the root, a legacy bare entry such
  // as `package.json` means the root file and nothing nested. This resolution
  // only ever narrows the matcher, so it is opt-in — never inferred from the
  // process CWD, which the compiler does not read.
  // Only an absolute root may narrow the matcher. A relative `repoRoot` would
  // be joined against `process.cwd()`, letting whichever directory the caller
  // happens to run from decide the semantics; that is exactly what this
  // resolution must never do, so such a root is ignored rather than resolved.
  const resolvesToRootFile =
    typeof repoRoot === "string" &&
    path.isAbsolute(repoRoot) &&
    !g.includes("/") &&
    statSync(path.join(repoRoot, g), { throwIfNoEntry: false })?.isFile() ===
      true;
  const matchBasenameAtAnyDepth =
    !g.includes("/") &&
    !/[*?{}]/.test(g) &&
    /\.[a-z0-9]+$/i.test(g) &&
    !resolvesToRootFile;
  // A path with no glob metacharacters and no extension is treated as a prefix:
  // `app/services` owns everything beneath it. It also names a real, concrete
  // path in its own right (`Dockerfile`, `Makefile` — extensionless files are
  // common at repo root), so it must match itself too, not just descendants.
  // A path with an explicit trailing slash (`app/services/`) means "contents
  // only" and does not get this treatment.
  const matchSelf =
    !g.endsWith("/") && !/[*?{}]/.test(g) && !/\.[a-z0-9]+$/i.test(g);
  if (g.endsWith("/")) g += "**";
  else if (matchSelf) g += "/**";

  let re = compileGlob(g).source;
  // The "/**" appended above compiles to a trailing literal "/.*"; make the
  // "/" + anything optional so the bare path matches itself as well.
  if (matchSelf) re = re.replace(/\/\.\*$/, "(?:/.*)?");
  if (matchBasenameAtAnyDepth) re = `(?:.*/)?${re}`;
  return new RegExp(`^${re}$`);
}

/**
 * Do two globs describe any common file?
 *
 * Exact intersection of two glob languages is more machinery than this needs,
 * so we approximate in the safe direction: reduce each glob to its literal
 * prefix (the part before the first wildcard) and treat prefix containment as
 * overlap, then confirm with direct matching. False positives cost a serialized
 * pair of tickets; false negatives cost two agents editing one file. Bias to
 * the former, always.
 */
export function globsOverlap(a, b, { repoRoot } = {}) {
  if (a === b) return true;
  try {
    const ra = globToRegExp(a, { repoRoot });
    const rb = globToRegExp(b, { repoRoot });
    const isConcrete = (g) => !/[*?{]/.test(g);

    // At least one side names an actual path: decide by matching, which is exact.
    if (isConcrete(a) && isConcrete(b)) return ra.test(b) || rb.test(a);
    if (isConcrete(a)) return rb.test(a);
    if (isConcrete(b)) return ra.test(b);

    // Both wildcarded: compare literal directory prefixes. A prefix of "" means
    // the glob starts with a wildcard and can reach anywhere, so it overlaps
    // everything -- which is why this is computed only for wildcarded globs.
    // (Reducing a concrete root-level file like `AGENTS.md` to "" here would make
    // it collide with every ticket in the repo.)
    const literalPrefix = (g) => {
      const i = g.search(/[*?{]/);
      return (i === -1 ? g : g.slice(0, i)).replace(/[^/]*$/, "");
    };
    const la = literalPrefix(a);
    const lb = literalPrefix(b);
    return la.startsWith(lb) || lb.startsWith(la);
  } catch (error) {
    // A malformed Owned Paths glob must serialize work, never crash dispatch.
    if (error instanceof OwnedPathsPatternError) return true;
    throw error;
  }
}

const hasGlobSyntax = (segment) => /[*?{]/.test(segment);

/**
 * Whether two one-segment globs could name the same segment. This is
 * deliberately conservative for two wildcarded segments, but preserves their
 * literal prefixes/suffixes so `foo*` and `bar*` do not become an anchor.
 */
function segmentsMayOverlap(a, b) {
  if (a === b) return true;
  if (!hasGlobSyntax(a)) return globToRegExp(b).test(a);
  if (!hasGlobSyntax(b)) return globToRegExp(a).test(b);
  if (a.includes("{") || b.includes("{")) return true;

  const literalPrefix = (segment) => segment.slice(0, segment.search(/[*?]/));
  const literalSuffix = (segment) => {
    const index = Math.max(segment.lastIndexOf("*"), segment.lastIndexOf("?"));
    return segment.slice(index + 1);
  };
  const prefixA = literalPrefix(a);
  const prefixB = literalPrefix(b);
  const suffixA = literalSuffix(a);
  const suffixB = literalSuffix(b);
  return (
    (!prefixA ||
      !prefixB ||
      prefixA.startsWith(prefixB) ||
      prefixB.startsWith(prefixA)) &&
    (!suffixA ||
      !suffixB ||
      suffixA.endsWith(suffixB) ||
      suffixB.endsWith(suffixA))
  );
}

/**
 * Segment-aware intersection for registry inputs. Unlike generic Owned Paths
 * collision detection, this must not let a leading `**` make unrelated input
 * directories look like anchors.
 */
function registryGlobOverlaps(owned, input) {
  // Validate the whole patterns first so malformed Owned Paths retain the
  // generic fail-closed behavior below.
  globToRegExp(owned);
  globToRegExp(input);
  const a = owned.replace(/^\.\//, "").split("/");
  const b = input.replace(/^\.\//, "").split("/");
  const memo = new Map();

  const intersects = (i, j) => {
    const key = `${i}:${j}`;
    if (memo.has(key)) return memo.get(key);
    let result;
    if (i === a.length || j === b.length) {
      result =
        (i === a.length && b.slice(j).every((segment) => segment === "**")) ||
        (j === b.length && a.slice(i).every((segment) => segment === "**"));
    } else if (a[i] === "**") {
      result = intersects(i + 1, j) || intersects(i, j + 1);
    } else if (b[j] === "**") {
      result = intersects(i, j + 1) || intersects(i + 1, j);
    } else {
      result = segmentsMayOverlap(a[i], b[j]) && intersects(i + 1, j + 1);
    }
    memo.set(key, result);
    return result;
  };

  return intersects(0, 0);
}

/**
 * Registry inputs are deliberately stricter than generic Owned Paths overlap.
 * A leading wildcard can reach every directory, but must retain a literal
 * segment anchor before it can opt a ticket into the registry-digest closure.
 */
function registryInputOverlaps(owned, input) {
  try {
    const ownedSegments = owned.replace(/^\.\//, "").split("/");
    const inputSegments = input.replace(/^\.\//, "").split("/");
    // A leading wildcard alone is too broad to opt into a non-root registry
    // input (for example, `**/*.json`). It must carry at least one literal
    // path segment as an anchor; root-level files are their own anchor.
    if (
      hasGlobSyntax(ownedSegments[0] ?? "") &&
      (ownedSegments[0] === "**" || inputSegments.length > 1) &&
      !ownedSegments
        .slice(1)
        .some((segment) => segment !== "**" && !hasGlobSyntax(segment))
    ) {
      return false;
    }
    return registryGlobOverlaps(owned, input);
  } catch (error) {
    if (error instanceof OwnedPathsPatternError) return true;
    throw error;
  }
}

/** Do two tickets' Owned Paths sets intersect? */
export function pathsCollide(setA = [], setB = []) {
  return setA.some((a) => setB.some((b) => globsOverlap(a, b)));
}

/**
 * Whether an Owned Paths glob is equivalent to the fail-closed whole-repo
 * sentinel. A trailing single-segment wildcard and repeated `/**` segments
 * reach every path just like `**`; treating only the literal spelling as
 * unknown scope opens a dispatch collision bypass.
 */
export function isMatchEverythingGlob(value) {
  const glob = String(value ?? "")
    .trim()
    .replace(/^\.\//, "")
    .replace(/\/+$/, "");
  if (!glob) return false;

  const segments = glob.split("/");
  return (
    segments[0] === "**" &&
    segments
      .slice(1)
      .every(
        (segment, index) =>
          segment === "**" ||
          (segment === "*" && index === segments.length - 2),
      )
  );
}

/**
 * Every overlapping pair between two Owned Paths sets, for advisory evidence.
 * Same predicate as pathsCollide, but returns the pairs instead of a boolean so
 * a proposal can name what it overlaps with rather than just refusing.
 */
export function pathOverlaps(setA = [], setB = []) {
  const out = [];
  for (const a of setA)
    for (const b of setB) if (globsOverlap(a, b)) out.push({ a, b });
  return out;
}

/**
 * The set of overlaps that still refuse dispatch under advisory mode (WM-677):
 * a whole-repo claim on either side, and nothing else. `**` and equivalent
 * globs are the fail-closed sentinel for "this ticket's scope is unknown, it
 * must run alone" — the one claim a rebase cannot reason about. Everything
 * else, including two tickets naming the SAME concrete file, is textual
 * overlap: same file is not same lines (tickets qualify claims like `App.tsx
 * (interval constants only)` for exactly this), and rebase/merge-fix resolve
 * it far more often than not. So it is recorded on the proposal and dispatch
 * proceeds. The identical-file rule was tried first and refused
 * App.tsx/hooks.ts/api.mjs across four tickets in one batch on 2026-08-18 —
 * precisely the starvation advisory mode exists to end.
 */
export function hardPathConflicts(setA = [], setB = []) {
  return pathOverlaps(setA, setB).filter(
    ({ a, b }) => isMatchEverythingGlob(a) || isMatchEverythingGlob(b),
  );
}

function walkFiles(rootDir, baseDir = rootDir, out = []) {
  for (const dirent of readdirSync(rootDir, { withFileTypes: true })) {
    const nextPath = path.join(rootDir, dirent.name);
    const rel = path.relative(baseDir, nextPath).replace(/\\/g, "/");
    if (dirent.isDirectory()) {
      walkFiles(nextPath, baseDir, out);
      continue;
    }
    if (dirent.isFile()) {
      out.push(rel);
    }
  }
  return out;
}

function matchingManifestPaths(repoPath, manifestGlobs = []) {
  if (!Array.isArray(manifestGlobs) || manifestGlobs.length === 0) return [];
  if (!existsSync(repoPath)) {
    throw new Error(
      `owned-path closure check failed: repo path does not exist: ${repoPath}`,
    );
  }
  const files = walkFiles(repoPath);
  const matched = new Set();
  for (const pattern of manifestGlobs) {
    const matcher = globToRegExp(pattern);
    for (const file of files) {
      if (matcher.test(file)) matched.add(file);
    }
  }
  return [...matched].sort();
}

/**
 * Normalize a raw pin key into a repository-root-relative path.
 *
 * Shipped manifests record their pins relative to the pack root — a manifest at
 * `event-runtime/agents/triage-scan.json` pins `agents/triage-scan.md`, meaning
 * `event-runtime/agents/triage-scan.md`. Owned Paths and the manifest path used
 * for closure are both repo-root-relative, so the raw pack-relative key never
 * matches and the closure guard silently misses the required manifest. Resolve
 * the key against the pack root — derived from the manifest's own location
 * (`<packRoot>/agents/<id>.json`), not a hard-coded `event-runtime` prefix — so
 * any pack layout normalizes correctly.
 *
 * Keys that are already repo-root-relative (they begin with the pack root) are
 * left untouched, so existing root-relative manifests are not double-prefixed.
 * A key that normalizes outside the repository (via `..` or an absolute path) is
 * a manifest/config error and throws — closure is fail-closed around it rather
 * than silently resolving to a path beyond the repo.
 */
function normalizePinPath(pinKey, manifestPath) {
  const key = String(pinKey ?? "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\//, "");
  if (!key) return null;

  const manifestRel = String(manifestPath ?? "")
    .replace(/\\/g, "/")
    .replace(/^\.\//, "");
  const packRoot = path.posix.dirname(path.posix.dirname(manifestRel));
  const rootPrefix = packRoot && packRoot !== "." ? `${packRoot}/` : "";

  const joined =
    rootPrefix && (key === packRoot || key.startsWith(rootPrefix))
      ? key
      : path.posix.join(packRoot, key);
  const normalized = path.posix.normalize(joined);

  if (
    normalized === ".." ||
    normalized.startsWith("../") ||
    path.posix.isAbsolute(normalized)
  ) {
    throw new Error(
      `owned-path closure check failed: pin path ${JSON.stringify(pinKey)} in manifest ${manifestPath} normalizes outside the repository (${normalized})`,
    );
  }
  return normalized;
}

function parsePinnedPaths(manifestPath) {
  let payload;
  try {
    payload = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch (err) {
    throw new Error(
      `owned-path closure check failed: cannot parse pin manifest ${manifestPath}: ${err.message}`,
      { cause: err },
    );
  }
  const raw = payload?.pins;
  if (raw == null) return [];
  if (typeof raw !== "object" || Array.isArray(raw) || raw === null) {
    throw new Error(
      `owned-path closure check failed: pin manifest ${manifestPath} has invalid "pins" value`,
    );
  }
  return Object.keys(raw)
    .filter((value) => typeof value === "string")
    .map((value) => value.trim())
    .filter(Boolean);
}

/**
 * Gather every pin manifest and the paths it pins from a repo.
 *
 * Throws when a manifest can't be read or parsed; dispatch/state promotion is
 * fail-closed around those config or content errors.
 */
export function readPinManifestRequirements(repoPath, manifestGlobs = []) {
  const absoluteRepo = path.resolve(repoPath);
  const manifests = matchingManifestPaths(absoluteRepo, manifestGlobs);
  const out = [];

  for (const manifest of manifests) {
    const manifestPath = path.join(absoluteRepo, manifest);
    // Raw pin keys are pack-root-relative; normalize them against the manifest's
    // repo-root-relative location so closure compares like-for-like namespaces.
    const pinnedPaths = parsePinnedPaths(manifestPath)
      .map((pinKey) => normalizePinPath(pinKey, manifest))
      .filter(Boolean);
    out.push({ manifestPath: manifest, pinnedPaths });
  }

  return out;
}

/**
 * Pure closure check: do the declared Owned Paths satisfy local closure policy?
 *
 * A ticket can dispatch only if every required path is also owned, and every
 * manifest used by those paths is also owned.
 */
export function ownedPathsClosureGaps({
  ownedPaths = [],
  ownedPathsPolicy = { direct: [], pinManifests: [] },
  pinManifestRequirements = [],
} = {}) {
  const own = Array.isArray(ownedPaths) ? ownedPaths : [];
  const rawRegistryDigest = ownedPathsPolicy?.registryDigest;
  let registryDigest = null;
  if (rawRegistryDigest !== undefined && rawRegistryDigest !== null) {
    if (
      typeof rawRegistryDigest !== "object" ||
      Array.isArray(rawRegistryDigest) ||
      !Array.isArray(rawRegistryDigest.inputs) ||
      rawRegistryDigest.inputs.length === 0 ||
      !rawRegistryDigest.inputs.every(
        (input) => typeof input === "string" && input.trim(),
      ) ||
      typeof rawRegistryDigest.baseline !== "string" ||
      !rawRegistryDigest.baseline.trim()
    ) {
      throw new OwnedPathsPolicyError(
        "registryDigest must be { inputs: non-empty string[], baseline: non-empty string }",
      );
    }
    registryDigest = {
      inputs: rawRegistryDigest.inputs.map((input) => input.trim()),
      baseline: rawRegistryDigest.baseline.trim(),
    };
  }
  const policy = {
    direct: Array.isArray(ownedPathsPolicy?.direct)
      ? ownedPathsPolicy.direct
      : [],
    pinManifests: Array.isArray(ownedPathsPolicy?.pinManifests)
      ? ownedPathsPolicy.pinManifests
      : [],
    registryDigest,
  };

  const gaps = [];
  const seen = new Set();

  const addGap = (gap) => {
    const key = `${gap.requiredPath}::${gap.rule}::${gap.requiredBy}::${gap.manifestPath ?? ""}`;
    if (seen.has(key)) return;
    seen.add(key);
    gaps.push(gap);
  };

  for (const rule of policy.direct) {
    if (!rule?.source || !Array.isArray(rule?.requires)) continue;
    if (!own.some((owned) => globsOverlap(owned, rule.source))) continue;
    for (const requiredPath of rule.requires) {
      if (!own.some((owned) => globsOverlap(owned, requiredPath))) {
        addGap({
          rule: "direct",
          requiredPath,
          requiredBy: rule.source,
        });
      }
    }
  }

  for (const manifestRequirement of pinManifestRequirements) {
    const pinnedPaths = Array.isArray(manifestRequirement?.pinnedPaths)
      ? manifestRequirement.pinnedPaths
      : [];
    const manifestPath = manifestRequirement?.manifestPath;
    if (!manifestPath || !Array.isArray(pinnedPaths)) continue;
    if (
      !pinnedPaths.some((pinnedPath) =>
        own.some((owned) => globsOverlap(owned, pinnedPath)),
      )
    )
      continue;
    if (!own.some((owned) => globsOverlap(owned, manifestPath))) {
      const requiredBy = pinnedPaths.find((pinnedPath) =>
        own.some((owned) => globsOverlap(owned, pinnedPath)),
      );
      addGap({
        rule: "pin-manifest",
        requiredPath: manifestPath,
        requiredBy: requiredBy ?? pinnedPaths[0],
        manifestPath,
      });
    }
  }

  const registryInput = policy.registryDigest
    ? own.find((owned) =>
        policy.registryDigest.inputs.some((input) =>
          registryInputOverlaps(owned, input),
        ),
      )
    : null;
  if (
    registryInput &&
    !own.some((owned) => globsOverlap(owned, policy.registryDigest.baseline))
  ) {
    addGap({
      rule: "registry-digest",
      requiredPath: policy.registryDigest.baseline,
      requiredBy: registryInput,
    });
  }

  return gaps;
}

/** Render closure gaps as operator-facing one-line hints. */
export function formatOwnedPathClosureGaps(gaps = []) {
  return gaps.map((gap) => {
    if (gap.rule === "direct") {
      return `Missing required Owned Paths entry: ${gap.requiredPath} (required by ${gap.requiredBy})`;
    }
    if (gap.rule === "registry-digest") {
      return `own ${gap.requiredPath}: registry input ${gap.requiredBy} changes the zero-pack digest baseline`;
    }
    return `Missing required Owned Paths entry: ${gap.requiredPath} (required by ${gap.requiredBy} from ${gap.manifestPath})`;
  });
}

/**
 * Pick the next ticket that can start right now.
 *
 * `candidates` are queue-ordered (priority asc, createdAt asc); `inFlight` is
 * whatever is actually running at this instant — re-read at every claim, never
 * computed once per batch, because rolling dispatch changes it continuously.
 *
 * Honors explicit exclusive ownership:
 * - A `repo-exclusive` ticket runs only when `inFlight` is empty, and while
 *   running blocks all other candidates.
 * - A scope-`exclusive` broad ticket collides with anything overlapping its
 *   declared globs while allowing disjoint narrow tickets to run in parallel.
 * - Missing/malformed `ownedPaths` stay empty (`[]`) and never silently lock
 *   the repository.
 */
export function nextDispatchable(candidates, inFlight) {
  const resolve = (t) => {
    const analyzed =
      typeof t.description === "string"
        ? analyzeOwnedPathsScope(t.description)
        : null;
    const exclusiveMode =
      t.exclusiveMode ?? t.broadScope?.mode ?? analyzed?.exclusiveMode ?? null;
    const paths = t.ownedPaths?.length
      ? exclusiveMode === "repo-exclusive"
        ? ["**"]
        : t.ownedPaths
      : (analyzed?.collisionPaths ?? []);
    return { paths, repoExclusive: exclusiveMode === "repo-exclusive" };
  };

  const inFlightInfo = inFlight.map(resolve);
  if (inFlightInfo.some((i) => i.repoExclusive)) return undefined;
  const busy = inFlightInfo.flatMap((i) => i.paths);

  return candidates.find((t) => {
    const info = resolve(t);
    if (info.repoExclusive) return inFlight.length === 0;
    return !pathsCollide(info.paths, busy);
  });
}
