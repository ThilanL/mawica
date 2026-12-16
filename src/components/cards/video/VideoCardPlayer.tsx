"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { VideoCardData } from "@/modules/templates/video-types";
import { claimPlayback, releasePlayback } from "./mediaCoordinator";
import { STALLS_BEFORE_SWITCH, STALL_SWITCH_MS, browserConnection, initialRendition, renditionSrc, type Rendition } from "./rendition";

export type VideoPlayerState = "idle" | "loading" | "playing" | "paused" | "ended" | "error";

/**
 * The one player for every STANDARD video card (preview and recipient view). Data-driven: a new video card needs metadata and
 * assets only, never a new component.
 *
 * Sequence: poster with a play action → the cinematic clip with its own soundtrack (never autoplayed) → the final frame is held →
 * the personal message is revealed in its OWN space below the frame, so it never covers the greeting that is part of the video.
 * The message is always in the document (screen readers, no-JavaScript, and when the video cannot play). "Read message" reveals it
 * at any time. Only one video plays on the page at a time, and playback pauses when the card scrolls out of view.
 *
 * Bandwidth (rendition.ts): the full-quality file plays by default. Slow connections and Save-Data start on the light rendition, and a
 * full-quality stall of STALL_SWITCH_MS (or a second stall of any length) moves playback to the light file at the same position. Nothing downloads before Play: the
 * source is set only then (no src in the server markup).
 */
export function VideoCardPlayer({ video, recipientName, senderName, message, compact = false }: {
  video: VideoCardData;
  recipientName: string;
  senderName: string;
  message: string;
  compact?: boolean;
}) {
  const ref = useRef<HTMLVideoElement>(null);
  const frame = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<VideoPlayerState>("idle");
  const [revealed, setRevealed] = useState(false);
  const [muted, setMuted] = useState(false);
  const [buffering, setBuffering] = useState(false);
  const [rendition, setRendition] = useState<Rendition | null>(null);
  const stallTimer = useRef<number | null>(null);
  const switching = useRef(false);
  const hasPlayed = useRef(false);
  const stalls = useRef(0);
  const { asset } = video;

  const clearStall = () => { if (stallTimer.current !== null) { window.clearTimeout(stallTimer.current); stallTimer.current = null; } };

  // Full quality stalled: continue from the same moment on the light rendition (once per card view).
  const switchToLight = useCallback(() => {
    const el = ref.current;
    if (!el || !asset.light || el.dataset.rendition === "light") return;
    const at = el.ended ? 0 : el.currentTime;
    switching.current = true;
    el.dataset.rendition = "light";
    setRendition("light");
    // preload is "none", so the new file loads only once play() is called: call it now, and seek once the metadata is in.
    if (at > 0) el.addEventListener("loadedmetadata", () => { el.currentTime = at; }, { once: true });
    el.addEventListener("playing", () => { switching.current = false; }, { once: true });
    el.src = asset.light.src;
    el.play().catch((e) => {
      if ((e as DOMException)?.name === "NotAllowedError") { switching.current = false; setState("paused"); }
    });
  }, [asset.light]);

  const armStall = () => {
    clearStall();
    const el = ref.current;
    if (!el || !asset.light || el.dataset.rendition === "light") return;
    stallTimer.current = window.setTimeout(switchToLight, STALL_SWITCH_MS);
  };

  const play = useCallback(async () => {
    const el = ref.current;
    if (!el) return;
    claimPlayback(el);
    if (!el.dataset.rendition) {
      // First play: choose the file now (the server markup has none, so nothing downloads before this).
      const r = initialRendition(asset, browserConnection());
      el.dataset.rendition = r;
      setRendition(r);
      el.src = renditionSrc(asset, r);
    }
    if (el.ended) el.currentTime = 0;
    setState((s) => (s === "paused" ? s : "loading"));
    try {
      await el.play();
    } catch (e) {
      // Autoplay policy refusals leave the card paused (the person taps again); anything else is a playback failure.
      if ((e as DOMException)?.name === "NotAllowedError") setState("paused");
      else if ((e as DOMException)?.name !== "AbortError") { setState("error"); setRevealed(true); }
    }
  }, [asset]);

  const pause = () => ref.current?.pause();

  const replay = () => {
    const el = ref.current;
    if (!el) return;
    setRevealed(false);
    el.currentTime = 0;
    void play();
  };

  const toggleMute = () => {
    const el = ref.current;
    const next = !muted;
    if (el) el.muted = next;
    setMuted(next);
  };

  // Pause when the card leaves the viewport (catalogue scroll, long pages).
  useEffect(() => {
    const el = ref.current, f = frame.current;
    if (!el || !f || typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver(([e]) => { if (!e.isIntersecting && !el.paused) el.pause(); }, { threshold: 0.2 });
    io.observe(f);
    return () => { io.disconnect(); releasePlayback(el); clearStall(); };
  }, []);

  const playing = state === "playing";
  const showPoster = state === "idle" || state === "loading" || state === "error";

  return (
    <div className={`vcard ${compact ? "vcard-compact" : ""}`} data-state={state} data-revealed={revealed ? "" : undefined}>
      <div ref={frame} className="vcard-stage">
        <video
          ref={ref}
          className="vcard-media"
          poster={asset.poster.src}
          width={asset.width}
          height={asset.height}
          preload="none"
          playsInline
          disableRemotePlayback
          aria-label={`${video.title}: video greeting`}
          onClick={() => (playing ? pause() : void play())}
          data-rendition-state={rendition ?? undefined}
          onPlay={armStall}
          onPlaying={() => { hasPlayed.current = true; clearStall(); setBuffering(false); setState("playing"); }}
          onPause={() => { clearStall(); if (!switching.current) setState((s) => (s === "ended" || s === "error" || s === "idle" ? s : "paused")); }}
          onWaiting={() => {
            setBuffering(true);
            // A second stall once the full video is playing means the link cannot carry it: switch now rather than stutter on.
            if (hasPlayed.current && ref.current?.dataset.rendition === "full" && ++stalls.current >= STALLS_BEFORE_SWITCH) { clearStall(); switchToLight(); return; }
            armStall();
          }}
          onCanPlay={() => setBuffering(false)}
          onEnded={() => { clearStall(); setState("ended"); setRevealed(true); releasePlayback(ref.current!); }}
          onError={() => {
            // A failed full-quality file still has the light one to fall back to; only a failure with nothing left shows the error.
            if (ref.current?.dataset.rendition === "full" && asset.light) { switchToLight(); return; }
            clearStall(); setState("error"); setRevealed(true);
          }}
        />
        {/* The poster stays on top until the first frame plays, and returns if the video fails, so there is never a blank card. */}
        {/* eslint-disable-next-line @next/next/no-img-element -- static same-origin poster with fixed dimensions */}
        <img src={asset.poster.src} alt="" width={asset.poster.width} height={asset.poster.height} className={`vcard-poster ${showPoster ? "" : "vcard-hide"}`} decoding="async" />
        {/* Disclosure (Leonardo.Ai Terms 5.2(j): never presented as human-made). Small and in the corner, clear of the greeting. */}
        <p className="vcard-ai-note">AI-generated animation</p>

        {(state === "idle" || state === "paused") && (
          <button type="button" onClick={() => void play()} className="vcard-big-play" aria-label={state === "idle" ? `Play ${video.title}` : "Resume"}>
            <svg viewBox="0 0 24 24" aria-hidden className="size-8"><path d="M8 5.5v13l11-6.5z" fill="currentColor" /></svg>
            <span>{state === "idle" ? "Play" : "Resume"}</span>
          </button>
        )}
        {(state === "loading" || (playing && buffering)) && <p role="status" className="vcard-loading"><span className="vcard-spinner" aria-hidden />Loading…</p>}
        {state === "error" && <p role="alert" className="vcard-error">This video couldn&rsquo;t play here. Your message is below.</p>}

        <div className="vcard-bar">
          {/* Paused or not started: the large Play / Resume button is the one way to start, so the bar only offers Pause. */}
          {playing && <button type="button" className="cin-pill" onClick={pause}>Pause</button>}
          {asset.hasAudio && state !== "error" && (
            <button type="button" className="cin-pill" aria-pressed={!muted} onClick={toggleMute}>{muted ? "Sound off" : "Sound on"}</button>
          )}
          <span className="flex-1" />
          {state !== "idle" && state !== "error" && <button type="button" className="cin-pill" onClick={replay}>Replay</button>}
          {!revealed && <button type="button" className="cin-pill" onClick={() => setRevealed(true)}>Read message</button>}
        </div>
      </div>

      <section aria-label="Your greeting" className="vcard-message" aria-hidden={revealed ? undefined : true} inert={!revealed}>
        <div className="vcard-message-inner">
          <p className="stg-for">For {recipientName}</p>
          <div className="stg-message vcard-text" tabIndex={revealed ? 0 : -1}><p>{message}</p></div>
          <p className="stg-from">With love, {senderName}</p>
        </div>
      </section>
      {/* Without JavaScript the reveal never runs: show the message in plain view. */}
      <noscript>
        <section aria-label="Your greeting (no JavaScript)" className="vcard-noscript">
          <p className="stg-for">For {recipientName}</p>
          <p className="stg-message">{message}</p>
          <p className="stg-from">With love, {senderName}</p>
        </section>
      </noscript>
    </div>
  );
}
