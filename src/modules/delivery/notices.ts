/** User-facing wording for LINK delivery. Client-safe. LINK delivery makes the card available; it does not notify anyone. */
export const LINK_DELIVERY_NOTICE = "Your card will become available at the scheduled time. You will need to share the link with your recipient.";
export const LINK_LIVE_NOTICE = "Your card is now live. Share its link with your recipient.";

/**
 * Phase 3E (P3-8): wording for the scheduled-delivery notice on the account dashboard and the scheduled cards page. Client-safe.
 * Accurate to the actual state: an unconfirmed renewal is never described as a failed payment; no payment buttons, only links to
 * existing account pages.
 */
export type DeliveryNoticeInput = {
  gate: "ELIGIBLE" | "BLOCKED_SUSPENDED" | "HOLD_PENDING_RENEWAL";
  counts: { paused: number; overdue: number; needsEntitlement: number };
  lastRelease: string | null;
};
export type DeliveryNotice = { tone: "paused" | "pending" | "attention"; title: string; body: string; extra: string | null; actions: { label: string; href: string }[] };

export const SUSPENDED_NOTICE = "Your scheduled deliveries are paused. Your cards are safe and will remain saved while your membership payment is resolved.";
export const RENEWAL_PENDING_NOTICE = "We're confirming your membership renewal. Your scheduled cards are temporarily paused.";
export const RECOVERED_NOTICE = "Your membership is active again. Review any cards that missed their scheduled delivery time.";

export function deliveryNoticeFor(o: DeliveryNoticeInput): DeliveryNotice | null {
  const review = { label: "Review scheduled cards", href: "/account/scheduled" };
  const membership = { label: "Review membership", href: "/account/wallet" };
  const needs = o.counts.needsEntitlement > 0
    ? `${o.counts.needsEntitlement === 1 ? "One scheduled card needs" : `${o.counts.needsEntitlement} scheduled cards need`} a card credit before ${o.counts.needsEntitlement === 1 ? "it" : "they"} can be delivered.`
    : null;
  if (o.gate === "BLOCKED_SUSPENDED") return { tone: "paused", title: "Scheduled deliveries paused", body: SUSPENDED_NOTICE, extra: null, actions: [membership, review] };
  if (o.gate === "HOLD_PENDING_RENEWAL") return { tone: "pending", title: "Confirming your renewal", body: RENEWAL_PENDING_NOTICE, extra: null, actions: [membership, review] };
  if (o.counts.overdue > 0) {
    return {
      tone: "attention", title: "Cards need your review",
      body: o.lastRelease === "RECOVERED" ? RECOVERED_NOTICE : "Some scheduled cards missed their delivery time while deliveries were paused. Review them to send now, choose a new time or cancel.",
      extra: needs, actions: [review],
    };
  }
  if (needs) return { tone: "attention", title: "A card needs a credit", body: needs, extra: "It's saved and waiting for you. Send it when you have a card credit, choose a new time, or cancel it.", actions: [review, membership] };
  return null;
}
