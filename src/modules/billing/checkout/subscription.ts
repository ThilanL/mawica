import "server-only";
import type Stripe from "stripe";
import { z } from "zod";
import { db } from "@/lib/db";
import { env } from "@/lib/env";
import { restoreLockActive } from "@/modules/account/restore-lock";
import type { CatalogueCode } from "@/modules/billing/catalogue";
import { ensureBillingCustomer, type SessionUser } from "@/modules/billing/customers";
import { CHECKOUT_LIFETIME_MS } from "@/modules/billing/checkout/premium-pass";
import { CatalogueUnavailableError, resolveCataloguePrice, type ResolvedPrice } from "@/modules/billing/prices";
import { subscriptionCheckoutOpen } from "@/modules/billing/purchase-gate";
import { stripeGateway } from "@/modules/billing/stripe-gateway";
import { assertWalletOpen, requestHash } from "@/modules/wallet/engine";
import { lifecycleStateOf } from "@/modules/billing/lifecycle-core";
import { IDEMPOTENCY_KEY_RE } from "@/modules/wallet/publish";
import { billingLivemode } from "@/modules/billing/mode";
import { modeMatches } from "@/modules/billing/mode";

/**
 * E2C: Plus subscription hosted Checkout (master plan §5). Creates a SubscriptionCheckout attempt and a `mode: "subscription"`
 * Checkout Session for plus_month or plus_year. It never activates anything: the subscription record and every entitlement come only
 * from the verified, re-fetched Stripe subscription and invoices (subscriptions/adapter.ts → Phase 3C applyBillingFact).
 * The client chooses only the plan interval; price, amount, currency, customer and wallet come from the server.
 */

export const subscriptionCheckoutSchema = z.object({ plan: z.literal("plus"), interval: z.enum(["month", "year"]) }).strict();
export type SubscriptionCheckoutInput = z.infer<typeof subscriptionCheckoutSchema>;

export type SubscriptionCheckoutErrorCode =
  | "NOT_AVAILABLE"
  | "INVALID_IDEMPOTENCY_KEY"
  | "RESTORE_LOCKED"
  | "CATALOGUE_UNAVAILABLE"
  | "IDEMPOTENCY_KEY_REUSED"
  | "ALREADY_SUBSCRIBED"
  | "SUBSCRIPTION_PROCESSING"
  | "CHECKOUT_CLOSED"
  | "PROVIDER_RESPONSE_INVALID";

const STATUS: Record<SubscriptionCheckoutErrorCode, number> = {
  NOT_AVAILABLE: 404, INVALID_IDEMPOTENCY_KEY: 400, RESTORE_LOCKED: 503, CATALOGUE_UNAVAILABLE: 503, IDEMPOTENCY_KEY_REUSED: 422,
  ALREADY_SUBSCRIBED: 409, SUBSCRIPTION_PROCESSING: 409, CHECKOUT_CLOSED: 409, PROVIDER_RESPONSE_INVALID: 502,
};

export class SubscriptionCheckoutError extends Error {
  readonly status: number;
  constructor(readonly code: SubscriptionCheckoutErrorCode, readonly checkoutId?: string) {
    super(`Subscription checkout refused: ${code}`);
    this.status = STATUS[code];
  }
}

const CHECKOUT_HOST = "checkout.stripe.com";
export type SubscriptionCheckoutResult = { checkoutId: string; checkoutUrl: string; replay: boolean };
type Deps = { now?: Date; gateOpen?: () => boolean; siteUrl?: string };
type AttemptRow = { id: string; status: string; requestHash: string; catalogueCode: string; stripeCheckoutSessionId: string | null; checkoutExpiresAt: Date | null };

export function subscriptionCheckoutIdempotencyKey(checkoutId: string): string {
  return `mawica-sub-checkout-${checkoutId}`;
}

export function catalogueCodeFor(input: SubscriptionCheckoutInput): CatalogueCode {
  return input.interval === "month" ? "plus_month" : "plus_year";
}

/** The exact session parameters (exported for tests). No trial (D9), no promotion codes (Q9 unresolved → none), card only, AUD only. */
export function subscriptionCheckoutParams(o: { checkoutId: string; accountId: string; price: ResolvedPrice; customerRef: string; now: Date; siteUrl: string }): Stripe.Checkout.SessionCreateParams {
  const metadata = { mawica_account_id: o.accountId, mawica_subscription_checkout_id: o.checkoutId, mawica_catalogue_code: o.price.code };
  return {
    mode: "subscription",
    line_items: [{ price: o.price.priceId, quantity: 1 }],
    customer: o.customerRef,
    client_reference_id: o.checkoutId,
    metadata,
    subscription_data: { metadata },
    allowed_payment_method_types: ["card"],
    adaptive_pricing: { enabled: false },
    expires_at: Math.floor((o.now.getTime() + CHECKOUT_LIFETIME_MS) / 1000),
    success_url: `${o.siteUrl}/account/membership?checkout=${o.checkoutId}`,
    cancel_url: `${o.siteUrl}/account/membership?checkout=${o.checkoutId}&cancelled=1`,
    allow_promotion_codes: false,
  };
}

/** The session Stripe returned must be exactly the one we asked for; otherwise nothing is handed to the customer. */
export function checkSubscriptionSession(s: Stripe.Checkout.Session, o: { checkoutId: string; customerRef: string; price: ResolvedPrice }): string | null {
  if (!modeMatches(s.livemode)) return null;
  if (s.mode !== "subscription" || s.client_reference_id !== o.checkoutId || s.metadata?.mawica_subscription_checkout_id !== o.checkoutId) return null;
  const customer = typeof s.customer === "string" ? s.customer : s.customer?.id;
  if (customer !== o.customerRef) return null;
  if (s.amount_total !== o.price.amountCents || s.currency !== o.price.currency) return null;
  if (!s.url) return null;
  try { const u = new URL(s.url); if (u.protocol !== "https:" || u.host !== CHECKOUT_HOST) return null; } catch { return null; }
  return s.url;
}

async function closeAttempt(id: string, reason: string): Promise<void> {
  await db.$executeRaw`UPDATE "SubscriptionCheckout" SET status = 'EXPIRED', "statusReason" = ${reason}, "updatedAt" = now() WHERE id = ${id}::uuid AND status = 'OPEN'`;
}

/**
 * Creates (or, for the same Idempotency-Key and body, resumes) a Plus subscription Checkout for the signed-in user.
 * Another OPEN attempt of the same wallet is resumed when it is for the same plan and still open, and otherwise closed first (its
 * session expired at Stripe), so a wallet never has two payable subscription sessions. Network calls never run inside a transaction.
 */
export async function createSubscriptionCheckout(user: SessionUser, input: SubscriptionCheckoutInput, opts: { idempotencyKey: string } & Deps, depth = 0): Promise<SubscriptionCheckoutResult> {
  const now = opts.now ?? new Date();
  if (!(opts.gateOpen ?? subscriptionCheckoutOpen)()) throw new SubscriptionCheckoutError("NOT_AVAILABLE");
  if (restoreLockActive()) throw new SubscriptionCheckoutError("RESTORE_LOCKED");
  if (!IDEMPOTENCY_KEY_RE.test(opts.idempotencyKey)) throw new SubscriptionCheckoutError("INVALID_IDEMPOTENCY_KEY");
  const code = catalogueCodeFor(input);

  let price: ResolvedPrice;
  try { price = await resolveCataloguePrice(code, now.getTime()); } catch (e) {
    if (e instanceof CatalogueUnavailableError) throw new SubscriptionCheckoutError("CATALOGUE_UNAVAILABLE");
    throw e;
  }
  const customer = await ensureBillingCustomer(user, now);
  const hash = requestHash({ kind: "subscription_checkout", ...input });

  type Step = { kind: "attempt"; attempt: AttemptRow; created: boolean } | { kind: "other"; attempt: AttemptRow };
  const step: Step = await db.$transaction(async (tx) => {
    await assertWalletOpen(tx, customer.accountId); // locks the wallet row: concurrent requests of one wallet serialise here
    const [mine] = await tx.$queryRaw<AttemptRow[]>`
      SELECT id::text, status::text AS status, "requestHash", "catalogueCode", "stripeCheckoutSessionId", "checkoutExpiresAt"
        FROM "SubscriptionCheckout" WHERE "accountId" = ${customer.accountId}::uuid AND "idempotencyKey" = ${opts.idempotencyKey} FOR UPDATE`;
    if (mine) {
      if (mine.requestHash !== hash) throw new SubscriptionCheckoutError("IDEMPOTENCY_KEY_REUSED", mine.id);
      if (mine.status === "COMPLETED") throw new SubscriptionCheckoutError("SUBSCRIPTION_PROCESSING", mine.id);
      if (mine.status === "EXPIRED") throw new SubscriptionCheckoutError("CHECKOUT_CLOSED", mine.id);
      return { kind: "attempt", attempt: mine, created: false };
    }
    // One subscription per wallet: anything not ENDED (pending, active, grace, suspended) is still a live Stripe subscription.
    const [live] = await tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM "BillingSubscription" WHERE "accountId" = ${customer.accountId}::uuid AND "entitlementState" <> 'ENDED'`;
    if (live.n > 0) throw new SubscriptionCheckoutError("ALREADY_SUBSCRIBED");
    const [other] = await tx.$queryRaw<AttemptRow[]>`
      SELECT id::text, status::text AS status, "requestHash", "catalogueCode", "stripeCheckoutSessionId", "checkoutExpiresAt"
        FROM "SubscriptionCheckout" WHERE "accountId" = ${customer.accountId}::uuid AND status = 'OPEN' FOR UPDATE`;
    if (other) {
      if (other.checkoutExpiresAt && other.checkoutExpiresAt <= now) {
        await tx.$executeRaw`UPDATE "SubscriptionCheckout" SET status = 'EXPIRED', "statusReason" = 'SESSION_EXPIRED', "updatedAt" = now() WHERE id = ${other.id}::uuid AND status = 'OPEN'`;
      } else {
        return { kind: "other", attempt: other };
      }
    }
    const [row] = await tx.$queryRaw<AttemptRow[]>`
      INSERT INTO "SubscriptionCheckout" ("accountId","customerId","catalogueCode","stripePriceId","amountTotal",currency,"idempotencyKey","requestHash",livemode,"updatedAt")
      VALUES (${customer.accountId}::uuid, ${customer.billingCustomerId}::uuid, ${code}, ${price.priceId}, ${price.amountCents}, ${price.currency}, ${opts.idempotencyKey}, ${hash}, ${billingLivemode()}, now())
      RETURNING id::text, status::text AS status, "requestHash", "catalogueCode", "stripeCheckoutSessionId", "checkoutExpiresAt"`;
    return { kind: "attempt", attempt: row, created: true };
  }, { timeout: 15_000, maxWait: 15_000 });

  if (step.kind === "other") {
    const o = step.attempt;
    if (o.stripeCheckoutSessionId) {
      const s = await stripeGateway().retrieveCheckoutSession(o.stripeCheckoutSessionId);
      if (s.status === "complete") throw new SubscriptionCheckoutError("SUBSCRIPTION_PROCESSING", o.id); // the verified webhook settles it
      if (s.status === "open" && o.catalogueCode === code) {
        const url = checkSubscriptionSession(s, { checkoutId: o.id, customerRef: customer.stripeCustomerRef, price });
        if (!url) throw new SubscriptionCheckoutError("PROVIDER_RESPONSE_INVALID", o.id);
        return { checkoutId: o.id, checkoutUrl: url, replay: true };
      }
      if (s.status === "open") {
        const after = await stripeGateway().expireCheckoutSession(o.stripeCheckoutSessionId); // a different plan replaces it
        if (after.status === "complete") throw new SubscriptionCheckoutError("SUBSCRIPTION_PROCESSING", o.id);
      }
      await closeAttempt(o.id, o.catalogueCode === code ? "SESSION_EXPIRED" : "REPLACED");
    } else {
      await closeAttempt(o.id, "NO_SESSION"); // its creation never reached Stripe (or failed): nothing payable exists
    }
    if (depth > 0) throw new SubscriptionCheckoutError("SUBSCRIPTION_PROCESSING", o.id);
    return createSubscriptionCheckout(user, input, opts, depth + 1);
  }

  const attempt = step.attempt;
  if (attempt.stripeCheckoutSessionId) {
    const s = await stripeGateway().retrieveCheckoutSession(attempt.stripeCheckoutSessionId);
    if (s.status === "open") {
      const url = checkSubscriptionSession(s, { checkoutId: attempt.id, customerRef: customer.stripeCustomerRef, price });
      if (!url) throw new SubscriptionCheckoutError("PROVIDER_RESPONSE_INVALID", attempt.id);
      return { checkoutId: attempt.id, checkoutUrl: url, replay: true };
    }
    if (s.status === "complete") throw new SubscriptionCheckoutError("SUBSCRIPTION_PROCESSING", attempt.id);
    await closeAttempt(attempt.id, "SESSION_EXPIRED");
    throw new SubscriptionCheckoutError("CHECKOUT_CLOSED", attempt.id);
  }

  const siteUrl = (opts.siteUrl ?? env.NEXT_PUBLIC_SITE_URL).replace(/\/$/, "");
  const params = subscriptionCheckoutParams({ checkoutId: attempt.id, accountId: customer.accountId, price, customerRef: customer.stripeCustomerRef, now, siteUrl });
  const session = await stripeGateway().createCheckoutSession(params, subscriptionCheckoutIdempotencyKey(attempt.id));
  const url = checkSubscriptionSession(session, { checkoutId: attempt.id, customerRef: customer.stripeCustomerRef, price });
  if (!url) {
    await stripeGateway().expireCheckoutSession(session.id).catch(() => undefined); // best effort: never leave a payable stray session
    await closeAttempt(attempt.id, "PROVIDER_RESPONSE_INVALID");
    throw new SubscriptionCheckoutError("PROVIDER_RESPONSE_INVALID", attempt.id);
  }
  const expiresAt = new Date((session.expires_at ?? Math.floor((now.getTime() + CHECKOUT_LIFETIME_MS) / 1000)) * 1000);
  const recorded = await db.$executeRaw`
    UPDATE "SubscriptionCheckout" SET "stripeCheckoutSessionId" = ${session.id}, "checkoutExpiresAt" = ${expiresAt}, "updatedAt" = now()
     WHERE id = ${attempt.id}::uuid AND status = 'OPEN' AND "stripeCheckoutSessionId" IS NULL`;
  if (recorded === 1) return { checkoutId: attempt.id, checkoutUrl: url, replay: !step.created };
  // A concurrent request with the same key recorded it first (Stripe's idempotency returned the same session to both).
  const [stored] = await db.$queryRaw<{ session: string | null; status: string }[]>`
    SELECT "stripeCheckoutSessionId" AS session, status::text AS status FROM "SubscriptionCheckout" WHERE id = ${attempt.id}::uuid`;
  if (stored?.session === session.id && stored.status === "OPEN") return { checkoutId: attempt.id, checkoutUrl: url, replay: true };
  throw new SubscriptionCheckoutError(stored?.status === "COMPLETED" ? "SUBSCRIPTION_PROCESSING" : "CHECKOUT_CLOSED", attempt.id);
}

export type OwnSubscriptionStatus = {
  subscription: { plan: string; interval: "month" | "year"; state: string; paidThrough: string | null; cancelAtPeriodEnd: boolean; graceEndsAt: string | null } | null;
  /** Only when `checkoutId` names one of the caller's OWN attempts; otherwise omitted (no oracle for other users' ids). */
  checkout?: { status: "OPEN" | "COMPLETED" | "EXPIRED" };
};

/**
 * The signed-in user's own membership state (and, optionally, one of their own checkout attempts) for the membership page. The
 * wallet comes only from the session user; no Stripe ids, amounts or customer data are returned.
 */
export async function getOwnSubscriptionStatus(user: SessionUser, checkoutId: string | null, now = new Date()): Promise<OwnSubscriptionStatus> {
  return db.$transaction(async (tx) => {
    const [acc] = await tx.$queryRaw<{ id: string }[]>`SELECT id::text FROM "CreditAccount" WHERE "userId" = ${user.id}::uuid`;
    if (!acc) return { subscription: null };
    const [s] = await tx.$queryRaw<{ planKey: string; interval: string; state: string; paidThrough: Date | null; cancelAtPeriodEnd: boolean; graceEndsAt: Date | null; graceStartedAt: Date | null; graceInvoiceId: string | null; id: string; accountId: string; livemode: boolean; billingAnchor: Date | null; lastStripeEventAt: Date | null }[]>`
      SELECT id::text, "accountId"::text AS "accountId", "planKey", "interval"::text AS "interval", "entitlementState"::text AS state, livemode, "billingAnchor", "paidThrough",
             "graceStartedAt", "graceEndsAt", "graceInvoiceId", "cancelAtPeriodEnd", "lastStripeEventAt"
        FROM "BillingSubscription" WHERE "accountId" = ${acc.id}::uuid AND livemode = ${billingLivemode()} AND "entitlementState" <> 'ENDED'
       ORDER BY ("entitlementState" IN ('PENDING','ACTIVE','GRACE')) DESC, "updatedAt" DESC LIMIT 1`;
    const out: OwnSubscriptionStatus = {
      subscription: s ? {
        plan: s.planKey, interval: s.interval === "YEAR" ? "year" : "month", state: lifecycleStateOf(s as never, now),
        paidThrough: s.paidThrough?.toISOString() ?? null, cancelAtPeriodEnd: s.cancelAtPeriodEnd, graceEndsAt: s.graceEndsAt?.toISOString() ?? null,
      } : null,
    };
    if (checkoutId && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(checkoutId)) {
      const [c] = await tx.$queryRaw<{ status: "OPEN" | "COMPLETED" | "EXPIRED" }[]>`
        SELECT status::text AS status FROM "SubscriptionCheckout" WHERE id = ${checkoutId}::uuid AND "accountId" = ${acc.id}::uuid`;
      if (c) out.checkout = { status: c.status };
    }
    return out;
  });
}
