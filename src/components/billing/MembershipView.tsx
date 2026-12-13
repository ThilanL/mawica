"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { Button } from "@/components/ui/Button";
import { PRICE_TAX_NOTE } from "@/components/billing/purchase";
import { clearSubscribeKey, fetchMembership, keepMembership, openBillingPortal, requestChange, startSubscription, withdrawChange, type ChangeBody, type Interval, type MembershipStatus } from "@/components/billing/membership";

/**
 * E3 membership view. Everything it shows comes from the owner-only status API, which changes only on verified Stripe facts; the
 * return from Checkout or the Portal never grants anything here. Prices are display labels passed in by the server page (catalogue).
 */

export type Offer = {
  free: { sends: number; premium: number };
  plus: { sends: number; premium: number; monthly: string; annual: string; annualMonths: number };
};

export const POLL_INTERVAL_MS = 2_000;
export const POLL_LIMIT = 30; // 60 seconds

const box = "rounded-[1.75rem] bg-white/80 p-6 shadow-soft ring-1 ring-midnight/5 backdrop-blur sm:p-8";
const notice = "rounded-2xl p-4 text-sm leading-relaxed";
const day = (iso: string | null) => (iso ? new Intl.DateTimeFormat("en-AU", { day: "numeric", month: "long", year: "numeric" }).format(new Date(iso)) : "the end of your paid period");

/** The headline and notices for a status (pure; exported for text-only tests). */
export function describeMembership(s: MembershipStatus, opts: { cancelled?: boolean } = {}): { plan: string; notices: { tone: "info" | "warn"; text: string }[] } {
  const notices: { tone: "info" | "warn"; text: string }[] = [];
  if (opts.cancelled && !s.subscription) notices.push({ tone: "info", text: "You left checkout before paying. Nothing has changed." });
  if (s.checkout?.status === "EXPIRED" && !s.subscription) notices.push({ tone: "info", text: "That checkout has ended. You can start again whenever you like." });
  const sub = s.subscription;
  if (!sub) return { plan: "Free", notices };
  const plan = `Plus (${sub.interval === "year" ? "annual" : "monthly"})`;
  switch (sub.state) {
    case "PENDING": notices.push({ tone: "info", text: "We're confirming your payment. Plus starts as soon as Stripe confirms it." }); break;
    case "ACTIVE": notices.push({ tone: "info", text: `Renews on ${day(sub.paidThrough)}.` }); break;
    case "CANCEL_SCHEDULED": notices.push({ tone: "warn", text: `Plus ends on ${day(sub.paidThrough)}. After that you're on Free.` }); break;
    case "GRACE": notices.push({ tone: "warn", text: `We couldn't take your last payment. Update your payment method by ${day(sub.graceEndsAt)} to keep Plus.` }); break;
    case "SUSPENDED": notices.push({ tone: "warn", text: "Your Plus benefits are paused because the last payment wasn't completed. Update your payment method to restore them." }); break;
    case "RENEWAL_UNVERIFIED": notices.push({ tone: "info", text: "We're confirming your renewal. Scheduled cards wait until it's confirmed." }); break;
    default: break;
  }
  const c = s.change;
  if (c && c.toPlan === "plus" && c.effectiveMode === "AT_RENEWAL") notices.push({ tone: "info", text: `Switches to ${c.toInterval === "year" ? "annual" : "monthly"} billing at your next renewal on ${day(sub.paidThrough)}.` });
  else if (c && c.toPlan === "plus") notices.push({ tone: "info", text: `Switching to ${c.toInterval === "year" ? "annual" : "monthly"} billing. It changes once Stripe confirms the payment.` });
  else if (c && c.toPlan === "free" && sub.state !== "CANCEL_SCHEDULED") notices.push({ tone: "info", text: "Moving to Free at the end of your paid period. Waiting for Stripe to confirm." });
  return { plan, notices };
}

/**
 * The member has come back from Plus Checkout and Stripe has not confirmed the payment yet: no subscription, a checkout id in the URL,
 * not the cancel return, and the attempt has not ended (P2E CX-6). Exported for text-only tests.
 */
export function awaitingCheckout(s: MembershipStatus, checkoutId: string | null, cancelled: boolean): boolean {
  return !s.subscription && !!checkoutId && !cancelled && s.checkout?.status !== "EXPIRED";
}

/**
 * `purchasesOpen` (P2C, server-computed from the kill switch): when false, nothing that starts a new charge is offered (subscribe,
 * switch to annual). Everything an existing member needs stays (owner decision O-3): status, cancel (move to Free), keep Plus, switch
 * to monthly at renewal, withdraw a change, and the Stripe payment method and invoices. The server enforces the same rule; this only
 * avoids offering a refused action. `initialStatus` renders a known status before the first read (tests; the page never passes it).
 */
export function MembershipView({ offer, checkoutId, cancelled, purchasesOpen = true, initialStatus = null }: { offer: Offer; checkoutId: string | null; cancelled: boolean; purchasesOpen?: boolean; initialStatus?: MembershipStatus | null }) {
  const [status, setStatus] = useState<MembershipStatus | null>(initialStatus);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<null | "free" | "annual">(null);
  const [timedOut, setTimedOut] = useState(false);
  const [round, setRound] = useState(0); // "Check again" starts another polling round

  const load = useCallback(async () => {
    const s = await fetchMembership(checkoutId);
    if (s === null || s === "closed") { setFailed(true); return null; }
    setFailed(false);
    setStatus(s);
    if (s.subscription) clearSubscribeKey();
    return s;
  }, [checkoutId]);

  // After Checkout, poll until the verified webhook has activated (or the attempt ended); otherwise read once.
  useEffect(() => {
    let live = true;
    let tries = 0;
    let timer: number | undefined;
    const tick = async () => {
      tries++;
      const s = await load();
      if (!live) return;
      const waiting = s && (s.subscription?.state === "PENDING" || awaitingCheckout(s, checkoutId, cancelled));
      if (waiting && tries < POLL_LIMIT) timer = window.setTimeout(tick, POLL_INTERVAL_MS);
      else setTimedOut(!!waiting);
    };
    void tick();
    return () => { live = false; if (timer) window.clearTimeout(timer); };
  }, [load, checkoutId, cancelled, round]);

  const act = async (run: () => Promise<string | null>, reload = true) => {
    setBusy(true); setMessage(null);
    const m = await run();
    setMessage(m);
    if (reload && !m) await load();
    setBusy(false);
    setConfirm(null);
  };
  const change = (body: ChangeBody) => act(() => requestChange(body));
  const subscribe = (interval: Interval) => act(() => startSubscription(interval), false);
  const checkAgain = () => { setTimedOut(false); setRound((r) => r + 1); };

  if (failed && !status) return <div className={box}><p role="alert">We couldn&apos;t load your membership. Please reload the page.</p></div>;
  if (!status) return <div className={box}><p aria-live="polite">Checking your membership&hellip;</p></div>;

  const { plan, notices } = describeMembership(status, { cancelled });
  const sub = status.subscription;
  const c = status.change;
  const canChange = sub && sub.state === "ACTIVE" && !c;
  // Mirrors the server: a sent move to Free is undone with "Keep Plus"; a sent immediate switch is already being paid.
  const canWithdraw = c && (!c.submitted || (c.kind !== "TO_FREE" && c.effectiveMode === "AT_RENEWAL"));
  const billingIssue = sub && (sub.state === "GRACE" || sub.state === "SUSPENDED");
  const confirming = awaitingCheckout(status, checkoutId, cancelled) || sub?.state === "PENDING";

  return (
    <div className="space-y-6">
      <section className={box} aria-labelledby="current-plan" aria-busy={busy}>
        <p className="text-sm font-semibold uppercase tracking-[0.18em] text-ink-soft">Current plan</p>
        <h2 id="current-plan" className="mt-1 font-display text-3xl">{plan}</h2>
        <div className="mt-4 space-y-3" aria-live="polite">
          {awaitingCheckout(status, checkoutId, cancelled) && <p className={`${notice} bg-[#f3ebfb] text-midnight`}>Confirming your payment&hellip; Plus starts as soon as Stripe confirms it. Please don&apos;t pay again.</p>}
          {notices.map((n) => <p key={n.text} className={`${notice} ${n.tone === "warn" ? "bg-[#fdecef] text-[#7a1f3d]" : "bg-[#f3ebfb] text-midnight"}`}>{n.text}</p>)}
          {confirming && timedOut && (
            <div className={`${notice} bg-[#f3ebfb] text-midnight`}>
              <p>Stripe hasn&apos;t confirmed this payment yet. Your membership updates here as soon as it does; there&apos;s no need to pay again.</p>
              <div className="mt-3"><Button size="md" variant="secondary" onClick={checkAgain}>Check again</Button></div>
            </div>
          )}
        </div>
        {message && <p role="alert" className={`${notice} mt-4 bg-[#fdecef] text-[#7a1f3d]`}>{message}</p>}
        <div className="mt-6 flex flex-wrap gap-3">
          {sub?.state === "CANCEL_SCHEDULED" && <Button disabled={busy} aria-busy={busy} onClick={() => act(keepMembership)}>Keep Plus</Button>}
          {canWithdraw && <Button variant="secondary" disabled={busy} onClick={() => act(() => withdrawChange(c.id))}>Cancel this change</Button>}
          {sub && sub.state !== "PENDING" && <Button variant={billingIssue ? "primary" : "secondary"} disabled={busy} onClick={() => act(() => openBillingPortal(), false)}>{billingIssue ? "Update payment method" : "Payment method and invoices"}</Button>}
        </div>
        {canChange && (
          <div className="mt-6 border-t border-midnight/10 pt-6">
            <p className="text-sm font-semibold">Change your plan</p>
            <div className="mt-3 flex flex-wrap gap-3">
              {sub.interval === "month"
                ? purchasesOpen && (confirm !== "annual"
                  ? <Button variant="secondary" size="md" disabled={busy} onClick={() => setConfirm("annual")}>Switch to annual ({offer.plus.annual}/year)</Button>
                  : <Button variant="secondary" size="md" disabled={busy} aria-busy={busy} onClick={() => change({ plan: "plus", interval: "year" })}>Confirm: switch to annual and pay today</Button>)
                : <Button variant="secondary" size="md" disabled={busy} onClick={() => change({ plan: "plus", interval: "month" })}>Switch to monthly ({offer.plus.monthly}/month, from your renewal)</Button>}
              {confirm !== "free"
                ? <Button variant="ghost" size="md" disabled={busy} onClick={() => setConfirm("free")}>Cancel Plus (move to Free)</Button>
                : <Button variant="ghost" size="md" disabled={busy} aria-busy={busy} onClick={() => change({ plan: "free" })}>Confirm: move to Free on {day(sub.paidThrough)}</Button>}
              {confirm && <Button variant="ghost" size="md" disabled={busy} onClick={() => setConfirm(null)}>Not now</Button>}
            </div>
            {confirm === "annual" && <p className="mt-3 text-xs text-ink-soft">Annual Plus is {offer.plus.annual} a year. Today you pay {offer.plus.annual} less a credit for the unused part of your current month, and Plus then renews yearly from today. Your plan changes once that payment is confirmed. {PRICE_TAX_NOTE}</p>}
            {confirm === "free" && <p className="mt-3 text-xs text-ink-soft">You keep Plus until {day(sub.paidThrough)}. You won&apos;t be charged again, and you can keep Plus any time before then. Your cards, premium passes and welcome gift stay yours.</p>}
          </div>
        )}
      </section>

      {!sub && !confirming && (
        <section className={box} aria-labelledby="plans">
          <h2 id="plans" className="font-display text-2xl">Plans</h2>
          <div className="mt-4 grid gap-4 sm:grid-cols-2">
            <div className="rounded-2xl bg-[#f3ebfb] p-5">
              <p className="font-semibold">Free</p>
              <p className="mt-2 text-sm">{offer.free.sends} card sends a month{offer.free.premium ? `, ${offer.free.premium} premium` : ""}.</p>
              <p className="mt-2 text-sm text-ink-soft">Your current plan.</p>
            </div>
            <div className="rounded-2xl bg-[linear-gradient(150deg,#3a2556,#2a1b3d)] p-5 text-ivory">
              <p className="font-semibold">Plus</p>
              <p className="mt-2 text-sm">{offer.plus.sends} card sends a month, including {offer.plus.premium} premium. Annual members get the same allowance each month.</p>
              <p className="mt-2 text-sm">{offer.plus.monthly} a month, or {offer.plus.annual} a year (the price of {offer.plus.annualMonths} months).</p>
              {purchasesOpen
                ? <div className="mt-4 flex flex-wrap gap-2">
                    <Button size="md" variant="secondary" disabled={busy} aria-busy={busy} onClick={() => subscribe("month")}>Monthly, {offer.plus.monthly}</Button>
                    <Button size="md" variant="secondary" disabled={busy} aria-busy={busy} onClick={() => subscribe("year")}>Annual, {offer.plus.annual}</Button>
                  </div>
                : <p role="status" className="mt-4 text-sm">New Plus memberships are paused for a short while. Your Free plan, cards and any premium passes are unaffected. Please check back later.</p>}
            </div>
          </div>
          <p className="mt-4 text-xs text-ink-soft">
            Payment is taken securely by Stripe. Plus renews automatically at the same price until you cancel. You can cancel any time on this
            page and keep Plus until the end of the period you&apos;ve paid for. {PRICE_TAX_NOTE} See our <Link href="/terms" className="font-semibold text-midnight underline underline-offset-4">Terms</Link>.
          </p>
        </section>
      )}
    </div>
  );
}
