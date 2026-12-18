#!/usr/bin/env bun
/**
 * Bounded HTTP/deploy readiness waiter — replaces fixed `sleep N; curl ...`
 * loops (docs/friction-log.md F-8 / F-9).
 *
 * Usage:
 *   factory wait-url <url> [--expect-status <200|2xx>] [--expect-contains <text>]
 *                          [--interval <sec>] [--timeout <sec>] [--method <GET>] [--quiet]
 */

export function parseWaitUrlArgs(argv = process.argv.slice(2)) {
  const opts = {
    url: null,
    expectStatus: "200",
    expectContains: null,
    intervalSec: 3,
    timeoutSec: 180,
    method: "GET",
    quiet: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") {
      opts.help = true;
    } else if (a === "--quiet" || a === "-q") {
      opts.quiet = true;
    } else if (a === "--expect-status") {
      opts.expectStatus = String(argv[++i] ?? "").trim();
    } else if (a === "--expect-contains") {
      opts.expectContains = String(argv[++i] ?? "");
    } else if (a === "--interval") {
      opts.intervalSec = Number(argv[++i]);
    } else if (a === "--timeout") {
      opts.timeoutSec = Number(argv[++i]);
    } else if (a === "--method") {
      opts.method = String(argv[++i] ?? "GET").toUpperCase();
    } else if (!a.startsWith("-") && !opts.url) {
      opts.url = a;
    } else {
      const err = new Error(`unknown argument: ${a}`);
      err.exitCode = 2;
      throw err;
    }
  }

  if (opts.help) return opts;
  if (!opts.url || !/^https?:\/\//i.test(opts.url)) {
    const err = new Error("wait-url requires an http(s):// URL");
    err.exitCode = 2;
    throw err;
  }
  if (!Number.isFinite(opts.intervalSec) || opts.intervalSec <= 0) {
    const err = new Error("--interval must be a positive number of seconds");
    err.exitCode = 2;
    throw err;
  }
  if (!Number.isFinite(opts.timeoutSec) || opts.timeoutSec <= 0) {
    const err = new Error("--timeout must be a positive number of seconds");
    err.exitCode = 2;
    throw err;
  }
  return opts;
}

function statusMatches(actual, expected) {
  if (String(expected).toLowerCase() === "2xx") {
    return actual >= 200 && actual < 300;
  }
  return actual === Number(expected);
}

/**
 * Poll `url` until status and optional body substring match or `timeoutSec` expires.
 */
export async function waitForUrl(
  opts,
  {
    fetchFn = fetch,
    sleepFn = (ms) => new Promise((r) => setTimeout(r, ms)),
    nowFn = () => Date.now(),
    log = console.log,
  } = {},
) {
  const start = nowFn();
  const deadline = start + opts.timeoutSec * 1000;
  let attempts = 0;
  let lastSummary;

  for (;;) {
    attempts++;
    try {
      const res = await fetchFn(opts.url, {
        method: opts.method,
        signal: AbortSignal.timeout(Math.min(15_000, opts.timeoutSec * 1000)),
      });
      const body = opts.expectContains !== null ? await res.text() : "";
      const statusOk = statusMatches(res.status, opts.expectStatus);
      const bodyOk =
        opts.expectContains === null || body.includes(opts.expectContains);

      if (statusOk && bodyOk) {
        const elapsedSec = ((nowFn() - start) / 1000).toFixed(1);
        if (!opts.quiet) {
          log(
            `ready: ${opts.url} (status ${res.status}, ${attempts} attempt(s), ${elapsedSec}s)`,
          );
        }
        return { ok: true, status: res.status, attempts, elapsedSec };
      }
      lastSummary = statusOk
        ? `status ${res.status} (missing expected substring)`
        : `status ${res.status} (expected ${opts.expectStatus})`;
    } catch (err) {
      lastSummary = err?.message || String(err);
    }

    const remainingMs = deadline - nowFn();
    if (remainingMs <= 0) {
      return {
        ok: false,
        attempts,
        lastSummary,
        elapsedSec: ((nowFn() - start) / 1000).toFixed(1),
      };
    }
    await sleepFn(Math.min(opts.intervalSec * 1000, remainingMs));
  }
}

async function main() {
  const opts = parseWaitUrlArgs();
  if (opts.help) {
    console.log(
      "Usage: factory wait-url <url> [--expect-status <200|2xx>] [--expect-contains <text>] [--interval <3>] [--timeout <180>] [--method <GET>] [--quiet]",
    );
    return;
  }
  const result = await waitForUrl(opts);
  if (!result.ok) {
    console.error(
      `timeout waiting for ${opts.url} after ${result.elapsedSec}s (${result.attempts} attempt(s); last: ${result.lastSummary})`,
    );
    process.exit(1);
  }
}

if (import.meta.main || process.argv[1]?.endsWith("wait-url.mjs")) {
  main().catch((err) => {
    console.error(`wait-url: ${err?.message || err}`);
    process.exit(err?.exitCode || 1);
  });
}
