"use client";

import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/Button";
import { clearSubscribeKey, fetchMembership, keepMembership, openBillingPortal, requestChange, startSubscription, withdrawChange, type ChangeBody, type Interval, type MembershipStatus } from "@/components/billing/membership";

/**
 * E3 membership view. Everything it shows comes from the owner-only status API, which changes only on verified Stripe facts; the
 * return from Checkout or the Portal never grants anything here. Prices are display labels passed in by the server page (catalogue).
 */

export type Offer = {
  free: { sends: number; premium: number };
  plus: { sends: number; premium: number; monthly: string; annual: string; annualMonths: number };
  later: string[];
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
 * `purchasesOpen` (P2C, server-computed from the kill switch): when false, nothing that starts a new charge is offered (subscribe,
 * switch to annual). Everything an existing member needs stays: status, move to Free, keep Plus, switch to monthly at renewal, withdraw
 * a change, and the Stripe payment method and invoices. The server enforces the same rule; this only avoids offering a refused action.
 */
export function MembershipView({ offer, checkoutId, cancelled, purchasesOpen = true }: { offer: Offer; checkoutId: string | null; cancelled: boolean; purchasesOpen?: boolean }) {
  const [status, setStatus] = useState<MembershipStatus | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [confirmFree, setConfirmFree] = useState(false);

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
      const waiting = s && ((s.subscription?.state === "PENDING") || (!s.subscription && checkoutId && !cancelled && s.checkout?.status !== "EXPIRED"));
      if (waiting && tries < POLL_LIMIT) timer = window.setTimeout(tick, POLL_INTERVAL_MS);
    };
    void tick();
    return () => { live = false; if (timer) window.clearTimeout(timer); };
  }, [load, checkoutId, cancelled]);

  const act = async (run: () => Promise<string | null>, reload = true) => {
    setBusy(true); setMessage(null);
    const m = await run();
    setMessage(m);
    if (reload && !m) await load();
    setBusy(false);
    setConfirmFree(false);
  };
  const change = (body: ChangeBody) => act(() => requestChange(body));
  const subscribe = (interval: Interval) => act(() => startSubscription(interval), false);

  if (failed && !status) return <div className={box}><p role="alert">We couldn&apos;t load your membership. Please reload the page.</p></div>;
  if (!status) return <div className={box}><p aria-live="polite">Checking your membership&hellip;</p></div>;

  const { plan, notices } = describeMembership(status, { cancelled });
  const sub = status.subscription;
  const c = status.change;
  const canChange = sub && sub.state === "ACTIVE" && !c;
  // Mirrors the server: a sent move to Free is undone with "Keep Plus"; a sent immediate switch is already being paid.
  const canWithdraw = c && (!c.submitted || (c.kind !== "TO_FREE" && c.effectiveMode === "AT_RENEWAL"));
  const billingIssue = sub && (sub.state === "GRACE" || sub.state === "SUSPENDED");

  return (
    <div className="space-y-6">
      <section className={box} aria-labelledby="current-plan">
        <p className="text-sm font-semibold uppercase tracking-[0.18em] text-ink-soft">Current plan</p>
        <h2 id="current-plan" className="mt-1 font-display text-3xl">{plan}</h2>
        <div className="mt-4 space-y-3" aria-live="polite">
          {notices.map((n) => <p key={n.text} className={`${notice} ${n.tone === "warn" ? "bg-[#fdecef] text-[#7a1f3d]" : "bg-[#f3ebfb] text-midnight"}`}>{n.text}</p>)}
        </div>
        {message && <p role="alert" className={`${notice} mt-4 bg-[#fdecef] text-[#7a1f3d]`}>{message}</p>}
        <div className="mt-6 flex flex-wrap gap-3">
          {sub?.state === "CANCEL_SCHEDULED" && <Button disabled={busy} onClick={() => act(keepMembership)}>Keep Plus</Button>}
          {canWithdraw && <Button variant="secondary" disabled={busy} onClick={() => act(() => withdrawChange(c.id))}>Cancel this change</Button>}
          {sub && sub.state !== "PENDING" && <Button variant={billingIssue ? "primary" : "secondary"} disabled={busy} onClick={() => act(() => openBillingPortal(), false)}>{billingIssue ? "Update payment method" : "Payment method and invoices"}</Button>}
        </div>
        {canChange && (
          <div className="mt-6 border-t border-midnight/10 pt-6">
            <p className="text-sm font-semibold">Change your plan</p>
            <div className="mt-3 flex flex-wrap gap-3">
              {sub.interval === "month"
                ? purchasesOpen && <Button variant="secondary" size="md" disabled={busy} onClick={() => change({ plan: "plus", interval: "year" })}>Switch to annual ({offer.plus.annual}/year, from today)</Button>
                : <Button variant="secondary" size="md" disabled={busy} onClick={() => change({ plan: "plus", interval: "month" })}>Switch to monthly ({offer.plus.monthly}/month, from your renewal)</Button>}
              {!confirmFree
                ? <Button variant="ghost" size="md" disabled={busy} onClick={() => setConfirmFree(true)}>Move to Free</Button>
                : <Button variant="ghost" size="md" disabled={busy} onClick={() => change({ plan: "free" })}>Confirm: move to Free on {day(sub.paidThrough)}</Button>}
            </div>
            {sub.interval === "month" && purchasesOpen && <p className="mt-3 text-xs text-ink-soft">Switching to annual charges the prorated difference today. Your plan changes once that payment is confirmed.</p>}
            {confirmFree && <p className="mt-3 text-xs text-ink-soft">You keep Plus until {day(sub.paidThrough)}. You won&apos;t be charged again, and you can keep Plus any time before then.</p>}
          </div>
        )}
      </section>

      {!sub && (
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
              <p className="mt-2 text-sm">{offer.plus.sends} card sends a month, including {offer.plus.premium} premium.</p>
              <p className="mt-2 text-sm">{offer.plus.monthly} a month, or {offer.plus.annual} a year (the price of {offer.plus.annualMonths} months). Prices in AUD.</p>
              {purchasesOpen
                ? <div className="mt-4 flex flex-wrap gap-2">
                    <Button size="md" variant="secondary" disabled={busy} onClick={() => subscribe("month")}>Monthly</Button>
                    <Button size="md" variant="secondary" disabled={busy} onClick={() => subscribe("year")}>Annual</Button>
                  </div>
                : <p className="mt-4 text-sm">New memberships are paused for a short while. Please check back later.</p>}
            </div>
          </div>
          <p className="mt-4 text-xs text-ink-soft">Payment is taken by Stripe. Plus renews automatically until you move to Free. {offer.later.join(" and ")} plans are coming later.</p>
        </section>
      )}
    </div>
  );
}
