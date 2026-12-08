// B12: production deletion registry (Azure Blob append blob + managed identity). Exercised against an in-process fake of the
// Container Apps identity endpoint and the Blob REST API (injected fetch): no network, no Azure.
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { azureBlobDeletionRegistry, BLOB_API_VERSION, configuredDeletionRegistry, RegistryUnavailableError, type RegistryEntry } from "@/modules/account/registry";

const BLOB = "https://stmawicaprdreg1234.blob.core.windows.net/deletion-registry/registry.jsonl";
const IDENTITY = "http://localhost:42356/msi/token";

function fakeAzure(o: { tokenStatus?: number; blobStatus?: number; worm?: boolean } = {}) {
  const calls: { method: string; url: string; headers: Record<string, string> }[] = [];
  const state = { blob: null as string | null, tokens: 0 };
  const f = (async (input: URL | string, init: RequestInit = {}) => {
    const url = String(input);
    const headers = Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]));
    calls.push({ method: init.method ?? "GET", url, headers });
    if (url.startsWith(IDENTITY)) {
      state.tokens++;
      if (o.tokenStatus) return new Response("no", { status: o.tokenStatus });
      if (headers["x-identity-header"] !== "secret-header") return new Response("forbidden", { status: 401 });
      return Response.json({ access_token: `tok-${state.tokens}`, expires_on: String(Math.floor(Date.now() / 1000) + 3600) });
    }
    if (!url.startsWith(BLOB)) return new Response("unexpected host", { status: 599 });
    if (!/^Bearer tok-\d+$/.test(headers.authorization ?? "") || headers["x-ms-version"] !== BLOB_API_VERSION) return new Response("auth", { status: 403 });
    if (o.blobStatus) return new Response("err", { status: o.blobStatus });
    if (init.method === "PUT" && url === `${BLOB}?comp=appendblock`) {
      if (state.blob === null) return new Response("BlobNotFound", { status: 404 });
      const body = String(init.body);
      if (createHash("md5").update(Buffer.from(body)).digest("base64") !== headers["content-md5"] || String(Buffer.byteLength(body)) !== headers["content-length"]) return new Response("Md5Mismatch", { status: 400 });
      state.blob += body;
      return new Response(null, { status: 201 });
    }
    if (init.method === "PUT" && url === BLOB) {
      if (headers["x-ms-blob-type"] !== "AppendBlob" || headers["if-none-match"] !== "*") return new Response("bad", { status: 400 });
      if (state.blob !== null) return new Response("BlobAlreadyExists", { status: 409 });
      state.blob = "";
      return new Response(null, { status: 201 });
    }
    if ((init.method ?? "GET") === "GET" && url === BLOB) return state.blob === null ? new Response("BlobNotFound", { status: 404 }) : new Response(state.blob, { status: 200 });
    return new Response("unsupported", { status: 405 });
  }) as typeof fetch;
  return { f, calls, state };
}
const entry = (n: number, stage: RegistryEntry["stage"] = "CONFIRMED"): RegistryEntry => ({ userId: `00000000-0000-4000-8000-00000000000${n}`, accountId: `10000000-0000-4000-8000-00000000000${n}`, reference: `MWC-AAAA-000${n}`, stage, at: "2027-09-01T00:00:00.000Z" });
const reg = (fake: ReturnType<typeof fakeAzure>, extra: Partial<Parameters<typeof azureBlobDeletionRegistry>[0]> = {}) =>
  azureBlobDeletionRegistry({ blobUrl: BLOB, clientId: "client-id-1", identityEndpoint: IDENTITY, identityHeader: "secret-header", fetch: fake.f, ...extra });

describe("azureBlobDeletionRegistry", () => {
  it("creates the append blob once (never overwrites), appends one verified line per entry, reads the latest per user", async () => {
    const fake = fakeAzure();
    const r = reg(fake);
    expect(await r.entries()).toEqual([]); // nothing recorded yet
    await r.record(entry(1));
    await r.record(entry(2));
    await r.record(entry(1, "COMPLETED"));
    const puts = fake.calls.filter((c) => c.method === "PUT" && c.url === BLOB);
    expect(puts).toHaveLength(1);
    expect(puts[0].headers["if-none-match"]).toBe("*");
    expect(fake.state.blob!.trim().split("\n")).toHaveLength(3);
    expect(await r.entries()).toEqual([entry(1, "COMPLETED"), entry(2)]);
    const tokenCall = fake.calls.find((c) => c.url.startsWith(IDENTITY))!;
    expect(new URL(tokenCall.url).searchParams.get("resource")).toBe("https://storage.azure.com/");
    expect(new URL(tokenCall.url).searchParams.get("client_id")).toBe("client-id-1");
    expect(fake.state.tokens).toBe(1); // cached until close to expiry
    expect(fake.state.blob).not.toMatch(/@/); // opaque ids and the reference only
  });

  it("a second writer that finds the blob already created still appends (409 on create is fine)", async () => {
    const fake = fakeAzure();
    fake.state.blob = "";
    await reg(fake).record(entry(3));
    expect(await reg(fake).entries()).toEqual([entry(3)]);
  });

  it("fails closed: tampering, missing identity, refused token, forbidden or failing storage, invalid URL", async () => {
    const fake = fakeAzure();
    await reg(fake).record(entry(4));
    fake.state.blob = fake.state.blob!.replace("MWC-AAAA-0004", "MWC-BBBB-0004");
    await expect(reg(fake).entries()).rejects.toThrow(/integrity check failed/);
    await expect(reg(fakeAzure(), { identityEndpoint: "", identityHeader: "" }).record(entry(5))).rejects.toBeInstanceOf(RegistryUnavailableError);
    await expect(reg(fakeAzure({ tokenStatus: 400 })).record(entry(5))).rejects.toThrow(/identity endpoint status 400/);
    await expect(reg(fakeAzure(), { identityHeader: "wrong" }).entries()).rejects.toThrow(/identity endpoint status 401/);
    await expect(reg(fakeAzure({ blobStatus: 403 })).record(entry(5))).rejects.toThrow(/append status 403/);
    await expect(reg(fakeAzure({ blobStatus: 503 })).entries()).rejects.toThrow(/read status 503/);
    const down = (async () => { throw new TypeError("network down"); }) as unknown as typeof fetch;
    await expect(reg(fakeAzure(), { fetch: down }).record(entry(5))).rejects.toThrow(/identity endpoint unreachable/);
    for (const bad of ["http://stmawica.blob.core.windows.net/c/b", "https://evil.example.com/c/b", `${BLOB}?sv=2020&sig=abc`, "https://stmawica.blob.core.windows.net/registry"]) {
      expect(() => azureBlobDeletionRegistry({ blobUrl: bad })).toThrow(RegistryUnavailableError);
    }
    // Errors never carry the token or the identity header.
    const e = await reg(fakeAzure({ blobStatus: 403 })).record(entry(6)).catch((x: Error) => x.message);
    expect(e).not.toMatch(/tok-|secret-header/);
  });
});

describe("configuredDeletionRegistry", () => {
  const saved = { ...process.env };
  afterEach(() => { for (const k of ["MAWICA_DELETION_REGISTRY_BLOB_URL", "MAWICA_DELETION_REGISTRY_PATH", "MAWICA_DEPLOY_ENV"]) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });
  it("production: the blob registry when configured, otherwise none (deletions stop before data removal)", () => {
    delete process.env.MAWICA_DELETION_REGISTRY_PATH;
    process.env.MAWICA_DEPLOY_ENV = "production";
    expect(configuredDeletionRegistry()).toBeNull();
    process.env.MAWICA_DELETION_REGISTRY_BLOB_URL = BLOB;
    expect(configuredDeletionRegistry()).not.toBeNull();
    process.env.MAWICA_DELETION_REGISTRY_BLOB_URL = "https://evil.example.com/x/y";
    expect(() => configuredDeletionRegistry()).toThrow(RegistryUnavailableError); // inside a deletion step: RETRY_REQUIRED + escalation
  });
});
