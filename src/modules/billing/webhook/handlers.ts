import "server-only";
import type { Prisma } from "@/generated/prisma/client";
import type { StripeEvent } from "@/lib/stripe";
import { resolveOwnership } from "@/modules/billing/ownership";
import { applyCheckoutSession, hasCheckoutOrder } from "@/modules/billing/checkout/fulfil";
import { stripeGateway } from "@/modules/billing/stripe-gateway";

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
 *  5. Ownership comes from Stripe's object graph (resolveOwnership); metadata is a cross-check only.
 *  6. A handler that cannot complete must THROW (the whole transaction, including the claim, rolls back and Stripe retries).
 *     Returning IGNORED is only for events that are intentionally not acted on.
 *  7. Paid effects run only behind the matching payment feature gate (modules/billing/flags.ts): an order or subscription can only
 *     come into existence while its gate is open. E2B decision D-3: a Checkout order created while open is still fulfilled after the
 *     gate closes. All non-checkout types remain deferred no-ops.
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
const checkoutSession: EventHandler = async (tx, event) => {
  const obj = event.data.object as unknown as { id?: unknown; object?: unknown };
  if (event.livemode) return { status: "IGNORED", outcome: "LIVE_MODE" };
  if (obj.object !== "checkout.session" || typeof obj.id !== "string") return { status: "IGNORED", outcome: "NOT_A_CHECKOUT_SESSION" };
  if (!(await hasCheckoutOrder(tx, obj.id))) return { status: "IGNORED", outcome: "NOT_MAWICA_ORDER" };
  const session = await stripeGateway().retrieveCheckoutSession(obj.id);
  const r = await applyCheckoutSession(tx, session, { eventAt: new Date(event.created * 1000) });
  return { status: r.status, outcome: r.outcome };
};

export const CHECKOUT_EVENT_TYPES = [
  "checkout.session.completed",
  "checkout.session.async_payment_succeeded",
  "checkout.session.async_payment_failed",
  "checkout.session.expired",
] as const satisfies readonly SupportedEventType[];

const registry = new Map<string, EventHandler>(SUPPORTED_EVENT_TYPES.map((t) => [t, (CHECKOUT_EVENT_TYPES as readonly string[]).includes(t) ? checkoutSession : deferred]));
const realHandler = (t: string): EventHandler => ((CHECKOUT_EVENT_TYPES as readonly string[]).includes(t) ? checkoutSession : deferred);

export function handlerFor(type: string): EventHandler | null {
  return registry.get(type) ?? null;
}

/** Test seam: lets tests install a failing or slow handler for one type. Never called by application code. */
export function __setHandlerForTests(type: string, handler: EventHandler | null): void {
  if (!process.env.VITEST) throw new Error("__setHandlerForTests is only available under the test runner");
  if (handler) registry.set(type, handler);
  else if ((SUPPORTED_EVENT_TYPES as readonly string[]).includes(type)) registry.set(type, realHandler(type));
  else registry.delete(type);
}
