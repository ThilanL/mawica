import * as THREE from "three";
import { stackedPlane } from "../../holowish/format";
import { createHoloMaterial, type HoloMaterial } from "./holo-material";

/**
 * Colour-fidelity probe for the hologram shader (development and owner preview only; never called in production).
 *
 * Renders the live hologram material 1:1 (one fragment per colour-plane texel, no rim light, no shimmer, fully revealed) into an offscreen
 * target over black, reads it back, and compares it with the SAME decoded frame drawn by the browser's 2D canvas. Over black, a correct
 * premultiplied shader outputs exactly the colour plane, so any difference is the shader's (sampling window, orientation, colour handling).
 * Returns the mean and 99th-percentile absolute difference (8-bit levels) over opaque person pixels, the largest value where the matte is
 * empty (must stay black), and the alpha-weighted coverage.
 */
export function measureFidelity(gl: THREE.WebGLRenderer, live: HoloMaterial, video: HTMLVideoElement) {
  const plane = stackedPlane(video.videoWidth, video.videoHeight);
  if (!plane || !live.uniforms.uVideo.value) return { ok: false as const, reason: "no-frame" };
  const { width: w, height: h } = plane;
  const mat = createHoloMaterial();
  mat.uniforms.uVideo.value = live.uniforms.uVideo.value;
  (mat.uniforms.uVideo.value as THREE.Texture).needsUpdate = true; // upload the frame the 2D reference below will read (no render lag)
  mat.uniforms.uFrame.value.set(video.videoWidth, video.videoHeight);
  mat.uniforms.uReveal.value = 1; mat.uniforms.uFx.value = 0; mat.uniforms.uRim.value.setRGB(0, 0, 0);
  const rt = new THREE.WebGLRenderTarget(w, h, { depthBuffer: false });
  const scene = new THREE.Scene();
  const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), mat);
  scene.add(quad);
  const cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  const prev = { target: gl.getRenderTarget(), clear: gl.getClearColor(new THREE.Color()), alpha: gl.getClearAlpha(), tone: gl.toneMapping };
  const out = new Uint8Array(w * h * 4);
  try {
    gl.setRenderTarget(rt); gl.setClearColor(0x000000, 0); gl.toneMapping = THREE.NoToneMapping; gl.clear();
    gl.render(scene, cam);
    gl.readRenderTargetPixels(rt, 0, 0, w, h, out);
  } finally {
    gl.setRenderTarget(prev.target); gl.setClearColor(prev.clear, prev.alpha); gl.toneMapping = prev.tone;
    rt.dispose(); quad.geometry.dispose(); mat.dispose();
  }
  const ref = document.createElement("canvas"); ref.width = w; ref.height = h * 2;
  const x = ref.getContext("2d", { willReadFrequently: true })!;
  x.drawImage(video, 0, 0, w, h, 0, 0, w, h);                 // colour plane
  x.drawImage(video, 0, h + 16, w, h, 0, h, w, h);            // alpha plane
  const colour = x.getImageData(0, 0, w, h).data, alpha = x.getImageData(0, h, w, h).data;
  const diffs: number[] = [];
  let emptyMax = 0, cover = 0;
  for (let y = 0; y < h; y += 2) {
    const oy = h - 1 - y; // readRenderTargetPixels rows are bottom-up
    for (let xx = 0; xx < w; xx += 2) {
      const i = (y * w + xx) * 4, o = (oy * w + xx) * 4;
      const a = alpha[i] / 255;
      cover += a;
      if (a > 0.97) diffs.push((Math.abs(out[o] - colour[i]) + Math.abs(out[o + 1] - colour[i + 1]) + Math.abs(out[o + 2] - colour[i + 2])) / 3);
      else if (a < 0.01) emptyMax = Math.max(emptyMax, out[o], out[o + 1], out[o + 2]);
    }
  }
  diffs.sort((p, q) => p - q);
  const mean = diffs.reduce((s, d) => s + d, 0) / Math.max(1, diffs.length);
  return {
    ok: true as const, plane: [w, h], samples: diffs.length,
    meanAbsDiff: +mean.toFixed(2), p99AbsDiff: diffs.length ? +diffs[Math.floor(diffs.length * 0.99)].toFixed(2) : null,
    emptyMax, coverage: +(cover / ((w / 2) * (h / 2))).toFixed(3), at: +video.currentTime.toFixed(2),
  };
}
