import "server-only";
import type Stripe from "stripe";
import { db } from "@/lib/db";
import type { CancellationAdapter } from "@/modules/billing/provider-adapters";
import { stripeGateway } from "@/modules/billing/stripe-gateway";
import { modeMatches } from "@/modules/billing/mode";

/**
 * E2D: the only code that asks Stripe to change a Mawica subscription. Every function READS Stripe's state first and only writes
 * what is still missing, with a deterministic Idempotency-Key, so a retry (customer, sweep, or after a timeout whose outcome is
 * unknown) never repeats an effect. Nothing here changes a plan, allowance or entitlement: Phase 3C/3D apply those only from
 * verified provider facts (webhook or sweep re-fetch). Callers hold no database transaction while these run.
 *
 *   TO_FREE (cancel)            → cancel_at_period_end = true                       (confirmed by CANCELLATION_SCHEDULED)
 *   monthly → annual (IMMEDIATE) → item price swap, always_invoice, pending_if_incomplete (confirmed by the paid proration invoice)
 *   annual → monthly (AT_RENEWAL)→ subscription schedule: current phase, then the monthly price (confirmed by the renewal invoice)
 *   account deletion            → immediate cancel, no proration, no final invoice  (approved E2 policy; confirmed by SUBSCRIPTION_ENDED)
 * Tier changes (Plus ↔ Unlimited) are refused until Unlimited's fair-use policy (Q6) is decided.
 */

export class ProviderSubmissionError extends Error {
  constructor(readonly code: "PROVIDER_STATE_MISMATCH" | "NOT_SUPPORTED" | "LIVE_MODE", message: string) { super(message); }
}

type ChangeRow = {
  id: string; accountId: string; kind: string; status: string; effectiveMode: string; toInterval: string; targetPriceId: string | null;
  providerSubmittedAt: Date | null; providerRef: string | null; ref: string; currentPriceId: string; livemode: boolean;
};

const idOf = (v: unknown): string | null => (typeof v === "string" ? v : v && typeof v === "object" && typeof (v as { id?: unknown }).id === "string" ? (v as { id: string }).id : null);
const ENDED = new Set(["canceled", "incomplete_expired"]);
const OPEN = new Set(["AWAITING_SETTLEMENT", "SCHEDULED"]);

async function loadChange(changeId: string): Promise<ChangeRow | null> {
  const [r] = await db.$queryRaw<ChangeRow[]>`
    SELECT c.id::text, c."accountId"::text AS "accountId", c.kind::text AS kind, c.status::text AS status, c."effectiveMode", c."toInterval"::text AS "toInterval",
           c."targetPriceId", c."providerSubmittedAt", c."providerRef", s."stripeSubscriptionId" AS ref, s."stripePriceId" AS "currentPriceId", s.livemode
      FROM "SubscriptionChange" c JOIN "BillingSubscription" s ON s.id = c."subscriptionId" WHERE c.id = ${changeId}::uuid`;
  return r ?? null;
}

async function markSubmitted(changeId: string, now: Date, providerRef: string | null = null): Promise<void> {
  await db.$executeRaw`
    UPDATE "SubscriptionChange" SET "providerSubmittedAt" = COALESCE("providerSubmittedAt", ${now}), "providerRef" = COALESCE("providerRef", ${providerRef}), "updatedAt" = now()
     WHERE id = ${changeId}::uuid AND status IN ('AWAITING_SETTLEMENT','SCHEDULED')`;
}

async function liveSubscription(ref: string): Promise<Stripe.Subscription> {
  const sub = await stripeGateway().retrieveSubscription(ref);
  if (!modeMatches(sub.livemode)) throw new ProviderSubmissionError("LIVE_MODE", "Subscriptions from another billing mode are refused (P2B)");
  if (sub.id !== ref || ENDED.has(sub.status)) throw new ProviderSubmissionError("PROVIDER_STATE_MISMATCH", "The subscription is not active at the provider");
  if ((sub.items?.data ?? []).length !== 1) throw new ProviderSubmissionError("PROVIDER_STATE_MISMATCH", "Unexpected subscription items");
  return sub;
}

/** Releases a schedule on `sub` unless it is the one `keepForChange` created. Only Mawica's own schedules are released. */
async function releaseOtherSchedule(sub: Stripe.Subscription, keepForChange: string | null): Promise<"NONE" | "KEPT" | "RELEASED" | "FOREIGN"> {
  const scheduleId = idOf(sub.schedule);
  if (!scheduleId) return "NONE";
  const sched = await stripeGateway().retrieveSubscriptionSchedule(scheduleId);
  const owner = sched.metadata?.mawica_change_id;
  if (keepForChange && owner === keepForChange) return "KEPT";
  if (sched.status !== "active" && sched.status !== "not_started") return "NONE";
  // A schedule without our marker can still be ours: a submission that created it and then failed before tagging it. It is on our
  // subscription and the only way such a schedule exists without staff action, so it is released before Mawica writes again.
  await stripeGateway().releaseSubscriptionSchedule(scheduleId, `mawica-release-${scheduleId}`);
  return owner ? "RELEASED" : "FOREIGN";
}

/**
 * Makes Stripe reflect one open change (idempotent; see module comment). Returns NOT_OPEN for a change that is no longer open
 * (nothing is sent), ALREADY_SUBMITTED when Stripe had already confirmed it, SUBMITTED otherwise. Throws on a provider error
 * (the change stays open and unsubmitted; the caller retries with the same key or the sweep does).
 */
export async function submitChange(changeId: string, now: Date): Promise<"SUBMITTED" | "ALREADY_SUBMITTED" | "NOT_OPEN"> {
  const c = await loadChange(changeId);
  if (!c || !OPEN.has(c.status)) return "NOT_OPEN";
  if (c.providerSubmittedAt) return "ALREADY_SUBMITTED";
  if (!modeMatches(c.livemode)) throw new ProviderSubmissionError("LIVE_MODE", "Subscriptions from another billing mode are refused (P2B)");
  const gw = stripeGateway();
  const sub = await liveSubscription(c.ref);
  const item = sub.items.data[0];

  if (c.kind === "TO_FREE") {
    await releaseOtherSchedule(sub, null);
    if (!sub.cancel_at_period_end) await gw.updateSubscription(c.ref, { cancel_at_period_end: true }, `mawica-change-${c.id}`);
    await markSubmitted(c.id, now);
    return "SUBMITTED";
  }
  if (c.kind !== "INTERVAL_CHANGE") throw new ProviderSubmissionError("NOT_SUPPORTED", "Tier changes wait on the Unlimited fair-use decision (Q6)");
  const target = c.targetPriceId;
  if (!target) throw new ProviderSubmissionError("PROVIDER_STATE_MISMATCH", "No resolved target price");

  if (c.effectiveMode === "IMMEDIATE") {
    await releaseOtherSchedule(sub, null);
    const current = idOf(item.price);
    const pending = (sub.pending_update?.subscription_items ?? []).some((i) => idOf(i.price) === target);
    if (current !== target && !pending) {
      if (current !== c.currentPriceId) throw new ProviderSubmissionError("PROVIDER_STATE_MISMATCH", "The subscription price differs from Mawica's record");
      // pending_if_incomplete: Stripe applies the new price only once the proration invoice is paid; a failed payment leaves the
      // subscription unchanged (Phase 3D: the target is never activated without verified settlement).
      await gw.updateSubscription(c.ref, {
        items: [{ id: item.id, price: target, quantity: 1 }],
        proration_behavior: "always_invoice",
        payment_behavior: "pending_if_incomplete",
      }, `mawica-change-${c.id}`);
    }
    await markSubmitted(c.id, now);
    return "SUBMITTED";
  }

  // AT_RENEWAL interval change: a schedule keeps the current price to the end of the paid period, then moves to the target.
  const existing = idOf(sub.schedule);
  if (existing) {
    const sched = await gw.retrieveSubscriptionSchedule(existing);
    if (sched.metadata?.mawica_change_id === c.id && (sched.status === "active" || sched.status === "not_started")) {
      await markSubmitted(c.id, now, sched.id);
      return "ALREADY_SUBMITTED";
    }
    await releaseOtherSchedule(sub, c.id);
  }
  if (idOf(item.price) !== c.currentPriceId) throw new ProviderSubmissionError("PROVIDER_STATE_MISMATCH", "The subscription price differs from Mawica's record");
  const sched = await gw.createSubscriptionSchedule({ from_subscription: c.ref }, `mawica-change-${c.id}-schedule-${existing ?? "none"}`);
  const phase = sched.phases?.[0];
  if (!phase || idOf(phase.items?.[0]?.price) !== c.currentPriceId) throw new ProviderSubmissionError("PROVIDER_STATE_MISMATCH", "Unexpected schedule phase");
  await gw.updateSubscriptionSchedule(sched.id, {
    end_behavior: "release",
    proration_behavior: "none",
    metadata: { mawica_change_id: c.id, mawica_account_id: c.accountId },
    phases: [
      { items: [{ price: c.currentPriceId, quantity: 1 }], start_date: phase.start_date, end_date: phase.end_date, proration_behavior: "none" },
      { items: [{ price: target, quantity: 1 }], duration: { interval: c.toInterval === "YEAR" ? "year" : "month", interval_count: 1 }, proration_behavior: "none" },
    ],
  }, `mawica-change-${c.id}-phases-${sched.id}`);
  await markSubmitted(c.id, now, sched.id);
  return "SUBMITTED";
}

/**
 * Releases a Mawica schedule that no open at-renewal change still needs (the change was cancelled or superseded). Sweep and
 * change cancellation only. A schedule Mawica did not tag is reported, never touched here.
 */
export async function releaseOrphanSchedule(ref: string): Promise<"NONE" | "KEPT" | "RELEASED" | "FOREIGN"> {
  const sub = await stripeGateway().retrieveSubscription(ref);
  if (!modeMatches(sub.livemode) || ENDED.has(sub.status)) return "NONE";
  const scheduleId = idOf(sub.schedule);
  if (!scheduleId) return "NONE";
  const [open] = await db.$queryRaw<{ id: string }[]>`
    SELECT c.id::text FROM "SubscriptionChange" c JOIN "BillingSubscription" s ON s.id = c."subscriptionId"
     WHERE s."stripeSubscriptionId" = ${ref} AND c.status = 'SCHEDULED' AND c."effectiveMode" = 'AT_RENEWAL' AND c."providerRef" = ${scheduleId}`;
  if (open) return "KEPT";
  const sched = await stripeGateway().retrieveSubscriptionSchedule(scheduleId);
  if (!sched.metadata?.mawica_change_id) return "FOREIGN";
  if (sched.status !== "active" && sched.status !== "not_started") return "NONE";
  await stripeGateway().releaseSubscriptionSchedule(scheduleId, `mawica-release-${scheduleId}`);
  return "RELEASED";
}

/**
 * Clears a scheduled cancellation (customer "keep my membership"). Confirmed only by the verified CANCELLATION_REVOKED fact.
 * The key includes Stripe's cancellation time, so cancelling and resuming again later is a new request.
 */
export async function revokeCancellation(ref: string, subscriptionId: string): Promise<"REVOKED" | "NOT_CANCELLING"> {
  const sub = await liveSubscription(ref);
  if (!sub.cancel_at_period_end && sub.cancel_at === null) return "NOT_CANCELLING";
  await stripeGateway().updateSubscription(ref, sub.cancel_at_period_end ? { cancel_at_period_end: false } : { cancel_at: "" },
    `mawica-resume-${subscriptionId}-${sub.cancel_at ?? "period-end"}`);
  return "REVOKED";
}

/** Real cancellation adapter (approved E2 policy: account deletion cancels immediately; no proration, no automatic refund). */
export const stripeCancellationAdapter: CancellationAdapter = {
  async requestCancellation(s) {
    const sub = await stripeGateway().retrieveSubscription(s.stripeSubscriptionId);
    if (!modeMatches(sub.livemode)) throw new ProviderSubmissionError("LIVE_MODE", "Subscriptions from another billing mode are refused (P2B)");
    if (!ENDED.has(sub.status)) await stripeGateway().cancelSubscription(s.stripeSubscriptionId, `mawica-cancel-${s.subscriptionId}`);
    return { requested: true };
  },
};
