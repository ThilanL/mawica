"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Image from "next/image";
import Link from "next/link";
import dynamic from "next/dynamic";
import { useRouter } from "next/navigation";
import { MusicField } from "@/components/create/MusicField";
import { FilterChips, VideoChoiceTile, useToday } from "@/components/catalogue/VideoTiles";
import { entryInSeason, matchesFilter, videoEntriesFor, visibleFilters, type FilterOption, type SceneCatalogueEntry } from "@/modules/templates/catalogue";
import { CardArt } from "@/components/landing/CardArt";
import { Button } from "@/components/ui/Button";
import { BuyPremiumPass, PurchasesPausedNote } from "@/components/billing/BuyPremiumPass";
import { premiumPublishSource } from "@/components/billing/premium-source";
import { readAttempt } from "@/components/billing/purchase";
import { LIMITS } from "@/modules/cards/schema";
import { ShareButton } from "@/components/share/ShareButton";
import { NO_CHOICE, readChoice, toSharePreview, type ShareChoice } from "@/modules/share-preview/choice";
import { hasTemporaryArtwork } from "@/content/artwork";
import { SCHEDULING_GATES } from "@/modules/scheduling/flags";
import { defaultMusicForTemplate, isMusicTrackId, type MusicTrackId } from "@/modules/music/catalogue";
import { HoloWishCreator, readHoloDraft, type HoloDraft } from "@/components/create/holowish/HoloWishCreator";
import { ALL_TEMPLATE_KEYS, HOLOWISH_OFFERED_KEYS, TEMPLATE_KEYS, getTemplate, holowishTemplates, type HoloWishTemplateKey, isAnyTemplateKey, isPremiumTemplateKey, isTemplateKey, isVideoTemplateKey, premiumTemplates, templateAllowsMedia, templates, type AnyTemplateKey, type PremiumTemplateKey } from "@/modules/templates/registry";

// Scheduling UI (time-zone engine + form) is only needed after "Schedule for later" is chosen: keep it out of the first /create bundle.
const SchedulePanel = dynamic(() => import("@/components/schedule/SchedulePanel").then((m) => m.SchedulePanel), {
  ssr: false,
  loading: () => <p role="status" className="mx-auto mt-8 max-w-md rounded-[1.5rem] bg-white/70 p-5 text-center text-ink-soft">Loading scheduling…</p>,
});

// Shown on the preview step and after publishing, only while sharing previews are switched on.
const SharePreviewPanel = dynamic(() => import("@/components/share/SharePreviewPanel").then((m) => m.SharePreviewPanel), {
  ssr: false,
  loading: () => <p role="status" className="rounded-[1.75rem] bg-white/70 p-5 text-ink-soft">Loading…</p>,
});
const SharePreviewEditor = dynamic(() => import("@/components/share/SharePreviewEditor").then((m) => m.SharePreviewEditor), { ssr: false });

// Loaded on demand: the scene code is not part of the first /create bundle.
const CardPlayer = dynamic(() => import("@/components/cards/CardPlayer").then((m) => m.CardPlayer), {
  ssr: false,
  loading: () => <div className="grid size-full place-items-center bg-midnight text-ivory/70">Loading preview…</div>,
});

type Step = "choose" | "personalise" | "preview" | "published";
type Fields = { recipientName: string; senderName: string; message: string };
type Errors = Partial<Record<keyof Fields | "templateKey" | "form", string>>;

const STEPS: { id: Exclude<Step, "published">; label: string }[] = [
  { id: "choose", label: "Choose" },
  { id: "personalise", label: "Personalise" },
  { id: "preview", label: "Preview" },
];

/** What the wizard knows about the visitor's wallet. Display only: the server enforces everything on publish. */
/** `passes`: bought premium passes usable for ANY card (not set aside for another one). A pass publishes a premium card on its own. */
type Member = { state: "unknown" } | { state: "guest" } | { state: "member"; cards: number; premium: number; passes: number; monthsAhead: number; holowish?: boolean; complimentary?: number; complimentaryHoloWish?: boolean };
const DRAFT_KEY = "mawica.draft";
type Reserved = { key: string; templateKey: AnyTemplateKey; fields: Fields; musicTrackId: MusicTrackId; mediaId: string | null };

/** True only if this tab's card purchase for exactly this publish key is verified PAID with its pass granted (owner-only status API). */
async function paidCardPurchaseFor(publishKey: string): Promise<boolean> {
  const a = readAttempt();
  if (!a?.orderId || a.body.purpose !== "card" || a.body.publishKey !== publishKey) return false;
  try {
    const res = await fetch(`/api/billing/orders/${encodeURIComponent(a.orderId)}`, { cache: "no-store", credentials: "same-origin" });
    const o = res.ok ? ((await res.json()) as { status?: string; passGranted?: boolean }) : null;
    return !!o?.passGranted && o.status === "PAID";
  } catch {
    return false; // guidance is a convenience; publishing works without it
  }
}

const inputCls = "mt-2 block w-full rounded-2xl border border-midnight/25 bg-white px-4 py-3 text-base text-midnight shadow-sm placeholder:text-midnight/45";

/**
 * `purchaseEnabled`: the server's purchase gates (false in committed code). `purchasePaused` (P2C/P2E): the billing path is configured
 * but the kill switch has paused new purchases, so a member with no premium credit is told why no pass is offered (false in committed code).
 */
/**
 * `videoKeys`: the STANDARD video cards the server says may be chosen now (availability.ts: held cards, season windows and the rights
 * gate are decided there, and again on publish). Empty in public builds until the media rights are verified: the creator then
 * renders exactly as before.
 */
/**
 * `holowish` (HW4-B5): offer HoloWish cards. True only where the server's HoloWish upload AND publishing gates are both open (explicitly
 * enabled local test environments); false in staging and production builds, where the creator renders exactly as before.
 */
export function CreateWizard({ purchaseEnabled = false, purchasePaused = false, videoKeys = [], holowish: holowishOffered = false }: { purchaseEnabled?: boolean; purchasePaused?: boolean; videoKeys?: readonly string[]; holowish?: boolean } = {}) {
  const router = useRouter();
  const [step, setStep] = useState<Step>("choose");
  const [templateKey, setTemplateKey] = useState<AnyTemplateKey>("snow-globe");
  const [fields, setFields] = useState<Fields>({ recipientName: "", senderName: "", message: templates["snow-globe"].defaultMessage });
  const [musicTrackId, setMusicTrackId] = useState<MusicTrackId>(() => defaultMusicForTemplate("snow-globe"));
  const [errors, setErrors] = useState<Errors>({});
  const [busy, setBusy] = useState(false);
  const [published, setPublished] = useState<{ slug: string; url: string; premiumRemaining?: number; holowish?: boolean } | null>(null);
  const [member, setMember] = useState<Member>({ state: "unknown" });
  const [confirming, setConfirming] = useState(false);
  // SP4: how the link looks when shared. Off until the server says the feature is on; then the sender must choose before publishing.
  const [sharePreviews, setSharePreviews] = useState(false);
  const [choice, setChoice] = useState<ShareChoice>(NO_CHOICE);
  const [choiceError, setChoiceError] = useState<string | null>(null);
  const choiceBox = useRef<HTMLDivElement>(null);
  const [mode, setMode] = useState<"now" | "later">("now");
  const premium = isPremiumTemplateKey(templateKey);
  const isVideo = isVideoTemplateKey(templateKey);
  const today = useToday();
  const offered = useMemo(() => videoEntriesFor(videoKeys), [videoKeys]);
  const videos = useMemo(() => offered.filter((e) => entryInSeason(e, today)), [offered, today]);
  const [filter, setFilter] = useState<FilterOption["id"]>("all");
  const scenes = useMemo<SceneCatalogueEntry[]>(() => TEMPLATE_KEYS.map((k) => ({ kind: "scene", key: k, title: templates[k].title, occasion: templates[k].occasion, description: templates[k].description, filters: [templates[k].occasion === "Christmas" ? "christmas" : "new-year"] })), []);
  const filters = useMemo(() => visibleFilters([...scenes, ...videos], ALL_TEMPLATE_KEYS.length - TEMPLATE_KEYS.length), [scenes, videos]);
  const shownScenes = scenes.filter((e) => matchesFilter(e, filter));
  const showPremium = filter === "all";
  const shownVideos = videos.filter((e) => matchesFilter(e, filter));
  // Radio order = what is on screen. The selected card keeps the tab stop; if a filter hides it, the first visible card takes it.
  const visibleKeys = [...shownScenes.map((e) => e.key), ...(showPremium ? [...ALL_TEMPLATE_KEYS].filter(isPremiumTemplateKey).reverse() : []), ...shownVideos.map((e) => e.key)] as AnyTemplateKey[];
  const tabKey = visibleKeys.includes(templateKey) ? templateKey : visibleKeys[0];
  const selectableKey = useCallback((k: string): k is AnyTemplateKey => isAnyTemplateKey(k) && (!isVideoTemplateKey(k) || videos.some((v) => v.key === k)), [videos]);
  const photo = usePhoto(member.state === "member");
  const mediaAllowed = templateAllowsMedia(templateKey);
  const honeypot = useRef<HTMLInputElement>(null);
  const idemKey = useRef<string | null>(null);
  // E2B: set when publishing failed only for lack of a premium credit; offers a pass bought for THIS card (same publish key).
  const [needPass, setNeedPass] = useState<string | null>(null);
  // E2B: the exact version of this card a PAID card-specific pass was bought for (restored from the draft after Checkout). Publishing
  // that version with its original key uses the pass (engine rule 1). Editing needs a new key, so the person is told what happens.
  /** HoloWish private pilot: set only from the pilot account's own session answer, so this prerendered page is the same for everyone else. */
  const [pilot, setPilot] = useState(false);
  const [pilotLeft, setPilotLeft] = useState<number | null>(null);
  const holowish = holowishOffered || pilot;
  const [reserved, setReserved] = useState<Reserved | null>(null);
  // HoloWish (HW4-B5): the chosen HoloWish card, and a draft from an interrupted session of this tab (restored once on mount).
  const [holoKey, setHoloKey] = useState<HoloWishTemplateKey | null>(null);
  const [holoInitial, setHoloInitial] = useState<HoloDraft | null>(null);
  useEffect(() => {
    if (!holowish) return;
    const t = window.setTimeout(() => {
      const d = readHoloDraft();
      if (d) { setHoloInitial(d); setHoloKey(d.templateKey); }
    }, 0);
    return () => window.clearTimeout(t);
  }, [holowish]);

  // Switching template swaps in that template's default message only if the user has not edited the current one.
  // Music resets to the catalogue default for the new template (Christmas → Snowlight; otherwise none).
  function chooseTemplate(key: AnyTemplateKey) {
    if (!templateAllowsMedia(key)) photo.remove(); // a photo only belongs to the card that can carry it: drop (and delete) it when switching away
    setTemplateKey(key);
    setConfirming(false);
    setMusicTrackId(defaultMusicForTemplate(key));
    setFields((f) => (f.message === getTemplate(templateKey).defaultMessage || !f.message.trim() ? { ...f, message: getTemplate(key).defaultMessage } : f));
  }

  // Wallet hints (display only). Anonymous visitors cost no database query; the session probe answers from the cookie header.
  useEffect(() => {
    let live = true;
    (async () => {
      try {
        const s = await (await fetch("/api/account/session", { cache: "no-store", credentials: "same-origin" })).json();
        if (live && s.sharePreviews === true) setSharePreviews(true);
        if (live && s.holowishPilot === true) setPilot(true);
        if (!s.signedIn) return live && setMember({ state: "guest" });
        const w = await fetch("/api/wallet", { cache: "no-store", credentials: "same-origin" });
        if (!w.ok) return;
        const j = await w.json();
        if (live && j.holowishPilot) setPilotLeft(j.holowishPilot.cardsRemainingToday);
        if (live) setMember({ state: "member", cards: j.wallet.sends.remaining, premium: j.wallet.premium.remaining, passes: j.wallet.premium.passesForAnyCard ?? 0, monthsAhead: j.wallet.schedulingMonthsAhead ?? 1, holowish: j.wallet.holowishEligible === true || !!j.holowishPilot, complimentary: j.wallet.complimentary?.remaining ?? 0, complimentaryHoloWish: j.wallet.complimentary?.includesHoloWish === true });
      } catch { /* hints are optional: the server decides */ }
    })();
    return () => { live = false; };
  }, []);

  // `/create?card=<key>` (homepage tiles): start with that card chosen, if it may be chosen. A restored draft below still wins.
  useEffect(() => {
    const k = new URLSearchParams(window.location.search).get("card");
    if (!k || !selectableKey(k) || k === templateKey) return;
    const t = window.setTimeout(() => {
      chooseTemplate(k);
      requestAnimationFrame(() => document.querySelector<HTMLElement>(`[role="radio"][data-key="${k}"]`)?.scrollIntoView({ block: "center" }));
    }, 0);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once on mount
  }, []);

  // After signing in from Publish / Schedule / photo, restore the draft (tab sessionStorage only; removed on read). Never auto-publishes.
  useEffect(() => {
    const t = window.setTimeout(() => {
      try {
        const raw = window.sessionStorage.getItem(DRAFT_KEY);
        if (!raw) return;
        window.sessionStorage.removeItem(DRAFT_KEY);
        const d = JSON.parse(raw) as { templateKey?: string; fields?: Partial<Fields>; mode?: string; mediaId?: string; musicTrackId?: string; publishKey?: string; share?: unknown };
        if (!d.templateKey || !selectableKey(d.templateKey) || !d.fields) return;
        const f = d.fields;
        if ([f.recipientName, f.senderName, f.message].some((v) => typeof v !== "string")) return;
        setTemplateKey(d.templateKey);
        setFields({ recipientName: f.recipientName!.slice(0, LIMITS.name), senderName: f.senderName!.slice(0, LIMITS.name), message: f.message!.slice(0, LIMITS.message) });
        setMusicTrackId(isMusicTrackId(d.musicTrackId) ? d.musicTrackId : defaultMusicForTemplate(d.templateKey));
        setChoice(readChoice(d.share));
        if (d.mode === "later" && SCHEDULING_GATES.newSchedules) setMode("later");
        if (typeof d.mediaId === "string" && templateAllowsMedia(d.templateKey)) photo.restore(d.mediaId);
        // After buying a pass for this card: publishing again with the same key uses the pass set aside for it (engine rule 1).
        if (typeof d.publishKey === "string" && /^[A-Za-z0-9_-]{16,64}$/.test(d.publishKey)) {
          idemKey.current = d.publishKey;
          const snap: Reserved = {
            key: d.publishKey, templateKey: d.templateKey, musicTrackId: isMusicTrackId(d.musicTrackId) ? d.musicTrackId : defaultMusicForTemplate(d.templateKey),
            fields: { recipientName: f.recipientName!.slice(0, LIMITS.name), senderName: f.senderName!.slice(0, LIMITS.name), message: f.message!.slice(0, LIMITS.message) },
            mediaId: typeof d.mediaId === "string" && templateAllowsMedia(d.templateKey) ? d.mediaId : null,
          };
          if (purchaseEnabled) void paidCardPurchaseFor(snap.key).then((paid) => { if (paid) setReserved(snap); });
        }
        setStep("preview");
      } catch { /* storage unavailable or malformed: start fresh */ }
    }, 0);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- restore once on mount; photo.restore is stable enough for this one-shot
  }, []);

  const unchangedSincePurchase = () => !!reserved && templateKey === reserved.templateKey && musicTrackId === reserved.musicTrackId
    && fields.recipientName === reserved.fields.recipientName && fields.senderName === reserved.fields.senderName && fields.message === reserved.fields.message
    && (mediaAllowed ? photo.mediaId ?? null : null) === reserved.mediaId;

  function backToPaidVersion() {
    if (!reserved) return;
    setTemplateKey(reserved.templateKey);
    setFields(reserved.fields);
    setMusicTrackId(reserved.musicTrackId);
    if (reserved.mediaId && reserved.mediaId !== photo.mediaId) photo.restore(reserved.mediaId);
    idemKey.current = reserved.key;
    setNeedPass(null);
    setErrors({});
  }

  function saveDraft(publishKey?: string) {
    try {
      window.sessionStorage.setItem(DRAFT_KEY, JSON.stringify({
        templateKey,
        fields,
        mode,
        musicTrackId,
        ...(mediaAllowed && photo.mediaId ? { mediaId: photo.mediaId } : {}),
        ...(publishKey ? { publishKey } : {}),
        ...(choice.mode ? { share: choice } : {}),
      }));
    } catch { /* the draft is a convenience only; sign-in and purchase still work without it */ }
  }

  function signInToPublish() {
    saveDraft();
    router.push("/sign-in?next=/create");
  }

  const set = (k: keyof Fields) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setFields((f) => ({ ...f, [k]: e.target.value }));

  // Radio-group keyboard pattern: one tab stop, arrow keys move and select.
  function onRadioKeys(e: React.KeyboardEvent<HTMLDivElement>) {
    const keys = videos.length ? visibleKeys : ([...ALL_TEMPLATE_KEYS] as AnyTemplateKey[]);
    const i = keys.indexOf(templateKey);
    const step = ["ArrowRight", "ArrowDown"].includes(e.key) ? 1 : ["ArrowLeft", "ArrowUp"].includes(e.key) ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    const next = keys[(i + step + keys.length) % keys.length];
    chooseTemplate(next);
    requestAnimationFrame(() => e.currentTarget.querySelector<HTMLElement>(`[data-key="${next}"]`)?.focus());
  }

  function validateLocal(): Errors {
    const e: Errors = {};
    if (!fields.recipientName.trim()) e.recipientName = "Enter the recipient's name";
    if (!fields.senderName.trim()) e.senderName = "Enter your name";
    if (!fields.message.trim()) e.message = "Write a message";
    return e;
  }

  function toPreview(ev: React.FormEvent) {
    ev.preventDefault();
    const e = validateLocal();
    setErrors(e);
    // Content may have changed: a new publish attempt gets a new key, except the unchanged version a pass was bought for (same request).
    idemKey.current = reserved && unchangedSincePurchase() ? reserved.key : null;
    if (Object.keys(e).length === 0) setStep("preview");
  }

  const hasPhoto = mediaAllowed && !!photo.mediaId;
  const share = sharePreviews ? toSharePreview(choice, hasPhoto) : null;
  /** True when the sender may go on. Otherwise says what is missing, beside the choices, and brings them into view. */
  function choiceReady(): boolean {
    if (!share || share.ok) { setChoiceError(null); return true; }
    setConfirming(false);
    setChoiceError(share.error);
    choiceBox.current?.scrollIntoView({ block: "center" });
    choiceBox.current?.querySelector<HTMLElement>("input")?.focus({ preventScroll: true });
    return false;
  }

  async function publish() {
    if (!choiceReady()) return;
    setBusy(true);
    setErrors({});
    setNeedPass(null);
    // One key per publish attempt, reused if the same attempt is retried, so a double click or a network retry can never make two cards.
    idemKey.current ??= crypto.randomUUID();
    setConfirming(false);
    try {
      const res = await fetch("/api/cards", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": idemKey.current },
        body: JSON.stringify({ templateKey, ...fields, musicTrackId, ...(mediaAllowed && photo.mediaId ? { mediaId: photo.mediaId } : {}), ...(share?.ok ? { sharePreview: share.value } : {}), website: honeypot.current?.value ?? "" }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.status === 201 || res.status === 200) {
        idemKey.current = null;
        setReserved(null);
        setPublished({ slug: data.slug, url: data.url, premiumRemaining: !freeCards(member) && typeof data.premiumRemaining === "number" ? data.premiumRemaining : undefined });
        setStep("published");
      } else if (res.status === 400 && data.errors?.sharePreview) {
        setChoiceError(data.errors.sharePreview);
      } else if (res.status === 400 && data.errors) {
        setErrors(data.errors);
        setStep(data.errors.templateKey ? "choose" : "personalise"); // a card that stopped being available: choose another
      } else if (res.status === 401 && data.code === "SIGN_IN_REQUIRED") {
        // Session missing or expired mid-flow: keep the draft and use the same OTP path as guests. Never invent a guest card.
        signInToPublish();
        return;
      } else if (res.status === 402 && data.code === "INSUFFICIENT_PREMIUM_CREDITS") {
        setErrors({ form: "You don't have a premium credit available, so this card wasn't published and nothing was used." });
        if (purchaseEnabled && idemKey.current) setNeedPass(idemKey.current);
      } else if (res.status === 402) {
        const when = data.resetsAt ? ` Your allowance renews on ${new Date(data.resetsAt).toLocaleDateString(undefined, { day: "numeric", month: "long" })}.` : "";
        setErrors({ form: `You've used all your cards for this month.${when}` });
      } else if (res.status === 422) {
        idemKey.current = null;
        setErrors({ form: "That card changed since you tried to publish it. Please press Publish again." });
      } else if (res.status === 429) {
        const mins = Math.ceil(Number(res.headers.get("Retry-After") ?? 60) / 60);
        setErrors({ form: `You've made a lot of cards. Please try again in about ${mins} minute${mins === 1 ? "" : "s"}.` });
      } else {
        setErrors({ form: "Something went wrong. Please try again." });
      }
    } catch {
      setErrors({ form: "Could not reach the server. Check your connection and try again." });
    } finally {
      setBusy(false);
    }
  }

  if (holoKey && step !== "published") {
    return (
      <HoloWishCreator
        key={holoKey}
        templateKey={holoKey}
        member={member}
        pilot={pilot ? { left: pilotLeft } : null}
        initial={holoInitial?.templateKey === holoKey ? holoInitial : null}
        onExit={() => { setHoloKey(null); setHoloInitial(null); setStep("choose"); }}
        onSignIn={() => router.push("/sign-in?next=/create")}
        onPublished={(p, recipient) => { setHoloKey(null); setHoloInitial(null); setFields((f) => ({ ...f, recipientName: recipient })); setPublished({ ...p, holowish: true }); setStep("published"); }}
        // HW7: the existing Premium pass purchase, unchanged (a general pass, consumed only when the card is published), only where the
        // existing release gates open it. The HoloWish draft is already kept in this tab, so the customer returns to it after checkout.
        buy={purchaseEnabled ? <BuyPremiumPass body={{ purpose: "general" }} /> : purchasePaused ? <PurchasesPausedNote /> : null}
      />
    );
  }

  if (step === "published" && published) return <Published slug={published.slug} url={published.url} recipient={fields.recipientName} premiumRemaining={published.premiumRemaining} holowish={!!published.holowish} sharePreviews={sharePreviews && !published.holowish /* HoloWish links always show the generic preview */} onAnother={() => { setPublished(null); setChoice(NO_CHOICE); setStep("choose"); setMusicTrackId(defaultMusicForTemplate(templateKey)); setFields({ recipientName: "", senderName: fields.senderName, message: getTemplate(templateKey).defaultMessage }); }} />;

  const idx = STEPS.findIndex((s) => s.id === step);
  const errorSummary = Object.values(errors).filter(Boolean);

  return (
    <div className="mx-auto max-w-5xl px-5 py-10 sm:px-8 lg:py-16">
      <ol className="mb-10 flex items-center justify-center gap-2 text-sm font-semibold" aria-label="Progress">
        {STEPS.map((s, i) => (
          <li key={s.id} aria-current={i === idx ? "step" : undefined} className={`flex items-center gap-2 rounded-full px-4 py-2 ${i === idx ? "bg-midnight text-ivory" : i < idx ? "bg-blush text-midnight" : "text-ink-soft"}`}>
            <span aria-hidden>{i + 1}</span> {s.label}
          </li>
        ))}
      </ol>

      {errorSummary.length > 0 && (
        <div role="alert" className="mx-auto mb-6 max-w-xl rounded-2xl border border-[#a3254f]/30 bg-[#fdecf1] px-5 py-4 text-[#7a1738]">
          <ul className="list-inside list-disc">{errorSummary.map((m) => <li key={m}>{m}</li>)}</ul>
        </div>
      )}
      {reserved && step === "preview" && !unchangedSincePurchase() && (
        <div className="mx-auto mb-6 max-w-xl rounded-2xl bg-white/80 px-5 py-4 ring-1 ring-midnight/10">
          <p className="text-midnight">You&rsquo;ve changed this card since buying its premium pass, so the pass can&rsquo;t be used for this version. It stays set aside for the original version until 7 days after purchase, then works for any premium card.</p>
          <div className="mt-3"><Button variant="secondary" size="md" onClick={backToPaidVersion}>Go back to the version you paid for</Button></div>
        </div>
      )}
      {purchaseEnabled && needPass && step === "preview" && (
        <div className="mx-auto mb-6 max-w-xl rounded-2xl bg-white/80 px-5 py-4 ring-1 ring-midnight/10">
          <p className="mb-3 text-midnight">Buy a pass for this card and come straight back to publish it. Your card is kept in this tab.</p>
          <BuyPremiumPass body={{ purpose: "card", publishKey: needPass }} beforeLeave={() => saveDraft(needPass)} />
        </div>
      )}

      {step === "choose" && videos.length === 0 && (
        <section aria-labelledby="choose-h">
          <h1 id="choose-h" className="text-center font-display text-4xl sm:text-5xl">Choose your card</h1>
          <p className="mt-3 text-center text-ink-soft">Four Christmas cards and two for New Year.</p>
          <div role="radiogroup" aria-label="Card template" onKeyDown={onRadioKeys} className="mt-10 grid gap-5 sm:grid-cols-2 lg:grid-cols-3">
            {Object.values(templates).map((t) => (
              <button key={t.key} type="button" role="radio" aria-checked={templateKey === t.key} tabIndex={templateKey === t.key ? 0 : -1} data-key={t.key} onClick={() => chooseTemplate(t.key)}
                className={`overflow-hidden rounded-[1.5rem] bg-white text-left shadow-soft ring-2 transition ${templateKey === t.key ? "ring-lavender" : "ring-transparent hover:ring-midnight/10"}`}>
                <CardArt theme={t.key} ratio="16x10" className="aspect-[16/10]" />
                <div className="p-5">
                  <p className="text-xs font-semibold uppercase tracking-[0.2em]" style={{ color: "#6c4fb5" }}>{t.occasion}</p>
                  <p className="mt-1 font-display text-xl">{t.title}</p>
                  <p className="mt-1 text-sm text-ink-soft">{t.description}</p>
                </div>
              </button>
            ))}
            <PremiumChoice tkey="lumis-wish-cinema" selected={templateKey === "lumis-wish-cinema"} onChoose={() => chooseTemplate("lumis-wish-cinema")} member={member} badge="3D · New" />
            <PremiumChoice tkey="lumis-wish" selected={templateKey === "lumis-wish"} onChoose={() => chooseTemplate("lumis-wish")} member={member} />
          </div>
          {holowish && <HoloWishChoices onChoose={setHoloKey} pilot={pilot} />}
          <div className="mt-10 flex justify-center"><Button onClick={() => setStep("personalise")}>{premium ? `Continue with ${premiumTemplates[templateKey as PremiumTemplateKey].title}` : "Continue"}</Button></div>
        </section>
      )}

      {step === "choose" && videos.length > 0 && (
        <section aria-labelledby="choose-h">
          <h1 id="choose-h" className="text-center font-display text-4xl sm:text-5xl">Choose your card</h1>
          <p className="mt-3 text-center text-ink-soft">{filters[0].count} cards for birthdays, Christmas, New Year and more.</p>
          <div className="mt-8"><FilterChips options={filters} value={filter} onChange={setFilter} label="Show cards for" /></div>
          <p role="status" className="sr-only">{visibleKeys.length} cards shown</p>
          <div role="radiogroup" aria-label="Card template" onKeyDown={onRadioKeys} className="mt-10">
            {(shownScenes.length > 0 || showPremium) && (
              <div className="grid gap-5 sm:grid-cols-2 lg:grid-cols-3">
                {shownScenes.map((t: { key: (typeof TEMPLATE_KEYS)[number] }) => { const tt = templates[t.key]; return (
              <button key={tt.key} type="button" role="radio" aria-checked={templateKey === tt.key} tabIndex={tabKey === tt.key ? 0 : -1} data-key={tt.key} onClick={() => chooseTemplate(tt.key)}
                className={`overflow-hidden rounded-[1.5rem] bg-white text-left shadow-soft ring-2 transition ${templateKey === tt.key ? "ring-lavender" : "ring-transparent hover:ring-midnight/10"}`}>
                <CardArt theme={tt.key} ratio="16x10" className="aspect-[16/10]" />
                <div className="p-5">
                  <p className="text-xs font-semibold uppercase tracking-[0.2em]" style={{ color: "#6c4fb5" }}>{tt.occasion}</p>
                  <p className="mt-1 font-display text-xl">{tt.title}</p>
                  <p className="mt-1 text-sm text-ink-soft">{tt.description}</p>
                </div>
              </button>
            ); })}
                {showPremium && <PremiumChoice tkey="lumis-wish-cinema" selected={templateKey === "lumis-wish-cinema"} focusable={tabKey === "lumis-wish-cinema"} onChoose={() => chooseTemplate("lumis-wish-cinema")} member={member} badge="3D · New" />}
                {showPremium && <PremiumChoice tkey="lumis-wish" selected={templateKey === "lumis-wish"} focusable={tabKey === "lumis-wish"} onChoose={() => chooseTemplate("lumis-wish")} member={member} />}
              </div>
            )}
            {shownVideos.length > 0 && (
              <>
                <h2 className={`font-display text-2xl sm:text-3xl ${shownScenes.length > 0 || showPremium ? "mt-14" : ""}`}>Video cards</h2>
                <p className="mt-1 text-sm text-ink-soft">AI-generated animations, each with its own music. Add your message and it appears when the video ends.</p>
                <ul role="presentation" className="mt-6 grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-4">
                  {shownVideos.map((e) => <VideoChoiceTile key={e.key} entry={e} selected={templateKey === e.key} focusable={tabKey === e.key} onChoose={() => chooseTemplate(e.key as AnyTemplateKey)} />)}
                </ul>
              </>
            )}
          </div>
          {holowish && <HoloWishChoices onChoose={setHoloKey} pilot={pilot} />}
          <div className="sticky bottom-4 z-10 mt-10 flex justify-center"><Button onClick={() => setStep("personalise")}>{premium ? `Continue with ${premiumTemplates[templateKey as PremiumTemplateKey].title}` : `Continue with ${getTemplate(templateKey).title}`}</Button></div>
        </section>
      )}

      {step === "personalise" && (
        <form onSubmit={toPreview} noValidate className="mx-auto max-w-xl" aria-labelledby="pers-h">
          <h1 id="pers-h" className="text-center font-display text-4xl sm:text-5xl">Make it personal</h1>
          {reserved && <p className="mx-auto mt-4 max-w-md rounded-2xl bg-white/80 px-4 py-3 text-center text-sm text-midnight ring-1 ring-midnight/10"><strong>You bought a premium pass for this card.</strong> It&rsquo;s set aside for this card exactly as it was when you bought it. Publish it without changes to use the pass. If you change it, the pass stays set aside for the original version until 7 days after purchase, then works for any premium card.</p>}
          {premium && <p className="mx-auto mt-4 max-w-md rounded-2xl bg-[linear-gradient(135deg,#f7e6ef,#e9defb)] px-4 py-3 text-center text-sm text-midnight"><strong>Premium card.</strong> Previewing is free. Publishing uses 1 card and 1 premium credit from your wallet.</p>}
          <div className="mt-10 space-y-6">
            <Field label="Recipient's name" error={errors.recipientName} count={fields.recipientName.length} max={LIMITS.name}>
              {(p) => <input {...p} value={fields.recipientName} onChange={set("recipientName")} maxLength={LIMITS.name} autoComplete="off" placeholder="Ava" className={inputCls} />}
            </Field>
            <Field label="Your name" error={errors.senderName} count={fields.senderName.length} max={LIMITS.name}>
              {(p) => <input {...p} value={fields.senderName} onChange={set("senderName")} maxLength={LIMITS.name} autoComplete="given-name" placeholder="Sam" className={inputCls} />}
            </Field>
            <Field label="Your message" error={errors.message} count={fields.message.length} max={LIMITS.message}>
              {(p) => <textarea {...p} value={fields.message} onChange={set("message")} maxLength={LIMITS.message} rows={6} className={inputCls} />}
            </Field>
            {mediaAllowed && <PhotoField photo={photo} member={member} sharePreviews={sharePreviews} onSignIn={signInToPublish} />}
            {isVideo
              ? <p className="rounded-2xl bg-white/70 px-4 py-3 text-sm text-ink-soft ring-1 ring-midnight/10">This video card plays its own soundtrack, so there&rsquo;s no background music to choose.</p>
              : <MusicField value={musicTrackId} onChange={setMusicTrackId} />}
            <div aria-hidden className="absolute -left-[9999px]"><label>Website<input ref={honeypot} tabIndex={-1} autoComplete="off" name="website" /></label></div>
          </div>
          <div className="mt-10 flex justify-between gap-3">
            <Button variant="ghost" onClick={() => setStep("choose")}>Back</Button>
            <Button type="submit">Preview card</Button>
          </div>
        </form>
      )}

      {step === "preview" && (
        <section aria-labelledby="prev-h" className="text-center">
          <h1 id="prev-h" className="font-display text-4xl sm:text-5xl">Preview your card</h1>
          <p className="mt-3 text-ink-soft">This is what {fields.recipientName} will see.</p>
          {isTemplateKey(templateKey) && hasTemporaryArtwork(templateKey) && <p className="mt-1 text-sm text-ink-soft/80">Illustration is temporary while final artwork is produced.</p>}
          <div className={`mx-auto mt-8 ${isVideo ? "aspect-[4/7] max-h-[78dvh]" : "aspect-[9/16] max-h-[70dvh]"} w-auto overflow-hidden rounded-[2.2rem] bg-midnight shadow-lift ring-8 ring-midnight`} style={{ maxWidth: "min(100%, 24rem)" }}>
            <CardPlayer compact card={{ templateKey, ...fields, media: mediaAllowed ? photo.preview : null }} />
          </div>
          {sharePreviews && (
            <div ref={choiceBox} className="mx-auto mt-10 max-w-md">
              <SharePreviewPanel card={{ templateKey, recipientName: fields.recipientName, senderName: fields.senderName, photoSrc: hasPhoto ? photo.preview?.src ?? null : null }} value={choice} onChange={(c) => { setChoice(c); setChoiceError(null); }} error={choiceError} disabled={busy} />
            </div>
          )}
          {/* Launch gate: "Schedule for later" is hidden while there is no delivery worker in production (scheduling/flags.ts). */}
          {SCHEDULING_GATES.newSchedules && <DeliveryChoice mode={mode} onChange={(m) => { setConfirming(false); setMode(m); }} />}
          {mode === "later" && SCHEDULING_GATES.newSchedules ? (
            member.state === "member" ? (
              <SchedulePanel card={{ templateKey, ...fields, musicTrackId, ...(mediaAllowed && photo.mediaId ? { mediaId: photo.mediaId } : {}), ...(share?.ok ? { sharePreview: share.value } : {}) }} ready={choiceReady} premium={premium} cards={member.cards} premiumCredits={member.premium} passes={member.passes} complimentary={member.complimentary ?? 0} reservedKey={reserved && unchangedSincePurchase() ? reserved.key : null} monthsAhead={member.monthsAhead} onEditCard={() => setStep("personalise")} />
            ) : (
              <div className="mx-auto mt-8 max-w-md rounded-[1.5rem] bg-[linear-gradient(135deg,#f7e6ef,#e9defb)] p-5 text-left ring-1 ring-midnight/5">
                <p className="text-xs font-semibold uppercase tracking-[0.2em]" style={{ color: ink }}>Schedule for later</p>
                <p className="mt-2 text-midnight">{member.state === "unknown" ? "Checking your account…" : <>Scheduling needs an account, so we can keep your card private until it&rsquo;s delivered. Scheduling reserves <strong>1 card</strong>{premium && <> and <strong>1 premium credit</strong></>}.</>}</p>
                {member.state === "guest" && <div className="mt-4 flex flex-wrap gap-3"><Button onClick={signInToPublish}>Sign in to schedule</Button><Button variant="secondary" onClick={() => setStep("personalise")}>Edit</Button></div>}
              </div>
            )
          ) : premium ? (
            <PremiumPublish member={member} paidForThisCard={!!reserved && unchangedSincePurchase()} buy={purchaseEnabled && !needPass ? <BuyPremiumPass body={() => ({ purpose: "card", publishKey: (idemKey.current ??= crypto.randomUUID()) })} beforeLeave={() => saveDraft(idemKey.current ?? undefined)} /> : !purchaseEnabled && purchasePaused ? <PurchasesPausedNote /> : null} busy={busy} confirming={confirming} recipient={fields.recipientName} onEdit={() => { setConfirming(false); setStep("personalise"); }} onAsk={() => { if (choiceReady()) setConfirming(true); }} onCancel={() => setConfirming(false)} onPublish={publish} onSignIn={signInToPublish} />
          ) : (
            <StandardPublish member={member} busy={busy} onEdit={() => setStep("personalise")} onPublish={publish} onSignIn={signInToPublish} />
          )}
        </section>
      )}
    </div>
  );
}

/** HoloWish entry (HW4-B5, test environments and the private pilot account only): its own buttons, outside the template radio group, opening the HoloWish steps. */
function HoloWishChoices({ onChoose, pilot }: { onChoose: (k: HoloWishTemplateKey) => void; pilot: boolean }) {
  return (
    <section aria-labelledby="holo-choose-h" className="mt-14">
      <h2 id="holo-choose-h" className="font-display text-2xl sm:text-3xl">HoloWish <span className="align-middle text-xs font-semibold uppercase tracking-[0.2em]" style={{ color: ink }}>{pilot ? "Private pilot" : "Local test"}</span></h2>
      <p className="mt-1 text-sm text-ink-soft">Record your own video wish and we&rsquo;ll turn you into a glowing hologram greeting.</p>
      <div className="mt-6 grid gap-5 sm:grid-cols-2">
        {HOLOWISH_OFFERED_KEYS.map((k) => { const t = holowishTemplates[k]; return ( /* HW7: Standard HoloWish is retired */
          <button key={k} type="button" onClick={() => onChoose(k)} className="rounded-[1.5rem] bg-[linear-gradient(160deg,#1d1530,#2a1b3d_55%,#3b2a5a)] p-6 text-left text-ivory shadow-soft ring-2 ring-transparent transition hover:ring-gold/60">
            <p className="text-xs font-semibold uppercase tracking-[0.2em] text-gold"><span aria-hidden>★</span> Premium · up to {t.mediaTier === "PREMIUM" ? 30 : 15} s</p>
            <p className="mt-2 font-display text-2xl">{t.title}</p>
            <p className="mt-1 text-sm text-ivory/80">{t.description}</p>
          </button>
        ); })}
      </div>
    </section>
  );
}

function Field({ label, error, count, max, children }: { label: string; error?: string; count: number; max: number; children: (p: { id: string; "aria-invalid": boolean; "aria-describedby": string }) => React.ReactNode }) {
  const id = `f-${label.replace(/\W+/g, "").toLowerCase()}`;
  return (
    <div>
      <label htmlFor={id} className="text-sm font-semibold">{label}</label>
      {children({ id, "aria-invalid": !!error, "aria-describedby": `${id}-d` })}
      <p id={`${id}-d`} className="mt-1.5 flex justify-between text-sm">
        <span className="text-[#a3254f]">{error}</span>
        <span className={count >= max ? "text-[#a3254f]" : "text-ink-soft"}>{count}/{max}</span>
      </p>
    </div>
  );
}

export function Published({ slug, url, recipient, premiumRemaining, sharePreviews = false, holowish = false, onAnother }: { slug: string; url: string; recipient: string; premiumRemaining?: number; sharePreviews?: boolean; holowish?: boolean; onAnother: () => void }) {
  const [copied, setCopied] = useState(false);
  const [editing, setEditing] = useState(false);
  const text = "I made you a magical card on mawica.";
  const wa = `https://wa.me/?text=${encodeURIComponent(`${text} ${url}`)}`;

  async function copy() {
    try {
      await navigator.clipboard.writeText(url);
    } catch {
      const el = document.getElementById("card-url") as HTMLInputElement | null;
      el?.select();
      document.execCommand("copy");
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 2500);
  }

  return (
    <div className="mx-auto max-w-xl px-5 py-12 text-center sm:px-8 lg:py-16">
      <h1 className="font-display text-4xl sm:text-5xl">Your card is ready</h1>
      <p className="mt-3 text-ink-soft">Share it with {recipient} however you like.</p>
      {premiumRemaining !== undefined && <p role="status" className="mx-auto mt-4 w-fit rounded-full bg-blush px-4 py-2 text-sm font-medium text-midnight">Premium credits left: {premiumRemaining}. <Link href="/account/wallet" className="underline underline-offset-4">View wallet</Link></p>}
      <div className="mt-8 flex gap-2">
        <label htmlFor="card-url" className="sr-only">Card link</label>
        <input id="card-url" readOnly value={url} onFocus={(e) => e.currentTarget.select()} className={`${inputCls} mt-0 min-w-0 flex-1`} />
        <Button onClick={copy} size="md">{copied ? "Copied" : "Copy link"}</Button>
      </div>
      <p role="status" className="sr-only">{copied ? "Link copied to clipboard" : ""}</p>
      <div className="mt-4 flex flex-col gap-3 sm:flex-row sm:justify-center">
        {sharePreviews && <ShareButton url={url} text={text} />}
        <a href={wa} target="_blank" rel="noopener noreferrer" className="inline-flex items-center justify-center rounded-full bg-[#1a7f4b] px-7 py-3.5 font-semibold text-white hover:bg-[#156a3f]">Share on WhatsApp</a>
        {holowish // a full page load: the camera view needs the card page's own Permissions-Policy, which in-app navigation does not apply
          ? <a href={`/c/${slug}`} className="inline-flex items-center justify-center rounded-full border border-midnight/20 bg-white/60 px-7 py-3.5 font-semibold hover:bg-white">View card</a>
          : <Link href={`/c/${slug}`} className="inline-flex items-center justify-center rounded-full border border-midnight/20 bg-white/60 px-7 py-3.5 font-semibold hover:bg-white">View card</Link>}
      </div>
      {sharePreviews && (editing ? <div className="mx-auto mt-8 max-w-md"><SharePreviewEditor slug={slug} /></div> : <button type="button" onClick={() => setEditing(true)} className="mt-5 min-h-[44px] font-semibold underline underline-offset-4">Change how your link looks</button>)}
      <div className="mx-auto mt-10 w-fit rounded-3xl bg-white p-4 shadow-soft">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={`/c/${slug}/qr.png`} alt={`QR code that opens the card for ${recipient}`} width={220} height={220} className="size-[220px]" />
      </div>
      <a href={`/c/${slug}/qr.png?download=1`} download className="mt-4 inline-block font-semibold underline underline-offset-4">Download QR code</a>
      <div className="mt-10"><Button variant="ghost" onClick={onAnother}>Make another card</Button></div>
    </div>
  );
}

const ink = "#6c4fb5";

/** Complimentary cards left this month (0 for everyone without that allowance). Display only: the server decides. */
const freeCards = (m: Member): number => (m.state === "member" ? m.complimentary ?? 0 : 0);

/** Standard (non-premium) publish: guests sign in first; members see their remaining monthly cards and must click Publish again after login. */
export function StandardPublish({ member, busy, onEdit, onPublish, onSignIn }: { member: Member; busy: boolean; onEdit: () => void; onPublish: () => void; onSignIn: () => void }) {
  const free = freeCards(member);
  const none = member.state === "member" && member.cards < 1 && !free;
  return (
    <div className="mx-auto mt-8 max-w-md">
      {member.state === "member" && (
        <p role="status" className="rounded-[1.5rem] bg-white/70 px-5 py-3 text-sm text-midnight ring-1 ring-midnight/5">
          {free
            ? <>Publishing uses <strong>1 complimentary card</strong>. You have {free} left this month.</>
            : none
            ? "You've used all your cards for this month, so this card can't be published yet."
            : <>You have <strong>{member.cards}</strong> {member.cards === 1 ? "card" : "cards"} left this month. Publishing uses 1.</>}
          {" "}
          <Link href="/account/wallet" className="font-semibold underline underline-offset-4">View wallet</Link>
        </p>
      )}
      {member.state === "guest" && (
        <p className="rounded-[1.5rem] bg-[linear-gradient(135deg,#f7e6ef,#e9defb)] px-5 py-3 text-sm text-midnight ring-1 ring-midnight/5">
          Sign in to publish and get your sharing link and QR code. Previewing is free; nothing is published until you confirm after sign-in.
        </p>
      )}
      <div className="mt-6 flex flex-col items-center justify-center gap-3 sm:flex-row">
        <Button variant="secondary" onClick={onEdit} disabled={busy}>Edit</Button>
        {member.state === "member" ? (
          <Button onClick={onPublish} disabled={busy || none}>{busy ? "Publishing…" : none ? "No cards left this month" : "Publish & get link"}</Button>
        ) : member.state === "guest" ? (
          <Button onClick={onSignIn}>Sign in to publish</Button>
        ) : (
          <Button disabled>Checking your account…</Button>
        )}
      </div>
    </div>
  );
}

function PremiumChoice({ tkey, selected, focusable = selected, onChoose, member, badge }: { tkey: PremiumTemplateKey; selected: boolean; focusable?: boolean; onChoose: () => void; member: Member; badge?: string }) {
  const t = premiumTemplates[tkey];
  const note =
    member.state === "member"
      ? freeCards(member) ? "" : member.premium > 0 ? `You have ${member.premium} premium credit${member.premium === 1 ? "" : "s"}.` : member.passes > 0 ? `You have ${member.passes} premium pass${member.passes === 1 ? "" : "es"}.` : "You have no premium credits left. You can still preview it."
      : member.state === "guest" ? "Sign in to publish. Previewing is free." : "Sign in to publish. Previewing is free.";
  return (
    <button type="button" role="radio" aria-checked={selected} tabIndex={focusable ? 0 : -1} data-key={tkey} onClick={onChoose}
      className={`group relative overflow-hidden rounded-[1.5rem] bg-[linear-gradient(135deg,#3a2556,#2a1b3d_60%,#22152f)] text-left text-ivory shadow-lift ring-2 transition sm:col-span-2 lg:col-span-3 ${selected ? "ring-gold" : "ring-transparent hover:ring-white/30"}`}>
      <div aria-hidden className="pointer-events-none absolute -right-10 -top-16 size-56 rounded-full bg-lavender/30 blur-3xl" />
      <div aria-hidden className="pointer-events-none absolute -bottom-20 left-10 size-48 rounded-full bg-rose/25 blur-3xl" />
      <div className="relative flex flex-col items-center gap-5 p-6 sm:flex-row sm:p-8">
        <div className="relative size-36 shrink-0 sm:size-40"><Image src="/art/lumi/lumi-awake.webp" alt="" fill sizes="160px" className="object-contain drop-shadow-[0_10px_24px_rgba(244,195,113,0.45)]" /></div>
        <div className="text-center sm:text-left">
          <p className="inline-flex items-center gap-2 rounded-full bg-gold/20 px-3 py-1 text-xs font-semibold uppercase tracking-[0.2em] text-gold ring-1 ring-gold/40"><span aria-hidden>★</span> Premium · {t.occasion}{badge ? ` · ${badge}` : ""}</p>
          <p className="mt-3 font-display text-3xl">{t.title}</p>
          <p className="mt-2 max-w-md text-ivory/85">{t.description}</p>
          <p className="mt-3 text-sm text-ivory/75">{freeCards(member) ? <>Publishing uses 1 complimentary card. You have {freeCards(member)} left this month.</> : <>Publishing uses 1 card and 1 premium credit. {note}</>}</p>
        </div>
      </div>
    </button>
  );
}

function PremiumPublish({ member, paidForThisCard, buy, busy, confirming, recipient, onEdit, onAsk, onCancel, onPublish, onSignIn }: { member: Member; paidForThisCard: boolean; buy: React.ReactNode; busy: boolean; confirming: boolean; recipient: string; onEdit: () => void; onAsk: () => void; onCancel: () => void; onPublish: () => void; onSignIn: () => void }) {
  const source = member.state === "member" ? premiumPublishSource(member, paidForThisCard) : null;
  const none = source === "none";
  const free = freeCards(member);
  const uses = source === "complimentary" ? "1 complimentary card" : source === "allowance" ? "1 card and 1 premium credit" : "1 premium pass";
  return (
    <div id="premium-publish" className="mx-auto mt-8 max-w-md">
      <div className="rounded-[1.5rem] bg-[linear-gradient(135deg,#f7e6ef,#e9defb)] p-5 text-left ring-1 ring-midnight/5">
        <p className="text-xs font-semibold uppercase tracking-[0.2em]" style={{ color: ink }}>Premium card</p>
        {member.state === "member" ? (
          <p className="mt-2 text-midnight">
            {source === "complimentary" ? <>Publishing uses <strong>1 complimentary card</strong>. You&rsquo;ll have {free - 1} left this month.</>
              : source === "this-card-pass" ? <>Publishing uses the <strong>premium pass you bought for this card</strong>.</>
              : source === "pass" ? <>Publishing uses <strong>1 premium pass</strong>. You&rsquo;ll have {member.passes - 1} premium pass{member.passes - 1 === 1 ? "" : "es"} left.</>
              : source === "allowance" ? <>Publishing uses <strong>1 card</strong> and <strong>1 premium credit</strong>. You&rsquo;ll have {member.premium - 1} premium credit{member.premium - 1 === 1 ? "" : "s"} and {member.cards - 1} card{member.cards - 1 === 1 ? "" : "s"} left this month.</>
              : member.premium < 1 ? "You have no premium credits or passes left, so this card can't be published yet. Your preview is free." : "You've used all your cards for this month, so this card can't be published with a premium credit. Your preview is free."}
          </p>
        ) : (
          <p className="mt-2 text-midnight">Sign in to publish this premium card. Publishing uses <strong>1 card</strong> and <strong>1 premium credit</strong>; every new account gets one premium credit as a welcome gift.</p>
        )}
      </div>
      {confirming && (
        <div role="alertdialog" aria-labelledby="pc-title" className="mt-4 rounded-[1.5rem] bg-white p-5 text-left shadow-soft ring-2 ring-lavender">
          <p id="pc-title" className="font-semibold">Publish Lumi&rsquo;s Wish for {recipient}?</p>
          <p className="mt-1 text-sm text-ink-soft">This uses {uses} and can&rsquo;t be undone.</p>
          <div className="mt-4 flex flex-wrap gap-3">
            <Button onClick={onPublish} disabled={busy}>{busy ? "Publishing…" : "Confirm and publish"}</Button>
            <Button variant="ghost" onClick={onCancel} disabled={busy}>Not yet</Button>
          </div>
        </div>
      )}
      {!confirming && (
        <div className="mt-6 flex flex-col items-center justify-center gap-3 sm:flex-row">
          <Button variant="secondary" onClick={onEdit} disabled={busy}>Edit</Button>
          {member.state === "member" ? (
            none ? (buy ?? <Button disabled>No premium credit available</Button>) : <Button onClick={onAsk} disabled={busy}>{source === "complimentary" ? "Publish with 1 complimentary card" : source === "allowance" ? "Publish with 1 premium credit" : "Publish with 1 premium pass"}</Button>
          ) : (
            <Button onClick={onSignIn}>Sign in to publish</Button>
          )}
        </div>
      )}
    </div>
  );
}

function DeliveryChoice({ mode, onChange }: { mode: "now" | "later"; onChange: (m: "now" | "later") => void }) {
  const opt = (m: "now" | "later", label: string) => (
    <button type="button" role="radio" aria-checked={mode === m} onClick={() => onChange(m)}
      className={`rounded-full px-5 py-2.5 text-sm font-semibold transition ${mode === m ? "bg-midnight text-ivory shadow-soft" : "text-midnight/80 hover:bg-white"}`}>{label}</button>
  );
  return (
    <div role="radiogroup" aria-label="When to send" className="mx-auto mt-8 flex w-fit gap-1 rounded-full bg-white/70 p-1 ring-1 ring-midnight/10">
      {opt("now", "Send now")}
      {opt("later", "Schedule for later")}
    </div>
  );
}

/** The optional personal photo (premium cinematic card). Uploaded as soon as it is chosen, so the preview matches what will be published. */
type PhotoState = { status: "idle" | "uploading" | "ready" | "error"; error: string | null; mediaId: string | null; preview: { kind: "image"; src: string; width: number; height: number } | null };
const PHOTO_IDLE: PhotoState = { status: "idle", error: null, mediaId: null, preview: null };
const PHOTO_TYPES = ["image/jpeg", "image/png", "image/webp"];

function usePhoto(signedIn: boolean) {
  const [state, setState] = useState<PhotoState>(PHOTO_IDLE);
  const mediaRef = useRef<string | null>(null);
  const urlRef = useRef<string | null>(null);

  const clear = useCallback(() => {
    if (urlRef.current) { URL.revokeObjectURL(urlRef.current); urlRef.current = null; }
    const id = mediaRef.current;
    mediaRef.current = null;
    if (id) void fetch(`/api/media/${id}`, { method: "DELETE", credentials: "same-origin" }).catch(() => {}); // an unclaimed upload is also purged server-side after 24 h
  }, []);
  const remove = useCallback(() => { clear(); setState(PHOTO_IDLE); }, [clear]);
  useEffect(() => () => { if (urlRef.current) URL.revokeObjectURL(urlRef.current); }, []);

  /** Re-attach a photo the owner already uploaded (e.g. after OTP sign-in restored a draft). Does not DELETE the previous id. */
  const restore = useCallback((mediaId: string) => {
    if (urlRef.current) { URL.revokeObjectURL(urlRef.current); urlRef.current = null; }
    mediaRef.current = mediaId;
    const src = `/api/media/${mediaId}`;
    setState({ status: "ready", error: null, mediaId, preview: { kind: "image", src, width: 1, height: 1 } });
    const i = new window.Image();
    i.onload = () => setState((s) => (s.mediaId === mediaId && s.preview ? { ...s, preview: { ...s.preview, width: i.naturalWidth, height: i.naturalHeight } } : s));
    i.src = src;
  }, []);

  const choose = useCallback(async (file: File) => {
    if (!signedIn) return;
    if (!PHOTO_TYPES.includes(file.type)) { setState((s) => ({ ...s, status: "error", error: "Use a JPEG, PNG or WebP photo." })); return; }
    if (file.size > 8 * 1024 * 1024) { setState((s) => ({ ...s, status: "error", error: "That photo is too large. Choose one under 8 MB." })); return; }
    clear();
    const url = URL.createObjectURL(file);
    urlRef.current = url;
    setState({ status: "uploading", error: null, mediaId: null, preview: null });
    try {
      const dims = await new Promise<{ w: number; h: number }>((res, rej) => { const i = new window.Image(); i.onload = () => res({ w: i.naturalWidth, h: i.naturalHeight }); i.onerror = () => rej(new Error("decode")); i.src = url; });
      const r = await fetch("/api/media", { method: "POST", credentials: "same-origin", headers: { "Content-Type": file.type }, body: file });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(typeof j.error === "string" ? j.error : "We couldn't add that photo.");
      mediaRef.current = j.id;
      setState({ status: "ready", error: null, mediaId: j.id, preview: { kind: "image", src: url, width: dims.w, height: dims.h } });
    } catch (e) {
      if (urlRef.current === url) { URL.revokeObjectURL(url); urlRef.current = null; }
      setState({ ...PHOTO_IDLE, status: "error", error: e instanceof Error && e.message !== "decode" ? e.message : "We couldn't read that photo. Try a different one." });
    }
  }, [signedIn, clear]);

  return { ...state, choose, remove, restore };
}

function PhotoField({ photo, member, sharePreviews, onSignIn }: { photo: ReturnType<typeof usePhoto>; member: Member; sharePreviews: boolean; onSignIn: () => void }) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <div className="rounded-[1.5rem] bg-[linear-gradient(135deg,#f7e6ef,#e9defb)] p-5 ring-1 ring-midnight/5">
      <p className="text-xs font-semibold uppercase tracking-[0.2em]" style={{ color: ink }}>Add a photo (optional)</p>
      <p className="mt-2 text-sm text-midnight">It floats beside Lumi in a golden frame. Your photo stays private until the card is published, and {sharePreviews ? "appears in your link\u2019s preview only if you choose that" : "is never shared anywhere else"}.</p>
      {member.state !== "member" ? (
        <p className="mt-3 text-sm text-midnight">{member.state === "unknown" ? "Checking your account…" : <>Sign in to add a photo. <button type="button" onClick={onSignIn} className="font-semibold underline underline-offset-4">Sign in</button></>}</p>
      ) : (
        <div className="mt-4 flex flex-wrap items-center gap-4">
          {photo.preview && <span className="relative block size-20 overflow-hidden rounded-xl ring-2 ring-white shadow-soft"><span className="absolute inset-0 bg-cover bg-center" style={{ backgroundImage: `url(${photo.preview.src})` }} role="img" aria-label="Your chosen photo" /></span>}
          <input ref={input} id="photo-input" type="file" accept="image/jpeg,image/png,image/webp" className="sr-only" onChange={(e) => { const f = e.target.files?.[0]; if (f) void photo.choose(f); e.target.value = ""; }} />
          <label htmlFor="photo-input" className="inline-flex min-h-[44px] cursor-pointer items-center rounded-full bg-midnight px-5 text-sm font-semibold text-ivory shadow-soft focus-within:outline focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-[#6c4fb5]">{photo.preview ? "Choose a different photo" : "Choose a photo"}</label>
          {photo.preview && <button type="button" onClick={photo.remove} className="min-h-[44px] rounded-full px-4 text-sm font-semibold text-midnight underline underline-offset-4">Remove</button>}
          <p role="status" aria-live="polite" className="basis-full text-sm text-midnight">{photo.status === "uploading" ? "Adding your photo…" : photo.status === "ready" ? "Photo added." : ""}</p>
          {photo.error && <p role="alert" className="basis-full text-sm font-medium text-[#8a1c3d]">{photo.error}</p>}
        </div>
      )}
    </div>
  );
}
