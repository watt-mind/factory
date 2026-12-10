#!/usr/bin/env bun
/**
 * Mechanical PreToolUse guard hook for Claude Code, Antigravity (`agy`), and
 * Codex CLI.
 *
 * Enforces high-signal Factory operating-floor invariants that prose rules
 * alone fail to hold under load (see docs/friction-log.md):
 *   1. Linear MCP write bypass (F-12 / F-3) -> use `factory ticket`
 *   2. `gh pr checks` GraphQL polling (F-8) -> use `factory wait-ci`
 *   3. Mutating `git stash` in worktrees / `--autostash` (F-16) -> use patch/WIP commit
 *   4. Bare `sleep N` (> 5s) in shell (F-8 / F-9) -> use `factory wait-ci` / `factory wait-url`
 *   5. Direct `claude` invocation with `ANTHROPIC_API_KEY` set (F-5) -> scrub or use `factory review`
 *
 * Usage:
 *   factory guard-hook [--harness claude|antigravity|codex]
 *   factory guard-hook --install [--harness claude|antigravity|codex]
 *
 * Protocols:
 *   - claude:      stdin `{ tool_name, tool_input, cwd }`; deny -> stdout hookSpecificOutput JSON + exit 0; allow -> empty + exit 0
 *   - antigravity: stdin `{ toolCall: { name, args }, cwd }`; deny -> stdout `{"decision":"deny","reason"}` + exit 0; allow -> `{"decision":"allow"}` + exit 0
 *   - codex:       stdin `{ tool_name, tool_input, cwd }`; deny -> stderr reason + exit 2; allow -> empty + exit 0
 */
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

const SHELL_TOOLS = new Set(["Bash", "run_command", "shell", "bash"]);

const LINEAR_MCP_WRITE_RE =
  /^mcp__.*linear.*__(?:save_issue|save_comment|create_issue|update_issue)$/i;

const CLAUDE_MATCHER =
  "Bash|mcp__.*linear.*__(save_issue|save_comment|create_issue|update_issue)";
const ANTIGRAVITY_MATCHER =
  "run_command|mcp__.*linear.*__(save_issue|save_comment|create_issue|update_issue)";
const CODEX_MATCHER = "Bash";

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
 * Detect harness protocol from explicit flag or payload shape.
 */
export function detectHarness(payload, explicitHarness = null) {
  if (explicitHarness) return explicitHarness.toLowerCase();
  if (payload && typeof payload === "object" && payload.toolCall) {
    return "antigravity";
  }
  return "claude";
}

/**
 * Evaluate a PreToolUse hook payload across Claude, Antigravity, and Codex.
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
  const toolCall =
    payload.toolCall && typeof payload.toolCall === "object"
      ? payload.toolCall
      : null;
  const toolName = String(
    toolCall?.name ?? payload.tool_name ?? payload.toolName ?? "",
  );
  const input = toolCall?.args ?? payload.tool_input ?? payload.toolInput ?? {};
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

/**
 * Format allow/deny output + exit code for the target harness.
 *
 * @param {{ rule: string, reason: string } | null} decision
 * @param {"claude" | "antigravity" | "codex"} harness
 */
export function formatHookResult(decision, harness = "claude") {
  if (harness === "antigravity") {
    if (!decision) {
      return { exitCode: 0, stdout: '{"decision":"allow"}\n', stderr: "" };
    }
    return {
      exitCode: 0,
      stdout: `${JSON.stringify({ decision: "deny", reason: decision.reason })}\n`,
      stderr: "",
    };
  }
  if (harness === "codex") {
    if (!decision) return { exitCode: 0, stdout: "", stderr: "" };
    return { exitCode: 2, stdout: "", stderr: `${decision.reason}\n` };
  }
  // claude (default)
  if (!decision) return { exitCode: 0, stdout: "", stderr: "" };
  return {
    exitCode: 0,
    stdout: `${formatDenyOutput(decision)}\n`,
    stderr: "",
  };
}

function readJsonOrEmpty(filePath) {
  if (!existsSync(filePath)) return {};
  const raw = readFileSync(filePath, "utf8").trim();
  return raw ? JSON.parse(raw) : {};
}

function upsertPreToolUseGroup(existingGroups, newGroup) {
  const list = Array.isArray(existingGroups) ? existingGroups : [];
  const filtered = list.filter((group) => {
    const hooks = Array.isArray(group?.hooks) ? group.hooks : [];
    return !hooks.some(
      (h) =>
        typeof h?.command === "string" &&
        h.command.trim().startsWith("factory guard-hook"),
    );
  });
  return [...filtered, newGroup];
}

/**
 * Idempotently merge the Factory PreToolUse guard hook into local harness
 * configs without overwriting existing user/Orca/Herdr hooks.
 */
export function installGuardHooks({
  homeDir = homedir(),
  targets = ["claude", "antigravity", "codex"],
} = {}) {
  const results = [];

  if (targets.includes("claude")) {
    const file = path.join(homeDir, ".claude", "settings.json");
    mkdirSync(path.dirname(file), { recursive: true });
    const data = readJsonOrEmpty(file);
    data.hooks = data.hooks && typeof data.hooks === "object" ? data.hooks : {};
    data.hooks.PreToolUse = upsertPreToolUseGroup(data.hooks.PreToolUse, {
      matcher: CLAUDE_MATCHER,
      hooks: [{ type: "command", command: "factory guard-hook", timeout: 5 }],
    });
    writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`);
    results.push({ harness: "claude", file });
  }

  if (targets.includes("antigravity")) {
    const file = path.join(homeDir, ".gemini", "config", "hooks.json");
    mkdirSync(path.dirname(file), { recursive: true });
    const data = readJsonOrEmpty(file);
    data["factory-guard"] = {
      PreToolUse: [
        {
          matcher: ANTIGRAVITY_MATCHER,
          hooks: [
            {
              type: "command",
              command: "factory guard-hook --harness antigravity",
              timeout: 5,
            },
          ],
        },
      ],
    };
    writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`);
    results.push({ harness: "antigravity", file });
  }

  if (targets.includes("codex")) {
    const file = path.join(homeDir, ".codex", "hooks.json");
    mkdirSync(path.dirname(file), { recursive: true });
    const data = readJsonOrEmpty(file);
    data.hooks = data.hooks && typeof data.hooks === "object" ? data.hooks : {};
    data.hooks.PreToolUse = upsertPreToolUseGroup(data.hooks.PreToolUse, {
      matcher: CODEX_MATCHER,
      hooks: [
        {
          type: "command",
          command: "factory guard-hook --harness codex",
          timeout: 5,
        },
      ],
    });
    writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`);
    results.push({ harness: "codex", file });
  }

  return results;
}

function parseCliArgs(argv = process.argv.slice(2)) {
  let harness = null;
  let install = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--harness") harness = argv[++i] ?? null;
    else if (argv[i] === "--install") install = true;
  }
  return { harness, install };
}

async function main() {
  const { harness: explicitHarness, install } = parseCliArgs();
  if (install) {
    const targets = explicitHarness
      ? [explicitHarness.toLowerCase()]
      : ["claude", "antigravity", "codex"];
    const installed = installGuardHooks({ targets });
    for (const r of installed) {
      console.log(`installed ${r.harness.padEnd(11)} -> ${r.file}`);
    }
    return;
  }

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
  const harness = detectHarness(payload, explicitHarness);
  const decision = evaluatePreToolUse(payload);
  const res = formatHookResult(decision, harness);
  if (res.stdout) process.stdout.write(res.stdout);
  if (res.stderr) process.stderr.write(res.stderr);
  if (res.exitCode !== 0) process.exit(res.exitCode);
}

if (import.meta.main || process.argv[1]?.endsWith("guard-hook.mjs")) {
  main().catch(() => {
    // Fail open on unexpected hook runtime errors so normal work is never wedged.
  });
}
