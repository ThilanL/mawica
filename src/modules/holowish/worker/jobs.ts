import { db } from "@/lib/db";
import type { Prisma } from "@/generated/prisma/client";
import type { HoloTier } from "../limits";

/**
 * Durable HoloWish job claiming with fencing (HW4-B3). The database is the only source of truth: a queue message (if one is ever added)
 * only wakes a worker up, it never grants a job.
 *
 *  claim      SKIP LOCKED pick of a due QUEUED job whose lease is absent or expired; fence + 1, fresh attemptId, attemptCount + 1, lease.
 *             QUARANTINED media moves to PROCESSING in the same transaction. Abandoned jobs (worker crashed: media PROCESSING, lease
 *             expired) are picked up the same way. Jobs that used up their attempts are failed instead (recovery claim, not counted).
 *  heartbeat  extends the lease only while it is still held (same fence, unexpired, row still exists). A false result means the lease is
 *             lost (expired, superseded, or the media was cancelled/deleted): the worker must abort and write nothing.
 *  finalise   (stage NORMALISED), reject, retry and fail are single transactions that run SET LOCAL mawica.holo_fence and are refused by
 *             the triggers (migration 20261222090000) unless the fence is current and the lease unexpired.
 *
 * Lock order is always CardMedia, then HoloProcessingJob (as in upload completion and owner cancellation, whose cascade deletes the
 * job), so a claim or finalisation can never deadlock with a cancellation.
 */
export const WORKER_POLICY = Object.freeze({
  leaseMs: 120_000,
  heartbeatMs: 20_000,
  maxAttempts: 3,
  backoffMs: [60_000, 5 * 60_000, 15 * 60_000] as readonly number[],
  /** Hard ceiling for one attempt; below the 20-minute gap between the two deletion passes (cleanup.ts). */
  attemptTimeoutMs: 15 * 60_000,
});
export type WorkerPolicy = { leaseMs: number; heartbeatMs: number; maxAttempts: number; backoffMs: readonly number[]; attemptTimeoutMs: number };

export type ClaimedJob = {
  mediaId: string;
  generation: string;
  attemptId: string;
  fence: bigint;
  attemptCount: number;
  workerId: string;
  tier: HoloTier;
  declaredContentType: string;
  declaredByteSize: number;
  /** QUEUED: normalisation (HW4-B3). NORMALISED: matting and renditions (HW4-B4). */
  stage: "QUEUED" | "NORMALISED";
  /** The verified intermediate facts recorded at stage NORMALISED (null at QUEUED). */
  intermediate: Record<string, unknown> | null;
  /** Attempts used in the CURRENT stage, this one included: every stage gets its own maxAttempts budget. */
  stageAttempts: number;
};

/** Thrown when a fenced write finds the lease gone. Nothing was written. */
export class LeaseLost extends Error {
  constructor() { super("processing lease lost"); }
}

const WORKER_ID_RE = /^[A-Za-z0-9._:-]{1,80}$/;
const CODE_RE = /^[A-Z_]{2,40}$/;

async function fenced<T>(fence: bigint, fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT set_config('mawica.holo_fence', ${fence.toString()}, true)`;
    return fn(tx);
  });
}

type Candidate = { mediaId: string };
type Locked = { mediaId: string; status: string; generation: string; tier: HoloTier; contentType: string; size: number; fence: bigint; attemptCount: number; stage: "QUEUED" | "NORMALISED"; intermediate: Record<string, unknown> | null };

/** Attempts already spent before the current stage began (recorded in the intermediate when normalisation finished). */
const stageBase = (j: { stage: string; intermediate: Record<string, unknown> | null }) =>
  j.stage === "NORMALISED" && typeof j.intermediate?.normalisedAtAttempt === "number" ? (j.intermediate.normalisedAtAttempt as number) : 0;

export type ClaimResult = { kind: "claimed"; job: ClaimedJob } | { kind: "exhausted"; mediaId: string } | null;

/**
 * Claims the next due job, or fails one that exhausted its attempts. null when nothing is due. With render: true (the worker has verified
 * model weights configured) jobs at stage NORMALISED are claimable too, for matting and renditions; otherwise they wait.
 */
export async function claimNext(workerId: string, policy: WorkerPolicy = WORKER_POLICY, opts: { mediaId?: string; render?: boolean; /** Claim only this account's jobs (production pilot, flags.ts holowishProcessingOwner). */ ownerId?: string | null } = {}): Promise<ClaimResult> {
  const render = opts.render === true;
  if (!WORKER_ID_RE.test(workerId)) throw new Error("invalid worker id");
  const candidates = await db.$queryRaw<Candidate[]>`
    SELECT j."mediaId"::text AS "mediaId"
      FROM "HoloProcessingJob" j JOIN "CardMedia" m ON m.id = j."mediaId"
     WHERE (j.stage = 'QUEUED' OR (${render} AND j.stage = 'NORMALISED' AND m."holoStatus" = 'PROCESSING')) AND j."nextAttemptAt" <= now()
       AND (j."leaseExpiresAt" IS NULL OR j."leaseExpiresAt" <= clock_timestamp())
       AND m."holoStatus" IN ('QUARANTINED', 'PROCESSING')
       AND (${opts.mediaId ?? null}::uuid IS NULL OR j."mediaId" = ${opts.mediaId ?? null}::uuid)
       AND (${opts.ownerId ?? null}::uuid IS NULL OR m."ownerId" = ${opts.ownerId ?? null}::uuid)
     ORDER BY j."nextAttemptAt", j."createdAt" LIMIT 16`;
  for (const c of candidates) {
    const r = await db.$transaction(async (tx): Promise<ClaimResult | "skip"> => {
      const [m] = await tx.$queryRaw<{ id: string }[]>`
        SELECT id::text AS id FROM "CardMedia" WHERE id = ${c.mediaId}::uuid AND "holoStatus" IN ('QUARANTINED', 'PROCESSING') FOR UPDATE SKIP LOCKED`;
      if (!m) return "skip";
      const [j] = await tx.$queryRaw<Locked[]>`
        SELECT j."mediaId"::text AS "mediaId", m."holoStatus"::text AS status, j.generation::text AS generation, m."holoTier"::text AS tier,
               m."declaredContentType" AS "contentType", m."declaredByteSize" AS size, j.fence, j."attemptCount" AS "attemptCount",
               j.stage, j.intermediate
          FROM "HoloProcessingJob" j JOIN "CardMedia" m ON m.id = j."mediaId"
         WHERE j."mediaId" = ${c.mediaId}::uuid AND (j.stage = 'QUEUED' OR (${render} AND j.stage = 'NORMALISED' AND m."holoStatus" = 'PROCESSING'))
           AND j."nextAttemptAt" <= now()
           AND (j."leaseExpiresAt" IS NULL OR j."leaseExpiresAt" <= clock_timestamp())
         FOR UPDATE OF j SKIP LOCKED`;
      if (!j) return "skip";
      const exhausted = j.attemptCount - stageBase(j) >= policy.maxAttempts;
      const [claimed] = await tx.$queryRaw<{ attemptId: string; fence: bigint; attemptCount: number }[]>`
        UPDATE "HoloProcessingJob"
           SET fence = fence + 1, "attemptId" = gen_random_uuid(), "attemptCount" = "attemptCount" + ${exhausted ? 0 : 1},
               "leaseOwner" = ${workerId}, "leaseExpiresAt" = clock_timestamp() + make_interval(secs => ${policy.leaseMs / 1000}),
               "heartbeatAt" = clock_timestamp(), "updatedAt" = now()
         WHERE "mediaId" = ${c.mediaId}::uuid AND fence = ${j.fence}
        RETURNING "attemptId"::text AS "attemptId", fence, "attemptCount" AS "attemptCount"`;
      await tx.$queryRaw`SELECT set_config('mawica.holo_fence', ${claimed.fence.toString()}, true)`;
      if (exhausted) {
        await failInTx(tx, c.mediaId, claimed.fence, workerId, "PROCESSING_FAILED");
        return { kind: "exhausted", mediaId: c.mediaId };
      }
      if (j.stage === "QUEUED" && j.status === "QUARANTINED") {
        await tx.$executeRaw`UPDATE "CardMedia" SET "holoStatus" = 'PROCESSING', "statusChangedAt" = now() WHERE id = ${c.mediaId}::uuid`;
      }
      return {
        kind: "claimed",
        job: {
          mediaId: c.mediaId, generation: j.generation, attemptId: claimed.attemptId, fence: claimed.fence, attemptCount: claimed.attemptCount, workerId, tier: j.tier,
          declaredContentType: j.contentType, declaredByteSize: j.size, stage: j.stage, intermediate: j.intermediate, stageAttempts: claimed.attemptCount - stageBase(j),
        },
      };
    });
    if (r !== "skip") return r;
  }
  return null;
}

/** Extends the lease. false = lost (expired, superseded, or the media and its job were deleted). Never throws on a lost lease. */
export async function heartbeat(job: ClaimedJob, policy: WorkerPolicy = WORKER_POLICY): Promise<boolean> {
  try {
    const n = await fenced(job.fence, (tx) => tx.$executeRaw`
      UPDATE "HoloProcessingJob" SET "leaseExpiresAt" = clock_timestamp() + make_interval(secs => ${policy.leaseMs / 1000}), "heartbeatAt" = clock_timestamp(), "updatedAt" = now()
       WHERE "mediaId" = ${job.mediaId}::uuid AND fence = ${job.fence} AND "leaseOwner" = ${job.workerId} AND "leaseExpiresAt" > clock_timestamp()`);
    return n === 1;
  } catch {
    return false;
  }
}

/** Releases the job at stage NORMALISED with the verified intermediate. Media stays PROCESSING: B3 never makes media publishable. */
export async function finaliseNormalised(job: ClaimedJob, intermediate: Prisma.InputJsonObject): Promise<void> {
  await fenced(job.fence, async (tx) => {
    await lockProcessingMedia(tx, job.mediaId);
    const n = await tx.$executeRaw`
      UPDATE "HoloProcessingJob"
         SET stage = 'NORMALISED', intermediate = ${JSON.stringify(intermediate)}::jsonb, "stageCompletedAt" = now(),
             "leaseOwner" = NULL, "leaseExpiresAt" = NULL, "lastErrorCode" = NULL, "updatedAt" = now()
       WHERE "mediaId" = ${job.mediaId}::uuid AND fence = ${job.fence} AND "leaseOwner" = ${job.workerId} AND "leaseExpiresAt" > clock_timestamp()`;
    if (n !== 1) throw new LeaseLost();
  });
}

/** Verified media facts and renditions recorded when the media becomes READY (HW4-B4). */
export type ReadyFacts = { width: number; height: number; byteSize: number; sha256: string; durationMs: number; renditions: Prisma.InputJsonObject };

/**
 * The only path to READY. One fenced transaction: job NORMALISED -> RENDERED, media PROCESSING -> READY with the verified facts and the
 * renditions of THIS attempt (publishedAttemptId = the claimed attempt), then the lease is released. The triggers refuse it unless the fence
 * is current and the lease unexpired (a stale worker cannot finalise), the job is RENDERED, the facts satisfy the READY CHECK and every
 * rendition key belongs to this media and attempt (migration 20261223090000).
 */
export async function finaliseRendered(job: ClaimedJob, f: ReadyFacts): Promise<void> {
  if (job.stage !== "NORMALISED") throw new Error("not a render attempt");
  await fenced(job.fence, async (tx) => {
    await lockProcessingMedia(tx, job.mediaId);
    const n = await tx.$executeRaw`
      UPDATE "HoloProcessingJob" SET stage = 'RENDERED', "stageCompletedAt" = now(), "lastErrorCode" = NULL, "updatedAt" = now()
       WHERE "mediaId" = ${job.mediaId}::uuid AND stage = 'NORMALISED' AND fence = ${job.fence} AND "leaseOwner" = ${job.workerId}
         AND "leaseExpiresAt" > clock_timestamp()`;
    if (n !== 1) throw new LeaseLost();
    await tx.$executeRaw`
      UPDATE "CardMedia" SET "holoStatus" = 'READY', "contentType" = 'video/mp4', width = ${f.width}, height = ${f.height}, "byteSize" = ${f.byteSize},
             sha256 = ${f.sha256}, "durationMs" = ${f.durationMs}, "publishedAttemptId" = ${job.attemptId}::uuid,
             renditions = ${JSON.stringify(f.renditions)}::jsonb, "statusChangedAt" = now()
       WHERE id = ${job.mediaId}::uuid`;
    const r = await tx.$executeRaw`
      UPDATE "HoloProcessingJob" SET "leaseOwner" = NULL, "leaseExpiresAt" = NULL, "updatedAt" = now()
       WHERE "mediaId" = ${job.mediaId}::uuid AND fence = ${job.fence} AND "leaseOwner" = ${job.workerId} AND "leaseExpiresAt" > clock_timestamp()`;
    if (r !== 1) throw new LeaseLost();
  });
}

/** Terminal: the media itself is unacceptable. Blobs are queued for deletion (data minimisation); the owner sees the code. */
export async function rejectMedia(job: ClaimedJob, code: string): Promise<void> {
  if (!CODE_RE.test(code)) throw new Error("invalid code");
  await fenced(job.fence, async (tx) => {
    await lockProcessingMedia(tx, job.mediaId);
    // Media first (its trigger needs the live lease), then the job release, then the deletion record.
    await tx.$executeRaw`UPDATE "CardMedia" SET "holoStatus" = 'REJECTED', "failureCode" = ${code}, "statusChangedAt" = now() WHERE id = ${job.mediaId}::uuid`;
    await release(tx, job, { lastErrorCode: code });
    await tx.$executeRaw`INSERT INTO "HoloMediaTombstone" ("mediaId", reason) VALUES (${job.mediaId}::uuid, 'media_rejected') ON CONFLICT ("mediaId") DO NOTHING`;
  });
}

/**
 * A transient failure: retry with backoff, or FAILED when this was the stage's last attempt. Returns which. A normalisation retry returns the
 * media to QUARANTINED (its source is still the only verified input); a render retry keeps it PROCESSING (the verified intermediate exists).
 */
export async function retryOrFail(job: ClaimedJob, code: string, policy: WorkerPolicy = WORKER_POLICY): Promise<"retry" | "failed"> {
  if (!CODE_RE.test(code)) throw new Error("invalid code");
  const used = job.stageAttempts ?? job.attemptCount;
  return fenced(job.fence, async (tx) => {
    await lockProcessingMedia(tx, job.mediaId);
    if (used >= policy.maxAttempts) {
      await failInTx(tx, job.mediaId, job.fence, job.workerId, code);
      return "failed";
    }
    const delay = policy.backoffMs[Math.min(used - 1, policy.backoffMs.length - 1)] ?? 60_000;
    if (job.stage !== "NORMALISED") await tx.$executeRaw`UPDATE "CardMedia" SET "holoStatus" = 'QUARANTINED', "statusChangedAt" = now() WHERE id = ${job.mediaId}::uuid`;
    await release(tx, job, { lastErrorCode: code, nextAttemptAt: delay });
    return "retry";
  });
}

async function lockProcessingMedia(tx: Prisma.TransactionClient, mediaId: string) {
  const [m] = await tx.$queryRaw<{ status: string }[]>`SELECT "holoStatus"::text AS status FROM "CardMedia" WHERE id = ${mediaId}::uuid FOR UPDATE`;
  if (!m || m.status !== "PROCESSING") throw new LeaseLost();
}

async function release(tx: Prisma.TransactionClient, job: Pick<ClaimedJob, "mediaId" | "fence" | "workerId">, o: { lastErrorCode: string; nextAttemptAt?: number }) {
  const n = o.nextAttemptAt === undefined
    ? await tx.$executeRaw`
        UPDATE "HoloProcessingJob" SET "leaseOwner" = NULL, "leaseExpiresAt" = NULL, "lastErrorCode" = ${o.lastErrorCode}, "updatedAt" = now()
         WHERE "mediaId" = ${job.mediaId}::uuid AND fence = ${job.fence} AND "leaseOwner" = ${job.workerId} AND "leaseExpiresAt" > clock_timestamp()`
    : await tx.$executeRaw`
        UPDATE "HoloProcessingJob" SET "leaseOwner" = NULL, "leaseExpiresAt" = NULL, "lastErrorCode" = ${o.lastErrorCode},
               "nextAttemptAt" = now() + make_interval(secs => ${o.nextAttemptAt / 1000}), "updatedAt" = now()
         WHERE "mediaId" = ${job.mediaId}::uuid AND fence = ${job.fence} AND "leaseOwner" = ${job.workerId} AND "leaseExpiresAt" > clock_timestamp()`;
  if (n !== 1) throw new LeaseLost();
}

async function failInTx(tx: Prisma.TransactionClient, mediaId: string, fence: bigint, workerId: string, code: string) {
  await tx.$executeRaw`UPDATE "CardMedia" SET "holoStatus" = 'FAILED', "failureCode" = ${code}, "statusChangedAt" = now() WHERE id = ${mediaId}::uuid`;
  await release(tx, { mediaId, fence, workerId }, { lastErrorCode: code });
  await tx.$executeRaw`INSERT INTO "HoloMediaTombstone" ("mediaId", reason) VALUES (${mediaId}::uuid, 'processing_failed') ON CONFLICT ("mediaId") DO NOTHING`;
}
