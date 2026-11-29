#!/usr/bin/env bun
/**
 * Mechanical PreToolUse guard hook for Claude Code / Antigravity agents.
 *
 * Enforces high-signal Factory operating-floor invariants that prose rules
 * alone fail to hold under load (see docs/friction-log.md):
 *   1. Linear MCP write bypass (F-12 / F-3) -> use `factory ticket`
 *   2. `gh pr checks` GraphQL polling (F-8) -> use `factory wait-ci`
 *   3. Mutating `git stash` in worktrees / `--autostash` (F-16) -> use patch/WIP commit
 *   4. Bare `sleep N` (> 5s) in shell (F-8 / F-9) -> use `factory wait-ci` / `factory wait-url`
 *   5. Direct `claude` invocation with `ANTHROPIC_API_KEY` set (F-5) -> scrub or use `factory review`
 *
 * Protocol: reads PreToolUse JSON on stdin (`{ tool_name, tool_input, cwd }`).
 * On allow: exits 0 with no output.
 * On deny: writes Claude Code's `hookSpecificOutput` JSON (`permissionDecision: "deny"`)
 * to stdout and exits 0. Never throws on malformed/empty stdin (fail-open for hook transport).
 */
import { lstatSync } from "node:fs";
import path from "node:path";

const SHELL_TOOLS = new Set(["Bash", "run_command", "shell", "bash"]);

const LINEAR_MCP_WRITE_RE =
  /^mcp__.*linear.*__(?:save_issue|save_comment|create_issue|update_issue)$/i;

/**
 * Strip single- and double-quoted string literals so words inside commit
 * messages, echo arguments, or grep patterns do not trigger command rules.
 */
function stripQuotedStrings(cmd) {
  return cmd.replace(/'[^']*'/g, "''").replace(/"(?:\\.|[^"\\])*"/g, '""');
}

/**
 * Return true if `dir` (or any ancestor up to filesystem root) is inside a git
 * worktree (`.git` exists and is a regular file, not a directory).
 */
export function isGitWorktree(dir) {
  if (!dir || typeof dir !== "string") return false;
  let current = path.resolve(dir);
  for (;;) {
    const dotGit = path.join(current, ".git");
    try {
      const st = lstatSync(dotGit);
      return st.isFile();
    } catch {
      // keep walking up
    }
    const parent = path.dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

function extractTargetDir(command, fallbackCwd) {
  const m = command.match(
    /(?:^|[;&|(\n]\s*)cd\s+(?:"([^"]+)"|'([^']+)'|([^\s;&|)]+))/,
  );
  const target = m ? m[1] || m[2] || m[3] : null;
  if (!target) return fallbackCwd || process.cwd();
  const expanded = target.startsWith("~/")
    ? path.join(process.env.HOME || "", target.slice(2))
    : target;
  return path.isAbsolute(expanded)
    ? expanded
    : path.resolve(fallbackCwd || process.cwd(), expanded);
}

/**
 * Evaluate a PreToolUse hook payload.
 *
 * @param {object} payload
 * @param {{ env?: Record<string, string | undefined>, isWorktreeFn?: (dir: string) => boolean }} [opts]
 * @returns {{ rule: string, reason: string } | null}
 */
export function evaluatePreToolUse(
  payload,
  { env = process.env, isWorktreeFn = isGitWorktree } = {},
) {
  if (!payload || typeof payload !== "object") return null;
  const toolName = String(payload.tool_name ?? payload.toolName ?? "");
  const input = payload.tool_input ?? payload.toolInput ?? {};
  const cwd = payload.cwd ?? process.cwd();

  // 1. Block Linear MCP write tools (F-12 / F-3)
  if (LINEAR_MCP_WRITE_RE.test(toolName)) {
    return {
      rule: "linear-mcp-write",
      reason:
        `Blocked ${toolName}: use \`factory ticket\` (\`file\`, \`state\`, \`labels\`, \`comment\`, \`claim\`) instead. ` +
        `Linear MCP writes bypass canonical label mapping and retry logic (docs/friction-log.md F-12 / F-3).`,
    };
  }

  if (!SHELL_TOOLS.has(toolName)) return null;

  const rawCommand =
    typeof input === "string"
      ? input
      : String(input?.command ?? input?.CommandLine ?? "");
  if (!rawCommand.trim()) return null;

  // Allow explicit operator escape hatch when genuinely required.
  if (/\bFACTORY_SKIP_GUARD=1\b/.test(rawCommand)) return null;

  const stripped = stripQuotedStrings(rawCommand);

  // 2. Block `gh pr checks` GraphQL polling (F-8)
  if (
    /(?:^|[;&|(\n]\s*)(?:env\s+[^;&|\n]*\s+)?gh\s+pr\s+checks\b/.test(stripped)
  ) {
    return {
      rule: "gh-pr-checks",
      reason:
        "Blocked `gh pr checks` (GraphQL-backed; exhausts shared GitHub API rate limit). " +
        "Use `factory wait-ci --pr <N>` to wait or `factory wait-ci --pr <N> --no-wait` for a REST snapshot (docs/friction-log.md F-8).",
    };
  }

  // 3. Block `git rebase --autostash` everywhere and mutating `git stash` in worktrees (F-16)
  if (/(?:^|[;&|(\n]\s*)git\s+rebase\b[^\n;&|]*--autostash\b/.test(stripped)) {
    return {
      rule: "git-stash-in-worktree",
      reason:
        "Blocked `git rebase --autostash`: the git stash stack is repo-global and causes silent cross-worktree data loss. " +
        "Commit WIP or save a patch (`git diff > /tmp/<ISSUE-ID>.patch`) before rebasing (docs/friction-log.md F-16).",
    };
  }
  const stashMatch = stripped.match(
    /(?:^|[;&|(\n]\s*)git(?:\s+-C\s+\S+)?\s+stash(?:\s+([a-z-]+))?\b/,
  );
  if (stashMatch) {
    const sub = (stashMatch[1] || "").toLowerCase();
    const readOnlyStash = sub === "list" || sub === "show";
    if (!readOnlyStash) {
      const targetDir = extractTargetDir(rawCommand, cwd);
      if (isWorktreeFn(targetDir)) {
        return {
          rule: "git-stash-in-worktree",
          reason:
            "Blocked mutating `git stash` inside a git worktree: `.git/refs/stash` is shared across all worktrees and causes silent cross-session data loss. " +
            "Use `git diff > /tmp/<ISSUE-ID>.patch` or a temporary WIP commit instead (docs/friction-log.md F-16).",
        };
      }
    }
  }

  // 4. Block fixed `sleep N` (> 5s) in shell (F-8 / F-9)
  const sleepMatches = [
    ...stripped.matchAll(/(?:^|[;&|(\n]\s*)sleep\s+(\d+(?:\.\d+)?)\b/g),
  ];
  for (const m of sleepMatches) {
    const secs = Number(m[1]);
    if (Number.isFinite(secs) && secs > 5) {
      return {
        rule: "sleep-in-shell",
        reason:
          `Blocked fixed \`sleep ${m[1]}\` (> 5s). ` +
          `Use \`factory wait-ci --pr <N>\` for CI, \`factory wait-url <url>\` for HTTP/deploy readiness, ` +
          `or a bounded short-interval readiness loop (\`sleep 2\`) instead (docs/friction-log.md F-8 / F-9).`,
      };
    }
  }

  // 5. Block direct `claude` invocation when ANTHROPIC_API_KEY is set (F-5)
  if (env?.ANTHROPIC_API_KEY) {
    const invokesClaude = /(?:^|[;&|(\n]\s*)claude(?:\s|$)/.test(stripped);
    const scrubsKey =
      /\benv\s+[^;&|\n]*-u\s+ANTHROPIC_API_KEY\b/.test(stripped) ||
      /\bunset\s+[^;&|\n]*ANTHROPIC_API_KEY\b/.test(stripped) ||
      /(?:^|[;&|(\n]\s*)ANTHROPIC_API_KEY=\s+/.test(stripped);
    if (invokesClaude && !scrubsKey) {
      return {
        rule: "anthropic-api-key-leak",
        reason:
          "Blocked direct `claude` invocation while `ANTHROPIC_API_KEY` is set (bills per-token and disables claude.ai connectors; docs/friction-log.md F-5). " +
          "Use `factory review` or prefix with `env -u ANTHROPIC_API_KEY claude ...`.",
      };
    }
  }

  return null;
}

export function formatDenyOutput(decision) {
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: decision.reason,
    },
  });
}

async function main() {
  let raw = "";
  for await (const chunk of process.stdin) {
    raw += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
  }
  if (!raw.trim()) return;
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    return;
  }
  const decision = evaluatePreToolUse(payload);
  if (decision) {
    process.stdout.write(`${formatDenyOutput(decision)}\n`);
  }
}

if (import.meta.main || process.argv[1]?.endsWith("guard-hook.mjs")) {
  main().catch(() => {
    // Fail open on unexpected hook runtime errors so normal work is never wedged.
  });
}
