// HW5: HoloWish AR. Pure decisions, plus the WebXR session lifecycle against a mocked navigator.xr (simulated, not a device test).
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as THREE from "three";
import { chooseArRoute } from "@/components/cards/arSupport";
import { AR_UNIT_M, CAMERA_MAX_DISTANCE_M, CAMERA_MIN_DISTANCE_M, CAMERA_SURFACE_BELOW_M, cameraViewPossible, clampScale, holoArError, holoArOffer, holoCameraError, nextArState, HOLO_AR_HINT, HOLO_CAMERA_HINT, surfacePoint } from "@/components/cards/holowish/ar";
import { HOLO_CARD_PERMISSIONS_POLICY, holoCameraViewOn } from "@/modules/holowish/camera-view";
import { personSize, stackedPlane, VIDEO_START_S } from "@/components/cards/holowish/format";

const root = path.resolve(__dirname, "..");
const read = (p: string) => readFileSync(path.join(root, p), "utf8");

const UA = {
  androidChrome: "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
  androidFirefox: "Mozilla/5.0 (Android 14; Mobile; rv:132.0) Gecko/132.0 Firefox/132.0",
  androidInstagram: "Mozilla/5.0 (Linux; Android 14; Pixel 8; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.0.0 Mobile Safari/537.36 Instagram 350.0.0.0.0 Android",
  iphoneSafari: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1",
  ipadDesktopMode: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15",
  macSafari: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15",
  macChrome: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  winFirefox: "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0",
};

describe("HW5: which AR a HoloWish recipient is offered (capabilities first)", () => {
  const offer = (webxr: boolean, quickLook: boolean, ua: string, touchPoints = 0, fallback: Parameters<typeof holoArOffer>[1] = null) =>
    holoArOffer(chooseArRoute({ webxr, quickLook, ua, touchPoints }), fallback);
  it("Android Chrome with immersive-ar: the hologram in WebXR", () => {
    expect(offer(true, false, UA.androidChrome, 5)).toBe("webxr");
  });
  it("iPhone and iPad (Quick Look): the dock preview only, never the hologram", () => {
    expect(offer(false, true, UA.iphoneSafari, 5)).toBe("dock-preview");
    expect(offer(false, true, UA.ipadDesktopMode, 5)).toBe("dock-preview"); // iPadOS reports a Mac user agent: the capability decides
  });
  it("computers get the QR help; in-app browsers get 'open in your browser'", () => {
    expect(offer(false, false, UA.macChrome)).toBe("desktop");
    expect(offer(false, false, UA.winFirefox)).toBe("desktop");
    expect(offer(false, true, UA.macSafari)).toBe("dock-preview"); // a Mac that reports Quick Look support (macOS has AR Quick Look viewing)
    expect(offer(false, false, UA.androidInstagram, 5)).toBe("in-app");
  });
  it("a phone without AR support gets no AR entry point", () => {
    expect(offer(false, false, UA.androidFirefox, 5)).toBeNull();
  });
  it("the hologram is not offered after a decode, error, context-loss or low-performance fallback", () => {
    for (const f of ["decode", "error", "context-lost", "low-performance"] as const) expect(offer(true, false, UA.androidChrome, 5, f), f).toBeNull();
    expect(offer(true, false, UA.androidChrome, 5, "chosen")).toBe("webxr"); // the simple view is a choice, not a failure
    expect(offer(false, true, UA.iphoneSafari, 5, "decode")).toBe("dock-preview"); // the dock preview never uses the video
  });
});

describe("HW9: the camera view offer (iPhone, and phones without WebXR AR)", () => {
  const offer = (webxr: boolean, quickLook: boolean, ua: string, camera: boolean, fallback: Parameters<typeof holoArOffer>[1] = null) => holoArOffer(chooseArRoute({ webxr, quickLook, ua, touchPoints: 5 }), fallback, camera);
  it("iPhone, iPad and Android without ARCore get the personalised camera view; Android with ARCore keeps full AR", () => {
    expect(offer(false, true, UA.iphoneSafari, true)).toBe("camera");
    expect(offer(false, true, UA.ipadDesktopMode, true)).toBe("camera");
    expect(offer(false, false, UA.androidFirefox, true)).toBe("camera");
    expect(offer(true, false, UA.androidChrome, true)).toBe("webxr");
  });
  it("switched off, everything is as before; a video that failed is never offered over the camera", () => {
    expect(offer(false, true, UA.iphoneSafari, false)).toBe("dock-preview");
    for (const f of ["decode", "error", "context-lost", "low-performance"] as const) expect(offer(false, true, UA.iphoneSafari, true, f), f).toBe("dock-preview");
    expect(offer(false, false, UA.androidInstagram, true)).toBe("in-app");
  });
  it("needs the server's permission, a phone, a camera API and a real browser", () => {
    const all = { allowed: true, mediaDevices: true, phone: true, inApp: false };
    expect(cameraViewPossible(all)).toBe(true);
    for (const off of [{ allowed: false }, { mediaDevices: false }, { phone: false }, { inApp: true }]) expect(cameraViewPossible({ ...all, ...off })).toBe(false);
  });
  it("places on the assumed surface, within reach, and never above the horizon", () => {
    expect(surfacePoint({ x: 0, y: 0.2, z: -1 })).toBeNull();
    expect(surfacePoint({ x: 0, y: 0, z: -1 })).toBeNull();
    const p = surfacePoint({ x: 0, y: -Math.SQRT1_2, z: -Math.SQRT1_2 })!;
    expect([p.x, +p.z.toFixed(3)]).toEqual([0, -CAMERA_SURFACE_BELOW_M]);
    expect(Math.abs(surfacePoint({ x: 0, y: -0.13, z: -0.99 })!.z)).toBeCloseTo(CAMERA_MAX_DISTANCE_M);
    expect(Math.abs(surfacePoint({ x: 0, y: -1, z: -0.01 })!.z)).toBeCloseTo(CAMERA_MIN_DISTANCE_M);
    expect([clampScale(9), clampScale(0.01), clampScale(NaN), clampScale(1.5)]).toEqual([3, 0.4, 1, 1.5]);
  });
  it("messages are plain, and never claim that the camera view finds surfaces", () => {
    expect(holoCameraError("NotAllowedError")).toMatch(/needs your camera/);
    expect(holoCameraError("NotReadableError")).toMatch(/Another app/);
    expect(holoCameraError(undefined)).toMatch(/plays on the card/);
    expect(Object.values(HOLO_CAMERA_HINT).join(" ")).not.toMatch(/find|scan|detect/i);
  });
});

describe("HW9: the hologram always shows the video's current frame", () => {
  it("uploads by itself when the browser's frame callback stops, and not when the callback works", async () => {
    const { createFrameGuard } = await import("@/components/cards/premium3d/holowish/holo-material");
    const texture = new THREE.Texture(), video = { readyState: 0, videoWidth: 0, currentTime: 0 } as unknown as { readyState: number; videoWidth: number; currentTime: number };
    const guard = createFrameGuard(texture, video as unknown as HTMLVideoElement);
    guard(); expect(texture.version).toBe(0); // nothing decoded yet
    video.readyState = 4; video.videoWidth = 720;
    guard(); expect(texture.version).toBe(1); // the first frame, even while paused
    guard(); expect(texture.version).toBe(1); // unchanged video: no extra upload
    video.currentTime = 0.1; guard(); expect(texture.version).toBe(2);
    video.currentTime = 0; guard(); expect(texture.version).toBe(3); // replay
    video.videoWidth = 432; guard(); expect(texture.version).toBe(4); // the lighter file
    for (let i = 1; i <= 5; i++) { video.currentTime = i / 30; texture.needsUpdate = true; guard(); }
    expect(texture.version).toBe(9); // five callback uploads, none added
  });
  it("the page never swaps the hologram file, or removes the controls, while the recipient is in AR", () => {
    const x = read("src/components/cards/holowish/HoloWishExperience.tsx");
    expect(x).toMatch(/const toFallback = useCallback\(\(reason: FallbackReason\) => \{\s*if \(inAr\.current\) \{ deferred\.current \?\?= reason; return; \}/);
    expect(x).toContain("(!failed || arActive) && <HoloArButton");
    expect(read("src/components/cards/holowish/HoloArButton.tsx")).toContain('if ((!offer && (state === null || state === "ended")) || !p.video) return null;');
  });
});

describe("HW5: session states, messages and scale", () => {
  it("state machine: scanning → ready → placed → playing; tracking loss and recovery", () => {
    expect(nextArState("starting", { hit: false })).toBe("scanning");
    expect(nextArState("scanning", { hit: true })).toBe("ready");
    expect(nextArState("ready", { hit: false })).toBe("scanning");
    expect(nextArState("ready", { placed: true, videoStarted: false })).toBe("placed");
    expect(nextArState("placed", { placed: true, videoStarted: true })).toBe("playing");
    expect(nextArState("playing", { tracking: false })).toBe("tracking-lost");
    expect(nextArState("tracking-lost", { placed: true, videoStarted: true, tracking: true })).toBe("playing");
    expect(nextArState("tracking-lost", { hit: false, tracking: true })).toBe("scanning");
    expect(nextArState("ended", { hit: true })).toBe("ended");
    expect(nextArState("error", { placed: true })).toBe("error");
  });
  it("minimal, plain instructions", () => {
    expect(HOLO_AR_HINT.scanning).toMatch(/move your phone slowly/i);
    expect(HOLO_AR_HINT.ready).toMatch(/tap to place/i);
    expect(HOLO_AR_HINT["tracking-lost"]).toMatch(/point your phone back/i);
  });
  it("denied permission and unsupported features get clear messages that point back to the card", () => {
    expect(holoArError("NotAllowedError")).toMatch(/permission/i);
    expect(holoArError("SecurityError")).toMatch(/permission/i);
    expect(holoArError("NotSupportedError")).toMatch(/plays on the card/);
    expect(holoArError("no-hit-test")).toMatch(/surfaces/);
    expect(holoArError(undefined)).toMatch(/plays on the card/);
  });
  it("realistic tabletop scale: a 32 cm dock and a projection about 31 cm tall", () => {
    const dockDiameter = 2 * 1.07 * AR_UNIT_M;
    expect(dockDiameter).toBeGreaterThan(0.28); expect(dockDiameter).toBeLessThan(0.36);
    const portrait = personSize(stackedPlane(720, 2 * 1280 + 16)!);
    const h = portrait.height * AR_UNIT_M;
    expect(h).toBeGreaterThan(0.25); expect(h).toBeLessThan(0.4);
    const landscape = personSize(stackedPlane(1280, 2 * 720 + 16)!);
    expect(landscape.width * AR_UNIT_M).toBeLessThanOrEqual(2.7 * AR_UNIT_M + 1e-9);
  });
});

// ---- WebXR session lifecycle against a mocked browser -------------------------------------------------------------------------
const made = vi.hoisted(() => ({ renderers: [] as unknown[], scenes: [] as { root: import("three").Group; videoStartAt: number; update: ReturnType<typeof import("vitest").vi.fn>; dispose: ReturnType<typeof import("vitest").vi.fn> }[] }));

vi.mock("three", async (importOriginal) => {
  const t = await importOriginal<typeof import("three")>();
  class FakeRenderer {
    loop: ((t: number, f?: unknown) => void) | null = null;
    session: unknown = null; ref = {};
    domElement = Object.assign(new EventTarget(), { style: {} as Record<string, string>, dataset: {} as Record<string, string>, remove: vi.fn() }); setSize() {}
    xr = { enabled: false, setReferenceSpaceType: vi.fn(), setSession: async (s: unknown) => { this.session = s; }, getReferenceSpace: () => this.ref, getCamera: () => new t.PerspectiveCamera() };
    outputColorSpace = ""; toneMapping = 0;
    setPixelRatio() {} render = vi.fn(); dispose = vi.fn(); forceContextLoss = vi.fn();
    setAnimationLoop(fn: ((t: number, f?: unknown) => void) | null) { this.loop = fn; }
    constructor() { made.renderers.push(this); }
  }
  class FakePMREM { fromScene() { return { texture: new t.Texture() }; } dispose = vi.fn(); }
  return { ...t, WebGLRenderer: FakeRenderer, PMREMGenerator: FakePMREM };
});
vi.mock("three/addons/environments/RoomEnvironment.js", async () => ({ RoomEnvironment: (await import("three")).Scene }));
vi.mock("@/components/cards/premium3d/holowish/ar/scene", async () => {
  const t = await import("three");
  return { createHoloArScene: () => { const s = { root: new t.Group(), videoStartAt: VIDEO_START_S, update: vi.fn(), dispose: vi.fn() }; made.scenes.push(s); return s; } };
});

type FakeRendererT = { loop: ((t: number, f?: unknown) => void) | null; render: ReturnType<typeof vi.fn>; dispose: ReturnType<typeof vi.fn>; forceContextLoss: ReturnType<typeof vi.fn>; domElement: { remove: ReturnType<typeof vi.fn> } };

class FakeSession extends EventTarget {
  visibilityState = "visible"; renderState = {};
  hitSource: { cancel: ReturnType<typeof vi.fn> } | undefined = { cancel: vi.fn() };
  requestReferenceSpace = vi.fn(async () => ({}));
  requestHitTestSource = vi.fn(async () => this.hitSource);
  end = vi.fn(async () => { this.dispatchEvent(new Event("end")); });
}
const pose = new THREE.Matrix4().makeTranslation(0.2, -0.8, -1.2).toArray();
const frame = (o: { tracking?: boolean; hit?: boolean }) => ({
  getViewerPose: () => (o.tracking === false ? null : {}),
  getHitTestResults: () => (o.hit ? [{ getPose: () => ({ transform: { matrix: pose } }) }] : []),
});

describe("HW5: WebXR session lifecycle (mocked navigator.xr)", () => {
  let now = 0, session: FakeSession, requestSession: ReturnType<typeof vi.fn>;
  const video = { pause: vi.fn(), currentTime: 12, dataset: { source: "holo" } } as unknown as HTMLVideoElement & { pause: ReturnType<typeof vi.fn> };
  beforeEach(() => {
    made.renderers.length = 0; made.scenes.length = 0; now = 0; video.pause.mockClear();
    session = new FakeSession();
    requestSession = vi.fn(async () => session);
    vi.stubGlobal("navigator", { xr: { requestSession } });
    vi.stubGlobal("window", { devicePixelRatio: 3 });
    vi.stubGlobal("document", { body: { appendChild: vi.fn() } });
    vi.spyOn(performance, "now").mockImplementation(() => now);
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  const start = async (over: Partial<Parameters<typeof import("@/components/cards/premium3d/holowish/ar/session").startHoloAR>[0]> = {}) => {
    const { startHoloAR } = await import("@/components/cards/premium3d/holowish/ar/session");
    const states: string[] = [], errors: string[] = [], playVideo = vi.fn();
    const handle = await startHoloAR({ video, overlay: {} as HTMLElement, reduced: false, playVideo, onState: (s, i) => { states.push(s); if (i?.error) errors.push(i.error); }, ...over });
    return { handle, states, errors, playVideo, r: made.renderers[0] as FakeRendererT, scene: made.scenes[0] };
  };

  it("asks only for hit-test (+ optional DOM overlay); never raw camera access", async () => {
    await start();
    expect(requestSession).toHaveBeenCalledTimes(1);
    const [mode, init] = requestSession.mock.calls[0];
    expect(mode).toBe("immersive-ar");
    expect(init.requiredFeatures).toEqual(["hit-test"]);
    expect(init.optionalFeatures).toEqual(["dom-overlay"]);
    expect(JSON.stringify(init)).not.toMatch(/camera-access|depth-sensing|anchors|image-tracking/);
  });

  it("permission refused: the error propagates and nothing is created", async () => {
    requestSession.mockRejectedValueOnce(Object.assign(new Error("denied"), { name: "NotAllowedError" }));
    await expect(start()).rejects.toMatchObject({ name: "NotAllowedError" });
    expect(made.renderers).toHaveLength(0);
    expect(made.scenes).toHaveLength(0);
  });

  it("no WebXR at all: NotSupportedError", async () => {
    vi.stubGlobal("navigator", {});
    await expect(start()).rejects.toMatchObject({ name: "NotSupportedError" });
  });

  it("no hit-test source: ends the session, releases everything, reports 'no-hit-test'", async () => {
    session.hitSource = undefined;
    const { states, errors, r, scene } = await start();
    expect(session.end).toHaveBeenCalled();
    expect(errors).toEqual(["no-hit-test"]);
    expect(states.at(-1)).toBe("error");
    expect(scene.dispose).toHaveBeenCalledTimes(1);
    expect(r.dispose).toHaveBeenCalled(); expect(r.forceContextLoss).toHaveBeenCalled(); expect(r.domElement.remove).toHaveBeenCalled();
  });

  it("scan → place on tap → reveal → the page's video plays at the reveal time; tracking loss and recovery", async () => {
    const { states, playVideo, r, scene } = await start();
    expect(states.slice(0, 2)).toEqual(["starting", "scanning"]);
    session.dispatchEvent(new Event("select")); // a tap before a surface is found does nothing
    expect(scene.root.visible).toBe(false);
    r.loop!(0, frame({ hit: true }));
    expect(states.at(-1)).toBe("ready");
    now = 1000; session.dispatchEvent(new Event("select"));
    expect(scene.root.visible).toBe(true);
    expect(scene.root.position.toArray().map((v) => +v.toFixed(3))).toEqual([0.2, -0.8, -1.2]);
    expect(states.at(-1)).toBe("placed");
    expect(video.currentTime).toBe(0); // the reveal starts the wish from the beginning
    now = 1000 + (VIDEO_START_S - 0.1) * 1000; r.loop!(0, frame({}));
    expect(playVideo).not.toHaveBeenCalled();
    now = 1000 + (VIDEO_START_S + 0.05) * 1000; r.loop!(0, frame({}));
    expect(playVideo).toHaveBeenCalledTimes(1);
    expect(states.at(-1)).toBe("playing");
    expect(scene.update).toHaveBeenCalled();
    r.loop!(0, frame({ tracking: false }));
    expect(states.at(-1)).toBe("tracking-lost");
    r.loop!(0, frame({}));
    expect(states.at(-1)).toBe("playing");
    expect(playVideo).toHaveBeenCalledTimes(1);
  });

  it("reduced motion: the video starts as soon as the dock is placed", async () => {
    made.scenes.length = 0;
    const { playVideo, r, scene } = await start({ reduced: true });
    scene.videoStartAt = 0;
    r.loop!(0, frame({ hit: true }));
    session.dispatchEvent(new Event("select"));
    r.loop!(0, frame({}));
    expect(playVideo).toHaveBeenCalledTimes(1);
  });

  it("move and replay; exit stops the session and releases every rendering resource exactly once", async () => {
    const { handle, states, r, scene } = await start();
    r.loop!(0, frame({ hit: true })); session.dispatchEvent(new Event("select"));
    handle.reposition();
    expect(scene.root.visible).toBe(false); expect(states.at(-1)).toBe("scanning"); expect(video.pause).toHaveBeenCalled();
    r.loop!(0, frame({ hit: true })); session.dispatchEvent(new Event("select"));
    handle.replay(); expect(video.currentTime).toBe(0);
    handle.end();
    await Promise.resolve();
    expect(session.end).toHaveBeenCalled();
    expect(states.at(-1)).toBe("ended");
    expect(r.loop).toBeNull();
    expect(session.hitSource!.cancel).toHaveBeenCalled();
    expect(scene.dispose).toHaveBeenCalledTimes(1);
    expect(r.dispose).toHaveBeenCalledTimes(1); expect(r.forceContextLoss).toHaveBeenCalledTimes(1); expect(r.domElement.remove).toHaveBeenCalledTimes(1);
    session.dispatchEvent(new Event("end")); // a second end event changes nothing
    expect(scene.dispose).toHaveBeenCalledTimes(1);
  });

  it("the system ending the session (e.g. the user's back gesture) cleans up the same way", async () => {
    const { states, scene } = await start();
    session.dispatchEvent(new Event("end"));
    expect(states.at(-1)).toBe("ended");
    expect(scene.dispose).toHaveBeenCalledTimes(1);
  });

  it("the video pauses while the system covers the session", async () => {
    await start(); video.pause.mockClear();
    session.visibilityState = "hidden"; session.dispatchEvent(new Event("visibilitychange"));
    expect(video.pause).toHaveBeenCalledTimes(1);
  });
});

describe("HW9: camera view lifecycle (stand-in camera; not a device test)", () => {
  let now = 0, order: string[], track: EventTarget & { stop: ReturnType<typeof vi.fn> }, win: EventTarget, doc: EventTarget & { hidden: boolean };
  const video = { pause: vi.fn(), currentTime: 9, dataset: { source: "holo" } } as unknown as HTMLVideoElement & { pause: ReturnType<typeof vi.fn> };
  const stage = () => Object.assign(new EventTarget(), { clientWidth: 390, clientHeight: 844, appendChild: vi.fn(), getBoundingClientRect: () => ({ left: 0, top: 0, width: 390, height: 844 }) });
  const ev = (type: string, o: object) => Object.assign(new Event(type), o);
  const tilt = (beta: number, alpha = 0) => { win.dispatchEvent(ev("deviceorientation", { alpha, beta, gamma: 0 })); };
  const frames = (r: FakeRendererT, n = 40) => { for (let i = 0; i < n; i++) { now += 16; r.loop!(now); } };
  const touch = (el: EventTarget, type: string, id: number, clientX: number, clientY: number) => el.dispatchEvent(ev(type, { pointerId: id, clientX, clientY }));
  const tap = (el: EventTarget) => { touch(el, "pointerdown", 1, 195, 422); touch(el, "pointerup", 1, 195, 422); };
  const getUserMedia = vi.fn();
  beforeEach(() => {
    made.renderers.length = 0; made.scenes.length = 0; now = 0; order = []; video.pause.mockClear(); getUserMedia.mockReset();
    track = Object.assign(new EventTarget(), { stop: vi.fn(), kind: "video" });
    getUserMedia.mockImplementation(async () => { order.push("camera"); return { getTracks: () => [track], getVideoTracks: () => [track] }; });
    win = Object.assign(new EventTarget(), { devicePixelRatio: 3, screen: { orientation: { angle: 0 } } });
    doc = Object.assign(new EventTarget(), { hidden: false, createElement: () => ({ setAttribute() {}, play: async () => {}, remove: vi.fn() }) });
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } }); vi.stubGlobal("window", win); vi.stubGlobal("document", doc);
    vi.stubGlobal("DeviceOrientationEvent", { requestPermission: async () => { order.push("motion"); return "granted"; } });
    vi.spyOn(performance, "now").mockImplementation(() => now);
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });
  const start = async () => {
    const { startHoloCamera } = await import("@/components/cards/premium3d/holowish/ar/camera-session");
    const states: string[] = [], errors: string[] = [], playVideo = vi.fn(), el = stage();
    const handle = await startHoloCamera({ video, stage: el as unknown as HTMLElement, reduced: false, playVideo, onState: (s, i) => { states.push(s); if (i?.error) errors.push(i.error); } });
    return { handle, states, errors, playVideo, el, r: made.renderers[0] as FakeRendererT, scene: made.scenes[0] };
  };

  it("asks for motion first (iOS needs the tap), then the rear camera only; never the microphone", async () => {
    await start();
    expect(order).toEqual(["motion", "camera"]);
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(getUserMedia.mock.calls[0][0]).toMatchObject({ audio: false, video: { facingMode: { ideal: "environment" } } });
  });
  it("camera refused: the error propagates and nothing is created", async () => {
    getUserMedia.mockRejectedValueOnce(Object.assign(new Error("denied"), { name: "NotAllowedError" }));
    await expect(start()).rejects.toMatchObject({ name: "NotAllowedError" });
    expect([made.renderers.length, made.scenes.length]).toEqual([0, 0]);
  });
  it("level phone: scanning; tilted down: ready; tap: placed; the video plays at its cue; turning away and back keeps the dock where it was", async () => {
    const { states, playVideo, el, r, scene } = await start();
    tilt(90); frames(r); expect(states.at(-1)).toBe("scanning");
    tap(el); expect(scene.root.visible).toBe(false);
    tilt(50); frames(r); expect(states.at(-1)).toBe("ready");
    tap(el); expect(states.at(-1)).toBe("placed"); expect(video.currentTime).toBe(0);
    const at = scene.root.position.clone(); expect(at.y).toBeCloseTo(-CAMERA_SURFACE_BELOW_M); expect(at.z).toBeLessThan(-0.4);
    frames(r, Math.ceil((VIDEO_START_S * 1000) / 16) - 5); expect(playVideo).not.toHaveBeenCalled();
    frames(r, 10); expect(playVideo).toHaveBeenCalledTimes(1); expect(states.at(-1)).toBe("playing");
    tilt(50, 120); frames(r, 60); expect(states.at(-1)).toBe("tracking-lost"); expect(scene.root.position.equals(at)).toBe(true);
    tilt(50); frames(r, 60); expect(states.at(-1)).toBe("playing"); expect(playVideo).toHaveBeenCalledTimes(1);
  });
  it("without motion the dock can still be placed, dragged and resized within limits", async () => {
    vi.stubGlobal("DeviceOrientationEvent", { requestPermission: async () => { throw new Error("refused"); } });
    const { states, el, r, scene } = await start();
    frames(r); expect(states.at(-1)).toBe("ready"); tap(el);
    const from = scene.root.position.x;
    touch(el, "pointerdown", 1, 195, 422); touch(el, "pointermove", 1, 230, 422); touch(el, "pointermove", 1, 280, 422); touch(el, "pointerup", 1, 280, 422);
    expect(scene.root.position.x).toBeGreaterThan(from);
    touch(el, "pointerdown", 1, 180, 422); touch(el, "pointerdown", 2, 200, 422); touch(el, "pointermove", 2, 390, 422);
    expect(scene.root.scale.x).toBeCloseTo(3);
  });
  it("replay, move and exit; the camera is switched off and everything released exactly once", async () => {
    const { handle, states, el, r, scene } = await start();
    tilt(50); frames(r); tap(el); handle.replay(); expect(video.currentTime).toBe(0);
    handle.reposition(); expect(scene.root.visible).toBe(false); frames(r); tap(el); expect(states.at(-1)).toBe("placed");
    handle.end(); handle.end();
    expect(track.stop).toHaveBeenCalledTimes(1); expect(scene.dispose).toHaveBeenCalledTimes(1); expect(r.dispose).toHaveBeenCalledTimes(1);
    expect(r.loop).toBeNull(); expect(states.filter((s) => s === "ended")).toHaveLength(1);
  });
  it("the phone taking the camera away, or lost graphics, ends the view with a message; the background pauses the video", async () => {
    const { states, errors, scene } = await start();
    video.pause.mockClear(); doc.hidden = true; doc.dispatchEvent(new Event("visibilitychange")); expect(video.pause).toHaveBeenCalled();
    track.dispatchEvent(new Event("ended"));
    expect(states.at(-1)).toBe("error"); expect(errors).toEqual(["camera-stopped"]); expect(track.stop).toHaveBeenCalled(); expect(scene.dispose).toHaveBeenCalledTimes(1);
  });
});

describe("HW5: privacy, honesty and boundaries (source checks)", () => {
  const files = ["src/components/cards/holowish/ar.ts", "src/components/cards/holowish/HoloArButton.tsx", "src/components/cards/premium3d/holowish/ar/session.ts", "src/components/cards/premium3d/holowish/ar/scene.ts", "src/components/cards/premium3d/holowish/ar/dock-model.ts", "src/components/cards/premium3d/holowish/ar/stage.ts", "src/components/cards/premium3d/holowish/ar/camera-session.ts"];
  it("no network calls, storage or third-party services in the AR code", () => {
    for (const f of files) {
      const s = read(f);
      expect(s, f).not.toMatch(/\bfetch\(|XMLHttpRequest|sendBeacon|WebSocket|localStorage|indexedDB|https?:\/\/(?!claude)/);
    }
  });
  it("the AR video is the page's own element (authorised same-origin rendition); no media URL is built in AR code", () => {
    for (const f of files) expect(read(f), f).not.toMatch(/\/api\/holowish\/media|blob\.core\.windows\.net/);
  });
  it("the iPhone preview never claims to be the hologram, and never touches the video", () => {
    const btn = read("src/components/cards/holowish/HoloArButton.tsx");
    expect(btn).toContain("HoloDock in AR (preview)");
    expect(btn).toMatch(/shows the dock only/);
    expect(btn).toMatch(/video message can&apos;t play in iPhone AR/);
    const model = read("src/components/cards/premium3d/holowish/ar/dock-model.ts");
    expect(model).not.toMatch(/VideoTexture|HTMLVideoElement|createHoloMaterial/);
  });
  it("the HoloWish AR lab exists only in development (404 in production unless ENABLE_LAB=1)", () => {
    expect(read("src/app/(lab)/lab/holowish-ar/page.tsx")).toMatch(/NODE_ENV === "production" && process\.env\.ENABLE_LAB !== "1"\) notFound\(\)/);
  });
  it("security headers unchanged: camera stays off for page scripts, WebXR only on our own pages", () => {
    const cfg = read("next.config.ts");
    expect(cfg).toContain('"camera=(), microphone=(), geolocation=(), payment=(), xr-spatial-tracking=(self)"');
  });
  it("the camera picture is only shown: no code reads, records or copies it, and the view never calls itself full AR", () => {
    const s = read("src/components/cards/premium3d/holowish/ar/camera-session.ts");
    expect(s).not.toMatch(/MediaRecorder|ImageCapture|drawImage|getImageData|toBlob|toDataURL|captureStream|VideoTexture\(picture/);
    expect(read("src/components/cards/holowish/HoloArButton.tsx")).toMatch(/This is a camera view, not full AR/);
  });
  it("HW9: the camera is off unless switched on, and the card policy differs from the site's in the camera only", () => {
    expect([undefined, "", "off", "true", "1", "ON"].map((v) => holoCameraViewOn({ MAWICA_HOLOWISH_CAMERA_VIEW: v }))).toEqual(Array(6).fill(false));
    expect(holoCameraViewOn({ MAWICA_HOLOWISH_CAMERA_VIEW: "on" })).toBe(true);
    expect(read("next.config.ts")).toContain(`"${HOLO_CARD_PERMISSIONS_POLICY.replace("camera=(self)", "camera=()")}"`);
  });
  it("HW9: only a HoloWish's View card link loads the page afresh (its camera policy comes with the document); other cards keep in-app navigation", () => {
    const w = read("src/components/create/CreateWizard.tsx");
    expect(w).toMatch(/\{holowish[^\n]*\n\s*\? <a href=\{`\/c\/\$\{slug\}`\}[^\n]*\n\s*: <Link href=\{`\/c\/\$\{slug\}`\}/);
  });
  it("AR code is loaded only on demand: the button's on-tap dynamic imports are the only way into premium3d/holowish/ar/ outside the lab", () => {
    const btn = read("src/components/cards/holowish/HoloArButton.tsx");
    expect(btn).toMatch(/await import\("\.\.\/premium3d\/holowish\/ar\/session"\)/);
    expect(btn).toMatch(/await import\("\.\.\/premium3d\/holowish\/ar\/dock-model"\)/);
    const walk = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
    const importers = walk(path.join(root, "src")).filter((f) => /\.(tsx?|mjs)$/.test(f) && !f.includes(`${path.sep}lab${path.sep}`) && !f.includes(`${path.sep}holowish${path.sep}ar${path.sep}`) && !f.endsWith("HoloArLab.tsx"));
    for (const f of importers) {
      const src = readFileSync(f, "utf8").replace(/import type [^;]+;/g, "").replace(/await import\("[^"]+"\)/g, "");
      expect(src, f).not.toMatch(/holowish\/ar\/(session|scene|dock-model|stage|camera-session)/);
    }
    // the lab component is reached only from the development-only lab route
    const labUsers = importers.filter((f) => readFileSync(f, "utf8").includes("HoloArLab"));
    expect(labUsers).toEqual([]);
  });
});
