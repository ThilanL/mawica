import * as THREE from "three";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
import { USDZExporter } from "three/addons/exporters/USDZExporter.js";
import { AR_UNIT_M } from "../../../holowish/ar";
export { openQuickLook } from "../../ar/quicklook"; // the existing Quick Look launcher (rel="ar" link), reused
import { BRAND, DOCK_BANDS, DOCK_FINISH, DOCK_LEDS, DOCK_LOGO, DOCK_PROFILE, DOCK_TOP } from "../dock";

/**
 * The HoloDock as a static model for iPhone/iPad AR Quick Look (HW5): the same shape as the live dock (shared profile, bands, LED ring and
 * logo band from dock.ts), pearl finish, LEDs and lens lit, standard materials only (what USDZ can carry). Built on the phone when the
 * recipient asks for it, handed to Quick Look as an in-memory blob: URL, never uploaded or stored.
 *
 * It is the dock ONLY. Quick Look plays USDZ files: no scripts, no custom shaders and no video textures, so it cannot show the personalised
 * colour-and-alpha video, and it is never labelled as the hologram. The page says so before opening it, and the Quick Look banner says so.
 */
function radialCanvasTexture(stops: [number, string][], size = 256) {
  const c = document.createElement("canvas"); c.width = c.height = size;
  const x = c.getContext("2d")!;
  const g = x.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
  for (const [p, col] of stops) g.addColorStop(p, col);
  x.fillStyle = g; x.fillRect(0, 0, size, size);
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; return t;
}

export async function buildHoloDockModel(logoUrl = "/brand/mawica-mark.png") {
  const owned: { dispose(): void }[] = [];
  const keep = <T extends { dispose(): void }>(x: T) => { owned.push(x); return x; };
  const root = new THREE.Group(); root.name = "mawica_holodock_preview";
  const body = new THREE.Group(); body.scale.setScalar(AR_UNIT_M); root.add(body); // metres, as Quick Look expects
  const finish = DOCK_FINISH.pearl;

  const plinth = new THREE.Mesh(keep(new THREE.LatheGeometry(DOCK_PROFILE.map(([r, y]) => new THREE.Vector2(r, y)), 96)),
    keep(new THREE.MeshStandardMaterial({ color: finish.plinth, metalness: finish.metalness, roughness: finish.roughness })));
  plinth.name = "plinth"; body.add(plinth);
  const gold = keep(new THREE.MeshStandardMaterial({ color: BRAND.gold, metalness: 1, roughness: 0.22 }));
  DOCK_BANDS.forEach(([r, y, tube], i) => {
    const band = new THREE.Mesh(keep(new THREE.TorusGeometry(r, tube, 10, 128)), gold);
    band.name = `band_${i}`; band.rotation.x = Math.PI / 2; band.position.y = y; body.add(band);
  });
  const glass = new THREE.Mesh(keep(new THREE.CircleGeometry(0.95, 96)), keep(new THREE.MeshStandardMaterial({ color: finish.glass, metalness: 0.2, roughness: 0.1 })));
  glass.name = "glass"; glass.rotation.x = -Math.PI / 2; glass.position.y = DOCK_TOP + 0.001; body.add(glass);

  // The LED ring, lit (one merged mesh: Quick Look has no instancing), every fourth LED warm gold as on the live dock.
  const lav: THREE.BufferGeometry[] = [], warm: THREE.BufferGeometry[] = [];
  for (let i = 0; i < DOCK_LEDS.count; i++) {
    const a = (i / DOCK_LEDS.count) * Math.PI * 2;
    const g = new THREE.SphereGeometry(0.018, 8, 6); g.translate(Math.sin(a) * DOCK_LEDS.radius, DOCK_TOP + 0.012, Math.cos(a) * DOCK_LEDS.radius);
    (i % 4 === 0 ? warm : lav).push(g);
  }
  for (const [name, parts, color] of [["leds_lavender", lav, "#c9b6ff"], ["leds_gold", warm, BRAND.gold]] as const) {
    const merged = keep(mergeGeometries(parts)!); parts.forEach((p) => p.dispose());
    const m = new THREE.Mesh(merged, keep(new THREE.MeshStandardMaterial({ color, emissive: color, emissiveIntensity: 1, roughness: 0.4 })));
    m.name = name; body.add(m);
  }
  // The lit lens and its gold rim, and a soft lavender pool around the dock.
  const lensTex = keep(radialCanvasTexture([[0, "rgba(255,248,236,1)"], [0.3, "rgba(244,195,113,0.9)"], [0.65, "rgba(156,126,219,0.6)"], [1, "rgba(156,126,219,0)"]]));
  const lens = new THREE.Mesh(keep(new THREE.CircleGeometry(0.34, 64)), keep(new THREE.MeshStandardMaterial({ map: lensTex, emissive: "#ffffff", emissiveMap: lensTex, transparent: true, roughness: 1 })));
  lens.name = "lens"; lens.rotation.x = -Math.PI / 2; lens.position.y = DOCK_TOP + 0.006; body.add(lens);
  const rim = new THREE.Mesh(keep(new THREE.TorusGeometry(0.34, 0.01, 8, 96)), gold);
  rim.name = "lens_rim"; rim.rotation.x = Math.PI / 2; rim.position.y = DOCK_TOP + 0.004; body.add(rim);
  const poolTex = keep(radialCanvasTexture([[0, "rgba(156,126,219,0.35)"], [0.45, "rgba(156,126,219,0.1)"], [1, "rgba(156,126,219,0)"]]));
  const pool = new THREE.Mesh(keep(new THREE.PlaneGeometry(3.4, 3.4)), keep(new THREE.MeshStandardMaterial({ map: poolTex, emissive: "#9c7edb", emissiveMap: poolTex, transparent: true, roughness: 1, depthWrite: false })));
  pool.name = "light_pool"; pool.rotation.x = -Math.PI / 2; pool.position.y = 0.003; body.add(pool);

  // The official Mawica letters on the front band (unaltered asset).
  const logoTex = keep(await new THREE.TextureLoader().loadAsync(logoUrl));
  logoTex.colorSpace = THREE.SRGBColorSpace;
  const { rTop, rBottom, h, arc, y } = DOCK_LOGO;
  const logo = new THREE.Mesh(keep(new THREE.CylinderGeometry(rTop, rBottom, h, 48, 1, true, -arc / 2, arc)), keep(new THREE.MeshStandardMaterial({ map: logoTex, transparent: true, roughness: 0.5 })));
  logo.name = "mawica_letters"; logo.position.y = y; body.add(logo);

  root.updateMatrixWorld(true); // USDZExporter writes stored matrices
  return { root, dispose() { for (const d of owned) d.dispose(); owned.length = 0; root.clear(); } };
}

/** The USDZ file for Quick Look, built here on the phone. */
export async function exportHoloDockUSDZ(): Promise<{ blob: Blob; bytes: number; ms: number }> {
  const started = performance.now();
  const model = await buildHoloDockModel();
  try {
    const bytes = await new USDZExporter().parseAsync(model.root, { quickLookCompatible: true });
    const blob = new Blob([bytes as BlobPart], { type: "model/vnd.usdz+zip" });
    return { blob, bytes: blob.size, ms: Math.round(performance.now() - started) };
  } finally { model.dispose(); }
}
