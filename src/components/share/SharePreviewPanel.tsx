"use client";

import { useId } from "react";
import { nameSize, previewArt, previewName, type ShareChoice } from "@/modules/share-preview/choice";
import { OCCASION_COPY, occasionFor, shareCopy, type ShareMode } from "@/modules/share-preview/copy";
import { CONSENT_TEXT, KEPT_TEXT, WISH_MAX } from "@/modules/share-preview/schema";
import type { AnyTemplateKey } from "@/modules/templates/registry";

export type ShareCard = { templateKey: AnyTemplateKey; recipientName: string; senderName: string; photoSrc: string | null };

const cqw = (px: number) => `${px / 12}cqw`; // the picture is 1200 wide, so 1cqw is 12 of its pixels

/** The link as a chat would show it, drawn here from the same artwork and words the server uses. Nothing is sent anywhere. */
export function LinkPreview({ card, choice }: { card: ShareCard; choice: ShareChoice }) {
  const mode = choice.mode ?? "PRIVATE";
  const copy = shareCopy({ mode, templateKey: card.templateKey, recipientName: card.recipientName, senderName: card.senderName, showSender: choice.showSender, wish: choice.wish.trim() || null });
  const { src, plate } = previewArt(mode, card.templateKey, copy);
  const name = plate && copy.imageGreeting ? previewName(copy.imageGreeting.name) : null;
  const photo = plate && choice.includePhoto ? card.photoSrc : null;
  return (
    <figure className="overflow-hidden rounded-2xl bg-white text-left shadow-soft ring-1 ring-midnight/10">
      <div role="img" aria-label={copy.imageAlt} className="relative aspect-[1200/630] overflow-hidden bg-midnight" style={{ containerType: "inline-size" }}>
        {/* eslint-disable-next-line @next/next/no-img-element -- already the exact size; video card pictures must not be re-encoded */}
        <img src={src} alt="" className="absolute inset-0 size-full object-cover" />
        {/* eslint-disable-next-line @next/next/no-img-element -- a private photo or a local object URL */}
        {photo && <img src={photo} alt="" className="absolute object-cover" style={{ left: "55%", top: cqw(81), width: cqw(468), height: cqw(468), border: `${cqw(14)} solid #fff8f0` }} />}
        {plate && copy.imageGreeting && (
          <div aria-hidden className="absolute flex flex-col justify-center font-display italic leading-tight" style={{ left: cqw(plate.text.left), top: cqw(plate.text.top), width: cqw(plate.text.width), height: cqw(plate.text.height), overflowWrap: "anywhere" }}>
            <span style={{ color: plate.accent, fontSize: cqw(56) }}>{copy.imageGreeting.greeting}{name ? "," : ""}</span>
            {name && <span dir="auto" className="text-left" style={{ color: "#fff6e6", fontSize: `${nameSize(`${name}!`, plate.text.width)}cqw` }}>{name}!</span>}
          </div>
        )}
      </div>
      <figcaption className="px-4 py-3">
        <span className="block break-words font-semibold text-midnight">{copy.title}</span>
        <span className="mt-0.5 block break-words text-sm text-ink-soft">{copy.description}</span>
        <span className="mt-1 block text-xs text-ink-soft">{globalThis.location?.host ?? "mawica.com"}</span>
      </figcaption>
    </figure>
  );
}

const MODES: { mode: ShareMode; label: string; hint: string }[] = [
  { mode: "PERSONALISED", label: "Personalised", hint: "Shows the card, both names and an optional wish" },
  { mode: "SURPRISE", label: "Surprise", hint: "Shows a gift and hides the card" },
  { mode: "PRIVATE", label: "Private", hint: "Shows a sealed envelope and no names" },
];

/** `error` is shown beside the choices. Nothing is preselected: choosing is the sender's consent, and the text beside it says to what. */
export function SharePreviewPanel({ card, value, onChange, error, disabled = false }: { card: ShareCard; value: ShareChoice; onChange: (c: ShareChoice) => void; error?: string | null; disabled?: boolean }) {
  const id = useId();
  const set = (o: Partial<ShareChoice>) => onChange({ ...value, ...o });
  const occasion = OCCASION_COPY[occasionFor(card.templateKey)];
  const check = "mt-3 flex min-h-[44px] cursor-pointer items-center gap-3 text-sm text-midnight";
  return (
    <fieldset disabled={disabled} aria-describedby={error ? `${id}-e` : undefined} className="rounded-[1.75rem] bg-white/70 p-5 text-left ring-1 ring-midnight/10 sm:p-6">
      <legend className="float-left w-full font-display text-2xl">How your link looks</legend>
      <p className="clear-both pt-1 text-sm text-ink-soft">Choose what people see in the chat before they open your card.</p>

      <div className="mt-4 grid gap-2">
        {MODES.map((m) => (
          <label key={m.mode} className={`flex min-h-[44px] cursor-pointer items-center gap-3 rounded-2xl px-4 py-3 ring-1 transition focus-within:outline focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-[#6c4fb5] ${value.mode === m.mode ? "bg-blush ring-2 ring-midnight" : "bg-white ring-midnight/15 hover:ring-midnight/40"}`}>
            <input type="radio" name={`${id}-mode`} value={m.mode} checked={value.mode === m.mode} onChange={() => set({ mode: m.mode })} aria-describedby={`${id}-${m.mode}`} className="size-5 shrink-0 accent-[#2a1b3d]" />
            <span><span className="block font-semibold text-midnight">{m.label}</span><span id={`${id}-${m.mode}`} className="block text-sm text-ink-soft">{m.hint}</span></span>
          </label>
        ))}
      </div>
      {error && <p id={`${id}-e`} role="alert" className="mt-3 text-sm font-medium text-[#8a1c3d]">{error}</p>}

      {value.mode && <div className="mt-5"><LinkPreview card={card} choice={value} /></div>}

      {value.mode === "PERSONALISED" && (
        <div className="mt-5">
          <label htmlFor={`${id}-w`} className="text-sm font-semibold">Add a short wish (optional)</label>
          <input id={`${id}-w`} value={value.wish} onChange={(e) => set({ wish: e.target.value })} maxLength={WISH_MAX} autoComplete="off" aria-describedby={`${id}-wd`} className="mt-2 block w-full rounded-2xl border border-midnight/25 bg-white px-4 py-3 text-base text-midnight shadow-sm" />
          <p id={`${id}-wd`} className="mt-1.5 flex justify-between gap-3 text-sm text-ink-soft"><span>Your private message is never shown here.</span><span>{value.wish.length}/{WISH_MAX}</span></p>
          {!value.wish && occasion.suggestions.map((s) => <button key={s} type="button" onClick={() => set({ wish: s })} className="mt-2 min-h-[44px] rounded-2xl border border-midnight/20 bg-white px-4 py-2 text-left text-sm font-medium text-midnight hover:border-midnight/50">Use &ldquo;{s}&rdquo;</button>)}
          {card.photoSrc && <label className={check}><input type="checkbox" checked={value.includePhoto} onChange={(e) => set({ includePhoto: e.target.checked })} className="size-5 shrink-0 accent-[#2a1b3d]" />Also show your photo</label>}
        </div>
      )}
      {value.mode === "SURPRISE" && <label className={check}><input type="checkbox" checked={value.showSender} onChange={(e) => set({ showSender: e.target.checked })} className="size-5 shrink-0 accent-[#2a1b3d]" />Show that it&rsquo;s from {card.senderName || "you"}</label>}
      <p className="mt-4 text-sm text-midnight">{value.mode === "PRIVATE" || (value.mode === "SURPRISE" && !value.showSender) ? `This preview shows no names. ${KEPT_TEXT}` : CONSENT_TEXT}</p>
    </fieldset>
  );
}
