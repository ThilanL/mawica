"use client";

import { useEffect, useState } from "react";
import { Button, ButtonLink } from "@/components/ui/Button";
import { clearAttempt, readAttempt, startPremiumPurchase } from "@/components/billing/purchase";

/**
 * E2B purchase return pages (plan §14). They NEVER grant anything: they only read the owner-only order status, which changes solely
 * through the verified webhook fulfilment. Text only; no Stripe ids or amounts are shown.
 */

type OrderStatus = { orderId: string; status: string; purpose: string | null; passGranted: boolean };
type View =
  | { kind: "checking" }
  | { kind: "paid"; purpose: string | null; granted: boolean }
  | { kind: "closed" }
  | { kind: "missing" }
  | { kind: "slow" };

export const POLL_INTERVAL_MS = 2_000;
export const POLL_LIMIT = 30; // 60 seconds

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

export function PurchaseSuccess({ orderId }: { orderId: string }) {
  const [view, setView] = useState<View>({ kind: "checking" });

  useEffect(() => {
    let live = true;
    let tries = 0;
    let timer: number | undefined;
    const tick = async () => {
      tries++;
      const s = await fetchStatus(orderId);
      if (!live) return;
      if (s === "missing") return setView({ kind: "missing" });
      if (s !== "error" && ["PAID", "PARTIALLY_REFUNDED", "REFUNDED", "DISPUTED"].includes(s.status)) {
        clearAttempt();
        return setView({ kind: "paid", purpose: s.purpose, granted: s.passGranted });
      }
      if (s !== "error" && (s.status === "EXPIRED" || s.status === "FAILED")) return setView({ kind: "closed" });
      if (tries >= POLL_LIMIT) return setView({ kind: "slow" });
      timer = window.setTimeout(tick, POLL_INTERVAL_MS);
    };
    void tick();
    return () => { live = false; if (timer) window.clearTimeout(timer); };
  }, [orderId]);

  return (
    <section className={box} aria-live="polite">
      {view.kind === "checking" && <>
        <h1 className="font-display text-4xl">Confirming your payment…</h1>
        <p className="mt-3 text-ink-soft">This usually takes a few seconds. You can keep this page open.</p>
      </>}
      {view.kind === "paid" && <>
        <h1 className="font-display text-4xl">{view.granted ? "1 premium pass added" : "Payment received"}</h1>
        <p className="mt-3 text-ink-soft">{view.purpose === "card" ? "Your pass is set aside for the card you were making for the next 7 days." : "Use it for any premium card. It doesn't expire."}</p>
        <div className="mt-6 flex flex-wrap gap-3">
          {view.purpose === "card" ? <ButtonLink href="/create">Finish your card</ButtonLink> : <ButtonLink href="/create">Create a card</ButtonLink>}
          <ButtonLink href="/account/wallet" variant="secondary">View your wallet</ButtonLink>
        </div>
      </>}
      {view.kind === "slow" && <>
        <h1 className="font-display text-4xl">Still processing</h1>
        <p className="mt-3 text-ink-soft">Your pass will appear in your wallet shortly. There&rsquo;s no need to pay again.</p>
        <div className="mt-6"><ButtonLink href="/account/wallet" variant="secondary">View your wallet</ButtonLink></div>
      </>}
      {view.kind === "closed" && <>
        <h1 className="font-display text-4xl">No payment was taken</h1>
        <p className="mt-3 text-ink-soft">This purchase ended before it was paid.</p>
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

export function PurchaseCancelled({ orderId }: { orderId: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [purpose, setPurpose] = useState<"general" | "card" | null>(null);

  useEffect(() => {
    const t = window.setTimeout(() => { const a = readAttempt(); setPurpose(a?.orderId === orderId ? a.body.purpose : null); }, 0);
    return () => window.clearTimeout(t);
  }, [orderId]);

  async function retry() {
    if (busy) return;
    setBusy(true);
    setError(null);
    const a = readAttempt();
    // Same order while its session is open (same key and body); otherwise a fresh general purchase.
    const message = a && a.orderId === orderId ? await startPremiumPurchase(a.body, { resume: a }) : await startPremiumPurchase({ purpose: "general" });
    if (message) { setError(message); setBusy(false); }
  }

  return (
    <section className={box}>
      <h1 className="font-display text-4xl">No payment was taken</h1>
      <p className="mt-3 text-ink-soft">You left checkout before paying. Nothing was charged.</p>
      <div className="mt-6 flex flex-wrap gap-3">
        <Button onClick={retry} disabled={busy} aria-busy={busy}>{busy ? "Opening secure checkout…" : "Try again"}</Button>
        {purpose === "card" ? <ButtonLink href="/create" variant="secondary">Back to your card</ButtonLink> : <ButtonLink href="/account/wallet" variant="secondary">Back to your wallet</ButtonLink>}
      </div>
      {error && <p role="alert" className="mt-4 text-sm font-medium text-[#8a1c3d]">{error}</p>}
    </section>
  );
}
