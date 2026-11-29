import { describe, expect, test } from "bun:test";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  detectHarness,
  evaluatePreToolUse,
  formatDenyOutput,
  formatHookResult,
  installGuardHooks,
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

describe("Antigravity and Codex protocols", () => {
  test("auto-detects Antigravity toolCall payload and formats allow/deny JSON", () => {
    const payload = {
      toolCall: {
        name: "run_command",
        args: { CommandLine: "gh pr checks 2489 --watch" },
      },
      cwd: "/tmp/repo",
    };
    expect(detectHarness(payload)).toBe("antigravity");
    const decision = evaluatePreToolUse(payload);
    expect(decision?.rule).toBe("gh-pr-checks");

    const deny = formatHookResult(decision, "antigravity");
    expect(deny.exitCode).toBe(0);
    expect(JSON.parse(deny.stdout)).toEqual({
      decision: "deny",
      reason: decision.reason,
    });

    const allow = formatHookResult(null, "antigravity");
    expect(allow.exitCode).toBe(0);
    expect(JSON.parse(allow.stdout)).toEqual({ decision: "allow" });
  });

  test("formats Codex deny as exit 2 + stderr and allow as exit 0", () => {
    const decision = evaluatePreToolUse({
      tool_name: "Bash",
      tool_input: { command: "sleep 30" },
    });
    const deny = formatHookResult(decision, "codex");
    expect(deny.exitCode).toBe(2);
    expect(deny.stdout).toBe("");
    expect(deny.stderr).toContain("Blocked fixed `sleep 30`");

    const allow = formatHookResult(null, "codex");
    expect(allow).toEqual({ exitCode: 0, stdout: "", stderr: "" });
  });

  test("installGuardHooks merges idempotently across claude, antigravity, and codex without clobbering existing hooks", () => {
    const tmpHome = mkdtempSync(path.join(os.tmpdir(), "guard-hook-install-"));
    try {
      mkdirSync(path.join(tmpHome, ".claude"), { recursive: true });
      mkdirSync(path.join(tmpHome, ".gemini", "config"), { recursive: true });
      mkdirSync(path.join(tmpHome, ".codex"), { recursive: true });

      writeFileSync(
        path.join(tmpHome, ".claude", "settings.json"),
        JSON.stringify({
          hooks: { SessionStart: [{ matcher: "*", hooks: [] }] },
        }),
      );
      writeFileSync(
        path.join(tmpHome, ".gemini", "config", "hooks.json"),
        JSON.stringify({ herdr: { PreInvocation: [] } }),
      );
      writeFileSync(
        path.join(tmpHome, ".codex", "hooks.json"),
        JSON.stringify({
          hooks: {
            PreToolUse: [
              {
                matcher: "*",
                hooks: [{ type: "command", command: "orca-hook.sh" }],
              },
            ],
          },
        }),
      );

      // Run twice to verify idempotency
      installGuardHooks({ homeDir: tmpHome });
      installGuardHooks({ homeDir: tmpHome });

      const claude = JSON.parse(
        readFileSync(path.join(tmpHome, ".claude", "settings.json"), "utf8"),
      );
      expect(claude.hooks.SessionStart).toHaveLength(1);
      expect(claude.hooks.PreToolUse).toHaveLength(1);
      expect(claude.hooks.PreToolUse[0].hooks[0].command).toBe(
        "factory guard-hook",
      );

      const agy = JSON.parse(
        readFileSync(
          path.join(tmpHome, ".gemini", "config", "hooks.json"),
          "utf8",
        ),
      );
      expect(agy.herdr).toBeDefined();
      expect(agy["factory-guard"].PreToolUse[0].hooks[0].command).toBe(
        "factory guard-hook --harness antigravity",
      );

      const codex = JSON.parse(
        readFileSync(path.join(tmpHome, ".codex", "hooks.json"), "utf8"),
      );
      expect(codex.hooks.PreToolUse).toHaveLength(2);
      expect(codex.hooks.PreToolUse[0].hooks[0].command).toBe("orca-hook.sh");
      expect(codex.hooks.PreToolUse[1].hooks[0].command).toBe(
        "factory guard-hook --harness codex",
      );
    } finally {
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });
});
