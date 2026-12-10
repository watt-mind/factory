#!/usr/bin/env bun
/**
 * The factory's control-plane surface, as a shell command.
 *
 * Named `ticket`, not `linear`, because it has routed through
 * `loadControlPlane()` since WM-894 and picks its control plane per repo
 * since WM-1007 — only the filename still said Linear (WM-1026). The
 * deprecated `tools/linear.mjs` shim was removed in WM-2017.
 *
 *   bun tools/ticket.mjs get CLNT-616
 *   bun tools/ticket.mjs get owner/repo#123  # or configured-repo-name#123
 *   bun tools/ticket.mjs comments CLNT-616
 *   bun tools/ticket.mjs claim CLNT-616 --agent claude
 *   bun tools/ticket.mjs unclaim CLNT-616
 *   bun tools/ticket.mjs comment CLNT-616 "verified: 42 tests pass"
 *   bun tools/ticket.mjs triage CLNT-616 --comment "Owned Paths need revision"
 *   bun tools/ticket.mjs answer CLNT-616 "Use the existing token cache"
 *   bun tools/ticket.mjs detail CLNT-616 -- "## Acceptance criteria\n- [ ] ..." # append
 *   bun tools/ticket.mjs detail CLNT-616 --replace -- "## Acceptance criteria\n- [ ] ..."
 *   bun tools/ticket.mjs labels CLNT-616 --add ai:needs-review --remove ai:in-progress
 *   bun tools/ticket.mjs state CLNT-616 "In Review" --add ai:needs-review
 *   bun tools/ticket.mjs file --team CLNT --title "..." --body "..." --type bug --dedupe-key "..."
 *   bun tools/ticket.mjs file --from owner/repo#123 --title "..." --body "..." --type bug
 *   bun tools/ticket.mjs queue --repo bj29
 *   bun tools/ticket.mjs budget
 *   bun tools/ticket.mjs linear-summary --minutes 60
 *   bun tools/ticket.mjs raw '<graphql>' --var key=value
 *
 * Linear network safety: requests are blocked when `FACTORY_LINEAR_OFFLINE=1`,
 * `NODE_ENV=test`, or `BUN_TEST` is set. For a deliberate integration probe,
 * set `FACTORY_LINEAR_ALLOW_NETWORK=1` on that command to opt in explicitly.
 *
 * WHY THIS EXISTS, given a perfectly good Linear MCP. (These reasons are
 * Linear-specific and still true; they are why the factory does not depend on
 * that connector, not a claim that the tracker is always Linear.)
 *
 * Three reasons, in ascending order of importance.
 *
 *  1. The MCP is flaky in practice. Across 485 measured runs `list_issues`
 *     failed input validation 18 times in 12 runs and `save_issue` 10 times,
 *     and 96 runs fell through to a hand-rolled GraphQL fallback. Agents were
 *     already routing around it; this makes the route the road.
 *
 *  2. It is not declared anywhere. The MCP arrives as a claude.ai connector
 *     configured in a UI, so what the factory can reach changes when someone
 *     toggles a checkbox. Everything else the factory depends on is in git and
 *     moves by PR.
 *
 *  3. Connectors come as a bundle, and the bundle is the problem. An unattended
 *     factory session was loading 174 MCP tools: Linear (52), but also a client
 *     law firm's connector (51), Gmail (16), Drive, Calendar. Every ticket
 *     agent running unattended under bypassPermissions had personal mail and
 *     client data one tool call away, for no reason. Replacing the one
 *     connector the factory actually needs is what makes it possible to turn
 *     the rest off (--strict-mcp-config in config/mcp/claude.json).
 *
 * NOT A GENERAL TRACKER CLIENT. It covers the verbs the floor's protocol
 * actually names; anything rarer goes through `raw` with explicit GraphQL
 * rather than growing an API surface nobody maintains. Verbs run through
 * `loadControlPlane()` (WM-894); retries, backoff and key loading stay in
 * `orchestrator/reaper.mjs` as the Linear transport behind the adapter.
 */
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { loadRepos } from "../event-runtime/lib/repos.mjs";
import { loadForge } from "../lib/forge/index.mjs";
import {
  loadControlPlane,
  ControlPlaneError,
  TYPE_LABELS,
  SOURCE_LABELS,
  validateLabels,
  resolveLabelIds,
  agentLabel,
  claimLabels,
  appendIssueDetail,
} from "../lib/control-plane/index.mjs";
import {
  clampGithubBody,
  releaseLabels,
  stampRun,
} from "../lib/control-plane/labels.mjs";
import {
  parseOwnedPaths,
  parseVerificationSpec,
  ownedPathsClosureGaps,
  readPinManifestRequirements,
  formatOwnedPathClosureGaps,
} from "../orchestrator/owned-paths.mjs";

export {
  TYPE_LABELS,
  SOURCE_LABELS,
  validateLabels,
  resolveLabelIds,
  agentLabel,
  claimLabels,
  appendIssueDetail,
};

const CONTROL_PLANE_MUTATION_RETRY_BACKOFF_MS = 250;

const controlPlaneMutationBackoff = (ms) =>
  new Promise((resolve) => setTimeout(resolve, ms));

function controlPlaneTimeoutMessage(controlPlane, error) {
  const message = String(error?.message ?? "");
  if (controlPlane?.kind === "linear") {
    const match = /^linear graphql timed out after (\d+)ms$/.exec(message);
    return match ? `linear graphql timed out after ${match[1]}ms` : null;
  }
  if (controlPlane?.kind === "github") {
    const graphql =
      /^github(?: projects)? graphql timed out after (\d+)ms$/.exec(message);
    if (graphql)
      return `github projects graphql timed out after ${graphql[1]}ms`;
    const api = /^gh timed out after (\d+)ms$/.exec(message);
    return api ? `github api timed out after ${api[1]}ms` : null;
  }
  return null;
}

/**
 * Idempotent state/label reads and transitions are safe to retry once after a
 * timeout. Keep this at the CLI boundary: it covers both configured control
 * planes while their adapters retain ownership of their respective transports.
 */
export async function retryControlPlaneMutation(
  controlPlane,
  mutation,
  { backoff = controlPlaneMutationBackoff } = {},
) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      return await mutation();
    } catch (cause) {
      const timeout = controlPlaneTimeoutMessage(controlPlane, cause);
      if (!timeout) throw cause;
      if (attempt === 1)
        throw new ControlPlaneError(timeout, {
          status: cause?.status ?? null,
          cause,
        });
      await backoff(CONTROL_PLANE_MUTATION_RETRY_BACKOFF_MS);
    }
  }
  throw new Error("unreachable: control-plane mutation retry loop exhausted");
}

function commentBodyMatches(comment, expected, actor) {
  const body = String(comment?.body ?? "");
  const landedBodies = new Set([
    expected,
    stampRun(expected),
    clampGithubBody(expected),
    clampGithubBody(stampRun(expected)),
  ]);
  if (!landedBodies.has(body)) return false;

  // Author metadata REFINES the body match; it never vetoes it. Only a
  // positive mismatch — we know who we write as, the timeline says someone
  // else wrote this — is evidence that our own write never landed. Treating
  // "no identity available" as a mismatch would be strictly worse than not
  // checking at all: control planes that expose no actor (linear, memory, or a
  // github adapter whose identity read failed) still populate `comment.user`,
  // so every landed comment would be judged foreign and double-posted.
  const authorId = comment?.user?.id == null ? null : String(comment.user.id);
  const actorId = actor?.id == null ? null : String(actor.id);
  if (!authorId || !actorId) return true;
  return authorId === actorId;
}

/**
 * The identity the control plane writes as, or null when it has none to give.
 *
 * Adapters may expose `actor` as a value (tests, fakes) or as an async verb
 * that costs a request (github's viewer read). A failure resolves to null,
 * which `commentBodyMatches` treats as "no refinement available" rather than
 * as a mismatch — an identity lookup outage must not start duplicating
 * comments.
 */
async function resolveCommentActor(cp) {
  try {
    const actor =
      typeof cp?.actor === "function" ? await cp.actor() : cp?.actor;
    return actor ?? null;
  } catch {
    return null;
  }
}

/**
 * Retry a comment only after checking whether the timed-out write landed.
 *
 * Comment creation is not idempotent: blindly replaying a request after its
 * response timed out can create a duplicate timeline entry. The check runs
 * only on the retry path, so ordinary comments remain one write.
 *
 * This is also where ticket item (c) — "a replayed transition must not re-post
 * its rationale" — is satisfied: `transitionThenComment` and `triageTicket`
 * retry the transition and the comment as two separate mutations, and their
 * comment half is always routed through this function, so a transition replay
 * cannot reach `cp.comment` without first passing the landed-check.
 */
export async function commentWithRetry(cp, key, body) {
  let retrying = false;
  return retryControlPlaneMutation(cp, async () => {
    if (retrying) {
      const [comments, actor] = await Promise.all([
        getCommentsWithRetry(cp, key),
        resolveCommentActor(cp),
      ]);
      if (comments.some((comment) => commentBodyMatches(comment, body, actor)))
        return;
    }
    retrying = true;
    return cp.comment(key, body);
  });
}

/** Read comments through the same timeout recovery used by other ticket reads. */
export async function getCommentsWithRetry(cp, key) {
  return retryControlPlaneMutation(cp, () => cp.listComments(key));
}

/** Transition first, so a promotion rationale is never posted for a failed move. */
export async function transitionThenComment(cp, key, state, options, comment) {
  await retryControlPlaneMutation(cp, () => cp.transition(key, state, options));
  if (comment?.trim()) await commentWithRetry(cp, key, comment);
}

/** Apply a complete label delta through the same retry policy as state writes. */
export async function setLabelsWithRetry(cp, key, options) {
  await retryControlPlaneMutation(cp, () => cp.setLabels(key, options));
}

/** Read a ticket through the same timeout recovery used by state mutations. */
export async function getTicketWithRetry(cp, key) {
  return retryControlPlaneMutation(cp, () => cp.getTicket(key));
}

/** Move a ticket to Triage, then safely add the required rationale. */
export async function triageTicket(cp, key, comment) {
  await retryControlPlaneMutation(cp, () =>
    cp.transition(key, "Triage", { remove: ["ai:agent-ready"] }),
  );
  if (comment.trim()) await commentWithRetry(cp, key, comment);
}

/** Answer a blocked ticket without replaying its state transition on retry. */
export async function answerTicket(cp, key, text) {
  const issue = await getTicketWithRetry(cp, key);
  if (issue.state?.name?.toLowerCase() === "blocked")
    await retryControlPlaneMutation(cp, () => cp.transition(key, "Todo"));
  await commentWithRetry(cp, key, text);
}

/** Replace a ticket body with a retried absolute write. */
export async function replaceTicketDetail(cp, key, rawDetail) {
  const issue = await getTicketWithRetry(cp, key);
  const description = String(rawDetail).trim();
  const current = String(issue.description ?? "").trim();
  if (description === current) return { replaced: false };
  const request = descriptionReplacementRequest(key, issue.id, description, {
    kind: cp.kind,
  });
  const result = await retryControlPlaneMutation(cp, () =>
    cp.raw(request.query, request.variables),
  );
  if (!replacementSucceeded(result, request.resultAt))
    throw new Error(`detail replacement failed for ${key}`);
  return { replaced: true };
}

/** Release a ticket only after its labels have been read through retry policy. */
export async function unclaimTicket(cp, key) {
  const issue = await getTicketWithRetry(cp, key);
  const currentNames = (issue.labels ?? []).map((label) => label.name);
  const { add, remove } = releaseLabels(currentNames, { to: "Todo" });
  await retryControlPlaneMutation(cp, () =>
    cp.transition(key, "Todo", { add, remove, unassign: true }),
  );
}

/**
 * File one ticket through the control plane and report the outcome.
 *
 * `dedupeKey` (opt-in) makes an immediate retry reuse the issue the first
 * attempt created; the key is scoped to this exact finding by also matching
 * the title (`matchTitle: true`), never any historical use of the same key.
 * Without a key neither field is sent, so plain filing keeps its behaviour.
 *
 * The control plane may return `warnings` (a follow-up board write failed, or
 * the key matched a closed issue) and `reused` (no new issue was created).
 * A reused issue that already has a board Status keeps it instead of applying
 * the requested state (including `Done`); the preserved value is returned as
 * `status`. A reuse with no board item is still assigned the requested state.
 * Warnings flip the structured result to `ok: false` and set a non-zero exit
 * code: the issue exists, but callers must not mistake it for a complete
 * filing. The result stays available for recovery either way.
 */
export async function fileTicket(
  cp,
  {
    team,
    title,
    body,
    labels,
    state,
    projectId,
    project,
    parent,
    priority,
    assignee,
    dedupeKey,
  },
  { emit = out, setExitCode = (code) => (process.exitCode = code) } = {},
) {
  const key = typeof dedupeKey === "string" ? dedupeKey.trim() : "";
  const created = await cp.file({
    team,
    title,
    body,
    labels,
    state,
    projectId,
    ...(project ? { project } : {}),
    ...(parent ? { parent } : {}),
    ...(priority !== undefined && priority !== null ? { priority } : {}),
    ...(assignee ? { assignee } : {}),
    ...(key ? { dedupeKey: key, matchTitle: true } : {}),
  });
  const warnings = Array.isArray(created.warnings)
    ? created.warnings.filter(Boolean)
    : [];
  const verb = created.reused ? "reused" : "filed";
  const line = `${verb} ${created.identifier} in ${state}  ${created.url}`;
  emit(
    { ok: warnings.length === 0, ...created },
    warnings.length ? `${line}\nwarning: ${warnings.join("; ")}` : line,
  );
  if (warnings.length) setExitCode(1);
  return created;
}

// Budget capture lives on disk so `doctor` / `linear budget` can read it
// across process boundaries. The verbs themselves go through the ControlPlane
// adapter (team states and workspace labels are fetched there).
const CACHE_DIR = path.join(homedir(), ".factory/cache/linear");
const BUDGET_FILE = "budget.json";
const LINEAR_API_HOST = "api.linear.app";
const LINEAR_REQUEST_LOG_FILE = "linear-requests.jsonl";
const LINEAR_REQUEST_LOG_MAX_BYTES = 1_000_000;
const LINEAR_REQUEST_LOG_ROTATIONS = 3;
export const LINEAR_TELEMETRY = Symbol.for("factory.linear.telemetry");

/**
 * Test processes must never spend the operator's shared Linear budget. The
 * explicit allow escape hatch exists for the rare integration probe and is
 * deliberately inherited by CLI children through their environment.
 */
export function linearNetworkIsOffline(env = process.env) {
  return linearOfflineGuardTrigger(env) !== null;
}

/** Return the exact environment setting which enabled the offline guard. */
export function linearOfflineGuardTrigger(env = process.env) {
  if (env.FACTORY_LINEAR_ALLOW_NETWORK === "1") return null;
  if (env.FACTORY_LINEAR_OFFLINE === "1") return "FACTORY_LINEAR_OFFLINE=1";
  if (env.NODE_ENV === "test") return "NODE_ENV=test";
  if (env.BUN_TEST) return `BUN_TEST=${env.BUN_TEST}`;
  return null;
}

/** Dedicated refusal distinct from generic CLI failure and rate limiting. */
export const LINEAR_OFFLINE_GUARD_EXIT = 4;

export class LinearOfflineGuardError extends Error {
  constructor(trigger) {
    super(
      `linear_offline_guard: Linear network access is disabled by ${trigger}; set FACTORY_LINEAR_ALLOW_NETWORK=1 to allow Linear network access`,
    );
    this.name = "LinearOfflineGuardError";
    this.code = "linear_offline_guard";
    this.exitCode = LINEAR_OFFLINE_GUARD_EXIT;
  }
}

export function assertLinearNetworkAllowed(url, env = process.env) {
  const trigger = linearOfflineGuardTrigger(env);
  if (String(url).includes(LINEAR_API_HOST) && trigger) {
    throw new LinearOfflineGuardError(trigger);
  }
}

/** Adapters may preserve the operator-facing message but not error fields. */
export function isLinearOfflineGuardError(err) {
  return (
    err?.code === "linear_offline_guard" ||
    String(err?.message ?? "").startsWith("linear_offline_guard:")
  );
}

/** Distinct from generic CLI failure (exit 1) so planners can retry-later. */
export const LINEAR_RATE_LIMIT_EXIT = 3;
export const LINEAR_REQUESTS_LIMIT = 2500;
export const LINEAR_BUDGET_WARN_REMAINING = 300;

export class LinearRateLimitError extends Error {
  constructor(resetAt, cause) {
    super(`linear_rate_limited: resetAt=${resetAt ?? "unknown"}`);
    this.name = "LinearRateLimitError";
    this.rateLimited = true;
    this.resetAt = resetAt ?? null;
    if (cause) this.cause = cause;
  }
}

export function isLinearRateLimitMessage(text) {
  const s = String(text ?? "");
  return (
    /rate limit exceeded/i.test(s) ||
    /RATELIMITED/i.test(s) ||
    /HTTP 429\b/.test(s) ||
    /"rateLimited"\s*:\s*true/.test(s)
  );
}

export function isLinearRateLimited(err) {
  if (!err) return false;
  if (err instanceof LinearRateLimitError || err.rateLimited === true)
    return true;
  return String(err.message ?? "").startsWith("linear_rate_limited:");
}

function parseHeaderNumber(value) {
  if (value == null || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/**
 * Linear's reset header is a unix timestamp; Retry-After is a small delta.
 * ISO-8601 strings pass through Date.parse.
 */
export function parseRateLimitReset(value, now = Date.now()) {
  if (value == null || value === "") return null;
  const n = Number(value);
  if (Number.isFinite(n)) {
    if (n < 1e9) return new Date(now + n * 1000).toISOString();
    const ms = n < 1e12 ? n * 1000 : n;
    return new Date(ms).toISOString();
  }
  const d = new Date(String(value));
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

export function parseRateLimitHeaders(headers, now = Date.now()) {
  if (!headers || typeof headers.get !== "function") return null;
  const remaining = parseHeaderNumber(
    headers.get("x-ratelimit-requests-remaining"),
  );
  const limit = parseHeaderNumber(headers.get("x-ratelimit-requests-limit"));
  const resetAt = parseRateLimitReset(
    headers.get("x-ratelimit-requests-reset") ?? headers.get("retry-after"),
    now,
  );
  const complexityRemaining = parseHeaderNumber(
    headers.get("x-ratelimit-complexity-remaining"),
  );
  const complexityLimit = parseHeaderNumber(
    headers.get("x-ratelimit-complexity-limit"),
  );
  const complexityResetAt = parseRateLimitReset(
    headers.get("x-ratelimit-complexity-reset"),
    now,
  );
  if (
    remaining == null &&
    limit == null &&
    resetAt == null &&
    complexityRemaining == null &&
    complexityLimit == null &&
    complexityResetAt == null
  ) {
    return null;
  }
  return {
    remaining: remaining ?? complexityRemaining,
    limit: limit ?? complexityLimit ?? LINEAR_REQUESTS_LIMIT,
    resetAt: resetAt ?? complexityResetAt,
  };
}

export function linearCacheDir() {
  if (process.env.LINEAR_CACHE_DIR) return process.env.LINEAR_CACHE_DIR;
  // A scoped runtime home owns its own budget capture: tests and isolated
  // stacks (FACTORY_EVENT_HOME) must never read or spend the operator's
  // shared ~/.factory budget clock.
  if (process.env.FACTORY_EVENT_HOME) {
    return path.join(process.env.FACTORY_EVENT_HOME, "cache", "linear");
  }
  return CACHE_DIR;
}

/** Directory for fail-open Linear request telemetry, scoped in test stacks. */
export function linearRequestLogDir() {
  if (process.env.LINEAR_REQUEST_LOG_DIR)
    return process.env.LINEAR_REQUEST_LOG_DIR;
  if (process.env.FACTORY_EVENT_HOME)
    return path.join(process.env.FACTORY_EVENT_HOME, "run");
  return path.join(homedir(), ".factory/run");
}

function numberHeader(headers, name) {
  return parseHeaderNumber(headers?.get?.(name));
}

function linearRateLimitLogHeaders(headers) {
  return {
    requestsRemaining: numberHeader(headers, "x-ratelimit-requests-remaining"),
    requestsLimit: numberHeader(headers, "x-ratelimit-requests-limit"),
    requestsReset: headers?.get?.("x-ratelimit-requests-reset") ?? null,
    complexityRemaining: numberHeader(
      headers,
      "x-ratelimit-complexity-remaining",
    ),
    complexityLimit: numberHeader(headers, "x-ratelimit-complexity-limit"),
    complexityReset: headers?.get?.("x-ratelimit-complexity-reset") ?? null,
  };
}

function rotateLinearRequestLog(dir) {
  const current = path.join(dir, LINEAR_REQUEST_LOG_FILE);
  try {
    if (statSync(current).size < LINEAR_REQUEST_LOG_MAX_BYTES) return;
    try {
      unlinkSync(`${current}.${LINEAR_REQUEST_LOG_ROTATIONS}`);
    } catch {
      // The oldest generation may simply not exist yet; nothing to discard.
    }
    for (let i = LINEAR_REQUEST_LOG_ROTATIONS - 1; i >= 1; i -= 1) {
      try {
        renameSync(`${current}.${i}`, `${current}.${i + 1}`);
      } catch {
        // A generation that was never written yet leaves a gap, not an error.
      }
    }
    renameSync(current, `${current}.1`);
  } catch {
    // Logging is telemetry only and must never affect a Linear request.
  }
}

function appendLinearRequestLog(entry) {
  try {
    const dir = linearRequestLogDir();
    mkdirSync(dir, { recursive: true });
    rotateLinearRequestLog(dir);
    appendFileSync(
      path.join(dir, LINEAR_REQUEST_LOG_FILE),
      `${JSON.stringify(entry)}\n`,
    );
  } catch {
    // Fail open: a full or unavailable local disk must not break Linear.
  }
}

export function loadLinearBudget() {
  try {
    return JSON.parse(
      readFileSync(path.join(linearCacheDir(), BUDGET_FILE), "utf8"),
    );
  } catch {
    return null;
  }
}

/**
 * Return the currently actionable Linear rate-limit state, if any.
 *
 * A stale cache entry must not hold the control plane offline forever: Linear
 * gives us a reset clock, and only a future clock represents a live refusal.
 */
export function linearRateLimitState(budget, now = Date.now()) {
  if (!budget?.rateLimited || !budget.resetAt) return null;
  const resetMs = Date.parse(budget.resetAt);
  if (!Number.isFinite(resetMs) || resetMs <= now) return null;
  return { rateLimited: true, resetAt: new Date(resetMs).toISOString() };
}

export function saveLinearBudget(budget) {
  try {
    mkdirSync(linearCacheDir(), { recursive: true });
    writeFileSync(
      path.join(linearCacheDir(), BUDGET_FILE),
      JSON.stringify({ ...budget, capturedAt: new Date().toISOString() }),
    );
  } catch {
    // Budget is an optimization / doctor line, never a dependency.
  }
}

function formatResetClock(resetAt) {
  if (!resetAt) return "unknown";
  const d = new Date(resetAt);
  if (Number.isNaN(d.getTime())) return "unknown";
  return `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
}

export function formatLinearBudgetLine(budget) {
  if (!budget || budget.remaining == null) {
    return "Linear budget: unknown (no recent API call)";
  }
  const limit = budget.limit ?? LINEAR_REQUESTS_LIMIT;
  return `Linear budget: ${budget.remaining}/${limit} remaining, resets ${formatResetClock(budget.resetAt)}`;
}

export function linearBudgetStatus(budget) {
  if (!budget || budget.remaining == null) return "unknown";
  if (budget.remaining < LINEAR_BUDGET_WARN_REMAINING) return "warn";
  return "pass";
}

/**
 * Identity of the process that issued a Linear request. `caller` alone names
 * the module (there are only two), which cannot separate serve from a worker
 * from a CLI invocation on the same box — and separating them is the entire
 * point of this log. The entry-point basename, pid and declared role do.
 */
function linearProcessIdentity() {
  return {
    process: path.basename(process.argv[1] ?? ""),
    pid: process.pid,
    role: process.env.FACTORY_ROLE ?? null,
  };
}

/**
 * Persist telemetry for one Linear response. It shares the budget snapshot so
 * the logged delta is the exact change the existing rate-limit guard observes.
 */
export function recordLinearResponse(
  res,
  context = {},
  // `Date` as a bare default would be called as `Date()`, whose string form
  // has no milliseconds; a thunk keeps the entry at full resolution.
  { now = () => new Date() } = {},
) {
  try {
    const parsed = parseRateLimitHeaders(res?.headers);
    const prior = loadLinearBudget() ?? {};
    const rateLimited =
      res?.status === 429 ||
      (res?.status === 400 && parsed?.remaining === 0) ||
      parsed?.remaining === 0;
    const remaining =
      parsed?.remaining ?? (rateLimited ? 0 : (prior.remaining ?? null));
    if (parsed || res?.status === 400 || res?.status === 429) {
      saveLinearBudget({
        remaining,
        limit: parsed?.limit ?? prior.limit ?? LINEAR_REQUESTS_LIMIT,
        resetAt: parsed?.resetAt ?? prior.resetAt ?? null,
        rateLimited,
        status: res?.status ?? null,
      });
    }
    appendLinearRequestLog({
      timestamp: new Date(now()).toISOString(),
      caller: context.caller ?? "fetch",
      ...linearProcessIdentity(),
      ticket: context.ticket ?? null,
      status: Number.isInteger(res?.status) ? res.status : null,
      rateLimit: linearRateLimitLogHeaders(res?.headers),
      budgetDelta:
        Number.isFinite(parsed?.remaining) && Number.isFinite(prior.remaining)
          ? remaining - prior.remaining
          : null,
    });
  } catch {
    // Response instrumentation is strictly fail-open.
  }
}

/** Aggregate a recent request log window by caller without touching Linear. */
export function summarizeLinearRequests({
  dir = linearRequestLogDir(),
  minutes = 60,
  now = Date.now(),
} = {}) {
  const cutoff = now - Math.max(0, Number(minutes) || 0) * 60_000;
  const rows = new Map();
  for (let i = LINEAR_REQUEST_LOG_ROTATIONS; i >= 0; i -= 1) {
    const file = path.join(
      dir,
      i === 0 ? LINEAR_REQUEST_LOG_FILE : `${LINEAR_REQUEST_LOG_FILE}.${i}`,
    );
    let text;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    for (const line of text.split("\n")) {
      try {
        const entry = JSON.parse(line);
        const timestamp = Date.parse(entry.timestamp);
        if (!Number.isFinite(timestamp) || timestamp < cutoff) continue;
        const caller = String(entry.caller ?? "unknown");
        // Rows are keyed on caller AND process: one module is reached from
        // serve, workers and the CLI at once, and "who is spending the
        // budget" is only answerable when those stay apart.
        const proc = String(entry.process ?? "");
        const key = `${caller}\u0000${proc}`;
        const row = rows.get(key) ?? {
          caller,
          process: proc,
          requests: 0,
          failures: 0,
          latestRemaining: null,
          budgetDelta: 0,
        };
        row.requests += 1;
        if (Number(entry.status) >= 400) row.failures += 1;
        if (Number.isFinite(entry.rateLimit?.requestsRemaining))
          row.latestRemaining = entry.rateLimit.requestsRemaining;
        if (Number.isFinite(entry.budgetDelta))
          row.budgetDelta += entry.budgetDelta;
        rows.set(key, row);
      } catch {
        // A partial append or manually edited telemetry line is ignorable.
      }
    }
  }
  return [...rows.values()].sort(
    (a, b) =>
      a.caller.localeCompare(b.caller) || a.process.localeCompare(b.process),
  );
}

function formatLinearRequestSummary(rows, minutes) {
  if (!rows.length)
    return `No Linear requests recorded in the last ${minutes}m`;
  const lines = [`Linear requests in the last ${minutes}m:`];
  for (const row of rows)
    lines.push(
      `${row.caller}${row.process ? ` (${row.process})` : ""}: ` +
        `${row.requests} request(s), ${row.failures} failure(s), ` +
        `budget delta ${row.budgetDelta}, remaining ${row.latestRemaining ?? "unknown"}`,
    );
  return lines.join("\n");
}

let fetchHookInstalled = false;

export function installLinearBudgetCapture() {
  if (fetchHookInstalled) return;
  // `bind` does not carry own properties across, so the marker is read here.
  const wasOfflineGuarded = Boolean(
    globalThis.fetch?.__factoryLinearOfflineGuard,
  );
  const originalFetch = globalThis.fetch.bind(globalThis);
  fetchHookInstalled = true;
  globalThis.fetch = async function linearBudgetFetch(input, init) {
    const url = String(input?.url ?? input);
    assertLinearNetworkAllowed(url);
    try {
      const res = await originalFetch(input, init);
      if (url.includes(LINEAR_API_HOST))
        recordLinearResponse(res, init?.[LINEAR_TELEMETRY]);
      return res;
    } catch (error) {
      if (url.includes(LINEAR_API_HOST))
        recordLinearResponse(null, init?.[LINEAR_TELEMETRY]);
      throw error;
    }
  };
  // The capture hook delegates to whatever `fetch` it wrapped, so a test
  // process's offline guard stays in the chain — carry its marker forward so
  // the guard is still recognised as installed rather than reinstalled on top.
  if (wasOfflineGuarded) globalThis.fetch.__factoryLinearOfflineGuard = true;
}

/**
 * Raised instead of falling through to the tracked example configuration.
 *
 * `config/repos.yaml` is instance-local routing state: examples name a
 * different control plane by design. A runner checkout without that file must
 * therefore not turn a GitHub ticket into a Linear lookup merely because the
 * fallback is syntactically valid (GH-975).
 */
export class InstanceConfigMissingError extends Error {
  constructor(root) {
    super(
      `instance_config_missing: ${path.join(root, "config", "repos.yaml")} is required for this checkout (${root})`,
    );
    this.code = "instance_config_missing";
  }
}

/**
 * Resolve the operator checkout which owns the instance-local control-plane
 * configuration. `FACTORY_REPOS_ROOT` remains the explicit test/operator
 * override; dispatched agents otherwise receive `FACTORY_ROOT` from their
 * launching worker. Never use the executing agent's cwd for this decision.
 */
export function instanceConfigRoot({
  env = process.env,
  checkoutRoot = path.resolve(import.meta.dir, ".."),
} = {}) {
  const root = path.resolve(
    env.FACTORY_REPOS_ROOT || env.FACTORY_ROOT || checkoutRoot,
  );
  if (!existsSync(path.join(root, "config", "repos.yaml"))) {
    throw new InstanceConfigMissingError(root);
  }
  return root;
}

/**
 * Which `config/repos.yaml` entry this invocation is about (WM-1007), or null
 * when nothing identifies one.
 *
 * `--repo` wins. Otherwise match cwd, which must consider **both** the repo's
 * checkout and its `worktree_root`: every dispatched agent runs from
 * `<worktree_root>/<TICKET>`, not from `path`, so matching `path` alone would
 * resolve to null in the one case that matters most and silently fall back to
 * the workspace-wide control plane.
 *
 * Longest prefix wins, so a repo checked out inside another repo's tree
 * resolves to the inner one.
 */
export function resolveRepoName({
  cwd = process.cwd(),
  repos,
  repoFlag = flag("repo"),
} = {}) {
  const registry = repos ?? getRepos();
  const explicit = repoFlag;
  if (explicit) {
    if (!registry.has(explicit)) {
      throw new Error(
        `unknown --repo ${JSON.stringify(explicit)} — known: ${[...registry.keys()].join(", ") || "(none)"}`,
      );
    }
    return explicit;
  }
  const here = path.resolve(cwd);
  const under = (dir) =>
    dir &&
    (here === dir || here.startsWith(dir.endsWith("/") ? dir : `${dir}/`));
  let best = null;
  for (const repo of registry.values()) {
    for (const dir of [repo.path, repo.worktreeRoot]) {
      if (!under(dir)) continue;
      if (!best || dir.length > best.length)
        best = { name: repo.name, length: dir.length };
    }
  }
  return best?.name ?? null;
}

/**
 * When cwd identifies no repo (dispatched agents run from ephemeral runtime
 * workspaces under ~/.factory, matching neither `path` nor `worktree_root` —
 * GH-975), the ticket identifier itself still can: `owner/repo#N` or a
 * configured `repo-name#N` names the GitHub repo. Without this, a workspace-
 * run claim silently falls back to the workspace-wide default plane and
 * misreads or misses the ticket entirely.
 */
export function resolveRepoNameFromTicket(ticketArg, repos) {
  const registry = repos ?? getRepos();
  const ref = configuredGithubTicketRef(ticketArg, registry);
  return ref?.repo.name ?? null;
}

function configuredGithubTicketRef(ticketArg, registry) {
  if (typeof ticketArg !== "string") return null;
  const full = ticketArg.match(/^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#([0-9]+)$/);
  const short = ticketArg.match(/^([A-Za-z0-9_.-]+)#([0-9]+)$/);
  if (!full && !short) return null;
  const [, rawName, number] = full ?? short;
  const name = rawName.toLowerCase();
  for (const repo of registry.values()) {
    const matches = full
      ? typeof repo.github === "string" && repo.github.toLowerCase() === name
      : typeof repo.name === "string" && repo.name.toLowerCase() === name;
    if (matches) return { repo, identifier: `${repo.github}#${number}` };
  }
  return null;
}

/** GitHub shorthand (`GH-2426`, case-insensitive) for the current GitHub repo. */
const GH_SHORTHAND = /^GH-(\d+)$/i;

/** A Linear issue key: team prefix, dash, number (`CLNT-616`, `WM-1007`). */
const LINEAR_KEY = /^[A-Z][A-Z0-9]*-\d+$/;

/** True when `ticketArg` looks like a Linear issue key (and not `GH-<N>`). */
export function isLinearIssueKey(ticketArg) {
  if (typeof ticketArg !== "string") return false;
  const trimmed = ticketArg.trim();
  return LINEAR_KEY.test(trimmed) && !GH_SHORTHAND.test(trimmed);
}

/** Extract `owner/repo` from a GitHub git remote URL, or null. */
export function parseGithubRemoteSlug(remoteUrl) {
  if (typeof remoteUrl !== "string") return null;
  const trimmed = remoteUrl.trim();
  const match =
    /^(?:https?:\/\/(?:[^/@]+@)?github\.com\/|ssh:\/\/(?:[^/@]+@)?github\.com\/|git@github\.com:)([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i.exec(
      trimmed,
    );
  return match ? match[1] : null;
}

function githubSlugFromGitRemote(cwd) {
  const proc = Bun.spawnSync({
    cmd: ["git", "remote", "get-url", "origin"],
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) return null;
  return parseGithubRemoteSlug(proc.stdout.toString());
}

/** Return the full GitHub slug, or reject a miss before fallback routing. */
export function normalizeTicketRef(
  ticketArg,
  repos,
  { cwd = process.cwd(), repoFlag = flag("repo"), gitOrigin } = {},
) {
  // Same registry `controlPlane()` binds to, so the ref that passes here is
  // the ref the adapter is built for.
  const registry = repos ?? getRepos(instanceConfigRoot());
  if (typeof ticketArg === "string") {
    const ghShort = GH_SHORTHAND.exec(ticketArg.trim());
    if (ghShort) {
      const number = ghShort[1];
      let slug = null;
      const repoName = resolveRepoName({ cwd, repos: registry, repoFlag });
      if (repoName) slug = registry.get(repoName)?.github ?? null;
      if (!slug) {
        slug =
          gitOrigin !== undefined
            ? parseGithubRemoteSlug(gitOrigin)
            : githubSlugFromGitRemote(cwd);
      }
      if (!slug) {
        const err = new Error(
          `cannot resolve ${JSON.stringify(ticketArg)}: not inside a configured GitHub repository and no GitHub git origin found; pass <owner>/<repo>#${number} or --repo <name>`,
        );
        err.exitCode = 2;
        throw err;
      }
      return `${slug}#${number}`;
    }
  }
  const ref = configuredGithubTicketRef(ticketArg, registry);
  if (ref) return ref.identifier;
  if (typeof ticketArg === "string" && /^[^#\s]+#[0-9]+$/.test(ticketArg)) {
    const err = new Error(
      `unrecognised ticket ref ${JSON.stringify(ticketArg)}: expected <owner>/<repo>#N or <repo-name>#N for a configured GitHub repo, or a Linear id like CLNT-616`,
    );
    err.exitCode = 2;
    throw err;
  }
  return ticketArg;
}

const FULL_GITHUB_REF = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#([0-9]+)$/;

/**
 * Resolve the control-plane target for a ticket verb.
 *
 * A Linear-shaped key (`OPS-164`, `CLNT-9693`, excluding `GH-<N>`) routes to
 * the Linear plane even when cwd is inside a GitHub-backed repository, unless
 * an explicit `--repo` forces that repository's plane. Conversely, an explicit
 * `owner/repo#N` ref (including resolved `GH-<N>` shorthand) routes to GitHub
 * even when `policy.yaml` or cwd defaults to Linear.
 */
export function resolveControlPlaneTarget({
  ticketArg,
  cwd = process.cwd(),
  repos,
  repoFlag = flag("repo"),
} = {}) {
  if (!repoFlag && isLinearIssueKey(ticketArg)) {
    return { kind: "linear", repoName: null };
  }
  let repoName = null;
  try {
    repoName = resolveRepoName({ cwd, repos, repoFlag });
  } catch (err) {
    // An explicit bad --repo is the operator's mistake; surface it.
    if (repoFlag) throw err;
  }
  if (!repoName) {
    try {
      repoName = resolveRepoNameFromTicket(ticketArg, repos);
    } catch {
      // registry unreadable — same fallback as before
    }
  }
  if (
    !repoFlag &&
    typeof ticketArg === "string" &&
    FULL_GITHUB_REF.test(ticketArg.trim())
  ) {
    const matched = repoName ? repos?.get?.(repoName) : null;
    if (!matched || matched.controlPlane !== "github") {
      let ticketRepoName = null;
      try {
        ticketRepoName = resolveRepoNameFromTicket(ticketArg, repos);
      } catch {
        // registry unreadable — fall through to bare GitHub plane
      }
      const ticketRepo = ticketRepoName ? repos?.get?.(ticketRepoName) : null;
      if (ticketRepo?.controlPlane === "github") {
        return { kind: null, repoName: ticketRepoName };
      }
      return { kind: "github", repoName: null };
    }
  }
  return { kind: null, repoName };
}

/**
 * Resolve the repository for `file`. Unlike ticket verbs, an explicit
 * `--from` is the only durable repository signal an agent running from an
 * ephemeral workspace has, so it takes precedence over cwd (after --repo).
 * A `--from` that names no configured GitHub repository (a Linear id such as
 * `CLNT-616`) is not a routing decision: it falls through to cwd exactly as
 * if it had not been given, so a Linear-sourced dispatch keeps its default
 * (`--team`) route instead of being refused.
 */
export function resolveRepoNameForFile({
  cwd = process.cwd(),
  repos,
  repoFlag = flag("repo"),
  fromFlag = flag("from"),
} = {}) {
  if (repoFlag) return resolveRepoName({ cwd, repos, repoFlag });
  return (
    (fromFlag ? resolveRepoNameFromTicket(fromFlag, repos) : null) ??
    resolveRepoName({ cwd, repos, repoFlag: undefined })
  );
}

/**
 * Resolve the control-plane target for `list` / `search`.
 *
 * Explicit `--repo` wins. Otherwise an explicit `--team` (when it doesn't
 * match a GitHub-backed cwd repo's team) or a Linear-shaped `--parent` key
 * routes to Linear even from a GitHub-backed repo checkout, matching `file`.
 */
export function resolveControlPlaneForList({
  cwd = process.cwd(),
  repos,
  repoFlag = flag("repo"),
  team = flag("team"),
  parent = flag("parent"),
} = {}) {
  if (repoFlag) {
    const repoName = resolveRepoName({ cwd, repos, repoFlag });
    return { kind: null, repoName };
  }
  const cwdRepoName = resolveRepoName({ cwd, repos, repoFlag: undefined });
  if (team) {
    const cwdRepo = cwdRepoName ? repos?.get?.(cwdRepoName) : null;
    const matchesGithubTeam =
      cwdRepo?.controlPlane === "github" &&
      typeof cwdRepo.team === "string" &&
      cwdRepo.team.toUpperCase() === String(team).toUpperCase();
    if (!matchesGithubTeam) {
      return { kind: "linear", repoName: null };
    }
  }
  if (parent && isLinearIssueKey(parent)) {
    return { kind: "linear", repoName: null };
  }
  return { kind: null, repoName: cwdRepoName };
}

const warnedMismatches = new Set();

/**
 * Warn when a Linear issue key is used from inside a repository configured
 * with `control_plane: github` (without an explicit `--repo` override).
 * Returns the warning text or `null`.
 */
export function controlPlaneMismatchWarning({
  ticketArg,
  cwd = process.cwd(),
  repos,
  repoFlag = flag("repo"),
} = {}) {
  if (repoFlag || !isLinearIssueKey(ticketArg)) return null;
  let cwdRepoName;
  try {
    cwdRepoName = resolveRepoName({ cwd, repos, repoFlag: undefined });
  } catch {
    return null;
  }
  const cwdRepo = cwdRepoName ? repos?.get?.(cwdRepoName) : null;
  if (cwdRepo?.controlPlane !== "github") return null;
  const key = String(ticketArg).trim();
  return (
    `warning: ${key} is a Linear key, but repo "${cwdRepo.name}" uses control_plane: github ` +
    `(PR "Fixes ${key}" will not auto-close on GitHub and queue visibility is split).`
  );
}

function controlPlane(
  ticketArg = positional[0],
  {
    forFile = false,
    forList = false,
    team = flag("team"),
    parent = flag("parent"),
  } = {},
) {
  // All ticket verbs act on instance-local state. Resolve this before looking
  // at cwd or the identifier so a missing runner config is an explicit refusal
  // rather than a silent default-plane lookup.
  const root = instanceConfigRoot();
  const repos = getRepos(root);
  // Absent a resolvable repo, fall back to the workspace default exactly as
  // before — a CLI run from /tmp must still work.
  if (forFile) {
    const repoFlag = flag("repo");
    const fromFlag = flag("from");
    const fromRepo = fromFlag
      ? resolveRepoNameFromTicket(fromFlag, repos)
      : null;
    const repoName = resolveRepoNameForFile({ repos, repoFlag, fromFlag });
    if (team && !repoFlag && !fromRepo) {
      const cwdRepo = repoName ? repos.get(repoName) : null;
      const matchesGithubTeam =
        cwdRepo?.controlPlane === "github" &&
        typeof cwdRepo.team === "string" &&
        cwdRepo.team.toUpperCase() === String(team).toUpperCase();
      if (!matchesGithubTeam) {
        return loadControlPlane({ root, kind: "linear" });
      }
    }
    if (repoName) return loadControlPlane({ root, repoName });
    // An explicit --team is the Linear route and needs no repository; refuse
    // only when nothing at all says where the finding belongs.
    if (team) return loadControlPlane({ root, kind: "linear" });
    throw new Error(
      "file cannot resolve a control plane outside a configured repository; pass --repo <name> or --from <owner/repo#N> (or --team <KEY> for a Linear team)",
    );
  }
  if (forList) {
    const { kind, repoName } = resolveControlPlaneForList({
      repos,
      repoFlag: flag("repo"),
      team,
      parent,
    });
    if (kind) return loadControlPlane({ root, kind });
    return loadControlPlane(repoName ? { root, repoName } : { root });
  }
  const { kind, repoName } = resolveControlPlaneTarget({ ticketArg, repos });
  const mismatch = controlPlaneMismatchWarning({
    ticketArg,
    repos,
    repoFlag: flag("repo"),
  });
  if (mismatch && !warnedMismatches.has(mismatch)) {
    warnedMismatches.add(mismatch);
    process.stderr.write(`${mismatch}\n`);
  }
  if (kind) return loadControlPlane({ root, kind });
  return loadControlPlane(repoName ? { root, repoName } : { root });
}

/** Normalized JSON summary shape for `factory ticket list --json`. */
export function summarizeTicketForList(ticket) {
  const labels = Array.isArray(ticket.labels)
    ? ticket.labels.map((l) => (typeof l === "string" ? l : l.name))
    : (ticket.labels?.nodes ?? []).map((l) => l.name);
  return {
    identifier: ticket.identifier,
    title: ticket.title,
    state: ticket.state?.name ?? null,
    labels,
    assignee: ticket.assignee?.name ?? null,
    priority: ticket.priority ?? null,
    url: ticket.url ?? "",
  };
}

/** One-line-per-ticket human rendering for `factory ticket list`. */
export function formatTicketListLine(ticket) {
  const item = summarizeTicketForList(ticket);
  const state = item.state ?? "?";
  const labelsPart = item.labels.length ? `  (${item.labels.join(", ")})` : "";
  return `${item.identifier}  [${state}]${labelsPart}  ${item.title}`;
}

export function formatTicketList(tickets) {
  if (!tickets.length) return "no matching tickets";
  return tickets.map(formatTicketListLine).join("\n");
}

/** Validate and clamp `--limit <N>` for `list` (default 50, max 250). */
export function parseListLimit(
  rawLimit,
  { defaultLimit = 50, maxLimit = 250 } = {},
) {
  if (rawLimit === null || rawLimit === undefined) return defaultLimit;
  const trimmed = String(rawLimit).trim();
  if (!/^[1-9]\d*$/.test(trimmed)) {
    const err = new Error(
      `invalid --limit ${JSON.stringify(rawLimit)}: expected a positive integer (1-${maxLimit})`,
    );
    err.exitCode = 2;
    throw err;
  }
  return Math.min(Number(trimmed), maxLimit);
}

/** Read markdown body from a file path or `-` (stdin) for `file --body-file`. */
export function readBodyFile(filePath, { readFile = readFileSync } = {}) {
  if (typeof filePath !== "string" || !filePath.trim()) {
    const err = new Error("--body-file requires a file path (or - for stdin)");
    err.exitCode = 2;
    throw err;
  }
  const target = filePath.trim();
  try {
    return target === "-" ? readFile(0, "utf8") : readFile(target, "utf8");
  } catch (cause) {
    const err = new Error(
      `cannot read --body-file ${JSON.stringify(target)}: ${cause?.message ?? cause}`,
    );
    err.exitCode = 2;
    throw err;
  }
}

/** Compact ticket rendering — the fields the protocol actually acts on. */
export function formatTicket(i) {
  const labels = Array.isArray(i.labels)
    ? i.labels.map((l) => l.name)
    : (i.labels?.nodes ?? []).map((l) => l.name);
  const lines = [
    `${i.identifier}  ${i.title}`,
    `  state     ${i.state?.name ?? "?"}`,
    `  assignee  ${i.assignee?.name ?? "(unassigned)"}`,
    `  labels    ${labels.join(" ") || "(none)"}`,
    `  url       ${i.url ?? ""}`,
  ];
  if (i.description) lines.push("", i.description);
  return lines.join("\n");
}

/** Compact comment rendering — author, timestamp, and body. */
export function formatComment(c) {
  const author = c.user?.name ?? "(unknown)";
  const when = c.createdAt ?? "";
  const header = when ? `${author}  ${when}` : author;
  return `${header}\n${c.body ?? ""}`;
}

export function formatComments(nodesOrIssue) {
  const nodes = Array.isArray(nodesOrIssue)
    ? nodesOrIssue
    : (nodesOrIssue?.comments?.nodes ?? []);
  if (!nodes.length) return "(no comments)";
  return nodes.map(formatComment).join("\n\n---\n\n");
}

let REPOS;
const PATH_REQUIREMENTS_CACHE = new Map();

function getRepos(root = instanceConfigRoot()) {
  if (!REPOS) REPOS = loadRepos({ root });
  return REPOS;
}

export function __resetLinearReposCache() {
  REPOS = undefined;
  PATH_REQUIREMENTS_CACHE.clear();
}

function repoForIssue(issue) {
  const repoTeam = issue?.team?.key;
  const repoProject = issue?.project?.name;
  if (!repoTeam || !repoProject) return null;
  for (const repo of getRepos().values()) {
    if (repo.team === repoTeam && repo.project === repoProject) return repo;
  }
  return null;
}

export function closureCheckMessages(issue) {
  const repo = repoForIssue(issue);
  if (!repo?.ownedPathsPolicy) return [];
  const key = `${repo.name}::${repo.ownedPathsPolicy.pinManifests?.join(",") || ""}`;
  if (!PATH_REQUIREMENTS_CACHE.has(key)) {
    const requirements = repo.ownedPathsPolicy.pinManifests?.length
      ? readPinManifestRequirements(
          repo.path,
          repo.ownedPathsPolicy.pinManifests,
        )
      : [];
    PATH_REQUIREMENTS_CACHE.set(key, requirements);
  }
  const requirements = PATH_REQUIREMENTS_CACHE.get(key);
  const gaps = ownedPathsClosureGaps({
    ownedPaths: parseOwnedPaths(issue.description ?? ""),
    ownedPathsPolicy: repo.ownedPathsPolicy,
    pinManifestRequirements: requirements,
  });
  return formatOwnedPathClosureGaps(gaps);
}

/**
 * Validate verification readiness before adding `ai:agent-ready`, using the
 * exact same parser/contract as `label-guard.mjs` and dispatch/handoff.
 */
export function verificationCheckMessages(issue) {
  const spec = parseVerificationSpec(issue?.description ?? "");
  return spec.ok ? [] : [spec.diagnostic];
}

const GIT_SHA_PATTERN = /^[0-9a-f]{7,40}$/i;

function normalizeGitSha(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return GIT_SHA_PATTERN.test(trimmed) ? trimmed.toLowerCase() : null;
}

function parsePrRef(raw) {
  if (raw == null) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;
  const bare = /^#?([1-9]\d*)$/.exec(trimmed);
  if (bare) return { number: Number(bare[1]), repo: null };
  const slugged = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#([1-9]\d*)$/.exec(
    trimmed,
  );
  if (slugged) return { number: Number(slugged[2]), repo: slugged[1] };
  const url =
    /^https?:\/\/[^/]+\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/([1-9]\d*)(?:[/?#].*)?$/i.exec(
      trimmed,
    );
  if (url) return { number: Number(url[2]), repo: url[1] };
  const pathOnly = /^\/?pull\/([1-9]\d*)(?:[/?#].*)?$/i.exec(trimmed);
  if (pathOnly) return { number: Number(pathOnly[1]), repo: null };
  return null;
}

function githubRepoFromUrl(url) {
  if (typeof url !== "string") return null;
  const match =
    /^https?:\/\/[^/]+\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/\d+/i.exec(
      url.trim(),
    );
  return match ? match[1] : null;
}

function resolvePrForgeContext({ repoOpt, parsedRepo, ticketKey }) {
  let forgeRoot = null;
  let repos = null;
  try {
    const root = instanceConfigRoot();
    if (
      existsSync(path.join(root, "config", "policy.yaml")) ||
      existsSync(path.join(root, "config", "policy.example.yaml"))
    ) {
      forgeRoot = root;
    }
    repos = getRepos(root);
  } catch {
    // Allow synthetic callers/tests without instance config to fall back to cwd.
  }

  let forgeRepo = parsedRepo || null;
  if (!forgeRepo && repoOpt) {
    if (repoOpt.includes("/")) {
      forgeRepo = repoOpt;
    } else if (repos) {
      const resolvedName = resolveRepoName({ repos, repoFlag: repoOpt });
      forgeRepo = repos.get(resolvedName)?.github ?? repoOpt;
    } else {
      forgeRepo = repoOpt;
    }
  } else if (!forgeRepo && repos) {
    const resolvedName =
      resolveRepoNameFromTicket(ticketKey, repos) ??
      resolveRepoName({ cwd: process.cwd(), repos, repoFlag: null });
    forgeRepo = resolvedName ? (repos.get(resolvedName)?.github ?? null) : null;
  }

  return { forgeRoot, forgeRepo };
}

/**
 * Validate write-read-verify metadata when transitioning a ticket to Done.
 * Returns an empty array when neither `--merge-sha` nor `--pr` was provided
 * so legacy callers remain backwards compatible.
 */
export function doneCheckMessages({
  mergeSha = null,
  pr = null,
  prInfo = null,
  prError = null,
} = {}) {
  if (mergeSha === null && pr === null) return [];
  const errors = [];

  let validMergeSha = null;
  if (mergeSha !== null) {
    validMergeSha = normalizeGitSha(mergeSha);
    if (!validMergeSha) {
      errors.push(
        `invalid --merge-sha ${JSON.stringify(mergeSha)}: expected a 7-40 character hexadecimal git commit SHA`,
      );
    }
  }

  if (pr !== null) {
    if (prError) {
      const detail =
        prError instanceof Error ? prError.message : String(prError);
      errors.push(`could not inspect PR ${pr}: ${detail}`);
    } else if (!prInfo || typeof prInfo !== "object") {
      errors.push(`could not inspect PR ${pr}: missing PR metadata`);
    } else {
      const state = String(prInfo.state ?? "").toUpperCase();
      if (state !== "MERGED") {
        errors.push(
          `PR ${pr} is ${state || "UNKNOWN"}, expected MERGED before transitioning to Done`,
        );
      }
      const rawPrMergeSha =
        prInfo.mergeCommitOid ??
        prInfo.mergeCommit?.oid ??
        prInfo.merge_commit_sha ??
        null;
      const validPrMergeSha = normalizeGitSha(rawPrMergeSha);
      if (state === "MERGED" && !validPrMergeSha) {
        errors.push(`merged PR ${pr} is missing a valid merge commit SHA`);
      }
      if (validMergeSha && validPrMergeSha) {
        const matches =
          validPrMergeSha === validMergeSha ||
          validPrMergeSha.startsWith(validMergeSha) ||
          validMergeSha.startsWith(validPrMergeSha);
        if (!matches) {
          errors.push(
            `--merge-sha ${mergeSha.trim()} does not match PR ${pr} merge commit SHA ${rawPrMergeSha.trim()}`,
          );
        }
      }
    }
  }

  return errors;
}

/**
 * Build the tracker-native escape-hatch mutation for `detail --replace`.
 *
 * The replacement stays in the ticket CLI's declared surface while adapters
 * grow a first-class replacement verb (see #1666). The control plane's own
 * `kind` decides the tracker; without one, a Linear key shape (`CLNT-616`)
 * selects Linear and everything else — `owner/repo#N`, `#N`, bare `N`, all of
 * which the GitHub adapter accepts — selects GitHub.
 */
export function descriptionReplacementRequest(
  identifier,
  id,
  description,
  { kind } = {},
) {
  const linear =
    kind === "linear" ||
    (kind == null && LINEAR_KEY.test(String(identifier).trim()));
  if (linear) {
    return {
      query:
        "mutation($id:String!,$description:String!){issueUpdate(id:$id,input:{description:$description}){success}}",
      variables: { id, description },
      resultAt: ["issueUpdate", "success"],
    };
  }
  return {
    query:
      "mutation($id:ID!,$body:String!){updateIssue(input:{id:$id,body:$body}){issue{id}}}",
    variables: { id, body: description },
    resultAt: ["updateIssue", "issue", "id"],
  };
}

/**
 * Did the replacement mutation take? The tail of `resultAt` is either a
 * boolean (`success`) or an id; both must be truthy — `success: false` is a
 * failure, not "a value came back".
 */
export function replacementSucceeded(result, resultAt) {
  const payload = result?.data ?? result;
  return Boolean(resultAt.reduce((value, key) => value?.[key], payload));
}

const teamOf = (key) => String(key).split("-")[0];

// ------------------------------------------------------------------ verbs ---
const VALUE_FLAGS = new Set([
  "add",
  "agent",
  "area",
  "assignee",
  "body",
  "body-file",
  "comment",
  "dedupe-key",
  "from",
  "label",
  "limit",
  "merge-sha",
  "model",
  "minutes",
  "parent",
  "pr",
  "priority",
  "project",
  "query",
  "remove",
  "repo",
  "source",
  "state",
  "team",
  "title",
  "type",
  "var",
]);

const SHORT_VALUE_FLAGS = new Set(["b"]);
const SHORT_BOOL_FLAGS = new Set(["h"]);

const BODY_VERBS = new Set(["answer", "comment", "detail"]);

/**
 * Return command arguments that are not flags or values consumed by flags.
 *
 * `--` is the conventional end-of-options marker. A leading markdown rule is
 * also accepted directly for the verbs whose second positional argument is
 * markdown; arbitrary leading `--` text must use the marker so unknown flags
 * remain flags rather than silently becoming bodies.
 */
export function parsePositionalArgs(argv) {
  const positional = [];
  let optionsEnded = false;
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    if (optionsEnded) {
      positional.push(arg);
      continue;
    }
    if (arg === "--") {
      optionsEnded = true;
      continue;
    }
    if (arg.startsWith("--")) {
      if (
        BODY_VERBS.has(argv[0]) &&
        positional.length === 1 &&
        arg.startsWith("---")
      ) {
        positional.push(arg);
        continue;
      }
      if (VALUE_FLAGS.has(arg.slice(2))) i += 1;
      continue;
    }
    if (arg.startsWith("-") && arg.length === 2) {
      const shortName = arg.slice(1);
      if (SHORT_VALUE_FLAGS.has(shortName)) {
        i += 1;
        continue;
      }
      if (SHORT_BOOL_FLAGS.has(shortName)) continue;
    }
    positional.push(arg);
  }
  return positional;
}

function optionTokens(args) {
  const end = args.indexOf("--");
  return end === -1 ? args : args.slice(0, end);
}

const argv = process.argv.slice(2);
const optArgv = optionTokens(argv);
const verb = argv[0];
const positional = parsePositionalArgs(argv);
const flag = (name, dflt = null) => {
  const i = optArgv.indexOf(`--${name}`);
  return i === -1 ? dflt : (optArgv[i + 1] ?? dflt);
};
const shortFlag = (ch, dflt = null) => {
  const i = optArgv.indexOf(`-${ch}`);
  return i === -1 ? dflt : (optArgv[i + 1] ?? dflt);
};
const flagAll = (name) =>
  optArgv
    .flatMap((a, i) => (a === `--${name}` ? [optArgv[i + 1]] : []))
    .filter(Boolean);
const has = (name) => optArgv.includes(`--${name}`);
export function hasHelpFlag(args = argv) {
  const tokens = optionTokens(args);
  for (let i = 1; i < tokens.length; i += 1) {
    const arg = tokens[i];
    if (arg === "--help" || arg === "-h") return true;
    if (arg.startsWith("--")) {
      if (VALUE_FLAGS.has(arg.slice(2))) i += 1;
      continue;
    }
    if (arg.startsWith("-") && arg.length === 2) {
      if (SHORT_VALUE_FLAGS.has(arg.slice(1))) i += 1;
    }
  }
  return false;
}
const JSON_OUT = has("json");
const out = (obj, text) =>
  console.log(JSON_OUT ? JSON.stringify(obj, null, 2) : text);

const VERB_ALIASES = {
  show: "get",
  view: "get",
  create: "file",
  label: "labels",
  search: "list",
};

const VERB_HELP = {
  get: {
    aliases: ["show", "view"],
    summary: "Show ticket state, assignee, labels, URL, and description",
    usage: "factory ticket get <ISSUE-ID> [--repo <name>] [--json]",
    flags: [
      "--repo <name>   Force a configured repository's control plane",
      "--json          Print raw JSON output",
    ],
    examples: [
      "factory ticket get CLNT-616",
      "factory ticket get GH-2426",
      "factory ticket show watt-mind/factory#2426",
    ],
  },
  comments: {
    summary: "List comments on a ticket",
    usage: "factory ticket comments <ISSUE-ID> [--repo <name>] [--json]",
    flags: [
      "--repo <name>   Force a configured repository's control plane",
      "--json          Print raw JSON output",
    ],
    examples: [
      "factory ticket comments CLNT-616",
      "factory ticket comments GH-2426",
    ],
  },
  claim: {
    summary: "Claim a ticket (In Progress, assign, swap claim labels)",
    usage:
      "factory ticket claim <ISSUE-ID> [--agent <claude|codex|gemini|antigravity|agy|cursor|pi>] [--model <model>] [--repo <name>] [--json]",
    flags: [
      "--agent <name>  Agent harness label (default: claude)",
      "--model <id>    Optional exact model ID recorded as claim attribution comment",
      "--repo <name>   Force a configured repository's control plane",
      "--json          Print raw JSON output",
    ],
    examples: [
      "factory ticket claim CLNT-616 --agent claude --model claude-opus-4-6",
      "factory ticket claim CLNT-9354 --agent antigravity --model gemini-4-neon",
      "factory ticket claim GH-2426",
    ],
  },
  unclaim: {
    summary: "Release a claimed ticket back to Todo",
    usage: "factory ticket unclaim <ISSUE-ID> [--repo <name>] [--json]",
    flags: [
      "--repo <name>   Force a configured repository's control plane",
      "--json          Print raw JSON output",
    ],
    examples: ["factory ticket unclaim CLNT-616"],
  },
  comment: {
    summary: "Post a comment on a ticket",
    usage:
      'factory ticket comment <ISSUE-ID> [--body|-b "<text>" | [--] "<text>"]',
    flags: [
      '--body, -b "<text>"  Comment body (alternative to positional text)',
      "--repo <name>        Force a configured repository's control plane",
      "--json               Print raw JSON output",
    ],
    examples: [
      'factory ticket comment CLNT-616 "verified: 42 tests pass"',
      'factory ticket comment GH-2426 -b "PR opened"',
      'factory ticket comment OPS-164 --body "Investigating"',
    ],
  },
  triage: {
    summary: "Move a ticket to Triage and post a rationale comment",
    usage: 'factory ticket triage <ISSUE-ID> --comment "<text>"',
    flags: [
      '--comment "<text>"  Required rationale comment',
      "--repo <name>       Force a configured repository's control plane",
      "--json              Print raw JSON output",
    ],
    examples: [
      'factory ticket triage CLNT-616 --comment "Owned Paths need revision"',
    ],
  },
  answer: {
    summary:
      "Answer a Blocked ticket (moves Blocked -> Todo) and post a comment",
    usage: 'factory ticket answer <ISSUE-ID> [--] "<text>"',
    flags: [
      "--repo <name>   Force a configured repository's control plane",
      "--json          Print raw JSON output",
    ],
    examples: ['factory ticket answer CLNT-616 "Use the existing token cache"'],
  },
  detail: {
    summary: "Append or replace Markdown in a ticket description",
    usage: 'factory ticket detail <ISSUE-ID> [--replace] [--] "<markdown>"',
    flags: [
      "--replace       Replace the entire description instead of appending",
      "--repo <name>   Force a configured repository's control plane",
      "--json          Print raw JSON output",
    ],
    examples: [
      'factory ticket detail CLNT-616 -- "## Acceptance criteria\\n- [ ] ..."',
      'factory ticket detail GH-2426 --replace -- "## Owned Paths\\n- tools/ticket.mjs"',
    ],
  },
  labels: {
    aliases: ["label"],
    summary: "Read or update labels on a ticket",
    usage:
      "factory ticket labels <ISSUE-ID> [--add <label>]... [--remove <label>]...",
    flags: [
      "--add <label>     Add a label (repeatable)",
      "--remove <label>  Remove a label (repeatable)",
      "--repo <name>     Force a configured repository's control plane",
      "--json            Print raw JSON output",
    ],
    examples: [
      "factory ticket labels CLNT-616",
      "factory ticket labels CLNT-616 --add ai:needs-review --remove ai:in-progress",
    ],
  },
  state: {
    summary: "Transition ticket state and/or update labels",
    usage:
      'factory ticket state <ISSUE-ID> ["<State>"] [--add <label>] [--remove <label>] [--unassign] [--comment "<text>"] [--pr <ref>] [--merge-sha <sha>]',
    flags: [
      "--add <label>       Add a label (repeatable)",
      "--remove <label>    Remove a label (repeatable)",
      "--unassign          Clear the ticket assignee",
      '--comment "<text>"  Post a comment after the transition succeeds',
      "--pr <ref>          PR number, #N, or URL (Done transitions only)",
      "--merge-sha <sha>   Merged commit SHA (Done transitions only)",
      "--repo <name>       Force a configured repository's control plane",
      "--json              Print raw JSON output",
    ],
    examples: [
      'factory ticket state CLNT-616 "In Review" --add ai:needs-review',
      "factory ticket state GH-2426 Done --pr 2450 --merge-sha abcdef1",
    ],
  },
  file: {
    aliases: ["create"],
    summary: "File a new ticket in Triage (or Todo with --todo / --state)",
    usage:
      'factory ticket file --title "<title>" [--team <KEY>] [--repo <name>] [--from <ref>] [--body "<md>" | --body-file <path>] [--state "<name>" | --todo] [--assignee <name|self>] [--type <type>] [--area <area>] [--source <src>] [--label <label>] [--project <name>] [--parent <ISSUE-ID>] [--priority <0-4>] [--dedupe-key "<key>"]',
    flags: [
      '--title "<title>"       Required issue title',
      "--team <KEY>            Linear team key (required on Linear)",
      "--repo <name>           Target repository from config/repos.yaml",
      "--from <ref>            Source ticket ref (e.g. owner/repo#123)",
      '--body "<md>"           Issue description markdown (mutually exclusive with --body-file)',
      "--body-file <path>      Read description markdown from file (or - for stdin)",
      '--state "<name>"        Target workflow state (mutually exclusive with --todo)',
      "--todo                  Create in Todo with ai:agent-ready instead of Triage",
      "--assignee <name|self>  Assign ticket on creation (self/@me resolves to viewer)",
      "--type <type>           Adds type:<type> label (bug, feature, maintenance, ...)",
      "--area <area>           Adds area:<area> label (repeatable)",
      "--source <src>          Adds source:<src> label (default: agent)",
      "--label <label>         Additional label (repeatable)",
      "--project <name>        Linear project name (or UUID)",
      "--parent <ISSUE-ID>     Linear parent issue ID for sub-issues",
      "--priority <0-4>        Linear priority (0=none, 1=urgent, 2=high, 3=medium, 4=low)",
      '--dedupe-key "<key>"    Idempotency key to reuse a matching open issue',
      "--json                  Print raw JSON output",
    ],
    examples: [
      'factory ticket file --team OPS --title "Fix cron" --type bug --project Ops --priority 2',
      'factory ticket create --team WM --title "Sub-task" --parent WM-100 --state "In Progress" --assignee self --body-file spec.md',
      'factory ticket file --from watt-mind/factory#123 --title "Follow-up" --type maintenance',
    ],
  },
  list: {
    aliases: ["search"],
    summary: "List or search tickets across Linear or GitHub with filters",
    usage:
      'factory ticket list [query] [--team <KEY>] [--project <name>] [--parent <ISSUE-ID>] [--state "<name>" | --open | --all-states] [--label <name>]... [--assignee <name|self>] [--query "<text>"] [--limit <N>] [--repo <name>] [--json]',
    flags: [
      "--team <KEY>            Linear team key (routes to Linear unless --repo is set)",
      "--project <name>        Filter by project name",
      "--parent <ISSUE-ID>     Filter by parent issue ID (Linear sub-issues)",
      '--state "<name>"        Exact state filter (e.g. "In Progress", "Todo", "Done", "open", "closed")',
      "--open                  Open tickets only (default when neither --state nor --all-states is set)",
      "--all-states            Include completed, canceled, and closed tickets",
      "--label <name>          Require label (repeatable)",
      "--assignee <name|self>  Filter by assignee (self/@me resolves to viewer)",
      '--query "<text>"        Case-insensitive substring match on title/description',
      "--limit <N>             Max tickets to return (default: 50, max: 250)",
      "--repo <name>           Force a configured repository's control plane",
      "--json                  Print normalized JSON array",
    ],
    examples: [
      "factory ticket list --team CLNT --project Desktop --open",
      "factory ticket list --parent CLNT-9210 --all-states",
      'factory ticket search "desktop" --team CLNT --assignee self --limit 20',
      "factory ticket list --repo factory --label type:bug --json",
    ],
  },
  inflight: {
    summary: "List In Progress tickets for a team/project",
    usage:
      "factory ticket inflight --team <KEY> [--project <name>] [--repo <name>] [--json]",
    flags: [
      "--team <KEY>      Team key",
      "--project <name>  Filter by project name",
      "--repo <name>     Force a configured repository's control plane",
      "--json            Print raw JSON output",
    ],
    examples: ["factory ticket inflight --team WM --project Factory"],
  },
  queue: {
    summary: "List agent-ready dispatchable tickets",
    usage:
      "factory ticket queue (--repo <name> | --team <KEY>) [--project <name>] [--json]",
    flags: [
      "--repo <name>     Configured repository name",
      "--team <KEY>      Team key",
      "--project <name>  Filter by project name",
      "--json            Print raw JSON output",
    ],
    examples: [
      "factory ticket queue --repo factory",
      "factory ticket queue --team CLNT",
    ],
  },
  budget: {
    summary: "Show cached Linear API rate-limit budget",
    usage: "factory ticket budget [--json]",
    flags: ["--json            Print raw JSON output"],
    examples: ["factory ticket budget"],
  },
  "linear-summary": {
    summary: "Summarize recent Linear API requests from local telemetry",
    usage: "factory ticket linear-summary [--minutes <N>] [--json]",
    flags: [
      "--minutes <N>     Lookback window in minutes (default: 60)",
      "--json            Print raw JSON output",
    ],
    examples: ["factory ticket linear-summary --minutes 60"],
  },
  raw: {
    summary:
      "Execute a raw GraphQL query or mutation against the control plane",
    usage:
      "factory ticket raw '<graphql>' [--var key=value]... [--repo <name>]",
    flags: [
      "--var key=value   GraphQL variable (repeatable)",
      "--repo <name>     Force a configured repository's control plane",
    ],
    examples: ["factory ticket raw 'query { viewer { id name } }'"],
  },
};

/** Format top-level or per-verb CLI usage text. Returns null for unknown verbs. */
export function formatHelp(verbName = null) {
  if (verbName) {
    const canonical = VERB_ALIASES[verbName] ?? verbName;
    const spec = VERB_HELP[canonical];
    if (!spec) return null;
    const lines = [`Usage: ${spec.usage}`, "", spec.summary];
    if (spec.aliases?.length) {
      lines.push(`Aliases: ${spec.aliases.join(", ")}`);
    }
    if (spec.flags?.length) {
      lines.push("", "Flags:", ...spec.flags.map((f) => `  ${f}`));
    }
    if (spec.examples?.length) {
      lines.push("", "Examples:", ...spec.examples.map((e) => `  ${e}`));
    }
    return lines.join("\n");
  }

  const verbLines = Object.entries(VERB_HELP).map(([name, spec]) => {
    const label = spec.aliases?.length
      ? `${name} (${spec.aliases.join(", ")})`
      : name;
    return `  ${label.padEnd(24)} ${spec.summary}`;
  });
  return [
    "Usage: factory ticket <verb> [args] [flags]",
    "       factory ticket <verb> --help",
    "",
    "Identifiers:",
    "  CLNT-616, OPS-164        Linear issue key (routes to Linear unless --repo is set)",
    "  GH-2426, gh-2426         Current repository's GitHub issue #2426",
    "  owner/repo#123, repo#123 Explicit GitHub issue ref",
    "",
    "Verbs:",
    ...verbLines,
    "",
    "Global flags:",
    "  --repo <name>            Override repository / control-plane selection",
    "  --json                   Output structured JSON",
    "  -h, --help               Show help (top-level or for a specific verb)",
    "",
    "Examples:",
    "  factory ticket get GH-2426",
    "  factory ticket get OPS-164",
    '  factory ticket comment GH-2426 -b "Verified locally"',
    '  factory ticket file --team OPS --title "Fix cron" --project Ops --priority 2',
  ].join("\n");
}

/**
 * Claim a ticket via the control plane and, when `--model` is supplied and the
 * claim wins the race, post a concise attribution comment (`Claimed by
 * <harness> (<model>)`) so exact model attribution is visible on the ticket
 * without polluting workspace labels (GH-2498).
 */
export async function claimTicket(
  cp,
  key,
  { harness = "claude", model = null } = {},
) {
  const result = await cp.claim(key, { harness });
  const trimmedModel = typeof model === "string" ? model.trim() : "";
  if (result.ok && trimmedModel) {
    await commentWithRetry(cp, key, `Claimed by ${harness} (${trimmedModel})`);
    return { ...result, harness, model: trimmedModel };
  }
  return result;
}

const VERBS = {
  async get() {
    const key = normalizeTicketRef(positional[0]);
    const issue = await controlPlane(key).getTicket(key);
    out(issue, formatTicket(issue));
  },

  async show() {
    return VERBS.get();
  },

  async view() {
    return VERBS.get();
  },

  async comments() {
    if (!positional[0]) throw new Error(`usage: comments <ISSUE-ID>`);
    const key = normalizeTicketRef(positional[0]);
    const nodes = await controlPlane(key).listComments(key);
    out(nodes, formatComments(nodes));
  },

  async claim() {
    const key = normalizeTicketRef(positional[0]);
    const harness = flag("agent", "claude");
    const model = flag("model")?.trim() || null;
    // Linear has no compare-and-swap; the adapter's read-back IS the
    // concurrency control. `ok: false` is a lost race, not a transport error.
    const cp = controlPlane(key);
    const result = await claimTicket(cp, key, { harness, model });
    out(
      result,
      result.ok
        ? `claimed ${key} as ${result.assignee}${model ? ` (${harness} / ${model})` : ""}`
        : `LOST RACE on ${key} — now assigned to ${result.assignee ?? "someone else"}; take the next ticket`,
    );
    if (!result.ok) process.exit(1);
  },

  async unclaim() {
    if (!positional[0]) throw new Error(`usage: unclaim <ISSUE-ID>`);
    const key = normalizeTicketRef(positional[0]);
    const cp = controlPlane(key);
    await unclaimTicket(cp, key);
    out(
      { ok: true, identifier: key, state: "Todo" },
      `unclaimed ${key} -> Todo`,
    );
  },

  async comment() {
    const body = flag("body") ?? shortFlag("b") ?? positional[1];
    if (!positional[0] || !body)
      throw new Error(
        `usage: comment <ISSUE-ID> [--body|-b "<text>" | [--] "<text>"]`,
      );
    const key = normalizeTicketRef(positional[0]);
    await controlPlane(key).comment(key, body);
    out({ ok: true, identifier: key }, `commented on ${key}`);
  },

  async triage() {
    const comment = flag("comment");
    if (!positional[0] || comment === null)
      throw new Error(`usage: triage <ISSUE-ID> --comment "<text>"`);
    const key = normalizeTicketRef(positional[0]);
    const cp = controlPlane(key);
    await triageTicket(cp, key, comment);
    out({ ok: true, identifier: key }, `${key} -> Triage`);
  },

  async answer() {
    const text = positional[1];
    if (!positional[0] || !text)
      throw new Error(`usage: answer <ISSUE-ID> [--] "<text>"`);
    const key = normalizeTicketRef(positional[0]);
    const cp = controlPlane(key);
    await answerTicket(cp, key, text);
    out({ ok: true, identifier: key }, `answered ${key}`);
  },

  async detail() {
    const rawDetail = positional[1];
    if (!positional[0] || !rawDetail)
      throw new Error(`usage: detail <ISSUE-ID> [--replace] [--] "<markdown>"`);
    const key = normalizeTicketRef(positional[0]);
    const cp = controlPlane(key);
    if (has("replace")) {
      const { replaced } = await replaceTicketDetail(cp, key, rawDetail);
      if (!replaced) {
        out(
          { ok: true, identifier: key, replaced: false },
          `${key} detail already matches`,
        );
        return;
      }
      out(
        { ok: true, identifier: key, replaced: true },
        `${key} detail replaced`,
      );
      return;
    }
    const { appended } = await cp.appendDetail(key, rawDetail);
    if (!appended) {
      out(
        { ok: true, identifier: key, appended: false },
        `${key} detail already present`,
      );
      return;
    }
    out(
      { ok: true, identifier: key, appended: true },
      `${key} detail appended`,
    );
  },

  async labels() {
    if (!positional[0])
      throw new Error(
        `usage: labels <ISSUE-ID> [--add <label>] [--remove <label>]`,
      );
    const key = normalizeTicketRef(positional[0]);
    const cp = controlPlane(key);
    const add = flagAll("add"),
      remove = flagAll("remove");
    if (!add.length && !remove.length) {
      const issue = await getTicketWithRetry(cp, key);
      const current = (issue.labels ?? []).map((l) => l.name);
      out(current, current.join(" ") || "(none)");
      return;
    }
    await setLabelsWithRetry(cp, key, { add, remove });
    out(
      { ok: true, identifier: key, added: add, removed: remove },
      `${key} labels updated`,
    );
  },

  async label() {
    return VERBS.labels();
  },

  async state() {
    const wanted = positional[1];
    const add = flagAll("add"),
      remove = flagAll("remove");
    const comment = flag("comment");
    const mergeSha = has("merge-sha") ? (flag("merge-sha") ?? "") : null;
    const pr = has("pr") ? (flag("pr") ?? "") : null;
    const repoOpt = flag("repo");
    if (!positional[0])
      throw new Error(
        `usage: state <ISSUE-ID> ["<State Name>"] [--add label] [--remove label] [--comment "<text>"] [--pr <number> --merge-sha <sha>]`,
      );
    if (!wanted && !add.length && !remove.length && !has("unassign")) {
      throw new Error(
        `usage: state <ISSUE-ID> "<State Name>" [--add label] [--remove label] [--comment "<text>"] [--pr <number> --merge-sha <sha>]`,
      );
    }
    if (
      (mergeSha !== null || pr !== null) &&
      wanted?.toLowerCase() !== "done"
    ) {
      throw new Error(
        `--pr and --merge-sha are only valid on transitions to "Done"`,
      );
    }
    const key = normalizeTicketRef(positional[0]);

    if (
      wanted?.toLowerCase() === "done" &&
      (mergeSha !== null || pr !== null)
    ) {
      let prInfo = null;
      let prError = null;
      if (pr !== null) {
        const parsedPr = parsePrRef(pr);
        if (!parsedPr) {
          prError = new Error(
            `invalid --pr value ${JSON.stringify(pr)}: expected <number>, #<number>, or GitHub PR URL`,
          );
        } else {
          try {
            const { forgeRoot, forgeRepo } = resolvePrForgeContext({
              repoOpt,
              parsedRepo: parsedPr.repo,
              ticketKey: key,
            });
            const forge = forgeRoot
              ? loadForge({ root: forgeRoot })
              : loadForge();
            prInfo = forge.prView(forgeRepo, parsedPr.number, {
              cwd: process.cwd(),
            });
            // restPullToPr() in lib/forge/github.mjs omits merge_commit_sha, so
            // fetch the raw pull payload when a merged PR lacks a merge SHA.
            if (
              prInfo &&
              String(prInfo.state ?? "").toUpperCase() === "MERGED" &&
              !(
                prInfo.mergeCommitOid ??
                prInfo.mergeCommit?.oid ??
                prInfo.merge_commit_sha
              ) &&
              typeof forge.apiRaw === "function"
            ) {
              const apiRepo =
                forgeRepo ?? githubRepoFromUrl(prInfo.url) ?? ":owner/:repo";
              try {
                const rawPull = JSON.parse(
                  forge.apiRaw(`repos/${apiRepo}/pulls/${parsedPr.number}`, {
                    cwd: process.cwd(),
                  }),
                );
                if (rawPull?.merge_commit_sha) {
                  prInfo = {
                    ...prInfo,
                    merge_commit_sha: rawPull.merge_commit_sha,
                  };
                }
              } catch {
                /* let doneCheckMessages report missing merge commit SHA */
              }
            }
          } catch (err) {
            prError = err;
          }
        }
      }
      const doneErrors = doneCheckMessages({ mergeSha, pr, prInfo, prError });
      if (doneErrors.length > 0) {
        throw new Error(
          `Cannot transition ${key} to Done:\n${doneErrors.map((e) => `- ${e}`).join("\n")}`,
        );
      }
    }

    const cp = controlPlane(key);
    const issue = await getTicketWithRetry(cp, key);

    if (add.includes("ai:agent-ready")) {
      const gaps = closureCheckMessages(issue);
      if (gaps.length) {
        throw new Error(
          `Cannot add ai:agent-ready on ${key}: Owned Paths closure policy not satisfied:\n${gaps.map((g) => `- ${g}`).join("\n")}`,
        );
      }
      const verificationGaps = verificationCheckMessages(issue);
      if (verificationGaps.length) {
        throw new Error(
          `Cannot add ai:agent-ready on ${key}: verification readiness not satisfied:\n${verificationGaps.map((g) => `- ${g}`).join("\n")}`,
        );
      }
    }

    await transitionThenComment(
      cp,
      key,
      wanted ?? "",
      { add, remove, unassign: has("unassign") },
      comment,
    );
    const msg = wanted ? `${key} -> ${wanted}` : `${key} labels updated`;
    out(
      { ok: true, identifier: key, ...(wanted ? { state: wanted } : {}) },
      msg,
    );
  },

  async file() {
    const team = flag("team");
    const title = flag("title");
    const dedupeKey = flag("dedupe-key")?.trim() || undefined;
    const project = flag("project")?.trim() || undefined;
    const parent = flag("parent")?.trim() || undefined;
    const assignee = flag("assignee")?.trim() || undefined;
    const hasState = has("state");
    const rawState = flag("state");
    if (hasState && (!rawState || !rawState.trim())) {
      const err = new Error("--state requires a non-empty state name");
      err.exitCode = 2;
      throw err;
    }
    if (has("todo") && hasState) {
      const err = new Error("cannot combine --todo and --state");
      err.exitCode = 2;
      throw err;
    }
    if (has("body") && has("body-file")) {
      const err = new Error("cannot combine --body and --body-file");
      err.exitCode = 2;
      throw err;
    }
    const rawPriority = flag("priority");
    let priority;
    if (rawPriority !== null) {
      const trimmed = String(rawPriority).trim();
      if (!/^[0-4]$/.test(trimmed)) {
        throw new Error(
          `invalid --priority ${JSON.stringify(rawPriority)}: expected an integer 0-4 (0=none, 1=urgent, 2=high, 3=medium, 4=low)`,
        );
      }
      priority = Number(trimmed);
    }
    const usage = `usage: file --title "..." [--from owner/repo#N | --repo name] [--team CLNT] [--body "..." | --body-file <path>] [--state "<name>" | --todo] [--assignee <name|self>] [--type bug] [--area x] [--source agent] [--label x] [--project <name>] [--parent <ISSUE-ID>] [--priority <0-4>] [--dedupe-key "..."]`;
    // Argument shape first: a missing title is a usage error, not a routing one.
    if (!title) throw new Error(usage);
    const body = has("body-file")
      ? readBodyFile(flag("body-file"))
      : flag("body", "");
    const cp = controlPlane(undefined, { forFile: true, team });
    if (!team && cp.kind !== "github") throw new Error(usage);

    // New findings land in Triage unless they already meet the agent-ready bar
    // or the caller explicitly passed --state.
    const stateName = hasState
      ? rawState.trim()
      : has("todo")
        ? "Todo"
        : "Triage";
    const wanted = [
      ...(flag("type") ? [`type:${flag("type")}`] : []),
      ...flagAll("area").map((a) => `area:${a}`),
      `source:${flag("source", "agent")}`,
      ...(has("todo") ? ["ai:agent-ready"] : []),
      ...flagAll("label"),
    ];
    if (wanted.includes("ai:agent-ready")) {
      const verificationGaps = verificationCheckMessages({ description: body });
      if (verificationGaps.length) {
        throw new Error(
          `Cannot create ticket with ai:agent-ready: verification readiness not satisfied:\n${verificationGaps.map((g) => `- ${g}`).join("\n")}`,
        );
      }
    }
    await fileTicket(cp, {
      team,
      title,
      body,
      labels: wanted,
      state: stateName,
      project,
      parent,
      priority,
      assignee,
      dedupeKey,
    });
  },

  async create() {
    return VERBS.file();
  },

  async list() {
    if (has("open") && has("all-states")) {
      const err = new Error("cannot combine --open and --all-states");
      err.exitCode = 2;
      throw err;
    }
    const hasState = has("state");
    const rawState = flag("state");
    if (hasState && (!rawState || !rawState.trim())) {
      const err = new Error("--state requires a non-empty state name");
      err.exitCode = 2;
      throw err;
    }
    if (hasState && has("all-states")) {
      const err = new Error("cannot combine --state and --all-states");
      err.exitCode = 2;
      throw err;
    }
    const limit = parseListLimit(has("limit") ? (flag("limit") ?? "") : null);
    let team = flag("team")?.trim() || undefined;
    let project = flag("project")?.trim() || undefined;
    const parent = flag("parent")?.trim() || undefined;
    const state = hasState ? rawState.trim() : undefined;
    const allStates = has("all-states");
    const open = has("open") || (!state && !allStates);
    const labels = flagAll("label");
    const assignee = flag("assignee")?.trim() || undefined;
    const query = (flag("query") ?? positional[0] ?? "").trim() || undefined;

    const repoFlag = flag("repo");
    const cp = controlPlane(undefined, { forList: true, team, parent });
    if (repoFlag && cp.kind === "linear") {
      const repos = getRepos();
      const repoName = resolveRepoName({ repos, repoFlag });
      const cfg = repoName ? repos.get(repoName) : null;
      if (!team && cfg?.team) team = cfg.team;
      if (!project && cfg?.project) project = cfg.project;
    }
    const rows = await cp.list({
      ...(team ? { team } : {}),
      ...(project ? { project } : {}),
      ...(parent ? { parent } : {}),
      ...(state ? { state } : {}),
      open,
      allStates,
      ...(labels.length ? { labels } : {}),
      ...(assignee ? { assignee } : {}),
      ...(query ? { query } : {}),
      limit,
    });
    out(rows.map(summarizeTicketForList), formatTicketList(rows));
  },

  async search() {
    return VERBS.list();
  },

  async inflight() {
    // In Progress tickets for a team/project — the planner's Owned Paths
    // collision set (WM-1006: control-plane-neutral, replaces raw Linear GQL).
    const team = flag("team") ?? teamOf(positional[0] ?? "");
    if (!team) throw new Error(`usage: inflight --team WM [--project Factory]`);
    const rows = await controlPlane().listTickets({
      team,
      project: flag("project") ?? undefined,
      states: ["In Progress"],
    });
    const slim = rows.map((i) => ({
      identifier: i.identifier,
      description: i.description ?? "",
    }));
    out(
      slim,
      slim.length
        ? slim.map((i) => i.identifier).join("\n")
        : "no in-progress tickets",
    );
  },

  async queue() {
    let team = flag("team") ?? teamOf(positional[0] ?? "");
    let project = flag("project") ?? null;
    const repoFlag = flag("repo");
    // Validate an explicit repository even when --team also supplied one. A
    // typo is an operator error, not a reason to discard the repo scoping and
    // fall through to the generic queue usage message.
    const repos = repoFlag ? getRepos() : null;
    const repoName = repoFlag ? resolveRepoName({ repos, repoFlag }) : null;
    if (!team) {
      // Repo-scoped read (work-scan calls `queue --repo <name>`): derive the
      // team from the repo's config. GitHub-plane repos have no meaningful
      // team of their own — listDispatchable maps it back to the repo — but
      // the verb still needs *a* team, and requiring the caller to pass it for
      // a --repo read is exactly the mismatch that made work-scan refuse.
      if (repoName) {
        const cfg = repos.get(repoName);
        team = cfg?.team ?? null;
        // ...and its project. Several repos share one Linear team (CLNT covers
        // BJ29 Coaching, CashMap, RiccoMoto, ...); without the project filter
        // `queue --repo bj29` returns every CLNT ticket and dispatch runs a
        // CashMap ticket in the bj29 worktree.
        if (project === null) project = cfg?.project ?? null;
      }
    }
    if (!team) throw new Error(`usage: queue --team CLNT (or --repo <name>)`);
    // Dispatchable == Todo + ai:agent-ready + unassigned. The same predicate
    // the dispatcher uses; agents must not invent their own.
    const ready = await controlPlane().listDispatchable(
      project ? { team, project } : { team },
    );
    out(
      ready,
      ready.length
        ? ready.map((i) => `${i.identifier}  ${i.title}`).join("\n")
        : "no agent-ready tickets",
    );
  },

  async budget() {
    const budget = loadLinearBudget();
    out(
      budget ?? {
        remaining: null,
        limit: LINEAR_REQUESTS_LIMIT,
        resetAt: null,
      },
      formatLinearBudgetLine(budget),
    );
  },

  async "linear-summary"() {
    const minutes = Number(flag("minutes", "60"));
    if (!Number.isFinite(minutes) || minutes < 0)
      throw new Error(
        `usage: linear-summary [--minutes <non-negative number>]`,
      );
    const rows = summarizeLinearRequests({ minutes });
    out(rows, formatLinearRequestSummary(rows, minutes));
  },

  async raw() {
    const vars = Object.fromEntries(
      flagAll("var").map((kv) => {
        const i = kv.indexOf("=");
        return [kv.slice(0, i), kv.slice(i + 1)];
      }),
    );
    console.log(
      JSON.stringify(await controlPlane().raw(positional[0], vars), null, 2),
    );
  },
};

/**
 * The CLI entry point, exported so embedders can drive exactly the argv the
 * shell entry does (the WM-1026 shim that relied on this is gone, WM-2017).
 */
export async function main() {
  installLinearBudgetCapture();
  if (
    !verb ||
    verb === "--help" ||
    verb === "-h" ||
    (verb === "help" && !positional[0])
  ) {
    console.log(formatHelp());
    process.exit(0);
  }
  if (verb === "help") {
    const text = formatHelp(positional[0]);
    if (text) {
      console.log(text);
      process.exit(0);
    }
    console.error(
      `ticket help: unknown verb ${JSON.stringify(positional[0])}\n`,
    );
    console.log(formatHelp());
    process.exit(2);
  }
  if (!VERBS[verb]) {
    console.error(`ticket: unknown verb ${JSON.stringify(verb)}\n`);
    console.log(formatHelp());
    process.exit(2);
  }
  if (hasHelpFlag(argv)) {
    console.log(formatHelp(verb));
    process.exit(0);
  }
  try {
    await VERBS[verb]();
  } catch (e) {
    if (isLinearRateLimited(e) || isLinearRateLimitMessage(e.message)) {
      const budget = loadLinearBudget() ?? {};
      const resetAt = e.resetAt ?? budget.resetAt ?? null;
      const payload = { rateLimited: true, resetAt };
      console.error(JSON.stringify(payload));
      process.exit(LINEAR_RATE_LIMIT_EXIT);
    }
    console.error(`ticket ${verb}: ${e.message}`);
    process.exit(
      isLinearOfflineGuardError(e)
        ? LINEAR_OFFLINE_GUARD_EXIT
        : (e.exitCode ?? 1),
    );
  }
}

if (import.meta.main) await main();
