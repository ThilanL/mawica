import type { HoloArea } from "./paths";

/**
 * Private HoloWish media store (HW4-B2). Deliberately NOT the photo MediaStore: video bytes never pass through a database transaction, and
 * a storage call is never treated as part of a rollback-capable PostgreSQL transaction. Callers order their steps so that a crash between
 * the database and the store leaves either nothing, or an orphan that the tombstone sweep or the reconciler removes (cleanup.ts).
 *
 * Contract for every implementation:
 *  - private only: no public URL, no shared key, no SAS is ever produced;
 *  - bounded memory: a block is at most one 4 MiB chunk; commit assembles blocks inside the store (Azure) or by streaming (filesystem);
 *  - conditional writes: commitBlocks and putObject are create-only, and report "exists" instead of overwriting;
 *  - idempotent deletes: deleting something already gone succeeds;
 *  - failures throw HoloStorageError (operation + status only).
 */
export type CommitResult = "created" | "exists";
export type StoredObject = { key: string; size: number; lastModified: Date };
export type ObjectHead = { size: number; metadata: Record<string, string> };
/** Inclusive byte range [start, end] of an object (HTTP Range semantics). */
export type ByteRange = { start: number; end: number };

export interface HoloStore {
  readonly kind: "filesystem" | "azure-blob" | "test";
  /** Stage one block (uncommitted). blockId is base64; md5 is the base64 Content-MD5 of data. Re-staging the same id replaces it. */
  putBlock(area: HoloArea, key: string, blockId: string, data: Uint8Array, md5: string): Promise<void>;
  /** Commit staged blocks, in order, as a NEW object (If-None-Match: *). "exists" when the object was already committed. */
  commitBlocks(area: HoloArea, key: string, blockIds: readonly string[], o: { contentType: string; metadata: Record<string, string> }): Promise<CommitResult>;
  /** Create-only single write (worker outputs, HW4-B3). */
  putObject(area: HoloArea, key: string, data: Uint8Array, o: { contentType: string; metadata: Record<string, string> }): Promise<CommitResult>;
  head(area: HoloArea, key: string): Promise<ObjectHead | null>;
  /** Committed objects under a prefix. */
  list(area: HoloArea, prefix: string): Promise<StoredObject[]>;
  /**
   * Streams one object to a new local file (mode 0600), refusing anything larger than maxBytes (HoloStorageError status 413) and a
   * missing object (status 404). Memory stays bounded. Returns the size and metadata of what was read (HW4-B3 worker).
   */
  download(area: HoloArea, key: string, destPath: string, o: { maxBytes: number }): Promise<ObjectHead>;
  /**
   * Rendition delivery (HW4-B5): streams bytes [start, end] of a committed object in the PUBLISHED area only (quarantine and processing
   * objects are never readable this way). The object's total size must equal expectedSize (the verified manifest's bytes): a truncated or
   * replaced object is refused (HoloStorageError status 409); a missing one returns null. Memory stays bounded: the body is streamed, and
   * aborting `signal` (the client went away) stops the read.
   */
  readRange(area: "published", key: string, range: ByteRange, o: { expectedSize: number; signal?: AbortSignal }): Promise<ReadableStream<Uint8Array> | null>;
  /** Deletes every object (and staged block) under the prefix; returns how many objects were deleted. Idempotent. */
  deletePrefix(area: HoloArea, prefix: string): Promise<number>;
}
