"use client";

import { useEffect, useRef, useState } from "react";
import * as THREE from "three";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { renditionFile } from "../../holowish/format";
import { createHoloArScene } from "./ar/scene";
import { exportHoloDockUSDZ } from "./ar/dock-model";

/**
 * HW5 lab (development only): the exact AR scene (ar-scene.ts, metres, pearl dock, the hologram shader) in an ordinary WebGL canvas over a
 * neutral stand-in "room", so it can be reviewed and previewed on a computer. It is NOT the camera passthrough, and not a device test.
 * ?media=<HoloWish media id>  a local published card's media (served by the same authorised rendition route as the card)
 * ?t=<seconds>                freeze the reveal at that time (previews); without it the reveal plays and the video starts at its cue
 * ?rendition=holo-light       the low-bandwidth file
 * Also exports the iPhone dock preview (USDZ) in this browser and reports its size and contents.
 */
export function HoloArLab() {
  const host = useRef<HTMLDivElement>(null);
  const [usdz, setUsdz] = useState<string>("");

  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    const media = q.get("media"), freeze = q.has("t") ? Number(q.get("t")) : null;
    const rendition = q.get("rendition") === "holo-light" ? "holo-light" : "holo";
    const el = host.current!;
    const renderer = new THREE.WebGLRenderer({ antialias: true });
    renderer.setPixelRatio(Math.min(2, window.devicePixelRatio));
    renderer.setSize(el.clientWidth, el.clientHeight);
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    el.appendChild(renderer.domElement);
    const scene = new THREE.Scene();
    scene.background = new THREE.Color("#d9d3cc"); // stand-in for a lit room
    const pmrem = new THREE.PMREMGenerator(renderer);
    scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    scene.add(new THREE.HemisphereLight("#fff6ee", "#5a4a60", 0.7));
    const sun = new THREE.DirectionalLight("#fff3e6", 1.0); sun.position.set(0.4, 1.6, 0.8); scene.add(sun);
    const floorMat = new THREE.MeshStandardMaterial({ color: "#b59a7e", roughness: 0.85 });
    const floor = new THREE.Mesh(new THREE.PlaneGeometry(6, 6).rotateX(-Math.PI / 2), floorMat); scene.add(floor);
    const camera = new THREE.PerspectiveCamera(60, el.clientWidth / el.clientHeight, 0.01, 20);
    camera.position.set(0, 0.42, 0.72); // a phone held at chest height, a step away from a dock on a low table
    const controls = new OrbitControls(camera, renderer.domElement); controls.target.set(0, 0.17, 0); controls.update();

    const video = document.createElement("video");
    video.crossOrigin = "anonymous"; video.playsInline = true; video.muted = true; video.loop = false; video.preload = "auto";
    video.dataset.source = rendition;
    if (media) video.src = `/api/holowish/media/${encodeURIComponent(media)}/${renditionFile(rendition)}`;
    const holo = createHoloArScene({ video, reduced: q.get("motion") === "reduced", mobile: false });
    scene.add(holo.root);

    const started = performance.now(); let playing = false, frames = 0, last = started;
    const stats = { fps: 0, calls: 0, triangles: 0, textures: 0, geometries: 0, ready: false };
    (window as unknown as { __holoArLab?: unknown }).__holoArLab = stats;
    if (freeze !== null && media) video.addEventListener("loadeddata", () => { video.currentTime = Math.max(0, freeze - holo.videoStartAt); }, { once: true });
    video.addEventListener("seeked", () => { stats.ready = true; });
    renderer.setAnimationLoop(() => {
      const t = freeze ?? (performance.now() - started) / 1000;
      if (freeze === null && !playing && media && t >= holo.videoStartAt) { playing = true; video.play().catch(() => {}); }
      holo.update(t, camera);
      renderer.render(scene, camera);
      frames++; const now = performance.now();
      if (now - last > 1000) { stats.fps = Math.round((frames * 1000) / (now - last)); frames = 0; last = now; }
      stats.calls = renderer.info.render.calls; stats.triangles = renderer.info.render.triangles;
      stats.textures = renderer.info.memory.textures; stats.geometries = renderer.info.memory.geometries;
      if (!media) stats.ready = true;
    });
    // Pixel probe (lab only): render once with and once without the person and compare, to check that the hologram is drawn and cut out
    // by its alpha (changed pixels cover only part of the person's plane), and sample skin-tone pixels.
    (window as unknown as { __holoArProbe?: unknown }).__holoArProbe = () => {
      const person = holo.root.getObjectByName("holo_person")!, gl = renderer.getContext();
      const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight, a = new Uint8Array(w * h * 4), b = new Uint8Array(w * h * 4);
      renderer.render(scene, camera); gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, a);
      const was = person.visible; person.visible = false;
      renderer.render(scene, camera); gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, b); person.visible = was;
      // the plane's projected area
      const box = new THREE.Box3().setFromObject(person), pts = [0, 1].flatMap((i) => [0, 1].flatMap((j) => [0, 1].map((k) => new THREE.Vector3(i ? box.max.x : box.min.x, j ? box.max.y : box.min.y, k ? box.max.z : box.min.z).project(camera))));
      const x0 = Math.max(0, Math.floor(((Math.min(...pts.map((p) => p.x)) + 1) / 2) * w)), x1 = Math.min(w, Math.ceil(((Math.max(...pts.map((p) => p.x)) + 1) / 2) * w));
      const y0 = Math.max(0, Math.floor(((Math.min(...pts.map((p) => p.y)) + 1) / 2) * h)), y1 = Math.min(h, Math.ceil(((Math.max(...pts.map((p) => p.y)) + 1) / 2) * h));
      let changed = 0, outside = 0; const sum = [0, 0, 0];
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4, d = Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]);
        if (d > 24) { if (x >= x0 && x < x1 && y >= y0 && y < y1) { changed++; sum[0] += a[i]; sum[1] += a[i + 1]; sum[2] += a[i + 2]; } else outside++; }
      }
      const area = Math.max(1, (x1 - x0) * (y1 - y0));
      return { planePx: area, changedPx: changed, coverage: +(changed / area).toFixed(3), changedOutsidePlane: outside, meanRgb: sum.map((v) => Math.round(v / Math.max(1, changed))), personHeightM: +(box.max.y - box.min.y).toFixed(3), dockTopM: +(0.3 * 0.15).toFixed(3) };
    };
    // Disposal check (lab only): build a second AR scene, render it, dispose it, and compare the renderer's live GPU objects.
    (window as unknown as { __holoArDisposeCheck?: unknown }).__holoArDisposeCheck = async () => {
      const m = () => ({ geometries: renderer.info.memory.geometries, textures: renderer.info.memory.textures, programs: renderer.info.programs?.length ?? 0 });
      const before = m();
      const extra = createHoloArScene({ video, reduced: false, mobile: true }); extra.root.position.x = 0.4; scene.add(extra.root);
      extra.update(6, camera); renderer.render(scene, camera); await new Promise((r) => setTimeout(r, 300));
      const during = m();
      scene.remove(extra.root); extra.dispose(); renderer.render(scene, camera);
      return { before, during, after: m() };
    };
    const onResize = () => { renderer.setSize(el.clientWidth, el.clientHeight); camera.aspect = el.clientWidth / el.clientHeight; camera.updateProjectionMatrix(); };
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("resize", onResize);
      renderer.setAnimationLoop(null); controls.dispose(); holo.dispose(); floor.geometry.dispose(); floorMat.dispose();
      scene.environment?.dispose(); pmrem.dispose(); renderer.dispose(); renderer.domElement.remove();
      video.removeAttribute("src"); video.load();
    };
  }, []);

  async function exportUsdz() {
    setUsdz("Exporting…");
    try {
      const r = await exportHoloDockUSDZ();
      const buf = new Uint8Array(await r.blob.arrayBuffer());
      // List the zip's entries (local file headers) to show what the file carries.
      const names: string[] = [];
      for (let i = 0; i + 30 < buf.length; ) {
        if (buf[i] !== 0x50 || buf[i + 1] !== 0x4b || buf[i + 2] !== 3 || buf[i + 3] !== 4) break;
        const v = new DataView(buf.buffer, i);
        const size = v.getUint32(18, true), nameLen = v.getUint16(26, true), extra = v.getUint16(28, true);
        names.push(new TextDecoder().decode(buf.subarray(i + 30, i + 30 + nameLen)));
        i += 30 + nameLen + extra + size;
      }
      const usda = new TextDecoder().decode(buf.subarray(0, Math.min(buf.length, 400000)));
      const report = { bytes: r.bytes, ms: r.ms, entries: names, hasVideo: /\.mp4|\.mov|VideoTexture/i.test(usda), meshes: (usda.match(/def Mesh/g) ?? []).length };
      (window as unknown as { __holoUsdz?: unknown }).__holoUsdz = report;
      setUsdz(JSON.stringify(report));
    } catch (e) { setUsdz(`Failed: ${(e as Error).message}`); }
  }

  return (
    <main className="relative h-dvh w-full">
      <div ref={host} className="absolute inset-0" data-holo-ar-lab />
      <div className="absolute left-3 top-3 max-w-md rounded-xl bg-midnight/80 p-3 text-xs text-ivory">
        <p className="font-semibold">HoloWish AR lab (development only; a stand-in room, not the camera)</p>
        <button type="button" className="mt-2 rounded-full bg-rose px-3 py-1 font-semibold" onClick={exportUsdz} data-export-usdz>Export iPhone dock preview (USDZ)</button>
        {usdz && <p className="mt-2 break-all" data-usdz-report>{usdz}</p>}
      </div>
    </main>
  );
}
