import * as THREE from "three";
import { HOLO_GUARD_PX } from "../../holowish/format";

/**
 * The hologram-style person: one plane textured from the stacked `mawica.holo.v1` video (HW4-B4 format; derivation in ../format.ts).
 *
 * Colour fidelity is the priority, so the person's pixels pass through untouched:
 *   - the video texture is uploaded WITHOUT colour-space conversion (NoColorSpace) and the shader writes those values straight out,
 *     with no tone mapping and no linear/sRGB round trip, so faces and skin tones are exactly the decoded video's;
 *   - the colour plane is already premultiplied, so blending is ONE, ONE_MINUS_SRC_ALPHA (standard "over"), never un-premultiplied;
 *   - each plane is sampled half a texel inside its own bounds, so bilinear filtering never reads the guard band or the other plane.
 * The only additions are light, not alterations: a faint lavender rim exactly at the matte edge (alpha·(1-alpha)), a bottom-to-top
 * materialise line during the reveal, and an optional 3 % scan-line shimmer. uFx = 0 (reduced motion) removes the shimmer.
 * Nothing regenerates or retouches the face, the speech or the movement: it is the recorded video, on a flat camera-facing plane.
 */
const vertex = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}`;

const fragment = /* glsl */ `
precision highp float;
uniform sampler2D uVideo;
uniform vec2 uFrame;      // decoded frame size in pixels (W, 2H + guard)
uniform float uGuard;
uniform float uReveal;    // 0..1 materialise (bottom to top)
uniform float uOpacity;
uniform float uFx;        // 0..1 shimmer amount (0 with reduced motion)
uniform float uTime;
uniform vec3 uRim;
varying vec2 vUv;

void main() {
  float W = uFrame.x;
  float T = uFrame.y;
  float H = (T - uGuard) * 0.5;
  float u = clamp(vUv.x, 0.5 / W, 1.0 - 0.5 / W);
  float cv = clamp(1.0 - (1.0 - vUv.y) * H / T, 1.0 - (H - 0.5) / T, 1.0 - 0.5 / T);
  float av = clamp(vUv.y * H / T, 0.5 / T, (H - 0.5) / T);
  vec3 c = texture2D(uVideo, vec2(u, cv)).rgb;           // premultiplied colour
  float a = texture2D(uVideo, vec2(u, av)).r;            // alpha (limited range already expanded by the decoder)
  a = clamp((a - 0.012) / 0.988, 0.0, 1.0);              // codec noise floor: no faint grey haze where the matte is empty

  // Materialise: a soft edge rising from the feet, with a thin light line on the silhouette.
  float edge = mix(-0.08, 1.08, uReveal);
  float shown = 1.0 - smoothstep(edge - 0.05, edge, vUv.y);
  float line = exp(-pow((vUv.y - edge) / 0.014, 2.0)) * step(0.001, uReveal) * (1.0 - step(0.999, uReveal));

  float rim = a * (1.0 - a) * 4.0;                       // 1 only in the matte's soft edge
  float shimmer = 1.0 - uFx * 0.03 * (0.5 + 0.5 * sin(vUv.y * H * 0.9 - uTime * 3.0));

  float alpha = a * shown * uOpacity;
  vec3 col = c * shown * shimmer * uOpacity;
  col += uRim * (rim * 0.22 * shown + line * a * 0.9) * uOpacity;   // light added at the silhouette (premultiplied additive)
  gl_FragColor = vec4(col, alpha);
}`;

export type HoloMaterial = THREE.ShaderMaterial & { uniforms: {
  uVideo: { value: THREE.Texture | null }; uFrame: { value: THREE.Vector2 }; uGuard: { value: number }; uReveal: { value: number };
  uOpacity: { value: number }; uFx: { value: number }; uTime: { value: number }; uRim: { value: THREE.Color };
} };

export function createHoloMaterial(): HoloMaterial {
  return new THREE.ShaderMaterial({
    vertexShader: vertex,
    fragmentShader: fragment,
    uniforms: {
      uVideo: { value: null }, uFrame: { value: new THREE.Vector2(720, 2576) }, uGuard: { value: HOLO_GUARD_PX }, uReveal: { value: 0 },
      uOpacity: { value: 1 }, uFx: { value: 1 }, uTime: { value: 0 }, uRim: { value: new THREE.Color("#c9b6ff") },
    },
    transparent: true,
    depthWrite: false,
    toneMapped: false,
    blending: THREE.CustomBlending,
    blendSrc: THREE.OneFactor,
    blendDst: THREE.OneMinusSrcAlphaFactor,
    blendSrcAlpha: THREE.OneFactor,
    blendDstAlpha: THREE.OneMinusSrcAlphaFactor,
    side: THREE.DoubleSide,
  }) as HoloMaterial;
}

/** A VideoTexture for the stacked file: no colour conversion, no mipmaps (non-power-of-two, and minification would mix the planes). */
export function createHoloTexture(video: HTMLVideoElement): THREE.VideoTexture {
  const t = new THREE.VideoTexture(video);
  t.colorSpace = THREE.NoColorSpace;
  t.minFilter = THREE.LinearFilter;
  t.magFilter = THREE.LinearFilter;
  t.generateMipmaps = false;
  t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping;
  return t;
}

/**
 * Makes sure the hologram shows the video's CURRENT frame (HW9). VideoTexture uploads only when the browser runs requestVideoFrameCallback.
 * That callback belongs to the page's own frame loop, and during an immersive AR session it is up to the browser whether it keeps coming.
 * Without it the texture would stay empty: the dock appears, the voice plays and no person is drawn. Call this from the AR frame loop: it
 * uploads by itself when the video has moved on (or was sought) and the callback has not done it. Costs nothing when the callback works.
 */
export function createFrameGuard(texture: THREE.Texture, video: HTMLVideoElement, minAdvanceS = 0.05): () => void {
  let seen = -1, at = -1, width = 0;
  return () => {
    if (texture.version !== seen && seen !== -1) { seen = texture.version; at = video.currentTime; width = video.videoWidth; return; }
    if (video.readyState < 2 || !video.videoWidth) return; // HAVE_CURRENT_DATA
    if (seen === -1 || video.videoWidth !== width || Math.abs(video.currentTime - at) >= minAdvanceS) texture.needsUpdate = true;
    if (texture.version !== seen) { seen = texture.version; at = video.currentTime; width = video.videoWidth; }
  };
}

export const HOLO_SHADER_SOURCE = { vertex, fragment };
