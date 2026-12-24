import "server-only";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { Prisma } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { isSuspendedUser } from "@/modules/account/suspension";
import { hashFor } from "@/modules/security/client-hash";
import { hit } from "@/modules/security/rate-limit";
import { HOLO_CONSENT, isCurrentConsent } from "./consent";
import { HOLOWISH_ENTITLEMENT_MESSAGE } from "./copy";
import { holoWishEligibility } from "./entitlement";
import { HoloError, HoloStorageError } from "./errors";
import { holowishProcessingOpen } from "./flags";
import { chunkCountFor, expectedChunkLength, HOLO_LIMITS, type HoloContentType, type HoloTier } from "./limits";
import { verifyManifest, type RenditionName } from "./manifest";
import { notifyJob, type HoloJobNotifier } from "./notify";
import { quarantineKey, UUID_RE } from "./paths";
import { recordPilotUpload } from "./pilot";
import type { HoloStore } from "./store";

/**
 * HoloWish secure upload (HW4-B2). Nothing here trusts the client about the media: the declared type and size only bound and account the
 * upload; duration, dimensions, codec and container are measured by the isolated worker (HW4-B3). No FFmpeg, no AI and no media decoding
 * ever runs in the web process.
 *
 * Ordering rules (storage is never part of a database transaction's rollback):
 *  - initiate: database only (row UPLOADING, consent recorded). No storage is touched.
 *  - chunk:    store the block FIRST, then record it. A crash in between leaves an uncommitted block that is never referenced (Azure discards
 *              it after a week; deleting the media prefix removes it sooner). A recorded chunk always has its block.
 *  - complete: under the media row lock, commit the recorded block list create-only, then mark QUARANTINED and create the job in the same
 *              transaction. A crash after the blob commit but before the database commit is repaired by retrying complete: the commit
 *              answers "exists" and the blob is verified (size + generation) before the row moves on.
 *  - cancel:   delete the row under the same lock; a trigger writes a durable tombstone in that transaction; blobs are deleted afterwards
 *              by the retry-safe sweep (cleanup.ts).
 */

export type HoloUser = { id: string };
export const HOLO_IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_-]{16,64}$/;

export type UploadView = {
  id: string;
  status: string;
  tier: HoloTier;
  declaredContentType: string;
  declaredByteSize: number;
  chunkSize: number;
  chunkCount: number;
  receivedChunks: number[];
  expiresAt: string;
  consentVersion: string;
  failureCode: string | null;
  durationMs: number | null;
  attached: boolean;
  /**
   * What is happening now, for the creator's progress display (HW4-B5). Derived from server state only, never a percentage:
   * uploading -> queued (waiting for the worker) -> checking (verifying and normalising the video) -> creating (person matting and
   * hologram renditions) -> finishing (recording the verified result) -> ready | failed | rejected.
   */
  stage: UploadStage;
  /** READY, unattached media whose verified manifest checks out: same-origin preview URLs (owner-only, authorised per request). */
  preview: UploadPreview | null;
};
export type UploadStage = "uploading" | "queued" | "checking" | "creating" | "finishing" | "ready" | "failed" | "rejected";
export type UploadPreview = { poster: string; flat: string; holo: string; holoLight: string; width: number; height: number };

function stageOf(status: string, jobStage: string | null | undefined): UploadStage {
  switch (status) {
    case "UPLOADING": return "uploading";
    case "QUARANTINED": return "queued";
    case "PROCESSING": return jobStage === "NORMALISED" ? "creating" : jobStage === "RENDERED" ? "finishing" : "checking";
    case "READY": return "ready";
    case "REJECTED": return "rejected";
    default: return "failed";
  }
}

export const renditionUrl = (mediaId: string, name: RenditionName) => `/api/holowish/media/${mediaId}/${name}`;

const initiateSchema = z
  .object({
    tier: z.enum(["STANDARD", "PREMIUM"]),
    contentType: z.string().max(80),
    byteSize: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    consent: z.object({ version: z.string().max(80), accepted: z.boolean() }).strict().nullish(),
  })
  .strict();

const VIEW_SELECT = {
  id: true, holoStatus: true, holoTier: true, declaredContentType: true, declaredByteSize: true, chunkCount: true, expiresAt: true,
  consentVersion: true, failureCode: true, durationMs: true, cardId: true, initRequestHash: true,
  publishedAttemptId: true, renditions: true, sha256: true, byteSize: true, holoJob: { select: { stage: true } },
} as const;
type ViewRow = Prisma.CardMediaGetPayload<{ select: typeof VIEW_SELECT }>;

function toView(r: ViewRow, receivedChunks: number[] = []): UploadView {
  return {
    id: r.id,
    status: r.holoStatus!,
    tier: r.holoTier! as HoloTier,
    declaredContentType: r.declaredContentType!,
    declaredByteSize: r.declaredByteSize!,
    chunkSize: HOLO_LIMITS.chunkBytes,
    chunkCount: r.chunkCount!,
    receivedChunks,
    expiresAt: r.expiresAt!.toISOString(),
    consentVersion: r.consentVersion!,
    failureCode: r.failureCode,
    durationMs: r.holoStatus === "READY" ? r.durationMs : null,
    attached: r.cardId !== null,
    stage: stageOf(r.holoStatus!, r.holoJob?.stage),
    preview: previewOf(r),
  };
}

function previewOf(r: ViewRow): UploadPreview | null {
  if (r.holoStatus !== "READY" || r.cardId !== null) return null;
  const m = verifyManifest(r);
  if (!m) return null;
  const flat = m.renditions["flat.mp4"];
  return {
    poster: renditionUrl(r.id, "poster.webp"), flat: renditionUrl(r.id, "flat.mp4"), holo: renditionUrl(r.id, "holo.mp4"), holoLight: renditionUrl(r.id, "holo-light.mp4"),
    width: flat.width, height: flat.height,
  };
}

const requestHash = (v: { tier: string; contentType: string; byteSize: number; consentVersion: string }) =>
  createHash("sha256").update(JSON.stringify([v.tier, v.contentType, v.byteSize, v.consentVersion])).digest("hex");

const audit = (tx: Prisma.TransactionClient, userId: string, action: string, mediaId: string, ip?: string) =>
  tx.auditLog.create({ data: { actorId: userId, action, meta: { mediaId }, ipHash: ip ? hashFor("audit", ip) : null } });

/** Owner-only lookup. Anyone else (or a photo id, or a missing id) gets the same NOT_FOUND: no existence signal. */
async function ownedRow(user: HoloUser, mediaId: string) {
  if (!UUID_RE.test(mediaId)) return null;
  return db.cardMedia.findFirst({ where: { id: mediaId, ownerId: user.id, kind: "HOLO_VIDEO" }, select: VIEW_SELECT });
}
const notFound = () => new HoloError("NOT_FOUND", "Not found", 404);

// ------------------------------------------------------------------ initiate

/**
 * Starts an upload for the signed-in owner. Idempotent on the Idempotency-Key: the same key and body return the same upload (replay),
 * the same key with a different body is refused. Quotas: per-account pending limit (serialised by a per-account advisory lock, so
 * concurrent requests cannot overshoot), plus atomic hourly/daily counters per account, per IP and globally.
 */
export async function initiateUpload(
  user: HoloUser,
  body: unknown,
  ctx: { idempotencyKey: string | null; ip: string; now?: Date; /** Server-decided (flags.ts holowishPilotAllowed), never from the request. */ pilot?: boolean },
): Promise<UploadView & { replay: boolean }> {
  const now = ctx.now ?? new Date();
  if (!ctx.idempotencyKey || !HOLO_IDEMPOTENCY_KEY_RE.test(ctx.idempotencyKey)) throw new HoloError("IDEMPOTENCY_KEY_REQUIRED", "A valid Idempotency-Key header is required.", 400);
  const parsed = initiateSchema.safeParse(body);
  if (!parsed.success) throw new HoloError("INVALID_REQUEST", "That upload request isn't valid.", 400);
  const input = parsed.data;
  if (!isCurrentConsent(input.consent)) throw new HoloError("CONSENT_REQUIRED", "Please confirm you have permission to use this video.", 400, undefined, { consentVersion: HOLO_CONSENT.version });
  const contentType = input.contentType.split(";")[0].trim().toLowerCase();
  if (!(HOLO_LIMITS.contentTypes as readonly string[]).includes(contentType)) throw new HoloError("UNSUPPORTED_TYPE", "Use an MP4, MOV or WebM video.", 415);
  if (input.byteSize > HOLO_LIMITS.maxUploadBytes) throw new HoloError("TOO_LARGE", "That video is too large. Choose one under 50 MB.", 413);
  if (input.byteSize < HOLO_LIMITS.minUploadBytes) throw new HoloError("TOO_SMALL", "That video is too small.", 400);

  const key = ctx.idempotencyKey;
  const hash = requestHash({ tier: input.tier, contentType, byteSize: input.byteSize, consentVersion: HOLO_CONSENT.version });
  const replayOf = async (client: Prisma.TransactionClient | typeof db) => {
    const prev = await client.cardMedia.findUnique({ where: { ownerId_initKey: { ownerId: user.id, initKey: key } }, select: VIEW_SELECT });
    if (!prev) return null;
    if (prev.initRequestHash !== hash) throw new HoloError("IDEMPOTENCY_KEY_REUSED", "That request key was already used for a different upload.", 422);
    return { ...toView(prev), replay: true };
  };

  const early = await replayOf(db); // a retry costs no quota
  if (early) return early;
  // HW7: Standard HoloWish is retired. Its media tier is no longer accepted for NEW uploads (existing media and cards are untouched).
  if (input.tier !== "PREMIUM") throw new HoloError("TIER_RETIRED", "This HoloWish option is no longer offered. Choose HoloWish (Premium).", 400);

  try {
    return await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtextextended(${`holowish-pending:${user.id}`}, 0))`;
      const again = await replayOf(tx);
      if (again) return again;
      if (await isSuspendedUser(user.id, tx)) throw new HoloError("ACCOUNT_SUSPENDED", "This account is suspended.", 403);
      // HW7: read-only check, BEFORE any quota is spent or server-side processing can start. Nothing is reserved or consumed here: the
      // credit or pass is taken only when the card is published (wallet engine, PAID_PREMIUM policy). Unpaid accounts (welcome gift only,
      // Standard allowance only) cannot start AI processing at all; eligible accounts stay under the existing per-account/IP/global quotas.
      // HW8-C pilot: the private pilot account uses its own upload total instead (pilot.ts); no wallet is read.
      if (!ctx.pilot && !(await holoWishEligibility(tx, user.id, now)).eligible) throw new HoloError("ENTITLEMENT_REQUIRED", HOLOWISH_ENTITLEMENT_MESSAGE, 402);
      const pending = await tx.cardMedia.count({ where: { ownerId: user.id, kind: "HOLO_VIDEO", cardId: null, holoStatus: { in: ["UPLOADING", "QUARANTINED", "PROCESSING", "READY"] } } });
      if (pending >= HOLO_LIMITS.maxPendingPerUser) throw new HoloError("TOO_MANY_PENDING", "You have videos waiting. Finish or remove one first.", 409);
      // Counted under the per-account lock and on this transaction: concurrent duplicates of one request spend quota once (the losers
      // replay above), and a refused or failed attempt rolls its increments back. Each counter is itself one atomic upsert, so the IP
      // and global windows stay exact across accounts.
      const limits = [
        await hit(hashFor("holo-init-user-hour", user.id), HOLO_LIMITS.maxInitiationsPerHour, 3600, tx),
        await hit(hashFor("holo-init-user-day", user.id), HOLO_LIMITS.maxInitiationsPerDay, 86400, tx),
        await hit(hashFor("holo-init-ip-day", ctx.ip), HOLO_LIMITS.maxInitiationsPerIpPerDay, 86400, tx),
        await hit("holo-init:global", HOLO_LIMITS.maxInitiationsGlobalPerDay, 86400, tx),
      ];
      const blocked = limits.find((r) => !r.allowed);
      if (blocked) throw new HoloError("RATE_LIMITED", "You've started a lot of video uploads. Please try again later.", 429, blocked.retryAfterSeconds);
      const row = await tx.cardMedia.create({
        data: {
          ownerId: user.id,
          kind: "HOLO_VIDEO",
          holoStatus: "UPLOADING",
          holoTier: input.tier,
          uploadGeneration: randomUUID(),
          initKey: key,
          initRequestHash: hash,
          declaredContentType: contentType as HoloContentType,
          declaredByteSize: input.byteSize,
          chunkCount: chunkCountFor(input.byteSize),
          consentVersion: HOLO_CONSENT.version,
          consentAt: now,
          statusChangedAt: now,
          expiresAt: new Date(now.getTime() + HOLO_LIMITS.unattachedTtlHours * 3_600_000),
        },
        select: VIEW_SELECT,
      });
      if (ctx.pilot) await recordPilotUpload(tx, { userId: user.id, mediaId: row.id, requestHash: hash, now });
      await audit(tx, user.id, "holowish.upload_initiated", row.id, ctx.ip);
      return { ...toView(row), replay: false };
    });
  } catch (e) {
    // Two identical requests racing past the early check: the unique (ownerId, initKey) decides, the loser replays.
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
      const r = await replayOf(db);
      if (r) return r;
    }
    throw e;
  }
}

// ------------------------------------------------------------------ chunks

/** Container family from the first bytes (a cheap pre-filter only; the worker's ffprobe allow-list is authoritative). */
export function sniffContainer(b: Uint8Array): "isobmff" | "matroska" | "other" {
  if (b.length >= 12 && b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70) return "isobmff"; // ....ftyp (MP4, MOV)
  if (b.length >= 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return "matroska"; // EBML (WebM)
  return "other";
}
const FAMILY: Record<HoloContentType, "isobmff" | "matroska"> = { "video/mp4": "isobmff", "video/quicktime": "isobmff", "video/webm": "matroska" };

/** Fixed-length Blob block id that embeds the chunk index and hash (46 bytes before base64, 64 after). */
export const blockIdFor = (index: number, sha256: string) => Buffer.from(`${String(index).padStart(5, "0")}-${sha256.slice(0, 40)}`, "utf8").toString("base64");

/**
 * Receives one chunk. `read(expected)` must return exactly `expected` bytes or throw (the route reads the body with that hard cap).
 * Strict numbering: 0 <= index < chunkCount, exact length per index (also a database trigger). A retry of an already-recorded chunk with
 * identical bytes is accepted without rewriting; different bytes for a recorded index are refused (CHUNK_CONFLICT). Nothing is accepted
 * once the upload completed, was cancelled or expired.
 */
export async function putChunk(
  user: HoloUser,
  mediaId: string,
  indexRaw: string,
  read: (expected: number) => Promise<Buffer>,
  store: HoloStore,
  opts: { now?: Date } = {},
): Promise<{ index: number; replay: boolean }> {
  const now = opts.now ?? new Date();
  if (!/^(0|[1-9]\d{0,3})$/.test(indexRaw)) throw new HoloError("CHUNK_OUT_OF_RANGE", "That chunk number isn't valid.", 400);
  const index = Number(indexRaw);
  if (!UUID_RE.test(mediaId)) throw notFound();
  const m = await db.cardMedia.findFirst({
    where: { id: mediaId, ownerId: user.id, kind: "HOLO_VIDEO" },
    select: { holoStatus: true, chunkCount: true, declaredByteSize: true, declaredContentType: true, uploadGeneration: true, expiresAt: true },
  });
  if (!m) throw notFound();
  if (m.holoStatus !== "UPLOADING" || m.expiresAt! <= now) throw new HoloError("UPLOAD_CLOSED", "This upload is no longer accepting data.", 409);
  if (index >= m.chunkCount!) throw new HoloError("CHUNK_OUT_OF_RANGE", "That chunk number is beyond the end of the upload.", 400);

  const rl = await hit(hashFor("holo-chunk-user-hour", user.id), HOLO_LIMITS.maxChunkRequestsPerHour, 3600);
  if (!rl.allowed) throw new HoloError("RATE_LIMITED", "Too many upload requests. Please try again later.", 429, rl.retryAfterSeconds);

  const expected = expectedChunkLength(index, m.chunkCount!, m.declaredByteSize!);
  const data = await read(expected);
  if (data.length !== expected) throw new HoloError("CHUNK_LENGTH_MISMATCH", "That part of the upload has the wrong size.", 400);
  if (index === 0 && sniffContainer(data) !== FAMILY[m.declaredContentType as HoloContentType]) {
    throw new HoloError("TYPE_MISMATCH", "That file isn't the type of video it says it is.", 415);
  }

  const sha256 = createHash("sha256").update(data).digest("hex");
  const blockId = blockIdFor(index, sha256);
  const recorded = () => db.holoUploadChunk.findUnique({ where: { mediaId_index: { mediaId, index } }, select: { sha256: true } });
  const prior = await recorded();
  if (prior) {
    if (prior.sha256 === sha256) return { index, replay: true };
    throw new HoloError("CHUNK_CONFLICT", "That part of the upload was already received with different content.", 409);
  }

  try {
    await store.putBlock("quarantine", quarantineKey(mediaId, m.uploadGeneration!), blockId, data, createHash("md5").update(data).digest("base64"));
  } catch (e) {
    if (e instanceof HoloStorageError) throw new HoloError("STORAGE_UNAVAILABLE", "We couldn't save that part of the upload. Please retry.", 503, 5);
    throw e;
  }

  let inserted: number;
  try {
    inserted = await db.$executeRaw`
      INSERT INTO "HoloUploadChunk" ("mediaId", index, "byteLength", sha256, "blockId")
      VALUES (${mediaId}::uuid, ${index}, ${data.length}, ${sha256}, ${blockId})
      ON CONFLICT ("mediaId", index) DO NOTHING`;
  } catch (e) {
    // The guard trigger refuses chunks once the media left UPLOADING (completed, cancelled or deleted meanwhile).
    const now2 = await db.cardMedia.findFirst({ where: { id: mediaId, ownerId: user.id }, select: { holoStatus: true } });
    if (!now2 || now2.holoStatus !== "UPLOADING") throw new HoloError("UPLOAD_CLOSED", "This upload is no longer accepting data.", 409);
    throw e;
  }
  if (inserted === 0) {
    const r = await recorded();
    if (r?.sha256 === sha256) return { index, replay: true };
    throw new HoloError("CHUNK_CONFLICT", "That part of the upload was already received with different content.", 409);
  }
  return { index, replay: false };
}

// ------------------------------------------------------------------ complete

/**
 * Completes an upload: every chunk must be recorded (the trigger re-checks count, indices and total). Idempotent: completing an upload that
 * already completed returns its current state. Concurrent completions serialise on the row lock; exactly one job row can exist (primary key).
 * The queue notification happens after the commit and may fail: the job row's notifiedAt stays NULL and is re-sent (notify.ts).
 */
export async function completeUpload(
  user: HoloUser,
  mediaId: string,
  store: HoloStore,
  opts: { now?: Date; notifier?: HoloJobNotifier | null; ip?: string } = {},
): Promise<UploadView & { replay: boolean }> {
  const now = opts.now ?? new Date();
  if (!UUID_RE.test(mediaId)) throw notFound();
  const replay = await db.$transaction(async (tx) => {
    const [m] = await tx.$queryRaw<{ status: string; generation: string; chunkCount: number; size: number; contentType: string; expiresAt: Date }[]>`
      SELECT "holoStatus"::text AS status, "uploadGeneration"::text AS generation, "chunkCount" AS "chunkCount", "declaredByteSize" AS size,
             "declaredContentType" AS "contentType", "expiresAt" AS "expiresAt"
        FROM "CardMedia" WHERE id = ${mediaId}::uuid AND "ownerId" = ${user.id}::uuid AND kind::text = 'HOLO_VIDEO' FOR UPDATE`;
    if (!m) throw notFound();
    if (m.status !== "UPLOADING") return true;
    if (m.expiresAt <= now) throw new HoloError("UPLOAD_CLOSED", "This upload has expired. Please start again.", 409);
    const chunks = await tx.holoUploadChunk.findMany({ where: { mediaId }, orderBy: { index: "asc" }, select: { index: true, byteLength: true, blockId: true } });
    const have = new Set(chunks.map((c) => c.index));
    const missing: number[] = [];
    for (let i = 0; i < m.chunkCount; i++) if (!have.has(i)) missing.push(i);
    if (missing.length) throw new HoloError("UPLOAD_INCOMPLETE", "Some parts of the upload are missing.", 409, undefined, { missing });

    const key = quarantineKey(mediaId, m.generation);
    const metadata = { mediaid: mediaId, generation: m.generation };
    let result: "created" | "exists";
    try {
      result = await store.commitBlocks("quarantine", key, chunks.map((c) => c.blockId), { contentType: m.contentType, metadata });
      if (result === "exists") {
        // A previous attempt committed the blob, then its database transaction failed. Accept it only if it is exactly this upload.
        const h = await store.head("quarantine", key);
        if (!h || h.size !== m.size || h.metadata.generation !== m.generation || h.metadata.mediaid !== mediaId) throw new HoloStorageError("verify");
      }
    } catch (e) {
      if (e instanceof HoloStorageError) throw new HoloError("STORAGE_UNAVAILABLE", "We couldn't finish the upload. Please retry.", 503, 5);
      throw e;
    }
    await tx.cardMedia.update({ where: { id: mediaId }, data: { holoStatus: "QUARANTINED", uploadCompletedAt: now, statusChangedAt: now } });
    await tx.$executeRaw`INSERT INTO "HoloProcessingJob" ("mediaId", generation, "updatedAt") VALUES (${mediaId}::uuid, ${m.generation}::uuid, ${now}) ON CONFLICT ("mediaId") DO NOTHING`;
    await audit(tx, user.id, "holowish.upload_completed", mediaId, opts.ip);
    return false;
  }, { timeout: HOLO_LIMITS.completionTimeoutMs, maxWait: 10_000 });

  if (!replay && opts.notifier && holowishProcessingOpen()) await notifyJob(opts.notifier, mediaId, now).catch(() => {});
  const view = await ownedRow(user, mediaId);
  if (!view) throw notFound(); // cancelled right after completing
  return { ...toView(view), replay };
}

// ------------------------------------------------------------------ status and cancel

export async function uploadStatus(user: HoloUser, mediaId: string): Promise<UploadView> {
  const r = await ownedRow(user, mediaId);
  if (!r) throw notFound();
  const received = r.holoStatus === "UPLOADING" ? (await db.holoUploadChunk.findMany({ where: { mediaId }, select: { index: true }, orderBy: { index: "asc" } })).map((c) => c.index) : [];
  return toView(r, received);
}

/**
 * Owner cancels (deletes) unattached HoloWish media in any state. Access is revoked at commit: the row is gone, so status, chunks and
 * completion answer NOT_FOUND. The trigger records a tombstone in the same transaction; blobs are deleted after the commit by the sweep,
 * whose second pass (after the longest worker attempt) also removes anything a worker or a late chunk wrote meanwhile.
 * Attached media is never deleted here: it goes with its card (moderation removal or account deletion).
 */
export async function cancelUpload(user: HoloUser, mediaId: string, opts: { ip?: string } = {}): Promise<void> {
  if (!UUID_RE.test(mediaId)) throw notFound();
  await db.$transaction(async (tx) => {
    await tx.$executeRaw`SET LOCAL mawica.holo_delete_reason = 'owner_cancelled'`;
    const [m] = await tx.$queryRaw<{ cardId: string | null }[]>`
      SELECT "cardId"::text AS "cardId" FROM "CardMedia" WHERE id = ${mediaId}::uuid AND "ownerId" = ${user.id}::uuid AND kind::text = 'HOLO_VIDEO' FOR UPDATE`;
    if (!m) throw notFound();
    if (m.cardId) throw new HoloError("ATTACHED", "This video belongs to a card and is removed with it.", 409);
    await tx.cardMedia.delete({ where: { id: mediaId } });
    await audit(tx, user.id, "holowish.upload_cancelled", mediaId, opts.ip);
  });
}
