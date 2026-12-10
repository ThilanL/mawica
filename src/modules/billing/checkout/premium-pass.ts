import "server-only";
import type Stripe from "stripe";
import { z } from "zod";
import { db } from "@/lib/db";
import { env } from "@/lib/env";
import { restoreLockActive } from "@/modules/account/restore-lock";
import { ensureBillingCustomer, type SessionUser } from "@/modules/billing/customers";
import { CatalogueUnavailableError, resolveCataloguePrice, type ResolvedPrice } from "@/modules/billing/prices";
import { premiumCheckoutOpen } from "@/modules/billing/purchase-gate";
import { stripeGateway } from "@/modules/billing/stripe-gateway";
import { assertWalletOpen, intentRefFor, requestHash } from "@/modules/wallet/engine";
import { IDEMPOTENCY_KEY_RE } from "@/modules/wallet/publish";
import { billingLivemode, modeMatches } from "@/modules/billing/mode";

/**
 * E2B phase B2: Premium Pass hosted Checkout creation (STRIPE-E2B-IMPLEMENTATION-PLAN.md §2, §6). Creates the internal order and a
 * Stripe Checkout Session for exactly one AUD 2.99 pass. It never grants anything: passes come only from the verified webhook
 * fulfilment (B3). Every value that matters (price, amount, currency, customer, wallet) comes from the server; the client chooses only
 * the purpose and, for a card purchase, the publish key of its own draft.
 */

export const premiumCheckoutSchema = z.discriminatedUnion("purpose", [
  z.object({ purpose: z.literal("general") }).strict(),
  z.object({ purpose: z.literal("card"), publishKey: z.string().regex(IDEMPOTENCY_KEY_RE) }).strict(),
]);
export type PremiumCheckoutInput = z.infer<typeof premiumCheckoutSchema>;

export type CheckoutErrorCode =
  | "NOT_AVAILABLE"
  | "INVALID_IDEMPOTENCY_KEY"
  | "RESTORE_LOCKED"
  | "CATALOGUE_UNAVAILABLE"
  | "IDEMPOTENCY_KEY_REUSED"
  | "ALREADY_PAID"
  | "ORDER_CLOSED"
  | "PAYMENT_PROCESSING"
  | "TOO_MANY_PENDING_ORDERS"
  | "PROVIDER_RESPONSE_INVALID";

const STATUS: Record<CheckoutErrorCode, number> = {
  NOT_AVAILABLE: 404, INVALID_IDEMPOTENCY_KEY: 400, RESTORE_LOCKED: 503, CATALOGUE_UNAVAILABLE: 503, IDEMPOTENCY_KEY_REUSED: 422, ALREADY_PAID: 409,
  ORDER_CLOSED: 409, PAYMENT_PROCESSING: 409, TOO_MANY_PENDING_ORDERS: 409, PROVIDER_RESPONSE_INVALID: 502,
};

export class CheckoutError extends Error {
  readonly status: number;
  constructor(readonly code: CheckoutErrorCode, readonly orderId?: string) {
    super(`Checkout refused: ${code}`);
    this.status = STATUS[code];
  }
}

/** D-5: Stripe's minimum session lifetime is 30 minutes; one extra minute absorbs clock skew between us and Stripe. */
export const CHECKOUT_LIFETIME_MS = 31 * 60_000;
/** D-6: at most this many open (unexpired) pending premium orders per wallet. */
export const MAX_PENDING_ORDERS = 3;
const CHECKOUT_HOST = "checkout.stripe.com";

export type CheckoutResult = { orderId: string; checkoutUrl: string; replay: boolean };
type Deps = { now?: Date; gateOpen?: () => boolean; siteUrl?: string };
type OrderRow = { id: string; status: string; requestHash: string; stripeCheckoutSessionId: string | null; checkoutExpiresAt: Date | null };

export function checkoutIdempotencyKey(orderId: string): string {
  return `mawica-checkout-${orderId}`;
}

/** Exactly the session parameters approved in the plan (§6). Exported for tests. */
export function premiumCheckoutParams(o: { orderId: string; accountId: string; price: ResolvedPrice; customerRef: string; now: Date; siteUrl: string }): Stripe.Checkout.SessionCreateParams {
  const metadata = { mawica_account_id: o.accountId, mawica_order_id: o.orderId, mawica_catalogue_code: o.price.code };
  return {
    mode: "payment",
    line_items: [{ price: o.price.priceId, quantity: 1 }],
    customer: o.customerRef,
    client_reference_id: o.orderId,
    metadata,
    payment_intent_data: { metadata },
    allowed_payment_method_types: ["card"], // D-4: cards only (no async methods in E2B)
    adaptive_pricing: { enabled: false }, // approved: Adaptive Pricing off (AUD only)
    expires_at: Math.floor((o.now.getTime() + CHECKOUT_LIFETIME_MS) / 1000),
    success_url: `${o.siteUrl}/account/purchase/success?order=${o.orderId}`,
    cancel_url: `${o.siteUrl}/account/purchase/cancelled?order=${o.orderId}`,
    submit_type: "pay",
    allow_promotion_codes: false,
  };
}

/** The session Stripe returned must be exactly the one we asked for; otherwise nothing is handed to the customer. */
function checkSession(s: Stripe.Checkout.Session, o: { orderId: string; customerRef: string; price: ResolvedPrice }): string | null {
  if (!modeMatches(s.livemode)) return null;
  if (s.mode !== "payment" || s.client_reference_id !== o.orderId || s.metadata?.mawica_order_id !== o.orderId) return null;
  const customer = typeof s.customer === "string" ? s.customer : s.customer?.id;
  if (customer !== o.customerRef) return null;
  if (s.amount_total !== o.price.amountCents || s.currency !== o.price.currency) return null;
  if (!s.url) return null;
  try { if (new URL(s.url).protocol !== "https:" || new URL(s.url).host !== CHECKOUT_HOST) return null; } catch { return null; }
  return s.url;
}

async function markExpired(orderId: string, reason: string): Promise<void> {
  await db.$executeRaw`
    UPDATE "BillingOrder" SET status = 'EXPIRED', "statusReason" = ${reason}, "updatedAt" = now() WHERE id = ${orderId}::uuid AND status = 'PENDING'`;
}

/** Re-opens an existing pending order's session (same purchase attempt): the open session's URL, or a clear refusal. */
async function resume(order: OrderRow, o: { customerRef: string; price: ResolvedPrice }): Promise<CheckoutResult> {
  const s = await stripeGateway().retrieveCheckoutSession(order.stripeCheckoutSessionId!);
  if (s.status === "open") {
    const url = checkSession(s, { orderId: order.id, ...o });
    if (!url) throw new CheckoutError("PROVIDER_RESPONSE_INVALID", order.id);
    return { orderId: order.id, checkoutUrl: url, replay: true };
  }
  if (s.status === "complete") throw new CheckoutError("PAYMENT_PROCESSING", order.id); // the verified webhook settles it
  await markExpired(order.id, "SESSION_EXPIRED");
  throw new CheckoutError("ORDER_CLOSED", order.id);
}

/**
 * Creates (or, for the same Idempotency-Key and body, resumes) a Premium Pass Checkout for the signed-in user.
 * Order: gate → restore lock → price (Stripe read) → own Customer (Stripe create, idempotent) → order (transaction) → session (Stripe
 * create with a per-order Idempotency-Key) → record the session (compare-and-set). Network calls never run inside a transaction.
 */
export async function createPremiumPassCheckout(user: SessionUser, input: PremiumCheckoutInput, opts: { idempotencyKey: string } & Deps): Promise<CheckoutResult> {
  const now = opts.now ?? new Date();
  if (!(opts.gateOpen ?? premiumCheckoutOpen)()) throw new CheckoutError("NOT_AVAILABLE");
  if (restoreLockActive()) throw new CheckoutError("RESTORE_LOCKED");
  if (!IDEMPOTENCY_KEY_RE.test(opts.idempotencyKey)) throw new CheckoutError("INVALID_IDEMPOTENCY_KEY");

  let price: ResolvedPrice;
  try { price = await resolveCataloguePrice("premium_card", now.getTime()); } catch (e) {
    if (e instanceof CatalogueUnavailableError) throw new CheckoutError("CATALOGUE_UNAVAILABLE");
    throw e;
  }
  const customer = await ensureBillingCustomer(user, now);
  const hash = requestHash({ kind: "premium_pass_checkout", ...input });

  const step = await db.$transaction(async (tx) => {
    await assertWalletOpen(tx, customer.accountId); // locks the wallet row: concurrent creations for one wallet serialise here
    const [existing] = await tx.$queryRaw<OrderRow[]>`
      SELECT id::text, status::text AS status, "requestHash", "stripeCheckoutSessionId", "checkoutExpiresAt"
        FROM "BillingOrder" WHERE "accountId" = ${customer.accountId}::uuid AND "idempotencyKey" = ${opts.idempotencyKey} FOR UPDATE`;
    if (existing) {
      if (existing.requestHash !== hash) throw new CheckoutError("IDEMPOTENCY_KEY_REUSED");
      if (existing.status === "PAID" || existing.status === "PARTIALLY_REFUNDED" || existing.status === "REFUNDED" || existing.status === "DISPUTED") throw new CheckoutError("ALREADY_PAID", existing.id);
      if (existing.status !== "PENDING") throw new CheckoutError("ORDER_CLOSED", existing.id);
      return { order: existing, created: false };
    }
    const [open] = await tx.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM "BillingOrder"
       WHERE "accountId" = ${customer.accountId}::uuid AND kind = 'PREMIUM_PASS' AND status = 'PENDING'
         AND ("checkoutExpiresAt" IS NULL OR "checkoutExpiresAt" > ${now})`;
    if (open.n >= MAX_PENDING_ORDERS) throw new CheckoutError("TOO_MANY_PENDING_ORDERS");
    const intentRef = input.purpose === "card" ? intentRefFor(customer.accountId, input.publishKey) : null;
    const [order] = await tx.$queryRaw<OrderRow[]>`
      INSERT INTO "BillingOrder" ("accountId","customerId",kind,"catalogueCode",quantity,"amountTotal",currency,status,"idempotencyKey","requestHash",
                                  "stripePriceId",purpose,"intentRef",livemode,"updatedAt")
      VALUES (${customer.accountId}::uuid, ${customer.billingCustomerId}::uuid, 'PREMIUM_PASS', ${price.code}, 1, ${price.amountCents}, ${price.currency}, 'PENDING',
              ${opts.idempotencyKey}, ${hash}, ${price.priceId}, ${input.purpose}, ${intentRef}, ${billingLivemode()}, now())
      RETURNING id::text, status::text AS status, "requestHash", "stripeCheckoutSessionId", "checkoutExpiresAt"`;
    return { order, created: true };
  });

  const ctx = { customerRef: customer.stripeCustomerRef, price };
  if (step.order.stripeCheckoutSessionId) return resume(step.order, ctx);

  const params = premiumCheckoutParams({ orderId: step.order.id, accountId: customer.accountId, price, customerRef: customer.stripeCustomerRef, now, siteUrl: opts.siteUrl ?? env.NEXT_PUBLIC_SITE_URL });
  const session = await stripeGateway().createCheckoutSession(params, checkoutIdempotencyKey(step.order.id));
  const url = checkSession(session, { orderId: step.order.id, ...ctx });
  if (!url) {
    await stripeGateway().expireCheckoutSession(session.id).catch(() => undefined); // best effort: never leave a payable session behind
    throw new CheckoutError("PROVIDER_RESPONSE_INVALID", step.order.id);
  }
  const expiresAt = new Date((session.expires_at ?? params.expires_at!) * 1000);
  const recorded = await db.$executeRaw`
    UPDATE "BillingOrder" SET "stripeCheckoutSessionId" = ${session.id}, "checkoutExpiresAt" = ${expiresAt}, "updatedAt" = now()
     WHERE id = ${step.order.id}::uuid AND status = 'PENDING' AND "stripeCheckoutSessionId" IS NULL`;
  if (recorded === 1) return { orderId: step.order.id, checkoutUrl: url, replay: !step.created };

  // A concurrent request for the same order recorded first. Stripe's per-order Idempotency-Key normally returns the same session.
  const [stored] = await db.$queryRaw<OrderRow[]>`
    SELECT id::text, status::text AS status, "requestHash", "stripeCheckoutSessionId", "checkoutExpiresAt" FROM "BillingOrder" WHERE id = ${step.order.id}::uuid`;
  if (stored.stripeCheckoutSessionId === session.id) return { orderId: stored.id, checkoutUrl: url, replay: true };
  await stripeGateway().expireCheckoutSession(session.id).catch(() => undefined);
  if (stored.status !== "PENDING" || !stored.stripeCheckoutSessionId) throw new CheckoutError(stored.status === "PAID" ? "ALREADY_PAID" : "ORDER_CLOSED", stored.id);
  return resume(stored, ctx);
}

export type OwnOrderStatus = { orderId: string; kind: string; status: string; purpose: string | null; createdAt: string; passGranted: boolean };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The signed-in user's OWN order, or null (another user's id is indistinguishable from a missing one). No Stripe ids or amounts. */
export async function getOwnOrderStatus(user: { id: string }, orderId: string): Promise<OwnOrderStatus | null> {
  if (!UUID_RE.test(orderId)) return null;
  const [row] = await db.$queryRaw<{ id: string; kind: string; status: string; purpose: string | null; createdAt: Date; passGranted: boolean }[]>`
    SELECT o.id::text, o.kind::text AS kind, o.status::text AS status, o.purpose, o."createdAt",
           EXISTS (SELECT 1 FROM "PremiumPass" p WHERE p."orderId" = o.id) AS "passGranted"
      FROM "BillingOrder" o JOIN "CreditAccount" a ON a.id = o."accountId"
     WHERE o.id = ${orderId}::uuid AND a."userId" = ${user.id}::uuid`;
  if (!row) return null;
  return { orderId: row.id, kind: row.kind, status: row.status, purpose: row.purpose, createdAt: row.createdAt.toISOString(), passGranted: row.passGranted };
}
