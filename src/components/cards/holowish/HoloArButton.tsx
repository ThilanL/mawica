"use client";

import { useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { chooseArRoute, chromeIntent, inAppBrowser, isAndroid } from "../arSupport";
import type { HoloArHandle } from "../premium3d/holowish/ar/session";
import { HOLO_AR_HINT, holoArError, holoArOffer, type HoloArOffer, type HoloArState } from "./ar";
import type { FallbackReason } from "./format";

/**
 * "View in AR" on a HoloWish card (HW5). Shown only where it can work, decided from real capabilities:
 *   Android Chrome with ARCore (WebXR immersive-ar + hit-test): the personalised hologram on the HoloDock in the recipient's room.
 *   iPhone/iPad (AR Quick Look): "HoloDock in AR (preview)", the dock only, labelled as such: Quick Look cannot play the personalised video.
 *   A computer: the card's QR code, to open it on a phone. A phone's in-app browser: how to open the card in Chrome or Safari.
 * The AR code loads only on the tap. The page's own video element (same authorised rendition, low-bandwidth choice kept) plays in AR;
 * leaving AR returns to the card's HoloDock at the same place in the video.
 */
export function HoloArButton(p: {
  slug: string;
  video: HTMLVideoElement | null;
  fallback: FallbackReason | null;
  reduced: boolean;
  /** Development only: forced detection result (set by the WebXR emulator). */
  forcedRoute?: "webxr" | null;
  onActive(active: boolean): void;
  playVideo(): void;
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
  const [help, setHelp] = useState<"desktop" | "in-app" | "preview" | null>(null);
  const [copied, setCopied] = useState(false);
  const overlay = useRef<HTMLDivElement>(null);
  const handle = useRef<HoloArHandle | null>(null);
  const quick = useRef<{ url: string; link: HTMLAnchorElement } | null>(null);
  const dropQuick = () => { if (quick.current) { URL.revokeObjectURL(quick.current.url); quick.current.link.remove(); quick.current = null; } };
  const onActive = useRef(p.onActive); onActive.current = p.onActive; // eslint-disable-line react-hooks/refs -- latest callback for the session's events

  useEffect(() => {
    let live = true;
    const quickLook = () => { try { return document.createElement("a").relList.supports("ar"); } catch { return false; } };
    const xr = p.forcedRoute === "webxr" ? Promise.resolve(true) : navigator.xr ? navigator.xr.isSessionSupported("immersive-ar").catch(() => false) : Promise.resolve(false);
    xr.then((webxr) => { if (live) setRoute(chooseArRoute({ webxr, quickLook: quickLook(), ua: navigator.userAgent, touchPoints: navigator.maxTouchPoints })); });
    return () => { live = false; handle.current?.end(); dropQuick(); };
  }, [p.forcedRoute]);

  // Reflect the shared video's own state in the AR controls.
  useEffect(() => {
    const v = p.video; if (!v) return;
    const sync = () => { setPlaying(!v.paused && !v.ended); setMuted(v.muted); };
    sync();
    for (const e of ["play", "pause", "ended", "volumechange"]) v.addEventListener(e, sync);
    return () => { for (const e of ["play", "pause", "ended", "volumechange"]) v.removeEventListener(e, sync); };
  }, [p.video]);

  // Taps on the overlay's controls must not also place the dock (WebXR fires "select" for them unless told not to).
  useEffect(() => {
    const el = overlay.current; if (!el) return;
    const stop = (e: Event) => { if ((e.target as Element).closest("button, a, [data-ar-ui]")) e.preventDefault(); };
    el.addEventListener("beforexrselect", stop);
    return () => el.removeEventListener("beforexrselect", stop);
  }, []);

  const offer: HoloArOffer = holoArOffer(route, p.fallback);
  if (!offer || !p.video) return null;

  async function startWebXR() {
    const video = p.video!;
    setError(null);
    flushSync(() => { setState("starting"); }); // the overlay must be in the page before the session asks for it
    onActive.current(true);
    try {
      const { startHoloAR } = await import("../premium3d/holowish/ar/session");
      handle.current = await startHoloAR({
        video, overlay: overlay.current!, reduced: p.reduced, playVideo: p.playVideo,
        onState: (s, info) => {
          if (info?.error) setError(holoArError(info.error));
          setState(s);
          if (s === "ended" || s === "error") { handle.current = null; onActive.current(false); }
        },
      });
    } catch (e) {
      setError(holoArError((e as DOMException)?.name));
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
    void startWebXR();
  }
  const close = () => { if (handle.current) handle.current.end(); else { setState(null); setError(null); } };
  const togglePlay = () => { const v = p.video!; if (v.paused) p.playVideo(); else v.pause(); };
  const placed = state === "placed" || state === "playing";
  const inSession = state !== null && state !== "ended" && state !== "error";

  return (
    <>
      <button type="button" className="hw-view hw-ar-btn" onClick={start} disabled={inSession} hidden={p.hideButton}>
        {offer === "dock-preview" ? "HoloDock in AR" : "View in AR"}
      </button>
      <div ref={overlay} className="ar-overlay hw-ar-overlay" hidden={!inSession && state !== "error"} aria-live="polite" data-holowish-ar={state ?? "idle"}>
        {state && HOLO_AR_HINT[state] && <p className="ar-hint">{HOLO_AR_HINT[state]}</p>}
        {error && <p className="ar-hint" role="alert">{error}</p>}
        <button type="button" className="ar-close" onClick={close}>{inSession ? "Exit AR" : "Close"}</button>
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
            {help === "preview" ? (
              <>
                <h2 id="hw-ar-help" className="ar-dialog-title">HoloDock in AR (preview)</h2>
                <p className="ar-dialog-text">Place the Mawica HoloDock in your room. This preview shows the dock only: your video message can&apos;t play in iPhone AR yet, and it keeps playing here on your card.</p>
                <button type="button" className="cin-pill cin-pill-primary" onClick={openDockPreview}>Open the preview</button>
              </>
            ) : help === "desktop" ? (
              <>
                <h2 id="hw-ar-help" className="ar-dialog-title">See your HoloWish in your room</h2>
                <p className="ar-dialog-text">Scan the code with an Android phone and tap <strong>View in AR</strong> in Chrome. On iPhone, you can place a preview of the HoloDock.</p>
                {/* eslint-disable-next-line @next/next/no-img-element -- generated per card by our own QR route; loaded only when this dialog opens */}
                <img src={`/c/${p.slug}/qr.png`} alt="QR code that opens this card" width={200} height={200} className="ar-qr" />
              </>
            ) : (
              <>
                <h2 id="hw-ar-help" className="ar-dialog-title">Open in your browser for AR</h2>
                <p className="ar-dialog-text">{inAppBrowser(navigator.userAgent) === "an app" ? "This app's" : `${inAppBrowser(navigator.userAgent)}'s`} built-in browser can&apos;t show AR. Open this card in {isAndroid(navigator.userAgent) ? "Chrome" : "Safari"} and tap <strong>View in AR</strong> there.</p>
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
