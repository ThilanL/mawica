"use client";

import dynamic from "next/dynamic";
import { useCallback, useEffect, useRef, useState } from "react";
import Image from "next/image";
import { Wordmark } from "@/components/brand/Wordmark";
import { usePrefersReducedMotion } from "@/lib/useMediaQuery";
import { probeWebGL } from "../premium3d/support";
import { claimPlayback, releasePlayback } from "../video/mediaCoordinator";
import { HoloArButton } from "./HoloArButton";
import { STALLS_BEFORE_SWITCH, STALL_SWITCH_MS, browserConnection } from "../video/rendition";
import { checkStackedFrame, formatClock, holoRenderer, initialHoloRendition, renditionFile, stackedPlane, type FallbackReason, type HoloRendition, type PlaneSize } from "./format";
import type { HoloCanvasEvents } from "../premium3d/holowish/HoloDockCanvas";

// three.js and React Three Fiber load only after "Open your wish" (never in the card page's first load).
const HoloDockCanvas = dynamic(() => import("../premium3d/holowish/HoloDockCanvas"), { ssr: false });
const IS_PROD = process.env.NODE_ENV === "production";

export type HoloWishCardData = {
  mediaId: string; slug: string; recipientName: string; senderName: string; message: string; greeting: string; premium: boolean;
  playback: { holo: PlaneSize; light: PlaneSize; flat: PlaneSize; durationMs: number; hasAudio: boolean };
};
type Source = HoloRendition | "flat";

/**
 * The HoloWish recipient experience (HW4-B6), on the existing share link. No account, no app.
 *
 *   cover (poster first: the recipient's name, "Open your wish")  →  the illuminated Mawica HoloDock rises, its LED ring sweeps on, the
 *   projection beam opens and the sender materialises above the dock  →  their own video and voice play  →  the written greeting and the
 *   sender's name are revealed. Replay, pause, seek and sound stay available; the message can be opened at any time.
 *
 * Honesty: it is a hologram-STYLE projection, the recorded 2D video on a camera-facing plane, never presented as volumetric video.
 * Fallback (branded flat.mp4, the person over the Mawica backdrop) for: no WebGL, a lost context, a device that cannot keep up, a stacked
 * file that does not decode correctly (checked on the first decoded frame, not assumed from codec support), or the recipient's choice.
 * Reduced motion keeps the dock but without movement, shimmer or particles; the video still plays only after the recipient's tap.
 * Every byte comes from the same-origin authorised rendition route (HW4-B5); no storage URL ever reaches the page.
 */
/** `cameraView`: the server allows the camera on this page (HW9, modules/holowish/camera-view.ts). */
export function HoloWishExperience({ card, footer, cameraView = false }: { card: HoloWishCardData; footer?: React.ReactNode; cameraView?: boolean }) {
  const { mediaId, slug, recipientName, senderName, message, greeting, playback } = card;
  const src = useCallback((name: string) => `/api/holowish/media/${mediaId}/${name}`, [mediaId]);
  const prefersReduced = usePrefersReducedMotion();
  const [webgl, setWebgl] = useState<boolean | null>(null);
  const [fallback, setFallback] = useState<FallbackReason | null>(null);
  const [phase, setPhase] = useState<"cover" | "open" | "ended">("cover");
  const [openedAt, setOpenedAt] = useState(0);
  const [source, setSource] = useState<Source | null>(null);
  const [playing, setPlaying] = useState(false);
  const [muted, setMuted] = useState(false);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(playback.durationMs / 1000);
  const [buffering, setBuffering] = useState(false);
  const [messageOpen, setMessageOpen] = useState(false);
  const [personShown, setPersonShown] = useState(false);
  const [visible, setVisible] = useState(true);
  const [needsTap, setNeedsTap] = useState(false);
  const [failed, setFailed] = useState(false);
  const [arActive, setArActive] = useState(false); // the card's own HoloDock rests while the recipient is in AR
  const [canvasRun, setCanvasRun] = useState(0); // a new HoloDock canvas after its graphics context was lost during AR
  // While the recipient is in AR, the AR view draws the stacked hologram file from this page's video element. The page must not swap that file
  // for the flat one underneath it (the sender would vanish and leave only the dock): a problem met meanwhile is dealt with on the way out.
  const inAr = useRef(false);
  const deferred = useRef<FallbackReason | null>(null);
  const [dev, setDev] = useState<{ renderer?: string; rendition?: string; motion?: string; xr?: string; stats: boolean }>({ stats: false });
  const reduced = prefersReduced || dev.motion === "reduced"; // ?motion=reduced: development-only stand-in for the OS setting
  const video = useRef<HTMLVideoElement | null>(null);
  const [videoEl, setVideoEl] = useState<HTMLVideoElement | null>(null); // the canvas needs the element as a render input
  const attachVideo = useCallback((el: HTMLVideoElement | null) => { video.current = el; setVideoEl(el); }, []);
  const events = useRef<HoloCanvasEvents>({});
  const holdForPerson = useRef(false);
  const checked = useRef<Set<Source>>(new Set());
  const stallTimer = useRef<number | null>(null);
  const stalls = useRef(0);
  const mobile = typeof window !== "undefined" && window.innerWidth < 700;

  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    const d = { renderer: !IS_PROD ? q.get("renderer") ?? undefined : undefined, rendition: !IS_PROD ? q.get("rendition") ?? undefined : undefined, motion: !IS_PROD ? q.get("motion") ?? undefined : undefined, xr: !IS_PROD ? q.get("xr") ?? undefined : undefined, stats: !IS_PROD || q.has("holostats") };
    setDev(d); // eslint-disable-line react-hooks/set-state-in-effect -- one-time read of the URL on the client
    setWebgl(d.renderer === "fallback" ? false : probeWebGL());
  }, []);

  const renderer = webgl === null ? "pending" : holoRenderer({ webgl, reducedMotion: reduced, fallback });

  /** Changes the file being played, keeping the position and whether it was playing (one continuous wish for the recipient). */
  const switchSource = useCallback((next: Source) => {
    const v = video.current;
    if (!v || v.dataset.source === next) return;
    const at = v.ended ? 0 : v.currentTime, wasPlaying = !v.paused && !v.ended;
    v.dataset.source = next; setSource(next);
    if (at > 0) v.addEventListener("loadedmetadata", () => { v.currentTime = at; }, { once: true });
    v.src = src(renditionFile(next));
    if (wasPlaying) v.play().catch(() => setNeedsTap(true));
    else v.load();
  }, [src]);

  const toFallback = useCallback((reason: FallbackReason) => {
    if (inAr.current) { deferred.current ??= reason; return; }
    setFallback((f) => f ?? reason);
    if (video.current?.dataset.source) switchSource("flat");
  }, [switchSource]);

  useEffect(() => {
    events.current = {
      onLost: () => toFallback("context-lost"),
      onLowPerf: () => toFallback("low-performance"),
      onPersonReady: () => {
        setPersonShown(true);
        const v = video.current;
        if (holdForPerson.current && v) { holdForPerson.current = false; v.play().catch(() => setNeedsTap(true)); }
      },
    };
  }, [toFallback]);

  // Pause (and stop drawing) when the recipient switches away; they resume with Play.
  useEffect(() => {
    const onVis = () => { setVisible(!document.hidden); if (document.hidden && video.current && !video.current.paused) video.current.pause(); };
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, []);

  // Release the video and its buffers when the card goes away.
  useEffect(() => () => {
    const v = video.current;
    if (stallTimer.current) clearTimeout(stallTimer.current);
    if (v) { v.pause(); releasePlayback(v); v.removeAttribute("src"); v.load(); }
  }, []);

  const open = useCallback(() => {
    const v = video.current;
    if (!v || phase !== "cover" || renderer === "pending") return;
    claimPlayback(v);
    const first: Source = renderer === "fallback" ? "flat"
      : dev.rendition === "light" ? "holo-light"
      : initialHoloRendition(browserConnection(), (navigator as Navigator & { deviceMemory?: number }).deviceMemory);
    v.dataset.source = first; setSource(first);
    v.src = src(renditionFile(first));
    v.muted = false;
    setOpenedAt(performance.now()); setPhase("open");
    // The tap unlocks sound on this element. With the animated reveal, the video is held at its first frame until the sender has
    // materialised; otherwise it plays straight away.
    holdForPerson.current = renderer === "webgl";
    v.play().then(() => {
      if (holdForPerson.current) { v.pause(); v.currentTime = 0; }
    }).catch((e: DOMException) => {
      if (e?.name === "NotAllowedError") setNeedsTap(true);
      else if (e?.name !== "AbortError") setFailed(true);
    });
  }, [phase, renderer, dev.rendition, src]);

  // First decoded frame of a hologram file: verify the stacked layout really decoded (size, guard band, neutral alpha, premultiplied).
  const verifyDecode = useCallback(() => {
    const v = video.current, s = v?.dataset.source as Source | undefined;
    if (!v || !s || s === "flat" || checked.current.has(s)) return;
    checked.current.add(s);
    const expected = s === "holo" ? playback.holo : playback.light;
    const plane = stackedPlane(v.videoWidth, v.videoHeight);
    if (!plane || plane.width !== expected.width || plane.height !== expected.height) { toFallback("decode"); return; }
    try {
      const w = 180, h = Math.round((v.videoHeight * w) / v.videoWidth);
      const c = document.createElement("canvas"); c.width = w; c.height = h;
      const x = c.getContext("2d", { willReadFrequently: true });
      if (!x) return;
      x.drawImage(v, 0, 0, w, h);
      const r = checkStackedFrame(x.getImageData(0, 0, w, h).data, w, h, plane);
      if (!dev.stats) { /* no logging in production */ } else (window as unknown as { __holoDecode?: unknown }).__holoDecode = { source: s, ...r, frame: [v.videoWidth, v.videoHeight] };
      if (!r.ok) toFallback("decode");
    } catch { /* a canvas read can fail on some browsers: the 3D view stays, the size check above already passed */ }
  }, [playback.holo, playback.light, toFallback, dev.stats]);

  const clearStall = () => { if (stallTimer.current !== null) { clearTimeout(stallTimer.current); stallTimer.current = null; } };
  const onWaiting = () => {
    setBuffering(true);
    const v = video.current;
    // A seek (the recipient scrubbing) waits for data too, but it is not a slow connection: only playback stalls count.
    if (!v || v.dataset.source !== "holo" || v.seeking) return;
    if (++stalls.current >= STALLS_BEFORE_SWITCH && !holdForPerson.current) { switchSource("holo-light"); return; }
    clearStall();
    stallTimer.current = window.setTimeout(() => switchSource("holo-light"), STALL_SWITCH_MS);
  };
  const onError = () => {
    const s = video.current?.dataset.source as Source | undefined;
    if (s === "holo") switchSource("holo-light");
    else if (s === "holo-light") toFallback("error");
    else { setFailed(true); setMessageOpen(true); }
  };

  const togglePlay = () => {
    const v = video.current; if (!v) return;
    if (v.paused) { claimPlayback(v); if (v.ended) v.currentTime = 0; setNeedsTap(false); holdForPerson.current = false; v.play().catch(() => setNeedsTap(true)); }
    else v.pause();
  };
  const replay = () => {
    const v = video.current; if (!v) return;
    setMessageOpen(false); setPhase("open"); holdForPerson.current = false;
    v.currentTime = 0; claimPlayback(v); v.play().catch(() => setNeedsTap(true));
  };
  const toggleMute = () => { const v = video.current; const next = !muted; if (v) v.muted = next; setMuted(next); };
  const seek = (s: number) => { const v = video.current; if (v && Number.isFinite(s)) { v.currentTime = Math.min(Math.max(0, s), duration || s); setTime(v.currentTime); } };
  const simpleView = () => { if (renderer === "fallback") return; toFallback("chosen"); };
  const holoView = () => {
    if (!webgl || fallback === null || fallback === "context-lost" || fallback === "decode") return;
    setFallback(null);
    if (video.current?.dataset.source) switchSource(initialHoloRendition(browserConnection()));
  };

  /** AR plays the same video element; entering it from the simple view returns to the HoloDock view (the hologram file) afterwards. */
  const onArActive = (active: boolean) => {
    if (active) { deferred.current = null; setMessageOpen(false); if (fallback === "chosen") holoView(); }
    inAr.current = active; setArActive(active);
    const reason = deferred.current;
    if (!active && reason) {
      deferred.current = null;
      if (reason === "context-lost") setCanvasRun((n) => n + 1); // the phone dropped the resting canvas to make room for AR: draw it afresh
      else toFallback(reason);
    }
  };
  /** Resolves false when the browser wants another tap first (the AR view then says so; the card's own prompt is covered). */
  const playForAr = async () => {
    const v = video.current; if (!v) return false;
    claimPlayback(v); setNeedsTap(false); holdForPerson.current = false;
    try { await v.play(); return true; }
    catch (e) { if ((e as DOMException)?.name !== "NotAllowedError") return true; setNeedsTap(true); return false; } // an interrupted play is not a refusal
  };

  const showCanvas = phase !== "cover" && (renderer === "webgl" || renderer === "webgl-static") && !!videoEl;
  const portrait = playback.flat.height >= playback.flat.width;
  const stateLabel = renderer === "pending" ? "pending" : renderer;

  return (
    <div className={`hw-root ${reduced ? "hw-still" : ""}`} data-holowish data-renderer={stateLabel} data-phase={phase} data-source={source ?? "none"} data-fallback={fallback ?? "none"}>
      {/* Always in the document: the whole wish as text (screen readers, no JavaScript, and if the video cannot play). */}
      <section className="sr-only" aria-label="Your HoloWish">
        <h1>{greeting}, {recipientName}</h1>
        <p>A hologram-style video message from {senderName}.</p>
        <p>{message}</p>
        <p>With love, {senderName}</p>
      </section>

      {/* The hidden carrier of the hologram frames (visible itself only in the fallback view). */}
      <div className={renderer === "fallback" && phase !== "cover" ? "hw-flat" : "hw-carrier"} aria-hidden={renderer !== "fallback"}>
        <video
          ref={attachVideo}
          className="hw-video"
          playsInline
          preload="none"
          disablePictureInPicture
          controlsList="nodownload noplaybackrate"
          poster={renderer === "fallback" ? src("poster.webp") : undefined}
          aria-label={`Video message from ${senderName}`}
          onPlay={() => { setPlaying(true); setPhase((p) => (p === "ended" ? "open" : p)); }}
          onPause={() => setPlaying(false)}
          onPlaying={() => { setBuffering(false); clearStall(); setFailed(false); }}
          onWaiting={onWaiting}
          onTimeUpdate={(e) => setTime(e.currentTarget.currentTime)}
          onDurationChange={(e) => { if (Number.isFinite(e.currentTarget.duration)) setDuration(e.currentTarget.duration); }}
          onLoadedData={() => { if (renderer === "webgl" || renderer === "webgl-static") verifyDecode(); }}
          onEnded={() => { setPlaying(false); setPhase("ended"); if (!inAr.current) setMessageOpen(true); }}
          onError={onError}
        />
        {renderer === "fallback" && phase !== "cover" && <div className="hw-flat-dock" aria-hidden />}
      </div>

      {showCanvas && videoEl && (
        <div className="hw-stage" aria-hidden>
          <HoloDockCanvas key={canvasRun} video={videoEl} openedAt={openedAt} mode={renderer === "webgl" ? "play" : "static"} enabled={visible && !arActive} mobile={mobile} events={events} publishStats={dev.stats} />
        </div>
      )}

      {phase === "cover" ? (
        <div className="hw-cover">
          <div className="hw-cover-brand"><Wordmark variant="mark" size="sm" surface="dark" priority /></div>
          <div className={`hw-cover-figure ${portrait ? "" : "hw-wide"}`} aria-hidden>
            <Image src={src("poster.webp")} alt="" width={playback.flat.width} height={playback.flat.height} unoptimized priority className="hw-cover-poster" />
            <span className="hw-cover-dock" />
          </div>
          <p className="hw-cover-kicker">A HoloWish for</p>
          <p className="hw-cover-name">{recipientName}</p>
          <button type="button" className="cin-pill cin-pill-primary hw-open" onClick={open} disabled={renderer === "pending"}>
            Open your wish
          </button>
          {playback.hasAudio && <p className="hw-cover-hint">Turn your sound on</p>}
          {footer && <div className="hw-cover-footer">{footer}</div>}
          <noscript>
            <video className="hw-noscript" controls playsInline preload="none" poster={src("poster.webp")} src={src("flat.mp4")} />
          </noscript>
        </div>
      ) : (
        <>
          <p className={`hw-from ${personShown || renderer === "fallback" ? "hw-on" : ""}`} aria-live="polite">From {senderName}</p>
          {(needsTap || failed || buffering) && (
            <div className="hw-status" role="status">
              {needsTap ? <button type="button" className="cin-pill cin-pill-primary" onClick={togglePlay}>Play your wish</button>
                : failed ? <p>This video can&apos;t play here. The message is below.</p>
                : <p>Loading…</p>}
            </div>
          )}
          <div className="hw-controls" role="group" aria-label="Video controls">
            <button type="button" className="hw-btn" onClick={togglePlay} aria-label={playing ? "Pause" : "Play"}>{playing ? <PauseIcon /> : <PlayIcon />}</button>
            <input className="hw-seek" type="range" min={0} max={Math.max(0.1, duration)} step={0.1} value={Math.min(time, duration)} onChange={(e) => seek(Number(e.target.value))} aria-label="Seek" aria-valuetext={`${formatClock(time)} of ${formatClock(duration)}`} />
            <span className="hw-time" aria-hidden>{formatClock(time)}</span>
            {playback.hasAudio && <button type="button" className="hw-btn" onClick={toggleMute} aria-pressed={!muted} aria-label={muted ? "Sound off. Turn sound on" : "Sound on. Turn sound off"}>{muted ? <MutedIcon /> : <SoundIcon />}</button>}
            <button type="button" className="hw-btn" onClick={replay} aria-label="Replay"><ReplayIcon /></button>
            <button type="button" className="hw-btn hw-btn-text" onClick={() => setMessageOpen((o) => !o)} aria-expanded={messageOpen}>Message</button>
          </div>
          {webgl && renderer !== "pending" && (
            renderer === "fallback"
              ? (fallback === "chosen" || fallback === "low-performance") && <button type="button" className="hw-view" onClick={holoView}>HoloDock view</button>
              : <button type="button" className="hw-view" onClick={simpleView}>Simple view</button>
          )}
          {webgl && (!failed || arActive) && <HoloArButton cameraView={cameraView} slug={slug} video={videoEl} fallback={fallback} reduced={reduced} forcedRoute={dev.xr === "emulate" ? "webxr" : undefined} onActive={onArActive} playVideo={playForAr} toggleMute={toggleMute} hideButton={messageOpen} />}
        </>
      )}

      <section className={`hw-message ${messageOpen ? "hw-on" : ""}`} aria-hidden={!messageOpen} inert={!messageOpen}>
        <p className="hw-msg-for">For {recipientName}</p>
        <h2 className="hw-msg-greeting">{greeting}</h2>
        <div className="hw-msg-body" tabIndex={0}><p>{message}</p></div>
        <p className="hw-msg-from">With love, {senderName}</p>
        <div className="hw-msg-actions">
          <button type="button" className="cin-pill cin-pill-primary" onClick={replay}>Replay</button>
          <button type="button" className="cin-pill" onClick={() => setMessageOpen(false)}>Close</button>
        </div>
        <div className="hw-msg-brand"><Wordmark variant="full" size="sm" surface="dark" /></div>
        {footer && <div className="hw-msg-footer">{footer}</div>}
      </section>
    </div>
  );
}

const icon = { width: 20, height: 20, viewBox: "0 0 24 24", fill: "currentColor", "aria-hidden": true } as const;
function PlayIcon() { return <svg {...icon}><path d="M8 5.5v13l11-6.5z" /></svg>; }
function PauseIcon() { return <svg {...icon}><path d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z" /></svg>; }
function SoundIcon() { return <svg {...icon}><path d="M4 9.5h3.5L12 5.5v13l-4.5-4H4z" /><path d="M15 8.5a5 5 0 0 1 0 7M17.5 6a8.5 8.5 0 0 1 0 12" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" /></svg>; }
function MutedIcon() { return <svg {...icon}><path d="M4 9.5h3.5L12 5.5v13l-4.5-4H4z" /><path d="M16 9.5l5 5M21 9.5l-5 5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" /></svg>; }
function ReplayIcon() { return <svg {...icon}><path d="M12 5a7 7 0 1 1-6.6 4.7" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" /><path d="M4.5 4.5v5.2h5.2z" /></svg>; }
