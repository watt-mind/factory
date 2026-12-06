import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildLangfuseBatch,
  discoverTraceFiles,
  installSchedule,
  loadTraceSyncConfig,
  parseExtraSources,
  pruneLocalFiles,
  pushToLangfuse,
  redactSecrets,
  runTraceSync,
  summarizeTranscript,
} from "./trace-sync.mjs";

function makeTempHome() {
  return mkdtempSync(path.join(os.tmpdir(), "trace-sync-test-"));
}

function makeFakeS3() {
  const store = new Map();
  return {
    store,
    async write(key, data) {
      store.set(key, Buffer.isBuffer(data) ? data : Buffer.from(data));
    },
    async exists(key) {
      return store.has(key);
    },
  };
}

describe("redactSecrets", () => {
  test("scrubs API keys, bearer headers, PEM blocks, and env assignments", () => {
    const fakeAnt = ["sk", "ant", "api03", "aaaaaaaaaaaa1111"].join("-");
    const fakeLf = ["sk", "lf", "1234567890abcdef"].join("-");
    const fakeGh = ["ghp", "1234567890abcdefghij1234567890ab"].join("_");
    const fakeGhStandalone = ["ghp", "9999999999abcdefghij1234567890ab"].join(
      "_",
    );
    const pemStart = ["-----BEGIN", "RSA PRIVATE KEY-----"].join(" ");
    const pemEnd = ["-----END", "RSA PRIVATE KEY-----"].join(" ");
    const raw = [
      `ANTHROPIC_API_KEY=${fakeAnt}`,
      "Authorization: Bearer supersecretjwtvalue123",
      "Authorization=Basic dXNlcjpwYXNz",
      `LANGFUSE_SECRET_KEY=${fakeLf}`,
      `GITHUB_TOKEN=${fakeGh}`,
      `standalone: ${fakeGhStandalone}`,
      `${pemStart}\nMIIBOgIBAAJBA...\n${pemEnd}`,
      "DB_PASSWORD='my-db-password'",
      '{"Authorization": "Bearer jsonbearertoken99", "api_key": "jsonapikeyval99"}',
      "https://alice:urlpass99@example.com/path",
    ].join("\n");

    const clean = redactSecrets(raw);
    expect(clean).not.toContain(fakeAnt);
    expect(clean).not.toContain("supersecretjwtvalue123");
    expect(clean).not.toContain("dXNlcjpwYXNz");
    expect(clean).not.toContain(fakeLf);
    expect(clean).not.toContain(fakeGh);
    expect(clean).not.toContain(fakeGhStandalone);
    expect(clean).not.toContain("MIIBOgIBAAJBA");
    expect(clean).not.toContain("my-db-password");
    expect(clean).not.toContain("jsonbearertoken99");
    expect(clean).not.toContain("jsonapikeyval99");
    expect(clean).not.toContain("urlpass99");
    expect(clean).toContain("[REDACTED_PRIVATE_KEY]");
    expect(clean).toContain("[REDACTED_KEY]");
    expect(clean).toContain("[REDACTED]");
  });

  test("scrubs standalone Bearer, PostHog, and Google API tokens", () => {
    const fakeBearer = ["standalone", "Token", "A".repeat(16)].join("");
    const fakePhSecret = ["ph", "secret", "a".repeat(16)].join("_");
    const fakePhx = ["phx", "b".repeat(16)].join("_");
    const fakePhc = ["phc", "c".repeat(16)].join("_");
    const fakeAiza = ["AIza", "d".repeat(24)].join("");
    const raw = [
      `grep 'Bearer ${fakeBearer}' /tmp/log.txt`,
      `grep 'Bearer ${fakePhSecret}' /tmp/log.txt`,
      `export POSTHOG=${fakePhx}`,
      `client_key=${fakePhc}`,
      `GOOGLE_KEY=${fakeAiza}`,
    ].join("\n");

    const clean = redactSecrets(raw);
    expect(clean).not.toContain(fakeBearer);
    expect(clean).not.toContain(fakePhSecret);
    expect(clean).not.toContain(fakePhx);
    expect(clean).not.toContain(fakePhc);
    expect(clean).not.toContain(fakeAiza);
    expect(clean).toContain("Bearer [REDACTED]");
    expect(clean).toContain("[REDACTED_KEY]");
  });
});

describe("parseExtraSources & loadTraceSyncConfig", () => {
  test("parses extra sources and overrides config from env file", () => {
    const home = makeTempHome();
    try {
      const cfgDir = path.join(home, ".config", "factory");
      mkdirSync(cfgDir, { recursive: true });
      const cfgPath = path.join(cfgDir, "trace-sync.env");
      writeFileSync(
        cfgPath,
        [
          "TRACE_SYNC_HOST=runner",
          "TRACE_SYNC_USER=hdkiller",
          "TRACE_SYNC_R2_BUCKET=wm-session-traces",
          "TRACE_SYNC_R2_ENDPOINT=https://example.r2.cloudflarestorage.com/",
          "TRACE_SYNC_R2_ACCESS_KEY_ID=ak",
          "TRACE_SYNC_R2_SECRET_ACCESS_KEY=sk",
          "TRACE_SYNC_LANGFUSE_URL=https://langfuse-wm.whale-pike.ts.net/",
          "TRACE_SYNC_LANGFUSE_PUBLIC_KEY=pk-lf-emp",
          "TRACE_SYNC_LANGFUSE_SECRET_KEY=sk-lf-emp",
          "TRACE_SYNC_LANGFUSE_BOTS_PUBLIC_KEY=pk-lf-bot",
          "TRACE_SYNC_LANGFUSE_BOTS_SECRET_KEY=sk-lf-bot",
          "TRACE_SYNC_EXTRA_SOURCES=bots:buzz-wm:claude:/var/lib/wm/.claude/projects",
        ].join("\n"),
      );
      const cfg = loadTraceSyncConfig({
        env: {},
        homeDir: home,
        configPath: cfgPath,
      });
      expect(cfg.host).toBe("runner");
      expect(cfg.r2.endpoint).toBe("https://example.r2.cloudflarestorage.com");
      expect(cfg.langfuse.url).toBe("https://langfuse-wm.whale-pike.ts.net");
      expect(cfg.langfuse.projects.bots.publicKey).toBe("pk-lf-bot");
      expect(cfg.extraSources).toEqual([
        {
          project: "bots",
          userId: "buzz-wm",
          harness: "claude",
          dir: "/var/lib/wm/.claude/projects",
        },
      ]);
      expect(parseExtraSources("")).toEqual([]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("discoverTraceFiles & summarizeTranscript", () => {
  test("discovers claude, codex, agy-brain, pi, factory, and extra sources", () => {
    const home = makeTempHome();
    try {
      const claudeFile = path.join(
        home,
        ".claude",
        "projects",
        "-tmp-repo",
        "sess1.jsonl",
      );
      const codexFile = path.join(
        home,
        ".codex",
        "sessions",
        "2026",
        "12",
        "s1.jsonl",
      );
      const brainFile = path.join(
        home,
        ".gemini",
        "antigravity",
        "brain",
        "conv-1",
        ".system_generated",
        "logs",
        "transcript.jsonl",
      );
      const piFile = path.join(
        home,
        ".pi",
        "agent",
        "sessions",
        "--tmp-repo--",
        "pi1.jsonl",
      );
      const factoryFile = path.join(
        home,
        ".factory",
        "logs",
        "repo-WM-1-20261206.jsonl",
      );
      const botDir = path.join(home, "bot-pvc");
      const botFile = path.join(botDir, "proj", "b1.jsonl");

      for (const f of [
        claudeFile,
        codexFile,
        brainFile,
        piFile,
        factoryFile,
        botFile,
      ]) {
        mkdirSync(path.dirname(f), { recursive: true });
        writeFileSync(f, '{"type":"user","message":{"content":"hello"}}\n');
      }

      const found = discoverTraceFiles({
        homeDir: home,
        extraSources: [
          {
            project: "bots",
            userId: "buzz-wm",
            harness: "claude",
            dir: botDir,
          },
        ],
      });
      const sources = found.map((x) => x.source).sort();
      expect(sources).toEqual([
        "agy-brain",
        "claude",
        "claude-buzz-wm",
        "codex-sessions",
        "factory-logs",
        "pi",
      ]);
      expect(found.find((x) => x.source === "claude-buzz-wm")?.extra).toBe(
        true,
      );
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("summarizes interactive Pi sessions and redacts secrets in Langfuse batch", () => {
    const fakeVal = ["sk", "ant", "api03", "bbbbbbbbbbbb2222"].join("-");
    const text = [
      JSON.stringify({
        type: "session",
        id: "pi-sess-1",
        timestamp: "2026-12-06T10:00:00.000Z",
        cwd: "/Users/hdkiller/Develop/factory",
      }),
      JSON.stringify({
        type: "model_change",
        modelId: "gpt-5.6-terra",
        timestamp: "2026-12-06T10:00:01.000Z",
      }),
      JSON.stringify({
        type: "message",
        timestamp: "2026-12-06T10:00:02.000Z",
        message: {
          role: "user",
          content: [{ type: "text", text: `Check token ${fakeVal}` }],
        },
      }),
      JSON.stringify({
        type: "message",
        timestamp: "2026-12-06T10:00:10.000Z",
        message: {
          role: "assistant",
          content: [
            {
              type: "toolCall",
              name: "Bash",
              arguments: { command: "echo ok" },
            },
            { type: "text", text: "Done cleanly" },
          ],
          usage: { input: 100, output: 50, cost: { total: 0.012 } },
        },
      }),
    ].join("\n");

    const item = {
      absPath: "/tmp/pi1.jsonl",
      relPath: "--Users-hdkiller-Develop-factory--/pi1.jsonl",
      mtimeMs: Date.parse("2026-12-06T10:00:10.000Z"),
      size: Buffer.byteLength(text),
      source: "pi",
      harness: "pi",
      project: "employees",
    };

    const summary = summarizeTranscript(item, text);
    expect(summary.harness).toBe("pi");
    expect(summary.repo).toBe("factory");
    expect(summary.model).toBe("gpt-5.6-terra");
    expect(summary.inputTokens).toBe(100);
    expect(summary.outputTokens).toBe(50);
    expect(summary.inputPreview).not.toContain(fakeVal);
    expect(summary.inputPreview).toContain("[REDACTED_KEY]");

    const batch = buildLangfuseBatch(item, summary, {
      host: "macbook",
      defaultUser: "hdkiller",
      sha256: "abc",
    });
    expect(batch[0].type).toBe("trace-create");
    expect(batch[1].type).toBe("generation-create");
    expect(batch[2].type).toBe("span-create");
    expect(JSON.stringify(batch)).not.toContain(fakeVal);
  });
});

describe("runTraceSync, idempotency, and safe pruning", () => {
  test("uploads gzipped raw files, pushes Langfuse, writes manifest, and skips unchanged on second run", async () => {
    const home = makeTempHome();
    try {
      const claudeFile = path.join(
        home,
        ".claude",
        "projects",
        "-tmp-app",
        "s1.jsonl",
      );
      mkdirSync(path.dirname(claudeFile), { recursive: true });
      writeFileSync(
        claudeFile,
        JSON.stringify({
          type: "user",
          sessionId: "sess-abc",
          timestamp: "2026-12-06T12:00:00Z",
          cwd: "/tmp/app",
          message: { role: "user", content: "hi" },
        }) + "\n",
      );

      const s3 = makeFakeS3();
      const pushedBatches = [];
      const fetchFn = async (_url, init) => {
        pushedBatches.push(JSON.parse(init.body));
        return new Response(
          JSON.stringify({ successes: [{ id: "1", status: 201 }], errors: [] }),
          { status: 207 },
        );
      };

      const cfg = loadTraceSyncConfig({
        env: {
          TRACE_SYNC_HOST: "testhost",
          TRACE_SYNC_USER: "hdkiller",
          TRACE_SYNC_R2_BUCKET: "wm-session-traces",
          TRACE_SYNC_R2_ENDPOINT: "https://r2.test",
          TRACE_SYNC_R2_ACCESS_KEY_ID: "ak",
          TRACE_SYNC_R2_SECRET_ACCESS_KEY: "sk",
          TRACE_SYNC_LANGFUSE_URL: "https://langfuse.test",
          TRACE_SYNC_LANGFUSE_PUBLIC_KEY: "pk",
          TRACE_SYNC_LANGFUSE_SECRET_KEY: "sk",
        },
        homeDir: home,
        configPath: path.join(home, "nonexistent.env"),
      });

      const first = await runTraceSync({
        config: cfg,
        homeDir: home,
        s3Client: s3,
        fetchFn,
      });
      expect(first.ok).toBe(true);
      expect(first.rawUploaded).toBe(1);
      expect(first.langfusePushed).toBe(1);
      expect(pushedBatches.length).toBe(1);
      expect(s3.store.has("_manifests/testhost.json")).toBe(true);

      const rawKey = [...s3.store.keys()].find((k) =>
        k.startsWith("raw/testhost/hdkiller/claude/"),
      );
      expect(rawKey).toBeDefined();
      const gunzipped = Buffer.from(
        Bun.gunzipSync(s3.store.get(rawKey)),
      ).toString("utf8");
      expect(gunzipped).toContain("sess-abc");

      const second = await runTraceSync({
        config: cfg,
        homeDir: home,
        s3Client: s3,
        fetchFn,
      });
      expect(second.ok).toBe(true);
      expect(second.rawUploaded).toBe(0);
      expect(second.langfusePushed).toBe(0);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("refuses to prune local file when R2 object verification fails, and never prunes extra sources", async () => {
    const home = makeTempHome();
    try {
      const oldMs = Date.now() - 40 * 24 * 60 * 60 * 1000;
      const oldSec = Math.floor(oldMs / 1000);
      const localFile = path.join(home, "local.jsonl");
      const verifiedFile = path.join(home, "verified.jsonl");
      const extraFile = path.join(home, "extra.jsonl");
      writeFileSync(localFile, "{}\n");
      writeFileSync(verifiedFile, "{}\n");
      writeFileSync(extraFile, "{}\n");
      utimesSync(localFile, oldSec, oldSec);
      utimesSync(verifiedFile, oldSec, oldSec);
      utimesSync(extraFile, oldSec, oldSec);

      const s3 = makeFakeS3();
      await s3.write("raw/h/u/claude/verified.jsonl.gz", Buffer.from("gz"));

      const items = [
        { absPath: localFile, mtimeMs: oldMs, size: 3, extra: false },
        { absPath: verifiedFile, mtimeMs: oldMs, size: 3, extra: false },
        { absPath: extraFile, mtimeMs: oldMs, size: 3, extra: true },
      ];
      const stateFiles = {
        [localFile]: { r2Key: "raw/h/u/claude/missing.jsonl.gz" },
        [verifiedFile]: { r2Key: "raw/h/u/claude/verified.jsonl.gz" },
        [extraFile]: { r2Key: "raw/h/u/claude/verified.jsonl.gz" },
      };

      const res = await pruneLocalFiles(items, stateFiles, s3, {
        retentionDays: 30,
      });
      expect(res.prunedFiles).toBe(1);
      expect(res.skippedUnverified).toBe(1);
      expect(existsSync(localFile)).toBe(true);
      expect(existsSync(extraFile)).toBe(true);
      expect(existsSync(verifiedFile)).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("pushToLangfuse fails closed on 207 partial ingestion errors", async () => {
    const fetchFn = async () =>
      new Response(
        JSON.stringify({
          successes: [],
          errors: [{ id: "1", status: 400, message: "bad" }],
        }),
        { status: 207 },
      );
    await expect(
      pushToLangfuse(
        { url: "https://lf.test", publicKey: "pk", secretKey: "sk" },
        [{ id: "1" }],
        { fetchFn },
      ),
    ).rejects.toThrow("Langfuse ingestion partial error");
  });

  test("installSchedule writes macOS LaunchAgents or Linux systemd user timers cleanly", () => {
    const home = makeTempHome();
    try {
      const mac = installSchedule({
        homeDir: home,
        platform: "darwin",
        bunBin: "/opt/homebrew/bin/bun",
        scriptPath: "/repo/tools/trace-sync.mjs",
        runCmd: () => ({ status: 0 }),
      });
      expect(mac.units.length).toBe(2);
      expect(readFileSync(mac.units[0], "utf8")).toContain(
        "/opt/homebrew/bin/bun",
      );
      expect(readFileSync(mac.units[0], "utf8")).toContain("<true/>");
      expect(readFileSync(mac.units[1], "utf8")).toContain("<false/>");

      const linux = installSchedule({
        homeDir: home,
        platform: "linux",
        bunBin: "/home/u/.bun/bin/bun",
        scriptPath: "/repo/tools/trace-sync.mjs",
        runCmd: () => ({ status: 0 }),
      });
      expect(linux.units.length).toBe(4);
      expect(readFileSync(linux.units[1], "utf8")).toContain(
        "OnUnitActiveSec=30m",
      );
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("uses conversation UUID for agy-brain sessionId and retries R2 after failed update", async () => {
    const home = makeTempHome();
    try {
      const brainFile = path.join(
        home,
        ".gemini",
        "antigravity",
        "brain",
        "conv-uuid-1234",
        ".system_generated",
        "logs",
        "transcript.jsonl",
      );
      mkdirSync(path.dirname(brainFile), { recursive: true });
      writeFileSync(
        brainFile,
        JSON.stringify({
          type: "USER_INPUT",
          content: "hello",
          created_at: "2026-12-06T10:00:00Z",
        }) + "\n",
      );
      const summary = summarizeTranscript(
        {
          absPath: brainFile,
          relPath: "conv-uuid-1234/.system_generated/logs/transcript.jsonl",
          mtimeMs: Date.now(),
          size: 50,
          source: "agy-brain",
          harness: "agy-brain",
          project: "employees",
        },
        readFileSync(brainFile, "utf8"),
      );
      expect(summary.sessionId).toBe("conv-uuid-1234");

      let failWrites = false;
      const baseS3 = makeFakeS3();
      const s3 = {
        async write(key, data) {
          if (failWrites && key.startsWith("raw/")) {
            throw new Error("simulated r2 outage");
          }
          return baseS3.write(key, data);
        },
        async exists(key) {
          return baseS3.exists(key);
        },
      };
      const cfg = loadTraceSyncConfig({
        env: {
          TRACE_SYNC_HOST: "testhost",
          TRACE_SYNC_USER: "hdkiller",
          TRACE_SYNC_R2_BUCKET: "wm-session-traces",
          TRACE_SYNC_R2_ENDPOINT: "https://r2.test",
          TRACE_SYNC_R2_ACCESS_KEY_ID: "ak",
          TRACE_SYNC_R2_SECRET_ACCESS_KEY: "sk",
        },
        homeDir: home,
        configPath: path.join(home, "missing.env"),
      });

      const first = await runTraceSync({
        config: cfg,
        homeDir: home,
        s3Client: s3,
      });
      expect(first.ok).toBe(true);
      expect(first.rawUploaded).toBe(1);

      // Modify file and fail R2 write -> next healthy run must retry R2 upload
      failWrites = true;
      writeFileSync(
        brainFile,
        JSON.stringify({
          type: "USER_INPUT",
          content: "hello v2",
          created_at: "2026-12-06T10:05:00Z",
        }) + "\n",
      );
      const failed = await runTraceSync({
        config: cfg,
        homeDir: home,
        s3Client: s3,
      });
      expect(failed.ok).toBe(false);
      expect(failed.rawUploaded).toBe(0);

      failWrites = false;
      const recovered = await runTraceSync({
        config: cfg,
        homeDir: home,
        s3Client: s3,
      });
      expect(recovered.ok).toBe(true);
      expect(recovered.rawUploaded).toBe(1);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("concurrency, chunked flushing, R2 retry, and PID lockfile", () => {
  test("live PID lockfile causes runTraceSync to skip safely with zero S3/Langfuse calls", async () => {
    const home = makeTempHome();
    try {
      const cfg = loadTraceSyncConfig({
        env: {
          TRACE_SYNC_HOST: "testhost",
          TRACE_SYNC_USER: "hdkiller",
          TRACE_SYNC_R2_BUCKET: "wm-session-traces",
          TRACE_SYNC_R2_ENDPOINT: "https://r2.test",
          TRACE_SYNC_R2_ACCESS_KEY_ID: "ak",
          TRACE_SYNC_R2_SECRET_ACCESS_KEY: "sk",
        },
        homeDir: home,
        configPath: path.join(home, "missing.env"),
      });
      mkdirSync(path.dirname(cfg.statePath), { recursive: true });
      writeFileSync(
        `${cfg.statePath}.lock`,
        JSON.stringify({
          pid: process.pid,
          startedAt: new Date().toISOString(),
        }),
      );
      let s3Writes = 0;
      const s3 = {
        async write() {
          s3Writes++;
        },
        async exists() {
          return false;
        },
      };
      const res = await runTraceSync({
        config: cfg,
        homeDir: home,
        s3Client: s3,
      });
      expect(res.ok).toBe(true);
      expect(res.skippedLocked).toBe(true);
      expect(res.holderPid).toBe(process.pid);
      expect(s3Writes).toBe(0);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("stale dead-PID lockfile is reclaimed and cleaned up on completion", async () => {
    const home = makeTempHome();
    try {
      const claudeDir = path.join(home, ".claude", "projects", "proj");
      mkdirSync(claudeDir, { recursive: true });
      writeFileSync(
        path.join(claudeDir, "s1.jsonl"),
        `${JSON.stringify({ type: "user", message: { content: "hi" } })}\n`,
      );
      const cfg = loadTraceSyncConfig({
        env: {
          TRACE_SYNC_HOST: "testhost",
          TRACE_SYNC_USER: "hdkiller",
          TRACE_SYNC_R2_BUCKET: "wm-session-traces",
          TRACE_SYNC_R2_ENDPOINT: "https://r2.test",
          TRACE_SYNC_R2_ACCESS_KEY_ID: "ak",
          TRACE_SYNC_R2_SECRET_ACCESS_KEY: "sk",
        },
        homeDir: home,
        configPath: path.join(home, "missing.env"),
      });
      mkdirSync(path.dirname(cfg.statePath), { recursive: true });
      writeFileSync(
        `${cfg.statePath}.lock`,
        JSON.stringify({
          pid: 99999999,
          startedAt: "2020-01-01T00:00:00.000Z",
        }),
      );
      const s3 = makeFakeS3();
      const res = await runTraceSync({
        config: cfg,
        homeDir: home,
        s3Client: s3,
      });
      expect(res.ok).toBe(true);
      expect(res.skippedLocked).toBeFalsy();
      expect(res.rawUploaded).toBe(1);
      expect(existsSync(`${cfg.statePath}.lock`)).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("chunked execution writes incremental state checkpoints and flushes Langfuse per chunk", async () => {
    const home = makeTempHome();
    try {
      const claudeDir = path.join(home, ".claude", "projects", "proj");
      mkdirSync(claudeDir, { recursive: true });
      for (let i = 0; i < 5; i++) {
        writeFileSync(
          path.join(claudeDir, `s${i}.jsonl`),
          `${JSON.stringify({
            type: "user",
            timestamp: `2026-12-06T10:0${i}:00Z`,
            message: { content: `msg ${i}` },
          })}\n`,
        );
      }
      const cfg = loadTraceSyncConfig({
        env: {
          TRACE_SYNC_HOST: "testhost",
          TRACE_SYNC_USER: "hdkiller",
          TRACE_SYNC_R2_BUCKET: "wm-session-traces",
          TRACE_SYNC_R2_ENDPOINT: "https://r2.test",
          TRACE_SYNC_R2_ACCESS_KEY_ID: "ak",
          TRACE_SYNC_R2_SECRET_ACCESS_KEY: "sk",
          TRACE_SYNC_LANGFUSE_URL: "https://lf.test",
          TRACE_SYNC_LANGFUSE_PUBLIC_KEY: "pk",
          TRACE_SYNC_LANGFUSE_SECRET_KEY: "sk",
          TRACE_SYNC_CONCURRENCY: "2",
          TRACE_SYNC_CHUNK_SIZE: "2",
        },
        homeDir: home,
        configPath: path.join(home, "missing.env"),
      });
      expect(cfg.concurrency).toBe(2);
      expect(cfg.chunkSize).toBe(2);

      const s3 = makeFakeS3();
      const checkpointCounts = [];
      let lfCalls = 0;
      const fetchFn = async () => {
        lfCalls++;
        if (existsSync(cfg.statePath)) {
          const st = JSON.parse(readFileSync(cfg.statePath, "utf8"));
          checkpointCounts.push(Object.keys(st.files || {}).length);
        } else {
          checkpointCounts.push(0);
        }
        return new Response(JSON.stringify({ successes: [], errors: [] }), {
          status: 207,
        });
      };

      const res = await runTraceSync({
        config: cfg,
        homeDir: home,
        s3Client: s3,
        fetchFn,
      });
      expect(res.ok).toBe(true);
      expect(res.rawUploaded).toBe(5);
      expect(res.langfusePushed).toBe(5);
      expect(lfCalls).toBe(3); // chunks of 2 + 2 + 1
      expect(checkpointCounts[0]).toBe(0);
      expect(checkpointCounts[1]).toBeGreaterThanOrEqual(2);
      expect(checkpointCounts[2]).toBeGreaterThanOrEqual(4);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("transient s3Client.write failure retries and succeeds with 0 errors", async () => {
    const home = makeTempHome();
    try {
      const claudeDir = path.join(home, ".claude", "projects", "proj");
      mkdirSync(claudeDir, { recursive: true });
      writeFileSync(
        path.join(claudeDir, "retry.jsonl"),
        `${JSON.stringify({ type: "user", message: { content: "retry" } })}\n`,
      );
      const cfg = loadTraceSyncConfig({
        env: {
          TRACE_SYNC_HOST: "testhost",
          TRACE_SYNC_USER: "hdkiller",
          TRACE_SYNC_R2_BUCKET: "wm-session-traces",
          TRACE_SYNC_R2_ENDPOINT: "https://r2.test",
          TRACE_SYNC_R2_ACCESS_KEY_ID: "ak",
          TRACE_SYNC_R2_SECRET_ACCESS_KEY: "sk",
        },
        homeDir: home,
        configPath: path.join(home, "missing.env"),
      });
      const baseS3 = makeFakeS3();
      let rawAttempts = 0;
      const s3 = {
        async write(key, data) {
          if (key.startsWith("raw/")) {
            rawAttempts++;
            if (rawAttempts === 1) throw new Error("transient network glitch");
          }
          return baseS3.write(key, data);
        },
        async exists(key) {
          return baseS3.exists(key);
        },
      };

      const res = await runTraceSync({
        config: cfg,
        homeDir: home,
        s3Client: s3,
      });
      expect(res.ok).toBe(true);
      expect(res.errors).toBe(0);
      expect(res.rawUploaded).toBe(1);
      expect(rawAttempts).toBe(2);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
