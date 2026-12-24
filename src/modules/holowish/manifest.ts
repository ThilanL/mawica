/**
 * READY media rendition manifest (HW4-B5). The worker records `renditions` (format "mawica.holo.v1") when it finalises a media item, and the
 * database trigger (migration 20261223090000) already refuses a manifest whose keys do not belong to the verified attempt. This module is the
 * application-side re-check used by publishing and by rendition delivery: nothing is published or served unless the stored manifest parses
 * exactly, every key is the expected <mediaId>/<publishedAttemptId>/<rendition> key, and the recorded media facts agree with it.
 *
 * HW4-B6: flat.mp4 must be recorded as `background: "branded"` (the person over the Mawica backdrop), so the conventional fallback can never
 * expose the original background; media rendered before HW4-B6 therefore no longer verifies (local test data only).
 *
 * Pure (no I/O), so the route, the publishing transaction and the tests share one implementation. A manifest that fails here is treated as
 * "not available", never repaired.
 */
import { publishedKey, RENDITION_NAMES, UUID_RE } from "./paths";

export type RenditionName = (typeof RENDITION_NAMES)[number];
export const HOLO_MANIFEST_FORMAT = "mawica.holo.v1";

/** Manifest slot for each served file name (the URL segment is the file name, never the slot). */
export const RENDITION_SLOT: Readonly<Record<RenditionName, "holo" | "holoLight" | "flat" | "poster">> = Object.freeze({
  "holo.mp4": "holo",
  "holo-light.mp4": "holoLight",
  "flat.mp4": "flat",
  "poster.webp": "poster",
});

export const RENDITION_CONTENT_TYPE: Readonly<Record<RenditionName, "video/mp4" | "image/webp">> = Object.freeze({
  "holo.mp4": "video/mp4",
  "holo-light.mp4": "video/mp4",
  "flat.mp4": "video/mp4",
  "poster.webp": "image/webp",
});

/** Upper bounds per rendition, matching the worker's RENDER_POLICY.maxBytes (render.ts imports native modules, so the caps are repeated). */
export const RENDITION_MAX_BYTES: Readonly<Record<RenditionName, number>> = Object.freeze({
  "holo.mp4": 80 * 1024 * 1024,
  "holo-light.mp4": 25 * 1024 * 1024,
  "flat.mp4": 50 * 1024 * 1024,
  "poster.webp": 400 * 1024,
});

export type VerifiedRendition = { name: RenditionName; key: string; bytes: number; sha256: string; width: number; height: number; contentType: "video/mp4" | "image/webp" };
export type VerifiedManifest = { attemptId: string; renditions: Readonly<Record<RenditionName, VerifiedRendition>> };

export type ManifestSource = {
  id: string;
  publishedAttemptId: string | null;
  renditions: unknown;
  sha256: string | null;
  byteSize: number | null;
};

const SHA_RE = /^[0-9a-f]{64}$/;
const posInt = (v: unknown, max = Number.MAX_SAFE_INTEGER): v is number => typeof v === "number" && Number.isInteger(v) && v > 0 && v <= max;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Returns the verified manifest, or null when anything is missing, malformed, belongs to another media item or attempt, exceeds its size cap
 * or disagrees with the media row's recorded facts (sha256 and byteSize equal the holo rendition's, as the READY trigger requires).
 */
export function verifyManifest(m: ManifestSource): VerifiedManifest | null {
  if (!UUID_RE.test(m.id) || !m.publishedAttemptId || !UUID_RE.test(m.publishedAttemptId)) return null;
  const r = m.renditions;
  if (!isObj(r) || r.format !== HOLO_MANIFEST_FORMAT) return null;
  const out = {} as Record<RenditionName, VerifiedRendition>;
  for (const name of RENDITION_NAMES) {
    const slot = r[RENDITION_SLOT[name]];
    if (!isObj(slot)) return null;
    if (slot.key !== publishedKey(m.id, m.publishedAttemptId, name)) return null;
    if (typeof slot.sha256 !== "string" || !SHA_RE.test(slot.sha256)) return null;
    if (!posInt(slot.bytes, RENDITION_MAX_BYTES[name]) || !posInt(slot.width, 8192) || !posInt(slot.height, 8192)) return null;
    const contentType = RENDITION_CONTENT_TYPE[name];
    if (name === "poster.webp") {
      if (slot.contentType !== "image/webp") return null;
    } else {
      if (slot.codec !== "h264") return null;
      if (slot.layout !== (name === "flat.mp4" ? "flat" : "stacked-colour-alpha")) return null;
      // HW4-B6: the fallback must be the branded composite. An original-background flat.mp4 (HW4-B4/B5 renders) is never published or served.
      if (name === "flat.mp4" && slot.background !== "branded") return null;
    }
    out[name] = { name, key: slot.key, bytes: slot.bytes, sha256: slot.sha256, width: slot.width, height: slot.height, contentType };
  }
  if (m.sha256 !== out["holo.mp4"].sha256 || m.byteSize !== out["holo.mp4"].bytes) return null;
  return { attemptId: m.publishedAttemptId, renditions: Object.freeze(out) };
}

export const isRenditionName = (v: string): v is RenditionName => (RENDITION_NAMES as readonly string[]).includes(v);
