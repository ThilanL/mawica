/**
 * HoloWish upload limits (HW4-B2, owner-approved in the HW4-B1 review). The database repeats the size, chunk and duration limits as CHECKs
 * (migration 20261221090000_holowish_media), so a bug here cannot store an out-of-policy row.
 *
 * Duration, dimensions, codec and container are NOT checked here: the client cannot be trusted with them, and they can only be measured by
 * the isolated worker (HW4-B3, ffprobe). maxDurationMs and minShortEdgePx are recorded here so the worker and the database agree.
 */
export const HOLO_LIMITS = {
  /** Largest upload for either tier (50 MiB). */
  maxUploadBytes: 50 * 1024 * 1024,
  /** Smallest plausible video; rejects empty and trivially short bodies before any storage is used. */
  minUploadBytes: 1024,
  /** Every chunk except the last is exactly this size (4 MiB); the last carries the remainder. */
  chunkBytes: 4 * 1024 * 1024,
  /** Verified by the worker; enforced again by the READY CHECK. */
  maxDurationMs: { STANDARD: 15_000, PREMIUM: 30_000 },
  minShortEdgePx: 480,
  /** Declared container types. Authoritative validation is the worker's (ffprobe allow-list). */
  contentTypes: ["video/mp4", "video/quicktime", "video/webm"] as const,
  /** HoloWish media not yet attached to a card, per account (any status except deleted). */
  maxPendingPerUser: 2,
  maxInitiationsPerHour: 4,
  maxInitiationsPerDay: 10,
  maxInitiationsPerIpPerDay: 20,
  /** Global cost guard: new uploads per day across all accounts. */
  maxInitiationsGlobalPerDay: 300,
  /** Chunk requests per account per hour (13 chunks per 50 MiB upload, plus retries). */
  maxChunkRequestsPerHour: 200,
  /** Unattached media (any status) is deleted after this, as UNCLAIMED_MEDIA photos are (retention policy: 1 day). */
  unattachedTtlHours: 24,
  /** Completion holds the media row lock while it commits the block list; the transaction is bounded by this. */
  completionTimeoutMs: 30_000,
} as const;

export type HoloTier = keyof typeof HOLO_LIMITS.maxDurationMs;
export type HoloContentType = (typeof HOLO_LIMITS.contentTypes)[number];

/** Number of chunks for a declared size (mirrors the CHECK: ((size - 1) / 4 MiB) + 1). */
export const chunkCountFor = (byteSize: number) => Math.floor((byteSize - 1) / HOLO_LIMITS.chunkBytes) + 1;

/** Exact expected length of chunk `index` (mirrors the holo_chunk_guard trigger). */
export function expectedChunkLength(index: number, chunkCount: number, byteSize: number): number {
  return index < chunkCount - 1 ? HOLO_LIMITS.chunkBytes : byteSize - HOLO_LIMITS.chunkBytes * (chunkCount - 1);
}
