import { expect, test } from "bun:test";
import { createAzureClient } from "./trace-sync-azure.mjs";

const sas =
  "https://example.blob.core.windows.net/traces?sr=c&sp=rw&sig=fake%2Btest";

test("writes a block blob and checks the same escaped key", async () => {
  const calls = [];
  const client = createAzureClient(sas, async (url, init) => {
    calls.push([String(url), init]);
    return new Response(null, { status: [201, 200, 404][calls.length - 1] });
  });
  const key = "raw/host/test +#%?.gz";
  const body = new Uint8Array([0, 2]);
  await client.write(key, body, { type: "application/gzip" });
  expect(await client.exists(key)).toBe(true);
  expect(await client.exists(key)).toBe(false);
  expect(calls.map(([, init]) => init.method)).toEqual(["PUT", "HEAD", "HEAD"]);
  for (const [url, init] of calls) {
    expect(url).toBe(sas.replace("?", "/raw/host/test%20%2B%23%25%3F.gz?"));
    expect(init.redirect).toBe("error");
  }
  expect(calls[0][1].body).toBe(body);
  expect(calls[0][1].headers["x-ms-blob-type"]).toBe("BlockBlob");
  expect(calls[0][1].headers["Content-Type"]).toBe("application/gzip");
});

test("rejects malformed, non-container or insecure credentials without revealing them", () => {
  for (const bad of [
    "",
    "fake",
    sas.replace("https:", "http:"),
    sas.replace("sr=c", "sr=b"),
    sas.replace("windows.net", "windows.net.invalid"),
    sas.replace("rw", "r"),
    sas.replace("traces", "traces/blob"),
  ]) {
    expect(() => createAzureClient(bad)).toThrow(
      /^Invalid Azure container SAS URL$/,
    );
  }
});

test("network, redirect and authorization failures fail closed without leaking the SAS", async () => {
  const client = createAzureClient(sas, async () => {
    throw new Error(sas);
  });
  await expect(client.write("raw/file", "x", {})).rejects.toThrow(
    /^Azure Blob PUT failed$/,
  );
  for (const status of [302, 403, 500]) {
    const denied = createAzureClient(
      sas,
      async () => new Response(sas, { status }),
    );
    await expect(denied.exists("raw/file")).rejects.toThrow(
      new RegExp("^Azure Blob HEAD failed: " + status + "$"),
    );
  }
});
