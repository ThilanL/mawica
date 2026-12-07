import "server-only";
import { createHash } from "node:crypto";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

/**
 * Independent deletion registry (Stripe Phase 3G, backup-restoration protection). A record of every confirmed and completed account
 * deletion kept OUTSIDE the application database, so restoring a database snapshot taken before a deletion cannot silently bring the
 * account back: after any restore the registry is replayed (reapplyDeletionsFromRegistry) while customer access is locked.
 *
 * Entries hold opaque ids and the account-independent reference only (no email, no names). Append-only: an entry is never changed.
 *
 * Implementations:
 *  - fileDeletionRegistry: local development and tests (append-only JSON lines, per-line integrity hash).
 *  - azureBlobDeletionRegistry (PRODUCTION, B12): one Azure Blob APPEND blob in a SEPARATE storage account (infra/production/app.json,
 *    deployAdminJob) whose container has a time-based immutability (WORM) policy with protected append writes: entries can be added,
 *    never changed or removed. Shared-key access is disabled; the operator job's user-assigned managed identity authenticates with a token
 *    from the Container Apps identity endpoint (no SDK, no stored key) and holds Storage Blob Data Contributor on that container only.
 *    The web app has no access (self-service deletion is off).
 * Without a configured registry (production default), deletions stop before data removal and escalate (they never complete silently).
 */
export type RegistryEntry = { userId: string; accountId: string; reference: string; stage: "CONFIRMED" | "COMPLETED"; at: string };
export interface DeletionRegistry {
  record(e: RegistryEntry): Promise<void>;
  /** Latest entry per user. Throws RegistryUnavailableError when the registry cannot be read or fails its integrity check. */
  entries(): Promise<RegistryEntry[]>;
}
export class RegistryUnavailableError extends Error { constructor(why: string) { super(`Deletion registry unavailable: ${why}`); } }

const lineHash = (e: RegistryEntry) => createHash("sha256").update(`${e.userId}|${e.accountId}|${e.reference}|${e.stage}|${e.at}`).digest("hex");

/** Latest entry per user from JSON lines; every line must pass its integrity hash (shared by the file and blob registries). */
function parseEntries(raw: string): RegistryEntry[] {
  const latest = new Map<string, RegistryEntry>();
  for (const line of raw.split("\n").filter(Boolean)) {
    let e: RegistryEntry & { h?: string };
    try { e = JSON.parse(line); } catch { throw new RegistryUnavailableError("unreadable entry"); }
    const { h, ...entry } = e;
    if (h !== lineHash(entry)) throw new RegistryUnavailableError("integrity check failed");
    const prev = latest.get(entry.userId);
    if (!prev || prev.stage !== "COMPLETED") latest.set(entry.userId, entry);
  }
  return [...latest.values()];
}
const lineOf = (e: RegistryEntry) => `${JSON.stringify({ userId: e.userId, accountId: e.accountId, reference: e.reference, stage: e.stage, at: e.at, h: lineHash(e) })}\n`;

export function fileDeletionRegistry(file: string): DeletionRegistry {
  return {
    async record(e) {
      try {
        await mkdir(path.dirname(file), { recursive: true });
        await appendFile(file, lineOf(e), { encoding: "utf8", mode: 0o600 }); // O_APPEND: whole-line writes
      } catch (err) { throw new RegistryUnavailableError((err as Error).message.slice(0, 80)); }
    },
    async entries() {
      let raw: string;
      try { raw = await readFile(file, "utf8"); } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw new RegistryUnavailableError((err as Error).message.slice(0, 80));
      }
      return parseEntries(raw);
    },
  };
}

// ------------------------------------------------------------------ production: Azure Blob append blob + managed identity

/** Blob REST API version (Append Block, Put Blob for append blobs, Get Blob). */
export const BLOB_API_VERSION = "2023-11-03";
const BLOB_URL_RE = /^https:\/\/[a-z0-9]{3,24}\.blob\.core\.windows\.net\/[a-z0-9](?:[a-z0-9-]{1,61}[a-z0-9])\/[A-Za-z0-9._/-]{1,200}$/;

export type AzureBlobRegistryOptions = {
  /** https://<account>.blob.core.windows.net/<container>/<blob>; no query string (never a SAS). */
  blobUrl: string;
  /** Client id of the user-assigned managed identity (AZURE_CLIENT_ID). */
  clientId?: string;
  /** Container Apps managed identity endpoint and secret header (IDENTITY_ENDPOINT / IDENTITY_HEADER, injected by the platform). */
  identityEndpoint?: string;
  identityHeader?: string;
  /** Injected for tests (a local fake); the global fetch otherwise. */
  fetch?: typeof fetch;
  clock?: () => number;
};

/**
 * Production deletion registry: Azure Blob append blob, managed identity, no SDK. Every entry is ONE Append Block (atomic, whole line,
 * Content-MD5 checked by the service). The blob is created on first use with If-None-Match: * (never overwritten; the WORM policy would
 * refuse an overwrite anyway). Reads verify every line's integrity hash. Any failure is a RegistryUnavailableError: the deletion stops
 * before data removal and escalates, and a restore refuses to proceed. Error messages carry status codes only, never tokens or URLs.
 */
export function azureBlobDeletionRegistry(o: AzureBlobRegistryOptions): DeletionRegistry {
  if (!BLOB_URL_RE.test(o.blobUrl)) throw new RegistryUnavailableError("invalid blob URL");
  const f = o.fetch ?? fetch;
  const clock = o.clock ?? Date.now;
  let token: { value: string; expiresAt: number } | null = null;

  async function accessToken(): Promise<string> {
    if (token && token.expiresAt - clock() > 5 * 60_000) return token.value;
    const endpoint = o.identityEndpoint ?? process.env.IDENTITY_ENDPOINT;
    const header = o.identityHeader ?? process.env.IDENTITY_HEADER;
    if (!endpoint || !header) throw new RegistryUnavailableError("no managed identity endpoint");
    const u = new URL(endpoint);
    u.searchParams.set("resource", "https://storage.azure.com/");
    u.searchParams.set("api-version", "2019-08-01");
    const clientId = o.clientId ?? process.env.AZURE_CLIENT_ID;
    if (clientId) u.searchParams.set("client_id", clientId);
    let res: Response;
    try { res = await f(u, { headers: { "X-IDENTITY-HEADER": header } }); } catch { throw new RegistryUnavailableError("identity endpoint unreachable"); }
    if (!res.ok) throw new RegistryUnavailableError(`identity endpoint status ${res.status}`);
    const body = (await res.json().catch(() => null)) as { access_token?: string; expires_on?: string | number } | null;
    if (!body?.access_token) throw new RegistryUnavailableError("no access token");
    const exp = Number(body.expires_on);
    token = { value: body.access_token, expiresAt: Number.isFinite(exp) && exp > 0 ? exp * 1000 : clock() + 10 * 60_000 };
    return token.value;
  }

  async function call(method: "GET" | "PUT", query: string, headers: Record<string, string>, body?: string): Promise<Response> {
    const auth = await accessToken();
    try {
      return await f(`${o.blobUrl}${query}`, { method, body, headers: { Authorization: `Bearer ${auth}`, "x-ms-version": BLOB_API_VERSION, "x-ms-date": new Date(clock()).toUTCString(), ...headers } });
    } catch { throw new RegistryUnavailableError(`${method === "GET" ? "read" : "write"} unreachable`); }
  }

  async function create(): Promise<void> {
    const r = await call("PUT", "", { "x-ms-blob-type": "AppendBlob", "If-None-Match": "*", "Content-Length": "0", "x-ms-blob-content-type": "application/x-ndjson" });
    if (r.status !== 201 && r.status !== 409) throw new RegistryUnavailableError(`create status ${r.status}`); // 409: it already exists
  }

  async function append(line: string): Promise<Response> {
    const bytes = Buffer.from(line, "utf8");
    return call("PUT", "?comp=appendblock", { "Content-Type": "application/x-ndjson", "Content-Length": String(bytes.length), "Content-MD5": createHash("md5").update(bytes).digest("base64") }, line);
  }

  return {
    async record(e) {
      let r = await append(lineOf(e));
      if (r.status === 404) { await create(); r = await append(lineOf(e)); }
      if (r.status !== 201) throw new RegistryUnavailableError(`append status ${r.status}`);
    },
    async entries() {
      const r = await call("GET", "", {});
      if (r.status === 404) return []; // nothing recorded yet
      if (r.status !== 200) throw new RegistryUnavailableError(`read status ${r.status}`);
      return parseEntries(await r.text());
    },
  };
}

/**
 * The configured registry. MAWICA_DELETION_REGISTRY_BLOB_URL selects the Azure Blob registry (production operator job). Otherwise
 * MAWICA_DELETION_REGISTRY_PATH names a local file (development / tests), and outside production a temp-dir file is used by default.
 * In staging/production without a blob URL: null, and deletions refuse to pass the restriction step (fail closed).
 */
export function configuredDeletionRegistry(): DeletionRegistry | null {
  const blob = process.env.MAWICA_DELETION_REGISTRY_BLOB_URL?.trim();
  if (blob) return azureBlobDeletionRegistry({ blobUrl: blob });
  const p = process.env.MAWICA_DELETION_REGISTRY_PATH;
  if (p) return fileDeletionRegistry(p);
  const deploy = process.env.MAWICA_DEPLOY_ENV?.trim();
  if (deploy && deploy !== "local") return null; // staging/production: never the test-only temp-file registry, even with MAWICA_ENV=local
  if (process.env.NODE_ENV === "production" && process.env.MAWICA_ENV !== "local") return null;
  return fileDeletionRegistry(path.join(tmpdir(), "mawica-deletion-registry.jsonl"));
}
