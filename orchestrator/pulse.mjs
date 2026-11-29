#!/usr/bin/env bun
/**
 * Factory Pulse — single-shot composite status report for master orchestrator.
 *
 *   factory pulse
 *   factory pulse --repo factory
 *   factory pulse --json
 *
 * Gathers stack health, worker capacity, in-flight runs, Linear supply depth,
 * and open PR status in a single pass.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { homedir } from "node:os";
import { ROOT } from "../lib/schedule.mjs";
import { loadControlPlane } from "../lib/control-plane/index.mjs";
import { loadForge } from "../lib/forge/index.mjs";
import {
  controlApi,
  controlApiFailureCode,
  fetchRecentSandboxRefusals,
} from "./watchdog.mjs";

const c = {
  bold: (s) => `\x1b[1m${s}\x1b[0m`,
  dim: (s) => `\x1b[2m${s}\x1b[0m`,
  green: (s) => `\x1b[32m${s}\x1b[0m`,
  yellow: (s) => `\x1b[33m${s}\x1b[0m`,
  red: (s) => `\x1b[31m${s}\x1b[0m`,
  cyan: (s) => `\x1b[36m${s}\x1b[0m`,
};

const LINEAR_SUPPLY_PAGE_SIZE = 100;
const MAX_LINEAR_SUPPLY_PAGES = 5;
const ONE_HOUR_MS = 3600_000;
const QUEUED_RUN_STATUSES = new Set([
  "queued",
  "waiting",
  "pending",
  "requested",
]);

function toNonNegativeFinite(value, fallback = 0) {
  if (
    value === null ||
    value === undefined ||
    value === "" ||
    typeof value === "boolean"
  ) {
    return fallback;
  }
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(0, num);
}

/**
 * Compute CI runner / merge-queue capacity verdict and headroom metrics.
 */
export function computeCapacity({
  queuedRuns = 0,
  activeRuns = 0,
  runnerCap = 8,
  openReadyPrs = 0,
  openMergeablePrs,
  openEscalatedPrs = 0,
  mergedLastHour = 0,
  mergeBatchSize = 8,
  diskFreeGb = null,
  worktreeCount = null,
  t3WorktreeCount = null,
  t3WorktreeGb = null,
  minDiskFreeGb = 5,
} = {}) {
  const safeQueuedRuns = toNonNegativeFinite(queuedRuns);
  const safeActiveRuns = toNonNegativeFinite(activeRuns);
  const safeRunnerCap = toNonNegativeFinite(runnerCap);
  const safeOpenMergeablePrs = toNonNegativeFinite(
    openMergeablePrs !== undefined ? openMergeablePrs : openReadyPrs,
  );
  const safeOpenEscalatedPrs = toNonNegativeFinite(openEscalatedPrs);
  const safeMergedLastHour = toNonNegativeFinite(mergedLastHour);
  const safeMergeBatchSize = toNonNegativeFinite(mergeBatchSize);
  const safeDiskFreeGb =
    diskFreeGb === null || diskFreeGb === undefined
      ? null
      : toNonNegativeFinite(diskFreeGb);
  const safeWorktreeCount =
    worktreeCount === null || worktreeCount === undefined
      ? null
      : toNonNegativeFinite(worktreeCount);
  const safeT3WorktreeCount =
    t3WorktreeCount === null || t3WorktreeCount === undefined
      ? null
      : toNonNegativeFinite(t3WorktreeCount);
  const safeT3WorktreeGb =
    t3WorktreeGb === null || t3WorktreeGb === undefined
      ? null
      : toNonNegativeFinite(t3WorktreeGb);

  const runnerHeadroom = Math.max(0, safeRunnerCap - safeActiveRuns);
  const queuePressure = safeActiveRuns + safeQueuedRuns;

  let verdict = "WIDEN";
  let reason = `Runner headroom available (${runnerHeadroom} slots free) and open-PR queue (${safeOpenMergeablePrs}/${safeMergeBatchSize}) allow widening or continuing dispatch`;
  if (safeDiskFreeGb !== null && safeDiskFreeGb < minDiskFreeGb) {
    verdict = "DRAIN_OR_CLEANUP";
    const t3Suffix =
      (safeT3WorktreeCount ?? 0) > 0 || (safeT3WorktreeGb ?? 0) > 0
        ? `, ${safeT3WorktreeCount ?? "?"} T3 worktrees (${safeT3WorktreeGb ?? "?"} GiB in ~/.t3/worktrees)`
        : "";
    reason = `Low disk space (${safeDiskFreeGb.toFixed(1)} GiB free < ${minDiskFreeGb} GiB; ${safeWorktreeCount ?? "?"} worktrees${t3Suffix}) — prune merged worktrees before creating new ones`;
  } else if (safeOpenMergeablePrs >= safeMergeBatchSize) {
    verdict = "DRAIN_MERGES_FIRST";
    reason = `Open ready PRs (${safeOpenMergeablePrs} >= ${safeMergeBatchSize} merge batch size); /factory-merge must drain before widening dispatch`;
  } else if (safeQueuedRuns > 0 || safeActiveRuns >= safeRunnerCap) {
    verdict = "HOLD_OR_BUNDLE";
    reason = `CI runner pool pressure (${safeActiveRuns}/${safeRunnerCap} active, ${safeQueuedRuns} queued, ${queuePressure} total); hold new singles or coalesce cohesive tickets into bundles`;
  }

  return {
    runnerCap: safeRunnerCap,
    activeRuns: safeActiveRuns,
    queuedRuns: safeQueuedRuns,
    runnerHeadroom,
    openReadyPrs: safeOpenMergeablePrs,
    openMergeablePrs: safeOpenMergeablePrs,
    openEscalatedPrs: safeOpenEscalatedPrs,
    mergeBatchSize: safeMergeBatchSize,
    mergedLastHour: safeMergedLastHour,
    diskFreeGb: safeDiskFreeGb,
    worktreeCount: safeWorktreeCount,
    t3WorktreeCount: safeT3WorktreeCount,
    t3WorktreeGb: safeT3WorktreeGb,
    verdict,
    reason,
  };
}

const T3_DU_TIMEOUT_MS = 3000;
const DEFAULT_MIN_DISK_FREE_GB = 5;

async function shAsync(args, cwd = ROOT, { timeoutMs = 0 } = {}) {
  let proc = null;
  let timer = null;
  try {
    proc = Bun.spawn({
      cmd: args,
      cwd,
      stdout: "pipe",
      stderr: "pipe",
    });
    let timedOut = false;
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        try {
          proc?.kill();
        } catch {
          /* intentionally ignored */
        }
      }, timeoutMs);
    }
    const [out, err, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (timedOut) {
      return { ok: false, out: "", err: `timed out after ${timeoutMs}ms` };
    }
    return {
      ok: exitCode === 0,
      out: out.trim(),
      err: err.trim(),
    };
  } catch (err) {
    return { ok: false, out: "", err: String(err) };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function hasLinearKey() {
  if (process.env.LINEAR_API_KEY) return true;
  const envPaths = [
    path.join(homedir(), "Develop/hdkiller/.env"),
    path.join(process.cwd(), ".env"),
  ];
  for (const envPath of envPaths) {
    if (existsSync(envPath)) {
      try {
        const content = readFileSync(envPath, "utf8");
        if (content.includes("LINEAR_API_KEY=")) return true;
      } catch {
        /* intentionally ignored */
      }
    }
  }
  return false;
}

export async function gatherPulse({
  port = 7381,
  webPort = 7382,
  host = "127.0.0.1",
  repoName = "factory",
  fetchLinear = true,
  fetchGitHub = true,
  forge = null,
  runnerCap = 8,
  mergeBatchSize = 8,
  minDiskFreeGb = DEFAULT_MIN_DISK_FREE_GB,
  measureT3WorktreeSize = false,
  now = Date.now(),
  controlPlane,
  webFetch = globalThis.fetch,
  workspaceProbe = shAsync,
  workspaceCwd = ROOT,
  t3WorktreesDir = process.env.FACTORY_T3_WORKTREES_DIR ??
    path.join(homedir(), ".t3", "worktrees"),
} = {}) {
  const pulse = {
    timestamp: new Date().toISOString(),
    stack: {
      api: { ok: false },
      web: { ok: false, port: webPort },
      workers: { total: 0, busy: 0, idle: 0, list: [] },
    },
    runs: { active: [], proposed: 0, byState: {}, sandboxRefusals: [] },
    supply: {
      repo: repoName,
      team: "WM",
      dispatchable: 0,
      triage: 0,
      tickets: [],
      truncated: false,
    },
    prs: { total: 0, candidates: [] },
    capacity: {
      ...computeCapacity({ runnerCap, mergeBatchSize, minDiskFreeGb }),
      available: false,
    },
    workspace: {
      branch: "unknown",
      head: "unknown",
      behind: 0,
      ahead: 0,
      clean: true,
    },
  };

  // Start all async probe groups immediately so network I/O and local
  // subprocesses overlap with each other and with synchronous forge reads.

  // 1-3. Local Stack Health (API + Web in parallel, then API details)
  const stackTask = (async () => {
    const apiHealthTask = (async () => {
      try {
        const healthJson = await controlApi("/health", { host, port });
        pulse.stack.api = {
          ok: true,
          policyVersion: healthJson.policyVersion,
          env: healthJson.env?.name,
        };
      } catch (err) {
        const code = controlApiFailureCode(err);
        pulse.stack.api = { ok: false, code, error: `${code}: ${err.message}` };
      }
    })();

    const webHealthTask = (async () => {
      try {
        const webRes = await webFetch(`http://${host}:${webPort}/`, {
          signal: AbortSignal.timeout(2000),
        });
        const ok = webRes.ok || webRes.status === 404; // serving HTTP
        pulse.stack.web = ok
          ? { ok: true, port: webPort }
          : {
              ok: false,
              port: webPort,
              error: `WEB_DOWN: Web UI returned HTTP ${webRes.status}`,
            };
      } catch (err) {
        pulse.stack.web = {
          ok: false,
          port: webPort,
          error: `WEB_DOWN: Web UI on :${webPort} unreachable (${err.message})`,
        };
      }
    })();

    await apiHealthTask;
    if (pulse.stack.api.ok) {
      try {
        const [statusRes, workersRes, runsRes, sandboxRefusals] =
          await Promise.all([
            controlApi("/status", { host, port }),
            controlApi("/workers", { host, port }),
            controlApi("/runs?state=RUNNING", { host, port }),
            fetchRecentSandboxRefusals({ host, port }),
          ]);

        if (workersRes?.workers) {
          const workers = workersRes.workers;
          pulse.stack.workers = {
            total: workers.length,
            busy: workers.filter((w) => w.state === "busy").length,
            idle: workers.filter((w) => w.state === "idle").length,
            list: workers.map((w) => ({
              id: w.workerId,
              state: w.state,
              host: w.host,
              runId: w.runId,
            })),
          };
        }

        if (statusRes?.runs?.byState) {
          pulse.runs.byState = statusRes.runs.byState;
        }
        if (statusRes?.proposals?.open) {
          pulse.runs.proposed = statusRes.proposals.open;
        }

        if (runsRes?.runs) {
          pulse.runs.active = runsRes.runs.map((r) => ({
            runId: r.runId,
            agent: r.agent,
            state: r.state,
            eventId: r.eventId,
            model: r.model,
            created_at: r.created_at,
            updated_at: r.updated_at,
          }));
        }
        pulse.runs.sandboxRefusals = sandboxRefusals;
      } catch (err) {
        const code = controlApiFailureCode(err);
        // A failed protected read (auth, control lock, timeout, 5xx) is not an
        // idle factory. Surface it to the operator instead of leaving the
        // default empty workers/runs values, keeping what /health told us.
        pulse.stack.api = {
          ...pulse.stack.api,
          ok: false,
          code,
          error: `${code}: ${err.message}`,
        };
      }
    }
    await webHealthTask;
  })();

  // 4. Linear Supply
  const linearTask = (async () => {
    if (!fetchLinear) return;
    try {
      // Find repo team from repos.yaml
      let team = "WM";
      try {
        const reposCfg = Bun.YAML.parse(
          readFileSync(path.join(ROOT, "config/repos.yaml"), "utf8"),
        );
        const match = (reposCfg.repos ?? []).find((r) => r.name === repoName);
        if (match?.team) team = match.team;
      } catch {
        /* intentionally ignored */
      }
      pulse.supply.team = team;

      if (!controlPlane && !hasLinearKey()) {
        pulse.supply.error = "LINEAR_API_KEY not configured";
      } else {
        const linear = controlPlane ?? loadControlPlane();
        const ready = [];
        const triage = [];
        let after = null;

        for (let page = 0; page < MAX_LINEAR_SUPPLY_PAGES; page += 1) {
          const d = await linear.raw(
            `query($t:String!,$after:String){
              issues(first:${LINEAR_SUPPLY_PAGE_SIZE}, after:$after, filter:{ team:{key:{eq:$t}}, state:{name:{in:["Todo","Triage"]}} }){
                nodes{ id identifier title state{ name } labels(first:20){ nodes{ name } } assignee{ name } }
                pageInfo{ hasNextPage endCursor }
              }
            }`,
            { t: team, after },
          );

          const issues = d?.issues?.nodes ?? [];
          ready.push(
            ...issues.filter(
              (i) =>
                i.state?.name === "Todo" &&
                !i.assignee &&
                (i.labels?.nodes ?? []).some(
                  (l) => l.name === "ai:agent-ready",
                ),
            ),
          );
          triage.push(...issues.filter((i) => i.state?.name === "Triage"));

          const pageInfo = d?.issues?.pageInfo;
          if (!pageInfo?.hasNextPage) break;
          if (page === MAX_LINEAR_SUPPLY_PAGES - 1 || !pageInfo.endCursor) {
            pulse.supply.truncated = true;
            break;
          }
          after = pageInfo.endCursor;
        }

        pulse.supply.dispatchable = ready.length;
        pulse.supply.triage = triage.length;
        pulse.supply.tickets = ready
          .slice(0, 5)
          .map((i) => ({ identifier: i.identifier, title: i.title }));
      }
    } catch (err) {
      pulse.supply.error = err.message;
    }
  })();

  // 5b. Disk & Worktrees (async; only run recursive `du -sk` on low disk or --du)
  const diskTask = (async () => {
    let diskFreeGb = null;
    let worktreeCount = null;
    let t3WorktreeCount = null;
    let t3WorktreeGb = null;

    try {
      const [dfRes, wtRes] = await Promise.all([
        workspaceProbe(["df", "-Pk", ROOT], ROOT),
        workspaceProbe(["git", "worktree", "list", "--porcelain"], ROOT),
      ]);
      if (dfRes?.ok && dfRes.out) {
        const lines = dfRes.out.trim().split("\n");
        const cols = (lines[lines.length - 1] || "").trim().split(/\s+/);
        const availKb = Number(cols[3]);
        if (Number.isFinite(availKb) && availKb >= 0) {
          diskFreeGb = Math.round((availKb / (1024 * 1024)) * 10) / 10;
        }
      }
      if (wtRes?.ok && wtRes.out) {
        worktreeCount = wtRes.out
          .split("\n")
          .filter((line) => line.startsWith("worktree ")).length;
      }
    } catch {
      // Non-fatal: leave diskFreeGb / worktreeCount null when probe fails.
    }

    try {
      if (t3WorktreesDir && existsSync(t3WorktreesDir)) {
        let count = 0;
        for (const entry of readdirSync(t3WorktreesDir, {
          withFileTypes: true,
        })) {
          if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
          const entryPath = path.join(t3WorktreesDir, entry.name);
          if (existsSync(path.join(entryPath, ".git"))) {
            count += 1;
          } else {
            for (const child of readdirSync(entryPath, {
              withFileTypes: true,
            })) {
              if (child.isDirectory() && !child.name.startsWith(".")) {
                count += 1;
              }
            }
          }
        }
        t3WorktreeCount = count;

        // `du -sk ~/.t3/worktrees` walks every file in every worktree and is
        // the dominant latency cost on healthy disks. Run it when disk free
        // space is below 2x the cleanup threshold, unknown, or explicitly asked.
        const shouldMeasureSize =
          measureT3WorktreeSize ||
          diskFreeGb === null ||
          diskFreeGb < minDiskFreeGb * 2;
        if (shouldMeasureSize) {
          const duRes = await workspaceProbe(
            ["du", "-sk", t3WorktreesDir],
            ROOT,
            {
              timeoutMs: T3_DU_TIMEOUT_MS,
            },
          );
          if (duRes?.ok && duRes.out) {
            const kb = Number(duRes.out.trim().split(/\s+/)[0]);
            if (Number.isFinite(kb) && kb >= 0) {
              t3WorktreeGb = Math.round((kb / (1024 * 1024)) * 10) / 10;
            }
          }
        }
      }
    } catch {
      // Non-fatal: leave t3WorktreeCount / t3WorktreeGb null when probe fails.
    }

    return { diskFreeGb, worktreeCount, t3WorktreeCount, t3WorktreeGb };
  })();

  // 6. Workspace Freshness (all 5 git probes in parallel)
  const workspaceTask = (async () => {
    try {
      const [branchRes, headRes, statusRes, behindRes, aheadRes] =
        await Promise.all([
          workspaceProbe(["git", "branch", "--show-current"], workspaceCwd),
          workspaceProbe(["git", "rev-parse", "--short", "HEAD"], workspaceCwd),
          workspaceProbe(["git", "status", "--porcelain"], workspaceCwd),
          workspaceProbe(
            ["git", "rev-list", "--count", "HEAD..origin/develop"],
            workspaceCwd,
          ),
          workspaceProbe(
            ["git", "rev-list", "--count", "origin/develop..HEAD"],
            workspaceCwd,
          ),
        ]);

      pulse.workspace = {
        branch: branchRes.ok ? branchRes.out : "unknown",
        head: headRes.ok ? headRes.out : "unknown",
        behind: behindRes.ok ? parseInt(behindRes.out, 10) || 0 : 0,
        ahead: aheadRes.ok ? parseInt(aheadRes.out, 10) || 0 : 0,
        clean: statusRes.ok && statusRes.out.length === 0,
      };
    } catch {
      /* intentionally ignored */
    }
  })();

  // 5a. Open GitHub PRs & Capacity / Flow Probe (concurrent via async forge)
  let activeForge = forge;
  let ciRunError = null;
  if (!activeForge && fetchGitHub) {
    try {
      activeForge = loadForge();
    } catch (err) {
      ciRunError = err?.message ?? String(err);
    }
  }

  let openReadyPrs = 0;
  let openMergeablePrs = 0;
  let openEscalatedPrs = 0;
  let activeRuns = 0;
  let queuedRuns = 0;
  let mergedLastHour = 0;
  let openPrError = null;
  let mergedError = null;

  const githubTask = (async () => {
    if (!activeForge) return;
    const prListFn =
      typeof activeForge.prListAsync === "function"
        ? (repo, opts) => activeForge.prListAsync(repo, opts)
        : (repo, opts) => Promise.resolve(activeForge.prList(repo, opts));
    const runListFn =
      typeof activeForge.runListAsync === "function"
        ? (repo, opts) => activeForge.runListAsync(repo, opts)
        : (repo, opts) => Promise.resolve(activeForge.runList(repo, opts));

    const openLimit = Math.max(15, toNonNegativeFinite(mergeBatchSize, 8));

    const openPrsTask = (async () => {
      try {
        const prs = await prListFn(null, {
          state: "open",
          limit: openLimit,
          fields: [
            "number",
            "title",
            "headRefName",
            "isDraft",
            "labels",
            "statusCheckRollup",
          ],
          cwd: ROOT,
        });
        pulse.prs.total = prs.length;
        pulse.prs.candidates = prs.map((pr) => {
          const checks = pr.statusCheckRollup ?? [];
          const labels = Array.isArray(pr.labels)
            ? pr.labels
                .map((l) => (typeof l === "string" ? l : l?.name))
                .filter(Boolean)
            : [];
          const isEscalated = labels.includes("escalated");
          let ciStatus = "NONE";
          if (checks.length > 0) {
            const hasFailure = checks.some((c) => c.conclusion === "FAILURE");
            const hasPending = checks.some(
              (c) => c.status === "IN_PROGRESS" || c.status === "QUEUED",
            );
            const allSuccess = checks.every((c) => c.conclusion === "SUCCESS");
            if (hasFailure) ciStatus = "FAILING";
            else if (hasPending) ciStatus = "PENDING";
            else if (allSuccess) ciStatus = "PASSING";
          }
          return {
            number: pr.number,
            title: pr.title,
            headRefName: pr.headRefName,
            isDraft: pr.isDraft,
            labels,
            isEscalated,
            ciStatus,
          };
        });
        openEscalatedPrs = pulse.prs.candidates.filter(
          (pr) => !pr.isDraft && pr.isEscalated,
        ).length;
        openMergeablePrs = pulse.prs.candidates.filter(
          (pr) => !pr.isDraft && !pr.isEscalated && pr.ciStatus !== "FAILING",
        ).length;
        openReadyPrs = openMergeablePrs;
      } catch (err) {
        openPrError = err?.message ?? String(err);
        pulse.prs.error = openPrError;
      }
    })();

    const ciRunsTask = (async () => {
      try {
        const ciRuns = await runListFn(null, {
          limit: 40,
          fields: ["databaseId", "status", "conclusion", "createdAt"],
          cwd: ROOT,
        });
        for (const run of ciRuns ?? []) {
          const status = String(run?.status ?? "").toLowerCase();
          if (status === "in_progress") activeRuns += 1;
          else if (QUEUED_RUN_STATUSES.has(status)) queuedRuns += 1;
        }
      } catch (err) {
        ciRunError = err?.message ?? String(err);
      }
    })();

    const mergedPrsTask = (async () => {
      try {
        const mergedPrs = await prListFn(null, {
          state: "merged",
          limit: 20,
          fields: ["number", "mergedAt"],
          cwd: ROOT,
        });
        const parsedNow =
          now instanceof Date
            ? now.getTime()
            : typeof now === "number"
              ? now
              : Date.parse(now);
        const effectiveNow = Number.isFinite(parsedNow)
          ? parsedNow
          : Date.now();
        const hourAgo = effectiveNow - ONE_HOUR_MS;
        for (const pr of mergedPrs ?? []) {
          const mergedAtMs = pr?.mergedAt
            ? Date.parse(pr.mergedAt)
            : Number.NaN;
          if (
            Number.isFinite(mergedAtMs) &&
            mergedAtMs >= hourAgo &&
            mergedAtMs <= effectiveNow
          ) {
            mergedLastHour += 1;
          }
        }
      } catch (err) {
        mergedError = err?.message ?? String(err);
      }
    })();

    await Promise.all([openPrsTask, ciRunsTask, mergedPrsTask]);
  })();

  const [, , diskStats] = await Promise.all([
    stackTask,
    linearTask,
    diskTask,
    workspaceTask,
    githubTask,
  ]);
  const { diskFreeGb, worktreeCount, t3WorktreeCount, t3WorktreeGb } =
    diskStats;

  const capacityErrors = [openPrError, ciRunError, mergedError].filter(Boolean);
  if (capacityErrors.length > 0) {
    pulse.errors = capacityErrors;
  }
  pulse.capacity = {
    ...computeCapacity({
      queuedRuns,
      activeRuns,
      runnerCap,
      openReadyPrs,
      openMergeablePrs,
      openEscalatedPrs,
      mergedLastHour,
      mergeBatchSize,
      diskFreeGb,
      worktreeCount,
      t3WorktreeCount,
      t3WorktreeGb,
      minDiskFreeGb,
    }),
    available: Boolean(activeForge && !ciRunError),
    ...(ciRunError ? { ciRunError } : {}),
    ...(mergedError ? { mergedError } : {}),
    ...(openPrError ? { openPrError } : {}),
  };

  return pulse;
}

export function formatPulse(pulse) {
  const lines = [];
  lines.push(
    c.bold(`FACTORY PULSE — ${new Date(pulse.timestamp).toUTCString()}`),
  );
  lines.push("");

  // Stack & Workers
  lines.push(c.bold("STACK & WORKERS"));
  const apiStatus = pulse.stack.api.ok
    ? `${c.green("✓ healthy")} ${c.dim(`(policy: ${pulse.stack.api.policyVersion || "unknown"})`)}`
    : c.red("✗ down");
  lines.push(`  API (:7381):     ${apiStatus}`);

  const webPort = pulse.stack.web.port ?? 7382;
  const webStatus = pulse.stack.web.ok
    ? c.green("✓ up")
    : c.red(`✗ ${pulse.stack.web.error || "WEB_DOWN: down or unreachable"}`);
  lines.push(`  Web (:${webPort}):     ${webStatus}`);

  const workers = pulse.stack.workers;
  const workerDetail =
    workers.total > 0
      ? `${workers.total} registered (${c.green(`${workers.busy} busy`)}, ${workers.idle} idle)`
      : c.yellow("0 registered");
  lines.push(`  Workers:         ${workerDetail}`);
  const sandboxRefusals = pulse.runs.sandboxRefusals ?? [];
  if (sandboxRefusals.length > 0) {
    const agents = [...new Set(sandboxRefusals.map((entry) => entry.agent))]
      .sort()
      .join(", ");
    lines.push(
      `  ${c.red("Scan loops refused: sandbox unavailable")} (${agents})`,
    );
  }
  lines.push("");

  // In-Flight Runs
  const activeRuns = pulse.runs.active;
  lines.push(
    c.bold(
      `IN-FLIGHT RUNS (${activeRuns.length} active, ${pulse.runs.proposed} proposed)`,
    ),
  );
  if (activeRuns.length === 0) {
    lines.push(c.dim("  No runs currently executing"));
  } else {
    for (const r of activeRuns) {
      const ageMs = Date.now() - new Date(r.created_at || Date.now()).getTime();
      const ageMin = Math.round(ageMs / 60000);
      lines.push(
        `  ${c.cyan(r.runId.slice(0, 12))} ${c.bold(r.agent)} [${r.state}] (${ageMin}m) ${c.dim(r.eventId || "")}`,
      );
    }
  }
  lines.push("");

  // Linear Supply
  lines.push(c.bold(`LINEAR SUPPLY (${pulse.supply.team || "WM"})`));
  if (pulse.supply.error) {
    lines.push(`  ${c.red("Linear read error:")} ${pulse.supply.error}`);
  } else {
    const supplyColor =
      pulse.supply.dispatchable >= 5
        ? c.green
        : pulse.supply.dispatchable > 0
          ? c.yellow
          : c.red;
    lines.push(
      `  Dispatchable:    ${supplyColor(`${pulse.supply.dispatchable} tickets`)} in Todo (ai:agent-ready, unassigned)`,
    );
    lines.push(`  Triage Backlog:  ${pulse.supply.triage} tickets in Triage`);
    if (pulse.supply.truncated) {
      lines.push(c.yellow("  Supply counts:   (truncated)"));
    }
    if (pulse.supply.tickets.length > 0) {
      lines.push(c.dim("  Next up:"));
      for (const t of pulse.supply.tickets) {
        lines.push(`    ${c.bold(t.identifier)}  ${t.title}`);
      }
    }
  }
  lines.push("");

  // Open PRs
  lines.push(c.bold(`OPEN PULL REQUESTS (${pulse.prs.total} open)`));
  if (pulse.prs.candidates.length === 0) {
    lines.push(c.dim("  No open pull requests"));
  } else {
    for (const pr of pulse.prs.candidates.slice(0, 8)) {
      let ciBadge = c.dim("[NO CI]");
      if (pr.ciStatus === "PASSING") ciBadge = c.green("[CI PASS]");
      else if (pr.ciStatus === "FAILING") ciBadge = c.red("[CI FAIL]");
      else if (pr.ciStatus === "PENDING") ciBadge = c.yellow("[CI PENDING]");

      const draftBadge = pr.isDraft ? c.dim("(draft) ") : "";
      lines.push(
        `  ${c.bold(`#${pr.number}`)} ${ciBadge} ${draftBadge}${pr.title.slice(0, 60)}`,
      );
    }
  }
  lines.push("");

  // Capacity & Flow
  lines.push(c.bold("CAPACITY & FLOW"));
  if (!pulse.capacity) {
    lines.push(c.dim("  Capacity telemetry unavailable"));
  } else {
    const cap = pulse.capacity;
    const verdictColor =
      cap.verdict === "WIDEN"
        ? c.green
        : cap.verdict === "HOLD_OR_BUNDLE"
          ? c.yellow
          : c.red;
    if (cap.available === false) {
      const errDetail = cap.ciRunError || cap.mergedError || cap.openPrError;
      lines.push(
        c.yellow(
          errDetail
            ? `  Status:          unavailable (${errDetail})`
            : "  Status:          unavailable (GitHub offline)",
        ),
      );
    } else if (cap.mergedError || cap.openPrError) {
      const errDetail = cap.mergedError || cap.openPrError;
      lines.push(c.yellow(`  Warning:         partial read (${errDetail})`));
    }
    lines.push(
      `  CI Runs:         ${cap.activeRuns}/${cap.runnerCap} active, ${cap.queuedRuns} queued, ${cap.runnerHeadroom} headroom`,
    );
    lines.push(
      `  Open Ready PRs:  ${cap.openReadyPrs}/${cap.mergeBatchSize} merge batch${cap.openEscalatedPrs > 0 ? ` (${cap.openEscalatedPrs} escalated)` : ""}`,
    );
    const hasT3Worktrees =
      (cap.t3WorktreeCount ?? 0) > 0 || (cap.t3WorktreeGb ?? 0) > 0;
    if (
      cap.diskFreeGb !== null ||
      cap.worktreeCount !== null ||
      hasT3Worktrees
    ) {
      const t3Detail = hasT3Worktrees
        ? `, ${cap.t3WorktreeCount ?? "?"} T3 worktrees${cap.t3WorktreeGb !== null && cap.t3WorktreeGb !== undefined ? ` (${cap.t3WorktreeGb} GiB)` : ""}`
        : "";
      lines.push(
        `  Disk/Worktrees:  ${cap.diskFreeGb ?? "?"} GiB free, ${cap.worktreeCount ?? "?"} worktrees${t3Detail}`,
      );
      if ((cap.t3WorktreeGb ?? 0) >= 10 || (cap.t3WorktreeCount ?? 0) >= 10) {
        const sizeSuffix =
          cap.t3WorktreeGb !== null && cap.t3WorktreeGb !== undefined
            ? ` (${cap.t3WorktreeGb} GiB)`
            : "";
        lines.push(
          c.yellow(
            `  Warning:         ~/.t3/worktrees has ${cap.t3WorktreeCount ?? "?"} worktrees${sizeSuffix} — consider pruning stale T3 worktrees`,
          ),
        );
      }
    }
    lines.push(`  Merged (1h):     ${cap.mergedLastHour}`);
    lines.push(
      `  Verdict:         ${verdictColor(cap.verdict)} — ${cap.reason}`,
    );
  }
  lines.push("");

  // Workspace
  lines.push(c.bold("WORKSPACE"));
  const cleanStatus = pulse.workspace.clean
    ? c.green("clean")
    : c.yellow("dirty (uncommitted changes)");
  const syncStatus =
    pulse.workspace.behind > 0
      ? c.yellow(`behind origin/develop by ${pulse.workspace.behind}`)
      : pulse.workspace.ahead > 0
        ? c.cyan(`ahead of origin/develop by ${pulse.workspace.ahead}`)
        : c.green("up to date");
  lines.push(
    `  Branch:          ${c.bold(pulse.workspace.branch)} @ ${pulse.workspace.head} (${syncStatus})`,
  );
  lines.push(`  Working tree:    ${cleanStatus}`);

  return lines.join("\n");
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const jsonOut = argv.includes("--json");
  const measureT3WorktreeSize = argv.includes("--du");
  const repoIdx = argv.indexOf("--repo");
  const repoName = repoIdx !== -1 ? argv[repoIdx + 1] : "factory";

  const pulse = await gatherPulse({ repoName, measureT3WorktreeSize });
  if (jsonOut) {
    console.log(JSON.stringify(pulse, null, 2));
  } else {
    console.log(formatPulse(pulse));
  }
}
