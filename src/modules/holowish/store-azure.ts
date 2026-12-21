import "server-only";
import { createWriteStream } from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { byteCap } from "./stream-cap";
import { HoloStorageError } from "./errors";
import { HOLO_AREAS, HOLO_CONTAINERS, HOLO_KEY_RE, HOLO_PREFIX_RE, type HoloArea } from "./paths";
import type { CommitResult, HoloStore, ObjectHead, StoredObject } from "./store";

/**
 * Azure Blob Storage HoloWish store (HW4-B2): managed identity only, no SDK, no storage key, no SAS, no public URL.
 *
 * REST behaviour used (Microsoft Learn, Blob service REST API, checked 2026-12-21; x-ms-version 2023-11-03, Entra ID needs >= 2017-11-09):
 *  - Put Block       PUT <blob>?comp=block&blockid=<url-encoded base64>   201. Block ids of one blob must all have the same length
 *                    (<= 64 bytes before encoding). Content-MD5 mismatch -> 400. Uncommitted blocks are garbage-collected one week after
 *                    the last Put Block if never committed, and blocks not named in a committed list are discarded at commit.
 *  - Put Block List  PUT <blob>?comp=blocklist, XML <BlockList><Latest>id</Latest>...</BlockList>   201. If-None-Match: * makes it
 *                    create-only; an existing blob fails the precondition (412). x-ms-blob-content-type, x-ms-meta-* set properties.
 *  - Put Blob        PUT <blob>, x-ms-blob-type: BlockBlob, If-None-Match: *   201; existing blob: 412 (conditional) or 409 BlobAlreadyExists.
 *  - Get Blob Properties  HEAD <blob>   200 with Content-Length and x-ms-meta-*; missing: 404.
 *  - List Blobs      GET <container>?restype=container&comp=list&prefix=&marker=&maxresults=   200 XML; NextMarker empty = complete.
 *  - Get Blob (range) GET <blob>, x-ms-range: bytes=<start>-<end>   206 with Content-Range "bytes <start>-<end>/<total>"; a range past the
 *                    end: 416; missing: 404. Used by rendition delivery (HW4-B5, published container only); the web identity then needs
 *                    Storage Blob Data Reader on holo-published (infra/holowish, not deployed).
 *  - Delete Blob     DELETE <blob>, x-ms-delete-snapshots: include   202; missing: 404 (treated as already deleted). With container soft
 *                    delete enabled the data stays recoverable for the retention period (1-365 days), then is removed permanently.
 *  - Roles (least privilege, per container): web identity = Storage Blob Data Contributor on holo-quarantine only (stage, commit, delete its
 *    own uploads); worker (HW4-B3) = Reader on quarantine, Contributor on processing and published; cleanup job = Contributor on all three.
 *
 * Every failure is a HoloStorageError carrying the operation and HTTP status only: never a token, URL, key or response body.
 */
export const HOLO_BLOB_API_VERSION = "2023-11-03";
const ACCOUNT_RE = /^[a-z0-9]{3,24}$/;

export type AzureHoloStoreOptions = {
  /** Storage account NAME (not a URL, not a connection string): the endpoint is always https://<account>.blob.core.windows.net. */
  account: string;
  /** Client id of the user-assigned managed identity (AZURE_CLIENT_ID). */
  clientId?: string;
  /** Container Apps managed identity endpoint and header (IDENTITY_ENDPOINT / IDENTITY_HEADER, injected by the platform). */
  identityEndpoint?: string;
  identityHeader?: string;
  fetch?: typeof fetch;
  clock?: () => number;
  /** Whole-object download timeout for the worker (default 300 s). */
  downloadTimeoutMs?: number;
  /** Per-request timeout (default 20 s). */
  timeoutMs?: number;
  /** Whole-response timeout for one ranged rendition read (default 120 s). */
  readTimeoutMs?: number;
};

const xmlUnescape = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
const xmlEscape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Minimal List Blobs parser: blob names, sizes and last-modified times, plus the continuation marker. Names are restricted to our key format. */
export function parseListBlobs(xml: string): { items: StoredObject[]; nextMarker: string | null } {
  const items: StoredObject[] = [];
  for (const m of xml.matchAll(/<Blob>([\s\S]*?)<\/Blob>/g)) {
    const body = m[1];
    const name = /<Name(?:\s[^>]*)?>([\s\S]*?)<\/Name>/.exec(body)?.[1];
    if (!name) continue;
    const key = xmlUnescape(name);
    if (!HOLO_KEY_RE.test(key)) continue; // never act on a name we did not write
    const size = Number(/<Content-Length>(\d+)<\/Content-Length>/.exec(body)?.[1] ?? "0");
    const lm = /<Last-Modified>([^<]+)<\/Last-Modified>/.exec(body)?.[1];
    items.push({ key, size, lastModified: lm ? new Date(lm) : new Date(0) });
  }
  const next = /<NextMarker>([^<]*)<\/NextMarker>/.exec(xml)?.[1] ?? "";
  return { items, nextMarker: next ? xmlUnescape(next) : null };
}

export function azureBlobHoloStore(o: AzureHoloStoreOptions): HoloStore {
  if (!ACCOUNT_RE.test(o.account)) throw new HoloStorageError("configuration");
  const f = o.fetch ?? fetch;
  const clock = o.clock ?? Date.now;
  const timeoutMs = o.timeoutMs ?? 20_000;
  const endpoint = `https://${o.account}.blob.core.windows.net`;
  let token: { value: string; expiresAt: number } | null = null;

  const containerUrl = (area: HoloArea) => {
    if (!HOLO_AREAS.includes(area)) throw new HoloStorageError("area");
    return `${endpoint}/${HOLO_CONTAINERS[area]}`;
  };
  const blobUrl = (area: HoloArea, key: string) => {
    if (!HOLO_KEY_RE.test(key)) throw new HoloStorageError("key");
    return `${containerUrl(area)}/${key.split("/").map(encodeURIComponent).join("/")}`;
  };

  async function accessToken(): Promise<string> {
    if (token && token.expiresAt - clock() > 5 * 60_000) return token.value;
    const ep = o.identityEndpoint ?? process.env.IDENTITY_ENDPOINT;
    const header = o.identityHeader ?? process.env.IDENTITY_HEADER;
    if (!ep || !header) throw new HoloStorageError("identity");
    const u = new URL(ep);
    u.searchParams.set("resource", "https://storage.azure.com/");
    u.searchParams.set("api-version", "2019-08-01");
    const clientId = o.clientId ?? process.env.AZURE_CLIENT_ID;
    if (clientId) u.searchParams.set("client_id", clientId);
    let res: Response;
    try { res = await f(u, { headers: { "X-IDENTITY-HEADER": header }, signal: AbortSignal.timeout(timeoutMs) }); } catch { throw new HoloStorageError("identity"); }
    if (!res.ok) throw new HoloStorageError("identity", res.status);
    const body = (await res.json().catch(() => null)) as { access_token?: string; expires_on?: string | number } | null;
    if (!body?.access_token) throw new HoloStorageError("identity");
    const exp = Number(body.expires_on);
    token = { value: body.access_token, expiresAt: Number.isFinite(exp) && exp > 0 ? exp * 1000 : clock() + 10 * 60_000 };
    return token.value;
  }

  async function call(op: string, method: string, url: string, headers: Record<string, string>, body?: Uint8Array | string): Promise<Response> {
    const auth = await accessToken();
    try {
      return await f(url, {
        method,
        body: body as BodyInit | undefined,
        headers: { Authorization: `Bearer ${auth}`, "x-ms-version": HOLO_BLOB_API_VERSION, "x-ms-date": new Date(clock()).toUTCString(), ...headers },
        signal: AbortSignal.timeout(timeoutMs),
        redirect: "error",
      });
    } catch {
      throw new HoloStorageError(op);
    }
  }
  const drain = async (r: Response) => { await r.body?.cancel().catch(() => {}); };
  const metaHeaders = (m: Record<string, string>) => {
    const h: Record<string, string> = {};
    for (const [k, v] of Object.entries(m)) {
      if (!/^[a-z][a-z0-9]{0,31}$/.test(k) || !/^[\x20-\x7e]{0,256}$/.test(v)) throw new HoloStorageError("metadata");
      h[`x-ms-meta-${k}`] = v;
    }
    return h;
  };

  async function list(area: HoloArea, prefix: string): Promise<StoredObject[]> {
    if (prefix !== "" && !HOLO_PREFIX_RE.test(prefix)) throw new HoloStorageError("prefix");
    const out: StoredObject[] = [];
    let marker: string | null = null;
    for (let page = 0; page < 1000; page++) {
      const u = new URL(containerUrl(area));
      u.searchParams.set("restype", "container");
      u.searchParams.set("comp", "list");
      u.searchParams.set("maxresults", "5000");
      if (prefix) u.searchParams.set("prefix", prefix);
      if (marker) u.searchParams.set("marker", marker);
      const r = await call("list", "GET", u.toString(), {});
      if (r.status !== 200) { await drain(r); throw new HoloStorageError("list", r.status); }
      const parsed = parseListBlobs(await r.text());
      out.push(...parsed.items);
      if (!parsed.nextMarker) return out;
      marker = parsed.nextMarker;
    }
    throw new HoloStorageError("list");
  }

  return {
    kind: "azure-blob",
    async putBlock(area, key, blockId, data, md5) {
      if (!/^[A-Za-z0-9+/=]{4,88}$/.test(blockId)) throw new HoloStorageError("block id");
      const r = await call("put block", "PUT", `${blobUrl(area, key)}?comp=block&blockid=${encodeURIComponent(blockId)}`, { "Content-Length": String(data.byteLength), "Content-MD5": md5 }, data);
      await drain(r);
      if (r.status !== 201) throw new HoloStorageError("put block", r.status);
    },
    async commitBlocks(area, key, blockIds, opts) {
      const xml = `<?xml version="1.0" encoding="utf-8"?><BlockList>${blockIds.map((b) => `<Latest>${xmlEscape(b)}</Latest>`).join("")}</BlockList>`;
      const body = Buffer.from(xml, "utf8");
      const r = await call("commit", "PUT", `${blobUrl(area, key)}?comp=blocklist`, {
        "Content-Type": "application/xml; charset=utf-8",
        "Content-Length": String(body.byteLength),
        "If-None-Match": "*",
        "x-ms-blob-content-type": opts.contentType,
        ...metaHeaders(opts.metadata),
      }, body);
      await drain(r);
      if (r.status === 201) return "created";
      if (r.status === 412 || r.status === 409) return "exists";
      throw new HoloStorageError("commit", r.status);
    },
    async putObject(area, key, data, opts): Promise<CommitResult> {
      const r = await call("put", "PUT", blobUrl(area, key), {
        "x-ms-blob-type": "BlockBlob",
        "Content-Length": String(data.byteLength),
        "If-None-Match": "*",
        "x-ms-blob-content-type": opts.contentType,
        ...metaHeaders(opts.metadata),
      }, data);
      await drain(r);
      if (r.status === 201) return "created";
      if (r.status === 412 || r.status === 409) return "exists";
      throw new HoloStorageError("put", r.status);
    },
    async head(area, key): Promise<ObjectHead | null> {
      const r = await call("head", "HEAD", blobUrl(area, key), {});
      await drain(r);
      if (r.status === 404) return null;
      if (r.status !== 200) throw new HoloStorageError("head", r.status);
      const metadata: Record<string, string> = {};
      r.headers.forEach((v, k) => { if (k.toLowerCase().startsWith("x-ms-meta-")) metadata[k.slice(10).toLowerCase()] = v; });
      return { size: Number(r.headers.get("content-length") ?? "0"), metadata };
    },
    async download(area, key, destPath, opts): Promise<ObjectHead> {
      const auth = await accessToken();
      let r: Response;
      try {
        r = await f(blobUrl(area, key), {
          method: "GET",
          headers: { Authorization: `Bearer ${auth}`, "x-ms-version": HOLO_BLOB_API_VERSION, "x-ms-date": new Date(clock()).toUTCString() },
          signal: AbortSignal.timeout(o.downloadTimeoutMs ?? 300_000),
          redirect: "error",
        });
      } catch { throw new HoloStorageError("download"); }
      if (r.status === 404) { await drain(r); throw new HoloStorageError("download", 404); }
      if (r.status !== 200 || !r.body) { await drain(r); throw new HoloStorageError("download", r.status); }
      const declared = Number(r.headers.get("content-length") ?? "NaN");
      if (Number.isFinite(declared) && declared > opts.maxBytes) { await drain(r); throw new HoloStorageError("download", 413); }
      const metadata: Record<string, string> = {};
      r.headers.forEach((v, k) => { if (k.toLowerCase().startsWith("x-ms-meta-")) metadata[k.slice(10).toLowerCase()] = v; });
      let size = 0;
      const counter = byteCap(opts.maxBytes).on("data", (c: Buffer) => { size += c.length; });
      try {
        await pipeline(Readable.fromWeb(r.body as import("node:stream/web").ReadableStream), counter, createWriteStream(destPath, { mode: 0o600, flags: "wx" }));
      } catch (e) {
        if (e instanceof HoloStorageError) throw e;
        throw new HoloStorageError("download");
      }
      return { size, metadata };
    },
    async readRange(area, key, range, opts): Promise<ReadableStream<Uint8Array> | null> {
      if (area !== "published") throw new HoloStorageError("area");
      if (!Number.isInteger(range.start) || !Number.isInteger(range.end) || range.start < 0 || range.end < range.start || range.end >= opts.expectedSize) throw new HoloStorageError("read", 416);
      const auth = await accessToken();
      const timeout = AbortSignal.timeout(o.readTimeoutMs ?? 120_000);
      let r: Response;
      try {
        r = await f(blobUrl(area, key), {
          method: "GET",
          headers: { Authorization: `Bearer ${auth}`, "x-ms-version": HOLO_BLOB_API_VERSION, "x-ms-date": new Date(clock()).toUTCString(), "x-ms-range": `bytes=${range.start}-${range.end}` },
          signal: opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout,
          redirect: "error",
        });
      } catch { throw new HoloStorageError("read"); }
      if (r.status === 404) { await drain(r); return null; }
      if (r.status !== 206 || !r.body) { await drain(r); throw new HoloStorageError("read", r.status === 416 ? 416 : r.status); }
      // The total size must be the verified one, and the range exactly the one asked for: anything else is a replaced object or a proxy fault.
      const cr = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(r.headers.get("content-range") ?? "");
      if (!cr || Number(cr[1]) !== range.start || Number(cr[2]) !== range.end || Number(cr[3]) !== opts.expectedSize) { await drain(r); throw new HoloStorageError("read", 409); }
      return r.body;
    },
    list,
    async deletePrefix(area, prefix) {
      if (!HOLO_PREFIX_RE.test(prefix)) throw new HoloStorageError("prefix");
      let n = 0;
      for (const item of await list(area, prefix)) {
        const r = await call("delete", "DELETE", blobUrl(area, item.key), { "x-ms-delete-snapshots": "include" });
        await drain(r);
        if (r.status === 202) n++;
        else if (r.status !== 404) throw new HoloStorageError("delete", r.status);
      }
      return n;
    },
  };
}
