/**
 * HoloWish private storage layout (HW4-B2). Three separate logical areas (Azure: three private containers in one storage account):
 *
 *   quarantine  <mediaId>/<uploadGeneration>/source        the customer's upload, untrusted, never served
 *   processing  <mediaId>/<attemptId>/<file>               worker scratch output of ONE attempt (HW4-B3)
 *   published   <mediaId>/<attemptId>/<rendition>          verified renditions of ONE attempt (HW4-B3/B4)
 *
 * Every key starts with the media id, so deleting a media item is "delete every key under <mediaId>/" in each area. Every write is
 * conditional (create-only, If-None-Match: *): a generation or attempt directory is immutable once written. A new upload is a new
 * generation and every worker claim is a new attempt id, so a stale worker whose lease expired can only ever write under its OWN attempt id:
 * it cannot overwrite another attempt's verified rendition, and the database records which attempt was verified (publishedAttemptId).
 */
export type HoloArea = "quarantine" | "processing" | "published";
export const HOLO_AREAS: readonly HoloArea[] = ["quarantine", "processing", "published"];

/** Azure container per area (fixed names; the account comes from configuration). */
export const HOLO_CONTAINERS: Readonly<Record<HoloArea, string>> = Object.freeze({
  quarantine: "holo-quarantine",
  processing: "holo-processing",
  published: "holo-published",
});

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
export const UUID_RE = new RegExp(`^${UUID}$`);
/** Every key the store accepts: <uuid>/<uuid>/<name>. No "..", no leading slash, no other characters. */
export const HOLO_KEY_RE = new RegExp(`^${UUID}/${UUID}/[a-z0-9][a-z0-9._-]{0,63}$`);
/** Deletable / listable prefixes: a whole media item (<uuid>/) or one generation or attempt of it (<uuid>/<uuid>/). */
export const HOLO_PREFIX_RE = new RegExp(`^${UUID}/(${UUID}/)?$`);
export const RENDITION_NAMES = ["holo.mp4", "holo-light.mp4", "flat.mp4", "poster.webp"] as const;

function uuid(v: string, what: string): string {
  if (!UUID_RE.test(v)) throw new Error(`invalid ${what}`);
  return v;
}

export const quarantineKey = (mediaId: string, generation: string) => `${uuid(mediaId, "media id")}/${uuid(generation, "generation")}/source`;

export function processingKey(mediaId: string, attemptId: string, file: string): string {
  const k = `${uuid(mediaId, "media id")}/${uuid(attemptId, "attempt id")}/${file}`;
  if (!HOLO_KEY_RE.test(k)) throw new Error("invalid file name");
  return k;
}

export function publishedKey(mediaId: string, attemptId: string, rendition: (typeof RENDITION_NAMES)[number]): string {
  if (!RENDITION_NAMES.includes(rendition)) throw new Error("invalid rendition");
  return `${uuid(mediaId, "media id")}/${uuid(attemptId, "attempt id")}/${rendition}`;
}

export const mediaPrefix = (mediaId: string) => `${uuid(mediaId, "media id")}/`;
/** Everything one worker attempt (or one upload generation, in quarantine) wrote. */
export const attemptPrefix = (mediaId: string, attemptId: string) => `${uuid(mediaId, "media id")}/${uuid(attemptId, "attempt id")}/`;
/** The second key segment: the upload generation (quarantine) or the attempt id (processing, published). */
export const attemptIdOfKey = (key: string): string | null => (HOLO_KEY_RE.test(key) ? key.slice(37, 73) : null);

/** The media id a stored key belongs to, or null when the key is not one of ours. */
export const mediaIdOfKey = (key: string): string | null => (HOLO_KEY_RE.test(key) ? key.slice(0, 36) : null);
