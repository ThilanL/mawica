/**
 * Which file a video card plays. The full-quality video is the default everywhere; the light rendition (480×840, about 1 Mbps) is
 * used only when the connection cannot carry the full one smoothly:
 *   - up front, only on strong signals: Save-Data, or a 2G connection (Network Information API: Chrome and Android browsers).
 *     Chrome's "3g" label and downlink figure are estimates that also appear on good connections (a 1.4 s round-trip "3g" was
 *     reported on a fast desktop during VC6A checks), so they never downgrade anyone up front;
 *   - measured: when the full video has not started STALL_SWITCH_MS after Play, stalls that long while playing, or stalls a
 *     STALLS_BEFORE_SWITCH-th time (every browser, including iPhone Safari, which reports nothing). A connection that plays the full
 *     video without stalling never switches.
 * Switching keeps the playback position, so the recipient sees one continuous card. Catalogue previews always use the light file.
 */
import type { VideoCardAsset } from "@/modules/templates/video-types";

export type Rendition = "full" | "light";
export type ConnectionInfo = { saveData?: boolean; effectiveType?: string; downlink?: number } | null | undefined;

export const SLOW_EFFECTIVE_TYPES = ["slow-2g", "2g"] as const;
/** How long the full video may wait for data (to start, or after a stall) before playback moves to the light rendition (once). */
export const STALL_SWITCH_MS = 2000;
/** Stalls (after playback has started) that move playback to the light rendition straight away, however short they were. */
export const STALLS_BEFORE_SWITCH = 2;

export function connectionIsSlow(c: ConnectionInfo): boolean {
  if (!c) return false; // unknown (Safari, Firefox): start with full quality; the stall rule still protects playback
  if (c.saveData) return true;
  return !!c.effectiveType && (SLOW_EFFECTIVE_TYPES as readonly string[]).includes(c.effectiveType);
}

export function initialRendition(asset: Pick<VideoCardAsset, "light">, c: ConnectionInfo): Rendition {
  return asset.light && connectionIsSlow(c) ? "light" : "full";
}

export function renditionSrc(asset: Pick<VideoCardAsset, "video" | "light">, r: Rendition): string {
  return r === "light" && asset.light ? asset.light.src : asset.video.src;
}

export function browserConnection(): ConnectionInfo {
  if (typeof navigator === "undefined") return null;
  return (navigator as Navigator & { connection?: ConnectionInfo }).connection ?? null;
}
