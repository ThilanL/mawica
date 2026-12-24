// HW4-B2: HoloWish secure upload, against the real test database and the real route handlers (session mocked, storage = filesystem
// adapter in a temp dir, or a faulty wrapper around it). No Azure, no FFmpeg, no network.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { db } from "@/lib/db";
import { entitleWithPass, legacyStandardUpload } from "./helpers/holowish-fixtures";
import { HOLO_CONSENT } from "@/modules/holowish/consent";
import { HOLO_LIMITS } from "@/modules/holowish/limits";
import { HoloError, HoloStorageError } from "@/modules/holowish/errors";
import { filesystemHoloStore } from "@/modules/holowish/store-fs";
import type { HoloStore } from "@/modules/holowish/store";
import { quarantineKey, processingKey } from "@/modules/holowish/paths";
import { cancelUpload, completeUpload, initiateUpload, putChunk, uploadStatus } from "@/modules/holowish/upload";
import { purgeExpiredHoloMedia, reconcileOrphanBlobs, sweepHoloTombstones, HOLO_SECOND_PASS_DELAY_MS } from "@/modules/holowish/cleanup";
import { notifyPendingJobs } from "@/modules/holowish/notify";
import { removePersonalData } from "@/modules/account/deletion";
import { postgresMediaStore } from "@/modules/media/store";
import { publishOwnedCard } from "@/modules/wallet/publish";
import { MediaError } from "@/modules/media/validate";
import { claimNext, WORKER_POLICY } from "@/modules/holowish/worker/jobs";
import type { Prisma } from "@/generated/prisma/client";

const session = vi.hoisted(() => ({ user: null as null | { id: string; email: string; emailVerified: boolean } }));
vi.mock("@/modules/auth/session", () => ({ getRequestUser: async () => session.user, getSessionUser: async () => session.user }));
const storeRoot = mkdtempSync(path.join(tmpdir(), "holo-upload-test-"));
vi.hoisted(() => { process.env.MAWICA_HOLOWISH_UPLOADS = "on"; });
process.env.MAWICA_HOLOWISH_FS_ROOT = storeRoot;

import { POST as initiateRoute } from "@/app/api/holowish/uploads/route";
import { GET as statusRoute, DELETE as cancelRoute } from "@/app/api/holowish/uploads/[id]/route";
import { PUT as chunkRoute } from "@/app/api/holowish/uploads/[id]/chunks/[index]/route";
import { POST as completeRoute } from "@/app/api/holowish/uploads/[id]/complete/route";
import { POST as photoUploadRoute } from "@/app/api/media/route";
import { GET as photoGetRoute, DELETE as photoDeleteRoute } from "@/app/api/media/[id]/route";

const CHUNK = HOLO_LIMITS.chunkBytes;
const ORIGIN = "http://localhost:3000";
const users: string[] = [];
let ipN = 0;
const ip = () => `203.0.113.${(++ipN % 240) + 1}`;
const store: HoloStore = filesystemHoloStore(storeRoot);
const consent = { version: HOLO_CONSENT.version, accepted: true };
const key = () => randomUUID().replace(/-/g, "");

/** HW7: a HoloWish upload needs a paid entitlement, so test users hold one verified sandbox Premium pass unless `entitled: false`. */
async function mkUser(o: { entitled?: boolean } = {}) {
  const id = randomUUID();
  const u = { id, email: `${id}@holo.example.test`, emailVerified: true };
  await db.user.create({ data: { id, name: "", email: u.email, emailVerified: true } });
  users.push(id);
  if (o.entitled !== false) await entitleWithPass(u);
  return u;
}
type U = Awaited<ReturnType<typeof mkUser>>;

/** A plausible MP4 body: ISO-BMFF "ftyp" box first, random bytes after. */
function mp4(size: number): Buffer {
  const b = randomBytes(size);
  Buffer.from([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]).copy(b, 0);
  return b;
}
const chunkOf = (file: Buffer, i: number) => file.subarray(i * CHUNK, Math.min(file.length, (i + 1) * CHUNK));
const init = (u: U, byteSize: number, o: Partial<{ tier: string; contentType: string; key: string; consent: unknown }> = {}) =>
  initiateUpload(u, { tier: o.tier ?? "PREMIUM", contentType: o.contentType ?? "video/mp4", byteSize, consent: "consent" in o ? o.consent : consent }, { idempotencyKey: o.key ?? key(), ip: ip() });
const put = (u: U, id: string, i: number, data: Buffer, s: HoloStore = store) => putChunk(u, id, String(i), async () => data, s);
async function uploadAll(u: U, id: string, file: Buffer) {
  for (let i = 0; i * CHUNK < file.length; i++) await put(u, id, i, chunkOf(file, i));
}
const code = async (p: Promise<unknown>) => p.then(() => "OK", (e: unknown) => (e instanceof HoloError ? e.code : e instanceof MediaError ? e.code : `THROWN:${(e as Error).message}`));

/** Wraps the filesystem store and fails chosen operations. */
function faulty(fail: Partial<Record<keyof HoloStore, number>>): HoloStore {
  const left = { ...fail };
  const guard = <K extends keyof HoloStore>(k: K) => {
    if ((left[k] ?? 0) > 0) { left[k]!--; throw new HoloStorageError(String(k), 503); }
  };
  return {
    kind: "test",
    putBlock: async (...a) => { guard("putBlock"); return store.putBlock(...a); },
    readRange: async (...a) => { guard("readRange"); return store.readRange(...a); },
    commitBlocks: async (...a) => { guard("commitBlocks"); return store.commitBlocks(...a); },
    putObject: async (...a) => { guard("putObject"); return store.putObject(...a); },
    head: async (...a) => { guard("head"); return store.head(...a); },
    download: async (...a) => { guard("download"); return store.download(...a); },
    list: async (...a) => { guard("list"); return store.list(...a); },
    deletePrefix: async (...a) => { guard("deletePrefix"); return store.deletePrefix(...a); },
  };
}

beforeAll(async () => { await db.rateLimit.deleteMany(); });
beforeEach(async () => { await db.rateLimit.deleteMany(); session.user = null; process.env.MAWICA_HOLOWISH_UPLOADS = "on"; delete process.env.MAWICA_DEPLOY_ENV; });
afterEach(() => { process.env.MAWICA_HOLOWISH_UPLOADS = "on"; delete process.env.MAWICA_DEPLOY_ENV; });
afterAll(async () => {
  const media = (await db.cardMedia.findMany({ where: { ownerId: { in: users } }, select: { id: true } })).map((m) => m.id);
  await db.card.deleteMany({ where: { ownerId: { in: users } } });
  await db.user.deleteMany({ where: { id: { in: users } } });
  await db.holoMediaTombstone.deleteMany({ where: { mediaId: { in: media } } });
  await db.auditLog.deleteMany({ where: { action: { startsWith: "holowish." } } });
  await db.rateLimit.deleteMany();
  await db.$disconnect();
  rmSync(storeRoot, { recursive: true, force: true });
});

// ------------------------------------------------------------------ routes: gates, auth, ownership

describe("routes: gates, authentication and ownership", () => {
  const req = (url: string, init: RequestInit & { origin?: string | null } = {}) => {
    const h = new Headers(init.headers);
    if (init.origin !== null) h.set("origin", init.origin ?? ORIGIN);
    h.set("x-forwarded-for", `1.1.1.1, ${ip()}`);
    return new Request(`${ORIGIN}${url}`, { ...init, headers: h });
  };
  const initReq = (body: unknown, o: { key?: string | null; origin?: string | null } = {}) =>
    initiateRoute(req("/api/holowish/uploads", { method: "POST", origin: o.origin, body: JSON.stringify(body), headers: { "content-type": "application/json", ...(o.key === null ? {} : { "idempotency-key": o.key ?? key() }) } }));
  const p = <T extends Record<string, string>>(o: T) => ({ params: Promise.resolve(o) });

  it("uploads closed (unset, typo or production) answer 404 on initiate, chunk and complete; status and cancel stay available", async () => {
    const u = await mkUser(); session.user = u;
    const open = await init(u, 2048);
    for (const v of [undefined, "true", "ON"]) {
      if (v === undefined) delete process.env.MAWICA_HOLOWISH_UPLOADS; else process.env.MAWICA_HOLOWISH_UPLOADS = v;
      expect((await initReq({ tier: "PREMIUM", contentType: "video/mp4", byteSize: 2048, consent })).status).toBe(404);
      expect((await chunkRoute(req(`/api/holowish/uploads/${open.id}/chunks/0`, { method: "PUT", body: new Uint8Array(mp4(2048)), headers: { "content-type": "application/octet-stream" } }), p({ id: open.id, index: "0" }))).status).toBe(404);
      expect((await completeRoute(req(`/api/holowish/uploads/${open.id}/complete`, { method: "POST" }), p({ id: open.id }))).status).toBe(404);
    }
    process.env.MAWICA_HOLOWISH_UPLOADS = "on";
    process.env.MAWICA_DEPLOY_ENV = "production";
    expect((await initReq({ tier: "PREMIUM", contentType: "video/mp4", byteSize: 2048, consent })).status).toBe(404);
    expect((await statusRoute(req(`/api/holowish/uploads/${open.id}`), p({ id: open.id }))).status).toBe(200);
    expect((await cancelRoute(req(`/api/holowish/uploads/${open.id}`, { method: "DELETE" }), p({ id: open.id }))).status).toBe(204);
  });

  it("requires a session (401) and an exact same-origin Origin on mutations (403)", async () => {
    const body = { tier: "PREMIUM", contentType: "video/mp4", byteSize: 2048, consent };
    expect((await initReq(body)).status).toBe(401);
    const u = await mkUser(); session.user = u;
    expect((await initReq(body, { origin: null })).status).toBe(403);
    expect((await initReq(body, { origin: "https://evil.example" })).status).toBe(403);
    expect((await initReq(body, { key: null })).status).toBe(400);
    const ok = await initReq(body);
    expect(ok.status).toBe(201);
    expect(ok.headers.get("cache-control")).toBe("no-store");
    const v = await ok.json();
    expect(v).toMatchObject({ status: "UPLOADING", tier: "PREMIUM", chunkSize: CHUNK, chunkCount: 1, consentVersion: HOLO_CONSENT.version, attached: false });
  });

  it("another account gets 404 for status, chunks, completion and cancellation (no existence signal)", async () => {
    const owner = await mkUser(), other = await mkUser();
    const m = await init(owner, 2048);
    session.user = other;
    expect((await statusRoute(req(`/api/holowish/uploads/${m.id}`), p({ id: m.id }))).status).toBe(404);
    expect((await statusRoute(req(`/api/holowish/uploads/${randomUUID()}`), p({ id: randomUUID() }))).status).toBe(404);
    expect((await chunkRoute(req(`/api/holowish/uploads/${m.id}/chunks/0`, { method: "PUT", body: new Uint8Array(mp4(2048)), headers: { "content-type": "application/octet-stream" } }), p({ id: m.id, index: "0" }))).status).toBe(404);
    expect((await completeRoute(req(`/api/holowish/uploads/${m.id}/complete`, { method: "POST" }), p({ id: m.id }))).status).toBe(404);
    expect((await cancelRoute(req(`/api/holowish/uploads/${m.id}`, { method: "DELETE" }), p({ id: m.id }))).status).toBe(404);
    expect(await db.cardMedia.count({ where: { id: m.id } })).toBe(1);
  });

  it("chunk route reads exactly the expected length: wrong Content-Length, oversized and interrupted bodies are refused and nothing is recorded", async () => {
    const u = await mkUser(); session.user = u;
    const m = await init(u, 2048);
    const put = (body: BodyInit | Buffer, headers: Record<string, string> = {}) => chunkRoute(req(`/api/holowish/uploads/${m.id}/chunks/0`, { method: "PUT", body: Buffer.isBuffer(body) ? new Uint8Array(body) : body, headers: { "content-type": "application/octet-stream", ...headers }, duplex: "half" } as RequestInit), p({ id: m.id, index: "0" }));
    expect((await put(mp4(2048), { "content-type": "video/mp4" })).status).toBe(415);
    expect((await put(mp4(2047))).status).toBe(400);
    expect((await put(mp4(4096))).status).toBe(413);
    const interrupted = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(mp4(1000)); c.error(new Error("connection reset")); } });
    const r = await put(interrupted);
    expect(r.status).toBe(400);
    expect((await r.json()).code).toBe("CHUNK_LENGTH_MISMATCH");
    const endless = new ReadableStream<Uint8Array>({ pull(c) { c.enqueue(new Uint8Array(1024)); } });
    expect((await put(endless)).status).toBe(413);
    expect(await db.holoUploadChunk.count({ where: { mediaId: m.id } })).toBe(0);
    expect((await put(mp4(2048))).status).toBe(204);
  });

  it("the existing photo route still refuses video, even with HoloWish uploads open, and never serves or deletes HoloWish media", async () => {
    const u = await mkUser(); session.user = u;
    const r = await photoUploadRoute(req("/api/media", { method: "POST", body: new Uint8Array(mp4(4096)), headers: { "content-type": "video/mp4", cookie: "mawica.session_token=x.y" } }));
    expect(r.status).toBe(415);
    expect((await r.json()).code).toBe("VIDEO_UNAVAILABLE");
    const m = await init(u, 2048);
    expect((await photoGetRoute(req(`/api/media/${m.id}`, { headers: { cookie: "mawica.session_token=x.y" } }), p({ id: m.id }))).status).toBe(404);
    expect((await photoDeleteRoute(req(`/api/media/${m.id}`, { method: "DELETE" }), p({ id: m.id }))).status).toBe(404);
    expect(await db.cardMedia.count({ where: { id: m.id } })).toBe(1);
  });
});

// ------------------------------------------------------------------ initiation

describe("initiation: validation, consent, idempotency and quotas", () => {
  it("refuses missing or outdated consent, unsupported types and out-of-range sizes; client duration/dimensions are not accepted at all", async () => {
    const u = await mkUser();
    expect(await code(initiateUpload(u, { tier: "PREMIUM", contentType: "video/mp4", byteSize: 2048 }, { idempotencyKey: key(), ip: ip() }))).toBe("CONSENT_REQUIRED");
    expect(await code(init(u, 2048, { consent: null }))).toBe("CONSENT_REQUIRED");
    expect(await code(init(u, 2048, { consent: { version: HOLO_CONSENT.version, accepted: false } }))).toBe("CONSENT_REQUIRED");
    expect(await code(init(u, 2048, { consent: { version: "holowish-consent-old", accepted: true } }))).toBe("CONSENT_REQUIRED");
    expect(await code(init(u, 2048, { contentType: "video/x-msvideo" }))).toBe("UNSUPPORTED_TYPE");
    expect(await code(init(u, 2048, { contentType: "image/png" }))).toBe("UNSUPPORTED_TYPE");
    expect(await code(init(u, HOLO_LIMITS.maxUploadBytes + 1))).toBe("TOO_LARGE");
    expect(await code(init(u, 100))).toBe("TOO_SMALL");
    expect(await code(init(u, 2048, { tier: "ULTRA" }))).toBe("INVALID_REQUEST");
    expect(await code(initiateUpload(u, { tier: "PREMIUM", contentType: "video/mp4", byteSize: 2048, consent, durationMs: 1000 }, { idempotencyKey: key(), ip: ip() }))).toBe("INVALID_REQUEST");
    expect(await code(initiateUpload(u, { tier: "PREMIUM", contentType: "video/mp4", byteSize: 2048, consent }, { idempotencyKey: "short", ip: ip() }))).toBe("IDEMPOTENCY_KEY_REQUIRED");
    expect(await db.cardMedia.count({ where: { ownerId: u.id } })).toBe(0);
  });

  it("records consent version and server time, declared facts separately from (empty) verified facts, and an audit row", async () => {
    const u = await mkUser();
    const before = Date.now();
    const m = await init(u, HOLO_LIMITS.maxUploadBytes, { tier: "PREMIUM", contentType: "video/quicktime" });
    const row = await db.cardMedia.findUniqueOrThrow({ where: { id: m.id } });
    expect(row).toMatchObject({ kind: "HOLO_VIDEO", holoStatus: "UPLOADING", holoTier: "PREMIUM", declaredContentType: "video/quicktime", declaredByteSize: HOLO_LIMITS.maxUploadBytes, chunkCount: 13, consentVersion: HOLO_CONSENT.version, contentType: null, width: null, height: null, byteSize: null, sha256: null, durationMs: null, cardId: null });
    expect(row.consentAt!.getTime()).toBeGreaterThanOrEqual(before - 1000);
    expect(row.expiresAt!.getTime() - row.createdAt.getTime()).toBeCloseTo(24 * 3_600_000, -4);
    expect(await db.auditLog.count({ where: { action: "holowish.upload_initiated", actorId: u.id } })).toBe(1);
  });

  it("is idempotent: same key and body replays the same upload without spending quota; same key with another body is refused", async () => {
    const u = await mkUser();
    const k = key();
    const a = await init(u, 5000, { key: k });
    const b = await init(u, 5000, { key: k });
    expect(b.id).toBe(a.id);
    expect(b.replay).toBe(true);
    expect(await code(init(u, 6000, { key: k }))).toBe("IDEMPOTENCY_KEY_REUSED");
    const racing = await Promise.all(Array.from({ length: 5 }, () => init(u, 7000, { key: "race-key-0123456789" })));
    expect(new Set(racing.map((r) => r.id)).size).toBe(1);
    expect(await db.cardMedia.count({ where: { ownerId: u.id } })).toBe(2);
  });

  it("the per-account pending limit holds under concurrent requests (advisory lock), and frees up after a cancel", async () => {
    const u = await mkUser();
    const results = await Promise.all(Array.from({ length: 6 }, () => code(init(u, 2048))));
    expect(results.filter((r) => r === "OK")).toHaveLength(HOLO_LIMITS.maxPendingPerUser);
    expect(results.filter((r) => r === "TOO_MANY_PENDING")).toHaveLength(6 - HOLO_LIMITS.maxPendingPerUser);
    expect(await db.cardMedia.count({ where: { ownerId: u.id } })).toBe(HOLO_LIMITS.maxPendingPerUser);
    const first = await db.cardMedia.findFirstOrThrow({ where: { ownerId: u.id } });
    await cancelUpload(u, first.id);
    expect(await code(init(u, 2048))).toBe("OK");
  });

  it("hourly per-account quota counts started uploads (cancelling does not refund) and answers Retry-After", async () => {
    const u = await mkUser();
    for (let i = 0; i < HOLO_LIMITS.maxInitiationsPerHour; i++) { const m = await init(u, 2048); await cancelUpload(u, m.id); }
    const e = (await init(u, 2048).catch((x) => x)) as HoloError;
    expect(e.code).toBe("RATE_LIMITED");
    expect(e.status).toBe(429);
    expect(e.retryAfterSeconds).toBeGreaterThan(0);
  });

  it("per-IP and global windows are exact under concurrent requests from many accounts", async () => {
    const accounts = await Promise.all(Array.from({ length: 24 }, () => mkUser()));
    const sharedIp = "198.51.100.77";
    const r = await Promise.all(accounts.map((a) => initiateUpload(a, { tier: "PREMIUM", contentType: "video/mp4", byteSize: 2048, consent }, { idempotencyKey: key(), ip: sharedIp }).then(() => "OK", (e: HoloError) => e.code)));
    expect(r.filter((x) => x === "OK")).toHaveLength(HOLO_LIMITS.maxInitiationsPerIpPerDay);
    expect(r.filter((x) => x === "RATE_LIMITED")).toHaveLength(24 - HOLO_LIMITS.maxInitiationsPerIpPerDay);
    expect(await db.cardMedia.count({ where: { ownerId: { in: accounts.map((a) => a.id) } } })).toBe(HOLO_LIMITS.maxInitiationsPerIpPerDay);
  });

  it("suspended accounts cannot start uploads", async () => {
    const u = await mkUser();
    await db.accountSuspension.create({ data: { userId: u.id, reason: "test", suspendedBy: "test", suspendedAt: new Date() } });
    expect(await code(init(u, 2048))).toBe("ACCOUNT_SUSPENDED");
  });
});

// ------------------------------------------------------------------ chunks and completion

describe("chunks: strict numbering, exact lengths, idempotent retries", () => {
  it("full flow: out-of-order chunks, missing-chunk refusal, completion commits exactly the declared bytes to quarantine and creates one job", async () => {
    const u = await mkUser();
    const file = mp4(2 * CHUNK + 12345);
    const m = await init(u, file.length);
    expect(m.chunkCount).toBe(3);
    await put(u, m.id, 2, chunkOf(file, 2));
    await put(u, m.id, 0, chunkOf(file, 0));
    expect((await uploadStatus(u, m.id)).receivedChunks).toEqual([0, 2]);
    const inc = (await completeUpload(u, m.id, store).catch((e) => e)) as HoloError;
    expect(inc.code).toBe("UPLOAD_INCOMPLETE");
    expect(inc.details).toEqual({ missing: [1] });
    await put(u, m.id, 1, chunkOf(file, 1));
    const done = await completeUpload(u, m.id, store);
    expect(done).toMatchObject({ status: "QUARANTINED", replay: false });
    const row = await db.cardMedia.findUniqueOrThrow({ where: { id: m.id } });
    const head = await store.head("quarantine", quarantineKey(m.id, row.uploadGeneration!));
    expect(head).toEqual({ size: file.length, metadata: { mediaid: m.id, generation: row.uploadGeneration } });
    const job = await db.holoProcessingJob.findUniqueOrThrow({ where: { mediaId: m.id } });
    expect(job).toMatchObject({ generation: row.uploadGeneration, attemptId: null, notifiedAt: null, attemptCount: 0 });
    expect(row.contentType).toBeNull(); // nothing verified yet: that is the worker's job
  });

  it("identical retries are accepted, different bytes for a recorded index are refused, out-of-range and malformed indices are refused", async () => {
    const u = await mkUser();
    const file = mp4(CHUNK + 10);
    const m = await init(u, file.length);
    expect((await put(u, m.id, 0, chunkOf(file, 0))).replay).toBe(false);
    expect((await put(u, m.id, 0, chunkOf(file, 0))).replay).toBe(true);
    const other = Buffer.from(chunkOf(file, 0)); other[100] ^= 0xff;
    expect(await code(put(u, m.id, 0, other))).toBe("CHUNK_CONFLICT");
    expect(await code(put(u, m.id, 2, Buffer.alloc(10)))).toBe("CHUNK_OUT_OF_RANGE");
    for (const bad of ["-1", "01", "1.0", "abc", "99999"]) expect(await code(putChunk(u, m.id, bad, async () => Buffer.alloc(10), store))).toBe("CHUNK_OUT_OF_RANGE");
    expect(await code(put(u, m.id, 1, Buffer.alloc(9)))).toBe("CHUNK_LENGTH_MISMATCH");
    const racing = Buffer.from(chunkOf(file, 1));
    const alt = Buffer.from(racing); alt[0] ^= 1;
    const res = await Promise.all([code(put(u, m.id, 1, racing)), code(put(u, m.id, 1, alt))]);
    expect(res.sort()).toEqual(["CHUNK_CONFLICT", "OK"]);
    const recorded = await db.holoUploadChunk.findUniqueOrThrow({ where: { mediaId_index: { mediaId: m.id, index: 1 } } });
    await completeUpload(u, m.id, store);
    // The committed blob holds exactly the bytes whose hash the database recorded (block ids embed the hash).
    const row = await db.cardMedia.findUniqueOrThrow({ where: { id: m.id } });
    const { readFile } = await import("node:fs/promises");
    const committed = await readFile(path.join(storeRoot, "quarantine", quarantineKey(m.id, row.uploadGeneration!)));
    const { createHash } = await import("node:crypto");
    expect(createHash("sha256").update(committed.subarray(CHUNK)).digest("hex")).toBe(recorded.sha256);
  });

  it("the first chunk must match the declared container family (cheap pre-filter; the worker is authoritative)", async () => {
    const u = await mkUser();
    const m = await init(u, 2048, { contentType: "video/webm" });
    expect(await code(put(u, m.id, 0, mp4(2048)))).toBe("TYPE_MISMATCH");
    const webm = randomBytes(2048); Buffer.from([0x1a, 0x45, 0xdf, 0xa3]).copy(webm);
    expect(await code(put(u, m.id, 0, webm))).toBe("OK");
    const m2 = await init(u, 2048);
    expect(await code(put(u, m2.id, 0, Buffer.from("<html><script>x</script>".padEnd(2048, " "))))).toBe("TYPE_MISMATCH");
  });

  it("no writes after completion or cancellation; expired uploads are closed", async () => {
    const u = await mkUser();
    const file = mp4(3000);
    const m = await init(u, file.length);
    await put(u, m.id, 0, file);
    await completeUpload(u, m.id, store);
    expect(await code(put(u, m.id, 0, file))).toBe("UPLOAD_CLOSED");
    const m2 = await init(u, 3000);
    await cancelUpload(u, m2.id);
    expect(await code(put(u, m2.id, 0, file))).toBe("NOT_FOUND");
    const m3 = await init(u, 3000);
    await db.$executeRaw`UPDATE "CardMedia" SET "expiresAt" = now() - interval '1 minute' WHERE id = ${m3.id}::uuid`;
    expect(await code(put(u, m3.id, 0, file))).toBe("UPLOAD_CLOSED");
  });

  it("a storage failure while staging a block records nothing (503, retryable); a retry then succeeds", async () => {
    const u = await mkUser();
    const file = mp4(3000);
    const m = await init(u, file.length);
    expect(await code(put(u, m.id, 0, file, faulty({ putBlock: 1 })))).toBe("STORAGE_UNAVAILABLE");
    expect(await db.holoUploadChunk.count({ where: { mediaId: m.id } })).toBe(0);
    expect(await code(put(u, m.id, 0, file))).toBe("OK");
  });
});

describe("completion: idempotency, races and storage failures", () => {
  it("concurrent completions all answer with the same state and create exactly one job; a later retry replays", async () => {
    const u = await mkUser();
    const file = mp4(CHUNK + 1);
    const m = await init(u, file.length);
    await uploadAll(u, m.id, file);
    const all = await Promise.all(Array.from({ length: 5 }, () => completeUpload(u, m.id, store)));
    expect(all.every((r) => r.status === "QUARANTINED")).toBe(true);
    expect(all.filter((r) => !r.replay)).toHaveLength(1);
    expect(await db.holoProcessingJob.count({ where: { mediaId: m.id } })).toBe(1);
    expect((await completeUpload(u, m.id, store)).replay).toBe(true);
    expect(await db.auditLog.count({ where: { action: "holowish.upload_completed", actorId: u.id } })).toBe(1);
  });

  it("a failed block-list commit leaves the upload UPLOADING with no job; the retry completes", async () => {
    const u = await mkUser();
    const file = mp4(3000);
    const m = await init(u, file.length);
    await uploadAll(u, m.id, file);
    expect(await code(completeUpload(u, m.id, faulty({ commitBlocks: 1 })))).toBe("STORAGE_UNAVAILABLE");
    expect((await db.cardMedia.findUniqueOrThrow({ where: { id: m.id } })).holoStatus).toBe("UPLOADING");
    expect(await db.holoProcessingJob.count({ where: { mediaId: m.id } })).toBe(0);
    expect((await completeUpload(u, m.id, store)).status).toBe("QUARANTINED");
  });

  it("blob committed but database commit lost: the retry verifies the existing blob (size + generation) and completes; a foreign blob is refused", async () => {
    const u = await mkUser();
    const file = mp4(3000);
    const m = await init(u, file.length);
    await uploadAll(u, m.id, file);
    const row = await db.cardMedia.findUniqueOrThrow({ where: { id: m.id }, include: { holoChunks: true } });
    const k = quarantineKey(m.id, row.uploadGeneration!);
    expect(await store.commitBlocks("quarantine", k, row.holoChunks.map((c) => c.blockId), { contentType: "video/mp4", metadata: { mediaid: m.id, generation: row.uploadGeneration! } })).toBe("created");
    expect((await completeUpload(u, m.id, store)).status).toBe("QUARANTINED");

    const m2 = await init(u, file.length);
    await uploadAll(u, m2.id, file);
    const r2 = await db.cardMedia.findUniqueOrThrow({ where: { id: m2.id } });
    await store.putObject("quarantine", quarantineKey(m2.id, r2.uploadGeneration!), Buffer.alloc(3000), { contentType: "video/mp4", metadata: { mediaid: m2.id, generation: randomUUID() } });
    expect(await code(completeUpload(u, m2.id, store))).toBe("STORAGE_UNAVAILABLE");
    expect((await db.cardMedia.findUniqueOrThrow({ where: { id: m2.id } })).holoStatus).toBe("UPLOADING");
  });

  it("simultaneous completion and cancellation end consistently: either cancelled (no job, tombstone) or completed then cancelled", async () => {
    for (let round = 0; round < 4; round++) {
      const u = await mkUser();
      const file = mp4(3000);
      const m = await init(u, file.length);
      await uploadAll(u, m.id, file);
      const [c, d] = await Promise.all([code(completeUpload(u, m.id, store)), code(cancelUpload(u, m.id))]);
      expect(d).toBe("OK"); // cancel always wins eventually: it waits for the row lock
      expect(["OK", "NOT_FOUND"]).toContain(c);
      expect(await db.cardMedia.count({ where: { id: m.id } })).toBe(0);
      expect(await db.holoProcessingJob.count({ where: { mediaId: m.id } })).toBe(0);
      expect(await db.holoMediaTombstone.count({ where: { mediaId: m.id, reason: "owner_cancelled" } })).toBe(1);
    }
  });

  it("queue notification is an outbox: unconfirmed jobs are re-sent; nothing is sent while processing is closed", async () => {
    const u = await mkUser();
    const file = mp4(3000);
    const m = await init(u, file.length);
    await uploadAll(u, m.id, file);
    const sent: string[] = [];
    let failNext = true;
    const notifier = { notify: async (id: string) => { if (failNext) { failNext = false; throw new Error("queue down"); } sent.push(id); } };
    process.env.MAWICA_HOLOWISH_PROCESSING = "on";
    try {
      await completeUpload(u, m.id, store, { notifier });
      expect((await db.holoProcessingJob.findUniqueOrThrow({ where: { mediaId: m.id } })).notifiedAt).toBeNull();
      const later = new Date(Date.now() + 60_000);
      const r = await notifyPendingJobs(notifier, { now: later });
      expect(r.sent).toBeGreaterThanOrEqual(1);
      expect(sent).toContain(m.id);
      expect((await db.holoProcessingJob.findUniqueOrThrow({ where: { mediaId: m.id } })).notifiedAt).not.toBeNull();
      delete process.env.MAWICA_HOLOWISH_PROCESSING;
      expect(await notifyPendingJobs(notifier, { now: later })).toEqual({ sent: 0, failed: 0 });
    } finally {
      delete process.env.MAWICA_HOLOWISH_PROCESSING;
    }
  });
});

// ------------------------------------------------------------------ cancellation, deletion and retention

describe("cancellation, durable deletion and retention", () => {
  it("cancel revokes access at once, records a tombstone, and the sweep deletes blobs in two passes (catching late writes)", async () => {
    const u = await mkUser();
    const file = mp4(3000);
    const m = await init(u, file.length);
    await uploadAll(u, m.id, file);
    await completeUpload(u, m.id, store);
    const gen = (await db.cardMedia.findUniqueOrThrow({ where: { id: m.id } })).uploadGeneration!;
    await cancelUpload(u, m.id);
    expect(await code(uploadStatus(u, m.id))).toBe("NOT_FOUND");
    expect(await db.auditLog.count({ where: { action: "holowish.upload_cancelled", actorId: u.id } })).toBe(1);
    const t0 = new Date();
    const first = await sweepHoloTombstones(store, { now: t0, mediaId: m.id });
    expect(first).toEqual({ processed: 1, completed: 0, failed: 0 });
    expect(await store.head("quarantine", quarantineKey(m.id, gen))).toBeNull();
    // A stale worker writes after the first pass...
    await store.putObject("processing", processingKey(m.id, randomUUID(), "late.bin"), Buffer.from("x"), { contentType: "application/octet-stream", metadata: {} });
    expect(await sweepHoloTombstones(store, { now: new Date(t0.getTime() + 60_000), mediaId: m.id })).toEqual({ processed: 0, completed: 0, failed: 0 }); // not due yet
    const second = await sweepHoloTombstones(store, { now: new Date(t0.getTime() + HOLO_SECOND_PASS_DELAY_MS + 1000), mediaId: m.id });
    expect(second).toEqual({ processed: 1, completed: 1, failed: 0 });
    expect(await store.list("processing", `${m.id}/`)).toEqual([]);
    expect((await db.holoMediaTombstone.findUniqueOrThrow({ where: { mediaId: m.id } })).completedAt).not.toBeNull();
  });

  it("storage failures during the sweep are retried with backoff and recorded, never lost", async () => {
    const u = await mkUser();
    const m = await init(u, 3000);
    await put(u, m.id, 0, mp4(3000));
    await cancelUpload(u, m.id);
    const t0 = new Date();
    expect(await sweepHoloTombstones(faulty({ deletePrefix: 1 }), { now: t0, mediaId: m.id })).toMatchObject({ failed: 1 });
    const t = await db.holoMediaTombstone.findUniqueOrThrow({ where: { mediaId: m.id } });
    expect(t).toMatchObject({ attempts: 1, passes: 0, lastErrorCode: "STORAGE_503", completedAt: null });
    expect(t.nextAttemptAt.getTime()).toBeGreaterThan(t0.getTime());
    const t1 = new Date(t.nextAttemptAt.getTime() + 1);
    expect(await sweepHoloTombstones(store, { now: t1, mediaId: m.id })).toMatchObject({ processed: 1, failed: 0 });
    expect(await sweepHoloTombstones(store, { now: new Date(t1.getTime() + HOLO_SECOND_PASS_DELAY_MS + 1), mediaId: m.id })).toMatchObject({ completed: 1 });
  });

  it("expired unattached uploads are purged with an 'expired' tombstone; live ones are kept", async () => {
    const u = await mkUser();
    const old = await init(u, 3000);
    const fresh = await init(u, 3000);
    await db.$executeRaw`UPDATE "CardMedia" SET "expiresAt" = now() - interval '1 minute' WHERE id = ${old.id}::uuid`;
    expect(await purgeExpiredHoloMedia(new Date())).toBeGreaterThanOrEqual(1);
    expect(await db.cardMedia.count({ where: { id: old.id } })).toBe(0);
    expect(await db.cardMedia.count({ where: { id: fresh.id } })).toBe(1);
    expect((await db.holoMediaTombstone.findUniqueOrThrow({ where: { mediaId: old.id } })).reason).toBe("expired");
  });

  it("reconciler deletes blobs whose media row is gone after the grace period, and keeps live media and recent orphans", async () => {
    const u = await mkUser();
    const live = await init(u, 3000);
    await put(u, live.id, 0, mp4(3000));
    await completeUpload(u, live.id, store);
    const orphan = randomUUID();
    await store.putObject("published", processingKey(orphan, randomUUID(), "holo.mp4"), Buffer.from("o"), { contentType: "video/mp4", metadata: {} });
    const keepRecent = await reconcileOrphanBlobs(store, { graceMs: 60 * 60_000 });
    expect(keepRecent.orphanMediaDeleted).toBe(0);
    const r = await reconcileOrphanBlobs(store, { now: new Date(Date.now() + 7 * 3_600_000) });
    expect(r.orphanMediaDeleted).toBeGreaterThanOrEqual(1);
    expect(await store.list("published", `${orphan}/`)).toEqual([]);
    const gen = (await db.cardMedia.findUniqueOrThrow({ where: { id: live.id } })).uploadGeneration!;
    expect(await store.head("quarantine", quarantineKey(live.id, gen))).not.toBeNull();
  });

  it("account deletion (removePersonalData) and a direct account cascade both leave tombstones for every HoloWish item", async () => {
    const a = await mkUser();
    const m1 = await init(a, 3000);
    await put(a, m1.id, 0, mp4(3000));
    await db.$transaction((tx) => removePersonalData(tx, a.id, new Date(), postgresMediaStore));
    expect(await db.cardMedia.count({ where: { id: m1.id } })).toBe(0);
    expect(await db.holoMediaTombstone.count({ where: { mediaId: m1.id } })).toBe(1);

    const b = await mkUser();
    const m2 = await init(b, 3000);
    await db.user.delete({ where: { id: b.id } });
    expect(await db.holoMediaTombstone.count({ where: { mediaId: m2.id } })).toBe(1);
  });
});

// ------------------------------------------------------------------ database invariants and photo compatibility

describe("database invariants (migration 20261221090000_holowish_media)", () => {
  // Prisma surfaces trigger (23001 restrict_violation) and CHECK (23514) refusals with the PostgreSQL code in meta.
  const raw = (p: Promise<unknown>) => p.then(() => "OK", (e: Error & { meta?: unknown }) => {
    const all = `${e.message} ${JSON.stringify(e.meta ?? {})}`;
    return /"originalCode":"(23001|23514)"|\b(23001|23514)\b|violates check constraint/.test(all) ? "REFUSED" : `OTHER:${all.slice(-200)}`;
  });
  const holo = async (u: U) => (await init(u, CHUNK + 100)).id;

  it("photo rows keep exactly the old rules and cannot carry HoloWish columns", async () => {
    const u = await mkUser();
    const base = { ownerId: u.id, contentType: "image/webp", width: 100, height: 100, byteSize: 1000, sha256: "a".repeat(64) };
    expect(await raw(db.cardMedia.create({ data: base }))).toBe("OK");
    expect(await raw(db.cardMedia.create({ data: { ...base, contentType: "image/png" } }))).toBe("REFUSED");
    expect(await raw(db.cardMedia.create({ data: { ...base, byteSize: 614401 } }))).toBe("REFUSED");
    expect(await raw(db.cardMedia.create({ data: { ...base, width: 8 } }))).toBe("REFUSED");
    expect(await raw(db.cardMedia.create({ data: { ...base, width: null } }))).toBe("REFUSED");
    expect(await raw(db.cardMedia.create({ data: { ...base, sha256: null } }))).toBe("REFUSED");
    expect(await raw(db.cardMedia.create({ data: { ...base, sha256: "XYZ" } }))).toBe("REFUSED");
    expect(await raw(db.cardMedia.create({ data: { ...base, holoStatus: "UPLOADING" } }))).toBe("REFUSED");
    const p = await db.cardMedia.findFirstOrThrow({ where: { ownerId: u.id, kind: "IMAGE" } });
    expect(await raw(db.cardMedia.update({ where: { id: p.id }, data: { kind: "HOLO_VIDEO" } }))).toBe("REFUSED");
  });

  it("HoloWish rows start UPLOADING, unattached, with declared facts in range; upload facts and consent are immutable", async () => {
    const u = await mkUser();
    const id = await holo(u);
    expect(await raw(db.cardMedia.update({ where: { id }, data: { declaredByteSize: 2048 } }))).toBe("REFUSED");
    expect(await raw(db.cardMedia.update({ where: { id }, data: { consentVersion: "other" } }))).toBe("REFUSED");
    expect(await raw(db.cardMedia.update({ where: { id }, data: { holoTier: "STANDARD" } }))).toBe("REFUSED"); // HW7: uploads are PREMIUM now; still immutable
    expect(await raw(db.cardMedia.update({ where: { id }, data: { ownerId: (await mkUser()).id } }))).toBe("REFUSED");
    const base = { ownerId: u.id, kind: "HOLO_VIDEO" as const, holoTier: "STANDARD" as const, uploadGeneration: randomUUID(), initKey: key(), initRequestHash: "b".repeat(64), declaredContentType: "video/mp4", declaredByteSize: 2048, chunkCount: 1, consentVersion: "v1", consentAt: new Date(), statusChangedAt: new Date(), expiresAt: new Date(Date.now() + 1e6) };
    expect(await raw(db.cardMedia.create({ data: { ...base, holoStatus: "QUARANTINED", uploadCompletedAt: new Date() } }))).toBe("REFUSED");
    expect(await raw(db.cardMedia.create({ data: { ...base, holoStatus: "UPLOADING", declaredByteSize: 60 * 1024 * 1024, chunkCount: 15 } }))).toBe("REFUSED");
    expect(await raw(db.cardMedia.create({ data: { ...base, holoStatus: "UPLOADING", chunkCount: 2 } }))).toBe("REFUSED");
    expect(await raw(db.cardMedia.create({ data: { ...base, holoStatus: "UPLOADING", declaredContentType: "text/html" } }))).toBe("REFUSED");
    expect(await raw(db.cardMedia.create({ data: { ...base, holoStatus: "UPLOADING", consentAt: null } }))).toBe("REFUSED");
    expect(await raw(db.cardMedia.create({ data: { ...base, holoStatus: "UPLOADING", contentType: "video/mp4" } }))).toBe("REFUSED");
  });

  it("chunks: exact length per index, range-checked, immutable, refused unless UPLOADING; completion requires every chunk", async () => {
    const u = await mkUser();
    const id = await holo(u);
    const ins = (index: number, len: number) => db.$executeRaw`INSERT INTO "HoloUploadChunk" ("mediaId", index, "byteLength", sha256, "blockId") VALUES (${id}::uuid, ${index}, ${len}, ${"c".repeat(64)}, ${"QUFBQQ=="})`;
    expect(await raw(ins(0, 100))).toBe("REFUSED");
    expect(await raw(ins(1, CHUNK))).toBe("REFUSED");
    expect(await raw(ins(2, 100))).toBe("REFUSED");
    expect(await raw(db.cardMedia.update({ where: { id }, data: { holoStatus: "QUARANTINED", uploadCompletedAt: new Date() } }))).toBe("REFUSED");
    expect(await raw(ins(0, CHUNK))).toBe("OK");
    expect(await raw(db.cardMedia.update({ where: { id }, data: { holoStatus: "QUARANTINED", uploadCompletedAt: new Date() } }))).toBe("REFUSED");
    expect(await raw(ins(1, 100))).toBe("OK");
    expect(await raw(db.$executeRaw`UPDATE "HoloUploadChunk" SET "byteLength" = 99 WHERE "mediaId" = ${id}::uuid AND index = 1`)).toBe("REFUSED");
    expect(await raw(db.$executeRaw`INSERT INTO "HoloProcessingJob" ("mediaId", generation, "updatedAt") SELECT id, "uploadGeneration", now() FROM "CardMedia" WHERE id = ${id}::uuid`)).toBe("REFUSED");
    expect(await raw(db.cardMedia.update({ where: { id }, data: { holoStatus: "READY" } }))).toBe("REFUSED");
    expect(await raw(db.cardMedia.update({ where: { id }, data: { holoStatus: "QUARANTINED", uploadCompletedAt: new Date() } }))).toBe("OK");
    expect(await raw(ins(1, 100))).toBe("REFUSED");
  });

  it("READY needs verified metadata, renditions and a tier-bounded duration; READY is immutable; only READY media can be attached", async () => {
    const u = await mkUser();
    // Since HW4-B3 every processing transition needs the current worker fence and READY needs the RENDERED stage (HW4-B4), so these
    // CHECK-constraint cases run as a fenced worker on a job that has been driven through the stages.
    const mk = async (tier: "STANDARD" | "PREMIUM", stage: "PROCESSING" | "RENDERED" = "RENDERED") => {
      const u = await mkUser(); // one item per account: the pending limit is 2
      const file = mp4(3000);
      // HW7: Standard can no longer be uploaded; legacy (pre-HW7) Standard media is seeded, then driven through the real pipeline.
      const m = tier === "STANDARD" ? await legacyStandardUpload(u, { byteSize: file.length }) : await init(u, file.length, { tier });
      await put(u, m.id, 0, file);
      await completeUpload(u, m.id, store);
      const c = await claimNext(`test-${m.id.slice(0, 8)}`, WORKER_POLICY, { mediaId: m.id });
      if (c?.kind !== "claimed") throw new Error("claim failed");
      const asWorker = <T,>(q: (tx: Prisma.TransactionClient) => Promise<T>) => db.$transaction(async (tx) => { await tx.$queryRaw`SELECT set_config('mawica.holo_fence', ${c.job.fence.toString()}, true)`; return q(tx); });
      if (stage === "RENDERED") {
        await asWorker((tx) => tx.$executeRaw`UPDATE "HoloProcessingJob" SET stage = 'NORMALISED', intermediate = '{"attemptId":"x"}'::jsonb, "stageCompletedAt" = now() WHERE "mediaId" = ${m.id}::uuid`);
        await asWorker((tx) => tx.$executeRaw`UPDATE "HoloProcessingJob" SET stage = 'RENDERED' WHERE "mediaId" = ${m.id}::uuid`);
      }
      return { id: m.id, attemptId: c.job.attemptId, update: (data: Prisma.CardMediaUpdateInput) => asWorker((tx) => tx.cardMedia.update({ where: { id: m.id }, data })) };
    };
    // Since HW4-B4 (migration 20261223090000) READY must also record the rendering attempt and renditions of this media and attempt.
    const keyed = (m: { id: string; attemptId: string }, name: string, bytes: number) => ({ key: `${m.id}/${m.attemptId}/${name}`, sha256: "d".repeat(64), bytes });
    const verified = (m: { id: string; attemptId: string }, durationMs: number) => ({
      holoStatus: "READY" as const, contentType: "video/mp4", width: 540, height: 1920, byteSize: 9_000_000, sha256: "d".repeat(64), durationMs, publishedAttemptId: m.attemptId,
      renditions: { format: "mawica.holo.v1", holo: keyed(m, "holo.mp4", 9_000_000), holoLight: keyed(m, "holo-light.mp4", 1_000), flat: keyed(m, "flat.mp4", 1_000), poster: keyed(m, "poster.webp", 1_000) },
    });
    const s = await mk("STANDARD");
    expect(await raw(db.cardMedia.update({ where: { id: s.id }, data: verified(s, 15_000) }))).toBe("REFUSED"); // no fence
    expect(await raw(s.update({ ...verified(s, 15_001) }))).toBe("REFUSED");
    expect(await raw(s.update({ ...verified(s, 10_000), renditions: { holo: {} } }))).toBe("REFUSED");
    expect(await raw(s.update({ ...verified(s, 10_000), contentType: "video/webm" }))).toBe("REFUSED");
    expect(await raw(s.update({ ...verified(s, 10_000), renditions: { holo: {}, holoLight: {}, flat: {}, poster: {} } }))).toBe("REFUSED"); // the B2-era shape
    expect(await raw(s.update({ ...verified(s, 10_000), publishedAttemptId: randomUUID() }))).toBe("REFUSED"); // not the rendering attempt
    expect(await raw(s.update(verified(s, 15_000)))).toBe("OK");
    expect(await raw(s.update({ durationMs: 1 }))).toBe("REFUSED");
    expect(await raw(s.update({ holoStatus: "FAILED", failureCode: "X_Y" }))).toBe("REFUSED");
    const p = await mk("PREMIUM");
    expect(await raw(p.update(verified(p, 30_000)))).toBe("OK");
    expect(await raw(p.update({ holoStatus: "FAILED" }))).toBe("REFUSED");
    const n = await mk("STANDARD", "PROCESSING");
    expect(await raw(n.update(verified(n, 10_000)))).toBe("REFUSED"); // fenced, but the RENDERED stage was never reached
    const f = await mk("STANDARD", "PROCESSING");
    expect(await raw(f.update({ holoStatus: "FAILED" }))).toBe("REFUSED"); // needs a failure code
    expect(await raw(f.update({ holoStatus: "FAILED", failureCode: "UNSUPPORTED_CODEC" }))).toBe("OK");
    // Attachment: a non-READY row can never be attached, even by direct SQL.
    const card = await db.card.create({ data: { slug: randomUUID().replace(/-/g, "").slice(0, 12).replace(/[01ilo]/g, "a"), templateKey: "birthday", recipientName: "x", senderName: "y", message: "z", ownerId: u.id } });
    const up = await holo(u);
    expect(await raw(db.cardMedia.update({ where: { id: up }, data: { cardId: card.id } }))).toBe("REFUSED");
  });

  it("publishing cannot claim HoloWish media through the existing photo path (HoloWish publishing is off in this phase)", async () => {
    const u = await mkUser();
    const id = await holo(u);
    const e = await publishOwnedCard({ templateKey: "lumis-wish-cinema" as never, recipientName: "A", senderName: "B", message: "C", musicTrackId: "none" as never, mediaId: id }, u, { idempotencyKey: key() }).catch((x) => x);
    expect(e).toBeInstanceOf(MediaError);
    expect((e as MediaError).code).toBe("NOT_AVAILABLE");
    expect((await db.cardMedia.findUniqueOrThrow({ where: { id } })).cardId).toBeNull();
  });
});
