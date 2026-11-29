/**
 * bun test
 *
 * templateGaps() checks only the two §5 sections that are mechanically
 * load-bearing (Owned Paths gates dispatch collision detection, Verification
 * Command gates "done"). An earlier version also checked Problem & Context,
 * Acceptance Criteria, and Source File Pointers -- against the live workspace
 * that produced five false positives (one an Urgent, fully-actionable
 * security ticket) for every two genuine catches, because those three vary
 * too much in legitimate format to check by regex. These tests pin both the
 * genuine catch (CLNT-871/872's shape) and the false positives that got cut.
 */
import { test, expect } from "bun:test";
import {
  backlogReviewReceiptGuard,
  demote,
  fetchReadyIssues,
  ownedPathsBreadthGaps,
  ownedPathsClosureGuard,
  readyPinGuard,
  stripInvalidBacklogReviewed,
  main,
  templateGaps,
} from "./label-guard.mjs";
import { readyPinMarker } from "../event-runtime/lib/triage.mjs";

const FULL_SPEC = `## Problem & Context

Something is broken and it matters.

## Acceptance Criteria

- [ ] Observable requirement 1

## Owned Paths

- \`app/services/api.ts\`

## Verification Command

    npm test app/services/__tests__/api.test.ts`;

test("a real §5 spec passes with no gaps", () => {
  expect(templateGaps(FULL_SPEC)).toEqual([]);
});

test("a stale ready pin is reported without treating an absent pin as stale", async () => {
  const promoted = "original approved body";
  const changed = "body edited after approval";
  const stale = await readyPinGuard(
    { identifier: "WM-1574", description: changed },
    async () => [
      { body: readyPinMarker(promoted), createdAt: "2026-08-30T10:00:00Z" },
    ],
  );
  const missing = await readyPinGuard(
    { identifier: "WM-1574", description: changed },
    async () => [],
  );
  expect(stale).toBe("stale");
  expect(missing).toBe("missing");
});

test("a Verification Command heading with only blank lines under it is a gap", () => {
  const desc = `## Owned Paths

- \`app/services/api.ts\`

## Verification Command

`;
  expect(templateGaps(desc)).toEqual(["Verification Command"]);
});

test("duplicate §5 headings are unioned, so an appended respec fills the gap", () => {
  const desc = `## Owned Paths

None — deploy-only change.

## Verification Command

## Owned Paths

None

## Verification Command

    npm test
`;
  expect(templateGaps(desc)).toEqual([]);
});

test("main reports an unreadable ready pin instead of passing the ticket as clean", async () => {
  const cp = {
    listDispatchable: async () => [
      { identifier: "#1", title: "unreadable feed", description: FULL_SPEC },
      { identifier: "#2", title: "clean", description: FULL_SPEC },
    ],
    listComments: async (id) => {
      if (id === "#1") throw new Error("comments 502");
      return [
        { body: readyPinMarker(FULL_SPEC), createdAt: "2026-08-30T10:00:00Z" },
      ];
    },
  };
  const lines = [];
  const log = console.log;
  console.log = (...args) => lines.push(args.join(" "));
  try {
    await main(["--repo", "factory"], {
      resolveControlPlane: () => cp,
      resolveRepos: () => [{ name: "factory", team: "WM", project: "Factory" }],
    });
  } finally {
    console.log = log;
  }
  const out = lines.join("\n");
  expect(out).toContain("#1");
  expect(out).toContain("unreadable: Ready Pin");
  expect(out).not.toMatch(/#2 .*clean/);
  expect(out).toContain("Guard findings: 1");
});

test("listing and demotion select the control plane configured for the repo", async () => {
  const repo = { name: "factory", team: "WM", project: "Factory" };
  const calls = [];
  const cp = {
    listDispatchable: async (filters) => {
      calls.push({ method: "listDispatchable", filters });
      return [{ identifier: "#1555" }];
    },
    transition: async (...args) => {
      calls.push({ method: "transition", args });
      const [identifier, , options] = args;
      if (options.demotionComment)
        calls.push({
          method: "comment",
          args: [identifier, options.demotionComment],
        });
    },
  };
  const resolveControlPlane = (options) => {
    calls.push({ method: "loadControlPlane", options });
    return cp;
  };

  const issues = await fetchReadyIssues(repo, resolveControlPlane);
  await demote(issues[0], repo, ["Owned Paths"], true, resolveControlPlane);

  expect(calls.filter((call) => call.method === "loadControlPlane")).toEqual([
    { method: "loadControlPlane", options: { repoName: "factory" } },
    { method: "loadControlPlane", options: { repoName: "factory" } },
  ]);
  expect(calls).toContainEqual({
    method: "listDispatchable",
    filters: { team: "WM", project: "Factory" },
  });
  expect(calls).toContainEqual({
    method: "transition",
    args: [
      "#1555",
      "Triage",
      expect.objectContaining({ remove: ["ai:agent-ready"] }),
    ],
  });
  const comments = calls.filter((call) => call.method === "comment");
  expect(comments).toHaveLength(1);
  expect(comments[0].args[1]).toContain("Demoted by the `ai:agent-ready`");
});

test("a malformed registry digest policy is rendered as a guard message", () => {
  const result = ownedPathsClosureGuard("", {
    name: "factory",
    ownedPathsPolicy: { registryDigest: { inputs: [] } },
  });
  expect(result.gaps).toEqual([]);
  expect(result.messages).toHaveLength(1);
  expect(result.messages[0]).toContain("invalid_owned_paths_policy");
});

test("the 4-section Frappe support-ticket template fails on both mechanical gaps (CLNT-871/872)", () => {
  const desc = `## 🎫 Support Ticket Origin & Ingestion Metadata

* **Source:** Frappe Helpdesk Support Ticket #0011

## 📩 Original Customer Request

> some customer text

## 🛠️ Rephrased Specification for Implementation Agent

**Target Repository:** \`~/Develop/legalease\`

### Technical Tasks:

1. Do the thing.
2. Verify with existing tests.

## 🎨 Artifacts & End-User Response Guidance

Draft a response confirming completion.`;

  expect(templateGaps(desc)).toEqual(["Owned Paths", "Verification Command"]);
});

test("Owned Paths explicitly declared not-applicable for a non-code deploy ticket passes (CLNT-737, CLNT-218, CLNT-889)", () => {
  const variants = [
    "None in this repo — the fix is an environment variable on a Dokploy stack, followed by a redeploy.",
    "None — infra/deploy verification only, no code changes expected.",
    "No repository paths — this ticket only creates Linear attachments or a blocker comment.",
    "None in-repo — this ticket only closes the two named GitHub PRs and records the decision.",
  ];
  for (const body of variants) {
    const desc = `## Owned Paths\n\n${body}\n\n## Evidence Required\n\nDokploy deploy log and live healthcheck URL.`;
    expect(templateGaps(desc), body).toEqual([]);
  }
});

test("an 'Evidence Required' heading counts as the non-code Verification Command substitute (CLNT-901)", () => {
  const desc = `## Owned Paths

No repository paths — this ticket only creates Linear attachments.

## Evidence Required

* Two Linear attachments meeting the viewport criteria above.`;
  expect(templateGaps(desc)).toEqual([]);
});

test("a real ticket with actual Owned Paths and a real Verification Command passes regardless of other heading names (CLNT-755)", () => {
  const desc = `## Finding

Some investigation writeup with no "Problem & Context" or "Acceptance
Criteria" heading at all -- surfaced during a PR review, not hand-written.

## What needs doing

* Fix the bug described above.

## Owned Paths

* \`app/src/checkins/photoOperations.ts\`
* \`app/src/checkins/checkinPhotos.ts\`

## Verification Command

\`\`\`bash
cd app && npm run lint && npm test
\`\`\``;
  expect(templateGaps(desc)).toEqual([]);
});

test("neither Owned Paths nor Verification Command present, and nothing declared N/A, is a genuine gap (CW-213)", () => {
  const desc = `## Production evidence

Some log line proving the bug is real.

## Acceptance criteria

- [ ] Fix the thing.

## Observed from

Production logs, 2026-07-29.`;
  expect(templateGaps(desc)).toEqual(["Owned Paths", "Verification Command"]);
});

test("Owned Paths heading present but unparseable and not declared N/A still fails", () => {
  const desc = `## Owned Paths

Some prose that isn't a path list and gives no real answer either way.

## Verification Command

    npm test`;
  expect(templateGaps(desc)).toEqual(["Owned Paths"]);
});

test("empty description fails both", () => {
  expect(templateGaps("")).toEqual(["Owned Paths", "Verification Command"]);
});

test("supports level 3 numbered headers (### 2. Owned Paths, ### 3. Verification Command) and colons", () => {
  const desc = `## 1. Problem & Context

Something is broken.

### 2. Owned Paths:

- \`orchestrator/owned-paths.mjs\`

### 3. Verification Command:

    bun test orchestrator/owned-paths.test.mjs`;
  expect(templateGaps(desc)).toEqual([]);
});

test("supports level 4 headers (#### 4. Owned Paths)", () => {
  const desc = `#### 1. Problem & Context

Something is broken.

#### 2. Owned Paths

- \`orchestrator/owned-paths.mjs\`

#### 3. Verification Command

    bun test`;
  expect(templateGaps(desc)).toEqual([]);
});

test("supports level 2 numbered headers with colons (## 2. Owned Paths:, ## 3. Verification Command:)", () => {
  const desc = `## 2. Owned Paths:

- \`orchestrator/owned-paths.mjs\`

## 3. Verification Command:

    bun test`;
  expect(templateGaps(desc)).toEqual([]);
});

test("detects missing Verification Command even with level 3 numbered Owned Paths", () => {
  const desc = `### 2. Owned Paths

- \`orchestrator/owned-paths.mjs\``;
  expect(templateGaps(desc)).toEqual(["Verification Command"]);
});

test("backlogReviewReceiptGuard classifies valid, missing, invalid, and unreadable receipts", async () => {
  const valid = await backlogReviewReceiptGuard(
    { identifier: "CLNT-101", description: "" },
    async () => [
      {
        createdAt: "2026-11-29T10:00:00Z",
        body: `## Backlog Review Receipt
- Disposition: monitor
- Evidence: zero recurrences since PR #412
- Review again when: >= 2 Sentry events in 7d
- Reviewed at: 2026-11-29 (dba83ec0)`,
      },
    ],
  );
  expect(valid.status).toBe("valid");

  const missing = await backlogReviewReceiptGuard(
    { identifier: "CLNT-102", description: "" },
    async () => [{ body: "looks fine" }],
  );
  expect(missing.status).toBe("missing");

  const unreadable = await backlogReviewReceiptGuard(
    { identifier: "CLNT-103", description: "" },
    async () => {
      throw new Error("tracker timeout");
    },
  );
  expect(unreadable.status).toBe("unreadable");
});

test("stripInvalidBacklogReviewed removes backlog-reviewed with comment without touching Todo/ai:agent-ready", async () => {
  const calls = [];
  const fakeCp = {
    async updateLabels(id, change) {
      calls.push(["updateLabels", id, change]);
    },
    async comment(id, body) {
      calls.push(["comment", id, body]);
    },
  };
  await stripInvalidBacklogReviewed(
    { identifier: "CLNT-200", title: "Bare label" },
    { name: "legalease" },
    {
      status: "missing",
      missingFields: ["Disposition", "Evidence", "Review again when"],
      invalidDisposition: null,
    },
    true,
    () => fakeCp,
  );
  expect(calls.length).toBe(2);
  expect(calls[0]).toEqual([
    "updateLabels",
    "CLNT-200",
    { remove: ["backlog-reviewed"] },
  ]);
  expect(calls[1][0]).toBe("comment");
  expect(calls[1][2]).toContain("Labels alone never hide tickets");
  expect(calls[1][2]).toContain("Dispatch eligibility");
});

test("main --apply strips invalid backlog-reviewed labels while preserving valid receipts", async () => {
  const removed = [];
  const commented = [];
  const fakeCp = {
    async listDispatchable() {
      return [];
    },
    async listTickets() {
      return [
        {
          identifier: "CLNT-301",
          title: "Valid receipt",
          description: "",
          labels: [{ name: "backlog-reviewed" }],
        },
        {
          identifier: "CLNT-302",
          title: "Missing receipt",
          description: "",
          labels: [{ name: "backlog-reviewed" }],
        },
      ];
    },
    async listComments(id) {
      if (id === "CLNT-301") {
        return [
          {
            createdAt: "2026-11-29T10:00:00Z",
            body: `## Backlog Review Receipt
- Disposition: monitor
- Evidence: verified on origin/develop
- Review again when: recurrence reported`,
          },
        ];
      }
      return [];
    },
    async updateLabels(id, change) {
      removed.push([id, change]);
    },
    async comment(id, body) {
      commented.push([id, body]);
    },
  };

  await main(["--repo", "legalease", "--apply"], {
    resolveControlPlane: () => fakeCp,
    resolveRepos: () => [
      {
        name: "legalease",
        team: "CLNT",
        project: "Legalease",
        path: "/tmp/legalease",
      },
    ],
  });

  expect(removed).toEqual([["CLNT-302", { remove: ["backlog-reviewed"] }]]);
  expect(commented.length).toBe(1);
  expect(commented[0][0]).toBe("CLNT-302");
});

test("ownedPathsBreadthGaps flags globs, bare directories, and duplicate headings while honoring closure allowlist (GH-2492)", () => {
  const repo = {
    ownedPathsPolicy: {
      direct: [
        { source: "shared/**", requires: ["dist/**", "plugins/core/**"] },
      ],
    },
  };
  const clean = `## Owned Paths\n- \`shared/commands/factory-sweep.md\`\n- \`dist/**\`\n- \`plugins/core/**\``;
  expect(ownedPathsBreadthGaps(clean, repo)).toEqual([]);

  const broadAndDup = `## Owned Paths\n- \`src/**\`\n- \`backend/services\`\n\n## Owned Paths\n- \`src/a.ts\``;
  const gaps = ownedPathsBreadthGaps(broadAndDup, repo);
  expect(gaps).toHaveLength(2);
  expect(gaps[0]).toContain("src/**");
  expect(gaps[0]).toContain("backend/services");
  expect(gaps[1]).toContain("Duplicate Owned Paths headings");
});

test("templateGaps aligns with parseVerificationSpec for embedded commands, generic/vague substitutes, and structured manual verification (GH-2500)", () => {
  const embedded = `## Owned Paths\n- \`src/a.ts\`\n\n## Acceptance Criteria\n- [ ] Passes \`bun test src/a.test.ts\``;
  const embeddedGaps = templateGaps(embedded);
  expect(embeddedGaps).toHaveLength(1);
  expect(embeddedGaps[0]).toContain(
    "embedded outside a supported verification section",
  );

  const vague = `## Owned Paths\n- \`src/a.ts\`\n\n## Verification Command\nVerify manually.`;
  expect(templateGaps(vague)[0]).toContain("generic or vague substitute");

  const generic = `## Owned Paths\n- \`src/a.ts\`\n\n## Verification Command\n\`git diff --check\``;
  expect(templateGaps(generic)[0]).toContain("generic or vague substitute");

  const validManual = `## Owned Paths\n- \`src/styles.css\`\n\n## Manual Verification\n- **Setup:** Local dev server on 390px mobile viewport.\n- **Steps:** Open /settings and scroll.\n- **Pass criteria:** No horizontal overflow.\n- **Evidence:** Screenshot attached to PR.`;
  expect(templateGaps(validManual)).toEqual([]);

  const incompleteManual = `## Owned Paths\n- \`src/styles.css\`\n\n## Manual Verification\n- **Setup:** Local dev server.`;
  expect(templateGaps(incompleteManual)[0]).toContain(
    "Incomplete Manual Verification",
  );
});

test("ownedPathsBreadthGaps allows explicitly explained broad scope while keeping unexplained broad and missing/malformed distinct (GH-2502)", () => {
  const explainedExclusive = `## Owned Paths
- \`legalease/main/templates/**\`
- **Broad scope:** exclusive — template-wide accessibility update across all case pages

## Verification Command
\`pytest legalease/main/tests/test_templates.py\``;
  expect(ownedPathsBreadthGaps(explainedExclusive)).toEqual([]);
  expect(templateGaps(explainedExclusive)).toEqual([]);

  const explainedRepoExclusive = `## Owned Paths
- \`**\`
- **Broad scope:** repo-exclusive — repo-wide formatter upgrade touching all modules

## Verification Command
\`bun run format:check && bun run lint\``;
  expect(ownedPathsBreadthGaps(explainedRepoExclusive)).toEqual([]);
  expect(templateGaps(explainedRepoExclusive)).toEqual([]);

  const unexplainedBroad = `## Owned Paths
- \`legalease/main/templates/**\`

## Verification Command
\`pytest legalease/main/tests/test_templates.py\``;
  const unexplainedGaps = ownedPathsBreadthGaps(unexplainedBroad);
  expect(unexplainedGaps).toHaveLength(1);
  expect(unexplainedGaps[0]).toContain("Broad scope:");

  // Missing/malformed Owned Paths stays distinct in templateGaps, not breadthGaps
  const missingOwned = `## Problem & Context
Missing owned paths.

## Verification Command
\`bun test orchestrator/owned-paths.test.mjs\``;
  expect(ownedPathsBreadthGaps(missingOwned)).toEqual([]);
  expect(templateGaps(missingOwned)).toEqual(["Owned Paths"]);
});
