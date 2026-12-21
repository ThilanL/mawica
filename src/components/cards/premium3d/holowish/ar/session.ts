import * as THREE from "three";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";
import { nextArState, type HoloArState } from "../../../holowish/ar";
import { createHoloArScene } from "./scene";

/**
 * Android HoloWish AR (HW5): WebXR `immersive-ar` with hit testing (Chrome with ARCore). Loaded only when the recipient taps "View in AR".
 *
 * Flow: find a surface (reticle) → tap to place the HoloDock → it lights, the beam opens, the sender appears → their video and voice play →
 * the recipient exits and is back on the card. Only the WebXR features this needs are requested: "hit-test" (required) and "dom-overlay"
 * (optional, for the hints and controls). Never "camera-access": page scripts get no camera pixels, and nothing about the room (images,
 * poses, planes) is stored or sent anywhere. The browser asks for its own AR permission; this module asks only after the recipient's tap.
 * Rendering resources are released when the session ends, however it ends.
 */
export type HoloArHandle = { end(): void; replay(): void; reposition(): void };

export async function startHoloAR(o: {
  video: HTMLVideoElement;
  overlay: HTMLElement;
  reduced: boolean;
  onState(s: HoloArState, info?: { error?: string }): void;
  /** The card page plays its own video element (it keeps ownership, rendition choice and the one-player-at-a-time rule). */
  playVideo(): void;
}): Promise<HoloArHandle> {
  const xr = navigator.xr;
  if (!xr) throw Object.assign(new Error("WebXR is not available"), { name: "NotSupportedError" });
  // Ask first: requestSession needs the tap's user activation, which would expire while the scene is built.
  const session = await xr.requestSession("immersive-ar", { requiredFeatures: ["hit-test"], optionalFeatures: ["dom-overlay"], domOverlay: { root: o.overlay } });

  let state: HoloArState = "starting", ended = false;
  const set = (s: HoloArState, info?: { error?: string }) => { if (s !== state || info) { state = s; o.onState(s, info); } };
  o.onState("starting");
  o.video.pause();

  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: "high-performance" });
  renderer.setPixelRatio(Math.min(2, window.devicePixelRatio));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping; // the dock's materials; the hologram shader opts out (natural skin tones)
  renderer.xr.enabled = true;
  renderer.xr.setReferenceSpaceType("local");
  renderer.domElement.style.display = "none"; // the XR compositor shows the frames
  renderer.domElement.dataset.holowishAr = "";
  document.body.appendChild(renderer.domElement);

  const scene = new THREE.Scene();
  const pmrem = new THREE.PMREMGenerator(renderer);
  scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture; // neutral studio reflections so pearl and gold read in any room
  scene.add(new THREE.HemisphereLight("#fff6ee", "#5a4a60", 0.7));
  const sun = new THREE.DirectionalLight("#fff3e6", 1.0); sun.position.set(0.4, 1.6, 0.8); scene.add(sun);
  const camera = new THREE.PerspectiveCamera();

  // Placement indicator: a fine gold ring with a soft lavender centre, the dock's own footprint (30 cm).
  const reticle = new THREE.Group(); reticle.matrixAutoUpdate = false; reticle.visible = false;
  const ringGeo = new THREE.RingGeometry(0.14, 0.152, 64).rotateX(-Math.PI / 2);
  const ringMat = new THREE.MeshBasicMaterial({ color: "#f4c371", transparent: true, opacity: 0.95, toneMapped: false });
  const discGeo = new THREE.CircleGeometry(0.14, 48).rotateX(-Math.PI / 2);
  const discMat = new THREE.MeshBasicMaterial({ color: "#9c7edb", transparent: true, opacity: 0.18, depthWrite: false, toneMapped: false });
  reticle.add(new THREE.Mesh(ringGeo, ringMat), new THREE.Mesh(discGeo, discMat)); scene.add(reticle);

  const holo = createHoloArScene({ video: o.video, reduced: o.reduced, mobile: true });
  holo.root.visible = false; scene.add(holo.root);

  const release = () => {
    holo.dispose(); ringGeo.dispose(); ringMat.dispose(); discGeo.dispose(); discMat.dispose();
    scene.environment?.dispose(); pmrem.dispose(); renderer.dispose(); renderer.forceContextLoss(); renderer.domElement.remove();
  };

  let hitSource: XRHitTestSource | undefined;
  try {
    const viewer = await session.requestReferenceSpace("viewer");
    hitSource = await session.requestHitTestSource?.({ space: viewer });
  } catch { /* handled below */ }
  if (!hitSource) {
    ended = true; release(); session.end().catch(() => {});
    set("error", { error: "no-hit-test" });
    return { end() {}, replay() {}, reposition() {} };
  }

  let placedAt = -1, videoStarted = false, tracking = true;
  const pos = new THREE.Vector3(), quat = new THREE.Quaternion(), scl = new THREE.Vector3(), camPos = new THREE.Vector3();
  const place = () => {
    if (placedAt >= 0 || !reticle.visible) return;
    reticle.matrix.decompose(pos, quat, scl);
    holo.root.position.copy(pos);
    renderer.xr.getCamera().getWorldPosition(camPos);
    holo.root.rotation.set(0, Math.atan2(camPos.x - pos.x, camPos.z - pos.z), 0); // the front (logo) faces the recipient
    holo.root.visible = true; reticle.visible = false;
    o.video.pause(); o.video.currentTime = 0; videoStarted = false;
    placedAt = performance.now();
    set(nextArState(state, { placed: true, videoStarted: false }));
  };
  session.addEventListener("select", place);
  // The system can cover the session (a permission prompt, the notification shade): pause the video meanwhile; Play resumes it.
  const onVisibility = () => { if (session.visibilityState === "hidden") o.video.pause(); };
  session.addEventListener("visibilitychange", onVisibility);

  await renderer.xr.setSession(session);
  set("scanning");
  renderer.setAnimationLoop((_, frame) => {
    if (!frame) return;
    const ref = renderer.xr.getReferenceSpace();
    tracking = !!(ref && frame.getViewerPose(ref));
    if (!tracking) { set(nextArState(state, { tracking: false })); renderer.render(scene, camera); return; }
    if (placedAt < 0) {
      const hit = ref ? frame.getHitTestResults(hitSource!)[0] : undefined, p = hit && ref ? hit.getPose(ref) : undefined;
      reticle.visible = !!p; if (p) reticle.matrix.fromArray(p.transform.matrix);
      set(nextArState(state, { hit: !!p, tracking: true }));
    } else {
      const t = (performance.now() - placedAt) / 1000;
      holo.update(t, renderer.xr.getCamera());
      if (!videoStarted && t >= holo.videoStartAt) { videoStarted = true; o.playVideo(); }
      set(nextArState(state, { placed: true, videoStarted, tracking: true }));
    }
    renderer.render(scene, camera);
  });

  const cleanup = () => {
    if (ended) return; ended = true;
    renderer.setAnimationLoop(null);
    hitSource?.cancel();
    session.removeEventListener("select", place);
    session.removeEventListener("visibilitychange", onVisibility);
    release();
    set("ended");
  };
  session.addEventListener("end", cleanup);
  return {
    end: () => { session.end().catch(cleanup); },
    /** Plays the reveal and the video again from the start, where the dock stands. */
    replay: () => { if (placedAt < 0) return; o.video.pause(); o.video.currentTime = 0; videoStarted = false; placedAt = performance.now(); },
    /** Back to finding a surface, to put the dock somewhere else. */
    reposition: () => { o.video.pause(); placedAt = -1; videoStarted = false; holo.root.visible = false; set("scanning"); },
  };
}
