import "server-only";
import type { Prisma } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import type { StripeEvent } from "@/lib/stripe";
import { resolveOwnership } from "@/modules/billing/ownership";
import { applyCheckoutSession, hasCheckoutOrder } from "@/modules/billing/checkout/fulfil";
import { stripeGateway } from "@/modules/billing/stripe-gateway";
import { applySubscriptionCheckoutSession, applySubscriptionSnapshot, fetchSubscriptionSnapshot, hasSubscriptionCheckout, subscriptionOfCompletedSession, subscriptionOfInvoice } from "@/modules/billing/subscriptions/adapter";
import { claimSnapshot, snapshotToken } from "@/modules/billing/stripe-object-sync";
import { applyStripeDisputeTx, applyStripeRefundTx, isOurCharge } from "@/modules/billing/finance";
import { modeMatches, mismatchOutcome } from "@/modules/billing/mode";

type Tx = Prisma.TransactionClient;

export type HandlerResult = { status: "PROCESSED" | "IGNORED"; outcome: string };

/** Ordering facts about the event's Stripe object, computed under the per-object lock. Hints only, never authoritative state. */
export type HandlerContext = {
  objectId: string | null;
  /** Delivery attempt number for this event (1 = first). */
  attempts: number;
  /** A PROCESSED event for the same object has a strictly later `created`: this event's snapshot is probably out of date. */
  newerEventProcessed: boolean;
  /** A PROCESSED event for the same object has the same `created` second: ordering between them is unknown. */
  sameSecondEventProcessed: boolean;
};

export type EventHandler = (tx: Tx, event: StripeEvent, ctx: HandlerContext) => Promise<HandlerResult>;

/**
 * P2C (D5): what an event needs, gathered BEFORE the processing transaction opens: cheap ownership pre-checks (plain reads on the
 * pool, no transaction) and the authoritative Stripe re-fetch. `run` then applies that snapshot inside the claim transaction, under
 * the per-object lock, without any network call, so a slow Stripe response never holds a database connection or row lock.
 */
export type PreparedEvent = { run: EventHandler };
export type EventPreparer = (event: StripeEvent) => Promise<PreparedEvent>;

const settled = (status: HandlerResult["status"], outcome: string): PreparedEvent => ({ run: async () => ({ status, outcome }) });
/** A handler that does all of its work inside the transaction (it makes no Stripe call). */
const inTransaction = (h: EventHandler): EventPreparer => async () => ({ run: h });

/**
 * HANDLER CONTRACT (binding for every Phase 3+ handler; Phase 2 handlers are deferred no-ops):
 *  1. An event is a NOTIFICATION, not the state. Before changing anything, re-fetch the authoritative object from Stripe
 *     (subscription, invoice, checkout session, charge, ...) with the restricted key, and apply THAT state. Processing an older
 *     event late, or two events from the same second, then converges on the same current state. Never trust `event.created`
 *     or the payload snapshot to decide which state wins.
 *  2. State writes on mirror rows (BillingSubscription, BillingOrder, ...) are compare-and-set: only move forward along the
 *     allowed transitions (e.g. order PENDING -> PAID), and record `lastStripeEventAt` / `lastStripeEventId` for diagnostics.
 *  3. Business effects are idempotent on business keys, not on event ids: wallet grants use deterministic grantKeys derived from
 *     Stripe ids (e.g. "purchase:<order id>:1", "sub:<subscription id>:<slice start>:<unit>") with the existing unique constraint,
 *     so a different event that leads to the same effect (checkout.session.completed and async_payment_succeeded; a replayed
 *     invoice.paid) is a no-op the second time.
 *  4. Effects happen inside the provided transaction only. No network call may commit anything outside it; re-fetches are reads.
 *     P2C (D5): the re-fetch happens in the PREPARE step, before the transaction opens (see PreparedEvent); `run` never calls Stripe.
 *     A snapshot applied after a newer one must still converge: Checkout orders and refunds only move forward (compare-and-set),
 *     so an older snapshot applied late changes nothing. Subscriptions (with their invoices) and disputes can move both ways, so
 *     their snapshots carry a generation token (stripe-object-sync.ts): an overtaken snapshot is refused and the event re-prepared.
 *  5. Ownership comes from Stripe's object graph (resolveOwnership); metadata is a cross-check only.
 *  6. A handler that cannot complete must THROW (the whole transaction, including the claim, rolls back and Stripe retries).
 *     Returning IGNORED is only for events that are intentionally not acted on.
 *  7. Paid effects run only behind the matching payment feature gate (modules/billing/flags.ts): an order or subscription can only
 *     come into existence while its gate is open. E2B decision D-3: a Checkout order created while open is still fulfilled after the
 *     gate closes. E2C: likewise a subscription that came from a Mawica subscription checkout attempt is always synced. Every
 *     other type remains a deferred no-op.
 */
export const SUPPORTED_EVENT_TYPES = [
  "checkout.session.completed",
  "checkout.session.async_payment_succeeded",
  "checkout.session.async_payment_failed",
  "checkout.session.expired",
  "customer.subscription.created",
  "customer.subscription.updated",
  "customer.subscription.deleted",
  "invoice.paid",
  "invoice.payment_failed",
  "invoice.finalized",
  "invoice.voided",
  "invoice.marked_uncollectible",
  "invoice.overdue",
  "credit_note.created",
  "charge.refunded",
  "refund.created",
  "refund.updated",
  "charge.dispute.created",
  "charge.dispute.updated",
  "charge.dispute.closed",
  "charge.dispute.funds_withdrawn",
  "charge.dispute.funds_reinstated",
  "radar.early_fraud_warning.created",
  "customer.updated",
  "customer.deleted",
] as const;

export type SupportedEventType = (typeof SUPPORTED_EVENT_TYPES)[number];

/** Phase 2 handler: ownership check only, no side effects, no grants. Records whether the snapshot was already superseded. */
const deferred: EventHandler = async (tx, event, ctx) => {
  const ownership = await resolveOwnership(tx, event.data.object as unknown as Record<string, unknown>, event.livemode);
  if (ownership.kind === "mismatch") return { status: "IGNORED", outcome: "OWNERSHIP_MISMATCH" };
  return { status: "PROCESSED", outcome: ctx.newerEventProcessed ? "DEFERRED_SUPERSEDED_SNAPSHOT" : "DEFERRED_PHASE2" };
};

/**
 * E2B (B3): the four Checkout Session types share one handler. It never trusts the payload: it re-fetches the session (8 s timeout,
 * one retry) and applies its CURRENT state (checkout/fulfil.ts), so any of the four events, in any order, converges on the same result.
 * Sessions without a Mawica Checkout order are ignored without calling Stripe. A failed re-fetch throws, so Stripe retries the event.
 * Decision D-3: an order that existed while purchasing was open is fulfilled even if the gates have closed since (money taken is honoured).
 */
const checkoutSession: EventPreparer = async (event) => {
  const obj = event.data.object as unknown as { id?: unknown; object?: unknown };
  if (!modeMatches(event.livemode)) return settled("IGNORED", mismatchOutcome(event.livemode));
  if (obj.object !== "checkout.session" || typeof obj.id !== "string") return settled("IGNORED", "NOT_A_CHECKOUT_SESSION");
  const sessionId = obj.id;
  if (await hasSubscriptionCheckout(db, sessionId)) { // E2C: a subscription-mode session of ours
    const session = await stripeGateway().retrieveCheckoutSession(sessionId);
    const subRef = !modeMatches(session.livemode) ? null : subscriptionOfCompletedSession(session);
    const snap = subRef ? await fetchSubscriptionSnapshot(subRef) : null;
    return {
      run: async (tx) => {
        const r = await applySubscriptionCheckoutSession(tx, session, snap, { eventAt: new Date(event.created * 1000), now: new Date() });
        return { status: r.status, outcome: r.outcome };
      },
    };
  }
  if (!(await hasCheckoutOrder(db, sessionId))) return settled("IGNORED", "NOT_MAWICA_ORDER");
  // E2B Premium Pass: the session is re-fetched OUTSIDE the transaction (D5). applyCheckoutSession re-reads and locks the order and only
  // moves it forward (PENDING → PAID / EXPIRED / FAILED), so a snapshot that a newer one overtook is a no-op, exactly as for the sweep.
  const session = await stripeGateway().retrieveCheckoutSession(sessionId);
  return {
    run: async (tx) => {
      const r = await applyCheckoutSession(tx, session, { eventAt: new Date(event.created * 1000) });
      return { status: r.status, outcome: r.outcome };
    },
  };
};

/** E2C: cheap pre-check (no Stripe call) that a subscription could be ours: a local record, or an attempt naming it. */
async function mightBeOurs(reader: Pick<Tx, "$queryRaw">, subRef: string, claimedAttempt: unknown): Promise<boolean> {
  const attempt = typeof claimedAttempt === "string" && /^[0-9a-f-]{36}$/.test(claimedAttempt) ? claimedAttempt : null;
  const [r] = await reader.$queryRaw<{ n: number }[]>`
    SELECT (SELECT count(*) FROM "BillingSubscription" WHERE "stripeSubscriptionId" = ${subRef})
         + (SELECT count(*) FROM "SubscriptionCheckout" WHERE "stripeSubscriptionId" = ${subRef} OR (${attempt}::uuid IS NOT NULL AND id = ${attempt}::uuid))::int AS n`;
  return Number(r.n) > 0;
}

/**
 * E2C: customer.subscription.created / updated / deleted. The payload only says WHICH subscription; its current state is re-fetched
 * (before the transaction, D5) and applied by the adapter (subscriptions/adapter.ts). Subscriptions that are not Mawica's are ignored
 * without a Stripe call.
 */
const subscriptionEvent: EventPreparer = async (event) => {
  const obj = event.data.object as unknown as { id?: unknown; object?: unknown; metadata?: Record<string, unknown> };
  if (!modeMatches(event.livemode)) return settled("IGNORED", mismatchOutcome(event.livemode));
  if (obj.object !== "subscription" || typeof obj.id !== "string" || !obj.id.startsWith("sub_")) return { run: deferred };
  if (!(await mightBeOurs(db, obj.id, obj.metadata?.mawica_subscription_checkout_id))) return { run: deferred }; // not ours: unchanged Phase 2 behaviour
  const snap = await fetchSubscriptionSnapshot(obj.id);
  return {
    run: async (tx) => {
      const r = await applySubscriptionSnapshot(tx, snap, { eventAt: new Date(event.created * 1000), now: new Date() });
      return { status: r.status, outcome: r.outcome };
    },
  };
};

/** E2C: invoice.paid / invoice.payment_failed. The invoice is re-fetched; its subscription is then synced with it (both before the transaction). */
const invoiceEvent: EventPreparer = async (event) => {
  const obj = event.data.object as unknown as { id?: unknown; object?: unknown; parent?: { subscription_details?: { subscription?: unknown; metadata?: Record<string, unknown> } | null } | null };
  if (!modeMatches(event.livemode)) return settled("IGNORED", mismatchOutcome(event.livemode));
  if (obj.object !== "invoice" || typeof obj.id !== "string" || !obj.id.startsWith("in_")) return { run: deferred };
  const claimedSub = obj.parent?.subscription_details?.subscription;
  if (typeof claimedSub !== "string" || !(await mightBeOurs(db, claimedSub, obj.parent?.subscription_details?.metadata?.mawica_subscription_checkout_id))) {
    return { run: deferred }; // not a Mawica subscription invoice: unchanged Phase 2 behaviour (ownership check, no effects)
  }
  const token = await snapshotToken(claimedSub); // before the invoice is read: it is part of the subscription's snapshot
  const invoice = await stripeGateway().retrieveInvoice(obj.id);
  const subRef = subscriptionOfInvoice(invoice);
  if (!subRef || subRef !== claimedSub) return settled("IGNORED", "INVOICE_MISMATCH");
  const snap = await fetchSubscriptionSnapshot(subRef, { invoice, token });
  return {
    run: async (tx) => {
      const r = await applySubscriptionSnapshot(tx, snap, { eventAt: new Date(event.created * 1000), now: new Date() });
      return { status: r.status, outcome: r.outcome };
    },
  };
};

/**
 * E2E: refund.created / refund.updated / charge.refunded. The refund (or the charge with its refunds) is re-fetched and applied
 * through finance.ts: only refunds Mawica requested complete or fail a RefundRequest. Charges Mawica never recorded keep the
 * unchanged Phase 2 deferred behaviour (no Stripe call).
 */
const refundEvent: EventPreparer = async (event) => {
  const obj = event.data.object as unknown as { id?: unknown; object?: unknown; charge?: unknown };
  if (!modeMatches(event.livemode)) return settled("IGNORED", mismatchOutcome(event.livemode));
  const eventAt = new Date(event.created * 1000);
  // P2C (D5): the refund (or charge) is re-fetched before the transaction opens. Applying it is forward-only (a refund awaiting the
  // provider completes or fails once; anything later is recorded as STALE), so an overtaken snapshot cannot undo a newer outcome.
  if (obj.object === "refund" && typeof obj.id === "string" && obj.id.startsWith("re_")) {
    if (!(await isOurCharge(db, typeof obj.charge === "string" ? obj.charge : (obj.charge as { id?: unknown } | null)?.id))) return { run: deferred };
    const refund = await stripeGateway().retrieveRefund(obj.id);
    return { run: (tx) => applyStripeRefundTx(tx, refund, eventAt, new Date()) };
  }
  if (obj.object === "charge" && typeof obj.id === "string") {
    if (!(await isOurCharge(db, obj.id))) return { run: deferred };
    const charge = await stripeGateway().retrieveCharge(obj.id);
    return {
      run: async (tx) => {
        const now = new Date();
        const outcomes: string[] = [];
        for (const r of charge.refunds?.data ?? []) outcomes.push((await applyStripeRefundTx(tx, r, eventAt, now)).outcome);
        return { status: "PROCESSED", outcome: (outcomes.sort().join("+") || "NO_REFUNDS").slice(0, 60) };
      },
    };
  }
  return { run: deferred };
};

/**
 * E2E / PG2D: charge.dispute.*: the dispute is re-fetched (before the transaction, with a generation token, so an older snapshot that
 * arrives late is refused) and applied by disputes.ts: mirror, append-only history, pass hold / claw-back / release, financial audit.
 */
const disputeEvent: EventPreparer = async (event) => {
  const obj = event.data.object as unknown as { id?: unknown; object?: unknown; charge?: unknown };
  if (!modeMatches(event.livemode)) return settled("IGNORED", mismatchOutcome(event.livemode));
  if (obj.object !== "dispute" || typeof obj.id !== "string" || !(await isOurCharge(db, obj.charge))) return { run: deferred };
  const disputeId = obj.id;
  const token = await snapshotToken(disputeId);
  const dispute = await stripeGateway().retrieveDispute(disputeId);
  return {
    run: async (tx) => {
      await claimSnapshot(tx, disputeId, token); // the mirror is overwritten with the snapshot: never with an overtaken one
      return applyStripeDisputeTx(tx, dispute, new Date(), { eventId: event.id, eventType: event.type });
    },
  };
};

export const REFUND_EVENT_TYPES = ["charge.refunded", "refund.created", "refund.updated"] as const satisfies readonly SupportedEventType[];
export const DISPUTE_EVENT_TYPES = ["charge.dispute.created", "charge.dispute.updated", "charge.dispute.closed", "charge.dispute.funds_withdrawn", "charge.dispute.funds_reinstated"] as const satisfies readonly SupportedEventType[];

export const SUBSCRIPTION_EVENT_TYPES = ["customer.subscription.created", "customer.subscription.updated", "customer.subscription.deleted"] as const satisfies readonly SupportedEventType[];
export const INVOICE_EVENT_TYPES = ["invoice.paid", "invoice.payment_failed"] as const satisfies readonly SupportedEventType[];

export const CHECKOUT_EVENT_TYPES = [
  "checkout.session.completed",
  "checkout.session.async_payment_succeeded",
  "checkout.session.async_payment_failed",
  "checkout.session.expired",
] as const satisfies readonly SupportedEventType[];

const realHandler = (t: string): EventPreparer =>
  (CHECKOUT_EVENT_TYPES as readonly string[]).includes(t) ? checkoutSession
    : (SUBSCRIPTION_EVENT_TYPES as readonly string[]).includes(t) ? subscriptionEvent
      : (INVOICE_EVENT_TYPES as readonly string[]).includes(t) ? invoiceEvent
        : (REFUND_EVENT_TYPES as readonly string[]).includes(t) ? refundEvent
          : (DISPUTE_EVENT_TYPES as readonly string[]).includes(t) ? disputeEvent : inTransaction(deferred);
const registry = new Map<string, EventPreparer>(SUPPORTED_EVENT_TYPES.map((t) => [t, realHandler(t)]));

/** The preparer for a supported event type, or null. Run it OUTSIDE any transaction (it may call Stripe). */
export function preparerFor(type: string): EventPreparer | null {
  return registry.get(type) ?? null;
}

/**
 * Test seam: lets tests install a failing or slow handler for one type (it runs inside the processing transaction, with no prepare
 * step). Never called by application code.
 */
export function __setHandlerForTests(type: string, handler: EventHandler | null): void {
  if (!process.env.VITEST) throw new Error("__setHandlerForTests is only available under the test runner");
  if (handler) registry.set(type, inTransaction(handler));
  else if ((SUPPORTED_EVENT_TYPES as readonly string[]).includes(type)) registry.set(type, realHandler(type));
  else registry.delete(type);
}
