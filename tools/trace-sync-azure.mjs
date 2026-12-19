export function createAzureClient(sas, fetchFn = fetch) {
  const url = URL.parse(sas);
  const permissions = url?.searchParams.get("sp") ?? "";
  if (
    !url ||
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.hash ||
    !/^[a-z0-9]{3,24}\.blob\.core\.windows\.net$/.test(url.host) ||
    !/^\/[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(url.pathname) ||
    url.searchParams.get("sr") !== "c" ||
    !url.searchParams.get("sig") ||
    !permissions.includes("r") ||
    !permissions.includes("w")
  ) {
    throw new Error("Invalid Azure container SAS URL");
  }

  async function request(key, method, headers, body) {
    const parts = key.split("/");
    if (parts.some((part) => part === "." || part === ".."))
      throw new Error("Invalid blob path");
    const path = parts.map(encodeURIComponent).join("/");
    let status;
    try {
      const response = await fetchFn(
        url.origin + url.pathname + "/" + path + url.search,
        {
          method,
          headers: { "x-ms-version": "2023-11-03", ...headers },
          body,
          redirect: "error",
          signal: AbortSignal.timeout(120000),
        },
      );
      status = response.status;
      await response.body?.cancel();
    } catch {
      // Transport errors can include the signed URL.
      throw new Error(`Azure Blob ${method} failed`);
    }
    if (method === "HEAD" && status === 404) return false;
    if (status !== (method === "PUT" ? 201 : 200))
      throw new Error(`Azure Blob ${method} failed: ${status}`);
    return true;
  }
  return {
    write(key, data, { type }) {
      return request(
        key,
        "PUT",
        { "x-ms-blob-type": "BlockBlob", "Content-Type": type },
        data,
      );
    },
    exists(key) {
      return request(key, "HEAD");
    },
  };
}
