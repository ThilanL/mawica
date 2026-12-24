import * as THREE from "three";

/**
 * The Mawica HoloDock (HW4-B6): a procedural, renderer-agnostic Three.js group, so the recipient canvas (React Three Fiber) and the later
 * HW5 AR scene (WebXR, no React) build the same object. Everything it creates is tracked and released by dispose().
 *
 * Design: a lacquered midnight-plum plinth with a lathe profile (soft chamfers), two fine gold bands, a smoked-glass top with a ring of
 * 48 LEDs that light in a sweep, a projection lens, the official Mawica letters (public/brand/mawica-mark.png, used unaltered) on the
 * front band, a light pool and contact shadow on the floor, a soft projection beam and a few slow particles inside it.
 * Units: the dock radius is 1; the top surface is at y = DOCK_TOP.
 */
export const DOCK_TOP = 0.3;
const LEDS = 48;

export type DockState = { dock: number; leds: number; ledSweep: number; beam: number; person: number; time: number; fx: number };
export type HoloDock = { group: THREE.Group; beam: THREE.Mesh; update(s: DockState): void; dispose(): void };

export const BRAND = { midnight: "#2a1b3d", plum: "#1c1230", lavender: "#9c7edb", rose: "#d969a3", gold: "#f4c371", ivory: "#fff8f4" };

/**
 * Finishes of the same dock. "midnight" (HW4-B6, the card page): lacquered plum on the dark stage. "pearl" (HW5, AR): pearl-white lacquer with
 * the same gold metal, so the dock sits naturally in a real, lit room and the official dark-plum letters read clearly on it.
 */
export type DockFinish = "midnight" | "pearl";
export const DOCK_FINISH: Record<DockFinish, { plinth: string; metalness: number; roughness: number; glass: string }> = {
  midnight: { plinth: BRAND.plum, metalness: 0.35, roughness: 0.32, glass: "#120a1e" },
  pearl: { plinth: "#f3eee9", metalness: 0.12, roughness: 0.26, glass: "#1a1226" },
};

/** Shared geometry (also used by the Quick Look model, dock-model.ts): lathe profile, gold bands [radius, y, tube], logo band. */
export const DOCK_PROFILE: readonly (readonly [number, number])[] = [[0, 0], [1.02, 0], [1.06, 0.02], [1.07, 0.06], [1.04, 0.2], [1.0, 0.26], [0.97, 0.285], [0.95, DOCK_TOP], [0, DOCK_TOP]];
export const DOCK_BANDS: readonly (readonly [number, number, number])[] = [[1.045, 0.205, 0.012], [0.965, 0.29, 0.009], [1.065, 0.05, 0.008]];
/** The band follows the plinth's slope (r 1.067 at y 0.07 to 1.045 at y 0.18) just outside it; the arc keeps the asset's 2000:560 aspect. */
export const DOCK_LOGO = { rTop: 1.049, rBottom: 1.07, h: 0.11, y: 0.125, arc: (0.11 * (2000 / 560)) / 1.058 };
export const DOCK_LEDS = { count: LEDS, radius: 0.8 };

function radialTexture(stops: [number, string][], size = 256) {
  const c = document.createElement("canvas"); c.width = c.height = size;
  const x = c.getContext("2d")!;
  const g = x.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
  for (const [p, col] of stops) g.addColorStop(p, col);
  x.fillStyle = g; x.fillRect(0, 0, size, size);
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; return t;
}

const beamVertex = /* glsl */ `
varying vec2 vUv; varying vec3 vN; varying vec3 vView;
void main() {
  vUv = uv;
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vN = normalize(mat3(modelMatrix) * normal);
  vView = normalize(cameraPosition - wp.xyz);
  gl_Position = projectionMatrix * viewMatrix * wp;
}`;
const beamFragment = /* glsl */ `
uniform float uBeam; uniform float uTime; uniform float uFx; uniform vec3 uCore; uniform vec3 uEdge;
varying vec2 vUv; varying vec3 vN; varying vec3 vView;
void main() {
  float up = vUv.y;                                     // 0 at the lens, 1 at the top
  float fall = pow(1.0 - up, 1.6);                      // strongest at the lens, gone at the top
  float facing = abs(dot(normalize(vN), normalize(vView)));
  float body = mix(0.35, 1.0, pow(1.0 - facing, 1.5));  // soft edges, a light core
  float bands = 1.0 + uFx * 0.12 * sin(up * 26.0 - uTime * 1.6);
  float i = uBeam * fall * body * bands * 0.55;
  vec3 col = mix(uCore, uEdge, pow(1.0 - facing, 2.0));
  gl_FragColor = vec4(col * i, i);
}`;

/** `pointScale`: the world scale the dock is shown at (point sprites ignore their parent's scale; AR shows the dock in metres). */
export function createHoloDock(opts: { mobile: boolean; logoUrl?: string; particles?: number; finish?: DockFinish; pointScale?: number }): HoloDock {
  const finish = DOCK_FINISH[opts.finish ?? "midnight"];
  const disposables: { dispose(): void }[] = [];
  const keep = <T extends { dispose(): void }>(x: T) => { disposables.push(x); return x; };
  const group = new THREE.Group(); group.name = "mawica-holodock";

  // Plinth: lathe profile (radius, height) with soft chamfers.
  const profile = DOCK_PROFILE.map(([r, y]) => new THREE.Vector2(r, y));
  const plinthMat = keep(new THREE.MeshPhysicalMaterial({ color: finish.plinth, metalness: finish.metalness, roughness: finish.roughness, clearcoat: 1, clearcoatRoughness: 0.08, envMapIntensity: 1.0 }));
  const plinth = new THREE.Mesh(keep(new THREE.LatheGeometry(profile, opts.mobile ? 72 : 128)), plinthMat);
  group.add(plinth);

  // Gold bands.
  const goldMat = keep(new THREE.MeshPhysicalMaterial({ color: BRAND.gold, metalness: 1, roughness: 0.22, envMapIntensity: 1.25 }));
  for (const [r, y, tube] of DOCK_BANDS) {
    const band = new THREE.Mesh(keep(new THREE.TorusGeometry(r, tube, 12, opts.mobile ? 96 : 160)), goldMat);
    band.rotation.x = Math.PI / 2; band.position.y = y; group.add(band);
  }

  // Smoked glass top.
  const glass = new THREE.Mesh(keep(new THREE.CircleGeometry(0.95, 96)), keep(new THREE.MeshPhysicalMaterial({ color: finish.glass, metalness: 0.2, roughness: 0.12, clearcoat: 1, clearcoatRoughness: 0.03, envMapIntensity: 1.4 })));
  glass.rotation.x = -Math.PI / 2; glass.position.y = DOCK_TOP + 0.001; group.add(glass);

  // LED ring: instanced, each LED's colour carries its brightness (additive, so off = black = invisible).
  const ledGeo = keep(new THREE.SphereGeometry(0.018, 10, 8));
  const ledMat = keep(new THREE.MeshBasicMaterial({ color: "#ffffff", toneMapped: false, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false }));
  const leds = new THREE.InstancedMesh(ledGeo, ledMat, LEDS);
  const m4 = new THREE.Matrix4();
  for (let i = 0; i < LEDS; i++) {
    const a = (i / LEDS) * Math.PI * 2;
    m4.makeTranslation(Math.sin(a) * DOCK_LEDS.radius, DOCK_TOP + 0.012, Math.cos(a) * DOCK_LEDS.radius);
    leds.setMatrixAt(i, m4); leds.setColorAt(i, new THREE.Color(0, 0, 0));
  }
  group.add(leds);
  const ledGlowTex = keep(radialTexture([[0, "rgba(201,182,255,0.9)"], [0.5, "rgba(156,126,219,0.25)"], [1, "rgba(156,126,219,0)"]], 128));
  const ringGlow = new THREE.Mesh(keep(new THREE.RingGeometry(0.62, 0.98, 96)), keep(new THREE.MeshBasicMaterial({ map: ledGlowTex, color: BRAND.lavender, transparent: true, opacity: 0, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false })));
  ringGlow.rotation.x = -Math.PI / 2; ringGlow.position.y = DOCK_TOP + 0.004; group.add(ringGlow);

  // Projection lens.
  const lensTex = keep(radialTexture([[0, "rgba(255,248,236,1)"], [0.25, "rgba(244,195,113,0.85)"], [0.6, "rgba(156,126,219,0.45)"], [1, "rgba(60,40,100,0)"]]));
  const lens = new THREE.Mesh(keep(new THREE.CircleGeometry(0.34, 64)), keep(new THREE.MeshBasicMaterial({ map: lensTex, transparent: true, opacity: 0, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false })));
  lens.rotation.x = -Math.PI / 2; lens.position.y = DOCK_TOP + 0.006; group.add(lens);
  const lensRim = new THREE.Mesh(keep(new THREE.TorusGeometry(0.34, 0.01, 10, 96)), goldMat);
  lensRim.rotation.x = Math.PI / 2; lensRim.position.y = DOCK_TOP + 0.004; group.add(lensRim);

  // Official Mawica letters on the front band (the supplied asset, unaltered; only its brightness follows the reveal).
  let logoMat: THREE.MeshBasicMaterial | null = null;
  if (opts.logoUrl) {
    const tex = keep(new THREE.TextureLoader().load(opts.logoUrl));
    tex.colorSpace = THREE.SRGBColorSpace; tex.anisotropy = 4;
    const { rTop, rBottom, h, arc } = DOCK_LOGO;
    const geo = keep(new THREE.CylinderGeometry(rTop, rBottom, h, 48, 1, true, -arc / 2, arc));
    logoMat = keep(new THREE.MeshBasicMaterial({ map: tex, transparent: true, opacity: 0, depthWrite: false, toneMapped: false }));
    const logo = new THREE.Mesh(geo, logoMat); logo.position.y = DOCK_LOGO.y; group.add(logo);
  }

  // Floor: contact shadow and a soft pool of light.
  const shadow = new THREE.Mesh(keep(new THREE.PlaneGeometry(3.6, 3.6)), keep(new THREE.MeshBasicMaterial({ map: keep(radialTexture([[0, "rgba(4,2,10,0.85)"], [0.45, "rgba(4,2,10,0.45)"], [1, "rgba(4,2,10,0)"]])), transparent: true, depthWrite: false })));
  shadow.rotation.x = -Math.PI / 2; shadow.position.y = 0.002; group.add(shadow);
  const pool = new THREE.Mesh(keep(new THREE.PlaneGeometry(5.5, 5.5)), keep(new THREE.MeshBasicMaterial({ map: keep(radialTexture([[0, "rgba(156,126,219,0.5)"], [0.4, "rgba(156,126,219,0.12)"], [1, "rgba(156,126,219,0)"]])), transparent: true, opacity: 0, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false })));
  pool.rotation.x = -Math.PI / 2; pool.position.y = 0.004; group.add(pool);

  // Beam: an open cone from the lens upwards.
  const beamMat = keep(new THREE.ShaderMaterial({
    vertexShader: beamVertex, fragmentShader: beamFragment, transparent: true, depthWrite: false, side: THREE.DoubleSide, toneMapped: false,
    blending: THREE.AdditiveBlending,
    uniforms: { uBeam: { value: 0 }, uTime: { value: 0 }, uFx: { value: 1 }, uCore: { value: new THREE.Color("#fff1dc") }, uEdge: { value: new THREE.Color(BRAND.lavender) } },
  }));
  const beamH = 2.5;
  const beamGeo = keep(new THREE.CylinderGeometry(0.98, 0.3, beamH, 64, 1, true));
  beamGeo.translate(0, beamH / 2, 0);
  const beam = new THREE.Mesh(beamGeo, beamMat); beam.position.y = DOCK_TOP + 0.01; beam.renderOrder = 1; group.add(beam);

  // Particles: few, slow, inside the beam.
  const count = opts.particles ?? (opts.mobile ? 60 : 120);
  const seed = { s: 7 }; const rnd = () => ((seed.s = (seed.s * 1664525 + 1013904223) >>> 0) / 4294967296);
  const base = new Float32Array(count * 4);
  for (let i = 0; i < count; i++) { base[i * 4] = rnd() * Math.PI * 2; base[i * 4 + 1] = Math.sqrt(rnd()); base[i * 4 + 2] = rnd(); base[i * 4 + 3] = 0.6 + rnd() * 0.8; }
  const pos = new Float32Array(count * 3);
  const pGeo = keep(new THREE.BufferGeometry()); pGeo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
  const dotTex = keep(radialTexture([[0, "rgba(255,246,230,1)"], [0.35, "rgba(244,195,113,0.6)"], [1, "rgba(244,195,113,0)"]], 64));
  const pMat = keep(new THREE.PointsMaterial({ map: dotTex, size: (opts.mobile ? 0.05 : 0.04) * (opts.pointScale ?? 1), sizeAttenuation: true, transparent: true, opacity: 0, depthWrite: false, blending: THREE.AdditiveBlending, toneMapped: false }));
  const points = new THREE.Points(pGeo, pMat); points.position.y = DOCK_TOP; points.renderOrder = 2; group.add(points);

  const ledColor = new THREE.Color();
  const lavender = new THREE.Color("#c9b6ff"), warm = new THREE.Color(BRAND.gold);
  function update(s: DockState) {
    plinth.position.y = (1 - s.dock) * -0.25; // rises into place
    group.visible = s.dock > 0.001;
    for (let i = 0; i < LEDS; i++) {
      const on = Math.min(1, Math.max(0, (s.ledSweep * LEDS - i) / 3)) * s.leds;
      const pulse = s.fx ? 0.85 + 0.15 * Math.sin(s.time * 1.4 + i * 0.5) : 1;
      ledColor.copy(i % 4 === 0 ? warm : lavender).multiplyScalar(on * pulse * 1.6);
      leds.setColorAt(i, ledColor);
    }
    if (leds.instanceColor) leds.instanceColor.needsUpdate = true;
    (ringGlow.material as THREE.MeshBasicMaterial).opacity = 0.55 * s.leds;
    (lens.material as THREE.MeshBasicMaterial).opacity = Math.max(s.leds * 0.4, s.beam);
    (pool.material as THREE.MeshBasicMaterial).opacity = 0.25 + 0.75 * s.beam;
    if (logoMat) logoMat.opacity = 0.35 + 0.65 * s.leds;
    beamMat.uniforms.uBeam.value = s.beam; beamMat.uniforms.uTime.value = s.time; beamMat.uniforms.uFx.value = s.fx;
    beam.visible = s.beam > 0.001;
    pMat.opacity = 0.7 * s.beam;
    for (let i = 0; i < count; i++) {
      const a = base[i * 4], r = base[i * 4 + 1], ph = base[i * 4 + 2], sp = base[i * 4 + 3];
      const y = ((ph + (s.fx ? s.time * 0.045 * sp : 0)) % 1);
      const rad = (0.3 + 0.62 * y) * r * 0.92;
      pos[i * 3] = Math.sin(a + y * 0.6) * rad; pos[i * 3 + 1] = 0.05 + y * 2.3; pos[i * 3 + 2] = Math.cos(a + y * 0.6) * rad;
    }
    pGeo.attributes.position.needsUpdate = true;
  }
  update({ dock: 0, leds: 0, ledSweep: 0, beam: 0, person: 0, time: 0, fx: 1 });

  return {
    group, beam, update,
    dispose() { leds.dispose(); for (const d of disposables) d.dispose(); disposables.length = 0; group.clear(); },
  };
}
