import * as THREE from "three";
import { CAMERA_SURFACE_BELOW_M, clampScale, nextArState, surfacePoint, type HoloArState } from "../../../holowish/ar";
import { createHoloArScene } from "./scene";
import type { HoloArHandle } from "./session";
import { createArStage } from "./stage";

/**
 * HoloWish CAMERA VIEW (HW9): for iPhone, iPad and phones whose browser has no WebXR AR. Loaded only when the recipient asks for it.
 *
 * It is not spatial AR and is never described as such. The live camera picture is an ordinary <video> behind a transparent canvas that draws
 * the same HoloDock and the same personalised hologram as Android AR. The phone's motion sensor turns the virtual camera, so the dock holds
 * its place while the phone turns. Nothing tracks the room: walking does not change the view, and the surface distance is assumed (ar.ts).
 * Without the motion sensor (refused or missing) the dock is placed on the picture and can still be dragged and resized.
 *
 * Privacy: the camera stream goes to that <video> element and nowhere else. No frame is read, drawn to a canvas, stored or sent, no microphone is
 * asked for, and every track is stopped when the view closes, however it closes.
 */
type MotionEvent = typeof DeviceOrientationEvent & { requestPermission?: () => Promise<"granted" | "denied"> };

const FOV = 62; // a phone's main camera in portrait, near enough for a dock placed by eye
const STATIC_PITCH = -0.55;

export async function startHoloCamera(o: {
  video: HTMLVideoElement;
  /** An empty element that fills the screen; the camera picture and the canvas go in it. */
  stage: HTMLElement;
  reduced: boolean;
  onState(s: HoloArState, info?: { error?: string }): void;
  playVideo(): void;
}): Promise<HoloArHandle> {
  o.onState("starting");
  o.video.pause();
  // Motion first and synchronously: iOS only accepts this request during the recipient's tap. A refusal only means a still viewpoint.
  const Motion = typeof DeviceOrientationEvent === "undefined" ? null : (DeviceOrientationEvent as MotionEvent);
  const motionAsked: Promise<boolean> = !Motion ? Promise.resolve(false)
    : Motion.requestPermission ? Motion.requestPermission().then((r) => r === "granted", () => false) : Promise.resolve(true);
  const motionAllowed = await motionAsked;
  if (!navigator.mediaDevices?.getUserMedia) throw Object.assign(new Error("No camera API"), { name: "NotSupportedError" });
  const stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: "environment" }, width: { ideal: 1280 }, height: { ideal: 720 } } });

  let state: HoloArState = "starting", ended = false;
  const set = (s: HoloArState, info?: { error?: string }) => { if (s !== state || info) { state = s; o.onState(s, info); } };

  const picture = document.createElement("video");
  picture.muted = true; picture.playsInline = true; picture.setAttribute("playsinline", ""); picture.setAttribute("aria-hidden", "true");
  picture.className = "hw-cam-picture"; picture.srcObject = stream;
  const cleanups: (() => void)[] = [];
  const on = <E extends EventTarget>(t: E, type: string, fn: (e: never) => void, opts?: AddEventListenerOptions) => { t.addEventListener(type, fn as EventListener, opts); cleanups.push(() => t.removeEventListener(type, fn as EventListener)); };
  const stopCamera = () => { for (const t of stream.getTracks()) t.stop(); picture.srcObject = null; picture.remove(); };

  let view: ReturnType<typeof createArStage>, holo: ReturnType<typeof createHoloArScene>;
  try {
    o.stage.appendChild(picture);
    view = createArStage(1.75);
    holo = createHoloArScene({ video: o.video, reduced: o.reduced, mobile: true });
  } catch (e) { stopCamera(); throw e; }
  picture.play().catch(() => {}); // muted and inline: allowed; a refusal leaves a plain dark background behind the hologram
  const { renderer, scene, camera, reticle } = view;
  renderer.domElement.className = "hw-cam-canvas"; renderer.domElement.dataset.holowishCamera = "";
  o.stage.appendChild(renderer.domElement);
  holo.root.visible = false; scene.add(holo.root);
  camera.fov = FOV; camera.near = 0.02; camera.far = 20;

  const resize = () => {
    const w = Math.max(1, o.stage.clientWidth), h = Math.max(1, o.stage.clientHeight);
    renderer.setSize(w, h, false); camera.aspect = w / h; camera.updateProjectionMatrix();
  };
  resize(); on(window, "resize", resize);

  // Motion sensor to camera orientation (W3C device orientation: Z-X'-Y'' angles, then the screen's own rotation).
  const target = new THREE.Quaternion().setFromEuler(new THREE.Euler(STATIC_PITCH, 0, 0)), euler = new THREE.Euler(), screenTurn = new THREE.Quaternion();
  const toScreen = new THREE.Quaternion(-Math.SQRT1_2, 0, 0, Math.SQRT1_2), zAxis = new THREE.Vector3(0, 0, 1);
  let moved = false;
  camera.quaternion.copy(target);
  if (motionAllowed) on(window, "deviceorientation", (e: DeviceOrientationEvent) => {
    if (e.beta === null || e.gamma === null) return; // no sensor: browsers send one empty event
    const rad = THREE.MathUtils.degToRad;
    euler.set(rad(e.beta), rad(e.alpha ?? 0), -rad(e.gamma), "YXZ");
    target.setFromEuler(euler).multiply(toScreen).multiply(screenTurn.setFromAxisAngle(zAxis, -rad(window.screen?.orientation?.angle ?? 0)));
    if (!moved) { moved = true; camera.quaternion.copy(target); }
  });

  let placedAt = -1, videoStarted = false, size = 1;
  const dir = new THREE.Vector3(), ndc = new THREE.Vector3();
  const floorAt = (x: number, y: number) => { // screen fraction (-1..1) to a point on the assumed surface
    dir.set(x, y, 0.5).unproject(camera).normalize();
    const p = surfacePoint(dir);
    return p ? { x: p.x, z: p.z } : null;
  };
  const surfaceY = -CAMERA_SURFACE_BELOW_M; // the phone is the origin
  const faceViewer = () => { holo.root.rotation.set(0, Math.atan2(-holo.root.position.x, -holo.root.position.z), 0); };
  const base = holo.root.scale.x;
  const place = () => {
    if (placedAt >= 0 || !reticle.visible) return;
    holo.root.position.copy(reticle.position); faceViewer();
    holo.root.visible = true; reticle.visible = false;
    o.video.pause(); o.video.currentTime = 0; videoStarted = false;
    placedAt = performance.now();
    set("placed");
  };

  // Tap: place. One finger: slide the dock along the surface. Two fingers: resize it.
  const fingers = new Map<number, { x: number; y: number }>();
  let travelled = 0, pinch = 0;
  const at = (e: PointerEvent) => { const r = o.stage.getBoundingClientRect(); return { x: ((e.clientX - r.left) / Math.max(1, r.width)) * 2 - 1, y: 1 - ((e.clientY - r.top) / Math.max(1, r.height)) * 2 }; };
  const gap = () => { const [a, b] = [...fingers.values()]; return Math.hypot((a.x - b.x) * camera.aspect, a.y - b.y); };
  on(o.stage, "pointerdown", (e: PointerEvent) => { if (fingers.size === 0) travelled = 0; fingers.set(e.pointerId, at(e)); if (fingers.size === 2) { pinch = gap(); travelled = 1; } });
  on(o.stage, "pointermove", (e: PointerEvent) => {
    const from = fingers.get(e.pointerId); if (!from) return;
    const to = at(e); travelled += Math.hypot(to.x - from.x, to.y - from.y); fingers.set(e.pointerId, to);
    if (placedAt < 0) return;
    if (fingers.size === 2) { const g = gap(); if (pinch > 0.01) { size = clampScale(size * (g / pinch)); holo.root.scale.setScalar(base * size); } pinch = g; return; }
    if (fingers.size !== 1 || travelled < 0.04) return;
    const a = floorAt(from.x, from.y), b = floorAt(to.x, to.y);
    if (a && b) {
      const p = surfacePoint({ x: holo.root.position.x + b.x - a.x, y: surfaceY, z: holo.root.position.z + b.z - a.z })!; // keeps it within reach
      holo.root.position.x = p.x; holo.root.position.z = p.z; faceViewer();
    }
  });
  on(o.stage, "pointerup", (e: PointerEvent) => { const known = fingers.delete(e.pointerId); if (known && fingers.size === 0 && travelled < 0.04) place(); });
  on(o.stage, "pointercancel", (e: PointerEvent) => { fingers.delete(e.pointerId); });

  const cleanup = (error?: string) => {
    if (ended) return; ended = true;
    renderer.setAnimationLoop(null);
    for (const c of cleanups) c();
    stopCamera(); holo.dispose(); view.release();
    if (error) { o.video.pause(); set("error", { error }); } else set("ended");
  };
  // iOS stops the camera when another app takes it, and may pause its picture in the background.
  for (const t of stream.getVideoTracks()) on(t, "ended", () => cleanup("camera-stopped"));
  on(document, "visibilitychange", () => { if (document.hidden) o.video.pause(); else picture.play().catch(() => {}); });
  on(renderer.domElement, "webglcontextlost", (e: Event) => { e.preventDefault(); cleanup("graphics"); });

  set("scanning");
  let last = performance.now();
  renderer.setAnimationLoop(() => {
    const now = performance.now(), dt = Math.min(0.1, (now - last) / 1000); last = now;
    camera.quaternion.slerp(target, 1 - Math.exp(-dt * 18)); // removes sensor jitter without visible lag
    camera.updateMatrixWorld();
    if (placedAt < 0) {
      const p = floorAt(0, 0);
      reticle.visible = !!p; if (p) reticle.position.set(p.x, surfaceY, p.z);
      set(nextArState(state, { hit: !!p, tracking: true }));
    } else {
      const t = (now - placedAt) / 1000;
      holo.update(t, camera);
      if (!videoStarted && t >= holo.videoStartAt) { videoStarted = true; o.playVideo(); }
      ndc.copy(holo.root.position).project(camera);
      const inView = ndc.z < 1 && Math.abs(ndc.x) < 1.35 && Math.abs(ndc.y) < 1.8;
      set(nextArState(state, inView ? { placed: true, videoStarted, tracking: true } : { tracking: false }));
    }
    renderer.render(scene, camera);
  });

  return {
    end: () => cleanup(),
    replay: () => { if (placedAt < 0) return; o.video.pause(); o.video.currentTime = 0; videoStarted = false; placedAt = performance.now(); },
    reposition: () => { o.video.pause(); placedAt = -1; videoStarted = false; holo.root.visible = false; set("scanning"); },
  };
}
