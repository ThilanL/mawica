"use client";

import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/Button";
import { LIMITS } from "@/modules/cards/schema";
import { HOLO_CONSENT } from "@/modules/holowish/consent";
import { HOLOWISH_ENTITLEMENT_MESSAGE } from "@/modules/holowish/copy";
import { holowishTemplates, isOfferedHoloWishKey, type HoloWishTemplateKey } from "@/modules/templates/registry";
import { failureMessage, GROUP_GUIDANCE, precheck, PROCESSING_ORDER, RECORDING_TIPS, requirementsText, STAGE_LABEL } from "./messages";
import { useHoloUpload, type HoloPhase } from "./useHoloUpload";

export const HOLO_DRAFT_KEY = "mawica.holowish.draft";
type Fields = { recipientName: string; senderName: string; message: string };
export type HoloDraft = { templateKey: HoloWishTemplateKey; fields: Fields; mediaId?: string };
/** `holowish` (HW7): display hint from the server's wallet summary that an entitlement HoloWish accepts is available. The server decides. */
type MemberHint = { state: "unknown" } | { state: "guest" } | { state: "member"; cards: number; premium: number; passes: number; holowish?: boolean; complimentary?: number; complimentaryHoloWish?: boolean };
type Step = "details" | "preview";

/** Reads the HoloWish draft of this tab (sessionStorage), validated. The server re-authorises any media id it names. */
export function readHoloDraft(): HoloDraft | null {
  try {
    const raw = window.sessionStorage.getItem(HOLO_DRAFT_KEY);
    if (!raw) return null;
    const d = JSON.parse(raw) as Partial<HoloDraft>;
    if (!d.templateKey || !Object.hasOwn(holowishTemplates, d.templateKey) || !isOfferedHoloWishKey(d.templateKey) || !d.fields) return null; // HW7: no retired Standard drafts
    const f = d.fields;
    if ([f.recipientName, f.senderName, f.message].some((v) => typeof v !== "string")) return null;
    const mediaId = typeof d.mediaId === "string" && /^[0-9a-f-]{36}$/i.test(d.mediaId) ? d.mediaId : undefined;
    return { templateKey: d.templateKey, fields: { recipientName: f.recipientName.slice(0, LIMITS.name), senderName: f.senderName.slice(0, LIMITS.name), message: f.message.slice(0, LIMITS.message) }, mediaId };
  } catch { return null; }
}
const writeDraft = (d: HoloDraft | null) => {
  try { if (d) window.sessionStorage.setItem(HOLO_DRAFT_KEY, JSON.stringify(d)); else window.sessionStorage.removeItem(HOLO_DRAFT_KEY); } catch { /* convenience only */ }
};

const inputCls = "mt-2 block w-full rounded-2xl border border-midnight/25 bg-white px-4 py-3 text-base text-midnight shadow-sm placeholder:text-midnight/45";
const ink = "#6c4fb5";

/**
 * HoloWish inside the existing card creator (HW4-B5): details (names, message, video, consent, upload and processing) -> preview of the
 * VERIFIED result -> publish through the existing /api/cards wallet transaction -> the existing share link and QR code (onPublished).
 */
export function HoloWishCreator({ templateKey, member, initial, onExit, onPublished, onSignIn, buy = null, pilot = null }: {
  /** Private production pilot (temporary): no payment or credit is used; `left` is today's remaining cards. */
  pilot?: { left: number | null } | null;
  templateKey: HoloWishTemplateKey;
  /** HW7: the EXISTING Premium pass purchase (or the paused note), supplied by the wizard only when its release gates allow it. */
  buy?: React.ReactNode;
  member: MemberHint;
  initial?: HoloDraft | null;
  onExit: () => void;
  onPublished: (p: { slug: string; url: string; premiumRemaining?: number }, recipient: string) => void;
  onSignIn: () => void;
}) {
  const t = holowishTemplates[templateKey];
  const premium = t.tier === "PREMIUM";
  /** Complimentary cards that cover HoloWish (0 for everyone without that allowance). Display only: the server decides. */
  const free = member.state === "member" && member.complimentaryHoloWish ? member.complimentary ?? 0 : 0;
  const [step, setStep] = useState<Step>("details");
  const [fields, setFields] = useState<Fields>(initial?.fields ?? { recipientName: "", senderName: "", message: t.defaultMessage });
  const [mediaId, setMediaId] = useState<string | null>(initial?.mediaId ?? null);
  const [consent, setConsent] = useState(!!initial?.mediaId);
  const [errors, setErrors] = useState<Partial<Record<keyof Fields | "video" | "form", string>>>({});
  const [busy, setBusy] = useState(false);
  const [needsEntitlement, setNeedsEntitlement] = useState(false);
  const idemKey = useRef<string | null>(null);
  const honeypot = useRef<HTMLInputElement>(null);
  const upload = useHoloUpload(t.mediaTier, setMediaId);
  const { phase } = upload;

  // Keep this tab's draft current, so an interrupted session (refresh, sign-in, closed tab restored) can resume.
  useEffect(() => { writeDraft({ templateKey, fields, ...(mediaId ? { mediaId } : {}) }); }, [templateKey, fields, mediaId]);
  // Resume an upload from an interrupted session once (the server decides whether it is still this account's and unattached).
  const restored = useRef(false);
  useEffect(() => {
    if (restored.current || !initial?.mediaId || member.state !== "member") return;
    restored.current = true;
    void upload.restore(initial.mediaId);
  }, [initial?.mediaId, member.state, upload]);

  const set = (k: keyof Fields) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setFields((f) => ({ ...f, [k]: e.target.value }));

  function validate() {
    const e: typeof errors = {};
    if (!fields.recipientName.trim()) e.recipientName = "Enter the recipient's name";
    if (!fields.senderName.trim()) e.senderName = "Enter your name";
    if (!fields.message.trim()) e.message = "Write a message";
    if (phase.k !== "ready") e.video = phase.k === "idle" ? "Add your video" : "Wait until your video is ready to preview";
    return e;
  }

  function toPreview(ev: React.FormEvent) {
    ev.preventDefault();
    const e = validate();
    setErrors(e);
    idemKey.current = null; // content may have changed: a new publish attempt gets a new key
    if (Object.keys(e).length === 0) setStep("preview");
  }

  async function publish() {
    if (busy || phase.k !== "ready") return; // duplicate clicks: one request at a time, and the key below makes retries safe
    setBusy(true);
    setErrors({});
    setNeedsEntitlement(false);
    idemKey.current ??= crypto.randomUUID();
    try {
      const res = await fetch("/api/cards", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": idemKey.current },
        body: JSON.stringify({ templateKey, ...fields, musicTrackId: "none", mediaId: phase.mediaId, website: honeypot.current?.value ?? "" }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.status === 201 || res.status === 200) {
        idemKey.current = null;
        writeDraft(null);
        onPublished({ slug: data.slug, url: data.url, premiumRemaining: typeof data.premiumRemaining === "number" ? data.premiumRemaining : undefined }, fields.recipientName);
      } else if (res.status === 401) {
        onSignIn();
      } else if (res.status === 400 && data.errors) {
        setErrors(data.errors.templateKey ? { form: "HoloWish isn't available right now. Nothing was charged." } : data.errors);
        if (!data.errors.templateKey) setStep("details");
      } else if (res.status === 402 && data.code === "HOLOWISH_PREMIUM_REQUIRED") {
        setNeedsEntitlement(true);
        setErrors({ form: `${HOLOWISH_ENTITLEMENT_MESSAGE} This card wasn't published and nothing was used.` });
      } else if (res.status === 402) {
        setErrors({ form: data.code === "INSUFFICIENT_PREMIUM_CREDITS" ? "You don't have a premium credit available, so this card wasn't published and nothing was used." : "You've used all your cards for this month, so this card wasn't published." });
      } else if (res.status === 409) {
        setErrors({ form: `${data.error ?? "Your video is no longer available."} Nothing was charged.` });
      } else if (res.status === 422) {
        idemKey.current = null;
        setErrors({ form: "That card changed since you tried to publish it. Please press Publish again." });
      } else if (res.status === 429) {
        setErrors({ form: data.code === "HOLOWISH_PILOT_LIMIT" ? data.error : "You've made a lot of cards. Please try again later." });
      } else {
        setErrors({ form: "Something went wrong and nothing was charged. Please try again." });
      }
    } catch {
      setErrors({ form: "Could not reach the server. Check your connection and try again: pressing Publish again is safe." });
    } finally {
      setBusy(false);
    }
  }

  const errorList = Object.values(errors).filter(Boolean);

  return (
    <div className="mx-auto max-w-xl px-5 py-10 sm:px-8 lg:py-16">
      <p className="text-center text-xs font-semibold uppercase tracking-[0.25em]" style={{ color: ink }}><span aria-hidden>★</span> {t.title} · {pilot ? "Private pilot" : "Premium · Local test"}</p>
      {errorList.length > 0 && (
        <div role="alert" className="mx-auto mt-6 rounded-2xl border border-[#a3254f]/30 bg-[#fdecf1] px-5 py-4 text-[#7a1738]">
          <ul className="list-inside list-disc">{errorList.map((m) => <li key={m}>{m}</li>)}</ul>
        </div>
      )}

      {step === "details" && (
        <form onSubmit={toPreview} noValidate aria-labelledby="holo-h">
          <h1 id="holo-h" className="mt-3 text-center font-display text-4xl sm:text-5xl">Make your HoloWish</h1>
          <p className="mx-auto mt-4 max-w-md rounded-2xl bg-[linear-gradient(135deg,#f7e6ef,#e9defb)] px-4 py-3 text-center text-sm text-midnight">
            {free > 0 && !pilot ? <>Publishing uses <strong>1 complimentary card</strong>. You have {free} left this month. A video that can&rsquo;t be used never costs anything.</> : pilot ? <>Private pilot: publishing is free for your account and uses {free > 0 ? <>1 of your {free} complimentary cards left this month</> : "no credits or passes"}.{pilot.left !== null && <> You can publish {pilot.left} more today.</>} Only you can open the finished card for now.</> : <>HoloWish is Premium. Publishing uses 1 card and 1 Premium credit from a paid membership, or 1 Premium pass. The free welcome credit can&rsquo;t be used for HoloWish. A video that can&rsquo;t be used never costs anything.</>}
          </p>
          <div className="mt-8 space-y-6">
            <TextField id="hw-to" label="Recipient's name" value={fields.recipientName} onChange={set("recipientName")} max={LIMITS.name} error={errors.recipientName} placeholder="Ava" />
            <TextField id="hw-from" label="Your name" value={fields.senderName} onChange={set("senderName")} max={LIMITS.name} error={errors.senderName} placeholder="Sam" />
            <div>
              <label htmlFor="hw-msg" className="text-sm font-semibold">Your message</label>
              <textarea id="hw-msg" value={fields.message} onChange={set("message")} maxLength={LIMITS.message} rows={4} className={inputCls} aria-invalid={!!errors.message} />
              <p className="mt-1.5 flex justify-between text-sm"><span className="text-[#a3254f]">{errors.message}</span><span className="text-ink-soft">{fields.message.length}/{LIMITS.message}</span></p>
            </div>
            <VideoSection tier={t.mediaTier} member={member} consent={consent} setConsent={setConsent} upload={upload} error={errors.video} onSignIn={onSignIn} buy={buy} />
            <div aria-hidden className="absolute -left-[9999px]"><label>Website<input ref={honeypot} tabIndex={-1} autoComplete="off" name="website" /></label></div>
          </div>
          <div className="mt-10 flex justify-between gap-3">
            <Button variant="ghost" onClick={() => { if (phase.k === "idle") writeDraft(null); onExit(); }}>Back</Button>
            <Button type="submit" disabled={phase.k !== "ready"}>Preview card</Button>
          </div>
        </form>
      )}

      {step === "preview" && phase.k === "ready" && (
        <section aria-labelledby="holo-prev" className="text-center">
          <h1 id="holo-prev" className="mt-3 font-display text-4xl sm:text-5xl">Preview your HoloWish</h1>
          <p className="mt-3 text-ink-soft">Your verified video on the Mawica backdrop. {fields.recipientName} will see you as a hologram-style projection above the illuminated Mawica HoloDock, with this version as the simple view.</p>
          <div className="mx-auto mt-8 overflow-hidden rounded-[2rem] bg-black shadow-lift ring-8 ring-midnight" style={{ aspectRatio: `${phase.preview.width} / ${phase.preview.height}`, maxHeight: "70dvh", maxWidth: "min(100%, 24rem)" }}>
            <video className="h-full w-full object-contain" controls playsInline preload="metadata" poster={phase.preview.poster} src={phase.preview.flat} />
          </div>
          <div className="mx-auto mt-6 max-w-md rounded-[1.5rem] bg-white/80 p-5 text-left ring-1 ring-midnight/10">
            <p className="text-sm text-ink-soft">To {fields.recipientName}, from {fields.senderName}</p>
            <p className="mt-2 whitespace-pre-line text-midnight">{fields.message}</p>
          </div>
          <div className="mx-auto mt-6 max-w-md">
            {member.state === "member" ? (
              <>
                {free > 0 ? <p className="text-sm text-ink-soft">{pilot ? "Private pilot: nothing is charged. " : ""}Publishing uses <strong>1 complimentary card</strong>.</p> : pilot ? <p className="text-sm text-ink-soft">Private pilot: nothing is charged and no credit is used.</p> : <p className="text-sm text-ink-soft">Publishing uses <strong>1 card</strong>{premium && <> and <strong>1 paid Premium membership credit</strong>, or <strong>1 Premium pass</strong></>}. {premium ? "The free welcome credit isn't used for HoloWish." : null}</p>}
                {needsEntitlement && buy && <div className="mt-4 flex justify-center">{buy}</div>}
                <div className="mt-4 flex flex-wrap justify-center gap-3">
                  <Button variant="secondary" onClick={() => setStep("details")} disabled={busy}>Edit</Button>
                  <Button onClick={publish} disabled={busy} aria-busy={busy}>{busy ? "Publishing…" : "Publish and get link"}</Button>
                </div>
              </>
            ) : (
              <Button onClick={onSignIn}>Sign in to publish</Button>
            )}
          </div>
        </section>
      )}
    </div>
  );
}

function TextField({ id, label, value, onChange, max, error, placeholder }: { id: string; label: string; value: string; onChange: (e: React.ChangeEvent<HTMLInputElement>) => void; max: number; error?: string; placeholder: string }) {
  return (
    <div>
      <label htmlFor={id} className="text-sm font-semibold">{label}</label>
      <input id={id} value={value} onChange={onChange} maxLength={max} autoComplete="off" placeholder={placeholder} className={inputCls} aria-invalid={!!error} />
      <p className="mt-1.5 flex justify-between text-sm"><span className="text-[#a3254f]">{error}</span><span className="text-ink-soft">{value.length}/{max}</span></p>
    </div>
  );
}

/** Reads the clip length the browser can see (advisory only; null when it can't decode the file, e.g. some HEVC files). */
function readDuration(file: File): Promise<number | null> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const v = document.createElement("video");
    const done = (d: number | null) => { URL.revokeObjectURL(url); resolve(d); };
    const timer = setTimeout(() => done(null), 4000);
    v.preload = "metadata";
    v.onloadedmetadata = () => { clearTimeout(timer); done(Number.isFinite(v.duration) ? v.duration : null); };
    v.onerror = () => { clearTimeout(timer); done(null); };
    v.src = url;
  });
}

function VideoSection({ tier, member, consent, setConsent, upload, error, onSignIn, buy }: {
  tier: "STANDARD" | "PREMIUM"; member: MemberHint; consent: boolean; setConsent: (v: boolean) => void; upload: ReturnType<typeof useHoloUpload>; error?: string; onSignIn: () => void; buy: React.ReactNode;
}) {
  const { phase } = upload;
  const [pickError, setPickError] = useState<string | null>(null);
  const [drag, setDrag] = useState(false);
  const input = useRef<HTMLInputElement>(null);

  async function choose(file: File | undefined) {
    setPickError(null);
    if (!file) return;
    if (!consent) { setPickError("Please confirm the statement above first."); return; }
    const r = precheck(file, tier, await readDuration(file));
    if (!r.ok) { setPickError(r.message); return; }
    if (phase.k === "interrupted") await upload.resumeWith(file, r.contentType);
    else await upload.start(file, r.contentType);
  }

  if (member.state !== "member") {
    return (
      <div className="rounded-[1.5rem] bg-white/80 p-5 ring-1 ring-midnight/10">
        <p className="text-sm font-semibold">Your video</p>
        <p className="mt-2 text-sm text-ink-soft">{member.state === "unknown" ? "Checking your account…" : "Videos are private to your account until you publish, so adding one needs you to sign in. Your card is kept in this tab."}</p>
        {member.state === "guest" && <div className="mt-4"><Button onClick={onSignIn}>Sign in to add your video</Button></div>}
      </div>
    );
  }

  // HW7: without an eligible entitlement nothing is uploaded or processed on the server. The clip can still be previewed on this
  // device for free (it never leaves the browser), and the existing Premium pass purchase is offered when its gates allow it.
  // An upload that already exists (restored draft) keeps going: the server decides at publication.
  if (member.holowish === false && phase.k === "idle") return <NotEligible tier={tier} buy={buy} />;

  const canPick = phase.k === "idle" || phase.k === "failed" || (phase.k === "interrupted" && !upload.hasFile());
  return (
    <fieldset className="rounded-[1.5rem] bg-white/80 p-5 ring-1 ring-midnight/10">
      <legend className="sr-only">Your wishing video</legend>
      <p className="text-sm font-semibold">Your wishing video</p>
      <p className="mt-1 text-sm text-ink-soft">{requirementsText(tier)}</p>
      <ul className="mt-3 list-inside list-disc space-y-1 text-sm text-ink-soft">{RECORDING_TIPS.map((tip) => <li key={tip}>{tip}</li>)}</ul>
      <p className="mt-3 text-sm text-ink-soft">{GROUP_GUIDANCE}</p>

      <label className="mt-4 flex items-start gap-3 rounded-2xl bg-ivory px-4 py-3 text-sm text-midnight">
        <input type="checkbox" className="mt-1 size-4 shrink-0" checked={consent} disabled={phase.k !== "idle" && phase.k !== "failed"} onChange={(e) => setConsent(e.target.checked)} />
        <span>{HOLO_CONSENT.text}</span>
      </label>

      {canPick && (
        <div
          onDragOver={(e) => { e.preventDefault(); setDrag(true); }}
          onDragLeave={() => setDrag(false)}
          onDrop={(e) => { e.preventDefault(); setDrag(false); void choose(e.dataTransfer.files?.[0]); }}
          className={`mt-4 rounded-2xl border-2 border-dashed px-4 py-8 text-center transition ${drag ? "border-lavender bg-lavender/10" : "border-midnight/20"} ${consent ? "" : "opacity-60"}`}
        >
          <p className="text-midnight">{phase.k === "interrupted" ? "Choose the same video again to continue uploading" : "Drag your video here, or"}</p>
          <div className="mt-3"><Button variant="secondary" size="md" onClick={() => input.current?.click()} disabled={!consent}>Choose a video</Button></div>
          <input ref={input} type="file" accept="video/mp4,video/quicktime,video/webm,.mp4,.mov,.webm" className="sr-only" tabIndex={-1} onChange={(e) => { void choose(e.target.files?.[0]); e.target.value = ""; }} />
        </div>
      )}
      {pickError && <p role="alert" className="mt-3 text-sm text-[#a3254f]">{pickError}</p>}
      {error && !pickError && <p className="mt-3 text-sm text-[#a3254f]">{error}</p>}
      <Progress phase={phase} tier={tier} onCancel={upload.cancel} onRetry={upload.retry} canRetry={upload.hasFile()} />
    </fieldset>
  );
}

/** HW7: the required explanation, the existing purchase (if offered) and a free, browser-only clip preview (no upload, no processing). */
function NotEligible({ tier, buy }: { tier: "STANDARD" | "PREMIUM"; buy: React.ReactNode }) {
  const [local, setLocal] = useState<{ url: string; note: string | null } | null>(null);
  const [pickError, setPickError] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => () => { if (local) URL.revokeObjectURL(local.url); }, [local]);

  async function preview(file: File | undefined) {
    setPickError(null);
    if (!file) return;
    const r = precheck(file, tier, await readDuration(file));
    if (!r.ok) { setPickError(r.message); return; }
    setLocal({ url: URL.createObjectURL(file), note: null });
  }

  return (
    <div className="rounded-[1.5rem] bg-white/80 p-5 ring-1 ring-midnight/10" data-holowish-entitlement="required">
      <p className="text-sm font-semibold">Your wishing video</p>
      <p role="status" className="mt-2 rounded-2xl bg-[linear-gradient(135deg,#f7e6ef,#e9defb)] px-4 py-3 text-sm text-midnight">{HOLOWISH_ENTITLEMENT_MESSAGE}</p>
      {buy && <div className="mt-4">{buy}</div>}
      <p className="mt-5 text-sm text-ink-soft">{requirementsText(tier)} You can preview your clip on this device for free: it isn&rsquo;t uploaded.</p>
      <div className="mt-3"><Button variant="secondary" size="md" onClick={() => input.current?.click()}>Preview a clip on this device</Button></div>
      <input ref={input} type="file" accept="video/mp4,video/quicktime,video/webm,.mp4,.mov,.webm" className="sr-only" tabIndex={-1} onChange={(e) => { void preview(e.target.files?.[0]); e.target.value = ""; }} />
      {pickError && <p role="alert" className="mt-3 text-sm text-[#a3254f]">{pickError}</p>}
      {local && <video className="mt-4 w-full rounded-2xl bg-black" controls playsInline src={local.url} />}
    </div>
  );
}

function Progress({ phase, tier, onCancel, onRetry, canRetry }: { phase: HoloPhase; tier: "STANDARD" | "PREMIUM"; onCancel: () => void; onRetry: () => void; canRetry: boolean }) {
  if (phase.k === "idle") return null;
  if (phase.k === "cancelling") return <p role="status" className="mt-4 text-sm text-ink-soft">Removing your video…</p>;
  if (phase.k === "uploading") {
    const pct = phase.total ? Math.floor((phase.sent / phase.total) * 100) : 0;
    return (
      <div className="mt-4">
        <p role="status" className="text-sm text-midnight">{STAGE_LABEL.uploading}: {pct}%</p>
        <progress className="mt-2 h-2 w-full" max={phase.total} value={phase.sent} aria-label="Upload progress" />
        <div className="mt-3"><Button variant="ghost" size="md" onClick={onCancel}>Cancel upload</Button></div>
      </div>
    );
  }
  if (phase.k === "interrupted") {
    return (
      <div className="mt-4 rounded-2xl bg-[#fff7e6] px-4 py-3 text-sm text-midnight">
        <p role="alert">{phase.message} Your progress is saved.</p>
        <div className="mt-3 flex gap-3">{canRetry && <Button size="md" onClick={onRetry}>Continue upload</Button>}<Button variant="ghost" size="md" onClick={onCancel}>Remove video</Button></div>
      </div>
    );
  }
  if (phase.k === "processing") {
    const at = PROCESSING_ORDER.indexOf(phase.stage);
    return (
      <div className="mt-4">
        <p role="status" aria-live="polite" className="text-sm text-midnight">{STAGE_LABEL[phase.stage]}… This usually takes a minute or two. You can keep editing your message.</p>
        <ol className="mt-3 space-y-1 text-sm">
          {PROCESSING_ORDER.slice(0, -1).map((s, i) => (
            <li key={s} className={i < at ? "text-midnight" : i === at ? "font-semibold text-midnight" : "text-ink-soft"}>
              <span aria-hidden>{i < at ? "✓ " : i === at ? "• " : "○ "}</span>{STAGE_LABEL[s]}<span className="sr-only">{i < at ? " (done)" : i === at ? " (in progress)" : ""}</span>
            </li>
          ))}
        </ol>
        <div className="mt-3"><Button variant="ghost" size="md" onClick={onCancel}>Cancel and remove video</Button></div>
      </div>
    );
  }
  if (phase.k === "ready") {
    return (
      <div className="mt-4 flex items-center gap-4">
        {/* eslint-disable-next-line @next/next/no-img-element -- private, same-origin, authorised per request: not for the image optimiser */}
        <img src={phase.preview.poster} alt="Your video, ready" className="h-24 w-auto rounded-xl bg-black" />
        <div>
          <p role="status" className="text-sm font-semibold text-midnight">{STAGE_LABEL.ready}</p>
          <button type="button" onClick={onCancel} className="mt-1 text-sm text-ink-soft underline underline-offset-4">Use a different video</button>
        </div>
      </div>
    );
  }
  const f = phase.code ? failureMessage(phase.code, tier) : { title: STAGE_LABEL.failed, detail: phase.message ?? "Please upload your video again. Nothing has been charged.", tips: undefined, retrySameFile: true };
  return (
    <div role="alert" className="mt-4 rounded-2xl bg-[#fdecf1] px-4 py-3 text-sm text-[#7a1738]">
      <p className="font-semibold">{f.title}</p>
      <p className="mt-1">{f.detail}</p>
      {f.tips && <ul className="mt-2 list-inside list-disc">{f.tips.map((x) => <li key={x}>{x}</li>)}</ul>}
      <p className="mt-2">Choose another video above. Nothing has been charged.</p>
    </div>
  );
}
