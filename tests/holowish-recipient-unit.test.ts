// HW4-B6: the HoloWish recipient player's pure logic (format.ts) and shader contract. No DOM, no GPU.
import { describe, expect, it } from "vitest";
import {
  HOLO_GUARD_PX, REVEAL_S, VIDEO_START_S, checkStackedFrame, faceCamera, formatClock, holoRenderer, initialHoloRendition, personSize, planeSampling,
  renditionFile, revealAt, stackedPlane,
} from "@/components/cards/holowish/format";
import { HOLO_SHADER_SOURCE, createHoloMaterial } from "@/components/cards/premium3d/holowish/holo-material";
import * as THREE from "three";

/** A synthetic decoded stacked frame (RGBA), as a canvas would return it: a person block with alpha 1, premultiplied colour. */
function frame(w: number, planeH: number, opts: { guardLuma?: number; alphaTint?: number; backgroundLeak?: number } = {}) {
  const h = planeH * 2 + HOLO_GUARD_PX;
  const d = new Uint8ClampedArray(w * h * 4);
  const set = (x: number, y: number, r: number, g: number, b: number) => { const i = (y * w + x) * 4; d[i] = r; d[i + 1] = g; d[i + 2] = b; d[i + 3] = 255; };
  const inPerson = (x: number, y: number) => x > w * 0.3 && x < w * 0.7 && y > planeH * 0.25 && y < planeH * 0.95;
  for (let y = 0; y < planeH; y++) for (let x = 0; x < w; x++) {
    if (inPerson(x, y)) set(x, y, 200, 150, 120);
    else set(x, y, opts.backgroundLeak ?? 0, opts.backgroundLeak ?? 0, opts.backgroundLeak ?? 0);
  }
  for (let y = planeH; y < planeH + HOLO_GUARD_PX; y++) for (let x = 0; x < w; x++) set(x, y, opts.guardLuma ?? 0, opts.guardLuma ?? 0, opts.guardLuma ?? 0);
  for (let y = 0; y < planeH; y++) for (let x = 0; x < w; x++) {
    const a = inPerson(x, y) ? 255 : 0;
    set(x, planeH + HOLO_GUARD_PX + y, a, Math.max(0, a - (opts.alphaTint ?? 0)), a);
  }
  return { d, w, h };
}

describe("mawica.holo.v1 geometry", () => {
  it("derives the plane from a decoded stacked frame (portrait, landscape, light) and rejects frames that cannot be one", () => {
    expect(stackedPlane(720, 2576)).toEqual({ width: 720, height: 1280 });
    expect(stackedPlane(1280, 1456)).toEqual({ width: 1280, height: 720 });
    expect(stackedPlane(432, 1552)).toEqual({ width: 432, height: 768 });
    expect(stackedPlane(768, 880)).toEqual({ width: 768, height: 432 });
    for (const [w, h] of [[720, 2577], [721, 2576], [0, 2576], [720, 16], [720, 2578]]) expect(stackedPlane(w, h)).toBeNull();
    // Geometry alone cannot tell a flat 720x1280 frame from a stacked one (it parses as a 720x632 plane), which is why the player also
    // requires the decoded plane to equal the verified manifest's plane before using a file (HoloWishExperience.verifyDecode).
    expect(stackedPlane(720, 1280)).toEqual({ width: 720, height: 632 });
  });

  it("samples each plane half a texel inside its own rows: never the guard band, never the other plane, top row of the plane at v = 1", () => {
    for (const plane of [{ width: 720, height: 1280 }, { width: 1280, height: 720 }, { width: 432, height: 768 }]) {
      const s = planeSampling(plane);
      const T = s.total, H = plane.height;
      const row = (vTex: number) => (1 - vTex) * T; // flipY: texture v to frame row (0 = top)
      // Colour window: rows 0.5 .. H-0.5 (texel centres of the colour plane only).
      expect(row(s.colourV[1])).toBeCloseTo(0.5, 6);
      expect(row(s.colourV[0])).toBeCloseTo(H - 0.5, 6);
      // Alpha window: rows H+16+0.5 .. 2H+16-0.5.
      expect(row(s.alphaV[1])).toBeCloseTo(H + HOLO_GUARD_PX + 0.5, 6);
      expect(row(s.alphaV[0])).toBeCloseTo(2 * H + HOLO_GUARD_PX - 0.5, 6);
      // A bilinear tap at either window edge reaches at most half a texel further: still outside the guard band [H, H+16).
      expect(row(s.colourV[0]) + 0.5).toBeLessThanOrEqual(H);
      expect(row(s.alphaV[1]) - 0.5).toBeGreaterThanOrEqual(H + HOLO_GUARD_PX);
      // The same plane point maps to the same row in both planes (frame lock between colour and alpha).
      for (const v of [0.1, 0.5, 0.9]) expect(row(s.alpha(v)) - row(s.colour(v))).toBeCloseTo(H + HOLO_GUARD_PX, 6);
      expect(s.u[0]).toBeCloseTo(0.5 / plane.width, 9);
    }
  });

  it("the shader uses exactly that mapping, premultiplied blending, no tone mapping and no colour conversion", () => {
    const f = HOLO_SHADER_SOURCE.fragment;
    expect(f).toContain("1.0 - (1.0 - vUv.y) * H / T");
    expect(f).toContain("vUv.y * H / T");
    expect(f).toContain("0.5 / T");
    expect(f).not.toMatch(/colorspace_fragment|tonemapping_fragment|sRGBTransfer|LinearToSRGB/);
    const m = createHoloMaterial();
    expect([m.blending, m.blendSrc, m.blendDst, m.toneMapped, m.depthWrite, m.transparent]).toEqual([THREE.CustomBlending, THREE.OneFactor, THREE.OneMinusSrcAlphaFactor, false, false, true]);
    expect(m.uniforms.uGuard.value).toBe(16);
    m.dispose();
  });
});

describe("decoded-frame check (playback is verified, not assumed from codec support)", () => {
  it("accepts a correctly decoded stacked frame and reports coverage", () => {
    const { d, w, h } = frame(180, 320);
    const r = checkStackedFrame(d, w, h, { width: 720, height: 1280 });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.coverage).toBeGreaterThan(0.2);
  });
  it("rejects a bright guard band, tinted alpha (wrong decode), an unpremultiplied background and a wrong buffer size", () => {
    const plane = { width: 720, height: 1280 };
    const g = frame(180, 320, { guardLuma: 120 });
    expect(checkStackedFrame(g.d, g.w, g.h, plane)).toEqual({ ok: false, reason: "guard" });
    const a = frame(180, 320, { alphaTint: 60 });
    expect(checkStackedFrame(a.d, a.w, a.h, plane)).toEqual({ ok: false, reason: "alpha-chroma" });
    const b = frame(180, 320, { backgroundLeak: 140 });
    expect(checkStackedFrame(b.d, b.w, b.h, plane)).toEqual({ ok: false, reason: "premultiplied" });
    expect(checkStackedFrame(new Uint8ClampedArray(10), 180, 656, plane)).toEqual({ ok: false, reason: "size" });
  });
});

describe("rendition and renderer choice", () => {
  it("starts on the light hologram only on strong signals (Save-Data, 2G, <= 2 GB memory)", () => {
    expect(initialHoloRendition(null)).toBe("holo");
    expect(initialHoloRendition({ effectiveType: "4g" }, 8)).toBe("holo");
    expect(initialHoloRendition({ effectiveType: "3g" })).toBe("holo");
    expect(initialHoloRendition({ saveData: true })).toBe("holo-light");
    expect(initialHoloRendition({ effectiveType: "2g" })).toBe("holo-light");
    expect(initialHoloRendition(null, 2)).toBe("holo-light");
    expect(initialHoloRendition(null, 4)).toBe("holo");
    expect([renditionFile("holo"), renditionFile("holo-light"), renditionFile("flat")]).toEqual(["holo.mp4", "holo-light.mp4", "flat.mp4"]);
  });
  it("falls back to the branded video for no WebGL and every fallback reason; reduced motion keeps a still 3D dock", () => {
    expect(holoRenderer({ webgl: true, reducedMotion: false, fallback: null })).toBe("webgl");
    expect(holoRenderer({ webgl: true, reducedMotion: true, fallback: null })).toBe("webgl-static");
    expect(holoRenderer({ webgl: false, reducedMotion: false, fallback: null })).toBe("fallback");
    for (const r of ["context-lost", "low-performance", "decode", "error", "chosen"] as const) expect(holoRenderer({ webgl: true, reducedMotion: false, fallback: r })).toBe("fallback");
  });
});

describe("reveal and staging", () => {
  it("lights the dock, then the beam, then the sender; the video starts before the sender is complete; reduced motion is the end state", () => {
    const at = (t: number) => revealAt(t);
    expect(at(0)).toMatchObject({ dock: 0, leds: 0, beam: 0, person: 0 });
    expect(at(1.0).dock).toBe(1);
    expect(at(1.2).beam).toBe(0);
    expect(at(2.0).person).toBe(0);
    expect(at(REVEAL_S)).toMatchObject({ dock: 1, leds: 1, beam: 1, person: 1, camera: 1 });
    expect(VIDEO_START_S).toBeLessThan(REVEAL_S);
    expect(at(VIDEO_START_S).person).toBeGreaterThan(0);
    let prev = -1;
    for (let t = 0; t <= REVEAL_S; t += 0.05) { const p = at(t).person; expect(p).toBeGreaterThanOrEqual(prev); prev = p; }
    expect(revealAt(0, true)).toEqual({ dock: 1, leds: 1, ledSweep: 1, beam: 1, person: 1, camera: 1 });
  });
  it("keeps the video's own aspect for portrait and landscape senders, and turns the person to face the camera", () => {
    const p = personSize({ width: 720, height: 1280 });
    expect(p.height).toBeCloseTo(2.05); expect(p.width / p.height).toBeCloseTo(720 / 1280, 6);
    const l = personSize({ width: 1280, height: 720 });
    expect(l.width).toBeCloseTo(2.7); expect(l.width / l.height).toBeCloseTo(1280 / 720, 6);
    expect(faceCamera(0, 5)).toBeCloseTo(0);
    expect(faceCamera(5, 0)).toBeCloseTo(Math.PI / 2);
    expect(faceCamera(-3, 3)).toBeCloseTo(-Math.PI / 4);
    expect([formatClock(0), formatClock(9.9), formatClock(75), formatClock(NaN)]).toEqual(["0:00", "0:09", "1:15", "0:00"]);
  });
});
