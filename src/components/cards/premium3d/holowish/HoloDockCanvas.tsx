"use client";

/* eslint-disable react-hooks/immutability -- frame loop: Three.js objects are mutated imperatively by design */
import { Canvas, useFrame, useThree } from "@react-three/fiber";
import { useEffect, useMemo, useRef } from "react";
import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";
import { faceCamera, personSize, revealAt, stackedPlane, VIDEO_START_S, REVEAL_S } from "../../holowish/format";
import { createHoloDock, DOCK_TOP } from "./dock";
import { createHoloMaterial, createHoloTexture } from "./holo-material";
import { measureFidelity } from "./fidelity";

/**
 * The HoloDock recipient canvas (HW4-B6), loaded lazily after "Open your wish" (three.js never ships in the page's first load).
 * The video element is owned by the page component (so the recipient's tap unlocks sound on it); this canvas only reads frames from it.
 *
 * GPU budget: frameloop "demand". A frame is drawn for each NEW video frame (requestVideoFrameCallback where available, otherwise a
 * 30 fps timer while playing), during the reveal, and for two seconds after an interaction; at rest nothing is drawn. Device pixel
 * ratio is capped (1.5 on phones and 4-core devices, 1.75 otherwise) and stepped down when frames drop; a device that still cannot keep
 * up is reported (onLowPerf) so the page moves to the branded video fallback at the same position. Context loss does the same.
 */
export type HoloCanvasEvents = { onLost?(): void; onLowPerf?(): void; onPersonReady?(): void; onReady?(): void };
type Props = {
  video: HTMLVideoElement; openedAt: number; mode: "play" | "static"; enabled: boolean; mobile: boolean;
  events: React.MutableRefObject<HoloCanvasEvents>; publishStats: boolean;
};

const FOV = { wide: 34, tall: 42 };

function framing(aspect: number) {
  const fov = aspect < 0.8 ? FOV.tall : FOV.wide;
  const t = Math.tan(THREE.MathUtils.degToRad(fov / 2));
  const fitH = 3.05 / 2 / t;                    // dock (0) to above the person's head (~2.55), with margin
  const fitW = 2.5 / 2 / (t * aspect);          // the dock's width (2.14) with margin
  const dist = Math.max(fitH, fitW);
  return { fov, dist, target: new THREE.Vector3(0, 1.22, 0), height: 1.5 };
}

function backgroundTexture() {
  const c = document.createElement("canvas"); c.width = 16; c.height = 512;
  const x = c.getContext("2d")!;
  const g = x.createLinearGradient(0, 0, 0, 512);
  g.addColorStop(0, "#0e0818"); g.addColorStop(0.55, "#1c1230"); g.addColorStop(0.8, "#2a1b3d"); g.addColorStop(1, "#140c22");
  x.fillStyle = g; x.fillRect(0, 0, 16, 512);
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; return t;
}

function Environment() {
  const { gl, scene } = useThree();
  useEffect(() => {
    const pmrem = new THREE.PMREMGenerator(gl);
    const room = new RoomEnvironment();
    const env = pmrem.fromScene(room, 0.04).texture;
    scene.environment = env; scene.environmentIntensity = 0.32;
    const bg = backgroundTexture(); scene.background = bg;
    scene.fog = new THREE.Fog("#140c22", 9, 26);
    return () => { scene.environment = null; scene.background = null; scene.fog = null; env.dispose(); bg.dispose(); pmrem.dispose(); room.dispose?.(); };
  }, [gl, scene]);
  return null;
}

function Floor() {
  const geo = useMemo(() => new THREE.CircleGeometry(9, 64), []);
  const mat = useMemo(() => new THREE.MeshPhysicalMaterial({ color: "#100918", metalness: 0.25, roughness: 0.38, clearcoat: 0.7, clearcoatRoughness: 0.18, envMapIntensity: 0.7 }), []);
  useEffect(() => () => { geo.dispose(); mat.dispose(); }, [geo, mat]);
  return <mesh geometry={geo} material={mat} rotation-x={-Math.PI / 2} position-y={-0.001} />;
}

function Holo({ video, openedAt, mode, mobile, events, publishStats }: Omit<Props, "enabled">) {
  const { camera, gl, size, invalidate } = useThree();
  const dock = useMemo(() => createHoloDock({ mobile, logoUrl: "/brand/mawica-mark.png" }), [mobile]);
  const material = useMemo(() => createHoloMaterial(), []);
  const texture = useMemo(() => createHoloTexture(video), [video]);
  const plane = useMemo(() => new THREE.PlaneGeometry(1, 1), []);
  const person = useRef<THREE.Mesh>(null);
  const lensLight = useRef<THREE.PointLight>(null);
  const controls = useRef<OrbitControls | null>(null);
  const personReady = useRef(false);
  const lastInput = useRef(0);
  const statsAcc = useRef({ frames: 0, t0: 0, slow: 0, bad: 0, warm: 0 });

  useEffect(() => { material.uniforms.uVideo.value = texture; }, [material, texture]);
  useEffect(() => () => { dock.dispose(); material.dispose(); texture.dispose(); plane.dispose(); }, [dock, material, texture, plane]);

  // Orbit and zoom, limited so the person stays the subject; disabled during the reveal.
  useEffect(() => {
    const c = new OrbitControls(camera, gl.domElement);
    c.enablePan = false; c.enableDamping = mode === "play"; c.dampingFactor = 0.08; c.rotateSpeed = 0.55; c.zoomSpeed = 0.6;
    c.minAzimuthAngle = -0.95; c.maxAzimuthAngle = 0.95; c.minPolarAngle = 1.0; c.maxPolarAngle = 1.62;
    c.enabled = false;
    const touch = () => { lastInput.current = performance.now(); invalidate(); };
    c.addEventListener("change", touch); c.addEventListener("start", touch);
    controls.current = c;
    return () => { c.removeEventListener("change", touch); c.removeEventListener("start", touch); c.dispose(); controls.current = null; };
  }, [camera, gl, mode, invalidate]);

  // Draw on every new video frame (and only then, while nothing else moves).
  useEffect(() => {
    type RVFC = HTMLVideoElement & { requestVideoFrameCallback?(cb: () => void): number; cancelVideoFrameCallback?(id: number): void };
    const v = video as RVFC;
    let id = 0, timer = 0, alive = true;
    if (v.requestVideoFrameCallback) {
      const loop = () => { if (!alive) return; invalidate(); id = v.requestVideoFrameCallback!(loop); };
      id = v.requestVideoFrameCallback(loop);
    } else {
      timer = window.setInterval(() => { if (!v.paused) invalidate(); }, 33);
    }
    const kick = () => invalidate();
    v.addEventListener("seeked", kick); v.addEventListener("loadeddata", kick);
    return () => { alive = false; if (id && v.cancelVideoFrameCallback) v.cancelVideoFrameCallback(id); clearInterval(timer); v.removeEventListener("seeked", kick); v.removeEventListener("loadeddata", kick); };
  }, [video, invalidate]);

  // Development and owner preview: measure the shader's colour fidelity against the decoded frame (no effect in production).
  useEffect(() => {
    if (!publishStats) return;
    const w = window as unknown as { __holoFidelity?: () => ReturnType<typeof measureFidelity> };
    w.__holoFidelity = () => measureFidelity(gl, material, video);
    return () => { delete w.__holoFidelity; };
  }, [publishStats, gl, material, video]);

  useFrame((_, rawDt) => {
    const now = performance.now();
    const t = (now - openedAt) / 1000;
    const r = revealAt(t, mode === "static");
    const fx = mode === "play" ? 1 : 0;
    dock.update({ ...r, time: now / 1000, fx });
    if (lensLight.current) lensLight.current.intensity = 2.2 * Math.max(r.leds * 0.3, r.beam);

    // Person: frame geometry from the decoded video (a rendition switch changes it), camera-facing.
    const p = person.current;
    if (p) {
      const fp = video.videoWidth > 0 ? stackedPlane(video.videoWidth, video.videoHeight) : null;
      if (fp) {
        material.uniforms.uFrame.value.set(video.videoWidth, video.videoHeight);
        const s = personSize(fp);
        p.scale.set(s.width, s.height, 1);
        p.position.y = DOCK_TOP + 0.04 + s.height / 2;
      }
      p.visible = !!fp && r.person > 0.001;
      material.uniforms.uReveal.value = r.person;
      material.uniforms.uFx.value = fx;
      material.uniforms.uTime.value = now / 1000;
      p.rotation.y = faceCamera(camera.position.x, camera.position.z);
    }
    if (!personReady.current && t >= (mode === "static" ? 0 : VIDEO_START_S)) { personReady.current = true; events.current.onPersonReady?.(); }

    // Camera: a settle from close to the framed view during the reveal, then the recipient's own orbit.
    const aspect = size.width / Math.max(1, size.height);
    const f = framing(aspect);
    const cam = camera as THREE.PerspectiveCamera;
    if (cam.fov !== f.fov) { cam.fov = f.fov; cam.updateProjectionMatrix(); }
    const c = controls.current;
    const revealing = mode === "play" && t < REVEAL_S;
    if (c) {
      c.minDistance = f.dist * 0.62; c.maxDistance = f.dist * 1.35; c.target.copy(f.target);
      if (revealing || !c.enabled) {
        const k = r.camera;
        const d = THREE.MathUtils.lerp(f.dist * 0.72, f.dist, k);
        const h = THREE.MathUtils.lerp(0.75, f.height, k);
        const az = THREE.MathUtils.lerp(0.32, 0, k);
        cam.position.set(Math.sin(az) * d, h, Math.cos(az) * d);
        cam.lookAt(f.target.x, THREE.MathUtils.lerp(0.55, f.target.y, k), f.target.z);
        if (!revealing) { c.enabled = true; c.update(); }
      } else c.update();
    }

    // Keep drawing while something moves; the video's own frames invalidate separately.
    if (revealing || now - lastInput.current < 2000) invalidate();

    // Performance guard: only meaningful while frames are being drawn continuously.
    const a = statsAcc.current; a.frames++;
    if (a.t0 === 0) a.t0 = now;
    if (now - a.t0 > 1500) { a.t0 = now; a.frames = 1; return; } // a pause in drawing: restart the window
    if (now - a.t0 >= 1000) {
      const fps = (a.frames * 1000) / (now - a.t0);
      a.frames = 0; a.t0 = now;
      const continuous = revealing || !video.paused;
      if (continuous && ++a.warm > 2) {
        const expected = revealing ? 50 : 26; // video frames arrive at 30 fps
        if (fps < expected * 0.7) a.slow++; else a.slow = Math.max(0, a.slow - 1);
        if (a.slow >= 2 && gl.getPixelRatio() > 1) { gl.setPixelRatio(Math.max(1, gl.getPixelRatio() * 0.8)); a.slow = 0; }
        if (fps < (revealing ? 20 : 14) && gl.getPixelRatio() <= 1) { if (++a.bad >= 3) events.current.onLowPerf?.(); } else a.bad = 0;
      }
      if (publishStats) (window as unknown as { __holo?: unknown }).__holo = { fps: Math.round(fps), dpr: +gl.getPixelRatio().toFixed(2), calls: gl.info.render.calls, triangles: gl.info.render.triangles, textures: gl.info.memory.textures, geometries: gl.info.memory.geometries, frame: [video.videoWidth, video.videoHeight], reveal: +r.person.toFixed(2) };
    }
    void rawDt;
  });

  return (
    <>
      <ambientLight intensity={0.22} />
      <directionalLight position={[2.2, 4, 3.4]} intensity={1.25} color="#ffe9cf" />
      <pointLight position={[-2.4, 2.6, -2.2]} intensity={7} distance={9} color="#9c7edb" />
      <pointLight ref={lensLight} position={[0, DOCK_TOP + 0.35, 0]} intensity={0} distance={3.2} color="#c9b6ff" />
      <primitive object={dock.group} />
      <mesh ref={person} geometry={plane} material={material} renderOrder={3} visible={false} />
    </>
  );
}

export default function HoloDockCanvas({ video, openedAt, mode, enabled, mobile, events, publishStats }: Props) {
  const maxDpr = mobile || (typeof navigator !== "undefined" && (navigator.hardwareConcurrency || 8) <= 4) ? 1.5 : 1.75;
  return (
    <Canvas
      frameloop={enabled ? "demand" : "never"}
      dpr={[1, maxDpr]}
      camera={{ position: [0, 1, 5], fov: FOV.wide, near: 0.1, far: 60 }}
      gl={{ alpha: false, antialias: !mobile, powerPreference: "high-performance", preserveDrawingBuffer: false }}
      onCreated={({ gl }) => {
        gl.toneMapping = THREE.ACESFilmicToneMapping; gl.toneMappingExposure = 1.0;
        gl.domElement.addEventListener("webglcontextlost", (e) => { e.preventDefault(); events.current.onLost?.(); }, { once: true });
        events.current.onReady?.();
      }}
    >
      <Environment />
      <Floor />
      <Holo video={video} openedAt={openedAt} mode={mode} mobile={mobile} events={events} publishStats={publishStats} />
    </Canvas>
  );
}
