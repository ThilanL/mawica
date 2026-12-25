import * as THREE from "three";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";

/**
 * What both hologram views draw into (WebXR spatial AR: session.ts; camera view: camera-session.ts): a transparent renderer, neutral studio
 * light, and the placement ring. Everything created here is released by release().
 */
export type ArStage = { renderer: THREE.WebGLRenderer; scene: THREE.Scene; camera: THREE.PerspectiveCamera; reticle: THREE.Group; release(): void };

export function createArStage(maxPixelRatio = 2): ArStage {
  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: "high-performance" });
  renderer.setPixelRatio(Math.min(maxPixelRatio, window.devicePixelRatio));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping; // the dock's materials; the hologram shader opts out (natural skin tones)

  const scene = new THREE.Scene();
  const pmrem = new THREE.PMREMGenerator(renderer);
  scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture; // neutral studio reflections so pearl and gold read in any room
  scene.add(new THREE.HemisphereLight("#fff6ee", "#5a4a60", 0.7));
  const sun = new THREE.DirectionalLight("#fff3e6", 1.0); sun.position.set(0.4, 1.6, 0.8); scene.add(sun);

  // Placement indicator: a fine gold ring with a soft lavender centre, the dock's own footprint (30 cm).
  const reticle = new THREE.Group(); reticle.visible = false;
  const ringGeo = new THREE.RingGeometry(0.14, 0.152, 64).rotateX(-Math.PI / 2);
  const ringMat = new THREE.MeshBasicMaterial({ color: "#f4c371", transparent: true, opacity: 0.95, toneMapped: false });
  const discGeo = new THREE.CircleGeometry(0.14, 48).rotateX(-Math.PI / 2);
  const discMat = new THREE.MeshBasicMaterial({ color: "#9c7edb", transparent: true, opacity: 0.18, depthWrite: false, toneMapped: false });
  reticle.add(new THREE.Mesh(ringGeo, ringMat), new THREE.Mesh(discGeo, discMat)); scene.add(reticle);

  return {
    renderer, scene, camera: new THREE.PerspectiveCamera(), reticle,
    release() {
      ringGeo.dispose(); ringMat.dispose(); discGeo.dispose(); discMat.dispose();
      scene.environment?.dispose(); pmrem.dispose(); renderer.dispose(); renderer.forceContextLoss(); renderer.domElement.remove();
    },
  };
}
