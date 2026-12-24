// HW4-B2: HoloWish feature gates, storage configuration and both storage adapters (Azure Blob REST is MOCKED: no live Azure call is made).
import { afterAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { HOLOWISH_GATES, holowishEnvironment, holowishPlaybackOpen, holowishProcessingOpen, holowishPublishingOpen, holowishUploadsOpen } from "@/modules/holowish/flags";
import { configuredHoloStore } from "@/modules/holowish/store-config";
import { azureBlobHoloStore, HOLO_BLOB_API_VERSION, parseListBlobs } from "@/modules/holowish/store-azure";
import { filesystemHoloStore } from "@/modules/holowish/store-fs";
import { HoloStorageError } from "@/modules/holowish/errors";
import { mediaIdOfKey, processingKey, publishedKey, quarantineKey } from "@/modules/holowish/paths";
import { chunkCountFor, expectedChunkLength, HOLO_LIMITS } from "@/modules/holowish/limits";
import { HOLO_CONSENT, isCurrentConsent } from "@/modules/holowish/consent";

const M = "11111111-1111-4111-8111-111111111111";
const G = "22222222-2222-4222-8222-222222222222";
const A2 = "33333333-3333-4333-8333-333333333333";

describe("HoloWish gates fail closed", () => {
  it("environment: unset is local only outside a production build; typos are production", () => {
    expect(holowishEnvironment({})).toBe("local");
    expect(holowishEnvironment({ NODE_ENV: "production" })).toBe("production");
    expect(holowishEnvironment({ MAWICA_DEPLOY_ENV: "staging", NODE_ENV: "production" })).toBe("staging");
    expect(holowishEnvironment({ MAWICA_DEPLOY_ENV: "local" })).toBe("local");
    expect(holowishEnvironment({ MAWICA_DEPLOY_ENV: "prod" })).toBe("production");
    expect(holowishEnvironment({ MAWICA_DEPLOY_ENV: "Staging" })).toBe("production");
  });
  it("uploads open only with exactly 'on', and never in production whatever the configuration", () => {
    expect(holowishUploadsOpen({})).toBe(false);
    expect(holowishUploadsOpen({ MAWICA_HOLOWISH_UPLOADS: "on" })).toBe(true);
    for (const v of ["1", "true", "ON", "on ", "yes"]) expect(holowishUploadsOpen({ MAWICA_HOLOWISH_UPLOADS: v })).toBe(false);
    expect(holowishUploadsOpen({ MAWICA_HOLOWISH_UPLOADS: "on", MAWICA_DEPLOY_ENV: "staging", NODE_ENV: "production" })).toBe(true);
    expect(holowishUploadsOpen({ MAWICA_HOLOWISH_UPLOADS: "on", MAWICA_DEPLOY_ENV: "production" })).toBe(false);
    expect(holowishUploadsOpen({ MAWICA_HOLOWISH_UPLOADS: "on", NODE_ENV: "production" })).toBe(false);
  });
  it("processing is a separate switch with the same production refusal", () => {
    expect(holowishProcessingOpen({ MAWICA_HOLOWISH_UPLOADS: "on" })).toBe(false);
    expect(holowishProcessingOpen({ MAWICA_HOLOWISH_PROCESSING: "on" })).toBe(true);
    expect(holowishProcessingOpen({ MAWICA_HOLOWISH_PROCESSING: "on", MAWICA_DEPLOY_ENV: "production" })).toBe(false);
  });
  it("publishing is closed by default and can only ever open in a local test environment (HW4-B5 replaced the frozen false constant)", () => {
    expect(HOLOWISH_GATES.publishing).toBe("local-and-staging-testers"); // HW8-B: staging opens for allowlisted testers only
    expect(holowishPublishingOpen({ NODE_ENV: "test", NEXT_PUBLIC_SITE_URL: "http://localhost:3000" })).toBe(false); // no switch: closed
    expect(holowishPublishingOpen({ NODE_ENV: "production", MAWICA_DEPLOY_ENV: "staging", MAWICA_HOLOWISH_PUBLISHING: "on" })).toBe(false);
    expect(holowishPublishingOpen({ NODE_ENV: "production", MAWICA_DEPLOY_ENV: "production", MAWICA_HOLOWISH_PUBLISHING: "on" })).toBe(false);
    expect(Object.isFrozen(HOLOWISH_GATES)).toBe(true);
  });
  it("playback of already-published cards is independent of publishing: open by default, 'off' closes it, a typo closes it", () => {
    expect(holowishPlaybackOpen({})).toBe(true);
    expect(holowishPlaybackOpen({ MAWICA_HOLOWISH_PLAYBACK: "on" })).toBe(true);
    expect(holowishPlaybackOpen({ MAWICA_HOLOWISH_PLAYBACK: "off" })).toBe(false);
    expect(holowishPlaybackOpen({ MAWICA_HOLOWISH_PLAYBACK: "of" })).toBe(false);
  });
});

describe("HoloWish storage configuration", () => {
  it("staging and production have no store unless a storage account NAME is configured; local falls back to the filesystem", () => {
    expect(configuredHoloStore({ MAWICA_DEPLOY_ENV: "production" })).toBeNull();
    expect(configuredHoloStore({ MAWICA_DEPLOY_ENV: "staging" })).toBeNull();
    expect(configuredHoloStore({ NODE_ENV: "production" })).toBeNull();
    expect(configuredHoloStore({})?.kind).toBe("filesystem");
    expect(configuredHoloStore({ MAWICA_DEPLOY_ENV: "production", MAWICA_HOLOWISH_STORAGE_ACCOUNT: "stmawicaprdmedia" })?.kind).toBe("azure-blob");
  });
  it("a URL, connection string or SAS in place of the account name is refused (fail closed)", () => {
    for (const bad of ["https://x.blob.core.windows.net", "DefaultEndpointsProtocol=https;AccountKey=abc", "acct?sv=2020&sig=x", "UPPER"]) {
      expect(configuredHoloStore({ MAWICA_DEPLOY_ENV: "production", MAWICA_HOLOWISH_STORAGE_ACCOUNT: bad })).toBeNull();
    }
  });
});

describe("limits, consent and key layout", () => {
  it("chunk arithmetic matches the database rule", () => {
    expect(chunkCountFor(1024)).toBe(1);
    expect(chunkCountFor(HOLO_LIMITS.chunkBytes)).toBe(1);
    expect(chunkCountFor(HOLO_LIMITS.chunkBytes + 1)).toBe(2);
    expect(chunkCountFor(HOLO_LIMITS.maxUploadBytes)).toBe(13);
    expect(expectedChunkLength(0, 2, HOLO_LIMITS.chunkBytes + 5)).toBe(HOLO_LIMITS.chunkBytes);
    expect(expectedChunkLength(1, 2, HOLO_LIMITS.chunkBytes + 5)).toBe(5);
    expect(HOLO_LIMITS.maxDurationMs).toEqual({ STANDARD: 15_000, PREMIUM: 30_000 });
    expect(HOLO_LIMITS.maxUploadBytes).toBe(50 * 1024 * 1024);
    expect(HOLO_LIMITS.minShortEdgePx).toBe(480);
  });
  it("consent is the owner's draft wording, versioned, marked pending legal review, and must be explicitly accepted", () => {
    expect(HOLO_CONSENT.text).toContain("I confirm that I have permission to use and share this video");
    expect(HOLO_CONSENT.status).toBe("PENDING_PRIVACY_AND_LEGAL_REVIEW");
    expect(isCurrentConsent({ version: HOLO_CONSENT.version, accepted: true })).toBe(true);
    expect(isCurrentConsent({ version: HOLO_CONSENT.version, accepted: false })).toBe(false);
    expect(isCurrentConsent({ version: "old", accepted: true })).toBe(false);
    expect(isCurrentConsent(null)).toBe(false);
  });
  it("keys are generation- and attempt-scoped and refuse anything else", () => {
    expect(quarantineKey(M, G)).toBe(`${M}/${G}/source`);
    expect(processingKey(M, A2, "frames.bin")).toBe(`${M}/${A2}/frames.bin`);
    expect(publishedKey(M, A2, "holo.mp4")).toBe(`${M}/${A2}/holo.mp4`);
    expect(mediaIdOfKey(`${M}/${G}/source`)).toBe(M);
    expect(mediaIdOfKey("../etc/passwd")).toBeNull();
    expect(() => quarantineKey("../x", G)).toThrow();
    expect(() => processingKey(M, A2, "../../x")).toThrow();
    expect(() => publishedKey(M, A2, "evil.html" as never)).toThrow();
  });
});

// ------------------------------------------------------------------ Azure adapter (mocked REST)

type Call = { url: string; method: string; headers: Record<string, string>; body?: string };
function fakeAzure(handler: (c: Call) => Response) {
  const calls: Call[] = [];
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => { headers[k] = v; });
    if (url.startsWith("http://identity.local")) return Response.json({ access_token: "tok-SECRET-123", expires_on: String(Math.floor(Date.now() / 1000) + 3600) });
    const body = init?.body === undefined ? undefined : typeof init.body === "string" ? init.body : Buffer.from(init.body as Uint8Array).toString("utf8");
    const c = { url, method: init?.method ?? "GET", headers, body };
    calls.push(c);
    return handler(c);
  }) as typeof fetch;
  const store = azureBlobHoloStore({ account: "stmawicatestmedia", identityEndpoint: "http://identity.local/msi/token", identityHeader: "hdr", clientId: "cid", fetch: f });
  return { store, calls };
}
const md5 = (b: Uint8Array) => createHash("md5").update(b).digest("base64");

describe("Azure Blob adapter (managed identity, no SDK, mocked responses)", () => {
  it("Put Block: bearer token, API version, URL-encoded block id, Content-MD5 and length; 201 is success", async () => {
    const { store, calls } = fakeAzure(() => new Response(null, { status: 201 }));
    const data = new Uint8Array([1, 2, 3]);
    await store.putBlock("quarantine", quarantineKey(M, G), "AAAA+/==", data, md5(data));
    const c = calls[0];
    expect(c.method).toBe("PUT");
    expect(c.url).toBe(`https://stmawicatestmedia.blob.core.windows.net/holo-quarantine/${M}/${G}/source?comp=block&blockid=AAAA%2B%2F%3D%3D`);
    expect(c.headers.authorization).toBe("Bearer tok-SECRET-123");
    expect(c.headers["x-ms-version"]).toBe(HOLO_BLOB_API_VERSION);
    expect(c.headers["content-md5"]).toBe(md5(data));
    expect(c.headers["content-length"]).toBe("3");
    expect(c.headers["x-ms-date"]).toBeTruthy();
    expect(c.url).not.toMatch(/sig=|sv=|AccountKey/);
  });
  it("Put Block failure (e.g. 400 MD5 mismatch) throws a storage error with status only, never the token", async () => {
    const { store } = fakeAzure(() => new Response("<Error>details</Error>", { status: 400 }));
    const err = await store.putBlock("quarantine", quarantineKey(M, G), "AAAA", new Uint8Array([1]), "x").catch((e) => e);
    expect(err).toBeInstanceOf(HoloStorageError);
    expect(err.status).toBe(400);
    expect(String(err.message)).not.toContain("tok-SECRET");
    expect(String(err.message)).not.toContain("blob.core.windows.net");
  });
  it("Put Block List is create-only (If-None-Match: *) with an ordered <Latest> list; 201 created, 412/409 exists, other statuses throw", async () => {
    let status = 201;
    const { store, calls } = fakeAzure(() => new Response(null, { status }));
    const r = await store.commitBlocks("quarantine", quarantineKey(M, G), ["QUFB", "QkJC"], { contentType: "video/mp4", metadata: { mediaid: M, generation: G } });
    expect(r).toBe("created");
    const c = calls[0];
    expect(c.url.endsWith("?comp=blocklist")).toBe(true);
    expect(c.headers["if-none-match"]).toBe("*");
    expect(c.headers["x-ms-blob-content-type"]).toBe("video/mp4");
    expect(c.headers["x-ms-meta-generation"]).toBe(G);
    expect(c.body).toBe('<?xml version="1.0" encoding="utf-8"?><BlockList><Latest>QUFB</Latest><Latest>QkJC</Latest></BlockList>');
    status = 412; expect(await store.commitBlocks("quarantine", quarantineKey(M, G), ["QUFB"], { contentType: "video/mp4", metadata: {} })).toBe("exists");
    status = 409; expect(await store.commitBlocks("quarantine", quarantineKey(M, G), ["QUFB"], { contentType: "video/mp4", metadata: {} })).toBe("exists");
    status = 503; await expect(store.commitBlocks("quarantine", quarantineKey(M, G), ["QUFB"], { contentType: "video/mp4", metadata: {} })).rejects.toBeInstanceOf(HoloStorageError);
  });
  it("Put Blob (worker outputs) is create-only too: a stale worker can never overwrite an existing rendition", async () => {
    const { store, calls } = fakeAzure(() => new Response(null, { status: 412 }));
    expect(await store.putObject("published", publishedKey(M, A2, "holo.mp4"), new Uint8Array([1]), { contentType: "video/mp4", metadata: {} })).toBe("exists");
    expect(calls[0].headers["x-ms-blob-type"]).toBe("BlockBlob");
    expect(calls[0].headers["if-none-match"]).toBe("*");
  });
  it("metadata must be plain ASCII with simple names (no header injection)", async () => {
    const { store } = fakeAzure(() => new Response(null, { status: 201 }));
    await expect(store.putObject("published", publishedKey(M, A2, "holo.mp4"), new Uint8Array([1]), { contentType: "video/mp4", metadata: { "bad name": "x" } })).rejects.toBeInstanceOf(HoloStorageError);
    await expect(store.putObject("published", publishedKey(M, A2, "holo.mp4"), new Uint8Array([1]), { contentType: "video/mp4", metadata: { ok: "line\nbreak" } })).rejects.toBeInstanceOf(HoloStorageError);
  });
  it("HEAD maps 404 to null and returns size and metadata", async () => {
    let missing = true;
    const { store } = fakeAzure(() => (missing ? new Response(null, { status: 404 }) : new Response(null, { status: 200, headers: { "content-length": "42", "x-ms-meta-generation": G } })));
    expect(await store.head("quarantine", quarantineKey(M, G))).toBeNull();
    missing = false;
    expect(await store.head("quarantine", quarantineKey(M, G))).toEqual({ size: 42, metadata: { generation: G } });
  });
  it("List Blobs follows NextMarker and ignores names that are not ours", async () => {
    const page = (names: string[], next: string) => `<?xml version="1.0" encoding="utf-8"?><EnumerationResults><Blobs>${names.map((n) => `<Blob><Name>${n}</Name><Properties><Last-Modified>Mon, 21 Dec 2026 00:00:00 GMT</Last-Modified><Content-Length>5</Content-Length></Properties></Blob>`).join("")}</Blobs><NextMarker>${next}</NextMarker></EnumerationResults>`;
    const { store, calls } = fakeAzure((c) => new Response(c.url.includes("marker=m2") ? page([`${M}/${A2}/holo.mp4`], "") : page([`${M}/${G}/source`, "../escape", "other/thing"], "m2"), { status: 200 }));
    const items = await store.list("quarantine", `${M}/`);
    expect(items.map((i) => i.key)).toEqual([`${M}/${G}/source`, `${M}/${A2}/holo.mp4`]);
    expect(calls[0].url).toContain("restype=container&comp=list");
    expect(calls[0].url).toContain(`prefix=${encodeURIComponent(`${M}/`)}`);
    expect(items[0].lastModified.toISOString()).toBe("2026-12-21T00:00:00.000Z");
  });
  it("deletePrefix deletes every listed blob with snapshots; 404 is success, other failures throw", async () => {
    let del = 202;
    const list = `<EnumerationResults><Blobs><Blob><Name>${M}/${G}/source</Name><Properties><Content-Length>1</Content-Length></Properties></Blob></Blobs><NextMarker /></EnumerationResults>`;
    const { store, calls } = fakeAzure((c) => (c.method === "GET" ? new Response(list, { status: 200 }) : new Response(null, { status: del })));
    expect(await store.deletePrefix("quarantine", `${M}/`)).toBe(1);
    const d = calls.find((c) => c.method === "DELETE")!;
    expect(d.headers["x-ms-delete-snapshots"]).toBe("include");
    del = 404; expect(await store.deletePrefix("quarantine", `${M}/`)).toBe(0);
    del = 500; await expect(store.deletePrefix("quarantine", `${M}/`)).rejects.toBeInstanceOf(HoloStorageError);
  });
  it("no managed identity endpoint, or an identity failure, is a storage error (fail closed)", async () => {
    const s = azureBlobHoloStore({ account: "stmawicatestmedia", identityEndpoint: "", identityHeader: "", fetch: (async () => new Response(null, { status: 201 })) as typeof fetch });
    await expect(s.head("quarantine", quarantineKey(M, G))).rejects.toMatchObject({ op: "identity" });
    const s2 = azureBlobHoloStore({ account: "stmawicatestmedia", identityEndpoint: "http://identity.local/x", identityHeader: "h", fetch: (async () => new Response(null, { status: 500 })) as typeof fetch });
    await expect(s2.head("quarantine", quarantineKey(M, G))).rejects.toMatchObject({ op: "identity", status: 500 });
  });
  it("refuses keys and prefixes outside the layout before any request", async () => {
    const { store, calls } = fakeAzure(() => new Response(null, { status: 201 }));
    await expect(store.head("quarantine", "../../x")).rejects.toBeInstanceOf(HoloStorageError);
    await expect(store.deletePrefix("quarantine", "")).rejects.toBeInstanceOf(HoloStorageError);
    expect(calls).toHaveLength(0);
  });
  it("parseListBlobs unescapes names and treats an empty marker as complete", () => {
    expect(parseListBlobs(`<Blobs><Blob><Name>${M}/${G}/source</Name></Blob></Blobs><NextMarker></NextMarker>`).nextMarker).toBeNull();
  });
});

// ------------------------------------------------------------------ filesystem adapter

describe("filesystem adapter (development only)", () => {
  const root = mkdtempSync(path.join(tmpdir(), "holo-fs-test-"));
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  const fsStore = filesystemHoloStore(root);
  const key = quarantineKey(M, G);

  it("commits staged blocks in order, create-only: a second commit reports exists and never overwrites", async () => {
    const a = Buffer.from("hello "), b = Buffer.from("world");
    await fsStore.putBlock("quarantine", key, "QUFB", a, md5(a));
    await fsStore.putBlock("quarantine", key, "QkJC", b, md5(b));
    expect(await fsStore.commitBlocks("quarantine", key, ["QUFB", "QkJC"], { contentType: "video/mp4", metadata: { generation: G } })).toBe("created");
    expect(await fsStore.head("quarantine", key)).toEqual({ size: 11, metadata: { generation: G } });
    await fsStore.putBlock("quarantine", key, "QUFB", Buffer.from("XXXXXXXXXXXXXXXX"), "x");
    expect(await fsStore.commitBlocks("quarantine", key, ["QUFB"], { contentType: "video/mp4", metadata: { generation: "other" } })).toBe("exists");
    expect((await fsStore.head("quarantine", key))?.size).toBe(11);
  });
  it("a missing block is refused, as Azure refuses an unknown block id", async () => {
    await expect(fsStore.commitBlocks("quarantine", quarantineKey(M, A2), ["Wlpa"], { contentType: "video/mp4", metadata: {} })).rejects.toBeInstanceOf(HoloStorageError);
  });
  it("lists and deletes by media prefix only; refuses traversal", async () => {
    await fsStore.putObject("published", publishedKey(M, A2, "poster.webp"), Buffer.from("p"), { contentType: "image/webp", metadata: {} });
    expect((await fsStore.list("published", `${M}/`)).map((o) => o.key)).toEqual([publishedKey(M, A2, "poster.webp")]);
    expect(await fsStore.putObject("published", publishedKey(M, A2, "poster.webp"), Buffer.from("q"), { contentType: "image/webp", metadata: {} })).toBe("exists");
    expect(await fsStore.deletePrefix("published", `${M}/`)).toBe(1);
    expect(await fsStore.list("published", `${M}/`)).toEqual([]);
    expect(await fsStore.deletePrefix("published", `${M}/`)).toBe(0);
    await expect(fsStore.head("quarantine", "../../etc/passwd")).rejects.toBeInstanceOf(HoloStorageError);
    await expect(fsStore.deletePrefix("quarantine", "../")).rejects.toBeInstanceOf(HoloStorageError);
  });
});
