// HoloWish AR (HW5): pure decisions shared by the recipient page, the WebXR session and the tests. No three.js, no DOM.
import type { ArRoute } from "../arSupport";
import type { FallbackReason } from "./format";

/**
 * Real-world size: one scene unit (the HoloDock's radius) in metres. A 30 cm dock with a projection about 31 cm tall: the classic tabletop
 * hologram, which reads well on a table or on the floor and stays inside what phone tracking holds steadily at arm's length.
 */
export const AR_UNIT_M = 0.15;

/**
 * Which "see it in your room" experience a HoloWish recipient is offered. Capability first (WebXR `isSessionSupported("immersive-ar")`, Quick
 * Look `relList.supports("ar")`, camera API), never the user-agent alone.
 *   "webxr"            Android Chrome (ARCore): FULL SPATIAL AR. The personalised video hologram stays where it was placed as the phone moves.
 *   "camera"           iPhone, iPad and phones without WebXR AR (HW9): CAMERA VIEW, not spatial AR. The same personalised hologram, video and
 *                      voice, drawn over the live camera picture. It holds its place while the phone turns, not while the recipient walks.
 *                      Offered only where the server allows the camera on the card page (camera-view.ts).
 *   "dock-preview"     Quick Look without the camera view: the HoloDock only, always labelled as having no video. Quick Look cannot run our
 *                      stacked colour-and-alpha shader, so it is never presented as the hologram.
 *   "desktop"/"in-app" the existing help (QR code to open on a phone / open in Safari or Chrome).
 *   null               no entry point.
 * The hologram needs the stacked file to have decoded and the GPU to keep up: after a decode, error, context-loss or low-performance fallback
 * neither hologram view is offered (the dock preview and the help do not depend on it).
 */
export type HoloArOffer = "webxr" | "camera" | "dock-preview" | "desktop" | "in-app" | null;

export function holoArOffer(route: ArRoute, fallback: FallbackReason | null, camera = false): HoloArOffer {
  const hologram = fallback === null || fallback === "chosen";
  if (route === "webxr") return hologram ? "webxr" : null;
  if (camera && hologram && (route === "quicklook" || route === null)) return "camera";
  if (route === "quicklook") return "dock-preview";
  return route;
}

/** The camera view can be tried here: the server allows it, a phone or tablet (never a computer), with a camera API, outside in-app browsers. */
export function cameraViewPossible(o: { allowed: boolean; mediaDevices: boolean; phone: boolean; inApp: boolean }): boolean {
  return o.allowed && o.mediaDevices && o.phone && !o.inApp;
}

/** What the AR overlay shows. */
export type HoloArState = "starting" | "scanning" | "ready" | "placed" | "playing" | "tracking-lost" | "ended" | "error";

export const HOLO_AR_HINT: Partial<Record<HoloArState, string>> = {
  starting: "Starting AR…",
  scanning: "Move your phone slowly to find a table or the floor",
  ready: "Tap to place your HoloDock",
  "tracking-lost": "Point your phone back at the HoloDock",
};

/** Camera view wording: it does not find surfaces, so it never says that it does. */
export const HOLO_CAMERA_HINT: Partial<Record<HoloArState, string>> = {
  starting: "Opening your camera…",
  scanning: "Point your phone down at a table or the floor",
  ready: "Tap to place your HoloDock",
};

/** A clear, non-technical message for a camera view that could not start (getUserMedia error names) or that stopped. */
export function holoCameraError(name: string | undefined): string {
  if (name === "NotAllowedError" || name === "SecurityError") return "The camera view needs your camera. Allow it in your browser's settings for this site, then try again.";
  if (name === "NotFoundError" || name === "OverconstrainedError" || name === "NotSupportedError") return "This device has no camera we can use. Your HoloWish plays on the card.";
  if (name === "NotReadableError" || name === "AbortError") return "Another app is using your camera. Close it and try again.";
  if (name === "camera-stopped") return "Your camera stopped. Open the camera view again to continue.";
  return "The camera view couldn't start. Your HoloWish plays on the card.";
}

/** What to tell the recipient about the video while they are in AR (the card's own messages are covered by the camera). */
export type HoloArVideoNote = "loading" | "needs-tap" | "failed" | null;
export const HOLO_AR_VIDEO_NOTE: Record<Exclude<HoloArVideoNote, null>, string> = {
  loading: "Loading your video…",
  "needs-tap": "Tap Play to start your video",
  failed: "The video couldn't load. Exit to see your message.",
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

// ---- Camera view geometry (HW9; pure) --------------------------------------------------------------------------------------------
/** The view assumes a surface this far below the phone (a table for someone standing, or the floor for someone seated). Nothing is measured. */
export const CAMERA_SURFACE_BELOW_M = 0.55;
export const CAMERA_MIN_DISTANCE_M = 0.45;
export const CAMERA_MAX_DISTANCE_M = 2.2;
export const CAMERA_SCALE = { min: 0.4, max: 3 } as const;

/** Where a viewing ray (direction, phone at the origin) meets the assumed surface, or null when it points level or up. Distance is limited. */
export function surfacePoint(dir: { x: number; y: number; z: number }, below = CAMERA_SURFACE_BELOW_M): { x: number; z: number } | null {
  if (!(dir.y < -0.12)) return null;
  const k = below / -dir.y, x = dir.x * k, z = dir.z * k, d = Math.hypot(x, z);
  if (d < 1e-6) return { x: 0, z: -CAMERA_MIN_DISTANCE_M };
  const c = Math.min(CAMERA_MAX_DISTANCE_M, Math.max(CAMERA_MIN_DISTANCE_M, d)) / d;
  return { x: x * c, z: z * c };
}

export const clampScale = (s: number) => Math.min(CAMERA_SCALE.max, Math.max(CAMERA_SCALE.min, Number.isFinite(s) ? s : 1));
