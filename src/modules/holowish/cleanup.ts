import "server-only";
import { db } from "@/lib/db";
import { HoloStorageError } from "./errors";
import { attemptIdOfKey, attemptPrefix, HOLO_AREAS, mediaIdOfKey, mediaPrefix } from "./paths";
import type { HoloStore } from "./store";

/**
 * HoloWish deletion and retention (HW4-B2). Blob storage is never part of a database transaction, so deletion is two-phase:
 *
 *  1. Database (atomic): the CardMedia row is deleted, by whatever path (owner cancel, expiry below, the existing UNCLAIMED_MEDIA /
 *     RETIRED_CARD_MEDIA retention, a card or account cascade, account deletion's removePersonalData). Access is revoked at that commit.
 *     The holo_media_tombstone trigger writes a HoloMediaTombstone in the same transaction, so the obligation to delete the blobs can
 *     never be lost, even if the process dies right after.
 *  2. Storage (retry-safe): sweepHoloTombstones deletes every object under <mediaId>/ in all three areas. Deletes are idempotent (404 is
 *     success). A tombstone completes only after TWO successful passes separated by at least the longest worker attempt, so output a
 *     worker or a late chunk wrote after the first pass is also removed. Failures back off and retry indefinitely; they are visible
 *     (attempts, lastErrorCode) for monitoring.
 *
 * reconcileOrphanBlobs is the safety net for anything with no row and no tombstone (for example a block staged by a request that raced
 * a cancellation).
 *
 * Soft delete: with container soft delete enabled (recommended 7 days, HW4-B8), a deleted blob stays recoverable by an operator for the
 * retention period and is then removed permanently by Azure. The customer's access ends at step 1 regardless.
 * Published media has NO automatic expiry: attached media lives exactly as long as its card (owner-approved rule).
 */

/** Longest a worker attempt may run (HW4-B3 job timeout 15 min) plus margin: the gap between the two deletion passes. */
export const HOLO_SECOND_PASS_DELAY_MS = 20 * 60_000;
const SWEEP_LEASE_MS = 5 * 60_000;
const MAX_BACKOFF_MS = 6 * 3_600_000;

export async function purgeExpiredHoloMedia(now: Date = new Date(), limit = 500): Promise<number> {
  return db.$transaction(async (tx) => {
    await tx.$executeRaw`SET LOCAL mawica.holo_delete_reason = 'expired'`;
    return tx.$executeRaw`
      DELETE FROM "CardMedia" WHERE id IN (
        SELECT id FROM "CardMedia" WHERE kind::text = 'HOLO_VIDEO' AND "cardId" IS NULL AND "expiresAt" < ${now}
         ORDER BY "expiresAt" LIMIT ${limit} FOR UPDATE SKIP LOCKED)`;
  });
}

export type SweepResult = { processed: number; completed: number; failed: number };

export async function sweepHoloTombstones(store: HoloStore, opts: { now?: Date; limit?: number; secondPassDelayMs?: number; mediaId?: string } = {}): Promise<SweepResult> {
  const now = opts.now ?? new Date();
  const delay = opts.secondPassDelayMs ?? HOLO_SECOND_PASS_DELAY_MS;
  const leaseUntil = new Date(now.getTime() + SWEEP_LEASE_MS);
  // Claim due tombstones (SKIP LOCKED + a short lease, so concurrent sweepers never work the same row).
  const claimed = await db.$queryRaw<{ id: bigint; mediaId: string; passes: number; attempts: number }[]>`
    UPDATE "HoloMediaTombstone" t SET "nextAttemptAt" = ${leaseUntil}
     WHERE t.id IN (
       SELECT id FROM "HoloMediaTombstone"
        WHERE "completedAt" IS NULL AND "nextAttemptAt" <= ${now} AND (${opts.mediaId ?? null}::uuid IS NULL OR "mediaId" = ${opts.mediaId ?? null}::uuid)
        ORDER BY "nextAttemptAt" LIMIT ${opts.limit ?? 100} FOR UPDATE SKIP LOCKED)
    RETURNING t.id, t."mediaId"::text AS "mediaId", t.passes, t.attempts`;
  const out: SweepResult = { processed: claimed.length, completed: 0, failed: 0 };
  for (const t of claimed) {
    try {
      for (const area of HOLO_AREAS) await store.deletePrefix(area, mediaPrefix(t.mediaId));
      const passes = t.passes + 1;
      const done = passes >= 2;
      await db.holoMediaTombstone.update({
        where: { id: t.id },
        data: { passes, lastErrorCode: null, completedAt: done ? now : null, nextAttemptAt: done ? now : new Date(now.getTime() + delay) },
      });
      if (done) out.completed++;
    } catch (e) {
      const attempts = t.attempts + 1;
      const backoff = Math.min(MAX_BACKOFF_MS, 60_000 * 2 ** Math.min(attempts, 12));
      const code = e instanceof HoloStorageError ? `STORAGE_${e.status ?? "UNAVAILABLE"}` : "UNEXPECTED";
      await db.holoMediaTombstone.update({ where: { id: t.id }, data: { attempts, lastErrorCode: code.slice(0, 40), nextAttemptAt: new Date(now.getTime() + backoff) } });
      out.failed++;
    }
  }
  return out;
}

/** Completed tombstones are kept 90 days (opaque media id only), then removed. */
export async function purgeCompletedTombstones(now: Date = new Date(), keepDays = 90): Promise<number> {
  return db.$executeRaw`DELETE FROM "HoloMediaTombstone" WHERE "completedAt" IS NOT NULL AND "completedAt" < ${new Date(now.getTime() - keepDays * 86_400_000)}`;
}

export type ReconcileResult = { scanned: number; orphanMediaDeleted: number; staleAttemptsDeleted: number };

/**
 * Lists every area and removes what nothing in the database refers to, once its newest object is older than `graceMs`:
 *  - every object of media whose row no longer exists (the tombstone normally got there first);
 *  - every object of FAILED or REJECTED media (terminal; normally already removed through the tombstone those transitions write);
 *  - quarantine: generations other than the row's current uploadGeneration;
 *  - processing / published: attempts other than the job's current attempt, the attempt that produced the verified intermediate, and the
 *    attempt recorded as published (HW4-B3: outputs of crashed, timed-out or superseded workers).
 * Uncommitted Azure blocks are not listed (Azure discards them one week after the last Put Block).
 */
export async function reconcileOrphanBlobs(store: HoloStore, opts: { now?: Date; graceMs?: number } = {}): Promise<ReconcileResult> {
  const now = opts.now ?? new Date();
  const cutoff = now.getTime() - (opts.graceMs ?? 6 * 3_600_000);
  const res: ReconcileResult = { scanned: 0, orphanMediaDeleted: 0, staleAttemptsDeleted: 0 };
  for (const area of HOLO_AREAS) {
    const objects = await store.list(area, "");
    res.scanned += objects.length;
    // mediaId -> attempt (or generation) -> newest modification time
    const byMedia = new Map<string, Map<string, number>>();
    for (const o of objects) {
      const id = mediaIdOfKey(o.key);
      const attempt = attemptIdOfKey(o.key);
      if (!id || !attempt) continue;
      const m = byMedia.get(id) ?? new Map<string, number>();
      m.set(attempt, Math.max(m.get(attempt) ?? 0, o.lastModified.getTime()));
      byMedia.set(id, m);
    }
    if (!byMedia.size) continue;
    const rows = await db.cardMedia.findMany({
      where: { id: { in: [...byMedia.keys()] } },
      select: { id: true, holoStatus: true, uploadGeneration: true, publishedAttemptId: true, holoJob: { select: { attemptId: true, intermediate: true } } },
    });
    const live = new Map(rows.map((r) => [r.id, r]));
    for (const [id, attempts] of byMedia) {
      const row = live.get(id);
      const newest = Math.max(...attempts.values());
      if (!row || row.holoStatus === "FAILED" || row.holoStatus === "REJECTED") {
        if (newest < cutoff) { await store.deletePrefix(area, mediaPrefix(id)); res.orphanMediaDeleted++; }
        continue;
      }
      const keep = new Set<string>();
      if (area === "quarantine") { if (row.uploadGeneration) keep.add(row.uploadGeneration); }
      else {
        if (row.holoJob?.attemptId) keep.add(row.holoJob.attemptId);
        const inter = row.holoJob?.intermediate as { attemptId?: unknown } | null | undefined;
        if (typeof inter?.attemptId === "string") keep.add(inter.attemptId);
        if (row.publishedAttemptId) keep.add(row.publishedAttemptId);
      }
      for (const [attempt, t] of attempts) {
        if (!keep.has(attempt) && t < cutoff) { await store.deletePrefix(area, attemptPrefix(id, attempt)); res.staleAttemptsDeleted++; }
      }
    }
  }
  return res;
}
