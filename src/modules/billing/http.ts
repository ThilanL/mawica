import "server-only";
import { allowedOrigins } from "@/lib/auth";
import { isAllowedOrigin } from "@/modules/auth/request";
import { getRequestUser, type SessionUser } from "@/modules/auth/session";
import { AccountClosedError } from "@/modules/wallet/engine";
import { hashFor } from "@/modules/security/client-hash";
import { hit } from "@/modules/security/rate-limit";
import { json } from "@/modules/scheduling/http";
import { BillingCustomerError } from "@/modules/billing/customers";
import { CheckoutError } from "@/modules/billing/checkout/premium-pass";
import { SubscriptionCheckoutError } from "@/modules/billing/checkout/subscription";
import { newPurchasesOpen, premiumBillingAvailable } from "@/modules/billing/purchase-gate";
import { prepareStagingSandbox, stagingUserAllowed } from "@/modules/billing/staging-sandbox";
import { StripeUnavailableError } from "@/modules/billing/stripe-gateway";
import { SubscriptionManageError } from "@/modules/billing/subscriptions/manage";
import { connection } from "next/server";

export { json };

/** While purchasing is closed (the committed state) every billing purchase route answers exactly like a route that does not exist. */
export function notFound(): Response {
  return json({ error: "Not found" }, 404);
}

/** P2C: the kill switch is closed. New purchases only; everything an existing customer needs keeps working. */
export function purchasesPaused(): Response {
  return json({ error: "New purchases are paused for a short while. No payment was taken, and everything you already have is unaffected: your cards, premium passes, credits and membership work as normal. Please try again later.", code: "PURCHASES_PAUSED" }, 503, { "Retry-After": "900" });
}

/**
 * Shared guard for the E2B billing routes. Order: purchase gate (closed → 404, nothing else is evaluated) → Origin (mutations) →
 * session (the user only ever comes from the session) → staging test-user allowlist (C-2; not on it → the same 404 as a closed gate)
 * → per-user rate limit. In staging the authoritative-account verification runs (cached) before the gate. No header other than
 * Origin (an extra refusal, never a permission) is read: Host, X-Forwarded-* and similar can neither open the gate nor pass the allowlist.
 * P2C: `gate` is the environment's billing path (premiumBillingAvailable by default; subscription routes pass
 * subscriptionManagementOpen). A route that starts a NEW purchase also passes `newPurchase: true`: while the kill switch is closed it
 * then answers 503 PURCHASES_PAUSED, after the session and rate-limit checks, so management routes keep working for existing customers.
 */
export async function authorizeBilling(request: Request, opts: { mutating: boolean; bucket: string; limit: number; gate?: () => boolean; newPurchase?: boolean }): Promise<{ user: SessionUser } | { response: Response }> {
  await connection(); // request time only: a build-time prerender of a GET route with the gate closed was cached as a 404 (3 Dec 2026)
  await prepareStagingSandbox();
  if (!(opts.gate ?? premiumBillingAvailable)()) return { response: notFound() }; // subscription routes pass subscriptionManagementOpen
  if (opts.mutating && !isAllowedOrigin(request.headers, allowedOrigins)) return { response: json({ error: "Forbidden" }, 403) };
  const user = await getRequestUser(request).catch(() => null);
  if (!user) return { response: json({ error: "Sign in required", code: "SIGN_IN_REQUIRED" }, 401) };
  if (!stagingUserAllowed(user)) return { response: notFound() };
  const rl = await hit(hashFor(`billing-${opts.bucket}`, user.id), opts.limit, 3600);
  if (!rl.allowed) return { response: json({ error: "Too many requests. Please try again shortly.", code: "RATE_LIMITED" }, 429, { "Retry-After": String(rl.retryAfterSeconds) }) };
  if (opts.newPurchase && !newPurchasesOpen()) return { response: purchasesPaused() };
  return { user };
}

const MESSAGES: Partial<Record<string, string>> = {
  NOT_AVAILABLE: "Not found",
  RESTORE_LOCKED: "Purchases are temporarily unavailable.",
  CATALOGUE_UNAVAILABLE: "Purchases are temporarily unavailable.",
  IDEMPOTENCY_KEY_REUSED: "That request key was already used for a different request.",
  INVALID_IDEMPOTENCY_KEY: "A valid Idempotency-Key header is required.",
  ALREADY_PAID: "This purchase is already paid.",
  ORDER_CLOSED: "This purchase has ended. Please start again.",
  PAYMENT_PROCESSING: "Your payment is being confirmed.",
  TOO_MANY_PENDING_ORDERS: "You have unfinished purchases. Complete or wait for them to expire first.",
  PROVIDER_RESPONSE_INVALID: "Purchases are temporarily unavailable.",
  ALREADY_SUBSCRIBED: "You already have a membership. Manage it from your account.",
  SUBSCRIPTION_PROCESSING: "Your membership payment is being confirmed.",
  CHECKOUT_CLOSED: "This checkout has ended. Please start again.",
  NO_SUBSCRIPTION: "You do not have a membership to change.",
  NO_CHANGE: "You are already on this plan.",
  CANCELLATION_SCHEDULED: "Your membership is set to end. Keep it first, then change it.",
  CHANGE_IN_PROGRESS: "A change to your membership is already being confirmed.",
  NOT_ALLOWED_IN_STATE: "Your membership cannot be changed right now.",
  UNSUPPORTED: "That change is not available.",
  KEY_REUSED: "That request key was already used for a different request.",
  PROVIDER_UNAVAILABLE: "Billing is temporarily unavailable. Please try again shortly.",
  NOT_CANCELLING: "Your membership is not set to end.",
  PORTAL_UNAVAILABLE: "Billing management is not available yet.",
  NO_BILLING_ACCOUNT: "There is no billing account to manage yet.",
  PURCHASES_PAUSED: "Upgrades are paused for a short while. No payment was taken, and your current membership, cards and passes are unaffected. You can still cancel or change at renewal. Please try again later.",
};

/** Maps billing errors to short, safe responses. Unknown errors become a generic 500 and are never echoed. */
export function billingErrorResponse(e: unknown): Response {
  if (e instanceof CheckoutError) {
    if (e.code === "NOT_AVAILABLE") return notFound();
    return json({ error: MESSAGES[e.code] ?? "Request refused", code: e.code, ...(e.orderId && (e.code === "ALREADY_PAID" || e.code === "PAYMENT_PROCESSING") ? { orderId: e.orderId } : {}) }, e.status);
  }
  if (e instanceof SubscriptionCheckoutError) {
    if (e.code === "NOT_AVAILABLE") return notFound();
    return json({ error: MESSAGES[e.code] ?? "Request refused", code: e.code, ...(e.checkoutId && e.code === "SUBSCRIPTION_PROCESSING" ? { checkoutId: e.checkoutId } : {}) }, e.status);
  }
  if (e instanceof SubscriptionManageError) {
    if (e.code === "NOT_FOUND") return notFound();
    return json({ error: MESSAGES[e.code] ?? "Request refused", code: e.code }, e.status);
  }
  if (e instanceof AccountClosedError) return json({ error: "This account is closed.", code: "ACCOUNT_CLOSED" }, 409);
  if (e instanceof BillingCustomerError) {
    if (e.code === "DELETION_IN_PROGRESS") return json({ error: "This account is being deleted.", code: "ACCOUNT_CLOSED" }, 409);
    return json({ error: "Purchases are temporarily unavailable.", code: "UNAVAILABLE" }, 503);
  }
  if (e instanceof StripeUnavailableError) return json({ error: "Purchases are temporarily unavailable.", code: "UNAVAILABLE" }, 503);
  console.error("billing request failed"); // generic on purpose: no identifiers, keys or amounts in logs
  return json({ error: "Something went wrong. Please try again." }, 500);
}
