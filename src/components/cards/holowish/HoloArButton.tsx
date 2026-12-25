"use client";

import { useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { chooseArRoute, chromeIntent, inAppBrowser, isAndroid, isPhoneOrTablet } from "../arSupport";
import type { startHoloCamera as StartHoloCamera } from "../premium3d/holowish/ar/camera-session";
import type { HoloArHandle } from "../premium3d/holowish/ar/session";
import { cameraViewPossible, HOLO_AR_HINT, HOLO_AR_VIDEO_NOTE, HOLO_CAMERA_HINT, holoArError, holoArOffer, holoCameraError, type HoloArOffer, type HoloArState, type HoloArVideoNote } from "./ar";
import type { FallbackReason } from "./format";

/**
 * "See it in your room" on a HoloWish card (HW5, HW9). Shown only where it can work, decided from real capabilities (ar.ts):
 *   Android Chrome with ARCore: "View in AR", full spatial AR (WebXR). The personalised hologram on the HoloDock, fixed in the room.
 *   iPhone, iPad and phones without WebXR AR: "Camera view", the same hologram and voice over the live camera picture. Not spatial AR, and the
 *   dialog says so before the camera is asked for. The dock alone in Apple's AR viewer stays available from there, labelled as having no video.
 *   A computer: the card's QR code, to open it on a phone. A phone's in-app browser: how to open the card in Chrome or Safari.
 * The code loads only on the tap. The page's own video element (same authorised rendition, low-bandwidth choice kept) plays in every view;
 * leaving returns to the card's HoloDock at the same place in the video.
 */
export function HoloArButton(p: {
  slug: string;
  video: HTMLVideoElement | null;
  fallback: FallbackReason | null;
  reduced: boolean;
  /** Development only: forced detection result (set by the WebXR emulator). */
  forcedRoute?: "webxr" | null;
  /** The server allows the camera on this page (HW9). */
  cameraView: boolean;
  onActive(active: boolean): void;
  /** Resolves false when the browser wants another tap before it plays. */
  playVideo(): Promise<boolean>;
  /** The page's own sound toggle (keeps the card's controls in step). */
  toggleMute(): void;
  /** Hides the button (not the session) while the card's message sheet covers it. */
  hideButton?: boolean;
}) {
  const [route, setRoute] = useState<ReturnType<typeof chooseArRoute>>(null);
  const [state, setState] = useState<HoloArState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [playing, setPlaying] = useState(false);
  const [muted, setMuted] = useState(false);
  const [help, setHelp] = useState<"desktop" | "in-app" | "preview" | "camera" | null>(null);
  const [mode, setMode] = useState<"webxr" | "camera">("webxr");
  const [camera, setCamera] = useState(false);
  const [note, setNote] = useState<HoloArVideoNote>(null);
  const stage = useRef<HTMLDivElement>(null);
  const mounted = useRef(true);
  const over = useRef(false); // the current view already ended (it can end before its start call returns)
  const run = useRef(0); // which start is current
  const cameraCode = useRef<typeof StartHoloCamera | null>(null);
  const [copied, setCopied] = useState(false);
  const overlay = useRef<HTMLDivElement>(null);
  const handle = useRef<HoloArHandle | null>(null);
  const quick = useRef<{ url: string; link: HTMLAnchorElement } | null>(null);
  const dropQuick = () => { if (quick.current) { URL.revokeObjectURL(quick.current.url); quick.current.link.remove(); quick.current = null; } };
  const onActive = useRef(p.onActive); onActive.current = p.onActive; // latest callback for the views' events

  useEffect(() => {
    let live = true; mounted.current = true;
    const quickLook = () => { try { return document.createElement("a").relList.supports("ar"); } catch { return false; } };
    const xr = p.forcedRoute === "webxr" ? Promise.resolve(true) : navigator.xr ? navigator.xr.isSessionSupported("immersive-ar").catch(() => false) : Promise.resolve(false);
    xr.then((webxr) => { if (!live) return;
      setCamera(cameraViewPossible({ allowed: p.cameraView, mediaDevices: !!navigator.mediaDevices?.getUserMedia, phone: isPhoneOrTablet(navigator.userAgent, navigator.maxTouchPoints), inApp: inAppBrowser(navigator.userAgent) !== null }));
      setRoute(chooseArRoute({ webxr, quickLook: quickLook(), ua: navigator.userAgent, touchPoints: navigator.maxTouchPoints })); });
    return () => { live = false; mounted.current = false; handle.current?.end(); dropQuick(); };
  }, [p.forcedRoute, p.cameraView]);

  // Reflect the shared video's own state in the AR controls.
  useEffect(() => {
    const v = p.video; if (!v) return;
    const sync = () => { setPlaying(!v.paused && !v.ended); setMuted(v.muted); };
    sync();
    const waiting = () => setNote((n) => n ?? "loading"), flowing = () => setNote(null), broken = () => setNote("failed");
    const calm = () => setNote((n) => (n === "loading" ? null : n)); // paused or finished: nothing is loading
    const watch: [string, () => void][] = [["play", sync], ["pause", sync], ["ended", sync], ["volumechange", sync], ["waiting", waiting], ["playing", flowing], ["pause", calm], ["ended", calm], ["error", broken]];
    for (const [e, f] of watch) v.addEventListener(e, f);
    return () => { for (const [e, f] of watch) v.removeEventListener(e, f); };
  }, [p.video]);

  // Taps on the overlay's controls must not also place the dock (WebXR fires "select" for them unless told not to).
  useEffect(() => {
    const el = overlay.current; if (!el) return;
    const stop = (e: Event) => { if ((e.target as Element).closest("button, a, [data-ar-ui]")) e.preventDefault(); };
    el.addEventListener("beforexrselect", stop);
    return () => el.removeEventListener("beforexrselect", stop);
  }, []);

  const offer: HoloArOffer = holoArOffer(route, p.fallback, camera);
  // Never taken away under a running session: its overlay holds the only controls, and the exit.
  if ((!offer && (state === null || state === "ended")) || !p.video) return null;
  const play = () => { void p.playVideo().then((ok) => { if (!ok) setNote("needs-tap"); }); };

  async function startWebXR() {
    const video = p.video!;
    setError(null); setNote(null); setMode("webxr");
    flushSync(() => { setState("starting"); }); // the overlay must be in the page before the session asks for it
    onActive.current(true);
    const id = ++run.current;
    try {
      const { startHoloAR } = await import("../premium3d/holowish/ar/session");
      const h = await startHoloAR({
        video, overlay: overlay.current!, reduced: p.reduced, playVideo: play, onState: onState(holoArError, id),
      });
      keep(h, id);
    } catch (e) {
      if (!mounted.current || id !== run.current) return;
      setError(holoArError((e as DOMException)?.name));
      setState("error");
      onActive.current(false);
    }
  }

  /** Loaded when the dialog opens, so the tap on "Open camera view" reaches iOS's motion request while it still counts as a tap. */
  async function loadCamera() {
    const { startHoloCamera } = await import("../premium3d/holowish/ar/camera-session");
    cameraCode.current = startHoloCamera;
    return startHoloCamera;
  }
  function openCameraHelp() { setState(null); setError(null); setHelp("camera"); void loadCamera().catch(() => {}); }

  /** Keeps a started view, unless the recipient closed it (or the card) while the browser was still asking. */
  function keep(h: HoloArHandle, id: number) {
    if (mounted.current && id === run.current) { if (!over.current) handle.current = h; }
    else h.end();
  }
  function onState(describe: (name: string | undefined) => string, id: number) {
    over.current = false;
    return (s: HoloArState, info?: { error?: string }) => {
      if (id !== run.current) return;
      if (info?.error) setError(describe(info.error));
      setState(s);
      if (s === "ended" || s === "error") { over.current = true; handle.current = null; onActive.current(false); }
    };
  }

  async function startCamera() {
    const video = p.video!;
    setHelp(null); setError(null); setNote(null); setMode("camera");
    flushSync(() => { setState("starting"); });
    onActive.current(true);
    const id = ++run.current;
    try {
      const startHoloCamera = cameraCode.current ?? (await loadCamera());
      const h = await startHoloCamera({ video, stage: stage.current!, reduced: p.reduced, playVideo: play, onState: onState(holoCameraError, id) });
      keep(h, id);
    } catch (e) {
      if (!mounted.current || id !== run.current) return;
      setError(holoCameraError((e as DOMException)?.name));
      setState("error");
      onActive.current(false);
    }
  }

  async function openDockPreview() {
    setHelp(null); setError(null); dropQuick();
    try {
      const { exportHoloDockUSDZ, openQuickLook } = await import("../premium3d/holowish/ar/dock-model");
      const { blob } = await exportHoloDockUSDZ();
      const url = URL.createObjectURL(blob); // this tab's memory only; revoked on the next preview or when the card closes
      const link = openQuickLook(url, { checkoutTitle: "mawica. HoloDock preview", checkoutSubtitle: "Your video message plays on the card", callToAction: "Back to my HoloWish" });
      quick.current = { url, link };
    } catch {
      setError("The AR preview couldn't open on this device."); setState("error");
    }
  }

  function start() {
    if (offer === "desktop" || offer === "in-app") { setCopied(false); setHelp(offer); return; }
    if (offer === "dock-preview") { setHelp("preview"); return; }
    if (offer === "camera") { openCameraHelp(); return; }
    void startWebXR();
  }
  const close = () => {
    if (inSession && handle.current) { handle.current.end(); return; }
    run.current++; handle.current = null; // closed while the browser was still asking: whatever starts later ends at once
    if (inSession) onActive.current(false);
    setState(null); setError(null);
  };
  const togglePlay = () => { const v = p.video!; if (v.paused) play(); else v.pause(); };
  const placed = state === "placed" || state === "playing";
  const hint = state && (mode === "camera" ? HOLO_CAMERA_HINT[state] ?? HOLO_AR_HINT[state] : HOLO_AR_HINT[state]);
  const inSession = state !== null && state !== "ended" && state !== "error";

  return (
    <>
      <button type="button" className="hw-view hw-ar-btn" onClick={start} disabled={inSession} hidden={p.hideButton}>
        {offer === "dock-preview" ? "Dock preview (no video)" : offer === "camera" ? "Camera view" : "View in AR"}
      </button>
      <div ref={overlay} className="ar-overlay hw-ar-overlay" hidden={!inSession && state !== "error"} aria-live="polite" data-holowish-ar={state ?? "idle"}>
        <div ref={stage} className="hw-cam" hidden={mode !== "camera" || !inSession} />
        {hint && !error && <p className="ar-hint">{hint}</p>}
        {error && <p className="ar-hint" role="alert">{error}</p>}
        <button type="button" className="ar-close" onClick={close}>{!inSession ? "Close" : mode === "camera" ? "Exit" : "Exit AR"}</button>
        {placed && note && <p className="hw-ar-note" role="status">{HOLO_AR_VIDEO_NOTE[note]}</p>}
        {state === "error" && mode === "webxr" && camera && <button type="button" className="cin-pill cin-pill-primary hw-ar-retry" onClick={openCameraHelp}>Try the camera view</button>}
        {placed && (
          <div className="hw-ar-controls" data-ar-ui role="group" aria-label="HoloWish controls">
            <button type="button" className="hw-btn" onClick={togglePlay} aria-label={playing ? "Pause" : "Play"}>{playing ? "❚❚" : "►"}</button>
            <button type="button" className="hw-btn" onClick={p.toggleMute} aria-pressed={!muted} aria-label={muted ? "Sound off. Turn sound on" : "Sound on. Turn sound off"}>{muted ? "Sound off" : "Sound on"}</button>
            <button type="button" className="hw-btn hw-btn-text" onClick={() => handle.current?.replay()}>Replay</button>
            <button type="button" className="hw-btn hw-btn-text" onClick={() => handle.current?.reposition()}>Move</button>
          </div>
        )}
      </div>
      {help && (
        <div className="ar-dialog-wrap" onClick={(e) => { if (e.target === e.currentTarget) setHelp(null); }}>
          <div role="dialog" aria-modal="true" aria-labelledby="hw-ar-help" className="ar-dialog">
            {help === "camera" ? (
              <>
                <h2 id="hw-ar-help" className="ar-dialog-title">See your HoloWish through your camera</h2>
                <p className="ar-dialog-text">Your video message plays on the HoloDock, over your camera picture. This is a camera view, not full AR: the dock stays put when you turn your phone, but not when you walk around it.</p>
                <p className="ar-dialog-text">Your phone will ask to use the camera, and may ask for motion. The picture stays on your phone.</p>
                <button type="button" className="cin-pill cin-pill-primary" onClick={startCamera}>Open camera view</button>
                {route === "quicklook" && <button type="button" className="cin-pill" onClick={openDockPreview}>Dock only in AR (no video)</button>}
              </>
            ) : help === "preview" ? (
              <>
                <h2 id="hw-ar-help" className="ar-dialog-title">HoloDock in AR (preview)</h2>
                <p className="ar-dialog-text">Place the Mawica HoloDock in your room. This preview shows the dock only: your video message can&apos;t play in iPhone AR yet, and it keeps playing here on your card.</p>
                <button type="button" className="cin-pill cin-pill-primary" onClick={openDockPreview}>Open the preview</button>
              </>
            ) : help === "desktop" ? (
              <>
                <h2 id="hw-ar-help" className="ar-dialog-title">See your HoloWish in your room</h2>
                <p className="ar-dialog-text">Scan the code with an Android phone and tap <strong>View in AR</strong> in Chrome. {p.cameraView ? "On iPhone, tap Camera view in Safari." : "On iPhone, your HoloWish plays on the card."}</p>
                {/* eslint-disable-next-line @next/next/no-img-element -- generated per card by our own QR route; loaded only when this dialog opens */}
                <img src={`/c/${p.slug}/qr.png`} alt="QR code that opens this card" width={200} height={200} className="ar-qr" />
              </>
            ) : (
              <>
                <h2 id="hw-ar-help" className="ar-dialog-title">Open in your browser for AR</h2>
                <p className="ar-dialog-text">{inAppBrowser(navigator.userAgent) === "an app" ? "This app's" : `${inAppBrowser(navigator.userAgent)}'s`} built-in browser can&apos;t show AR. Open this card in {isAndroid(navigator.userAgent) ? "Chrome" : "Safari"} and look for {isAndroid(navigator.userAgent) ? "View in AR" : p.cameraView ? "Camera view" : "your HoloWish"} there.</p>
                {isAndroid(navigator.userAgent) && <a href={chromeIntent(window.location.href)} className="cin-pill cin-pill-primary">Open in Chrome</a>}
                <button type="button" onClick={async () => { try { await navigator.clipboard.writeText(window.location.href); setCopied(true); } catch { setCopied(false); } }} className="cin-pill">{copied ? "Link copied" : "Copy link"}</button>
              </>
            )}
            <button type="button" onClick={() => setHelp(null)} className="ar-dialog-close">Close</button>
          </div>
        </div>
      )}
    </>
  );
}
