/**
 * Canonical parser and validator for `## Backlog Review Receipt` comments.
 *
 * A valid receipt anchors on a `## Backlog Review Receipt` heading and records:
 *   - Disposition: confirmed | monitor | blocked | retired
 *   - Evidence: <commit/PR/log/doc citation>
 *   - Review again when: <observable trigger>
 *   - Reviewed at: <YYYY-MM-DD> (<origin/base short SHA>)   [optional]
 *
 * When a ticket carries multiple receipts across its comment history, the
 * newest receipt governs. Labels alone never hide tickets.
 */

export const BACKLOG_REVIEW_LABEL = "backlog-reviewed";

export const BACKLOG_REVIEW_DISPOSITIONS = Object.freeze([
  "confirmed",
  "monitor",
  "blocked",
  "retired",
]);

const VALID_DISPOSITIONS = new Set(BACKLOG_REVIEW_DISPOSITIONS);
const RECEIPT_HEADING_RE = /^##\s+Backlog\s+Review\s+Receipt\s*$/im;
const ANY_H2_RE = /^##\s+/;

function normalizeFieldName(raw) {
  return raw.trim().toLowerCase().replaceAll(/[*_`]/g, "").replace(/\s+/g, " ");
}

function cleanFieldValue(raw) {
  return raw
    .trim()
    .replace(/^(?:\*\*|__|\*|_)\s*/, "")
    .replace(/^`([^`]+)`$/, "$1")
    .trim();
}

/**
 * Extract all `## Backlog Review Receipt` sections from a markdown string
 * (in document order).
 *
 * @param {string} text
 * @returns {string[]}
 */
function extractReceiptBodies(text = "") {
  if (typeof text !== "string" || !RECEIPT_HEADING_RE.test(text)) return [];
  const lines = text.split(/\r?\n/);
  const bodies = [];
  let inBlock = false;
  let buf = [];

  for (const line of lines) {
    if (/^##\s+Backlog\s+Review\s+Receipt\s*$/i.test(line.trim())) {
      if (inBlock) bodies.push(buf.join("\n"));
      inBlock = true;
      buf = [];
      continue;
    }
    if (inBlock && ANY_H2_RE.test(line)) {
      bodies.push(buf.join("\n"));
      inBlock = false;
      buf = [];
      continue;
    }
    if (inBlock) buf.push(line);
  }
  if (inBlock) bodies.push(buf.join("\n"));
  return bodies;
}

/**
 * Parse a single `## Backlog Review Receipt` block body into a structured
 * validation result.
 *
 * @param {string} body
 */
function parseReceiptBody(body) {
  const fields = {
    disposition: "",
    evidence: "",
    reviewAgainWhen: "",
    reviewedAt: null,
  };

  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trim();
    const match = line.match(/^(?:[-*]\s+)?([^:]{2,40}):\s*(.*)$/);
    if (!match) continue;
    const key = normalizeFieldName(match[1]);
    const value = cleanFieldValue(match[2]);

    if (key === "disposition") fields.disposition = value.toLowerCase();
    else if (key === "evidence") fields.evidence = value;
    else if (key === "review again when") fields.reviewAgainWhen = value;
    else if (key === "reviewed at") fields.reviewedAt = value || null;
  }

  const missingFields = [];
  if (!fields.disposition) missingFields.push("Disposition");
  if (!fields.evidence) missingFields.push("Evidence");
  if (!fields.reviewAgainWhen) missingFields.push("Review again when");

  const invalidDisposition =
    fields.disposition && !VALID_DISPOSITIONS.has(fields.disposition)
      ? fields.disposition
      : null;

  const valid = missingFields.length === 0 && !invalidDisposition;
  return {
    valid,
    receipt: fields,
    missingFields,
    invalidDisposition,
  };
}

/**
 * Parse the last `## Backlog Review Receipt` block present in a single
 * markdown text (comment or description). Returns `null` if no receipt heading
 * is present.
 *
 * @param {string} text
 */
export function parseBacklogReviewReceipt(text = "") {
  const bodies = extractReceiptBodies(text);
  if (!bodies.length) return null;
  return parseReceiptBody(bodies[bodies.length - 1]);
}

/**
 * Check whether a ticket carries the `backlog-reviewed` label (case-insensitive).
 *
 * @param {Array<string|{name?: string}>} labels
 * @returns {boolean}
 */
export function hasBacklogReviewedLabel(labels = []) {
  if (!Array.isArray(labels)) return false;
  return labels.some((l) => {
    const name = typeof l === "string" ? l : l?.name;
    return (
      typeof name === "string" &&
      name.trim().toLowerCase() === BACKLOG_REVIEW_LABEL
    );
  });
}

/**
 * Evaluate the latest `## Backlog Review Receipt` across a ticket's comments
 * (and optional description fallback when no comment carries a receipt).
 *
 * Comments are ordered chronologically when `createdAt` is present; otherwise
 * array order is preserved. The newest receipt governs.
 *
 * @param {Array<{ id?: string, body?: string, createdAt?: string }>} comments
 * @param {string} [description]
 * @returns {{
 *   status: "valid" | "invalid" | "missing",
 *   receipt: { disposition: string, evidence: string, reviewAgainWhen: string, reviewedAt: string | null } | null,
 *   missingFields: string[],
 *   invalidDisposition: string | null,
 *   source: "comment" | "description" | null,
 * }}
 */
export function latestBacklogReviewReceipt(comments = [], description = "") {
  const list = Array.isArray(comments) ? [...comments] : [];
  const hasTimestamps = list.every((c) => typeof c?.createdAt === "string");
  if (hasTimestamps) {
    list.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  let latest = null;
  let source = null;

  for (const comment of list) {
    const parsed = parseBacklogReviewReceipt(comment?.body ?? "");
    if (parsed) {
      latest = parsed;
      source = "comment";
    }
  }

  if (!latest && typeof description === "string" && description.trim()) {
    const parsed = parseBacklogReviewReceipt(description);
    if (parsed) {
      latest = parsed;
      source = "description";
    }
  }

  if (!latest) {
    return {
      status: "missing",
      receipt: null,
      missingFields: ["Disposition", "Evidence", "Review again when"],
      invalidDisposition: null,
      source: null,
    };
  }

  return {
    status: latest.valid ? "valid" : "invalid",
    receipt: latest.receipt,
    missingFields: latest.missingFields,
    invalidDisposition: latest.invalidDisposition,
    source,
  };
}
