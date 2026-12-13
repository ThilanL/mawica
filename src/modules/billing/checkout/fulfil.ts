import "server-only";
import type Stripe from "stripe";
import type { Prisma } from "@/generated/prisma/client";
import { openResolution } from "@/modules/account/resolutions";
import { CATALOGUE } from "@/modules/billing/catalogue";
import { resolveOwnership } from "@/modules/billing/ownership";
import { logWebhook } from "@/modules/billing/webhook/log";
import { grantPremiumPasses, type Actor } from "@/modules/wallet/passes";
import { billingLivemode, modeMatches } from "@/modules/billing/mode";

/**
 * E2B phase B3: applies the AUTHORITATIVE state of a re-fetched Checkout Session to its Premium Pass order (plan §4, §7–§9, §11).
 * The webhook handlers (all four checkout.session.* types) and the sweep both call `applyCheckoutSession`, so a late, duplicated or
 * out-of-order notification converges on the same result:
 *   complete + paid             → every §8 check, then PENDING|EXPIRED|FAILED → PAID, BillingPayment, one pass (same transaction)
 *   complete + unpaid, PI failed → PENDING → FAILED
 *   expired (unpaid)            → PENDING → EXPIRED
 *   open, or async still pending → no change
 * A pass is granted ONLY through `grantPremiumPasses` (grantKey `purchase:<order>:<n>`), and only after every check passes.
 * Callers must hold the per-object lock for the session id (`lockStripeObject`); the wallet row, then the order row, are locked here
 * (the global lock order: wallet first, then order and grants).
 */

type Tx = Prisma.TransactionClient;

export type CheckoutOutcome =
  | "PAID" | "PAID_AFTER_CLOSURE" | "ALREADY_PAID" | "EXPIRED" | "FAILED" | "NO_CHANGE" | "AWAITING_PAYMENT"
  | "NOT_MAWICA_ORDER" | "LIVE_MODE" | "ORDER_MISMATCH" | "OWNERSHIP_MISMATCH" | "SESSION_STATE_MISMATCH" | "AMOUNT_MISMATCH"
  | "LINE_ITEMS_MISMATCH" | "PAYMENT_INTENT_MISMATCH" | "CHARGE_MISMATCH";

export type CheckoutApplyResult = { status: "PROCESSED" | "IGNORED"; outcome: CheckoutOutcome; orderId?: string };

const PAID_FAMILY = new Set(["PAID", "PARTIALLY_REFUNDED", "REFUNDED", "DISPUTED"]);
const WEBHOOK_ACTOR: Actor = { type: "SYSTEM", id: "stripe-webhook" };
const LOOKUP_KEY = CATALOGUE.find((e) => e.code === "premium_card")!.lookupKey;

type OrderRow = {
  id: string; accountId: string; status: string; kind: string; quantity: number; amountTotal: number; currency: string; stripePriceId: string;
  stripePaymentIntentId: string | null; fulfilledAt: Date | null; livemode: boolean; customerRef: string | null; walletClosed: boolean;
};

/** The same transaction-scoped advisory lock the webhook processor takes per Stripe object (process.ts): webhook and sweep serialise. */
export async function lockStripeObject(tx: Tx, objectId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${"stripe-object:" + objectId}, 0))`;
}

/** Whether a Checkout order exists for this session (cheap pre-check so foreign sessions never cost a Stripe call). */
export async function hasCheckoutOrder(tx: Pick<Tx, "$queryRaw">, sessionId: string): Promise<boolean> {
  const [r] = await tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM "BillingOrder" WHERE "stripeCheckoutSessionId" = ${sessionId} AND "stripePriceId" IS NOT NULL`;
  return r.n > 0;
}

async function lockOrder(tx: Tx, sessionId: string): Promise<OrderRow | null> {
  const [peek] = await tx.$queryRaw<{ accountId: string }[]>`
    SELECT "accountId"::text AS "accountId" FROM "BillingOrder" WHERE "stripeCheckoutSessionId" = ${sessionId} AND "stripePriceId" IS NOT NULL`;
  if (!peek) return null;
  // Wallet first (never throws here: a closed wallet still records the payment, see PAID_AFTER_CLOSURE).
  const [wallet] = await tx.$queryRaw<{ closedAt: Date | null }[]>`SELECT "closedAt" FROM "CreditAccount" WHERE id = ${peek.accountId}::uuid FOR NO KEY UPDATE`;
  const [o] = await tx.$queryRaw<Omit<OrderRow, "walletClosed">[]>`
    SELECT o.id::text, o."accountId"::text AS "accountId", o.status::text AS status, o.kind::text AS kind, o.quantity, o."amountTotal", o.currency,
           o."stripePriceId", o."stripePaymentIntentId", o."fulfilledAt", o.livemode, c."stripeCustomerRef" AS "customerRef"
      FROM "BillingOrder" o LEFT JOIN "BillingCustomer" c ON c.id = o."customerId"
     WHERE o."stripeCheckoutSessionId" = ${sessionId} FOR UPDATE OF o`;
  return o ? { ...o, walletClosed: !!wallet?.closedAt } : null;
}

const idOf = (v: unknown): string | null => (typeof v === "string" ? v : v && typeof v === "object" && typeof (v as { id?: unknown }).id === "string" ? (v as { id: string }).id : null);

/** Identity checks shared by every transition: the session is the one this order created, for this wallet's own Customer. */
async function identityProblem(tx: Tx, s: Stripe.Checkout.Session, o: OrderRow): Promise<CheckoutOutcome | null> {
  if (!modeMatches(s.livemode) || !modeMatches(o.livemode)) return "LIVE_MODE";
  if (o.kind !== "PREMIUM_PASS" || s.mode !== "payment") return "ORDER_MISMATCH";
  if (s.client_reference_id !== o.id || s.metadata?.mawica_order_id !== o.id) return "ORDER_MISMATCH";
  const own = await resolveOwnership(tx, s as unknown as Record<string, unknown>, billingLivemode());
  if (own.kind !== "owned" || own.accountId !== o.accountId) return "OWNERSHIP_MISMATCH";
  if (!o.customerRef || idOf(s.customer) !== o.customerRef) return "OWNERSHIP_MISMATCH";
  return null;
}

/** §8 checks 4–8 on a session that reports paid. Returns the verified PaymentIntent and Charge, or the first problem. */
function verifyPayment(s: Stripe.Checkout.Session, o: OrderRow): { problem: CheckoutOutcome } | { pi: Stripe.PaymentIntent; charge: Stripe.Charge } {
  if (s.status !== "complete" || s.payment_status !== "paid") return { problem: "SESSION_STATE_MISMATCH" };
  if (s.amount_total !== o.amountTotal || s.currency !== o.currency || o.amountTotal !== 299 || o.currency !== "aud") return { problem: "AMOUNT_MISMATCH" };
  const items = s.line_items?.data ?? [];
  const item = items[0];
  if (items.length !== 1 || s.line_items?.has_more || item.quantity !== 1 || item.price?.id !== o.stripePriceId || item.price?.lookup_key !== LOOKUP_KEY
    || item.amount_total !== o.amountTotal || item.currency !== o.currency) return { problem: "LINE_ITEMS_MISMATCH" };
  const pi = s.payment_intent;
  if (!pi || typeof pi === "string") return { problem: "PAYMENT_INTENT_MISMATCH" };
  if (!modeMatches(pi.livemode) || pi.status !== "succeeded" || pi.amount_received !== o.amountTotal || pi.currency !== o.currency || idOf(pi.customer) !== o.customerRef
    || pi.metadata?.mawica_order_id !== o.id) return { problem: "PAYMENT_INTENT_MISMATCH" };
  if (o.stripePaymentIntentId && o.stripePaymentIntentId !== pi.id) return { problem: "PAYMENT_INTENT_MISMATCH" };
  const charge = pi.latest_charge;
  if (!charge || typeof charge === "string") return { problem: "CHARGE_MISMATCH" };
  if (!modeMatches(charge.livemode) || !charge.paid || !charge.captured || charge.status !== "succeeded" || charge.amount !== o.amountTotal || charge.currency !== o.currency
    || idOf(charge.payment_intent) !== pi.id) return { problem: "CHARGE_MISMATCH" };
  return { pi, charge };
}

function refused(outcome: CheckoutOutcome, orderId?: string): CheckoutApplyResult {
  // Audit trail for every refusal (allow-listed fields only: no ids beyond the outcome code, no amounts, no customer data).
  logWebhook("warn", "checkout session not applied", { outcome, code: "E2B_CHECKOUT" });
  return { status: "IGNORED", outcome, orderId };
}

async function markPaid(tx: Tx, o: OrderRow, pi: Stripe.PaymentIntent, charge: Stripe.Charge, eventAt: Date | null): Promise<CheckoutApplyResult> {
  const paidAt = new Date(charge.created * 1000);
  if (!PAID_FAMILY.has(o.status)) {
    const reason = o.walletClosed ? "PAID_AFTER_CLOSURE" : o.status === "PENDING" ? null : `PAID_AFTER_${o.status}`;
    const n = await tx.$executeRaw`
      UPDATE "BillingOrder" SET status = 'PAID', "stripePaymentIntentId" = ${pi.id}, "paidAt" = ${paidAt}, "statusReason" = ${reason},
             "lastStripeEventAt" = COALESCE(${eventAt}, "lastStripeEventAt"), "updatedAt" = now()
       WHERE id = ${o.id}::uuid AND status IN ('PENDING','EXPIRED','FAILED')`;
    if (n !== 1) throw new Error("checkout order changed under lock"); // impossible while the row lock is held: retry
  }
  await tx.$executeRaw`
    INSERT INTO "BillingPayment" ("accountId","orderId","stripeChargeId","stripePaymentIntentId",amount,currency,"paidAt",livemode,"updatedAt")
    VALUES (${o.accountId}::uuid, ${o.id}::uuid, ${charge.id}, ${pi.id}, ${charge.amount}, ${charge.currency}, ${paidAt}, ${billingLivemode()}, now())
    ON CONFLICT ("stripeChargeId") DO NOTHING`;
  const [pay] = await tx.$queryRaw<{ orderId: string | null; accountId: string }[]>`
    SELECT "orderId"::text AS "orderId", "accountId"::text AS "accountId" FROM "BillingPayment" WHERE "stripeChargeId" = ${charge.id}`;
  if (pay.orderId !== o.id || pay.accountId !== o.accountId) throw new Error("charge already recorded for another order"); // never silently

  const already = PAID_FAMILY.has(o.status);
  if (o.walletClosed) {
    await openResolution(tx, { accountId: o.accountId, kind: "PAYMENT_AFTER_CLOSURE", dedupeKey: `after_closure:order:${o.id}`, now: new Date(), amountMinor: o.amountTotal });
    return { status: "PROCESSED", outcome: already ? "ALREADY_PAID" : "PAID_AFTER_CLOSURE", orderId: o.id };
  }
  // Re-running the grant for an already PAID order is a no-op (unique grantKey); it repairs a grant that never happened.
  if (o.status === "PAID" || !already) await grantPremiumPasses(tx, { orderId: o.id, paidAt: already && o.fulfilledAt ? o.fulfilledAt : paidAt, actor: WEBHOOK_ACTOR });
  return { status: "PROCESSED", outcome: already ? "ALREADY_PAID" : "PAID", orderId: o.id };
}

async function close(tx: Tx, o: OrderRow, to: "EXPIRED" | "FAILED", reason: string, eventAt: Date | null): Promise<CheckoutApplyResult> {
  const n = await tx.$executeRaw`
    UPDATE "BillingOrder" SET status = ${to}::"BillingOrderStatus", "statusReason" = ${reason}, "lastStripeEventAt" = COALESCE(${eventAt}, "lastStripeEventAt"), "updatedAt" = now()
     WHERE id = ${o.id}::uuid AND status = 'PENDING'`;
  return { status: "PROCESSED", outcome: n === 1 ? to : "NO_CHANGE", orderId: o.id };
}

/** Applies the session's current state to its order. `session` must be freshly retrieved with payment_intent.latest_charge and line_items. */
export async function applyCheckoutSession(tx: Tx, session: Stripe.Checkout.Session, opts: { eventAt?: Date | null } = {}): Promise<CheckoutApplyResult> {
  const eventAt = opts.eventAt ?? null;
  const order = await lockOrder(tx, session.id);
  if (!order) return { status: "IGNORED", outcome: "NOT_MAWICA_ORDER" };
  const identity = await identityProblem(tx, session, order);
  if (identity) return refused(identity, order.id);

  if (session.status === "complete" && session.payment_status === "paid") {
    const v = verifyPayment(session, order);
    if ("problem" in v) return refused(v.problem, order.id);
    return markPaid(tx, order, v.pi, v.charge, eventAt);
  }
  if (session.status === "complete") {
    const pi = session.payment_intent;
    const st = pi && typeof pi !== "string" ? pi.status : null;
    if (st === "requires_payment_method" || st === "canceled") return close(tx, order, "FAILED", "ASYNC_PAYMENT_FAILED", eventAt);
    return { status: "PROCESSED", outcome: "AWAITING_PAYMENT", orderId: order.id };
  }
  if (session.status === "expired") return close(tx, order, "EXPIRED", "SESSION_EXPIRED", eventAt);
  return { status: "PROCESSED", outcome: "NO_CHANGE", orderId: order.id };
}
