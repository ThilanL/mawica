import "server-only";
import type Stripe from "stripe";
import { getStripe } from "@/lib/stripe";

/**
 * The ONLY Stripe calls the E2B Premium Pass and E2C subscription flows may make, behind one small interface so the services can be tested without the
 * network (tests install a fake through `__setStripeGatewayForTests`). Every call:
 *  - uses the server's restricted sandbox key (getStripe() returns null for anything else: sk_, live, organization, missing);
 *  - has an explicit timeout, so a slow Stripe call can never hold a database transaction open past its own limit;
 *  - is a read, or a create that carries a deterministic Stripe Idempotency-Key supplied by the caller.
 * There is deliberately no update, delete, refund or payment call here.
 */
export interface StripeGateway {
  listPricesByLookupKey(lookupKey: string): Promise<Stripe.Price[]>;
  createCustomer(params: { accountId: string }, idempotencyKey: string): Promise<Stripe.Customer>;
  createCheckoutSession(params: Stripe.Checkout.SessionCreateParams, idempotencyKey: string): Promise<Stripe.Checkout.Session>;
  retrieveCheckoutSession(sessionId: string): Promise<Stripe.Checkout.Session>;
  expireCheckoutSession(sessionId: string): Promise<Stripe.Checkout.Session>;
  /** E2C: the authoritative subscription (its single item's price expanded). */
  retrieveSubscription(subscriptionId: string): Promise<Stripe.Subscription>;
  /** E2C: the authoritative invoice (lines with their periods and prices). */
  retrieveInvoice(invoiceId: string): Promise<Stripe.Invoice>;
}

export class StripeUnavailableError extends Error {
  constructor() { super("Stripe is not configured with a restricted sandbox key"); }
}

/** Per-request limit. Webhook re-fetches run inside a 15 s transaction, so reads must finish well within it. */
export const STRIPE_READ_TIMEOUT_MS = 8_000;
export const STRIPE_WRITE_TIMEOUT_MS = 15_000;

function client(): Stripe {
  const stripe = getStripe();
  if (!stripe) throw new StripeUnavailableError();
  return stripe;
}

export const restrictedKeyGateway: StripeGateway = {
  async listPricesByLookupKey(lookupKey) {
    const res = await client().prices.list({ lookup_keys: [lookupKey], limit: 10, expand: ["data.product"] }, { timeout: STRIPE_READ_TIMEOUT_MS, maxNetworkRetries: 1 });
    return res.data;
  },
  async createCustomer({ accountId }, idempotencyKey) {
    // Opaque wallet id only: no name, email or address is sent by Mawica (E2B decision D-2).
    return client().customers.create(
      { description: "Mawica wallet", metadata: { mawica_account_id: accountId } },
      { idempotencyKey, timeout: STRIPE_WRITE_TIMEOUT_MS },
    );
  },
  async createCheckoutSession(params, idempotencyKey) {
    return client().checkout.sessions.create(params, { idempotencyKey, timeout: STRIPE_WRITE_TIMEOUT_MS });
  },
  async retrieveCheckoutSession(sessionId) {
    return client().checkout.sessions.retrieve(sessionId, { expand: ["payment_intent", "payment_intent.latest_charge", "line_items"] }, { timeout: STRIPE_READ_TIMEOUT_MS, maxNetworkRetries: 1 });
  },
  async expireCheckoutSession(sessionId) {
    return client().checkout.sessions.expire(sessionId, {}, { timeout: STRIPE_WRITE_TIMEOUT_MS });
  },
  async retrieveSubscription(subscriptionId) {
    return client().subscriptions.retrieve(subscriptionId, { expand: ["items.data.price"] }, { timeout: STRIPE_READ_TIMEOUT_MS, maxNetworkRetries: 1 });
  },
  async retrieveInvoice(invoiceId) {
    return client().invoices.retrieve(invoiceId, { expand: ["lines.data"] }, { timeout: STRIPE_READ_TIMEOUT_MS, maxNetworkRetries: 1 });
  },
};

let active: StripeGateway = restrictedKeyGateway;

export function stripeGateway(): StripeGateway {
  return active;
}

/** Test seam: install a fake gateway (or restore the real one with null). Never called by application code. */
export function __setStripeGatewayForTests(gateway: StripeGateway | null): void {
  if (!process.env.VITEST) throw new Error("__setStripeGatewayForTests is only available under the test runner");
  active = gateway ?? restrictedKeyGateway;
}
