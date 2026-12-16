"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { claimPlayback, releasePlayback } from "@/components/cards/video/mediaCoordinator";
import type { FilterOption } from "@/modules/templates/catalogue-filters";
import type { CatalogueEntry, VideoCatalogueEntry } from "@/modules/templates/catalogue";

/** "All Cards" plus only the non-empty filters. Toggle buttons, one pressed. */
export function FilterChips({ options, value, onChange, label = "Filter cards" }: { options: FilterOption[]; value: FilterOption["id"]; onChange: (id: FilterOption["id"]) => void; label?: string }) {
  return (
    <div role="group" aria-label={label} className="flex flex-wrap justify-center gap-2">
      {options.map((o) => (
        <button key={o.id} type="button" aria-pressed={value === o.id} onClick={() => onChange(o.id)}
          className={`min-h-11 rounded-full px-4 text-sm font-semibold transition ${value === o.id ? "bg-midnight text-ivory shadow-soft" : "bg-white/70 text-midnight ring-1 ring-midnight/15 hover:bg-white"}`}>
          {o.label}
        </button>
      ))}
    </div>
  );
}

type Preview = { on: boolean; toggle: () => void; stop: () => void };

/**
 * The poster (lazy, fixed size) and, only after a tap on the preview button, a muted inline preview. Nothing is downloaded before
 * that tap, and starting one preview pauses any other video on the page.
 */
function usePreview(): Preview {
  const [on, setOn] = useState(false);
  const stop = useCallback(() => setOn(false), []);
  return { on, toggle: () => setOn((v) => !v), stop };
}

function PreviewVideo({ entry, onStop }: { entry: VideoCatalogueEntry; onStop: () => void }) {
  const ref = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    claimPlayback(el);
    el.play().catch(onStop);
    return () => releasePlayback(el);
  }, [onStop]);
  return <video ref={ref} src={entry.previewSrc} poster={entry.poster.src} muted playsInline preload="auto" disableRemotePlayback aria-hidden onPause={onStop} onEnded={onStop} onError={onStop} />;
}

function TileMedia({ entry, preview }: { entry: VideoCatalogueEntry; preview: Preview }) {
  return (
    <div className="vtile-media">
      {/* eslint-disable-next-line @next/next/no-img-element -- static same-origin WebP poster with fixed dimensions */}
      <img src={entry.poster.src} width={entry.poster.width} height={entry.poster.height} alt="" loading="lazy" decoding="async" draggable={false} />
      {preview.on && <PreviewVideo entry={entry} onStop={preview.stop} />}
    </div>
  );
}

function PreviewButton({ entry, preview }: { entry: VideoCatalogueEntry; preview: Preview }) {
  // Laid over the poster area only (same 4:7 box), outside the tile's own link or radio.
  return (
    <div className="pointer-events-none absolute inset-x-0 top-0 aspect-[4/7]">
      <button type="button" className="vtile-play pointer-events-auto" aria-pressed={preview.on} aria-label={preview.on ? `Stop preview of ${entry.title}` : `Preview ${entry.title} (muted)`} onClick={preview.toggle}>
        {preview.on
          ? <svg viewBox="0 0 24 24" aria-hidden className="size-4"><path d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z" fill="currentColor" /></svg>
          : <svg viewBox="0 0 24 24" aria-hidden className="size-4"><path d="M8 5.5v13l11-6.5z" fill="currentColor" /></svg>}
      </button>
    </div>
  );
}

function TileText({ entry }: { entry: VideoCatalogueEntry }) {
  return (
    <div className="p-4">
      <p className="text-[0.7rem] font-semibold uppercase tracking-[0.18em]" style={{ color: "#6c4fb5" }}>{entry.occasion}</p>
      <p className="mt-1 font-display text-lg leading-snug">{entry.title}</p>
    </div>
  );
}

/** A selectable tile in the creator's radio group. The preview button is a sibling of the radio, never inside it. */
export function VideoChoiceTile({ entry, selected, focusable, onChoose }: { entry: VideoCatalogueEntry; selected: boolean; focusable: boolean; onChoose: () => void }) {
  const preview = usePreview();
  return (
    <li className="relative">
      <button type="button" role="radio" aria-checked={selected} tabIndex={focusable ? 0 : -1} data-key={entry.key} onClick={onChoose}
        className={`block w-full overflow-hidden rounded-[1.5rem] bg-white text-left shadow-soft ring-2 transition ${selected ? "ring-lavender" : "ring-transparent hover:ring-midnight/10"}`}>
        <TileMedia entry={entry} preview={preview} />
        <TileText entry={entry} />
      </button>
      <PreviewButton entry={entry} preview={preview} />
    </li>
  );
}

/** A browsing tile on the homepage: opens the creator with this card chosen. */
export function VideoLinkTile({ entry }: { entry: VideoCatalogueEntry }) {
  const preview = usePreview();
  return (
    <li className="relative">
      <Link href={`/create?card=${entry.key}`} className="block overflow-hidden rounded-[1.5rem] bg-white shadow-soft ring-1 ring-midnight/5 transition duration-300 hover:-translate-y-1 hover:shadow-lift">
        <TileMedia entry={entry} preview={preview} />
        <TileText entry={entry} />
      </Link>
      <PreviewButton entry={entry} preview={preview} />
    </li>
  );
}

export const isVideoEntry = (e: CatalogueEntry): e is VideoCatalogueEntry => e.kind === "video";

const noSubscribe = () => () => {};
let todayCache: { key: number; date: Date } | null = null;
/**
 * Today's date in the browser, or null while rendering on the server and during hydration (prerendered pages have no clock), so
 * season windows are applied right after hydration without a mismatch. Stable within a minute, as useSyncExternalStore requires.
 */
export function useToday(): Date | null {
  return useSyncExternalStore(noSubscribe, () => {
    const key = Math.floor(Date.now() / 60_000);
    if (todayCache?.key !== key) todayCache = { key, date: new Date(key * 60_000) };
    return todayCache.date;
  }, () => null);
}
