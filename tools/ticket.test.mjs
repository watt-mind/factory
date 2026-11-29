/**
 * bun test
 *
 * The label logic is the dangerous part. Linear's issueUpdate takes the
 * COMPLETE label set rather than a delta, so a function that returns "the
 * labels to add" instead of "the labels the ticket should end up with" silently
 * strips every other label on the ticket. That is data loss with no error, on
 * tickets a human curated — so it gets real tests.
 */
import {
  mkdtempSync,
  mkdirSync,
  existsSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { test, expect } from "bun:test";
import {
  resolveLabelIds,
  claimLabels,
  validateLabels,
  formatTicket,
  agentLabel,
  TYPE_LABELS,
  formatComment,
  formatComments,
  parsePositionalArgs,
  retryControlPlaneMutation,
  commentWithRetry,
  transitionThenComment,
  getTicketWithRetry,
  triageTicket,
  answerTicket,
  replaceTicketDetail,
  unclaimTicket,
  fileTicket,
  closureCheckMessages,
  verificationCheckMessages,
  doneCheckMessages,
  descriptionReplacementRequest,
  replacementSucceeded,
  resolveRepoName,
  resolveRepoNameFromTicket,
  normalizeTicketRef,
  resolveRepoNameForFile,
  isLinearIssueKey,
  parseGithubRemoteSlug,
  claimTicket,
  controlPlaneMismatchWarning,
  resolveControlPlaneTarget,
  resolveControlPlaneForList,
  summarizeTicketForList,
  formatTicketListLine,
  formatTicketList,
  parseListLimit,
  readBodyFile,
  formatHelp,
  hasHelpFlag,
  instanceConfigRoot,
  InstanceConfigMissingError,
  __resetLinearReposCache,
  assertLinearNetworkAllowed,
  LinearOfflineGuardError,
  LINEAR_OFFLINE_GUARD_EXIT,
  linearNetworkIsOffline,
} from "./ticket.mjs";
import { gql } from "../orchestrator/reaper.mjs";
import { clampGithubBody, stampRun } from "../lib/control-plane/labels.mjs";
import { memoryControlPlane } from "../lib/control-plane/memory.mjs";

const LABELS = [
  { id: "l-ready", name: "ai:agent-ready" },
  { id: "l-prog", name: "ai:in-progress" },
  { id: "l-claude", name: "agent:claude-code" },
  { id: "l-codex", name: "agent:codex" },
  { id: "l-bug", name: "type:bug" },
  { id: "l-area", name: "area:api" },
  { id: "l-review", name: "ai:needs-review" },
];

test("the Linear offline guard identifies its trigger and escape hatch", () => {
  expect(linearNetworkIsOffline({ FACTORY_LINEAR_OFFLINE: "1" })).toBe(true);
  let thrown;
  try {
    assertLinearNetworkAllowed("https://api.linear.app/graphql", {
      FACTORY_LINEAR_OFFLINE: "1",
    });
  } catch (err) {
    thrown = err;
  }
  expect(thrown).toBeInstanceOf(LinearOfflineGuardError);
  expect(thrown?.message).toBe(
    "linear_offline_guard: Linear network access is disabled by FACTORY_LINEAR_OFFLINE=1; set FACTORY_LINEAR_ALLOW_NETWORK=1 to allow Linear network access",
  );
  expect(thrown?.exitCode).toBe(LINEAR_OFFLINE_GUARD_EXIT);
  expect(() =>
    assertLinearNetworkAllowed("https://api.linear.app/graphql", {
      FACTORY_LINEAR_OFFLINE: "1",
      FACTORY_LINEAR_ALLOW_NETWORK: "1",
    }),
  ).not.toThrow();
});

test("the Linear transport fails offline before credential lookup or retry", async () => {
  const previousFetch = globalThis.fetch;
  const previousKey = process.env.LINEAR_API_KEY;
  const previousOffline = process.env.FACTORY_LINEAR_OFFLINE;
  const previousAllow = process.env.FACTORY_LINEAR_ALLOW_NETWORK;
  let calls = 0;
  delete process.env.LINEAR_API_KEY;
  process.env.FACTORY_LINEAR_OFFLINE = "1";
  delete process.env.FACTORY_LINEAR_ALLOW_NETWORK;
  globalThis.fetch = async () => {
    calls += 1;
    return new Response("{}", { status: 200 });
  };

  try {
    let thrown;
    try {
      await gql("query { ping }", {}, { retries: 5 });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(LinearOfflineGuardError);
    expect(thrown?.exitCode).toBe(LINEAR_OFFLINE_GUARD_EXIT);
    expect(calls).toBe(0);
  } finally {
    globalThis.fetch = previousFetch;
    if (previousKey === undefined) delete process.env.LINEAR_API_KEY;
    else process.env.LINEAR_API_KEY = previousKey;
    if (previousOffline === undefined)
      delete process.env.FACTORY_LINEAR_OFFLINE;
    else process.env.FACTORY_LINEAR_OFFLINE = previousOffline;
    if (previousAllow === undefined)
      delete process.env.FACTORY_LINEAR_ALLOW_NETWORK;
    else process.env.FACTORY_LINEAR_ALLOW_NETWORK = previousAllow;
  }
});

test("the Linear transport does not retry a 429 rate-limit response", async () => {
  const previousFetch = globalThis.fetch;
  const previousKey = process.env.LINEAR_API_KEY;
  const previousAllow = process.env.FACTORY_LINEAR_ALLOW_NETWORK;
  let calls = 0;
  process.env.LINEAR_API_KEY = "test-key";
  process.env.FACTORY_LINEAR_ALLOW_NETWORK = "1";
  globalThis.fetch = async () => {
    calls += 1;
    return new Response('{"errors":[{"message":"RATELIMITED"}]}', {
      status: 429,
      headers: {
        "x-ratelimit-requests-remaining": "0",
        "x-ratelimit-requests-reset": "1786539600",
      },
    });
  };

  try {
    let thrown = null;
    try {
      await gql("query { ping }", {}, { retries: 5 });
    } catch (err) {
      thrown = err;
    }
    expect(String(thrown?.message)).toContain("linear_rate_limited");
    // The raw header is a unix epoch; consumers get the ISO reset clock.
    expect(thrown?.resetAt).toBe(new Date(1786539600 * 1000).toISOString());
    expect(calls).toBe(1);
  } finally {
    globalThis.fetch = previousFetch;
    if (previousKey === undefined) delete process.env.LINEAR_API_KEY;
    else process.env.LINEAR_API_KEY = previousKey;
    if (previousAllow === undefined)
      delete process.env.FACTORY_LINEAR_ALLOW_NETWORK;
    else process.env.FACTORY_LINEAR_ALLOW_NETWORK = previousAllow;
  }
});

// ------------------------------------------------------------ label math ---
test("adding a label KEEPS the labels already on the ticket", () => {
  const ids = resolveLabelIds(
    ["type:bug", "area:api"],
    { add: ["ai:needs-review"] },
    LABELS,
  );
  expect(ids).toContain("l-bug");
  expect(ids).toContain("l-area");
  expect(ids).toContain("l-review");
  expect(ids).toHaveLength(3);
});

test("removing takes out only the named label", () => {
  const ids = resolveLabelIds(
    ["type:bug", "ai:agent-ready"],
    { remove: ["ai:agent-ready"] },
    LABELS,
  );
  expect(ids).toEqual(["l-bug"]);
});

test("unknown label names are dropped rather than sent as undefined ids", () => {
  // A stale label removed from the workspace must not become `undefined` in the
  // mutation array — Linear rejects the whole update, losing the state change.
  const ids = resolveLabelIds(
    ["type:bug", "area:deleted-label"],
    { add: [] },
    LABELS,
  );
  expect(ids).toEqual(["l-bug"]);
});

test("the result never contains duplicates", () => {
  const ids = resolveLabelIds(["type:bug"], { add: ["type:bug"] }, LABELS);
  expect(ids).toEqual(["l-bug"]);
});

// ----------------------------------------------------------------- claim ---
test("the claude harness maps to the label that actually exists in Linear", () => {
  // `claude` on the CLI is `agent:claude-code` in the workspace. Getting this
  // wrong fails silently: unresolved ids are filtered out, so the ticket simply
  // never records which harness holds it.
  expect(agentLabel("claude")).toBe("agent:claude-code");
  expect(agentLabel("codex")).toBe("agent:codex");
  expect(agentLabel("gemini")).toBe("agent:gemini");
});

test("claiming drops agent-ready and adds in-progress plus the harness label", () => {
  const { add, remove } = claimLabels(["ai:agent-ready", "type:bug"], "claude");
  expect(add).toEqual(["ai:in-progress", "agent:claude-code"]);
  expect(remove).toContain("ai:agent-ready");

  const ids = resolveLabelIds(
    ["ai:agent-ready", "type:bug"],
    { add, remove },
    LABELS,
  );
  expect(ids).toContain("l-prog");
  expect(ids).toContain("l-claude");
  expect(ids).toContain("l-bug"); // curated label survives
  expect(ids).not.toContain("l-ready"); // lifecycle flag replaced
});

test("re-claiming on a different harness does not leave two agent:* labels", () => {
  const { add, remove } = claimLabels(
    ["agent:codex", "ai:in-progress"],
    "claude",
  );
  expect(remove).toContain("agent:codex");
  const ids = resolveLabelIds(
    ["agent:codex", "ai:in-progress"],
    { add, remove },
    LABELS,
  );
  expect(ids).toContain("l-claude");
  expect(ids).not.toContain("l-codex");
});

// ------------------------------------------------------------ validation ---
test("type:chore is rejected with the list of values that work", () => {
  const bad = validateLabels(["type:chore"]);
  expect(bad).toHaveLength(1);
  expect(bad[0]).toContain("maintenance");
});

test("every documented type:* value passes", () => {
  expect(validateLabels(TYPE_LABELS.map((t) => `type:${t}`))).toEqual([]);
});

test("an unknown source:* is rejected; area:* is free-form and is not", () => {
  expect(validateLabels(["source:invented"])).toHaveLength(1);
  expect(validateLabels(["source:agent", "area:anything-goes"])).toEqual([]);
});

// -------------------------------------------------------------- rendering ---
test("formatTicket shows the fields the protocol acts on", () => {
  const text = formatTicket({
    identifier: "CLNT-616",
    title: "Fix login",
    url: "https://linear.app/x/CLNT-616",
    state: { name: "Todo" },
    assignee: null,
    labels: [{ name: "ai:agent-ready" }],
  });
  expect(text).toContain("CLNT-616");
  expect(text).toContain("Todo");
  expect(text).toContain("(unassigned)");
  expect(text).toContain("ai:agent-ready");
});

test("formatTicket still accepts Linear's { nodes } label wrapper", () => {
  const text = formatTicket({
    identifier: "CLNT-1",
    title: "x",
    labels: { nodes: [{ name: "type:bug" }] },
  });
  expect(text).toContain("type:bug");
});

// ------------------------------------------------------------- comments ---
test("formatComment formats author, timestamp, and body", () => {
  const text = formatComment({
    user: { id: "u-1", name: "Laszlo Racz" },
    createdAt: "2026-08-14T12:00:00.000Z",
    body: "## Handoff\n- PR: https://github.com/org/repo/pull/1\n- Verification: pass",
  });
  expect(text).toContain("Laszlo Racz");
  expect(text).toContain("2026-08-14T12:00:00.000Z");
  expect(text).toContain("## Handoff");
});

test("formatComment handles missing user and missing timestamp gracefully", () => {
  const text = formatComment({
    body: "Automated comment",
  });
  expect(text).toContain("(unknown)");
  expect(text).toContain("Automated comment");
});

test("formatComments handles empty comment list", () => {
  expect(formatComments([])).toBe("(no comments)");
  expect(formatComments({ comments: { nodes: [] } })).toBe("(no comments)");
});

test("formatComments joins multiple comments in chronological order with delimiter", () => {
  const comments = [
    {
      user: { name: "Alice" },
      createdAt: "2026-08-14T10:00:00.000Z",
      body: "First comment",
    },
    {
      user: { name: "Bob" },
      createdAt: "2026-08-14T11:00:00.000Z",
      body: "Second comment",
    },
  ];
  const text = formatComments(comments);
  expect(text).toContain("Alice");
  expect(text).toContain("First comment");
  expect(text).toContain("Bob");
  expect(text).toContain("Second comment");
  expect(text).toContain("---");
  expect(text.indexOf("Alice")).toBeLessThan(text.indexOf("Bob"));
});

test("formatComments accepts issue object containing comments nodes", () => {
  const issue = {
    identifier: "OPS-294",
    comments: {
      nodes: [
        {
          user: { name: "Charlie" },
          createdAt: "2026-08-14T12:00:00.000Z",
          body: "Testing issue comments wrapper",
        },
      ],
    },
  };
  const text = formatComments(issue);
  expect(text).toContain("Charlie");
  expect(text).toContain("Testing issue comments wrapper");
});

// ------------------------------------------------------- argument parsing ---
test("state label-only updates do not parse flag values as positional arguments", () => {
  expect(
    parsePositionalArgs([
      "state",
      "WM-250",
      "--add",
      "ai:needs-review",
      "--remove",
      "ai:in-progress",
    ]),
  ).toEqual(["WM-250"]);
});

test("state and label updates preserve the explicit state positional argument", () => {
  expect(
    parsePositionalArgs([
      "state",
      "WM-250",
      "In Review",
      "--add",
      "ai:needs-review",
    ]),
  ).toEqual(["WM-250", "In Review"]);
});

// ------------------------------------------------------- state comments ---
test("state posts its optional comment only after the transition succeeds", async () => {
  const calls = [];
  const cp = {
    async transition(...args) {
      calls.push(["transition", ...args]);
    },
    async comment(...args) {
      calls.push(["comment", ...args]);
    },
  };

  await transitionThenComment(
    cp,
    "WM-910",
    "Todo",
    { add: ["ai:agent-ready"], remove: [], unassign: false },
    "standard scope with focused verification",
  );

  expect(calls).toEqual([
    [
      "transition",
      "WM-910",
      "Todo",
      { add: ["ai:agent-ready"], remove: [], unassign: false },
    ],
    ["comment", "WM-910", "standard scope with focused verification"],
  ]);
});

test("state without a comment preserves transition-only behavior", async () => {
  const calls = [];
  const cp = {
    async transition(...args) {
      calls.push(["transition", ...args]);
    },
    async comment(...args) {
      calls.push(["comment", ...args]);
    },
  };

  await transitionThenComment(
    cp,
    "WM-910",
    "Todo",
    { add: [], remove: [], unassign: false },
    undefined,
  );

  expect(calls).toEqual([
    ["transition", "WM-910", "Todo", { add: [], remove: [], unassign: false }],
  ]);
});

test("state does not post a comment when the transition fails", async () => {
  const calls = [];
  const cp = {
    async transition() {
      calls.push("transition");
      throw new Error("transition rejected");
    },
    async comment() {
      calls.push("comment");
    },
  };

  await expect(
    transitionThenComment(cp, "WM-910", "Todo", {}, "do not post"),
  ).rejects.toThrow("transition rejected");
  expect(calls).toEqual(["transition"]);
});

test("state comment retry does not repeat a timed-out comment that landed", async () => {
  const calls = { transition: 0, comment: 0, listComments: 0 };
  const comments = [];
  const cp = {
    kind: "github",
    actor: { id: "factory-app" },
    async transition() {
      calls.transition += 1;
    },
    async comment(_key, body) {
      calls.comment += 1;
      comments.push({ body, user: { id: "factory-app" } });
      throw new Error("gh timed out after 15000ms");
    },
    async listComments() {
      calls.listComments += 1;
      return comments;
    },
  };

  await expect(
    transitionThenComment(cp, "WM-910", "Todo", {}, "explain the move"),
  ).resolves.toBeUndefined();
  expect(calls).toEqual({ transition: 1, comment: 1, listComments: 1 });
  expect(comments).toEqual([
    { body: "explain the move", user: { id: "factory-app" } },
  ]);
});

test("comment retry recognizes the clamped, stamped body that GitHub landed", async () => {
  const beforeAttribution = process.env.FACTORY_COMMENT_ATTRIBUTION;
  const beforeRunId = process.env.FACTORY_RUN_ID;
  process.env.FACTORY_COMMENT_ATTRIBUTION = "1";
  process.env.FACTORY_RUN_ID = "run-ticket-clamp";
  try {
    const calls = { comment: 0, listComments: 0 };
    const body = "x".repeat(70_000);
    const landed = clampGithubBody(stampRun(body));
    const cp = {
      kind: "github",
      async comment() {
        calls.comment += 1;
        throw new Error("gh timed out after 15000ms");
      },
      async listComments() {
        calls.listComments += 1;
        return [
          {
            body: landed,
          },
        ];
      },
    };

    await expect(commentWithRetry(cp, "WM-910", body)).resolves.toBeUndefined();
    expect(calls).toEqual({ comment: 1, listComments: 1 });
  } finally {
    if (beforeAttribution === undefined)
      delete process.env.FACTORY_COMMENT_ATTRIBUTION;
    else process.env.FACTORY_COMMENT_ATTRIBUTION = beforeAttribution;
    if (beforeRunId === undefined) delete process.env.FACTORY_RUN_ID;
    else process.env.FACTORY_RUN_ID = beforeRunId;
  }
});

// Production shape, not a fixture shape: a control plane that exposes no
// actor at all (linear, memory, or a github adapter whose identity read
// failed) still returns `user` on every listed comment. Missing identity must
// therefore refine nothing rather than veto the body match — otherwise every
// timed-out-but-landed comment is posted twice.
test("comment retry trusts the body match when the plane exposes no actor", async () => {
  const beforeAttribution = process.env.FACTORY_COMMENT_ATTRIBUTION;
  const beforeRunId = process.env.FACTORY_RUN_ID;
  process.env.FACTORY_COMMENT_ATTRIBUTION = "1";
  process.env.FACTORY_RUN_ID = "run-no-actor";
  try {
    const calls = { comment: 0, listComments: 0 };
    const body = "explain the move";
    const cp = {
      kind: "github",
      async comment() {
        calls.comment += 1;
        throw new Error("gh timed out after 15000ms");
      },
      async listComments() {
        calls.listComments += 1;
        return [{ body: clampGithubBody(stampRun(body)), user: { id: "123" } }];
      },
    };

    await expect(commentWithRetry(cp, "WM-910", body)).resolves.toBeUndefined();
    expect(calls).toEqual({ comment: 1, listComments: 1 });
  } finally {
    if (beforeAttribution === undefined)
      delete process.env.FACTORY_COMMENT_ATTRIBUTION;
    else process.env.FACTORY_COMMENT_ATTRIBUTION = beforeAttribution;
    if (beforeRunId === undefined) delete process.env.FACTORY_RUN_ID;
    else process.env.FACTORY_RUN_ID = beforeRunId;
  }
});

// The github adapter resolves its identity lazily, with a request; the guard
// must await that verb, not read a property that is always undefined on it.
test("comment retry awaits an async actor and re-posts on a real mismatch", async () => {
  const calls = { comment: 0, listComments: 0, actor: 0 };
  const cp = {
    kind: "github",
    async actor() {
      calls.actor += 1;
      return { id: "322488792", name: "watt-mind-factory[bot]" };
    },
    async comment() {
      calls.comment += 1;
      if (calls.comment === 1) throw new Error("gh timed out after 15000ms");
    },
    async listComments() {
      calls.listComments += 1;
      return [{ body: "explain the move", user: { id: "10578603" } }];
    },
  };

  await expect(
    commentWithRetry(cp, "WM-910", "explain the move"),
  ).resolves.toBeUndefined();
  expect(calls).toEqual({ comment: 2, listComments: 1, actor: 1 });
});

// An identity read that throws must degrade to the body match, never to a
// duplicate post.
test("comment retry falls back to the body match when the actor read fails", async () => {
  const calls = { comment: 0, listComments: 0 };
  const cp = {
    kind: "github",
    async actor() {
      throw new Error("github graphql timed out after 15000ms");
    },
    async comment() {
      calls.comment += 1;
      throw new Error("gh timed out after 15000ms");
    },
    async listComments() {
      calls.listComments += 1;
      return [{ body: "explain the move", user: { id: "123" } }];
    },
  };

  await expect(
    commentWithRetry(cp, "WM-910", "explain the move"),
  ).resolves.toBeUndefined();
  expect(calls).toEqual({ comment: 1, listComments: 1 });
});

test("comment retry does not mistake another actor's identical comment for ours", async () => {
  const calls = { comment: 0, listComments: 0 };
  const cp = {
    kind: "github",
    actor: { id: "factory-app" },
    async comment() {
      calls.comment += 1;
      if (calls.comment === 1) throw new Error("gh timed out after 15000ms");
    },
    async listComments() {
      calls.listComments += 1;
      return [{ body: "explain the move", user: { id: "human" } }];
    },
  };

  await expect(
    commentWithRetry(cp, "WM-910", "explain the move"),
  ).resolves.toBeUndefined();
  expect(calls).toEqual({ comment: 2, listComments: 1 });
});

// Ticket item (c) — a replayed transition must not re-post its rationale — is
// satisfied structurally: `transitionThenComment` retries the transition and
// the comment as two separate mutations, and routes the comment half through
// `commentWithRetry`, so the rationale can never reach `cp.comment` twice
// without the landed-check running. Exercise both halves timing out at once,
// which is the only shape in which the pairing could double-post.
test("a transition retried after its response times out posts its rationale once", async () => {
  const calls = { transition: 0, comment: 0, listComments: 0 };
  const posted = [];
  const cp = {
    kind: "github",
    actor: { id: "322488792" },
    async transition() {
      calls.transition += 1;
      if (calls.transition === 1) throw new Error("gh timed out after 15000ms");
    },
    async comment(_key, body) {
      calls.comment += 1;
      posted.push(body);
      // Landed on the timeline, then the response timed out.
      throw new Error("gh timed out after 15000ms");
    },
    async listComments() {
      calls.listComments += 1;
      return posted.map((body) => ({ body, user: { id: "322488792" } }));
    },
  };

  await expect(
    transitionThenComment(cp, "WM-910", "Todo", {}, "explain the move"),
  ).resolves.toBeUndefined();
  expect(calls).toEqual({ transition: 2, comment: 1, listComments: 1 });
  expect(posted).toEqual(["explain the move"]);
});

test("answer retries a timed-out comment without repeating its transition", async () => {
  const calls = { getTicket: 0, transition: 0, comment: 0, listComments: 0 };
  const comments = [];
  const cp = {
    kind: "linear",
    async getTicket() {
      calls.getTicket += 1;
      return { state: { name: "Blocked" } };
    },
    async transition() {
      calls.transition += 1;
    },
    async comment(_key, body) {
      calls.comment += 1;
      if (calls.comment === 1)
        throw new Error("linear graphql timed out after 15000ms");
      comments.push({ body });
    },
    async listComments() {
      calls.listComments += 1;
      return comments;
    },
  };

  await expect(
    answerTicket(cp, "WM-910", "the answer"),
  ).resolves.toBeUndefined();
  expect(calls).toEqual({
    getTicket: 1,
    transition: 1,
    comment: 2,
    listComments: 1,
  });
  expect(comments).toEqual([{ body: "the answer" }]);
});

test("triage retries its trailing comment without repeating its transition", async () => {
  const calls = { transition: 0, comment: 0, listComments: 0 };
  const comments = [];
  const cp = {
    kind: "linear",
    async transition() {
      calls.transition += 1;
    },
    async comment(_key, body) {
      calls.comment += 1;
      if (calls.comment === 1)
        throw new Error("linear graphql timed out after 15000ms");
      comments.push({ body });
    },
    async listComments() {
      calls.listComments += 1;
      return comments;
    },
  };

  await expect(
    triageTicket(cp, "WM-910", "scope needs revision"),
  ).resolves.toBeUndefined();
  expect(calls).toEqual({ transition: 1, comment: 2, listComments: 1 });
  expect(comments).toEqual([{ body: "scope needs revision" }]);
});

test("detail replacement retries a timed-out absolute write", async () => {
  const calls = { getTicket: 0, raw: 0 };
  const cp = {
    kind: "github",
    async getTicket() {
      calls.getTicket += 1;
      return { id: "issue-910", description: "old detail" };
    },
    async raw() {
      calls.raw += 1;
      if (calls.raw === 1)
        throw new Error("github graphql timed out after 15000ms");
      return { updateIssue: { issue: { id: "issue-910" } } };
    },
  };

  await expect(
    replaceTicketDetail(cp, "WM-910", "new detail"),
  ).resolves.toEqual({ replaced: true });
  expect(calls).toEqual({ getTicket: 1, raw: 2 });
});

test("ticket state and label reads retry one GraphQL timeout", async () => {
  const calls = { getTicket: 0, transition: 0 };
  const cp = {
    kind: "linear",
    async getTicket() {
      calls.getTicket += 1;
      if (calls.getTicket === 1)
        throw new Error("linear graphql timed out after 15000ms");
      return { labels: [] };
    },
    async transition() {
      calls.transition += 1;
      if (calls.transition === 1)
        throw new Error("linear graphql timed out after 15000ms");
    },
  };

  await expect(getTicketWithRetry(cp, "WM-910")).resolves.toEqual({
    labels: [],
  });
  await expect(
    retryControlPlaneMutation(cp, () => cp.transition("WM-910", "Todo")),
  ).resolves.toBeUndefined();
  expect(calls).toEqual({ getTicket: 2, transition: 2 });
});

test("unclaim retries its ticket read after a GraphQL timeout", async () => {
  const calls = { getTicket: 0, transition: [] };
  const cp = {
    kind: "linear",
    async getTicket() {
      calls.getTicket += 1;
      if (calls.getTicket === 1)
        throw new Error("linear graphql timed out after 15000ms");
      return { labels: [{ name: "ai:in-progress" }] };
    },
    async transition(...args) {
      calls.transition.push(args);
    },
  };

  await expect(unclaimTicket(cp, "WM-910")).resolves.toBeUndefined();
  expect(calls).toEqual({
    getTicket: 2,
    transition: [
      [
        "WM-910",
        "Todo",
        {
          add: ["ai:agent-ready"],
          remove: ["ai:in-progress", "ai:blocked"],
          unassign: true,
        },
      ],
    ],
  });
});

test("ticket timeout retry preserves non-timeout errors", async () => {
  const error = new Error("transition rejected");
  const cp = {
    kind: "linear",
    async transition() {
      throw error;
    },
  };

  await expect(
    retryControlPlaneMutation(cp, () => cp.transition("WM-910", "Todo")),
  ).rejects.toBe(error);
});

// ------------------------------------------------------------- file verb ---

function fileHarness(result) {
  const calls = [];
  const emitted = [];
  const exits = [];
  const cp = {
    async file(opts) {
      calls.push(opts);
      return result;
    },
  };
  const io = {
    emit: (obj, text) => emitted.push({ obj, text }),
    setExitCode: (code) => exits.push(code),
  };
  return { cp, calls, emitted, exits, io };
}

test("file surfaces control-plane warnings: warning line, ok:false, exit 1", async () => {
  const { cp, emitted, exits, io } = fileHarness({
    identifier: "watt-mind/factory#42",
    url: "https://github.com/watt-mind/factory/issues/42",
    warnings: [
      "watt-mind/factory#42 exists, but a follow-up write failed: boom",
    ],
  });
  const before = process.exitCode ?? 0;
  try {
    await fileTicket(
      cp,
      { team: "WM", title: "t", body: "", labels: [], state: "Triage" },
      io,
    );
  } finally {
    process.exitCode = before;
  }
  expect(emitted).toHaveLength(1);
  expect(emitted[0].obj).toMatchObject({
    ok: false,
    identifier: "watt-mind/factory#42",
    warnings: [expect.stringContaining("follow-up write failed")],
  });
  expect(emitted[0].text).toBe(
    "filed watt-mind/factory#42 in Triage  https://github.com/watt-mind/factory/issues/42\nwarning: watt-mind/factory#42 exists, but a follow-up write failed: boom",
  );
  expect(exits).toEqual([1]);
});

test("file sets process.exitCode=1 on warnings by default", async () => {
  const { cp, io } = fileHarness({
    identifier: "WM-1",
    url: "u",
    warnings: ["off the board"],
  });
  // Bun ignores `process.exitCode = undefined`, so restore to a number: a
  // stale 1 here would make the whole suite exit non-zero with 0 failures.
  const before = process.exitCode ?? 0;
  try {
    process.exitCode = 0;
    await fileTicket(
      cp,
      { team: "WM", title: "t", state: "Triage" },
      { emit: io.emit },
    );
    expect(process.exitCode).toBe(1);
  } finally {
    process.exitCode = before;
  }
});

test("file without warnings prints the clean line, ok:true, and leaves the exit code alone", async () => {
  const { cp, calls, emitted, exits, io } = fileHarness({
    identifier: "WM-2",
    url: "https://linear.app/wm/issue/WM-2",
  });
  await fileTicket(
    cp,
    { team: "WM", title: "t", body: "b", labels: ["type:bug"], state: "Todo" },
    io,
  );
  expect(emitted[0].obj).toEqual({
    ok: true,
    identifier: "WM-2",
    url: "https://linear.app/wm/issue/WM-2",
  });
  expect(emitted[0].text).toBe(
    "filed WM-2 in Todo  https://linear.app/wm/issue/WM-2",
  );
  expect(exits).toEqual([]);
  // No dedupe key: neither dedupeKey nor matchTitle reaches the control plane.
  expect(calls[0]).toEqual({
    team: "WM",
    title: "t",
    body: "b",
    labels: ["type:bug"],
    state: "Todo",
    projectId: undefined,
  });
  expect("dedupeKey" in calls[0]).toBe(false);
  expect("matchTitle" in calls[0]).toBe(false);
});

test("file --dedupe-key K passes dedupeKey:'K' with matchTitle:true", async () => {
  const { cp, calls, io } = fileHarness({ identifier: "WM-3", url: "u" });
  await fileTicket(
    cp,
    { team: "WM", title: "t", state: "Triage", dedupeKey: " K " },
    io,
  );
  expect(calls[0]).toMatchObject({ dedupeKey: "K", matchTitle: true });
});

test("file says 'reused' when the control plane deduplicated onto an existing issue", async () => {
  const { cp, emitted, exits, io } = fileHarness({
    identifier: "watt-mind/factory#7",
    url: "https://github.com/watt-mind/factory/issues/7",
    reused: true,
    warnings: ["reused closed issue #7: the dedupe key matched a closed issue"],
  });
  await fileTicket(
    cp,
    { team: "WM", title: "t", state: "Triage", dedupeKey: "run-1" },
    io,
  );
  expect(emitted[0].text).toBe(
    "reused watt-mind/factory#7 in Triage  https://github.com/watt-mind/factory/issues/7\nwarning: reused closed issue #7: the dedupe key matched a closed issue",
  );
  expect(emitted[0].obj).toMatchObject({ ok: false, reused: true });
  expect(exits).toEqual([1]);
});

test("values for other flags are not treated as positional arguments", () => {
  expect(
    parsePositionalArgs(["claim", "WM-250", "--agent", "codex", "--json"]),
  ).toEqual(["WM-250"]);
  expect(
    parsePositionalArgs([
      "file",
      "--team",
      "WM",
      "--title",
      "A title",
      "--todo",
    ]),
  ).toEqual([]);
  expect(
    parsePositionalArgs([
      "triage",
      "WM-313",
      "--comment",
      "Scope needs revision",
    ]),
  ).toEqual(["WM-313"]);
  expect(
    parsePositionalArgs(["answer", "WM-313", "Use the existing seam"]),
  ).toEqual(["WM-313", "Use the existing seam"]);
});

test("markdown bodies beginning with a horizontal rule stay positional", () => {
  expect(
    parsePositionalArgs(["detail", "WM-314", "---\n\n## Heading"]),
  ).toEqual(["WM-314", "---\n\n## Heading"]);
});

test("the end-of-options sentinel preserves arbitrary leading dashes", () => {
  expect(
    parsePositionalArgs(["answer", "WM-315", "--", "--word\nbody"]),
  ).toEqual(["WM-315", "--word\nbody"]);
  expect(
    parsePositionalArgs(["comment", "WM-316", "--", "---\n\n## Heading"]),
  ).toEqual(["WM-316", "---\n\n## Heading"]);
});

test("detail --replace keeps its Markdown body positional", () => {
  expect(
    parsePositionalArgs(["detail", "WM-318", "--replace", "## Heading"]),
  ).toEqual(["WM-318", "## Heading"]);
});

test("detail --replace uses each tracker's body replacement mutation", () => {
  expect(
    descriptionReplacementRequest("watt-mind/factory#42", "issue-id", "new"),
  ).toMatchObject({
    variables: { id: "issue-id", body: "new" },
    resultAt: ["updateIssue", "issue", "id"],
  });
  expect(
    descriptionReplacementRequest("CLNT-42", "issue-id", "new"),
  ).toMatchObject({
    variables: { id: "issue-id", description: "new" },
    resultAt: ["issueUpdate", "success"],
  });
});

test("detail --replace routes bare and #-prefixed GitHub numbers to GitHub, not Linear", () => {
  for (const identifier of ["1564", "#1564", " 1564 "]) {
    expect(
      descriptionReplacementRequest(identifier, "I_1", "new").resultAt,
    ).toEqual(["updateIssue", "issue", "id"]);
  }
});

test("detail --replace lets the control plane's kind override the identifier shape", () => {
  expect(
    descriptionReplacementRequest("CLNT-42", "I_1", "new", { kind: "github" })
      .resultAt,
  ).toEqual(["updateIssue", "issue", "id"]);
  expect(
    descriptionReplacementRequest("42", "lin-id", "new", { kind: "linear" })
      .resultAt,
  ).toEqual(["issueUpdate", "success"]);
});

test("replacementSucceeded treats success:false as a failure", () => {
  const at = ["issueUpdate", "success"];
  expect(replacementSucceeded({ issueUpdate: { success: false } }, at)).toBe(
    false,
  );
  expect(replacementSucceeded({ issueUpdate: { success: true } }, at)).toBe(
    true,
  );
  expect(replacementSucceeded({ data: { issueUpdate: {} } }, at)).toBe(false);
  expect(
    replacementSucceeded({ updateIssue: { issue: { id: "I_1" } } }, [
      "updateIssue",
      "issue",
      "id",
    ]),
  ).toBe(true);
});

test("unknown flags remain flags instead of becoming positional bodies", () => {
  expect(parsePositionalArgs(["detail", "WM-317", "--add-label"])).toEqual([
    "WM-317",
  ]);
});

// -------------------------------------------------------- label mutations ---
test("label edits support both addition and removal without touching other labels", () => {
  const current = ["type:bug", "area:api", "ai:in-progress"];
  const ids = resolveLabelIds(
    current,
    { add: ["ai:needs-review"], remove: ["ai:in-progress"] },
    LABELS,
  );
  expect(ids).toContain("l-bug");
  expect(ids).toContain("l-area");
  expect(ids).toContain("l-review");
  expect(ids).not.toContain("l-prog");
  expect(ids).toHaveLength(3);
});

test("closure check blocks ai:agent-ready when Owned Paths closure policy is incomplete", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "linear-closure-"));
  const repoPath = path.join(root, "repo");
  const previous = process.env.FACTORY_REPOS_ROOT;
  try {
    mkdirSync(path.join(root, "config"), { recursive: true });
    mkdirSync(path.join(repoPath, "event-runtime", "agents"), {
      recursive: true,
    });
    mkdirSync(path.join(repoPath, "event-runtime", "schemas"), {
      recursive: true,
    });
    writeFileSync(
      path.join(repoPath, "event-runtime", "agents", "triage-scan.json"),
      `${JSON.stringify({
        pins: { "event-runtime/schemas/triage-scan.output.json": "x" },
      })}\n`,
    );
    writeFileSync(
      path.join(root, "config", "repos.yaml"),
      `repos:\n  - name: wm\n    path: ${repoPath}\n    team: WM\n    project: Tests\n    owned_paths_policy:\n      direct:\n        - source: shared/**\n          requires:\n            - dist/**\n      pin_manifests:\n        - event-runtime/agents/*.json\n`,
    );

    process.env.FACTORY_REPOS_ROOT = root;
    __resetLinearReposCache();

    expect(
      closureCheckMessages({
        team: { key: "WM" },
        project: { name: "Tests" },
        description: "## Owned Paths\n- shared/**\n",
      }),
    ).toEqual([
      "Missing required Owned Paths entry: dist/** (required by shared/**)",
    ]);

    expect(
      closureCheckMessages({
        team: { key: "WM" },
        project: { name: "Tests" },
        description:
          "## Owned Paths\n- shared/**\n- event-runtime/schemas/triage-scan.output.json\n- dist/**\n",
      }),
    ).toEqual([
      "Missing required Owned Paths entry: event-runtime/agents/triage-scan.json (required by event-runtime/schemas/triage-scan.output.json from event-runtime/agents/triage-scan.json)",
    ]);

    __resetLinearReposCache();
  } finally {
    if (previous === undefined) delete process.env.FACTORY_REPOS_ROOT;
    else process.env.FACTORY_REPOS_ROOT = previous;
    __resetLinearReposCache();
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------- grep invariant ---
// Same shape as lib/forge's "nothing outside lib/forge/ spawns gh" check:
// new Linear GraphQL call sites must go through the adapter, not gql().
// WM-962 shrank this to the transport itself plus the adapter. Everything
// else reaches the tracker through `loadControlPlane()` — a typed verb where
// the contract models the question, `raw()` where it does not. Adding a name
// back here means a second transport with its own credential path and no
// shared retry/backoff, which is exactly what this invariant exists to stop.
const GQL_IMPORT_ALLOWED = new Set([
  "event-runtime/lib/linear.mjs",
  "lib/control-plane/linear.mjs",
  "orchestrator/reaper.mjs",
]);

test("no new call site imports gql outside lib/control-plane and the reaper transport", () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const proc = Bun.spawnSync({
    cmd: [
      "git",
      "grep",
      "-nE",
      // POSIX ERE, NOT PCRE: `git grep -E` does not support `\b`, so the
      // original pattern here matched nothing and this invariant passed
      // vacuously from the day it was written (found while shrinking the
      // allowlist in WM-962). Spell the word boundary explicitly.
      String.raw`import \{[^}]*(^|[^a-zA-Z])gql([^a-zA-Z]|$)`,
      "--",
      "orchestrator",
      "lib",
      "event-runtime",
      "tools",
    ],
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
  });
  const hits = (proc.stdout?.toString() || "")
    .split("\n")
    .filter(Boolean)
    .filter((line) => {
      const file = line.split(":")[0];
      return !GQL_IMPORT_ALLOWED.has(file) && !file.endsWith(".test.mjs");
    });
  expect(hits).toEqual([]);
});

test("the gql grep invariant can actually match (it once could not)", () => {
  // The check above is only worth having if its pattern works. It shipped
  // with `\b`, which `git grep -E` (POSIX ERE) does not implement, so it
  // silently matched nothing. Assert the pattern still finds the known
  // allowlisted importers — if this returns nothing, the invariant above is
  // vacuous again regardless of what it reports.
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const proc = Bun.spawnSync({
    cmd: [
      "git",
      "grep",
      "-lE",
      String.raw`import \{[^}]*(^|[^a-zA-Z])gql([^a-zA-Z]|$)`,
      "--",
      "orchestrator",
      "lib",
      "event-runtime",
      "tools",
    ],
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
  });
  const files = (proc.stdout?.toString() || "").split("\n").filter(Boolean);
  expect(files).toContain("lib/control-plane/linear.mjs");
  expect(files.length).toBeGreaterThan(0);
});

// ------------------------------------------------ repo resolution (WM-1007) ---
// The CLI must know which repos.yaml entry an invocation is about, because
// that entry decides which control plane the verb talks to. The worktree case
// is the one that matters: every dispatched agent runs from
// <worktree_root>/<TICKET>, never from `path`.
test("resolveRepoName matches the checkout, the worktree root, and --repo", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "linear-reporesolve-"));
  const previous = process.env.FACTORY_REPOS_ROOT;
  try {
    mkdirSync(path.join(root, "config"), { recursive: true });
    const alphaPath = path.join(root, "alpha");
    const alphaWt = path.join(root, "wt", "alpha");
    const betaPath = path.join(root, "beta");
    writeFileSync(
      path.join(root, "config", "repos.yaml"),
      `repos:\n  - name: alpha\n    path: ${alphaPath}\n    worktree_root: ${alphaWt}\n  - name: beta\n    path: ${betaPath}\n`,
    );
    process.env.FACTORY_REPOS_ROOT = root;
    __resetLinearReposCache();

    // cwd inside the checkout
    expect(resolveRepoName({ cwd: alphaPath, repoFlag: undefined })).toBe(
      "alpha",
    );
    expect(
      resolveRepoName({
        cwd: path.join(alphaPath, "lib"),
        repoFlag: undefined,
      }),
    ).toBe("alpha");
    // cwd inside a WORKTREE — resolves via worktree_root, not path
    expect(
      resolveRepoName({
        cwd: path.join(alphaWt, "WM-1007"),
        repoFlag: undefined,
      }),
    ).toBe("alpha");
    // a different repo
    expect(resolveRepoName({ cwd: betaPath, repoFlag: undefined })).toBe(
      "beta",
    );
    // nothing matches -> null, so the caller falls back to policy
    expect(
      resolveRepoName({ cwd: os.tmpdir(), repoFlag: undefined }),
    ).toBeNull();
    // an explicit flag wins over cwd
    expect(resolveRepoName({ cwd: alphaPath, repoFlag: "beta" })).toBe("beta");
    // a bad flag is the operator's mistake, not a silent fallback
    expect(() => resolveRepoName({ cwd: alphaPath, repoFlag: "nope" })).toThrow(
      /unknown --repo "nope"/,
    );
    // a prefix that is not a path boundary must not match
    expect(
      resolveRepoName({ cwd: `${alphaPath}-other`, repoFlag: undefined }),
    ).toBeNull();
  } finally {
    if (previous === undefined) delete process.env.FACTORY_REPOS_ROOT;
    else process.env.FACTORY_REPOS_ROOT = previous;
    __resetLinearReposCache();
    rmSync(root, { recursive: true, force: true });
  }
});

test("factory exposes `ticket`, and `linear` as a deprecated alias", () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const script = readFileSync(path.join(root, "bin", "factory"), "utf8");
  expect(script).toContain("ticket)");
  expect(script).toContain("tools/ticket.mjs");
  // The alias must survive until the prompt sweep lands, or dispatch breaks.
  expect(script).toContain("linear)");
  expect(script).toMatch(/factory linear is deprecated/);
});

const GH975_REPOS = new Map([
  ["factory", { name: "factory", github: "watt-mind/factory" }],
  ["legalease", { name: "legalease", github: "watt-mind/legalease" }],
]);

test("resolveRepoNameFromTicket: owner/repo#N resolves the matching registry entry (GH-975)", () => {
  expect(resolveRepoNameFromTicket("watt-mind/factory#975", GH975_REPOS)).toBe(
    "factory",
  );
});

test("resolveRepoNameFromTicket: case-insensitive on the github slug", () => {
  expect(resolveRepoNameFromTicket("Watt-Mind/Factory#1", GH975_REPOS)).toBe(
    "factory",
  );
});

test("resolveRepoNameFromTicket: configured repository names resolve case-insensitively", () => {
  expect(resolveRepoNameFromTicket("factory#7", GH975_REPOS)).toBe("factory");
  expect(resolveRepoNameFromTicket("Factory#7", GH975_REPOS)).toBe("factory");
});

test("normalizeTicketRef: both configured GitHub spellings use the full slug", () => {
  expect(normalizeTicketRef("factory#7", GH975_REPOS)).toBe(
    "watt-mind/factory#7",
  );
  expect(normalizeTicketRef("Watt-Mind/Factory#7", GH975_REPOS)).toBe(
    "watt-mind/factory#7",
  );
});

test("resolveRepoNameFromTicket: linear-style and bare ids resolve nothing", () => {
  expect(resolveRepoNameFromTicket("WM-123", GH975_REPOS)).toBeNull();
  expect(resolveRepoNameFromTicket("975", GH975_REPOS)).toBeNull();
  expect(resolveRepoNameFromTicket(undefined, GH975_REPOS)).toBeNull();
  expect(resolveRepoNameFromTicket("nope#7", GH975_REPOS)).toBeNull();
});

test("resolveRepoNameForFile: --from chooses its GitHub repo and refuses an ambiguous workspace", () => {
  expect(
    resolveRepoNameForFile({
      cwd: os.tmpdir(),
      repos: GH975_REPOS,
      repoFlag: undefined,
      fromFlag: "watt-mind/factory#975",
    }),
  ).toBe("factory");
  expect(
    resolveRepoNameForFile({
      cwd: os.tmpdir(),
      repos: GH975_REPOS,
      repoFlag: undefined,
      fromFlag: undefined,
    }),
  ).toBeNull();
});

test("resolveRepoNameForFile: a Linear-style --from falls through to cwd instead of terminating", () => {
  const repos = new Map([
    [
      "factory",
      { name: "factory", path: "/srv/factory", github: "watt-mind/factory" },
    ],
  ]);
  // Unresolvable cwd: the Linear id names no repository, so nothing resolves.
  expect(
    resolveRepoNameForFile({
      cwd: os.tmpdir(),
      repos,
      repoFlag: undefined,
      fromFlag: "CLNT-616",
    }),
  ).toBeNull();
  // Inside a configured checkout the same flag lets cwd decide.
  expect(
    resolveRepoNameForFile({
      cwd: "/srv/factory/tools",
      repos,
      repoFlag: undefined,
      fromFlag: "CLNT-616",
    }),
  ).toBe("factory");
});

/**
 * Spawn `ticket.mjs file` against an ephemeral instance root whose cwd is
 * outside every configured repository. `gh` is shadowed by a stub that logs
 * its arguments and fails, and HOME points at the fixture so no operator
 * Linear key leaks in: each route therefore ends in a deterministic, offline
 * failure that identifies which control plane was reached.
 */
function spawnTicketOutsideRepo(args, { controlPlane } = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), "ticket-file-route-"));
  const workspace = path.join(root, "workspace");
  const bin = path.join(root, "bin");
  const ghLog = path.join(root, "gh.log");
  const cliRoot = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "..",
  );
  try {
    mkdirSync(path.join(root, "config"), { recursive: true });
    mkdirSync(workspace);
    mkdirSync(bin);
    writeFileSync(
      path.join(bin, "gh"),
      [
        "#!/bin/sh",
        `printf '%s\n' "$*" >> "${ghLog}"`,
        'echo "stub gh: offline" >&2',
        "exit 1",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    // The default (repo-less) plane is read from policy.yaml, as in a real
    // instance root; the fixture pins it to Linear.
    writeFileSync(
      path.join(root, "config", "policy.yaml"),
      "controlPlane:\n  kind: linear\n",
    );
    writeFileSync(
      path.join(root, "config", "repos.yaml"),
      `repos:\n  - name: factory\n    path: ${path.join(root, "repo")}\n    github: watt-mind/factory\n` +
        (controlPlane ? `    control_plane: ${controlPlane}\n` : ""),
    );
    const env = { ...process.env, FACTORY_REPOS_ROOT: root, HOME: root };
    env.PATH = `${bin}${path.delimiter}${env.PATH ?? ""}`;
    for (const name of Object.keys(env)) {
      if (
        name === "LINEAR_API_KEY" ||
        name === "GH_TOKEN" ||
        name === "GITHUB_TOKEN" ||
        name.startsWith("FACTORY_GH_APP_")
      )
        delete env[name];
    }
    const result = Bun.spawnSync({
      cmd: ["bun", path.join(cliRoot, "tools", "ticket.mjs"), ...args],
      cwd: workspace,
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    return {
      exitCode: result.exitCode,
      stderr: result.stderr.toString(),
      ghCalls: existsSync(ghLog) ? readFileSync(ghLog, "utf8") : "",
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const spawnFileOutsideRepo = (args, options) =>
  spawnTicketOutsideRepo(["file", ...args], options);

test("queue --repo rejects an unknown repository before reporting queue usage", () => {
  const result = spawnTicketOutsideRepo(["queue", "--repo", "nosuch"]);
  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain('unknown --repo "nosuch"');
  expect(result.stderr).toContain("known: factory");
  expect(result.stderr).not.toContain("usage: queue");
  expect(result.ghCalls).toBe("");
});

test("file refuses an unresolvable workspace with both routing flags", () => {
  const result = spawnFileOutsideRepo(["--title", "finding"]);
  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain("--repo <name> or --from <owner/repo#N>");
  expect(result.ghCalls).toBe("");
});

test("file --from <Linear-id> --team reaches the Linear plane from an unresolvable workspace", () => {
  const result = spawnFileOutsideRepo([
    "--from",
    "CLNT-616",
    "--team",
    "CLNT",
    "--title",
    "finding",
  ]);
  expect(result.exitCode).toBe(LINEAR_OFFLINE_GUARD_EXIT);
  // The default (Linear) plane was selected, but offline mode wins before
  // credential lookup so the operator gets an actionable refusal instead.
  expect(result.stderr).toContain(
    "linear_offline_guard: Linear network access is disabled by FACTORY_LINEAR_OFFLINE=1",
  );
  expect(result.stderr).toContain("FACTORY_LINEAR_ALLOW_NETWORK=1");
  expect(result.stderr).not.toContain("LINEAR_API_KEY not found");
  expect(result.stderr).not.toContain("--repo <name> or --from <owner/repo#N>");
  expect(result.ghCalls).toBe("");
});

test("file --from owner/repo#N reaches that repository's GitHub plane without --team", () => {
  const result = spawnFileOutsideRepo(
    ["--from", "watt-mind/factory#1", "--title", "finding"],
    { controlPlane: "github" },
  );
  expect(result.exitCode).toBe(1);
  expect(result.stderr).not.toContain("--repo <name> or --from <owner/repo#N>");
  expect(result.stderr).not.toContain("usage: file");
  // The GitHub adapter bound to watt-mind/factory and asked gh for its labels.
  expect(result.ghCalls).toContain("repos/watt-mind/factory/labels");
});

test("file without --title reports usage before any routing", () => {
  const result = spawnFileOutsideRepo(["--body", "no title"]);
  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain("usage: file --title");
  expect(result.stderr).not.toContain("--repo <name> or --from <owner/repo#N>");
});

test("unknown GitHub-shaped ticket refs fail before a control-plane transport", () => {
  const result = spawnTicketOutsideRepo(["labels", "nope#7", "--remove", "x"]);
  expect(result.exitCode).toBe(2);
  expect(result.stderr).toContain('unrecognised ticket ref "nope#7"');
  expect(result.stderr).toContain("<owner>/<repo>#N or <repo-name>#N");
  expect(result.ghCalls).toBe("");
});

test("verbs missing the ticket argument report usage before ref normalisation", () => {
  for (const verb of ["comments", "unclaim", "labels"]) {
    const result = spawnTicketOutsideRepo([verb]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain(`usage: ${verb} <ISSUE-ID>`);
    expect(result.stderr).not.toContain("unrecognised ticket ref");
    expect(result.ghCalls).toBe("");
  }
});

test("short configured GitHub refs reach the adapter as full identifiers", () => {
  const result = spawnTicketOutsideRepo(
    ["labels", "factory#7", "--remove", "x"],
    { controlPlane: "github" },
  );
  expect(result.exitCode).toBe(1);
  expect(result.ghCalls).toContain("repos/watt-mind/factory/issues/7");
  expect(result.ghCalls).not.toContain("factory#7");
});

// ----------------------------------- instance config resolution (GH-975) ---
// Every ticket verb acts on instance-local control-plane state, so the CLI must
// resolve which operator checkout owns `config/repos.yaml` BEFORE it touches
// cwd or the ticket identifier. A dispatched agent runs from an ephemeral
// runtime workspace that has no `config/repos.yaml`; it receives the operator
// checkout through `FACTORY_ROOT`, and resolution must honour that rather than
// falling back to the executing agent's own checkout (which would point at the
// tracked example config and misroute a real GitHub ticket into a Linear
// lookup).
function makeConfiguredRoot(label) {
  const root = mkdtempSync(path.join(os.tmpdir(), label));
  mkdirSync(path.join(root, "config"), { recursive: true });
  writeFileSync(
    path.join(root, "config", "repos.yaml"),
    "repos:\n  - name: wm\n    path: /nonexistent\n",
  );
  return root;
}

test("instanceConfigRoot uses FACTORY_ROOT when the execution checkout lacks config/repos.yaml", () => {
  const factoryRoot = makeConfiguredRoot("ticket-facroot-");
  // The execution checkout is a bare workspace with no config/ at all — the
  // exact shape of a dispatched runtime workspace under ~/.factory.
  const checkoutRoot = mkdtempSync(path.join(os.tmpdir(), "ticket-checkout-"));
  try {
    // The bare checkout on its own is not a valid instance config root...
    expect(() => instanceConfigRoot({ env: {}, checkoutRoot })).toThrow(
      InstanceConfigMissingError,
    );
    // ...but FACTORY_ROOT names the operator checkout that owns the config.
    expect(
      instanceConfigRoot({ env: { FACTORY_ROOT: factoryRoot }, checkoutRoot }),
    ).toBe(path.resolve(factoryRoot));
  } finally {
    rmSync(factoryRoot, { recursive: true, force: true });
    rmSync(checkoutRoot, { recursive: true, force: true });
  }
});

test("instanceConfigRoot: FACTORY_REPOS_ROOT is the explicit override, ahead of FACTORY_ROOT", () => {
  const reposRoot = makeConfiguredRoot("ticket-reposroot-");
  const factoryRoot = makeConfiguredRoot("ticket-facroot2-");
  try {
    expect(
      instanceConfigRoot({
        env: { FACTORY_REPOS_ROOT: reposRoot, FACTORY_ROOT: factoryRoot },
        checkoutRoot: "/nonexistent",
      }),
    ).toBe(path.resolve(reposRoot));
  } finally {
    rmSync(reposRoot, { recursive: true, force: true });
    rmSync(factoryRoot, { recursive: true, force: true });
  }
});

test("instanceConfigRoot throws instance_config_missing when no instance config is available", () => {
  // No override env and a checkout without config/repos.yaml: a syntactically
  // valid fallback is exactly what must NOT happen here, so this is an explicit
  // refusal rather than a silent default-plane lookup.
  const checkoutRoot = mkdtempSync(path.join(os.tmpdir(), "ticket-noconfig-"));
  try {
    let thrown;
    try {
      instanceConfigRoot({ env: {}, checkoutRoot });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(InstanceConfigMissingError);
    expect(thrown.code).toBe("instance_config_missing");
    expect(thrown.message).toContain("instance_config_missing");
    expect(thrown.message).toContain(
      path.join(path.resolve(checkoutRoot), "config", "repos.yaml"),
    );
  } finally {
    rmSync(checkoutRoot, { recursive: true, force: true });
  }
});

/**
 * Run `ticket.mjs detail <n> --replace` from inside a GitHub-plane repository
 * against a stub `gh` on PATH that answers the reads the adapter makes and
 * records every call (arguments and stdin) so the test can see which
 * mutation the CLI actually issued.
 */
function spawnDetailReplaceAgainstStubGh(args, { body }) {
  const root = mkdtempSync(path.join(os.tmpdir(), "ticket-detail-replace-"));
  const repoDir = path.join(root, "repo");
  const bin = path.join(root, "bin");
  const ghLog = path.join(root, "gh.log");
  const stdinLog = path.join(root, "gh-stdin.log");
  const cliRoot = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "..",
  );
  const issue = JSON.stringify({
    number: 1564,
    node_id: "I_1564",
    title: "respec me",
    body: "## Owned Paths\n\n- old/path.mjs\n",
    state: "open",
    html_url: "https://github.com/watt-mind/factory/issues/1564",
    labels: [],
    user: { login: "owner" },
    author_association: "OWNER",
  });
  const project = JSON.stringify({
    data: {
      repository: {
        projectsV2: {
          nodes: [
            {
              id: "P_1",
              title: "Factory",
              field: {
                id: "F_1",
                options: [{ id: "o_todo", name: "Todo" }],
              },
            },
          ],
        },
      },
    },
  });
  try {
    mkdirSync(path.join(root, "config"), { recursive: true });
    mkdirSync(repoDir);
    mkdirSync(bin);
    writeFileSync(
      path.join(bin, "gh"),
      [
        "#!/bin/sh",
        'input=""',
        'for a in "$@"; do [ "$a" = "-" ] && input=$(cat); done',
        `printf '%s\n' "$*" >> "${ghLog}"`,
        `printf '%s\n' "$input" >> "${stdinLog}"`,
        'case "$*" in',
        "  *graphql*)",
        '    case "$input" in',
        `      *updateIssue*) printf '%s\\n' '{"data":{"updateIssue":{"issue":{"id":"I_1564"}}}}' ;;`,
        `      *FindRepoProject*) printf '%s\\n' '${project}' ;;`,
        `      *ProjectItems*) printf '%s\\n' '{"data":{"node":{"items":{"nodes":[],"pageInfo":{"hasNextPage":false,"endCursor":null}}}}}' ;;`,
        `      *) printf '%s\\n' '{"data":{}}' ;;`,
        "    esac ;;",
        `  *issues/1564/comments*) printf '%s\\n' '[]' ;;`,
        `  *issues/1564*) printf '%s\\n' '${issue}' ;;`,
        `  *) printf '%s\\n' '{}' ;;`,
        "esac",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    writeFileSync(
      path.join(root, "config", "policy.yaml"),
      "controlPlane:\n  kind: github\n",
    );
    writeFileSync(
      path.join(root, "config", "repos.yaml"),
      `repos:\n  - name: factory\n    path: ${repoDir}\n    github: watt-mind/factory\n    control_plane: github\n`,
    );
    const env = { ...process.env, FACTORY_REPOS_ROOT: root, HOME: root };
    env.PATH = `${bin}${path.delimiter}${env.PATH ?? ""}`;
    for (const name of Object.keys(env)) {
      if (
        name === "LINEAR_API_KEY" ||
        name === "GH_TOKEN" ||
        name === "GITHUB_TOKEN" ||
        name.startsWith("FACTORY_GH_APP_")
      )
        delete env[name];
    }
    const result = Bun.spawnSync({
      cmd: [
        "bun",
        path.join(cliRoot, "tools", "ticket.mjs"),
        "detail",
        ...args,
        "--",
        body,
      ],
      cwd: repoDir,
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    return {
      exitCode: result.exitCode,
      stdout: result.stdout.toString(),
      stderr: result.stderr.toString(),
      ghCalls: existsSync(ghLog) ? readFileSync(ghLog, "utf8") : "",
      ghStdin: existsSync(stdinLog) ? readFileSync(stdinLog, "utf8") : "",
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("detail <bare number> --replace on a GitHub repo issues the GitHub updateIssue mutation", () => {
  const result = spawnDetailReplaceAgainstStubGh(["1564", "--replace"], {
    body: "## Owned Paths\n\n- new/path.mjs\n",
  });
  expect(result.stderr).toBe("");
  expect(result.exitCode).toBe(0);
  expect(result.stdout).toContain("detail replaced");
  expect(result.ghCalls).toContain("repos/watt-mind/factory/issues/1564");
  const mutations = result.ghStdin
    .split("\n")
    .filter((line) => line.includes("mutation"));
  expect(mutations).toHaveLength(1);
  expect(mutations[0]).toContain("updateIssue");
  expect(mutations[0]).not.toContain("issueUpdate");
  expect(JSON.parse(mutations[0]).variables).toEqual({
    id: "I_1564",
    body: "## Owned Paths\n\n- new/path.mjs",
  });
});

test("detail --replace with an unchanged body issues no mutation", () => {
  const result = spawnDetailReplaceAgainstStubGh(["#1564", "--replace"], {
    body: "## Owned Paths\n\n- old/path.mjs\n",
  });
  expect(result.stderr).toBe("");
  expect(result.exitCode).toBe(0);
  expect(result.stdout).toContain("already matches");
  expect(result.ghStdin).not.toContain("mutation");
});

test("parsePositionalArgs treats --pr and --merge-sha as value flags", () => {
  expect(
    parsePositionalArgs([
      "state",
      "WM-123",
      "Done",
      "--pr",
      "456",
      "--merge-sha",
      "abcdef1",
      "--comment",
      "Merged in #456",
    ]),
  ).toEqual(["WM-123", "Done"]);
  expect(
    parsePositionalArgs([
      "state",
      "watt-mind/factory#789",
      "Done",
      "--merge-sha",
      "0123456789abcdef0123456789abcdef01234567",
      "--pr",
      "https://github.com/watt-mind/factory/pull/789",
    ]),
  ).toEqual(["watt-mind/factory#789", "Done"]);
});

test("doneCheckMessages preserves backwards compatibility and validates SHA and PR metadata", () => {
  expect(doneCheckMessages()).toEqual([]);
  expect(doneCheckMessages({ mergeSha: null, pr: null })).toEqual([]);

  // Valid mergeSha alone
  expect(doneCheckMessages({ mergeSha: "abcdef1" })).toEqual([]);
  expect(
    doneCheckMessages({
      mergeSha: "  ABCDEF1234567890ABCDEF1234567890ABCDEF12  ",
    }),
  ).toEqual([]);

  // Invalid mergeSha values
  for (const bad of ["", "   ", "HEAD", "pending", "abc123", "zzzzzzz"]) {
    const msgs = doneCheckMessages({ mergeSha: bad });
    expect(msgs.length).toBeGreaterThan(0);
  }

  // prError / missing prInfo
  expect(
    doneCheckMessages({ pr: "123", prError: new Error("HTTP 404") })[0],
  ).toContain("HTTP 404");
  expect(doneCheckMessages({ pr: "123", prInfo: null }).length).toBeGreaterThan(
    0,
  );

  // OPEN and CLOSED PR rejections
  const openMsgs = doneCheckMessages({
    pr: "123",
    prInfo: { state: "OPEN", mergeCommitOid: "abcdef1234567890" },
  });
  expect(openMsgs.some((m) => m.includes("OPEN"))).toBe(true);

  const closedMsgs = doneCheckMessages({
    pr: "123",
    prInfo: { state: "CLOSED", mergeCommitOid: null },
  });
  expect(closedMsgs.some((m) => m.includes("CLOSED"))).toBe(true);

  // MERGED PR without a valid merge commit SHA
  expect(
    doneCheckMessages({
      pr: "123",
      prInfo: { state: "MERGED" },
    }).length,
  ).toBeGreaterThan(0);
  expect(
    doneCheckMessages({
      pr: "123",
      prInfo: { state: "MERGED", merge_commit_sha: "bad-sha" },
    }).length,
  ).toBeGreaterThan(0);

  // SHA mismatch across mergeCommitOid, mergeCommit.oid, and merge_commit_sha
  expect(
    doneCheckMessages({
      mergeSha: "deadbee",
      pr: "123",
      prInfo: {
        state: "MERGED",
        mergeCommitOid: "cafe1234567890abcdef",
      },
    }).length,
  ).toBeGreaterThan(0);
  expect(
    doneCheckMessages({
      mergeSha: "deadbee",
      pr: "123",
      prInfo: {
        state: "MERGED",
        mergeCommit: { oid: "cafe1234567890abcdef" },
      },
    }).length,
  ).toBeGreaterThan(0);

  // MERGED PR + matching SHA acceptance (full case-insensitive and >=7 char prefix)
  expect(
    doneCheckMessages({
      mergeSha: "ABCDEF1",
      pr: "123",
      prInfo: {
        state: "MERGED",
        mergeCommitOid: "abcdef1234567890abcdef1234567890abcdef12",
      },
    }),
  ).toEqual([]);
  expect(
    doneCheckMessages({
      mergeSha: "abcdef1234567890abcdef1234567890abcdef12",
      pr: "#123",
      prInfo: {
        state: "MERGED",
        mergeCommit: { oid: "ABCDEF1234567890ABCDEF1234567890ABCDEF12" },
      },
    }),
  ).toEqual([]);
  expect(
    doneCheckMessages({
      mergeSha: "abcdef1",
      pr: "https://github.com/watt-mind/factory/pull/123",
      prInfo: {
        state: "MERGED",
        merge_commit_sha: "abcdef1234567890abcdef1234567890abcdef12",
      },
    }),
  ).toEqual([]);
  expect(
    doneCheckMessages({
      pr: "123",
      prInfo: {
        state: "MERGED",
        merge_commit_sha: "abcdef1234567890abcdef1234567890abcdef12",
      },
    }),
  ).toEqual([]);
});

function spawnStateAgainstStubGh(args, { pullJson }) {
  const rawRoot = mkdtempSync(path.join(os.tmpdir(), "ticket-state-guard-"));
  const root = realpathSync(rawRoot);
  const repoDir = path.join(root, "repo");
  const bin = path.join(root, "bin");
  const ghLog = path.join(root, "gh.log");
  const cliRoot = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "..",
  );
  const issue = JSON.stringify({
    number: 1564,
    node_id: "I_1564",
    title: "verify done guard",
    body: "## Owned Paths\n\n- tools/ticket.mjs\n",
    state: "open",
    html_url: "https://github.com/watt-mind/factory/issues/1564",
    labels: [],
    user: { login: "owner" },
    author_association: "OWNER",
  });
  const project = JSON.stringify({
    data: {
      repository: {
        projectsV2: {
          nodes: [
            {
              id: "P_1",
              title: "Factory",
              field: {
                id: "F_1",
                options: [
                  { id: "o_todo", name: "Todo" },
                  { id: "o_done", name: "Done" },
                ],
              },
            },
          ],
        },
      },
    },
  });
  const projectItems = JSON.stringify({
    data: {
      node: {
        items: {
          nodes: [
            {
              id: "PVTI_1",
              content: {
                number: 1564,
                repository: { nameWithOwner: "watt-mind/factory" },
              },
              fieldValueByName: { name: "In Review" },
            },
          ],
          pageInfo: { hasNextPage: false, endCursor: null },
        },
      },
    },
  });
  try {
    mkdirSync(path.join(root, "config"), { recursive: true });
    mkdirSync(repoDir);
    mkdirSync(bin);
    writeFileSync(
      path.join(bin, "gh"),
      [
        "#!/bin/sh",
        'input=""',
        'for a in "$@"; do [ "$a" = "-" ] && input=$(cat); done',
        `printf '%s\\n' "$*" >> "${ghLog}"`,
        'case "$*" in',
        "  *graphql*)",
        '    case "$input" in',
        `      *FindRepoProject*) printf '%s\\n' '${project}' ;;`,
        `      *ProjectItems*) printf '%s\\n' '${projectItems}' ;;`,
        `      *updateProjectV2ItemFieldValue*) printf '%s\\n' '{"data":{"updateProjectV2ItemFieldValue":{"projectV2Item":{"id":"PVTI_1"}}}}' ;;`,
        `      *) printf '%s\\n' '{"data":{}}' ;;`,
        "    esac ;;",
        `  *pulls/123*) printf '%s\\n' '${JSON.stringify(pullJson)}' ;;`,
        `  *issues/1564/comments*) printf '%s\\n' '[]' ;;`,
        `  *issues/1564*) printf '%s\\n' '${issue}' ;;`,
        `  *) printf '%s\\n' '{}' ;;`,
        "esac",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    writeFileSync(
      path.join(root, "config", "policy.yaml"),
      "controlPlane:\n  kind: github\nforge:\n  kind: github\n",
    );
    writeFileSync(
      path.join(root, "config", "repos.yaml"),
      `repos:\n  - name: factory\n    path: ${repoDir}\n    github: watt-mind/factory\n    control_plane: github\n    project: Factory\n`,
    );
    const env = { ...process.env, FACTORY_REPOS_ROOT: root, HOME: root };
    env.PATH = `${bin}${path.delimiter}${env.PATH ?? ""}`;
    for (const name of Object.keys(env)) {
      if (
        name === "LINEAR_API_KEY" ||
        name === "GH_TOKEN" ||
        name === "GITHUB_TOKEN" ||
        name.startsWith("FACTORY_GH_APP_")
      )
        delete env[name];
    }
    const result = Bun.spawnSync({
      cmd: ["bun", path.join(cliRoot, "tools", "ticket.mjs"), "state", ...args],
      cwd: repoDir,
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    return {
      exitCode: result.exitCode,
      stdout: result.stdout.toString(),
      stderr: result.stderr.toString(),
      ghCalls: existsSync(ghLog) ? readFileSync(ghLog, "utf8") : "",
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("CLI state guard enforces --pr and --merge-sha on Done transitions", () => {
  const mergedPull = {
    number: 123,
    state: "closed",
    merged_at: "2026-11-15T19:00:00Z",
    merge_commit_sha: "abcdef1234567890abcdef1234567890abcdef12",
    html_url: "https://github.com/watt-mind/factory/pull/123",
    head: { ref: "feat/1564", sha: "1111111111111111111111111111111111111111" },
    base: { ref: "develop" },
  };
  const openPull = {
    ...mergedPull,
    state: "open",
    merged_at: null,
  };

  // Non-Done transition rejects --pr and --merge-sha without touching tracker
  const nonDone = spawnStateAgainstStubGh(
    ["watt-mind/factory#1564", "In Review", "--pr", "123"],
    { pullJson: mergedPull },
  );
  expect(nonDone.exitCode).toBe(1);
  expect(nonDone.stderr).toContain('only valid on transitions to "Done"');
  expect(nonDone.ghCalls).toBe("");

  // Done with invalid --merge-sha rejects before tracker mutation
  const badSha = spawnStateAgainstStubGh(
    ["watt-mind/factory#1564", "Done", "--merge-sha", "HEAD"],
    { pullJson: mergedPull },
  );
  expect(badSha.exitCode).toBe(1);
  expect(badSha.stderr).toContain("--merge-sha");
  expect(badSha.ghCalls).toBe("");

  // Done with OPEN PR rejects before tracker mutation
  const openPr = spawnStateAgainstStubGh(
    ["watt-mind/factory#1564", "Done", "--pr", "123"],
    { pullJson: openPull },
  );
  expect(openPr.exitCode).toBe(1);
  expect(openPr.stderr).toContain("OPEN");
  expect(openPr.ghCalls).not.toContain("issues/1564");

  // Done with mismatched SHA rejects before tracker mutation
  const mismatch = spawnStateAgainstStubGh(
    [
      "watt-mind/factory#1564",
      "Done",
      "--pr",
      "#123",
      "--merge-sha",
      "deadbee",
    ],
    { pullJson: mergedPull },
  );
  expect(mismatch.exitCode).toBe(1);
  expect(mismatch.stderr).toContain("does not match");
  expect(mismatch.ghCalls).not.toContain("issues/1564");

  // Done with merged PR URL + matching short SHA succeeds end-to-end
  const accepted = spawnStateAgainstStubGh(
    [
      "watt-mind/factory#1564",
      "Done",
      "--pr",
      "https://github.com/watt-mind/factory/pull/123",
      "--merge-sha",
      "abcdef1",
    ],
    { pullJson: mergedPull },
  );
  expect(accepted.stderr).toBe("");
  expect(accepted.exitCode).toBe(0);
  expect(accepted.stdout).toContain("watt-mind/factory#1564 -> Done");

  // Backwards-compatible Done without --pr or --merge-sha also succeeds
  const legacyDone = spawnStateAgainstStubGh(
    ["watt-mind/factory#1564", "Done", "--repo", "factory"],
    { pullJson: mergedPull },
  );
  expect(legacyDone.stderr).toBe("");
  expect(legacyDone.exitCode).toBe(0);
  expect(legacyDone.stdout).toContain("watt-mind/factory#1564 -> Done");

  // Done with --repo factory and --pr 123 (resolving repo name to github slug) succeeds
  const repoOptDone = spawnStateAgainstStubGh(
    ["watt-mind/factory#1564", "Done", "--repo", "factory", "--pr", "123"],
    { pullJson: mergedPull },
  );
  expect(repoOptDone.stderr).toBe("");
  expect(repoOptDone.exitCode).toBe(0);
  expect(repoOptDone.stdout).toContain("watt-mind/factory#1564 -> Done");
});

// ------------------------------------------------ CLI ergonomics (GH-2446) ---
function spawnTicketInGithubRepo(args, { extraGhScript = "" } = {}) {
  const root = realpathSync(
    mkdtempSync(path.join(os.tmpdir(), "ticket-gh2446-")),
  );
  const repoDir = path.join(root, "repo");
  const bin = path.join(root, "bin");
  const ghLog = path.join(root, "gh.log");
  const stdinLog = path.join(root, "gh-stdin.log");
  const cliRoot = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "..",
  );
  try {
    mkdirSync(path.join(root, "config"), { recursive: true });
    mkdirSync(repoDir);
    mkdirSync(bin);
    writeFileSync(
      path.join(bin, "gh"),
      [
        "#!/bin/sh",
        'input=""',
        'for a in "$@"; do [ "$a" = "-" ] && input=$(cat); done',
        `printf '%s\\n' "$*" >> "${ghLog}"`,
        `printf '%s\\n' "$input" >> "${stdinLog}"`,
        extraGhScript || 'echo "stub gh: offline" >&2; exit 1',
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    writeFileSync(
      path.join(root, "config", "policy.yaml"),
      "controlPlane:\n  kind: github\n",
    );
    writeFileSync(
      path.join(root, "config", "repos.yaml"),
      `repos:\n  - name: factory\n    path: ${repoDir}\n    github: watt-mind/factory\n    control_plane: github\n    project: Factory\n`,
    );
    const env = { ...process.env, FACTORY_REPOS_ROOT: root, HOME: root };
    env.PATH = `${bin}${path.delimiter}${env.PATH ?? ""}`;
    for (const name of Object.keys(env)) {
      if (
        name === "LINEAR_API_KEY" ||
        name === "GH_TOKEN" ||
        name === "GITHUB_TOKEN" ||
        name.startsWith("FACTORY_GH_APP_")
      )
        delete env[name];
    }
    const result = Bun.spawnSync({
      cmd: ["bun", path.join(cliRoot, "tools", "ticket.mjs"), ...args],
      cwd: repoDir,
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    return {
      exitCode: result.exitCode,
      stdout: result.stdout.toString(),
      stderr: result.stderr.toString(),
      ghCalls: existsSync(ghLog) ? readFileSync(ghLog, "utf8") : "",
      ghStdin: existsSync(stdinLog) ? readFileSync(stdinLog, "utf8") : "",
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("--help, -h, and help print real usage and exit 0 (GH-2446)", () => {
  for (const args of [["--help"], ["-h"], ["help"]]) {
    const result = spawnTicketInGithubRepo(args);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("Usage:");
    expect(result.stdout).toContain("get");
    expect(result.stdout).toContain("file");
    expect(result.stdout).toContain("comment");
    expect(result.stdout).not.toContain(
      "see the header of tools/ticket.mjs for usage",
    );
  }
});

test("per-verb --help / -h / help <verb> print verb usage and exit 0 (GH-2446)", () => {
  for (const args of [
    ["file", "--help"],
    ["file", "-h"],
    ["help", "file"],
    ["create", "--help"],
  ]) {
    const result = spawnTicketInGithubRepo(args);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("--project");
    expect(result.stdout).toContain("--parent");
    expect(result.stdout).toContain("--priority");
    expect(result.stdout).not.toContain(
      "see the header of tools/ticket.mjs for usage",
    );
  }

  for (const args of [
    ["comment", "--help"],
    ["comment", "-h"],
    ["help", "comment"],
  ]) {
    const result = spawnTicketInGithubRepo(args);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("--body");
    expect(result.stdout).toContain("-b");
  }

  for (const alias of ["show", "view"]) {
    const result = spawnTicketInGithubRepo([alias, "--help"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("get");
  }

  const bogus = spawnTicketInGithubRepo(["not-a-verb"]);
  expect(bogus.exitCode).toBe(2);
  const bogusHelp = spawnTicketInGithubRepo(["help", "not-a-verb"]);
  expect(bogusHelp.exitCode).toBe(2);
});

test("Linear issue keys route to Linear even from a GitHub-backed repo unless --repo forces GitHub (GH-2446)", () => {
  const routed = spawnTicketInGithubRepo(["get", "OPS-164"]);
  expect(routed.exitCode).toBe(LINEAR_OFFLINE_GUARD_EXIT);
  expect(routed.stderr).toContain("linear_offline_guard:");
  expect(routed.stderr).not.toContain("not a GitHub issue identifier");
  expect(routed.ghCalls).toBe("");

  const forced = spawnTicketInGithubRepo([
    "get",
    "OPS-164",
    "--repo",
    "factory",
  ]);
  expect(forced.exitCode).toBe(1);
  expect(forced.stderr).toContain("not a GitHub issue identifier");
});

test("GH-N shorthand resolves case-insensitively to the current GitHub repo (GH-2446)", () => {
  for (const ref of ["GH-2426", "gh-2426"]) {
    const result = spawnTicketInGithubRepo(["get", ref]);
    expect(result.exitCode).toBe(1);
    expect(result.ghCalls).toContain("repos/watt-mind/factory/issues/2426");
  }
});

test("comment accepts --body and -b flags in addition to positional text (GH-2446)", () => {
  expect(
    parsePositionalArgs(["comment", "WM-123", "--body", "hello world"]),
  ).toEqual(["WM-123"]);
  expect(
    parsePositionalArgs(["comment", "WM-123", "-b", "hello world"]),
  ).toEqual(["WM-123"]);
  expect(
    parsePositionalArgs(["comment", "-b", "hello world", "WM-123"]),
  ).toEqual(["WM-123"]);

  const issueJson = JSON.stringify({
    number: 2426,
    node_id: "I_2426",
    title: "comment test",
    body: "",
    state: "open",
    html_url: "https://github.com/watt-mind/factory/issues/2426",
    labels: [],
    user: { login: "owner" },
    author_association: "OWNER",
  });
  const projectJson = JSON.stringify({
    data: {
      repository: {
        projectsV2: {
          nodes: [
            {
              id: "P_1",
              title: "Factory",
              field: { id: "F_1", options: [{ id: "o_todo", name: "Todo" }] },
            },
          ],
        },
      },
    },
  });
  for (const [flagArgs, expectedBody] of [
    [["--body", "hello from body flag"], "hello from body flag"],
    [["-b", "hello from short flag"], "hello from short flag"],
  ]) {
    const result = spawnTicketInGithubRepo(
      ["comment", "GH-2426", ...flagArgs],
      {
        extraGhScript: [
          'case "$*" in',
          "  *graphql*)",
          '    case "$input" in',
          `      *FindRepoProject*) printf '%s\\n' '${projectJson}' ;;`,
          `      *ProjectItems*) printf '%s\\n' '{"data":{"node":{"items":{"nodes":[],"pageInfo":{"hasNextPage":false,"endCursor":null}}}}}' ;;`,
          `      *) printf '%s\\n' '{"data":{}}' ;;`,
          "    esac ;;",
          `  *issues/2426/comments*) printf '%s\\n' '{"id":1}' ;;`,
          `  *issues/2426*) printf '%s\\n' '${issueJson}' ;;`,
          `  *) printf '%s\\n' '{}' ;;`,
          "esac",
        ].join("\n"),
      },
    );
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("commented on watt-mind/factory#2426");
    expect(result.ghCalls).toContain(
      "repos/watt-mind/factory/issues/2426/comments",
    );
    expect(result.ghStdin).toContain(expectedBody);
  }
});

test("verb aliases show/view -> get and create -> file work (GH-2446)", () => {
  for (const alias of ["show", "view"]) {
    const result = spawnTicketInGithubRepo([alias, "GH-2426"]);
    expect(result.exitCode).toBe(1);
    expect(result.ghCalls).toContain("repos/watt-mind/factory/issues/2426");
  }

  const createNoTitle = spawnTicketInGithubRepo(["create", "--body", "x"]);
  expect(createNoTitle.exitCode).toBe(1);
  expect(createNoTitle.stderr).toContain("usage: file --title");
});

test("file forwards --project, --parent, and --priority and validates --priority range (GH-2446)", async () => {
  expect(
    parsePositionalArgs([
      "file",
      "--team",
      "WM",
      "--title",
      "t",
      "--project",
      "Factory",
      "--parent",
      "WM-10",
      "--priority",
      "2",
    ]),
  ).toEqual([]);

  const { cp, calls, io } = fileHarness({ identifier: "WM-9", url: "u" });
  await fileTicket(
    cp,
    {
      team: "WM",
      title: "t",
      body: "b",
      labels: [],
      state: "Triage",
      project: "Factory",
      parent: "WM-10",
      priority: 0,
    },
    io,
  );
  expect(calls[0]).toMatchObject({
    team: "WM",
    title: "t",
    project: "Factory",
    parent: "WM-10",
    priority: 0,
  });

  for (const bad of ["5", "-1", "high", "2.5"]) {
    const res = spawnTicketInGithubRepo([
      "file",
      "--team",
      "WM",
      "--title",
      "t",
      "--priority",
      bad,
    ]);
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toContain("invalid --priority");
    expect(res.ghCalls).toBe("");
  }
});

test("unit helpers: isLinearIssueKey, parseGithubRemoteSlug, normalizeTicketRef GH-N, resolveControlPlaneTarget, formatHelp (GH-2446)", () => {
  expect(isLinearIssueKey("OPS-164")).toBe(true);
  expect(isLinearIssueKey("CLNT-9693")).toBe(true);
  expect(isLinearIssueKey("GH-2426")).toBe(false);
  expect(isLinearIssueKey("gh-2426")).toBe(false);
  expect(isLinearIssueKey("watt-mind/factory#1")).toBe(false);
  expect(isLinearIssueKey("123")).toBe(false);

  expect(
    parseGithubRemoteSlug("https://github.com/watt-mind/factory.git"),
  ).toBe("watt-mind/factory");
  expect(parseGithubRemoteSlug("git@github.com:watt-mind/factory.git")).toBe(
    "watt-mind/factory",
  );
  expect(parseGithubRemoteSlug("ssh://git@github.com/acme/widget")).toBe(
    "acme/widget",
  );
  expect(
    parseGithubRemoteSlug("https://gitlab.com/acme/widget.git"),
  ).toBeNull();

  const repos = new Map([
    [
      "factory",
      { name: "factory", path: "/srv/factory", github: "watt-mind/factory" },
    ],
  ]);
  expect(
    normalizeTicketRef("GH-2426", repos, {
      cwd: "/srv/factory",
      repoFlag: null,
    }),
  ).toBe("watt-mind/factory#2426");
  expect(
    normalizeTicketRef("gh-2426", repos, {
      cwd: "/srv/factory/tools",
      repoFlag: null,
    }),
  ).toBe("watt-mind/factory#2426");
  expect(
    normalizeTicketRef("GH-42", new Map(), {
      cwd: os.tmpdir(),
      repoFlag: null,
      gitOrigin: "git@github.com:acme/widget.git",
    }),
  ).toBe("acme/widget#42");
  expect(() =>
    normalizeTicketRef("GH-42", new Map(), {
      cwd: os.tmpdir(),
      repoFlag: null,
      gitOrigin: "",
    }),
  ).toThrow(/cannot resolve "GH-42"/);

  expect(
    resolveControlPlaneTarget({
      ticketArg: "OPS-164",
      cwd: "/srv/factory",
      repos,
      repoFlag: null,
    }),
  ).toEqual({ kind: "linear", repoName: null });
  expect(
    resolveControlPlaneTarget({
      ticketArg: "OPS-164",
      cwd: "/srv/factory",
      repos,
      repoFlag: "factory",
    }),
  ).toEqual({ kind: null, repoName: "factory" });

  // controlPlaneMismatchWarning warns when a Linear key is used inside a
  // control_plane: github repo without an explicit --repo override.
  const mixedRepos = new Map([
    [
      "factory",
      {
        name: "factory",
        path: "/srv/factory",
        github: "watt-mind/factory",
        controlPlane: "github",
      },
    ],
    [
      "legalease",
      {
        name: "legalease",
        path: "/srv/legalease",
        github: "watt-mind/legalease",
        controlPlane: "linear",
      },
    ],
  ]);
  const mismatch = controlPlaneMismatchWarning({
    ticketArg: "WM-1152",
    cwd: "/srv/factory",
    repos: mixedRepos,
    repoFlag: null,
  });
  expect(mismatch).toContain("WM-1152");
  expect(mismatch).toContain("control_plane: github");
  expect(
    controlPlaneMismatchWarning({
      ticketArg: "WM-1152",
      cwd: "/srv/factory",
      repos: mixedRepos,
      repoFlag: "factory",
    }),
  ).toBeNull();
  expect(
    controlPlaneMismatchWarning({
      ticketArg: "GH-2486",
      cwd: "/srv/factory",
      repos: mixedRepos,
      repoFlag: null,
    }),
  ).toBeNull();
  expect(
    controlPlaneMismatchWarning({
      ticketArg: "WM-1152",
      cwd: "/srv/legalease",
      repos: mixedRepos,
      repoFlag: null,
    }),
  ).toBeNull();

  expect(formatHelp()).toContain("Usage: factory ticket");
  expect(formatHelp("file")).toContain("--project");
  expect(formatHelp("show")).toContain("factory ticket get");
  expect(formatHelp("unknown-verb")).toBeNull();

  // hasHelpFlag ignores --help / -h when consumed as a flag value or after --
  expect(hasHelpFlag(["file", "--title", "--help"])).toBe(false);
  expect(hasHelpFlag(["comment", "WM-1", "-b", "-h"])).toBe(false);
  expect(hasHelpFlag(["comment", "WM-1", "--", "--help"])).toBe(false);
  expect(hasHelpFlag(["file", "--title", "ok", "--help"])).toBe(true);
  expect(hasHelpFlag(["comment", "-h"])).toBe(true);
});

test("file --team <KEY> from a GitHub-backed repo routes to Linear (GH-2446)", () => {
  const result = spawnTicketInGithubRepo([
    "file",
    "--team",
    "OPS",
    "--title",
    "Cross-tracker Linear issue",
  ]);
  expect(result.exitCode).toBe(LINEAR_OFFLINE_GUARD_EXIT);
  expect(result.stderr).toContain("linear_offline_guard:");
  expect(result.ghCalls).toBe("");
});

test("GH-N resolved via git remote fallback routes to GitHub even when policy defaults to Linear (GH-2446)", () => {
  const root = realpathSync(
    mkdtempSync(path.join(os.tmpdir(), "ticket-gh2446-git-origin-")),
  );
  const gitDir = path.join(root, "unregistered-repo");
  const bin = path.join(root, "bin");
  const ghLog = path.join(root, "gh.log");
  const cliRoot = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "..",
  );
  try {
    mkdirSync(path.join(root, "config"), { recursive: true });
    mkdirSync(gitDir);
    mkdirSync(bin);
    Bun.spawnSync({
      cmd: ["git", "init"],
      cwd: gitDir,
      stdout: "pipe",
      stderr: "pipe",
    });
    Bun.spawnSync({
      cmd: ["git", "remote", "add", "origin", "git@github.com:acme/widget.git"],
      cwd: gitDir,
      stdout: "pipe",
      stderr: "pipe",
    });
    writeFileSync(
      path.join(bin, "gh"),
      [
        "#!/bin/sh",
        `printf '%s\\n' "$*" >> "${ghLog}"`,
        'echo "stub gh: offline" >&2',
        "exit 1",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    writeFileSync(
      path.join(root, "config", "policy.yaml"),
      "controlPlane:\n  kind: linear\n",
    );
    writeFileSync(path.join(root, "config", "repos.yaml"), "repos: []\n");
    const env = { ...process.env, FACTORY_REPOS_ROOT: root, HOME: root };
    env.PATH = `${bin}${path.delimiter}${env.PATH ?? ""}`;
    for (const name of Object.keys(env)) {
      if (
        name === "LINEAR_API_KEY" ||
        name === "GH_TOKEN" ||
        name === "GITHUB_TOKEN" ||
        name.startsWith("FACTORY_GH_APP_")
      )
        delete env[name];
    }
    const result = Bun.spawnSync({
      cmd: ["bun", path.join(cliRoot, "tools", "ticket.mjs"), "get", "GH-42"],
      cwd: gitDir,
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).not.toContain("linear_offline_guard:");
    const ghCalls = existsSync(ghLog) ? readFileSync(ghLog, "utf8") : "";
    expect(ghCalls).toContain("repos/acme/widget/issues/42");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------- list/search & file extensions (GH-2461) ---
test("unit helpers: summarizeTicketForList, formatTicketList, parseListLimit, readBodyFile, resolveControlPlaneForList (GH-2461)", () => {
  const sample = {
    identifier: "CLNT-101",
    title: "Fix tray icon",
    state: { name: "In Progress" },
    labels: [{ name: "type:bug" }, { name: "area:desktop" }],
    assignee: { id: "u-1", name: "Laszlo" },
    priority: 2,
    url: "https://linear.app/watt-mind/issue/CLNT-101",
  };
  expect(summarizeTicketForList(sample)).toEqual({
    identifier: "CLNT-101",
    title: "Fix tray icon",
    state: "In Progress",
    labels: ["type:bug", "area:desktop"],
    assignee: "Laszlo",
    priority: 2,
    url: "https://linear.app/watt-mind/issue/CLNT-101",
  });
  expect(formatTicketListLine(sample)).toBe(
    "CLNT-101  [In Progress]  (type:bug, area:desktop)  Fix tray icon",
  );
  expect(
    formatTicketListLine({
      identifier: "WM-2",
      title: "Plain",
      state: { name: "Todo" },
      labels: [],
    }),
  ).toBe("WM-2  [Todo]  Plain");
  expect(formatTicketList([])).toBe("no matching tickets");

  expect(parseListLimit(null)).toBe(50);
  expect(parseListLimit("20")).toBe(20);
  expect(parseListLimit("999")).toBe(250);
  for (const bad of ["0", "-5", "abc", "1.5", ""]) {
    let err;
    try {
      parseListLimit(bad);
    } catch (e) {
      err = e;
    }
    expect(err?.exitCode).toBe(2);
    expect(err?.message).toContain("invalid --limit");
  }

  // readBodyFile: file, stdin ("-"), and error cases
  const tmp = mkdtempSync(path.join(os.tmpdir(), "ticket-bodyfile-"));
  try {
    const mdFile = path.join(tmp, "spec.md");
    writeFileSync(mdFile, "## Spec\nLine 1\n");
    expect(readBodyFile(mdFile)).toBe("## Spec\nLine 1\n");
    expect(
      readBodyFile("-", {
        readFile: (fd) => (fd === 0 ? "from stdin" : ""),
      }),
    ).toBe("from stdin");
    let missingErr;
    try {
      readBodyFile(path.join(tmp, "does-not-exist.md"));
    } catch (e) {
      missingErr = e;
    }
    expect(missingErr?.exitCode).toBe(2);
    expect(missingErr?.message).toContain("cannot read --body-file");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }

  // VALUE_FLAGS includes --state, --assignee, --body-file, --query, --limit
  expect(
    parsePositionalArgs([
      "file",
      "--team",
      "CLNT",
      "--title",
      "T",
      "--state",
      "In Progress",
      "--assignee",
      "self",
      "--body-file",
      "spec.md",
    ]),
  ).toEqual([]);
  expect(
    parsePositionalArgs([
      "search",
      "desktop",
      "--team",
      "CLNT",
      "--limit",
      "10",
      "--query",
      "override",
    ]),
  ).toEqual(["desktop"]);
  expect(hasHelpFlag(["file", "--body-file", "--help"])).toBe(false);
  expect(hasHelpFlag(["list", "--query", "-h"])).toBe(false);

  // resolveControlPlaneForList routes --team and Linear --parent to Linear from GitHub cwd
  const repos = new Map([
    [
      "factory",
      {
        name: "factory",
        path: "/srv/factory",
        github: "watt-mind/factory",
        controlPlane: "github",
      },
    ],
  ]);
  expect(
    resolveControlPlaneForList({
      cwd: "/srv/factory",
      repos,
      repoFlag: null,
      team: "CLNT",
      parent: null,
    }),
  ).toEqual({ kind: "linear", repoName: null });
  expect(
    resolveControlPlaneForList({
      cwd: "/srv/factory",
      repos,
      repoFlag: null,
      team: null,
      parent: "CLNT-9210",
    }),
  ).toEqual({ kind: "linear", repoName: null });
  expect(
    resolveControlPlaneForList({
      cwd: "/srv/factory",
      repos,
      repoFlag: "factory",
      team: "CLNT",
      parent: null,
    }),
  ).toEqual({ kind: null, repoName: "factory" });
});

test("memoryControlPlane supports list() filters and file() assignee/state/parent (GH-2461)", async () => {
  const cp = memoryControlPlane({
    labels: [
      { id: "l-bug", name: "type:bug" },
      { id: "l-ready", name: "ai:agent-ready" },
    ],
  });
  await cp.file({
    team: "WM",
    title: "Desktop sub-issue",
    body: "Details about tray",
    labels: ["type:bug"],
    state: "In Progress",
    assignee: "self",
    parent: "WM-100",
    project: "Factory",
  });
  await cp.file({
    team: "WM",
    title: "Closed item",
    state: "Done",
    assignee: "Bob",
  });

  expect((await cp.list({ team: "WM" })).map((t) => t.title)).toEqual([
    "Desktop sub-issue",
  ]);
  expect(
    (await cp.list({ team: "WM", allStates: true })).map((t) => t.title),
  ).toEqual(["Desktop sub-issue", "Closed item"]);
  expect(
    (await cp.list({ team: "WM", parent: "WM-100", assignee: "@me" })).map(
      (t) => t.title,
    ),
  ).toEqual(["Desktop sub-issue"]);
  expect(
    (await cp.list({ team: "WM", query: "tray", labels: ["type:bug"] })).map(
      (t) => t.title,
    ),
  ).toEqual(["Desktop sub-issue"]);
});

test("help output documents list/search and new file flags (GH-2461)", () => {
  expect(formatHelp()).toContain("list (search)");
  for (const args of [
    ["list", "--help"],
    ["search", "--help"],
    ["help", "list"],
  ]) {
    const res = spawnTicketInGithubRepo(args);
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain("--team");
    expect(res.stdout).toContain("--parent");
    expect(res.stdout).toContain("--all-states");
    expect(res.stdout).toContain("--assignee");
    expect(res.stdout).toContain("--limit");
  }
  const fileHelp = spawnTicketInGithubRepo(["file", "--help"]);
  expect(fileHelp.exitCode).toBe(0);
  expect(fileHelp.stdout).toContain("--state");
  expect(fileHelp.stdout).toContain("--assignee");
  expect(fileHelp.stdout).toContain("--body-file");
});

test("CLI list/search routes --team and --parent to Linear and queries GitHub in-repo (GH-2461)", () => {
  // --team CLNT routes to Linear even from GitHub repo
  const linearTeam = spawnTicketInGithubRepo(["list", "--team", "CLNT"]);
  expect(linearTeam.exitCode).toBe(LINEAR_OFFLINE_GUARD_EXIT);
  expect(linearTeam.stderr).toContain("linear_offline_guard:");
  expect(linearTeam.ghCalls).toBe("");

  // --parent CLNT-9210 routes to Linear even from GitHub repo
  const linearParent = spawnTicketInGithubRepo([
    "list",
    "--parent",
    "CLNT-9210",
  ]);
  expect(linearParent.exitCode).toBe(LINEAR_OFFLINE_GUARD_EXIT);
  expect(linearParent.stderr).toContain("linear_offline_guard:");
  expect(linearParent.ghCalls).toBe("");

  // Negative validation: conflicting flags and bad --limit exit 2
  expect(
    spawnTicketInGithubRepo(["list", "--open", "--all-states"]).exitCode,
  ).toBe(2);
  expect(
    spawnTicketInGithubRepo(["list", "--state", "Todo", "--all-states"])
      .exitCode,
  ).toBe(2);
  expect(spawnTicketInGithubRepo(["list", "--limit", "0"]).exitCode).toBe(2);

  // GitHub list & search --json end-to-end against stub gh
  const issuesJson = JSON.stringify([
    {
      id: 1,
      node_id: "I_1",
      number: 42,
      title: "Desktop tray bug",
      body: "Repro steps",
      html_url: "https://github.com/watt-mind/factory/issues/42",
      state: "open",
      assignee: { id: 7, login: "hdkiller" },
      labels: [{ id: 1, name: "type:bug" }],
      created_at: "2026-10-01T00:00:00Z",
    },
    {
      id: 2,
      node_id: "I_2",
      number: 43,
      title: "Unrelated task",
      body: "Other work",
      html_url: "https://github.com/watt-mind/factory/issues/43",
      state: "open",
      assignee: null,
      labels: [],
      created_at: "2026-10-02T00:00:00Z",
    },
  ]);
  const projectJson = JSON.stringify({
    data: {
      repository: {
        projectsV2: {
          nodes: [
            {
              id: "P_1",
              title: "Factory",
              field: {
                id: "F_1",
                options: [
                  { id: "o_todo", name: "Todo" },
                  { id: "o_prog", name: "In Progress" },
                ],
              },
            },
          ],
        },
      },
    },
  });
  const itemsJson = JSON.stringify({
    data: {
      node: {
        items: {
          nodes: [
            {
              id: "PI_42",
              content: {
                id: "I_1",
                number: 42,
                repository: { nameWithOwner: "watt-mind/factory" },
              },
              fieldValueByName: { name: "In Progress" },
            },
          ],
          pageInfo: { hasNextPage: false, endCursor: null },
        },
      },
    },
  });
  const extraGhScript = [
    'case "$*" in',
    "  *graphql*)",
    '    case "$input" in',
    `      *FindRepoProject*) printf '%s\\n' '${projectJson}' ;;`,
    `      *ProjectItems*) printf '%s\\n' '${itemsJson}' ;;`,
    `      *) printf '%s\\n' '{"data":{}}' ;;`,
    "    esac ;;",
    `  *repos/watt-mind/factory/issues*) printf '%s\\n' '${issuesJson}' ;;`,
    `  *) printf '%s\\n' '{}' ;;`,
    "esac",
  ].join("\n");

  const textRes = spawnTicketInGithubRepo(["search", "desktop"], {
    extraGhScript,
  });
  expect(textRes.stderr).toBe("");
  expect(textRes.exitCode).toBe(0);
  expect(textRes.stdout.trim()).toBe(
    "watt-mind/factory#42  [In Progress]  (type:bug)  Desktop tray bug",
  );

  const jsonRes = spawnTicketInGithubRepo(
    ["list", "--query", "desktop", "--json"],
    { extraGhScript },
  );
  expect(jsonRes.stderr).toBe("");
  expect(jsonRes.exitCode).toBe(0);
  expect(JSON.parse(jsonRes.stdout)).toEqual([
    {
      identifier: "watt-mind/factory#42",
      title: "Desktop tray bug",
      state: "In Progress",
      labels: ["type:bug"],
      assignee: "hdkiller",
      priority: null,
      url: "https://github.com/watt-mind/factory/issues/42",
    },
  ]);
});

test("CLI file validates --body-file / --body / --todo / --state conflicts and forwards --assignee (GH-2461)", async () => {
  // Forward assignee through fileTicket
  const { cp, calls, io } = fileHarness({ identifier: "WM-12", url: "u" });
  await fileTicket(
    cp,
    {
      team: "WM",
      title: "Assigned",
      body: "Body from file",
      labels: [],
      state: "In Progress",
      assignee: "self",
    },
    io,
  );
  expect(calls[0]).toMatchObject({
    team: "WM",
    title: "Assigned",
    body: "Body from file",
    state: "In Progress",
    assignee: "self",
  });

  // Negative CLI tests: conflicting flags and missing body-file exit 2
  const conflictBody = spawnTicketInGithubRepo([
    "file",
    "--title",
    "T",
    "--body",
    "a",
    "--body-file",
    "b.md",
  ]);
  expect(conflictBody.exitCode).toBe(2);
  expect(conflictBody.stderr).toContain(
    "cannot combine --body and --body-file",
  );

  const conflictState = spawnTicketInGithubRepo([
    "file",
    "--title",
    "T",
    "--todo",
    "--state",
    "In Progress",
  ]);
  expect(conflictState.exitCode).toBe(2);
  expect(conflictState.stderr).toContain("cannot combine --todo and --state");

  const missingFile = spawnTicketInGithubRepo([
    "file",
    "--title",
    "T",
    "--body-file",
    "/nonexistent/path/ticket-body.md",
  ]);
  expect(missingFile.exitCode).toBe(2);
  expect(missingFile.stderr).toContain("cannot read --body-file");

  // Positive CLI test: --body-file + --state + --assignee against stub gh
  const tmp = mkdtempSync(path.join(os.tmpdir(), "ticket-gh2461-file-"));
  try {
    const bodyPath = path.join(tmp, "body.md");
    writeFileSync(bodyPath, "## Problem\nFrom markdown file\n");
    const projectJson = JSON.stringify({
      data: {
        repository: {
          projectsV2: {
            nodes: [
              {
                id: "P_1",
                title: "Factory",
                field: {
                  id: "F_1",
                  options: [
                    { id: "o_triage", name: "Triage" },
                    { id: "o_prog", name: "In Progress" },
                  ],
                },
              },
            ],
          },
        },
      },
    });
    const res = spawnTicketInGithubRepo(
      [
        "file",
        "--title",
        "Body file test",
        "--body-file",
        bodyPath,
        "--state",
        "In Progress",
        "--assignee",
        "self",
      ],
      {
        extraGhScript: [
          'case "$*" in',
          "  *graphql*)",
          '    case "$input" in',
          `      *FindRepoProject*) printf '%s\\n' '${projectJson}' ;;`,
          `      *ProjectItems*) printf '%s\\n' '{"data":{"node":{"items":{"nodes":[],"pageInfo":{"hasNextPage":false,"endCursor":null}}}}}' ;;`,
          `      *AddProjectItem*) printf '%s\\n' '{"data":{"addProjectV2ItemById":{"item":{"id":"PI_99"}}}}' ;;`,
          `      *SetProjectStatus*) printf '%s\\n' '{"data":{"updateProjectV2ItemFieldValue":{"projectV2Item":{"id":"PI_99"}}}}' ;;`,
          `      *) printf '%s\\n' '{"data":{}}' ;;`,
          "    esac ;;",
          `  *" user"*) printf '%s\\n' '{"id":7,"login":"hdkiller"}' ;;`,
          `  *labels*) printf '%s\\n' '[{"id":1,"name":"source:agent"}]' ;;`,
          `  *issues*) printf '%s\\n' '{"number":99,"node_id":"I_99","html_url":"https://github.com/watt-mind/factory/issues/99"}' ;;`,
          `  *) printf '%s\\n' '{}' ;;`,
          "esac",
        ].join("\n"),
      },
    );
    expect(res.stderr).toBe("");
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain("filed watt-mind/factory#99 in In Progress");
    expect(res.ghStdin).toContain("From markdown file");
    expect(res.ghStdin).toContain('"assignees":["hdkiller"]');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("claimTicket records model attribution comment only when --model is given and claim succeeds (GH-2498)", async () => {
  const comments = [];
  const cp = {
    async claim(key, { harness }) {
      return { ok: true, identifier: key, assignee: "Laszlo Racz", harness };
    },
    async comment(key, body) {
      comments.push([key, body]);
    },
  };

  const withModel = await claimTicket(cp, "CLNT-9354", {
    harness: "antigravity",
    model: "gemini-4-neon",
  });
  expect(withModel).toMatchObject({
    ok: true,
    harness: "antigravity",
    model: "gemini-4-neon",
  });
  expect(comments).toEqual([
    ["CLNT-9354", "Claimed by antigravity (gemini-4-neon)"],
  ]);

  comments.length = 0;
  const withoutModel = await claimTicket(cp, "CLNT-9355", { harness: "codex" });
  expect(withoutModel.ok).toBe(true);
  expect(comments).toEqual([]);

  const lostCp = {
    async claim(key) {
      return { ok: false, identifier: key, assignee: "Other Agent" };
    },
    async comment(key, body) {
      comments.push([key, body]);
    },
  };
  const lost = await claimTicket(lostCp, "CLNT-9356", {
    harness: "claude",
    model: "claude-opus-4-6",
  });
  expect(lost.ok).toBe(false);
  expect(comments).toEqual([]);
});

test("verificationCheckMessages enforces shared verification contract before ai:agent-ready promotion (GH-2500)", () => {
  expect(
    verificationCheckMessages({
      description:
        "## Verification Command\n`bun test tools/ticket.test.mjs`\n",
    }),
  ).toEqual([]);

  expect(
    verificationCheckMessages({
      description: `## Manual Verification
- **Setup:** Staging env with demo user
- **Steps:** Open /billing and click Export
- **Pass criteria:** CSV downloads with current month rows
- **Evidence:** Screenshot of downloaded CSV attached`,
    }),
  ).toEqual([]);

  const embedded = verificationCheckMessages({
    description:
      "## Acceptance Criteria\n- [ ] `bun test tools/ticket.test.mjs` passes\n",
  });
  expect(embedded).toHaveLength(1);
  expect(embedded[0]).toContain(
    "embedded outside a supported verification section",
  );

  const generic = verificationCheckMessages({
    description: "## Verification Command\n`git diff --check`\n",
  });
  expect(generic).toHaveLength(1);
  expect(generic[0]).toContain("generic or vague substitute");

  const incomplete = verificationCheckMessages({
    description: "## Manual Verification\n- **Setup:** Local dev server\n",
  });
  expect(incomplete).toHaveLength(1);
  expect(incomplete[0]).toContain("Incomplete Manual Verification");
});
