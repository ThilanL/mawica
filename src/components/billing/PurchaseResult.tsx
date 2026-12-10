"use client";

import { useEffect, useState } from "react";
import { Button, ButtonLink } from "@/components/ui/Button";
import { SUPPORT_EMAIL, clearAttempt, readAttempt, startPremiumPurchase } from "@/components/billing/purchase";

/**
 * E2B purchase return pages (plan §14). They NEVER grant anything: they only read the owner-only order status, which changes solely
 * through the verified webhook fulfilment. Text only; no Stripe ids or amounts are shown.
 */

type OrderStatus = { orderId: string; status: string; purpose: string | null; passGranted: boolean };
export type SuccessView =
  | { kind: "checking" }
  | { kind: "paid"; purpose: string | null; granted: boolean }
  | { kind: "closed"; failed: boolean }
  | { kind: "missing" }
  | { kind: "slow" };

export const POLL_INTERVAL_MS = 2_000;
export const POLL_LIMIT = 30; // 60 seconds

const PAID = ["PAID", "PARTIALLY_REFUNDED", "REFUNDED", "DISPUTED"];
const box = "rounded-[1.75rem] bg-white/80 p-6 shadow-soft ring-1 ring-midnight/5 backdrop-blur sm:p-8";

async function fetchStatus(orderId: string): Promise<OrderStatus | "missing" | "error"> {
  try {
    const res = await fetch(`/api/billing/orders/${encodeURIComponent(orderId)}`, { cache: "no-store", credentials: "same-origin" });
    if (res.status === 404) return "missing";
    if (!res.ok) return "error";
    return (await res.json()) as OrderStatus;
  } catch {
    return "error";
  }
}

/** `initialView` renders a given state before the first status read (text-only tests; the page never passes it). */
export function PurchaseSuccess({ orderId, initialView = { kind: "checking" } }: { orderId: string; initialView?: SuccessView }) {
  const [view, setView] = useState<SuccessView>(initialView);
  const [round, setRound] = useState(0); // "Check again" after the slow state starts another polling round

  useEffect(() => {
    let live = true;
    let tries = 0;
    let timer: number | undefined;
    const tick = async () => {
      tries++;
      const s = await fetchStatus(orderId);
      if (!live) return;
      if (s === "missing") return setView({ kind: "missing" });
      if (s !== "error" && PAID.includes(s.status)) {
        clearAttempt();
        return setView({ kind: "paid", purpose: s.purpose, granted: s.passGranted });
      }
      if (s !== "error" && (s.status === "EXPIRED" || s.status === "FAILED")) return setView({ kind: "closed", failed: s.status === "FAILED" });
      if (tries >= POLL_LIMIT) return setView({ kind: "slow" });
      timer = window.setTimeout(tick, POLL_INTERVAL_MS);
    };
    void tick();
    return () => { live = false; if (timer) window.clearTimeout(timer); };
  }, [orderId, round]);

  const checkAgain = () => { setView({ kind: "checking" }); setRound((r) => r + 1); };

  return (
    <section className={box} aria-live="polite">
      {view.kind === "checking" && <>
        <h1 className="font-display text-4xl">Confirming your payment…</h1>
        <p className="mt-3 text-ink-soft">This usually takes a few seconds. You can keep this page open.</p>
        <p className="mt-3 text-sm text-ink-soft">Your pass appears in your wallet as soon as Stripe confirms the payment, even if you close this page. Please don&rsquo;t pay again.</p>
      </>}
      {view.kind === "paid" && <>
        <h1 className="font-display text-4xl">{view.granted ? "1 premium pass added" : "Payment received"}</h1>
        <p className="mt-3 text-ink-soft">{view.purpose === "card" ? "It's set aside for the card you were making, as it was when you bought it, for 7 days. Publish that card without changes to use it. After 7 days it works for any premium card." : "Use it for any premium card. It doesn't expire."}</p>
        {!view.granted && <p className="mt-3 text-sm text-ink-soft">Your pass will appear in your wallet in a moment.</p>}
        <p className="mt-3 text-sm text-ink-soft">Stripe emails your receipt to the address you sign in with.</p>
        <div className="mt-6 flex flex-wrap gap-3">
          {view.purpose === "card" ? <ButtonLink href="/create">Finish your card</ButtonLink> : <ButtonLink href="/create">Create a card</ButtonLink>}
          <ButtonLink href="/account/wallet" variant="secondary">View your wallet</ButtonLink>
        </div>
        <OrderReference orderId={orderId} />
      </>}
      {view.kind === "slow" && <>
        <h1 className="font-display text-4xl">Still confirming your payment</h1>
        <p className="mt-3 text-ink-soft">Stripe hasn&rsquo;t confirmed this payment yet. Your pass will appear in your wallet as soon as it does. There&rsquo;s no need to pay again.</p>
        <div className="mt-6 flex flex-wrap gap-3">
          <Button onClick={checkAgain}>Check again</Button>
          <ButtonLink href="/account/wallet" variant="secondary">View your wallet</ButtonLink>
        </div>
        <OrderReference orderId={orderId} />
      </>}
      {view.kind === "closed" && <>
        <h1 className="font-display text-4xl">{view.failed ? "Your payment didn't go through" : "No payment was taken"}</h1>
        <p className="mt-3 text-ink-soft">{view.failed ? "No pass was added and you haven't been charged. You can try again from your wallet." : "This purchase ended before it was paid."}</p>
        <div className="mt-6"><ButtonLink href="/account/wallet" variant="secondary">Back to your wallet</ButtonLink></div>
      </>}
      {view.kind === "missing" && <>
        <h1 className="font-display text-4xl">No payment found for this order</h1>
        <p className="mt-3 text-ink-soft">If you were charged, your pass will appear in your wallet shortly.</p>
        <div className="mt-6"><ButtonLink href="/account/wallet" variant="secondary">Back to your wallet</ButtonLink></div>
      </>}
    </section>
  );
}

/**
 * P2E (CX-4): the order reference the customer quotes to support. It is the customer's own order id (already in this page's URL); no
 * Stripe id or amount is shown. Refund terms are not promised here: they belong to the Terms (P2F).
 */
export function OrderReference({ orderId }: { orderId: string }) {
  return (
    <p className="mt-6 border-t border-midnight/10 pt-4 text-xs text-ink-soft">
      Order reference: <span className="font-mono">{orderId}</span>. Questions about this purchase? Email{" "}
      <a className="font-semibold text-midnight underline underline-offset-4" href={`mailto:${SUPPORT_EMAIL}`}>{SUPPORT_EMAIL}</a> and include this reference.
    </p>
  );
}

type CancelView = { kind: "checking" | "pending" | "closed" | "paid" | "unknown" };

/** The cancelled page's message, decided only by the verified order status (exported for tests). */
export function cancelledViewFor(s: { status: string } | "missing" | "error"): Exclude<CancelView["kind"], "checking"> {
  if (s === "missing" || s === "error") return "unknown";
  if (PAID.includes(s.status)) return "paid";
  if (s.status === "EXPIRED" || s.status === "FAILED") return "closed";
  return s.status === "PENDING" ? "pending" : "unknown";
}

/**
 * Returning through the cancel URL proves nothing about payment, so this page states only what the VERIFIED order status says:
 * PENDING → no payment confirmed yet (checkout may still be open elsewhere); EXPIRED/FAILED → no payment taken; paid → already paid;
 * anything else → it could not check, and says so.
 */
export function PurchaseCancelled({ orderId }: { orderId: string }) {
  const [view, setView] = useState<CancelView>({ kind: "checking" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [purpose, setPurpose] = useState<"general" | "card" | null>(null);

  useEffect(() => {
    let live = true;
    (async () => {
      const a = readAttempt();
      const s = await fetchStatus(orderId);
      if (!live) return;
      setPurpose(a?.orderId === orderId ? a.body.purpose : null);
      setView({ kind: cancelledViewFor(s) });
    })();
    return () => { live = false; };
  }, [orderId]);

  async function retry() {
    if (busy) return;
    setBusy(true);
    setError(null);
    const a = readAttempt();
    // Same order while its session is open (same key and body); otherwise a fresh purchase with the same purpose.
    const message = a && a.orderId === orderId ? await startPremiumPurchase(a.body, { resume: a }) : await startPremiumPurchase({ purpose: "general" });
    if (message) { setError(message); setBusy(false); }
  }

  const back = purpose === "card" ? <ButtonLink href="/create" variant="secondary">Back to your card</ButtonLink> : <ButtonLink href="/account/wallet" variant="secondary">Back to your wallet</ButtonLink>;
  const tryAgain = <Button onClick={retry} disabled={busy} aria-busy={busy}>{busy ? "Opening secure checkout…" : "Try again"}</Button>;

  return (
    <section className={box} aria-live="polite">
      {view.kind === "checking" && <>
        <h1 className="font-display text-4xl">Checkout cancelled</h1>
        <p className="mt-3 text-ink-soft">Checking this order…</p>
      </>}
      {view.kind === "pending" && <>
        <h1 className="font-display text-4xl">Checkout cancelled</h1>
        <p className="mt-3 text-ink-soft">No payment has been confirmed for this order. If you finished paying in another window, your pass will appear in your wallet shortly.</p>
        <div className="mt-6 flex flex-wrap gap-3">{tryAgain}{back}</div>
      </>}
      {view.kind === "closed" && <>
        <h1 className="font-display text-4xl">No payment was taken</h1>
        <p className="mt-3 text-ink-soft">This purchase ended before it was paid.</p>
        <div className="mt-6 flex flex-wrap gap-3">{tryAgain}{back}</div>
      </>}
      {view.kind === "paid" && <>
        <h1 className="font-display text-4xl">This purchase is already paid</h1>
        <p className="mt-3 text-ink-soft">There&rsquo;s no need to pay again.</p>
        <div className="mt-6 flex flex-wrap gap-3">{purpose === "card" ? <ButtonLink href="/create">Finish your card</ButtonLink> : null}<ButtonLink href="/account/wallet" variant="secondary">View your wallet</ButtonLink></div>
      </>}
      {view.kind === "unknown" && <>
        <h1 className="font-display text-4xl">Checkout cancelled</h1>
        <p className="mt-3 text-ink-soft">We couldn&rsquo;t check this order right now. Please look at your wallet before trying again.</p>
        <div className="mt-6"><ButtonLink href="/account/wallet" variant="secondary">View your wallet</ButtonLink></div>
      </>}
      {error && <p role="alert" className="mt-4 text-sm font-medium text-[#8a1c3d]">{error}</p>}
    </section>
  );
}
