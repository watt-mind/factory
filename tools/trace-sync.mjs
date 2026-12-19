#!/usr/bin/env bun
/**
 * Unified fleet session-trace backup & Langfuse shipper (`factory trace-sync`).
 *
 * Two-lane pipeline across interactive harnesses (Claude Code, Codex,
 * Antigravity/Gemini brain, Pi), Factory logs/event-runtime, and optional
 * extra sources (e.g. k3s bot PVCs):
 *   Lane 1 (Lossless Raw Archive): Gzips and uploads raw transcripts plus
 *     WAL-safe event-runtime snapshots to R2 or Azure Blob (TRACE_SYNC_AZURE_CONTAINER_SAS_URL).
 *     Optionally prunes local interactive transcripts older than N days only
 *     after verifying the exact backup object exists (`--prune-local`).
 *   Lane 2 (Redacted Observability): Parses transcripts via `lib/transcript.mjs`,
 *     scrubs secrets, and pushes idempotent traces to Watt Mind Langfuse
 *     routed by project (`employees`, `factory`, `bots`).
 *
 * Usage:
 *   factory trace-sync [--dry-run] [--prune-local] [--retention-days N]
 *                      [--force] [--langfuse-only] [--r2-only] [--json]
 *   factory trace-sync --install-schedule [--dry-run]
 *   factory trace-sync --status [--json]
 */

import { createAzureClient } from "./trace-sync-azure.mjs";
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { backupDatabase } from "../event-runtime/lib/backup.mjs";
import { parseRun } from "../lib/transcript.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, "..");

export const DEFAULT_R2_BUCKET = "wm-session-traces";
export const DEFAULT_LOCAL_RETENTION_DAYS = 30;
export const DEFAULT_MAX_TOOL_SPANS = 50;
export const DEFAULT_MAX_TEXT_CHARS = 4000;
export const DEFAULT_CONCURRENCY = 12;
export const DEFAULT_CHUNK_SIZE = 100;
const DAY_MS = 24 * 60 * 60 * 1000;
const LOCK_STALE_MS = 6 * 60 * 60 * 1000;
const HEX64 = /^[a-f0-9]{64}$/;
const MAX_BATCH_BYTES = 450 * 1024;
const MAX_BATCH_EVENTS = 25;
const LANGFUSE_PUSH_CONCURRENCY = 4;

/** Parse a KEY=VALUE env file (ignoring comments and blank lines). */
export function parseEnvFile(text) {
  const out = {};
  for (const rawLine of String(text || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

export function defaultTraceSyncConfigPath(homeDir = os.homedir()) {
  return path.join(homeDir, ".config", "factory", "trace-sync.env");
}

export function defaultTraceSyncStatePath(homeDir = os.homedir()) {
  return path.join(homeDir, ".factory", "state", "trace-sync-state.json");
}

/**
 * Parse TRACE_SYNC_EXTRA_SOURCES entries (`<project>:<userId>:<harness>:<dir>`).
 * Windows drive prefixes are not expected here (macOS/Linux fleet).
 */
export function parseExtraSources(raw) {
  if (!raw || typeof raw !== "string") return [];
  const out = [];
  for (const entry of raw.split(",")) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(":");
    if (parts.length < 4) continue;
    const [project, userId, harness, ...dirParts] = parts;
    const dir = dirParts.join(":");
    if (!project || !userId || !harness || !dir) continue;
    out.push({
      project: project.trim(),
      userId: userId.trim(),
      harness: harness.trim(),
      dir: dir.trim(),
    });
  }
  return out;
}

/**
 * Load trace-sync configuration from env file + process.env overrides.
 */
export function loadTraceSyncConfig({
  env = process.env,
  homeDir = os.homedir(),
  configPath = env.TRACE_SYNC_CONFIG_PATH ||
    defaultTraceSyncConfigPath(homeDir),
} = {}) {
  let fileVars = {};
  if (configPath && existsSync(configPath)) {
    fileVars = parseEnvFile(readFileSync(configPath, "utf8"));
  }
  const get = (key, fallback = "") => env[key] ?? fileVars[key] ?? fallback;

  const retentionRaw = Number(
    get(
      "TRACE_SYNC_LOCAL_RETENTION_DAYS",
      String(DEFAULT_LOCAL_RETENTION_DAYS),
    ),
  );
  const localRetentionDays =
    Number.isFinite(retentionRaw) && retentionRaw >= 0
      ? retentionRaw
      : DEFAULT_LOCAL_RETENTION_DAYS;

  const concurrencyRaw = Number(
    get("TRACE_SYNC_CONCURRENCY", String(DEFAULT_CONCURRENCY)),
  );
  const concurrency =
    Number.isFinite(concurrencyRaw) && concurrencyRaw >= 1
      ? Math.max(1, Math.min(64, Math.trunc(concurrencyRaw)))
      : DEFAULT_CONCURRENCY;

  const chunkSizeRaw = Number(
    get("TRACE_SYNC_CHUNK_SIZE", String(DEFAULT_CHUNK_SIZE)),
  );
  const chunkSize =
    Number.isFinite(chunkSizeRaw) && chunkSizeRaw >= 1
      ? Math.max(1, Math.min(500, Math.trunc(chunkSizeRaw)))
      : DEFAULT_CHUNK_SIZE;

  const host = (
    get("TRACE_SYNC_HOST") || os.hostname().replace(/\.local$/, "")
  ).trim();
  const user = (get("TRACE_SYNC_USER") || os.userInfo().username).trim();

  const defaultLangfusePub = get("TRACE_SYNC_LANGFUSE_PUBLIC_KEY");
  const defaultLangfuseSec = get("TRACE_SYNC_LANGFUSE_SECRET_KEY");

  return {
    configPath,
    statePath: get("TRACE_SYNC_STATE_PATH", defaultTraceSyncStatePath(homeDir)),
    host,
    user,
    localRetentionDays,
    concurrency,
    chunkSize,
    azureContainerSasUrl: get("TRACE_SYNC_AZURE_CONTAINER_SAS_URL", null),
    r2: {
      bucket: get("TRACE_SYNC_R2_BUCKET", DEFAULT_R2_BUCKET),
      endpoint: get("TRACE_SYNC_R2_ENDPOINT").replace(/\/+$/, ""),
      accessKeyId: get("TRACE_SYNC_R2_ACCESS_KEY_ID"),
      secretAccessKey: get("TRACE_SYNC_R2_SECRET_ACCESS_KEY"),
      region: get("TRACE_SYNC_R2_REGION", "auto"),
    },
    langfuse: {
      url: get("TRACE_SYNC_LANGFUSE_URL").replace(/\/+$/, ""),
      projects: {
        employees: {
          publicKey: defaultLangfusePub,
          secretKey: defaultLangfuseSec,
        },
        factory: {
          publicKey:
            get("TRACE_SYNC_LANGFUSE_FACTORY_PUBLIC_KEY") || defaultLangfusePub,
          secretKey:
            get("TRACE_SYNC_LANGFUSE_FACTORY_SECRET_KEY") || defaultLangfuseSec,
        },
        bots: {
          publicKey:
            get("TRACE_SYNC_LANGFUSE_BOTS_PUBLIC_KEY") || defaultLangfusePub,
          secretKey:
            get("TRACE_SYNC_LANGFUSE_BOTS_SECRET_KEY") || defaultLangfuseSec,
        },
      },
    },
    extraSources: parseExtraSources(get("TRACE_SYNC_EXTRA_SOURCES")),
  };
}

/**
 * Scrub common secret tokens, keys, auth headers, and PEM blocks from text.
 * Used before sending transcript previews or tool snippets to Langfuse.
 */
export function redactSecrets(input) {
  if (typeof input !== "string" || input.length === 0) return "";
  return input
    .replace(
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
      "[REDACTED_PRIVATE_KEY]",
    )
    .replace(
      /\b(Authorization["']?\s*[:=]\s*["']?(?:Bearer|Basic)\s+)[^\s"'`]+/gi,
      "$1[REDACTED]",
    )
    .replace(/\b(Bearer\s+)[A-Za-z0-9_.-]{16,}/g, "$1[REDACTED]")
    .replace(/(https?:\/\/[^:@/\s]+:)([^@/\s]+)(@)/gi, "$1[REDACTED]$3")
    .replace(
      /\b(sk-ant-[A-Za-z0-9_-]{10,}|sk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{16,}|pk-lf-[A-Za-z0-9_-]{8,}|sk-lf-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|ph_secret_[A-Za-z0-9_-]{12,}|ph[cx]_[A-Za-z0-9_-]{12,}|nsec1[023456789acdefghjklmnpqrstuvwxyz]{20,}|xox[baprs]-[A-Za-z0-9-]{10,})/g,
      "[REDACTED_KEY]",
    )
    .replace(
      /\b([A-Za-z0-9_]*(?:secret|token|password|passwd|api_key|access_key|private_key)[A-Za-z0-9_]*["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s\n,&}]+)/gi,
      "$1[REDACTED]",
    );
}

function walkFiles(
  rootDir,
  predicate,
  out = [],
  { skipHiddenDirs = false } = {},
) {
  if (!rootDir || !existsSync(rootDir)) return out;
  let entries;
  try {
    entries = readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(rootDir, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      if (skipHiddenDirs && entry.name.startsWith(".")) continue;
      walkFiles(full, predicate, out, { skipHiddenDirs });
    } else if (entry.isFile() && predicate(full, entry.name)) {
      out.push(full);
    }
  }
  return out;
}

/**
 * Discover all local session trace files across harnesses + extra sources.
 */
export function discoverTraceFiles({
  homeDir = os.homedir(),
  extraSources = [],
} = {}) {
  const discovered = [];
  const seen = new Set();

  const add = (absPath, rootDir, meta) => {
    if (seen.has(absPath)) return;
    seen.add(absPath);
    let st;
    try {
      st = statSync(absPath);
    } catch {
      return;
    }
    if (!st.isFile() || st.size === 0) return;
    const relPath = path.relative(rootDir, absPath).split(path.sep).join("/");
    discovered.push({
      absPath,
      relPath,
      mtimeMs: st.mtimeMs,
      size: st.size,
      ...meta,
    });
  };

  const claudeDir = path.join(homeDir, ".claude", "projects");
  for (const f of walkFiles(claudeDir, (_p, name) => name.endsWith(".jsonl"))) {
    add(f, claudeDir, {
      source: "claude",
      harness: "claude",
      project: "employees",
      extra: false,
    });
  }

  for (const codexSub of ["sessions", "archived_sessions"]) {
    const codexDir = path.join(homeDir, ".codex", codexSub);
    for (const f of walkFiles(codexDir, (_p, name) =>
      name.endsWith(".jsonl"),
    )) {
      add(f, codexDir, {
        source: `codex-${codexSub}`,
        harness: "codex-session",
        project: "employees",
        extra: false,
      });
    }
  }

  for (const brainRel of [
    path.join(".gemini", "antigravity", "brain"),
    path.join(".gemini", "antigravity-cli", "brain"),
  ]) {
    const brainDir = path.join(homeDir, brainRel);
    if (!existsSync(brainDir)) continue;
    let convs;
    try {
      convs = readdirSync(brainDir, { withFileTypes: true });
    } catch {
      convs = [];
    }
    for (const conv of convs) {
      if (!conv.isDirectory()) continue;
      const transcript = path.join(
        brainDir,
        conv.name,
        ".system_generated",
        "logs",
        "transcript.jsonl",
      );
      if (existsSync(transcript)) {
        add(transcript, brainDir, {
          source: "agy-brain",
          harness: "agy-brain",
          project: "employees",
          extra: false,
        });
      }
    }
  }

  const piDir = path.join(homeDir, ".pi", "agent", "sessions");
  for (const f of walkFiles(piDir, (_p, name) => name.endsWith(".jsonl"))) {
    add(f, piDir, {
      source: "pi",
      harness: "pi",
      project: "employees",
      extra: false,
    });
  }

  const factoryLogsDir = path.join(homeDir, ".factory", "logs");
  for (const f of walkFiles(factoryLogsDir, (_p, name) =>
    name.endsWith(".jsonl"),
  )) {
    add(f, factoryLogsDir, {
      source: "factory-logs",
      harness: "factory",
      project: "factory",
      extra: false,
    });
  }

  const museDir = path.join(homeDir, ".local", "share", "muse", "sessions");
  for (const f of walkFiles(
    museDir,
    (_p, name) => name === "session.jsonl",
    [],
    { skipHiddenDirs: true },
  )) {
    add(f, museDir, {
      source: "muse",
      harness: "muse",
      project: "employees",
      extra: false,
      noPrune: true,
    });
  }

  for (const ex of extraSources) {
    for (const f of walkFiles(ex.dir, (_p, name) => name.endsWith(".jsonl"))) {
      add(f, ex.dir, {
        source: `${ex.harness}-${ex.userId}`,
        harness: ex.harness,
        project: ex.project,
        userId: ex.userId,
        extra: true,
      });
    }
  }

  return discovered;
}

/**
 * Discover event-runtime SQLite ledger & content-addressed artifacts.
 */
export function discoverEventRuntime({ homeDir = os.homedir() } = {}) {
  const eventsDir = path.join(homeDir, ".factory", "events");
  const dbFile = path.join(eventsDir, "runtime.db");
  const walFile = path.join(eventsDir, "runtime.db-wal");
  const artifactsDir = path.join(eventsDir, "artifacts");
  const dbStat = existsSync(dbFile) ? statSync(dbFile) : null;
  const walStat = existsSync(walFile) ? statSync(walFile) : null;
  const artifacts = [];
  if (existsSync(artifactsDir)) {
    for (const name of readdirSync(artifactsDir)) {
      if (!HEX64.test(name)) continue;
      const full = path.join(artifactsDir, name);
      try {
        const st = statSync(full);
        if (st.isFile() && st.size > 0) {
          artifacts.push({ sha256: name, absPath: full, size: st.size });
        }
      } catch {
        // skip unreadable entry
      }
    }
  }
  return {
    dbFile: dbStat?.isFile() ? dbFile : null,
    dbMtimeMs: dbStat?.mtimeMs ?? 0,
    dbSize: dbStat?.size ?? 0,
    walMtimeMs: walStat?.isFile() ? walStat.mtimeMs : 0,
    walSize: walStat?.isFile() ? walStat.size : 0,
    artifacts,
  };
}

/**
 * Discover OpenCode SQLite database (`~/.local/share/opencode/opencode.db`).
 */
export function discoverOpenCode({ homeDir = os.homedir() } = {}) {
  const ocDir = path.join(homeDir, ".local", "share", "opencode");
  const dbFile = path.join(ocDir, "opencode.db");
  const walFile = path.join(ocDir, "opencode.db-wal");
  const dbStat = existsSync(dbFile) ? statSync(dbFile) : null;
  const walStat = existsSync(walFile) ? statSync(walFile) : null;
  return {
    dbFile: dbStat?.isFile() ? dbFile : null,
    dbMtimeMs: dbStat?.mtimeMs ?? 0,
    dbSize: dbStat?.size ?? 0,
    walMtimeMs: walStat?.isFile() ? walStat.mtimeMs : 0,
    walSize: walStat?.isFile() ? walStat.size : 0,
  };
}

function clip(text, max = DEFAULT_MAX_TEXT_CHARS) {
  const s = redactSecrets(String(text ?? "")).trim();
  if (s.length <= max) return s;
  return `${s.slice(0, max - 1)}…`;
}

function extractTextFromContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (typeof part === "string") return part;
      if (part && typeof part === "object" && typeof part.text === "string") {
        return part.text;
      }
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

function inferRepoFromCwd(cwd, relPath) {
  if (cwd && typeof cwd === "string") {
    const clean = cwd.replace(/\/+$/, "");
    if (clean) {
      const base = path.basename(clean);
      if (base && base !== "." && base !== "/") return base;
    }
  }
  if (relPath) {
    const first = relPath.split("/")[0] || "";
    const decoded = first.replace(/^--/, "").split("-").filter(Boolean);
    if (decoded.length > 0) return decoded[decoded.length - 1];
  }
  return "unknown";
}

/**
 * Deterministic UUID-shaped ID from an arbitrary seed string (for Langfuse trace IDs).
 */
export function deterministicUuid(seed) {
  const hex = createHash("sha256").update(seed).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Parse and enrich a JSONL transcript into a redacted Langfuse-ready summary.
 */
export function summarizeTranscript(item, text) {
  const parseKey =
    item.harness === "claude" ? `claude:${item.absPath}` : item.absPath;
  const parsed = parseRun(parseKey, text, item.mtimeMs);

  let sessionId = null;
  let cwd = null;
  let model = null;
  let firstTs = null;
  let lastTs = null;
  let inputPreview = "";
  let outputPreview = "";
  let piTurns = 0;
  let piIn = 0;
  let piOut = 0;
  let piCacheRead = 0;
  let piCacheWrite = 0;
  let piCost = 0;
  let piErrors = 0;
  let museTurns = 0;
  let museIn = 0;
  let museOut = 0;
  let museCacheRead = 0;
  let museCacheWrite = 0;
  let museErrors = 0;
  const toolEvents = [];

  const toMs = (raw) => {
    if (typeof raw === "number" && Number.isFinite(raw)) {
      if (raw > 1e14) return Math.floor(raw / 1000);
      if (raw > 1e11) return raw;
      return raw * 1000;
    }
    return Date.parse(raw);
  };

  const trackTs = (raw) => {
    if (!raw) return;
    const ms = toMs(raw);
    if (!Number.isFinite(ms)) return;
    const iso = new Date(ms).toISOString();
    if (!firstTs || ms < Date.parse(firstTs)) firstTs = iso;
    if (!lastTs || ms > Date.parse(lastTs)) lastTs = iso;
  };

  for (const line of text.split("\n")) {
    if (!line.startsWith("{")) continue;
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    trackTs(e.timestamp ?? e.created_at ?? e.recorded_at);

    if (!cwd && typeof e.cwd === "string") cwd = e.cwd;
    if (!cwd && typeof e.payload?.cwd === "string") cwd = e.payload.cwd;
    if (
      !cwd &&
      e.payload_type === "runtime.session.metadata" &&
      typeof e.payload?.record?.workspace_root === "string"
    ) {
      cwd = e.payload.record.workspace_root;
    }
    if (!sessionId && typeof e.sessionId === "string") sessionId = e.sessionId;
    if (!sessionId && e.type === "session" && typeof e.id === "string") {
      sessionId = e.id;
    }
    if (
      !sessionId &&
      e.type === "session_meta" &&
      typeof e.payload?.id === "string"
    ) {
      sessionId = e.payload.id;
    }
    if (
      !sessionId &&
      e.stream?.kind === "session" &&
      typeof e.stream?.id === "string"
    ) {
      sessionId = e.stream.id;
    }

    if (
      e.payload_type === "runtime.session.metadata" &&
      e.payload?.record?.model_id
    ) {
      model = String(e.payload.record.model_id);
    }
    if (
      e.payload_type === "run.model.configured" &&
      e.payload?.record?.model_id
    ) {
      model = String(e.payload.record.model_id);
    }
    if (e.payload_type === "runtime.user_intent.accepted" && !inputPreview) {
      const txt = extractTextFromContent(
        e.payload?.model_messages?.[0]?.content,
      );
      if (txt) inputPreview = txt;
    }
    if (e.payload_type === "runtime.session" && e.payload?.event) {
      const ev = e.payload.event;
      const evIso =
        typeof e.recorded_at === "number" &&
        Number.isFinite(toMs(e.recorded_at))
          ? new Date(toMs(e.recorded_at)).toISOString()
          : null;
      if (
        (ev.kind === "user_prompt_display" || ev.kind === "started") &&
        typeof ev.prompt === "string" &&
        ev.prompt &&
        !inputPreview
      ) {
        inputPreview = ev.prompt;
      }
      if (
        ev.kind === "assistant_message_committed" &&
        typeof ev.text === "string" &&
        ev.text
      ) {
        outputPreview = ev.text;
      }
      if (
        ev.kind === "assistant_tool_calls_committed" &&
        Array.isArray(ev.tool_calls)
      ) {
        for (const tc of ev.tool_calls) {
          if (toolEvents.length >= DEFAULT_MAX_TOOL_SPANS) break;
          toolEvents.push({
            name: tc.name || "tool",
            brief: clip(
              typeof tc.args === "string"
                ? tc.args
                : JSON.stringify(tc.args ?? {}),
              240,
            ),
            ts: evIso,
          });
        }
      }
      if (ev.kind === "model_completed") {
        museTurns++;
        if (ev.model) model = String(ev.model);
        const u = ev.usage;
        if (u && typeof u === "object") {
          museIn += u.input_tokens ?? 0;
          museOut += u.output_tokens ?? 0;
          museCacheRead += u.cache_read_tokens ?? u.cached_tokens ?? 0;
          museCacheWrite += u.cache_write_tokens ?? 0;
        }
      }
      if (ev.kind === "failed" || ev.kind === "model_failure_terminal_intent") {
        museErrors++;
      }
    }

    if (e.type === "model_change" && e.modelId) {
      model = String(e.modelId);
    }
    if (e.type === "turn_context" && e.payload?.model) {
      model = String(e.payload.model);
    }
    if (e.type === "assistant" && e.message) {
      if (e.message.model) model = String(e.message.model);
      const txt = extractTextFromContent(e.message.content);
      if (txt) outputPreview = txt;
      if (
        Array.isArray(e.message.content) &&
        toolEvents.length < DEFAULT_MAX_TOOL_SPANS
      ) {
        for (const p of e.message.content) {
          if (
            p.type === "tool_use" &&
            toolEvents.length < DEFAULT_MAX_TOOL_SPANS
          ) {
            toolEvents.push({
              name: p.name || "tool",
              brief: clip(
                p.input?.command ??
                  p.input?.file_path ??
                  p.input?.pattern ??
                  "",
                240,
              ),
              ts: e.timestamp || null,
            });
          }
        }
      }
    }
    if (e.type === "user" && e.message && !inputPreview) {
      const txt = extractTextFromContent(e.message.content);
      if (txt) inputPreview = txt;
    }

    // Interactive Codex session format
    if (
      e.type === "event_msg" &&
      e.payload?.type === "user_message" &&
      !inputPreview
    ) {
      inputPreview = String(e.payload.message ?? "");
    }
    if (e.type === "event_msg" && e.payload?.type === "agent_message") {
      outputPreview = String(e.payload.message ?? "");
    }
    if (
      e.type === "response_item" &&
      (e.payload?.type === "function_call" ||
        e.payload?.type === "custom_tool_call") &&
      toolEvents.length < DEFAULT_MAX_TOOL_SPANS
    ) {
      toolEvents.push({
        name: e.payload.name || "tool",
        brief: clip(e.payload.arguments ?? e.payload.input ?? "", 240),
        ts: e.timestamp || null,
      });
    }

    // Antigravity brain format
    if (e.type === "USER_INPUT" && !inputPreview) {
      inputPreview = String(e.content ?? e.text ?? "");
    }
    if (e.type === "PLANNER_RESPONSE") {
      if (e.content || e.response) {
        outputPreview = String(e.content ?? e.response ?? "");
      }
      if (!model && e.model) model = String(e.model);
      for (const tc of e.tool_calls ?? []) {
        if (toolEvents.length >= DEFAULT_MAX_TOOL_SPANS) break;
        toolEvents.push({
          name: tc.name || "tool",
          brief: clip(
            tc.args?.CommandLine ??
              tc.args?.command ??
              tc.args?.Path ??
              tc.args?.AbsolutePath ??
              "",
            240,
          ),
          ts: e.created_at || null,
        });
      }
    }

    // Interactive Pi session format (`type: "message"`, `message.role`)
    if (e.type === "message" && e.message) {
      if (e.message.role === "user" && !inputPreview) {
        inputPreview = extractTextFromContent(e.message.content);
      } else if (e.message.role === "assistant") {
        piTurns++;
        if (e.message.model) model = String(e.message.model);
        const txt = extractTextFromContent(e.message.content);
        if (txt) outputPreview = txt;
        const u = e.message.usage;
        if (u && typeof u === "object") {
          piIn += u.input ?? u.input_tokens ?? 0;
          piOut += u.output ?? u.output_tokens ?? 0;
          piCacheRead += u.cacheRead ?? u.cache_read_input_tokens ?? 0;
          piCacheWrite += u.cacheWrite ?? u.cache_creation_input_tokens ?? 0;
          if (typeof u.cost?.total === "number") piCost += u.cost.total;
        }
        if (Array.isArray(e.message.content)) {
          for (const p of e.message.content) {
            if (
              p.type === "toolCall" &&
              toolEvents.length < DEFAULT_MAX_TOOL_SPANS
            ) {
              toolEvents.push({
                name: p.name || "tool",
                brief: clip(JSON.stringify(p.arguments ?? {}), 240),
                ts: e.timestamp || null,
              });
            }
          }
        }
      } else if (e.message.role === "toolResult" && e.message.isError) {
        piErrors++;
      }
    }

    // Factory result envelope
    if (e.type === "result" && typeof e.result === "string" && e.result) {
      outputPreview = e.result;
    }
  }

  const harness =
    parsed.harness && parsed.harness !== "unknown"
      ? parsed.harness
      : item.harness || "unknown";
  const repo =
    parsed.repo &&
    parsed.repo !== path.basename(item.absPath).replace(/\.jsonl$/, "")
      ? parsed.repo
      : inferRepoFromCwd(cwd, item.relPath);
  const inputTokens = parsed.in || piIn || museIn;
  const outputTokens = parsed.out || piOut || museOut;
  const cacheReadTokens = parsed.cacheRead || piCacheRead || museCacheRead;
  const cacheWriteTokens = parsed.cacheWrite || piCacheWrite || museCacheWrite;
  const totalTokens =
    inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens;
  const cost =
    parsed.cost > 0 ? parsed.cost : piCost > 0 ? piCost : parsed.estCost;
  const turns =
    parsed.turns || piTurns || museTurns || (toolEvents.length > 0 ? 1 : 0);
  const errors = parsed.errors || piErrors || museErrors;
  const fallbackIso = new Date(item.mtimeMs || Date.now()).toISOString();
  const startIso = firstTs || fallbackIso;
  const endIso =
    lastTs ||
    (parsed.durMs > 0
      ? new Date(Date.parse(startIso) + parsed.durMs).toISOString()
      : startIso);

  return {
    harness,
    repo,
    ticket: parsed.ticket,
    stage: parsed.stage,
    sessionId:
      sessionId ||
      (item.source === "agy-brain"
        ? item.relPath.split("/")[0] || deterministicUuid(item.relPath)
        : item.source === "muse"
          ? path.basename(path.dirname(item.relPath)) ||
            deterministicUuid(item.relPath)
          : path.basename(item.relPath, ".jsonl") ||
            deterministicUuid(item.relPath)),
    model: model || "unknown",
    startIso,
    endIso,
    turns,
    tools: parsed.tools || toolEvents.length,
    errors,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    totalTokens,
    cost: Number((cost || 0).toFixed(6)),
    inputPreview: clip(inputPreview),
    outputPreview: clip(outputPreview),
    toolEvents,
  };
}

/**
 * Build a sanitized Langfuse `/api/public/ingestion` event batch for one transcript.
 */
export function buildLangfuseBatch(
  item,
  summary,
  { host, defaultUser, sha256 },
) {
  const traceId = deterministicUuid(`${host}:${item.source}:${item.relPath}`);
  const userId = item.userId || defaultUser;
  const tags = Array.from(
    new Set(
      [summary.harness, host, summary.repo, item.source, summary.ticket].filter(
        Boolean,
      ),
    ),
  );
  const events = [
    {
      id: `${traceId}-trace`,
      type: "trace-create",
      timestamp: summary.endIso,
      body: {
        id: traceId,
        timestamp: summary.startIso,
        name: `${summary.harness}:${summary.repo}`,
        userId,
        sessionId: summary.sessionId,
        tags,
        input: summary.inputPreview || undefined,
        output: summary.outputPreview || undefined,
        metadata: {
          host,
          source: item.source,
          harness: summary.harness,
          repo: summary.repo,
          ticket: summary.ticket,
          stage: summary.stage,
          turns: summary.turns,
          tools: summary.tools,
          errors: summary.errors,
          relPath: item.relPath,
          sha256,
        },
      },
    },
    {
      id: `${traceId}-gen`,
      type: "generation-create",
      timestamp: summary.endIso,
      body: {
        id: `${traceId}-gen`,
        traceId,
        name: `${summary.harness}-session`,
        startTime: summary.startIso,
        endTime: summary.endIso,
        model: summary.model,
        input: summary.inputPreview || undefined,
        output: summary.outputPreview || undefined,
        usage: {
          input: summary.inputTokens,
          output: summary.outputTokens,
          total: summary.totalTokens,
          unit: "TOKENS",
        },
        costDetails: summary.cost > 0 ? { total: summary.cost } : undefined,
        level: summary.errors > 0 ? "WARNING" : "DEFAULT",
      },
    },
  ];

  for (let i = 0; i < summary.toolEvents.length; i++) {
    const te = summary.toolEvents[i];
    events.push({
      id: `${traceId}-tool-${i}`,
      type: "span-create",
      timestamp: te.ts || summary.startIso,
      body: {
        id: `${traceId}-tool-${i}`,
        traceId,
        name: `tool:${te.name}`,
        startTime: te.ts || summary.startIso,
        input: te.brief || undefined,
      },
    });
  }

  return events;
}

/**
 * Push Langfuse ingestion events in bounded chunks with retry on transient errors.
 */
export async function pushToLangfuse(
  { url, publicKey, secretKey },
  events,
  { fetchFn = fetch } = {},
) {
  if (!url || !publicKey || !secretKey || events.length === 0) {
    return { pushed: 0, chunks: 0 };
  }
  const auth = Buffer.from(`${publicKey}:${secretKey}`).toString("base64");
  const endpoint = `${url}/api/public/ingestion`;
  const chunks = [];
  let current = [];
  let currentBytes = 0;

  for (const ev of events) {
    const evBytes = Buffer.byteLength(JSON.stringify(ev), "utf8");
    if (
      current.length > 0 &&
      (current.length >= MAX_BATCH_EVENTS ||
        currentBytes + evBytes > MAX_BATCH_BYTES)
    ) {
      chunks.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(ev);
    currentBytes += evBytes;
  }
  if (current.length > 0) chunks.push(current);

  let pushed = 0;
  let firstErr = null;
  await runPool(chunks, LANGFUSE_PUSH_CONCURRENCY, async (batch) => {
    const body = JSON.stringify({ batch });
    let lastErr = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const res = await fetchFn(endpoint, {
          method: "POST",
          headers: {
            Authorization: `Basic ${auth}`,
            "Content-Type": "application/json",
          },
          body,
        });
        if (res.ok || res.status === 207) {
          if (res.status === 207) {
            const parsed = await res.json().catch(() => null);
            if (!parsed || !Array.isArray(parsed.errors)) {
              throw new Error("Langfuse ingestion 207 returned invalid JSON");
            }
            if (parsed.errors.length > 0) {
              const nonRetryable = parsed.errors.some(
                (e) =>
                  typeof e?.status === "number" &&
                  e.status >= 400 &&
                  e.status < 500 &&
                  e.status !== 429,
              );
              lastErr = new Error(
                `Langfuse ingestion partial error: ${JSON.stringify(parsed.errors[0])}`,
              );
              if (nonRetryable) break;
              throw lastErr;
            }
          }
          pushed += batch.length;
          lastErr = null;
          break;
        }
        const errText = await res.text().catch(() => "");
        lastErr = new Error(`HTTP ${res.status}: ${errText.slice(0, 200)}`);
        if (res.status < 500 && res.status !== 429) break;
      } catch (err) {
        lastErr = err;
      }
      if (attempt < 3) await Bun.sleep(250 * attempt);
    }
    if (lastErr && !firstErr) firstErr = lastErr;
  });
  if (firstErr) throw firstErr;
  return { pushed, chunks: chunks.length };
}

/**
 * Format R2 object key for a raw session trace file.
 */
export function formatRawR2Key({ host, user, source, mtimeMs, relPath }) {
  const day = new Date(mtimeMs || Date.now()).toISOString().slice(0, 10);
  const slug = relPath.replace(/[^A-Za-z0-9._/-]+/g, "_");
  return `raw/${host}/${user}/${source}/${day}/${slug}.gz`;
}

/**
 * Prune local non-extra transcript files older than retentionDays ONLY after
 * confirming the backed-up object exists in the configured raw store.
 */
export async function pruneLocalFiles(
  items,
  stateFiles,
  s3Client,
  {
    retentionDays = DEFAULT_LOCAL_RETENTION_DAYS,
    nowMs = Date.now(),
    dryRun = false,
  } = {},
) {
  if (!Number.isFinite(retentionDays) || retentionDays <= 0 || !s3Client) {
    return { prunedFiles: 0, prunedBytes: 0, skippedUnverified: 0 };
  }
  const cutoffMs = nowMs - retentionDays * DAY_MS;
  let prunedFiles = 0;
  let prunedBytes = 0;
  let skippedUnverified = 0;

  for (const item of items) {
    if (item.extra || item.noPrune) continue;
    if (item.mtimeMs >= cutoffMs) continue;
    const entry = stateFiles[item.absPath];
    if (!entry?.r2Key || (entry.sha256 && entry.r2Sha256 !== entry.sha256)) {
      skippedUnverified++;
      continue;
    }
    let exists;
    try {
      exists = await s3Client.exists(entry.r2Key);
    } catch {
      exists = false;
    }
    if (!exists) {
      skippedUnverified++;
      continue;
    }
    if (!dryRun) {
      unlinkSync(item.absPath);
      delete stateFiles[item.absPath];
    }
    prunedFiles++;
    prunedBytes += item.size;
  }

  return { prunedFiles, prunedBytes, skippedUnverified };
}

function loadState(statePath) {
  if (!statePath || !existsSync(statePath)) {
    return {
      version: 1,
      files: {},
      artifacts: {},
      runtimeDb: null,
      opencodeDb: null,
      opencodeLangfuseDb: null,
      opencodeSessions: {},
      lastRun: null,
    };
  }
  try {
    const parsed = JSON.parse(readFileSync(statePath, "utf8"));
    return {
      version: 1,
      files:
        parsed.files && typeof parsed.files === "object" ? parsed.files : {},
      artifacts:
        parsed.artifacts && typeof parsed.artifacts === "object"
          ? parsed.artifacts
          : {},
      runtimeDb: parsed.runtimeDb ?? null,
      opencodeDb: parsed.opencodeDb ?? null,
      opencodeLangfuseDb: parsed.opencodeLangfuseDb ?? null,
      opencodeSessions:
        parsed.opencodeSessions && typeof parsed.opencodeSessions === "object"
          ? parsed.opencodeSessions
          : {},
      lastRun: parsed.lastRun ?? null,
    };
  } catch {
    return {
      version: 1,
      files: {},
      artifacts: {},
      runtimeDb: null,
      opencodeDb: null,
      opencodeLangfuseDb: null,
      opencodeSessions: {},
      lastRun: null,
    };
  }
}

function saveStateAtomic(statePath, state) {
  mkdirSync(path.dirname(statePath), { recursive: true });
  const tmp = `${statePath}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
  try {
    writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
    renameSync(tmp, statePath);
  } finally {
    if (existsSync(tmp)) rmSync(tmp, { force: true });
  }
}

function createS3Client(r2) {
  if (!r2.endpoint || !r2.accessKeyId || !r2.secretAccessKey || !r2.bucket) {
    return null;
  }
  return new Bun.S3Client({
    accessKeyId: r2.accessKeyId,
    secretAccessKey: r2.secretAccessKey,
    endpoint: r2.endpoint,
    bucket: r2.bucket,
    region: r2.region || "auto",
  });
}

async function runPool(items, concurrency, worker) {
  if (items.length === 0) return;
  const limit = Math.max(1, Math.min(concurrency || 1, items.length));
  let idx = 0;
  const runners = Array.from({ length: limit }, async () => {
    while (true) {
      const i = idx++;
      if (i >= items.length) return;
      await worker(items[i], i);
    }
  });
  await Promise.all(runners);
}

async function writeS3WithRetry(s3Client, key, data, opts) {
  let lastErr = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await s3Client.write(key, data, opts);
      return;
    } catch (err) {
      lastErr = err;
      if (attempt < 3) await Bun.sleep(250 * attempt);
    }
  }
  throw lastErr;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

export function acquireSyncLock(lockPath, nowMs = Date.now()) {
  mkdirSync(path.dirname(lockPath), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(
        lockPath,
        JSON.stringify({
          pid: process.pid,
          startedAt: new Date(nowMs).toISOString(),
        }),
        { flag: "wx", mode: 0o600 },
      );
      return { acquired: true };
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
      let holderPid = null;
      let startedMs = NaN;
      try {
        const parsed = JSON.parse(readFileSync(lockPath, "utf8"));
        if (Number.isInteger(parsed?.pid)) holderPid = parsed.pid;
        if (parsed?.startedAt) startedMs = Date.parse(parsed.startedAt);
      } catch {
        // Corrupt or truncated lock file; fall back to mtime check.
      }
      if (!Number.isFinite(startedMs)) {
        try {
          startedMs = statSync(lockPath).mtimeMs;
        } catch {
          startedMs = nowMs;
        }
      }
      const ageMs = Math.max(0, nowMs - startedMs);
      if (
        holderPid !== null &&
        isPidAlive(holderPid) &&
        ageMs < LOCK_STALE_MS
      ) {
        return { acquired: false, holderPid };
      }
      try {
        unlinkSync(lockPath);
      } catch {
        // Lock removed concurrently; retry acquire.
      }
    }
  }
  return { acquired: false, holderPid: null };
}

export function releaseSyncLock(lockPath) {
  try {
    const parsed = JSON.parse(readFileSync(lockPath, "utf8"));
    if (parsed?.pid !== process.pid) return;
    unlinkSync(lockPath);
  } catch {
    // Already absent or unreadable.
  }
}

/**
 * Execute one end-to-end trace-sync pass (raw backup + Langfuse push + optional prune).
 */
export async function runTraceSync({
  config,
  homeDir = os.homedir(),
  dryRun = false,
  force = false,
  pruneLocal = false,
  retentionDays = config.localRetentionDays,
  concurrency = config.concurrency ?? DEFAULT_CONCURRENCY,
  chunkSize = config.chunkSize ?? DEFAULT_CHUNK_SIZE,
  r2Only = false,
  langfuseOnly = false,
  s3Client = createS3Client(config.r2),
  fetchFn = fetch,
  nowMs = Date.now(),
} = {}) {
  const rawClient =
    config.azureContainerSasUrl == null
      ? s3Client
      : createAzureClient(config.azureContainerSasUrl, fetchFn);
  if (config.azureContainerSasUrl != null && !s3Client)
    throw new Error("R2 manifest storage is required for Azure trace sync");
  const lockPath =
    !dryRun && config.statePath ? `${config.statePath}.lock` : null;
  if (lockPath) {
    const lockRes = acquireSyncLock(lockPath, nowMs);
    if (!lockRes.acquired) {
      return {
        ok: true,
        skippedLocked: true,
        holderPid: lockRes.holderPid,
        at: new Date(nowMs).toISOString(),
        timestampSec: Math.floor(nowMs / 1000),
        host: config.host,
        user: config.user,
        dryRun,
        filesDiscovered: 0,
        rawUploaded: 0,
        langfusePushed: 0,
        prunedFiles: 0,
        prunedBytes: 0,
        skippedUnverified: 0,
        errors: 0,
        errorSamples: [],
        byHarness: {},
      };
    }
  }

  try {
    const effectiveConcurrency = Math.max(
      1,
      Math.min(64, Number(concurrency) || DEFAULT_CONCURRENCY),
    );
    const effectiveChunkSize = Math.max(
      1,
      Math.min(500, Number(chunkSize) || DEFAULT_CHUNK_SIZE),
    );
    const state = loadState(config.statePath);
    const items = discoverTraceFiles({
      homeDir,
      extraSources: config.extraSources,
    });

    const byHarness = {};
    const bumpHarness = (harness, patch) => {
      const cur = byHarness[harness] ?? {
        files: 0,
        bytesRaw: 0,
        bytesCompressed: 0,
        rawUploaded: 0,
        tracesPushed: 0,
        prunedFiles: 0,
        prunedBytes: 0,
        errors: 0,
      };
      for (const [k, v] of Object.entries(patch)) {
        cur[k] = (cur[k] ?? 0) + v;
      }
      byHarness[harness] = cur;
    };

    let rawUploaded = 0;
    let langfusePushed = 0;
    let errorCount = 0;
    const errors = [];

    for (let start = 0; start < items.length; start += effectiveChunkSize) {
      const slice = items.slice(start, start + effectiveChunkSize);
      const workItems = [];
      for (const item of slice) {
        bumpHarness(item.harness, { files: 1, bytesRaw: item.size });
        const prev = state.files[item.absPath];
        const unchangedMeta =
          !force &&
          prev &&
          prev.mtimeMs === item.mtimeMs &&
          prev.size === item.size;

        const needsR2Check =
          !langfuseOnly &&
          rawClient &&
          (!unchangedMeta || !prev?.r2Key || prev?.r2Sha256 !== prev?.sha256);
        const needsLangfuseCheck =
          !r2Only &&
          config.langfuse.url &&
          (!unchangedMeta ||
            !prev?.langfuseSha256 ||
            prev?.langfuseSha256 !== prev?.sha256);

        if (!needsR2Check && !needsLangfuseCheck) {
          if (prev?.bytesCompressed) {
            bumpHarness(item.harness, {
              bytesCompressed: prev.bytesCompressed,
            });
          }
          continue;
        }
        workItems.push(item);
      }

      if (workItems.length === 0) continue;

      const chunkEventsByProject = {
        employees: [],
        factory: [],
        bots: [],
      };
      const chunkLangfuseUpdates = [];

      await runPool(workItems, effectiveConcurrency, async (item) => {
        const prev = state.files[item.absPath];
        let rawBytes;
        try {
          rawBytes = readFileSync(item.absPath);
        } catch (err) {
          errorCount++;
          bumpHarness(item.harness, { errors: 1 });
          errors.push(`read ${item.absPath}: ${err.message}`);
          return;
        }

        const sha256 = createHash("sha256").update(rawBytes).digest("hex");
        let r2Key = prev?.r2Key || null;
        let r2Sha256 = prev?.r2Sha256 || null;
        let r2UploadedAt = prev?.r2UploadedAt || null;
        let bytesCompressed = prev?.bytesCompressed || 0;

        if (
          !langfuseOnly &&
          rawClient &&
          (force || r2Sha256 !== sha256 || !r2Key)
        ) {
          const targetKey = formatRawR2Key({
            host: config.host,
            user: item.userId || config.user,
            source: item.source,
            mtimeMs: item.mtimeMs,
            relPath: item.relPath,
          });
          const gz = Bun.gzipSync(rawBytes);
          if (!dryRun) {
            try {
              await writeS3WithRetry(rawClient, targetKey, gz, {
                type: "application/gzip",
              });
              r2Key = targetKey;
              r2Sha256 = sha256;
              r2UploadedAt = new Date(nowMs).toISOString();
              bytesCompressed = gz.byteLength;
              rawUploaded++;
              bumpHarness(item.harness, { rawUploaded: 1, bytesCompressed });
            } catch (err) {
              errorCount++;
              bumpHarness(item.harness, { errors: 1 });
              errors.push(`raw upload ${targetKey}: ${err.message}`);
            }
          } else {
            r2Key = targetKey;
            r2Sha256 = sha256;
            r2UploadedAt = new Date(nowMs).toISOString();
            bytesCompressed = gz.byteLength;
            rawUploaded++;
            bumpHarness(item.harness, { rawUploaded: 1, bytesCompressed });
          }
        } else if (bytesCompressed) {
          bumpHarness(item.harness, { bytesCompressed });
        }

        const langfuseSha256 = prev?.langfuseSha256 || null;
        if (
          !r2Only &&
          config.langfuse.url &&
          (force || langfuseSha256 !== sha256)
        ) {
          try {
            const text = rawBytes.toString("utf8");
            const summary = summarizeTranscript(item, text);
            const batch = buildLangfuseBatch(item, summary, {
              host: config.host,
              defaultUser: config.user,
              sha256,
            });
            const projKey = chunkEventsByProject[item.project]
              ? item.project
              : "employees";
            chunkEventsByProject[projKey].push(...batch);
            chunkLangfuseUpdates.push({
              absPath: item.absPath,
              harness: summary.harness,
              sha256,
              projKey,
            });
          } catch (err) {
            errorCount++;
            bumpHarness(item.harness, { errors: 1 });
            errors.push(`parse ${item.absPath}: ${err.message}`);
          }
        }

        state.files[item.absPath] = {
          mtimeMs: item.mtimeMs,
          size: item.size,
          sha256,
          r2Key,
          r2Sha256,
          bytesCompressed,
          r2UploadedAt,
          langfuseSha256,
          langfusePushedAt: prev?.langfusePushedAt || null,
        };
      });

      for (const [projKey, events] of Object.entries(chunkEventsByProject)) {
        if (events.length === 0) continue;
        const creds = config.langfuse.projects[projKey];
        if (!creds?.publicKey || !creds?.secretKey) continue;
        try {
          if (!dryRun) {
            await pushToLangfuse(
              {
                url: config.langfuse.url,
                publicKey: creds.publicKey,
                secretKey: creds.secretKey,
              },
              events,
              { fetchFn },
            );
          }
          const tracesForProj = chunkLangfuseUpdates.filter(
            (u) => u.projKey === projKey,
          );
          for (const u of tracesForProj) {
            langfusePushed++;
            bumpHarness(u.harness, { tracesPushed: 1 });
            if (state.files[u.absPath]) {
              state.files[u.absPath].langfuseSha256 = u.sha256;
              state.files[u.absPath].langfusePushedAt = new Date(
                nowMs,
              ).toISOString();
            }
          }
        } catch (err) {
          errorCount++;
          errors.push(`langfuse push (${projKey}): ${err.message}`);
        }
      }

      if (!dryRun) {
        saveStateAtomic(config.statePath, state);
      }
    }

    // Event-runtime snapshot (runtime.db + content-addressed artifacts)
    if (!langfuseOnly && rawClient) {
      const rt = discoverEventRuntime({ homeDir });
      if (
        rt.dbFile &&
        (force ||
          !state.runtimeDb ||
          state.runtimeDb.mtimeMs !== rt.dbMtimeMs ||
          state.runtimeDb.size !== rt.dbSize ||
          (state.runtimeDb.walMtimeMs ?? 0) !== rt.walMtimeMs ||
          (state.runtimeDb.walSize ?? 0) !== rt.walSize)
      ) {
        const tmpDir = mkdtempSync(
          path.join(os.tmpdir(), "factory-trace-sync-"),
        );
        const tmpDb = path.join(tmpDir, "runtime.db");
        try {
          if (!dryRun) {
            backupDatabase(rt.dbFile, tmpDb);
            const dbGz = Bun.gzipSync(readFileSync(tmpDb));
            const day = new Date(nowMs).toISOString().slice(0, 10);
            const dbKey = `raw/${config.host}/${config.user}/event-runtime/${day}/runtime.db.gz`;
            await writeS3WithRetry(rawClient, dbKey, dbGz, {
              type: "application/gzip",
            });
            state.runtimeDb = {
              mtimeMs: rt.dbMtimeMs,
              size: rt.dbSize,
              walMtimeMs: rt.walMtimeMs,
              walSize: rt.walSize,
              r2Key: dbKey,
              bytesCompressed: dbGz.byteLength,
              uploadedAt: new Date(nowMs).toISOString(),
            };
            rawUploaded++;
            bumpHarness("event-runtime", {
              files: 1,
              bytesRaw: rt.dbSize,
              bytesCompressed: dbGz.byteLength,
              rawUploaded: 1,
            });
          }
        } catch (err) {
          errorCount++;
          bumpHarness("event-runtime", { errors: 1 });
          errors.push(`event-runtime db backup: ${err.message}`);
        } finally {
          if (existsSync(tmpDir))
            rmSync(tmpDir, { recursive: true, force: true });
        }
      }

      const pendingArts = rt.artifacts.filter(
        (art) => force || !state.artifacts[art.sha256],
      );
      await runPool(pendingArts, effectiveConcurrency, async (art) => {
        try {
          const gz = Bun.gzipSync(readFileSync(art.absPath));
          const artKey = `raw/${config.host}/${config.user}/event-runtime/artifacts/${art.sha256}.gz`;
          if (!dryRun) {
            await writeS3WithRetry(rawClient, artKey, gz, {
              type: "application/gzip",
            });
            state.artifacts[art.sha256] = {
              r2Key: artKey,
              size: art.size,
              bytesCompressed: gz.byteLength,
            };
          }
          rawUploaded++;
          bumpHarness("event-runtime", {
            files: 1,
            bytesRaw: art.size,
            bytesCompressed: gz.byteLength,
            rawUploaded: 1,
          });
        } catch (err) {
          errorCount++;
          bumpHarness("event-runtime", { errors: 1 });
          errors.push(`event-runtime artifact ${art.sha256}: ${err.message}`);
        }
      });
    }

    // OpenCode SQLite snapshot (WAL-safe R2 backup + per-session Langfuse sync)
    const oc = discoverOpenCode({ homeDir });
    if (oc.dbFile) {
      const ocStampChanged = (st) =>
        !st ||
        st.mtimeMs !== oc.dbMtimeMs ||
        st.size !== oc.dbSize ||
        (st.walMtimeMs ?? 0) !== oc.walMtimeMs ||
        (st.walSize ?? 0) !== oc.walSize;
      const needsOcR2 =
        !langfuseOnly &&
        Boolean(rawClient) &&
        (force || !state.opencodeDb?.r2Key || ocStampChanged(state.opencodeDb));
      const needsOcLangfuse =
        !r2Only &&
        Boolean(config.langfuse.url) &&
        (force || ocStampChanged(state.opencodeLangfuseDb));

      if (needsOcR2 || needsOcLangfuse) {
        const tmpDir = mkdtempSync(
          path.join(os.tmpdir(), "factory-opencode-sync-"),
        );
        const tmpDb = path.join(tmpDir, "opencode.db");
        let sqliteDb = null;
        try {
          if (!dryRun) {
            backupDatabase(oc.dbFile, tmpDb);
          }

          if (needsOcR2 && !dryRun) {
            const dbGz = Bun.gzipSync(readFileSync(tmpDb));
            const day = new Date(nowMs).toISOString().slice(0, 10);
            const dbKey = `raw/${config.host}/${config.user}/opencode/${day}/opencode.db.gz`;
            await writeS3WithRetry(rawClient, dbKey, dbGz, {
              type: "application/gzip",
            });
            state.opencodeDb = {
              mtimeMs: oc.dbMtimeMs,
              size: oc.dbSize,
              walMtimeMs: oc.walMtimeMs,
              walSize: oc.walSize,
              r2Key: dbKey,
              bytesCompressed: dbGz.byteLength,
              uploadedAt: new Date(nowMs).toISOString(),
            };
            rawUploaded++;
            bumpHarness("opencode", {
              files: 1,
              bytesRaw: oc.dbSize,
              bytesCompressed: dbGz.byteLength,
              rawUploaded: 1,
            });
          } else if (needsOcR2 && dryRun) {
            rawUploaded++;
            bumpHarness("opencode", {
              files: 1,
              bytesRaw: oc.dbSize,
              rawUploaded: 1,
            });
          }

          if (needsOcLangfuse) {
            sqliteDb = new Database(dryRun ? oc.dbFile : tmpDb, {
              readonly: true,
            });
            const tryJson = (raw) => {
              if (!raw || typeof raw !== "string") return null;
              try {
                return JSON.parse(raw);
              } catch {
                return null;
              }
            };
            const sessions = sqliteDb
              .prepare(
                "SELECT id, directory, title, model, cost, tokens_input, tokens_output, tokens_cache_read, tokens_cache_write, time_created, time_updated FROM session ORDER BY time_created ASC",
              )
              .all();
            const pendingOcSessions = sessions.filter(
              (s) => force || state.opencodeSessions[s.id] !== s.time_updated,
            );
            const msgStmt = sqliteDb.prepare(
              "SELECT id, data, time_created FROM message WHERE session_id = ? ORDER BY time_created ASC",
            );
            const partStmt = sqliteDb.prepare(
              "SELECT id, message_id, data, time_created FROM part WHERE session_id = ? ORDER BY time_created ASC",
            );
            const ocEvents = [];
            const pushedIds = [];

            for (const s of pendingOcSessions) {
              const msgs = msgStmt.all(s.id);
              const parts = partStmt.all(s.id);
              let ocModel = "unknown";
              const mJson = tryJson(s.model);
              if (mJson?.id) ocModel = String(mJson.id);
              else if (mJson?.modelID) ocModel = String(mJson.modelID);
              else if (typeof s.model === "string" && s.model)
                ocModel = s.model;

              let assistantTurns = 0;
              let inputPreview = "";
              let outputPreview = "";
              let toolErrors = 0;
              const toolEvents = [];
              const msgRoles = new Map();

              for (const m of msgs) {
                const d = tryJson(m.data);
                if (!d) continue;
                msgRoles.set(m.id, d.role || "");
                if (d.role === "assistant") {
                  assistantTurns++;
                  const mm = d.modelID || d.model?.modelID || d.model?.id;
                  if (mm) ocModel = String(mm);
                }
              }

              for (const p of parts) {
                const d = tryJson(p.data);
                if (!d) continue;
                const role = msgRoles.get(p.message_id) || "";
                const ts = p.time_created
                  ? new Date(p.time_created).toISOString()
                  : null;
                if (d.type === "text" && typeof d.text === "string" && d.text) {
                  if (role === "user") {
                    if (!inputPreview) inputPreview = d.text;
                  } else if (role === "assistant") {
                    outputPreview = d.text;
                  } else {
                    if (!inputPreview) inputPreview = d.text;
                    outputPreview = d.text;
                  }
                } else if (
                  d.type === "tool" &&
                  toolEvents.length < DEFAULT_MAX_TOOL_SPANS
                ) {
                  if (d.state?.status === "error") toolErrors++;
                  toolEvents.push({
                    name: d.tool || "tool",
                    brief: clip(JSON.stringify(d.state?.input ?? {}), 240),
                    ts,
                  });
                }
              }

              const startIso = new Date(s.time_created || nowMs).toISOString();
              const endIso = new Date(
                s.time_updated || s.time_created || nowMs,
              ).toISOString();
              const inputTokens = Number(s.tokens_input) || 0;
              const outputTokens = Number(s.tokens_output) || 0;
              const cacheReadTokens = Number(s.tokens_cache_read) || 0;
              const cacheWriteTokens = Number(s.tokens_cache_write) || 0;
              const summaryObj = {
                harness: "opencode",
                repo: inferRepoFromCwd(s.directory, s.id),
                ticket: null,
                stage: null,
                sessionId: s.id,
                model: ocModel,
                startIso,
                endIso,
                turns: assistantTurns || (toolEvents.length > 0 ? 1 : 0),
                tools: toolEvents.length,
                errors: toolErrors,
                inputTokens,
                outputTokens,
                cacheReadTokens,
                cacheWriteTokens,
                totalTokens:
                  inputTokens +
                  outputTokens +
                  cacheReadTokens +
                  cacheWriteTokens,
                cost: Number((Number(s.cost) || 0).toFixed(6)),
                inputPreview: clip(inputPreview || s.title || ""),
                outputPreview: clip(outputPreview),
                toolEvents,
              };
              const itemLike = {
                source: "opencode",
                harness: "opencode",
                project: "employees",
                userId: config.user,
                relPath: s.id,
              };
              const sha = createHash("sha256")
                .update(`${s.id}:${s.time_updated}`)
                .digest("hex");
              ocEvents.push(
                ...buildLangfuseBatch(itemLike, summaryObj, {
                  host: config.host,
                  defaultUser: config.user,
                  sha256: sha,
                }),
              );
              pushedIds.push({ id: s.id, timeUpdated: s.time_updated });
            }

            if (ocEvents.length > 0) {
              const creds = config.langfuse.projects.employees;
              if (creds?.publicKey && creds?.secretKey) {
                if (!dryRun) {
                  await pushToLangfuse(
                    {
                      url: config.langfuse.url,
                      publicKey: creds.publicKey,
                      secretKey: creds.secretKey,
                    },
                    ocEvents,
                    { fetchFn },
                  );
                }
                for (const p of pushedIds) {
                  state.opencodeSessions[p.id] = p.timeUpdated;
                  langfusePushed++;
                  bumpHarness("opencode", { tracesPushed: 1 });
                }
              }
            }
            if (!dryRun) {
              state.opencodeLangfuseDb = {
                mtimeMs: oc.dbMtimeMs,
                size: oc.dbSize,
                walMtimeMs: oc.walMtimeMs,
                walSize: oc.walSize,
                syncedAt: new Date(nowMs).toISOString(),
              };
            }
          }
        } catch (err) {
          errorCount++;
          bumpHarness("opencode", { errors: 1 });
          errors.push(`opencode sync: ${err.message}`);
        } finally {
          if (sqliteDb) {
            try {
              sqliteDb.close();
            } catch {
              // ignore close failure
            }
          }
          if (existsSync(tmpDir))
            rmSync(tmpDir, { recursive: true, force: true });
        }
      }
    }

    let pruneResult = { prunedFiles: 0, prunedBytes: 0, skippedUnverified: 0 };
    if (pruneLocal) {
      pruneResult = await pruneLocalFiles(items, state.files, rawClient, {
        retentionDays,
        nowMs,
        dryRun,
      });
    }

    const summary = {
      ok: errorCount === 0,
      at: new Date(nowMs).toISOString(),
      timestampSec: Math.floor(nowMs / 1000),
      host: config.host,
      user: config.user,
      dryRun,
      filesDiscovered: items.length,
      rawUploaded,
      langfusePushed,
      prunedFiles: pruneResult.prunedFiles,
      prunedBytes: pruneResult.prunedBytes,
      skippedUnverified: pruneResult.skippedUnverified,
      errors: errorCount,
      errorSamples: errors.slice(0, 10),
      byHarness,
    };

    if (!dryRun) {
      state.lastRun = summary;
      saveStateAtomic(config.statePath, state);
      if (s3Client) {
        try {
          await writeS3WithRetry(
            s3Client,
            `_manifests/${config.host}.json`,
            JSON.stringify(summary, null, 2),
            { type: "application/json" },
          );
        } catch (err) {
          errorCount++;
          summary.ok = false;
          summary.errors = errorCount;
          summary.errorSamples.push(`manifest upload: ${err.message}`);
          state.lastRun = summary;
          saveStateAtomic(config.statePath, state);
        }
      }
    }

    return summary;
  } finally {
    if (lockPath) releaseSyncLock(lockPath);
  }
}

/**
 * Install periodic (every 30m) + nightly prune (`--prune-local`) user schedules.
 */
export function installSchedule({
  homeDir = os.homedir(),
  platform = process.platform,
  bunBin = process.execPath,
  scriptPath = path.resolve(REPO_ROOT, "tools", "trace-sync.mjs"),
  dryRun = false,
  runCmd = spawnSync,
} = {}) {
  const logDir = path.join(homeDir, ".factory", "logs");
  if (!dryRun) mkdirSync(logDir, { recursive: true });

  if (platform === "darwin") {
    const agentsDir = path.join(homeDir, "Library", "LaunchAgents");
    if (!dryRun) mkdirSync(agentsDir, { recursive: true });

    const syncLabel = "com.wattmind.factory-trace-sync";
    const pruneLabel = "com.wattmind.factory-trace-sync-prune";
    const syncPlistPath = path.join(agentsDir, `${syncLabel}.plist`);
    const prunePlistPath = path.join(agentsDir, `${pruneLabel}.plist`);

    const makePlist = (
      label,
      extraArgs,
      scheduleXml,
      runAtLoad = true,
    ) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${label}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${bunBin}</string>
    <string>${scriptPath}</string>${extraArgs.map((a) => `\n    <string>${a}</string>`).join("")}
  </array>
  ${scheduleXml}
  <key>RunAtLoad</key>
  <${runAtLoad ? "true" : "false"}/>
  <key>StandardOutPath</key>
  <string>${path.join(logDir, `${label}.log`)}</string>
  <key>StandardErrorPath</key>
  <string>${path.join(logDir, `${label}.err.log`)}</string>
</dict>
</plist>
`;
    const syncPlist = makePlist(
      syncLabel,
      [],
      `<key>StartInterval</key>\n  <integer>1800</integer>`,
      true,
    );
    const prunePlist = makePlist(
      pruneLabel,
      ["--prune-local"],
      `<key>StartCalendarInterval</key>\n  <dict>\n    <key>Hour</key>\n    <integer>3</integer>\n    <key>Minute</key>\n    <integer>15</integer>\n  </dict>`,
      false,
    );

    if (!dryRun) {
      writeFileSync(syncPlistPath, syncPlist, { mode: 0o644 });
      writeFileSync(prunePlistPath, prunePlist, { mode: 0o644 });
      const uid = process.getuid?.();
      for (const p of [syncPlistPath, prunePlistPath]) {
        if (uid !== undefined) {
          runCmd("launchctl", ["bootout", `gui/${uid}`, p], {
            encoding: "utf8",
          });
          const res = runCmd("launchctl", ["bootstrap", `gui/${uid}`, p], {
            encoding: "utf8",
          });
          if (res.status !== 0) {
            runCmd("launchctl", ["load", "-w", p], { encoding: "utf8" });
          }
        }
      }
    }
    return {
      platform,
      units: [syncPlistPath, prunePlistPath],
    };
  }

  const userDir = path.join(homeDir, ".config", "systemd", "user");
  if (!dryRun) mkdirSync(userDir, { recursive: true });

  const syncService = `[Unit]
Description=Factory session trace sync (R2 + Langfuse)

[Service]
Type=oneshot
ExecStart=${bunBin} ${scriptPath}
`;
  const syncTimer = `[Unit]
Description=Run Factory session trace sync every 30 minutes

[Timer]
OnBootSec=2m
OnUnitActiveSec=30m
Persistent=true

[Install]
WantedBy=timers.target
`;
  const pruneService = `[Unit]
Description=Factory nightly trace sync + verified local prune

[Service]
Type=oneshot
ExecStart=${bunBin} ${scriptPath} --prune-local
`;
  const pruneTimer = `[Unit]
Description=Run Factory nightly trace prune

[Timer]
OnCalendar=*-*-* 03:15:00 UTC
Persistent=true

[Install]
WantedBy=timers.target
`;

  const files = {
    "factory-trace-sync.service": syncService,
    "factory-trace-sync.timer": syncTimer,
    "factory-trace-sync-prune.service": pruneService,
    "factory-trace-sync-prune.timer": pruneTimer,
  };
  const written = [];
  for (const [name, content] of Object.entries(files)) {
    const dest = path.join(userDir, name);
    written.push(dest);
    if (!dryRun) writeFileSync(dest, content, { mode: 0o644 });
  }
  if (!dryRun) {
    runCmd("systemctl", ["--user", "daemon-reload"], { encoding: "utf8" });
    runCmd(
      "systemctl",
      [
        "--user",
        "enable",
        "--now",
        "factory-trace-sync.timer",
        "factory-trace-sync-prune.timer",
      ],
      { encoding: "utf8" },
    );
  }
  return { platform, units: written };
}

function printStatus(config, json) {
  const state = loadState(config.statePath);
  const items = discoverTraceFiles({ extraSources: config.extraSources });
  const out = {
    host: config.host,
    user: config.user,
    configPath: config.configPath,
    configExists: existsSync(config.configPath),
    statePath: config.statePath,
    trackedFiles: Object.keys(state.files).length,
    discoveredFiles: items.length,
    lastRun: state.lastRun,
  };
  if (json) {
    console.log(JSON.stringify(out, null, 2));
    return;
  }
  console.log(
    `host=${out.host} user=${out.user} config=${out.configExists ? "ok" : "missing"} tracked=${out.trackedFiles} discovered=${out.discoveredFiles}`,
  );
  if (out.lastRun) {
    console.log(
      `lastRun=${out.lastRun.at} ok=${out.lastRun.ok} rawUploaded=${out.lastRun.rawUploaded} langfusePushed=${out.lastRun.langfusePushed} errors=${out.lastRun.errors}`,
    );
  } else {
    console.log("lastRun=never");
  }
}

export async function main(argv = process.argv.slice(2)) {
  const flags = new Set();
  let retentionDaysOverride = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--retention-days") {
      const rawVal = argv[++i];
      if (rawVal === undefined || rawVal.trim() === "") {
        throw new Error("--retention-days requires a non-negative number");
      }
      retentionDaysOverride = Number(rawVal);
      if (
        !Number.isFinite(retentionDaysOverride) ||
        retentionDaysOverride < 0
      ) {
        throw new Error("--retention-days must be a non-negative number");
      }
    } else if (
      arg === "--dry-run" ||
      arg === "--prune-local" ||
      arg === "--force" ||
      arg === "--r2-only" ||
      arg === "--langfuse-only" ||
      arg === "--install-schedule" ||
      arg === "--status" ||
      arg === "--json" ||
      arg === "-h" ||
      arg === "--help"
    ) {
      flags.add(arg);
    } else {
      throw new Error(`unknown flag: ${arg}`);
    }
  }

  if (flags.has("-h") || flags.has("--help")) {
    console.log(
      `usage: factory trace-sync [--dry-run] [--prune-local] [--retention-days N] [--force] [--r2-only] [--langfuse-only] [--install-schedule] [--status] [--json]`,
    );
    return;
  }

  const config = loadTraceSyncConfig();
  const json = flags.has("--json");
  const dryRun = flags.has("--dry-run");

  if (flags.has("--status")) {
    printStatus(config, json);
    return;
  }

  if (flags.has("--install-schedule")) {
    const res = installSchedule({ dryRun });
    console.log(
      json
        ? JSON.stringify(res, null, 2)
        : `installed schedule (${res.platform}): ${res.units.join(", ")}`,
    );
    return;
  }

  const summary = await runTraceSync({
    config,
    dryRun,
    force: flags.has("--force"),
    pruneLocal: flags.has("--prune-local"),
    retentionDays: retentionDaysOverride ?? config.localRetentionDays,
    r2Only: flags.has("--r2-only"),
    langfuseOnly: flags.has("--langfuse-only"),
  });

  if (json) {
    console.log(JSON.stringify(summary, null, 2));
  } else if (summary.skippedLocked) {
    console.log(
      `trace-sync (${summary.host}): skipped — locked by pid ${summary.holderPid ?? "unknown"}`,
    );
  } else {
    console.log(
      `trace-sync (${summary.host}): discovered=${summary.filesDiscovered} rawUploaded=${summary.rawUploaded} langfusePushed=${summary.langfusePushed} pruned=${summary.prunedFiles} (${summary.prunedBytes}B) errors=${summary.errors}`,
    );
    if (summary.errorSamples.length > 0) {
      for (const e of summary.errorSamples) console.error(`  error: ${e}`);
    }
  }
  if (!summary.ok) process.exitCode = 1;
}

if (import.meta.main) {
  await main();
}
