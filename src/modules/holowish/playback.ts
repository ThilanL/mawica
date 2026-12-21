import "server-only";
import { db } from "@/lib/db";
import { verifyManifest } from "./manifest";
import { stackedPlane, type PlaneSize } from "@/components/cards/holowish/format";

/**
 * What the recipient player needs to know about a published HoloWish video (HW4-B6): plane sizes of each verified rendition, duration and
 * whether it has sound. Never a storage key, attempt id or hash. Null when the media is not READY or its manifest does not verify (the
 * card page then answers 404, as the delivery route would for every file).
 */
export type HoloPlayback = { mediaId: string; holo: PlaneSize; light: PlaneSize; flat: PlaneSize; durationMs: number; hasAudio: boolean };

export async function holoPlaybackInfo(mediaId: string): Promise<HoloPlayback | null> {
  const m = await db.cardMedia.findUnique({
    where: { id: mediaId },
    select: { id: true, kind: true, holoStatus: true, publishedAttemptId: true, renditions: true, sha256: true, byteSize: true, durationMs: true },
  });
  if (!m || m.kind !== "HOLO_VIDEO" || m.holoStatus !== "READY") return null;
  const v = verifyManifest(m);
  if (!v) return null;
  const holo = stackedPlane(v.renditions["holo.mp4"].width, v.renditions["holo.mp4"].height);
  const light = stackedPlane(v.renditions["holo-light.mp4"].width, v.renditions["holo-light.mp4"].height);
  if (!holo || !light) return null;
  const flat = { width: v.renditions["flat.mp4"].width, height: v.renditions["flat.mp4"].height };
  const raw = (m.renditions as { holo?: { hasAudio?: unknown; durationMs?: unknown } }).holo;
  const durationMs = typeof raw?.durationMs === "number" ? raw.durationMs : m.durationMs ?? 0;
  return { mediaId: m.id, holo, light, flat, durationMs, hasAudio: raw?.hasAudio === true };
}
