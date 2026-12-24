/**
 * HoloWish recipient player: pure helpers (HW4-B6). Everything here is deterministic and unit-tested; the browser only feeds it measurements.
 *
 * The `mawica.holo.v1` stacked frame (HW4-B4 report, section 4):
 *
 *   rows 0 .. H-1          colour plane, RGB premultiplied by alpha (transparent = black)
 *   rows H .. H+15         guard band, black
 *   rows H+16 .. 2H+15     alpha plane, alpha as luma (the browser's limited-to-full range conversion leaves alpha in .r, 0..1)
 *
 * A VideoTexture is uploaded with flipY = true, so texture v = 1 is the TOP row of the frame. For a point on the person plane with uv
 * (u, v), v = 1 at the top of the plane:
 *   colour  v_tex = 1 - (1 - v) * H / T
 *   alpha   v_tex = v * H / T                   (T = 2H + 16, the full frame height)
 * and both are clamped half a texel inside their own plane, so bilinear filtering never reads the guard band or the other plane.
 */
import { connectionIsSlow, type ConnectionInfo } from "@/components/cards/video/rendition";

export const HOLO_GUARD_PX = 16;

export type PlaneSize = { width: number; height: number };

/** The plane inside a stacked frame, or null when the frame cannot be a mawica.holo.v1 frame. */
export function stackedPlane(frameWidth: number, frameHeight: number, guard = HOLO_GUARD_PX): PlaneSize | null {
  if (!Number.isInteger(frameWidth) || !Number.isInteger(frameHeight) || frameWidth <= 0) return null;
  const h = (frameHeight - guard) / 2;
  if (!Number.isInteger(h) || h <= 0 || h % 2 !== 0 || frameWidth % 2 !== 0) return null;
  return { width: frameWidth, height: h };
}

/** Texture-space sampling window for each plane (used by the shader and by tests that check the guard band is never sampled). */
export function planeSampling(plane: PlaneSize, guard = HOLO_GUARD_PX) {
  const T = plane.height * 2 + guard, H = plane.height, W = plane.width;
  return {
    total: T,
    u: [0.5 / W, 1 - 0.5 / W] as const,
    colourV: [1 - (H - 0.5) / T, 1 - 0.5 / T] as const,
    alphaV: [0.5 / T, (H - 0.5) / T] as const,
    /** Plane v (1 = top) to texture v. */
    colour: (v: number) => 1 - (1 - v) * (H / T),
    alpha: (v: number) => v * (H / T),
  };
}

/**
 * Checks one decoded frame (RGBA, drawn to a canvas at `scale`) against the stacked layout, so "the browser said it can play H.264" is never
 * taken as proof that this file decodes correctly. Returns the first failing reason, or ok.
 *   - the guard band is dark;
 *   - the alpha plane is neutral grey (chroma 128 → R = G = B);
 *   - premultiplied colour: where alpha is ~0 the colour plane is ~black (no background survived).
 */
export function checkStackedFrame(rgba: Uint8ClampedArray | Uint8Array, width: number, height: number, plane: PlaneSize, guard = HOLO_GUARD_PX):
  { ok: true; coverage: number } | { ok: false; reason: "size" | "guard" | "alpha-chroma" | "premultiplied" } {
  if (rgba.length !== width * height * 4) return { ok: false, reason: "size" };
  const sy = height / (plane.height * 2 + guard);
  const planeRows = Math.floor(plane.height * sy);
  const guardMid = Math.floor((plane.height + guard / 2) * sy);
  const alphaTop = Math.ceil((plane.height + guard) * sy);
  const px = (x: number, y: number) => { const i = (y * width + x) * 4; return [rgba[i], rgba[i + 1], rgba[i + 2]] as const; };
  // Guard band: the middle row, away from scaling bleed.
  let g = 0;
  for (let x = 0; x < width; x++) { const [r, gg, b] = px(x, guardMid); g += (r + gg + b) / 3; }
  if (g / width > 40) return { ok: false, reason: "guard" };
  // Alpha plane: neutral, and paired with the colour plane row by row.
  let chroma = 0, n = 0, dirty = 0, empty = 0, opaque = 0;
  const step = Math.max(1, Math.floor(planeRows / 48));
  for (let y = 1; y < planeRows - 1; y += step) {
    const ay = alphaTop + y;
    if (ay >= height) break;
    for (let x = 1; x < width - 1; x += Math.max(1, Math.floor(width / 48))) {
      const [r, gg, b] = px(x, ay);
      chroma += Math.abs(r - gg) + Math.abs(gg - b); n++;
      const a = (r + gg + b) / 3 / 255;
      if (a > 0.5) opaque++;
      if (a < 0.04) {
        empty++;
        const [cr, cg, cb] = px(x, y);
        if ((cr + cg + cb) / 3 > 48) dirty++;
      }
    }
  }
  if (n === 0) return { ok: false, reason: "size" };
  if (chroma / n > 18) return { ok: false, reason: "alpha-chroma" };
  if (empty > 20 && dirty / empty > 0.08) return { ok: false, reason: "premultiplied" };
  return { ok: true, coverage: opaque / n };
}

export type HoloRendition = "holo" | "holo-light";
/** Which hologram file to start with: the light one on Save-Data / 2G (the same strong signals as video cards) or on low-memory devices. */
export function initialHoloRendition(c: ConnectionInfo, deviceMemoryGb?: number): HoloRendition {
  if (connectionIsSlow(c)) return "holo-light";
  if (typeof deviceMemoryGb === "number" && deviceMemoryGb > 0 && deviceMemoryGb <= 2) return "holo-light";
  return "holo";
}

export const renditionFile = (r: HoloRendition | "flat") => (r === "holo" ? "holo.mp4" : r === "holo-light" ? "holo-light.mp4" : "flat.mp4");

export type HoloRenderer = "webgl" | "webgl-static" | "fallback";
export type FallbackReason = "no-webgl" | "context-lost" | "low-performance" | "decode" | "error" | "chosen";
/** The 3D HoloDock unless anything says the device cannot show it well; reduced motion keeps 3D but without animation. */
export function holoRenderer(o: { webgl: boolean; reducedMotion: boolean; fallback: FallbackReason | null }): HoloRenderer {
  if (!o.webgl || o.fallback) return "fallback";
  return o.reducedMotion ? "webgl-static" : "webgl";
}

const clamp01 = (x: number) => Math.min(1, Math.max(0, x));
const ease = (x: number) => { const t = clamp01(x); return t * t * (3 - 2 * t); };
const span = (t: number, a: number, b: number) => ease((t - a) / (b - a));

/** Seconds from "Open your wish" until the person is fully present (the video starts at VIDEO_START_S). */
export const REVEAL_S = 3.4;
export const VIDEO_START_S = 2.7;

/**
 * The reveal, as intensities in 0..1 at time t (seconds since Open). Pure, so the scene, the static (reduced motion) render and tests agree.
 * Reduced motion jumps to the end state.
 */
export function revealAt(t: number, reduced = false) {
  if (reduced) return { dock: 1, leds: 1, ledSweep: 1, beam: 1, person: 1, camera: 1 };
  return {
    dock: span(t, 0, 1.0),          // the dock rises out of the dark
    leds: span(t, 0.5, 1.5),        // LED ring lights
    ledSweep: clamp01((t - 0.5) / 1.0), // which LEDs are on (a sweep around the ring)
    beam: span(t, 1.3, 2.4),        // projection beam
    person: span(t, 2.3, REVEAL_S), // the person materialises (bottom to top)
    camera: span(t, 0, REVEAL_S),   // camera settles from close to the framed view
  };
}

/** How big the person stands above the dock (scene units), keeping the video's aspect ratio for portrait and landscape. */
export function personSize(plane: PlaneSize, maxHeight = 2.05, maxWidth = 2.7): { width: number; height: number } {
  const aspect = plane.width / plane.height;
  let h = maxHeight, w = h * aspect;
  if (w > maxWidth) { w = maxWidth; h = w / aspect; }
  return { width: w, height: h };
}

/** Rotation about Y that keeps the person facing the camera (cylindrical billboard: upright, never tilted). */
export function faceCamera(camX: number, camZ: number, x = 0, z = 0): number {
  return Math.atan2(camX - x, camZ - z);
}

export const formatClock = (s: number) => {
  const v = Math.max(0, Math.floor(Number.isFinite(s) ? s : 0));
  return `${Math.floor(v / 60)}:${String(v % 60).padStart(2, "0")}`;
};
