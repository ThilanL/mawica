// HoloWish AR (HW5): pure decisions shared by the recipient page, the WebXR session and the tests. No three.js, no DOM.
import type { ArRoute } from "../arSupport";
import type { FallbackReason } from "./format";

/**
 * Real-world size: one scene unit (the HoloDock's radius) in metres. A 30 cm dock with a projection about 31 cm tall: the classic tabletop
 * hologram, which reads well on a table or on the floor and stays inside what phone tracking holds steadily at arm's length.
 */
export const AR_UNIT_M = 0.15;

/**
 * Which AR the recipient is offered on a HoloWish card. Capability first (WebXR `isSessionSupported("immersive-ar")` and Quick Look
 * `relList.supports("ar")`, decided by the existing `chooseArRoute`), never the user-agent alone.
 *   "webxr"            Android Chrome (ARCore): the personalised video hologram in the room.
 *   "dock-preview"     iPhone/iPad Quick Look: the HoloDock only, labelled as a preview. Quick Look cannot play our stacked colour-and-alpha video
 *                      (no custom shaders, no video textures in USDZ), so it is never presented as the hologram.
 *   "desktop"/"in-app" the existing help (QR code to open on a phone / open in Safari or Chrome).
 *   null               no AR entry point.
 * The hologram needs the stacked file to have decoded and the GPU to keep up: after a decode, error, context-loss or low-performance fallback
 * the WebXR hologram is not offered (the dock preview and the help do not depend on it).
 */
export type HoloArOffer = "webxr" | "dock-preview" | "desktop" | "in-app" | null;

export function holoArOffer(route: ArRoute, fallback: FallbackReason | null): HoloArOffer {
  if (route === "webxr") return fallback === null || fallback === "chosen" ? "webxr" : null;
  if (route === "quicklook") return "dock-preview";
  return route;
}

/** What the AR overlay shows. */
export type HoloArState = "starting" | "scanning" | "ready" | "placed" | "playing" | "tracking-lost" | "ended" | "error";

export const HOLO_AR_HINT: Partial<Record<HoloArState, string>> = {
  starting: "Starting AR…",
  scanning: "Move your phone slowly to find a table or the floor",
  ready: "Tap to place your HoloDock",
  "tracking-lost": "Point your phone back at the HoloDock",
};

/** A clear, non-technical message for a failed `requestSession` (or a session that cannot find surfaces). */
export function holoArError(name: string | undefined): string {
  if (name === "NotAllowedError" || name === "SecurityError") return "AR needs permission to use your camera for this view. Tap View in AR to try again.";
  if (name === "NotSupportedError") return "This phone can't show AR here. Your HoloWish plays on the card.";
  if (name === "no-hit-test") return "This phone can't find surfaces for AR. Your HoloWish plays on the card.";
  return "AR couldn't start. Your HoloWish plays on the card.";
}

/** State transitions of the live session (pure, so the overlay and the tests agree). */
export function nextArState(s: HoloArState, e: { hit?: boolean; placed?: boolean; tracking?: boolean; videoStarted?: boolean }): HoloArState {
  if (s === "ended" || s === "error") return s;
  if (e.tracking === false) return "tracking-lost";
  if (s === "tracking-lost") return e.placed ? (e.videoStarted ? "playing" : "placed") : e.hit ? "ready" : "scanning";
  if (e.placed) return e.videoStarted ? "playing" : "placed";
  if (s === "starting" || s === "scanning" || s === "ready") return e.hit ? "ready" : "scanning";
  return s;
}
