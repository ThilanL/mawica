// HW5: HoloWish AR. Pure decisions, plus the WebXR session lifecycle against a mocked navigator.xr (simulated, not a device test).
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as THREE from "three";
import { chooseArRoute } from "@/components/cards/arSupport";
import { AR_UNIT_M, holoArError, holoArOffer, nextArState, HOLO_AR_HINT } from "@/components/cards/holowish/ar";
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
    domElement = { style: {} as Record<string, string>, dataset: {} as Record<string, string>, remove: vi.fn() };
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

describe("HW5: privacy, honesty and boundaries (source checks)", () => {
  const files = ["src/components/cards/holowish/ar.ts", "src/components/cards/holowish/HoloArButton.tsx", "src/components/cards/premium3d/holowish/ar/session.ts", "src/components/cards/premium3d/holowish/ar/scene.ts", "src/components/cards/premium3d/holowish/ar/dock-model.ts"];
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
  it("AR code is loaded only on demand: the button's on-tap dynamic imports are the only way into premium3d/holowish/ar/ outside the lab", () => {
    const btn = read("src/components/cards/holowish/HoloArButton.tsx");
    expect(btn).toMatch(/await import\("\.\.\/premium3d\/holowish\/ar\/session"\)/);
    expect(btn).toMatch(/await import\("\.\.\/premium3d\/holowish\/ar\/dock-model"\)/);
    const walk = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
    const importers = walk(path.join(root, "src")).filter((f) => /\.(tsx?|mjs)$/.test(f) && !f.includes(`${path.sep}lab${path.sep}`) && !f.includes(`${path.sep}holowish${path.sep}ar${path.sep}`) && !f.endsWith("HoloArLab.tsx"));
    for (const f of importers) {
      const src = readFileSync(f, "utf8").replace(/import type [^;]+;/g, "").replace(/await import\("[^"]+"\)/g, "");
      expect(src, f).not.toMatch(/holowish\/ar\/(session|scene|dock-model)/);
    }
    // the lab component is reached only from the development-only lab route
    const labUsers = importers.filter((f) => readFileSync(f, "utf8").includes("HoloArLab"));
    expect(labUsers).toEqual([]);
  });
});
