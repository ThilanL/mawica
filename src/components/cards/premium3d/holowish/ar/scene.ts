import * as THREE from "three";
import { AR_UNIT_M } from "../../../holowish/ar";
import { faceCamera, personSize, revealAt, stackedPlane, VIDEO_START_S } from "../../../holowish/format";
import { createHoloDock, DOCK_TOP } from "../dock";
import { createFrameGuard, createHoloMaterial, createHoloTexture } from "../holo-material";

/**
 * The HoloWish AR scene (HW5): the HoloDock (pearl finish) and the sender's camera-facing hologram, at real-world scale. No XR and no React,
 * so the WebXR session (ar-session.ts) and the non-XR lab preview drive exactly the same object.
 *
 * The person is the recorded 2D video (mawica.holo.v1, the same shader as the card page) on a plane that turns about the dock's vertical axis
 * towards the viewer, so it never vanishes edge-on as the recipient walks around it. It is a hologram-style projection, not volumetric video.
 * The video element belongs to the card page (one element, one authorised rendition, its low-bandwidth choice kept); this scene only reads it.
 */
export type HoloArScene = {
  /** Put it at the hit-test pose. Its origin is the centre of the dock's base; it is already scaled to metres. */
  root: THREE.Group;
  /** Seconds after placing at which the video should start (0 with reduced motion). */
  videoStartAt: number;
  /** Advances the reveal to `t` seconds after placing and turns the person towards `camera`. */
  update(t: number, camera: THREE.Camera): void;
  dispose(): void;
};

export function createHoloArScene(o: { video: HTMLVideoElement; reduced: boolean; mobile?: boolean; logoUrl?: string }): HoloArScene {
  const root = new THREE.Group(); root.name = "mawica_holowish_ar";
  root.scale.setScalar(AR_UNIT_M);
  const dock = createHoloDock({ mobile: o.mobile ?? true, logoUrl: o.logoUrl ?? "/brand/mawica-mark.png", finish: "pearl", particles: o.reduced ? 0 : 40, pointScale: AR_UNIT_M });
  root.add(dock.group);

  const texture = createHoloTexture(o.video);
  const freshFrame = createFrameGuard(texture, o.video);
  const material = createHoloMaterial();
  material.uniforms.uVideo.value = texture;
  const plane = new THREE.PlaneGeometry(1, 1);
  const person = new THREE.Mesh(plane, material); person.name = "holo_person"; person.renderOrder = 3; person.visible = false;
  root.add(person);

  // Soft lavender light from the lens on the plinth and the floor.
  const lensLight = new THREE.PointLight("#c9b6ff", 0, 3.2 * AR_UNIT_M, 1.6);
  lensLight.position.set(0, DOCK_TOP + 0.35, 0); root.add(lensLight);

  const cam = new THREE.Vector3();
  function update(t: number, camera: THREE.Camera) {
    const r = revealAt(t, o.reduced), fx = o.reduced ? 0 : 1;
    dock.update({ ...r, time: t, fx });
    lensLight.intensity = 0.06 * Math.max(r.leds * 0.3, r.beam); // light falls off over metres here, not scene units
    // Only a stacked hologram file is drawn (never the flat file for a moment while the page switches renditions).
    const holoFile = (o.video.dataset.source ?? "holo").startsWith("holo");
    const fp = holoFile && o.video.videoWidth > 0 ? stackedPlane(o.video.videoWidth, o.video.videoHeight) : null;
    if (fp) {
      freshFrame();
      material.uniforms.uFrame.value.set(o.video.videoWidth, o.video.videoHeight);
      const s = personSize(fp);
      person.scale.set(s.width, s.height, 1);
      person.position.y = DOCK_TOP + 0.04 + s.height / 2;
    }
    person.visible = !!fp && r.person > 0.001;
    material.uniforms.uReveal.value = r.person;
    material.uniforms.uFx.value = fx;
    material.uniforms.uTime.value = t;
    camera.getWorldPosition(cam); root.worldToLocal(cam);
    person.rotation.y = faceCamera(cam.x, cam.z);
  }
  update(0, new THREE.PerspectiveCamera());

  return {
    root, update, videoStartAt: o.reduced ? 0 : VIDEO_START_S,
    dispose() { dock.dispose(); material.dispose(); texture.dispose(); plane.dispose(); root.clear(); },
  };
}
