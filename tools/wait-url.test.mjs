import { describe, expect, test } from "bun:test";
import { parseWaitUrlArgs, waitForUrl } from "./wait-url.mjs";

describe("parseWaitUrlArgs", () => {
  test("parses URL and flags with defaults", () => {
    expect(parseWaitUrlArgs(["https://example.com/health"])).toEqual({
      url: "https://example.com/health",
      expectStatus: "200",
      expectContains: null,
      intervalSec: 3,
      timeoutSec: 180,
      method: "GET",
      quiet: false,
      help: false,
    });
  });

  test("rejects missing or non-http URL", () => {
    expect(() => parseWaitUrlArgs([])).toThrow(/http/);
    expect(() => parseWaitUrlArgs(["ftp://example.com"])).toThrow(/http/);
  });
});

describe("waitForUrl", () => {
  test("succeeds once status and expected substring match", async () => {
    let now = 0;
    const responses = [
      { status: 503, text: async () => "booting" },
      { status: 200, text: async () => '{"sha":"oldsha"}' },
      { status: 200, text: async () => '{"sha":"abc1234"}' },
    ];
    let idx = 0;
    const logs = [];

    const res = await waitForUrl(
      {
        url: "https://app.example.com/version.json",
        expectStatus: "200",
        expectContains: "abc1234",
        intervalSec: 2,
        timeoutSec: 30,
        method: "GET",
        quiet: false,
      },
      {
        fetchFn: async () => responses[idx++],
        sleepFn: async (ms) => {
          now += ms;
        },
        nowFn: () => now,
        log: (line) => logs.push(line),
      },
    );

    expect(res.ok).toBe(true);
    expect(res.attempts).toBe(3);
    expect(logs[0]).toContain("ready: https://app.example.com/version.json");
  });

  test("returns ok:false on timeout with last failure summary", async () => {
    let now = 0;
    const res = await waitForUrl(
      {
        url: "http://127.0.0.1:4222/health",
        expectStatus: "2xx",
        expectContains: null,
        intervalSec: 2,
        timeoutSec: 5,
        method: "GET",
        quiet: true,
      },
      {
        fetchFn: async () => {
          throw new Error("ECONNREFUSED");
        },
        sleepFn: async (ms) => {
          now += ms;
        },
        nowFn: () => now,
      },
    );

    expect(res.ok).toBe(false);
    expect(res.lastSummary).toContain("ECONNREFUSED");
    expect(res.attempts).toBeGreaterThanOrEqual(2);
  });
});
