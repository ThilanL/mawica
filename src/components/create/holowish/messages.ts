/**
 * Customer-facing HoloWish creator copy and client-side pre-checks (HW4-B5). Pure, so it is unit-tested.
 *
 * The pre-checks are a courtesy only, to save a wasted upload: the server never trusts the browser's type, size or duration. The isolated
 * worker measures the real duration, dimensions and codec, and publishing re-checks the verified facts.
 */
import { HOLO_LIMITS, type HoloContentType, type HoloTier } from "@/modules/holowish/limits";

export type UploadStage = "uploading" | "queued" | "checking" | "creating" | "finishing" | "ready" | "failed" | "rejected";

/** Meaningful stage names. No percentages: processing time depends on the video and is never estimated. */
export const STAGE_LABEL: Record<UploadStage, string> = {
  uploading: "Uploading your video",
  queued: "Waiting for a free studio",
  checking: "Checking your video",
  creating: "Creating your hologram",
  finishing: "Final checks",
  ready: "Ready to preview",
  failed: "Something went wrong",
  rejected: "We couldn't use this video",
};

export const PROCESSING_ORDER: readonly UploadStage[] = ["queued", "checking", "creating", "finishing", "ready"];

export const RECORDING_TIPS = [
  "Record in good, even lighting, with the light in front of you rather than behind.",
  "Face the camera and keep the phone steady, upright or sideways.",
  "Make sure you (and anyone with you) fill a good part of the frame, from the waist or chest up.",
] as const;

export const GROUP_GUIDANCE =
  "Group videos are welcome. Everyone visible in the video may appear in the greeting, so make sure you have permission from each person to share it.";

export function requirementsText(tier: HoloTier): string {
  const secs = HOLO_LIMITS.maxDurationMs[tier] / 1000;
  return `MP4, MOV or WebM, up to ${Math.round(HOLO_LIMITS.maxUploadBytes / (1024 * 1024))} MB and ${secs} seconds long, at least ${HOLO_LIMITS.minShortEdgePx} pixels on the short side.`;
}

const EXT_TYPES: Record<string, HoloContentType> = { mp4: "video/mp4", m4v: "video/mp4", mov: "video/quicktime", qt: "video/quicktime", webm: "video/webm" };

/** The declared type for a picked file: its browser-reported type when allowed, otherwise inferred from the extension. */
export function declaredType(file: { name: string; type: string }): HoloContentType | null {
  const t = file.type.split(";")[0].trim().toLowerCase();
  if ((HOLO_LIMITS.contentTypes as readonly string[]).includes(t)) return t as HoloContentType;
  if (t && !t.startsWith("video/") && t !== "application/octet-stream") return null;
  const ext = /\.([a-z0-9]+)$/i.exec(file.name)?.[1]?.toLowerCase();
  return ext ? EXT_TYPES[ext] ?? null : null;
}

export type PrecheckResult = { ok: true; contentType: HoloContentType } | { ok: false; message: string };

/** Type and size from the File object; duration only when the browser could read it (advisory: the worker measures the real one). */
export function precheck(file: { name: string; type: string; size: number }, tier: HoloTier, durationSeconds: number | null): PrecheckResult {
  const contentType = declaredType(file);
  if (!contentType) return { ok: false, message: "Please choose an MP4, MOV or WebM video." };
  if (file.size < HOLO_LIMITS.minUploadBytes) return { ok: false, message: "That file is too small to be a video." };
  if (file.size > HOLO_LIMITS.maxUploadBytes) return { ok: false, message: `That video is larger than ${Math.round(HOLO_LIMITS.maxUploadBytes / (1024 * 1024))} MB. Try a shorter clip, or record at 1080p instead of 4K.` };
  const max = HOLO_LIMITS.maxDurationMs[tier] / 1000;
  if (durationSeconds !== null && Number.isFinite(durationSeconds) && durationSeconds > max + 0.5) {
    return { ok: false, message: `That video is about ${Math.round(durationSeconds)} seconds long. This card takes up to ${max} seconds: trim it and try again.` };
  }
  return { ok: true, contentType };
}

/** User-safe explanations for the worker's failure codes. Unknown codes get a general message (codes are never shown raw). */
export function failureMessage(code: string | null, tier: HoloTier): { title: string; detail: string; tips?: readonly string[]; retrySameFile: boolean } {
  const max = HOLO_LIMITS.maxDurationMs[tier] / 1000;
  switch (code) {
    case "NO_USABLE_FOREGROUND":
      return { title: "We couldn't find a clear person in this video", detail: "The hologram needs to see you clearly for most of the clip.", tips: RECORDING_TIPS, retrySameFile: false };
    case "DURATION_TOO_LONG":
      return { title: "This video is too long", detail: `This card takes videos up to ${max} seconds. Trim it and upload again.`, retrySameFile: false };
    case "DURATION_TOO_SHORT":
      return { title: "This video is too short", detail: "Record at least a couple of seconds for your wish.", retrySameFile: false };
    case "RESOLUTION_TOO_LOW":
      return { title: "This video is too small", detail: `Please use a video at least ${HOLO_LIMITS.minShortEdgePx} pixels on its short side. Most phones record far more than this.`, retrySameFile: false };
    case "RESOLUTION_TOO_HIGH":
    case "FRAME_RATE_TOO_HIGH":
      return { title: "This video's format isn't supported", detail: "Please record at a standard setting, such as 1080p at 30 or 60 frames per second, and upload again.", retrySameFile: false };
    case "UNSUPPORTED_CODEC":
    case "CONTAINER_MISMATCH":
    case "NO_VIDEO_STREAM":
    case "TOO_MANY_STREAMS":
    case "MALFORMED_MEDIA":
    case "SIZE_MISMATCH":
      return { title: "We couldn't read this video", detail: "Please upload a video straight from your phone's camera, as MP4 or MOV.", retrySameFile: false };
    default:
      return { title: "We couldn't finish your hologram", detail: "This wasn't your fault. Please upload your video again; nothing has been charged.", retrySameFile: true };
  }
}

/** Upload-request failures that are worth retrying with the same file (network, server busy, storage hiccup). */
export const retryableStatus = (status: number) => status === 0 || status === 408 || status === 429 || status >= 500;
