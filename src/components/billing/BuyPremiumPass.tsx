"use client";

import { useState } from "react";
import { Button } from "@/components/ui/Button";
import { PASS_PRICE_LABEL, startPremiumPurchase, type PurchaseBody } from "@/components/billing/purchase";

/**
 * "Buy a premium pass" (E2B). Rendered only when the server says purchasing is open (both gates AND the D-1 runtime guard); the
 * server re-checks on every request anyway. `beforeLeave` lets the caller save its draft before the tab goes to Stripe;
 * `body` may be a function so the caller picks the card's publish key only when the person actually clicks.
 */
export function BuyPremiumPass({ body, beforeLeave, size = "lg" }: { body: PurchaseBody | (() => PurchaseBody); beforeLeave?: () => void; size?: "md" | "lg" }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function buy() {
    if (busy) return;
    setBusy(true);
    setError(null);
    const resolved = typeof body === "function" ? body() : body; // resolved first, so beforeLeave saves the key it chose
    beforeLeave?.();
    const message = await startPremiumPurchase(resolved);
    if (message) { setError(message); setBusy(false); }
  }

  return (
    <div className="flex flex-col items-start gap-2">
      <Button size={size} onClick={buy} disabled={busy} aria-busy={busy}>
        {busy ? "Opening secure checkout…" : `Buy a premium pass (${PASS_PRICE_LABEL})`}
      </Button>
      <p className="text-sm text-ink-soft">One premium card. Paid securely with Stripe. The pass doesn&rsquo;t expire.</p>
      {error && <p role="alert" className="text-sm font-medium text-[#8a1c3d]">{error}</p>}
    </div>
  );
}
