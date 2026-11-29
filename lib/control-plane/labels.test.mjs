import { describe, expect, test } from "bun:test";
import {
  AGENT_READY_LABEL,
  agentLabel,
  claimLabels,
  classifyAgentReadyRemoval,
  HARNESS_AGENT_LABELS,
  IN_PROGRESS_LABEL,
} from "./labels.mjs";

describe("classifyAgentReadyRemoval", () => {
  const current = [AGENT_READY_LABEL, "type:bug"];

  test("allows a claim only when both claim labels share the write", () => {
    expect(
      classifyAgentReadyRemoval(current, {
        add: [IN_PROGRESS_LABEL, "agent:claude-code"],
        remove: [AGENT_READY_LABEL],
      }),
    ).toBe("claim");
    expect(
      classifyAgentReadyRemoval(current, {
        add: [IN_PROGRESS_LABEL],
        remove: [AGENT_READY_LABEL],
      }),
    ).toBe("unsafe");
  });

  test("allows removal after a move out of Todo", () => {
    expect(
      classifyAgentReadyRemoval(current, {
        remove: [AGENT_READY_LABEL],
        state: "Triage",
      }),
    ).toBe("demotion");
  });

  test("rejects bare and Todo removals", () => {
    expect(
      classifyAgentReadyRemoval(current, { remove: [AGENT_READY_LABEL] }),
    ).toBe("unsafe");
    expect(
      classifyAgentReadyRemoval(current, {
        remove: [AGENT_READY_LABEL],
        state: "Todo",
      }),
    ).toBe("unsafe");
  });

  test("ignores no-op removals and an explicit re-add", () => {
    expect(
      classifyAgentReadyRemoval(["type:bug"], {
        remove: [AGENT_READY_LABEL],
      }),
    ).toBe("none");
    expect(
      classifyAgentReadyRemoval(current, {
        add: [AGENT_READY_LABEL],
        remove: [AGENT_READY_LABEL],
      }),
    ).toBe("none");
  });
});

describe("agentLabel and claimLabels harness taxonomy (GH-2496)", () => {
  test("maps all canonical CLI harness tokens including antigravity and agy", () => {
    expect(agentLabel("claude")).toBe("agent:claude-code");
    expect(agentLabel("claude-code")).toBe("agent:claude-code");
    expect(agentLabel("codex")).toBe("agent:codex");
    expect(agentLabel("cursor")).toBe("agent:cursor");
    expect(agentLabel("gemini")).toBe("agent:gemini");
    expect(agentLabel("antigravity")).toBe("agent:gemini");
    expect(agentLabel("Antigravity")).toBe("agent:gemini");
    expect(agentLabel("agy")).toBe("agent:gemini");
    expect(agentLabel("pi")).toBe("agent:pi");
    expect(Object.keys(HARNESS_AGENT_LABELS)).toContain("antigravity");
    expect(Object.keys(HARNESS_AGENT_LABELS)).toContain("agy");
  });

  test("claimLabels with antigravity or agy adds agent:gemini and drops stale agent:* labels", () => {
    expect(
      claimLabels(
        [AGENT_READY_LABEL, "agent:codex", "tier:light"],
        "antigravity",
      ),
    ).toEqual({
      add: [IN_PROGRESS_LABEL, "agent:gemini"],
      remove: [AGENT_READY_LABEL, "agent:codex"],
    });
    expect(claimLabels([AGENT_READY_LABEL], "agy")).toEqual({
      add: [IN_PROGRESS_LABEL, "agent:gemini"],
      remove: [AGENT_READY_LABEL],
    });
  });
});
