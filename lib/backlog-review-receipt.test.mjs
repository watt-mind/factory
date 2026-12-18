import { describe, expect, test } from "bun:test";
import {
  BACKLOG_REVIEW_DISPOSITIONS,
  BACKLOG_REVIEW_LABEL,
  hasBacklogReviewedLabel,
  latestBacklogReviewReceipt,
  parseBacklogReviewReceipt,
} from "./backlog-review-receipt.mjs";

describe("parseBacklogReviewReceipt", () => {
  test("returns null when no receipt heading is present", () => {
    expect(
      parseBacklogReviewReceipt(
        "Disposition: monitor\nEvidence: none\nReview again when: later",
      ),
    ).toBeNull();
  });

  test("parses a canonical receipt with Reviewed at and closed disposition", () => {
    const body = `## Backlog Review Receipt
- Disposition: monitor
- Evidence: zero Sentry events since PR #412 (abc1234)
- Review again when: Sentry reports >= 2 occurrences in 7 days
- Reviewed at: 2026-11-29 (dba83ec0)`;

    const parsed = parseBacklogReviewReceipt(body);
    expect(parsed).toEqual({
      valid: true,
      receipt: {
        disposition: "monitor",
        evidence: "zero Sentry events since PR #412 (abc1234)",
        reviewAgainWhen: "Sentry reports >= 2 occurrences in 7 days",
        reviewedAt: "2026-11-29 (dba83ec0)",
      },
      missingFields: [],
      invalidDisposition: null,
    });
  });

  test("accepts all closed dispositions case-insensitively and bold/backtick styling", () => {
    for (const disp of BACKLOG_REVIEW_DISPOSITIONS) {
      const body = `## Backlog Review Receipt
- **Disposition:** \`${disp.toUpperCase()}\`
- **Evidence:** verified on origin/develop
- **Review again when:** dependency merges`;
      const parsed = parseBacklogReviewReceipt(body);
      expect(parsed.valid).toBe(true);
      expect(parsed.receipt.disposition).toBe(disp);
    }
  });

  test("rejects an unknown disposition value", () => {
    const body = `## Backlog Review Receipt
- Disposition: snoozed
- Evidence: looked at it
- Review again when: next quarter`;
    const parsed = parseBacklogReviewReceipt(body);
    expect(parsed.valid).toBe(false);
    expect(parsed.invalidDisposition).toBe("snoozed");
    expect(parsed.missingFields).toEqual([]);
  });

  test("reports missing required fields", () => {
    const body = `## Backlog Review Receipt
- Disposition: confirmed
- Evidence: reproduced in staging`;
    const parsed = parseBacklogReviewReceipt(body);
    expect(parsed.valid).toBe(false);
    expect(parsed.missingFields).toEqual(["Review again when"]);
  });

  test("stops parsing at the next level-two heading", () => {
    const body = `## Backlog Review Receipt
- Disposition: confirmed
- Evidence: confirmed in code

## Notes
- Review again when: should not leak from another section`;
    const parsed = parseBacklogReviewReceipt(body);
    expect(parsed.valid).toBe(false);
    expect(parsed.missingFields).toEqual(["Review again when"]);
  });
});

describe("latestBacklogReviewReceipt", () => {
  test("selects the newest receipt by createdAt", () => {
    const comments = [
      {
        createdAt: "2026-11-29T10:00:00Z",
        body: `## Backlog Review Receipt
- Disposition: confirmed
- Evidence: operator confirmed in thread
- Review again when: specified and promoted`,
      },
      {
        createdAt: "2026-11-20T10:00:00Z",
        body: `## Backlog Review Receipt
- Disposition: blocked
- Evidence: waiting on product decision
- Review again when: operator answers`,
      },
    ];

    const res = latestBacklogReviewReceipt(comments);
    expect(res.status).toBe("valid");
    expect(res.source).toBe("comment");
    expect(res.receipt.disposition).toBe("confirmed");
  });

  test("newer invalid receipt overrides an older valid receipt (fail-closed)", () => {
    const comments = [
      {
        createdAt: "2026-11-20T10:00:00Z",
        body: `## Backlog Review Receipt
- Disposition: monitor
- Evidence: old evidence
- Review again when: recurrence`,
      },
      {
        createdAt: "2026-11-29T10:00:00Z",
        body: `## Backlog Review Receipt
- Disposition: bogus
- Evidence: incomplete refresh`,
      },
    ];

    const res = latestBacklogReviewReceipt(comments);
    expect(res.status).toBe("invalid");
    expect(res.invalidDisposition).toBe("bogus");
    expect(res.missingFields).toEqual(["Review again when"]);
  });

  test("falls back to description only when no comment has a receipt", () => {
    const desc = `## Problem\nSomething\n\n## Backlog Review Receipt
- Disposition: monitor
- Evidence: observed once
- Review again when: second occurrence`;

    const res = latestBacklogReviewReceipt([], desc);
    expect(res.status).toBe("valid");
    expect(res.source).toBe("description");
  });

  test("returns missing when neither comments nor description carry a receipt", () => {
    const res = latestBacklogReviewReceipt([{ body: "just a normal comment" }]);
    expect(res.status).toBe("missing");
    expect(res.receipt).toBeNull();
    expect(res.missingFields).toEqual([
      "Disposition",
      "Evidence",
      "Review again when",
    ]);
  });
});

describe("hasBacklogReviewedLabel", () => {
  test("matches string and object labels case-insensitively", () => {
    expect(hasBacklogReviewedLabel([BACKLOG_REVIEW_LABEL])).toBe(true);
    expect(hasBacklogReviewedLabel([{ name: "Backlog-Reviewed" }])).toBe(true);
    expect(hasBacklogReviewedLabel([{ name: "ai:agent-ready" }])).toBe(false);
  });
});
