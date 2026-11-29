import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  evaluatePreToolUse,
  formatDenyOutput,
  isGitWorktree,
} from "./guard-hook.mjs";

describe("evaluatePreToolUse", () => {
  test("blocks Linear MCP write tools and allows read tools", () => {
    const save = evaluatePreToolUse({
      tool_name: "mcp__plugin_linear_linear__save_issue",
      tool_input: { id: "CLNT-1" },
    });
    expect(save?.rule).toBe("linear-mcp-write");
    expect(save?.reason).toContain("factory ticket");

    const comment = evaluatePreToolUse({
      tool_name: "mcp__plugin_linear_linear__save_comment",
      tool_input: { issueId: "CLNT-1", body: "hi" },
    });
    expect(comment?.rule).toBe("linear-mcp-write");

    expect(
      evaluatePreToolUse({
        tool_name: "mcp__plugin_linear_linear__get_issue",
        tool_input: { id: "CLNT-1" },
      }),
    ).toBeNull();
  });

  test("blocks gh pr checks but ignores mentions inside commit messages", () => {
    const hit = evaluatePreToolUse({
      tool_name: "Bash",
      tool_input: { command: "gh pr checks 411 --watch" },
    });
    expect(hit?.rule).toBe("gh-pr-checks");
    expect(hit?.reason).toContain("factory wait-ci");

    expect(
      evaluatePreToolUse({
        tool_name: "Bash",
        tool_input: {
          command: 'git commit -m "chore: stop using gh pr checks"',
        },
      }),
    ).toBeNull();
  });

  test("blocks mutating git stash inside worktrees, allows list/show and non-worktrees", () => {
    const blocked = evaluatePreToolUse(
      {
        tool_name: "Bash",
        tool_input: { command: "git stash push -u" },
        cwd: "/tmp/wt",
      },
      { isWorktreeFn: () => true },
    );
    expect(blocked?.rule).toBe("git-stash-in-worktree");

    expect(
      evaluatePreToolUse(
        {
          tool_name: "Bash",
          tool_input: { command: "git stash list" },
          cwd: "/tmp/wt",
        },
        { isWorktreeFn: () => true },
      ),
    ).toBeNull();

    expect(
      evaluatePreToolUse(
        {
          tool_name: "Bash",
          tool_input: { command: "git stash push" },
          cwd: "/tmp/main-repo",
        },
        { isWorktreeFn: () => false },
      ),
    ).toBeNull();

    const autostash = evaluatePreToolUse(
      {
        tool_name: "Bash",
        tool_input: { command: "git rebase --autostash origin/develop" },
      },
      { isWorktreeFn: () => false },
    );
    expect(autostash?.rule).toBe("git-stash-in-worktree");
  });

  test("blocks sleep > 5s and allows short readiness polls (<= 5s)", () => {
    const longSleep = evaluatePreToolUse({
      tool_name: "Bash",
      tool_input: { command: "sleep 30; curl -sf http://localhost:3000" },
    });
    expect(longSleep?.rule).toBe("sleep-in-shell");
    expect(longSleep?.reason).toContain("factory wait-url");

    expect(
      evaluatePreToolUse({
        tool_name: "Bash",
        tool_input: {
          command:
            "for i in $(seq 30); do curl -sf http://localhost:3000 && break; sleep 2; done",
        },
      }),
    ).toBeNull();
  });

  test("blocks direct claude calls when ANTHROPIC_API_KEY is set unless scrubbed", () => {
    const leak = evaluatePreToolUse(
      {
        tool_name: "run_command",
        tool_input: { CommandLine: 'claude -p "review this"' },
      },
      { env: { ANTHROPIC_API_KEY: "sk-ant-test" } },
    );
    expect(leak?.rule).toBe("anthropic-api-key-leak");

    expect(
      evaluatePreToolUse(
        {
          tool_name: "run_command",
          tool_input: {
            CommandLine: 'env -u ANTHROPIC_API_KEY claude -p "review this"',
          },
        },
        { env: { ANTHROPIC_API_KEY: "sk-ant-test" } },
      ),
    ).toBeNull();

    expect(
      evaluatePreToolUse(
        {
          tool_name: "run_command",
          tool_input: { CommandLine: 'claude -p "review this"' },
        },
        { env: {} },
      ),
    ).toBeNull();
  });

  test("supports FACTORY_SKIP_GUARD=1 escape hatch and formats Claude PreToolUse deny JSON", () => {
    expect(
      evaluatePreToolUse({
        tool_name: "Bash",
        tool_input: { command: "FACTORY_SKIP_GUARD=1 sleep 15" },
      }),
    ).toBeNull();

    const parsed = JSON.parse(
      formatDenyOutput({ rule: "gh-pr-checks", reason: "use factory wait-ci" }),
    );
    expect(parsed).toEqual({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: "use factory wait-ci",
      },
    });
  });
});

describe("isGitWorktree", () => {
  test("distinguishes worktree (.git file) from main checkout (.git dir)", () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "guard-hook-wt-"));
    try {
      const mainRepo = path.join(tmp, "main");
      const wtRepo = path.join(tmp, "wt");
      const wtSub = path.join(wtRepo, "src", "nested");
      mkdirSync(path.join(mainRepo, ".git"), { recursive: true });
      mkdirSync(wtSub, { recursive: true });
      writeFileSync(
        path.join(wtRepo, ".git"),
        "gitdir: ../main/.git/worktrees/wt\n",
      );

      expect(isGitWorktree(mainRepo)).toBe(false);
      expect(isGitWorktree(wtRepo)).toBe(true);
      expect(isGitWorktree(wtSub)).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
