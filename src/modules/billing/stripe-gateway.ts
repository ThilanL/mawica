import "server-only";
import type Stripe from "stripe";
import { getStripe } from "@/lib/stripe";
import { sandboxTestClockId } from "@/modules/billing/purchase-gate";

/**
 * The ONLY Stripe calls the E2B Premium Pass and E2C subscription flows may make, behind one small interface so the services can be tested without the
 * network (tests install a fake through `__setStripeGatewayForTests`). Every call:
 *  - uses the server's restricted sandbox key (getStripe() returns null for anything else: sk_, live, organization, missing);
 *  - has an explicit timeout, so a slow Stripe call can never hold a database transaction open past its own limit;
 *  - is a read, or a write that carries a deterministic Stripe Idempotency-Key supplied by the caller.
 * E2D adds the subscription-management writes (update, cancel, schedules) and Customer Portal sessions; each is called only by
 * src/modules/billing/subscriptions/provider.ts, which checks Stripe's state first so a retry never repeats an effect.
 * E2E adds refund creation (staff-approved refunds only, through stripe-refunds.ts) and reads of refunds, charges and disputes.
 * There is deliberately no delete, payment, payout or dispute-response call here.
 */
export interface StripeGateway {
  listPricesByLookupKey(lookupKey: string): Promise<Stripe.Price[]>;
  /** `email`: the user's VERIFIED sign-in address only (P2E, owner decision O-7), so Stripe receipts and payment emails reach them. */
  createCustomer(params: { accountId: string; email?: string }, idempotencyKey: string): Promise<Stripe.Customer>;
  createCheckoutSession(params: Stripe.Checkout.SessionCreateParams, idempotencyKey: string): Promise<Stripe.Checkout.Session>;
  retrieveCheckoutSession(sessionId: string): Promise<Stripe.Checkout.Session>;
  expireCheckoutSession(sessionId: string): Promise<Stripe.Checkout.Session>;
  /**
   * P2D: one page of COMPLETED Checkout Sessions created at or after `createdGte` (Unix seconds), newest first. Read-only; used by
   * missing-webhook recovery to find paid sessions whose order was never settled. Not expanded: callers re-fetch before applying.
   */
  listCompletedCheckoutSessions(params: { createdGte: number; limit: number; startingAfter?: string }): Promise<{ data: Stripe.Checkout.Session[]; hasMore: boolean }>;
  /** E2C: the authoritative subscription (its single item's price expanded). */
  retrieveSubscription(subscriptionId: string): Promise<Stripe.Subscription>;
  /** E2C: the authoritative invoice (lines with their periods and prices). */
  retrieveInvoice(invoiceId: string): Promise<Stripe.Invoice>;
  /**
   * P2C (D4): one page (newest first) of a subscription's PAID invoices created at or after `createdGte` (unix seconds), ids and
   * statuses only (no expansion): reconciliation retrieves only the ones Mawica has not recorded as payments.
   */
  listPaidSubscriptionInvoices(subscriptionId: string, params: { createdGte: number; startingAfter?: string }): Promise<{ data: Stripe.Invoice[]; hasMore: boolean }>;
  /** E2D: plan/interval change or cancel-at-period-end on our own subscription. */
  updateSubscription(subscriptionId: string, params: Stripe.SubscriptionUpdateParams, idempotencyKey: string): Promise<Stripe.Subscription>;
  /** E2D: immediate cancellation without proration or a final invoice (approved policy for account deletion). */
  cancelSubscription(subscriptionId: string, idempotencyKey: string): Promise<Stripe.Subscription>;
  retrieveSubscriptionSchedule(scheduleId: string): Promise<Stripe.SubscriptionSchedule>;
  createSubscriptionSchedule(params: Stripe.SubscriptionScheduleCreateParams, idempotencyKey: string): Promise<Stripe.SubscriptionSchedule>;
  updateSubscriptionSchedule(scheduleId: string, params: Stripe.SubscriptionScheduleUpdateParams, idempotencyKey: string): Promise<Stripe.SubscriptionSchedule>;
  /** E2D: detaches a schedule, leaving the subscription on its current phase. */
  releaseSubscriptionSchedule(scheduleId: string, idempotencyKey: string): Promise<Stripe.SubscriptionSchedule>;
  /** E2D: a Customer Portal session for our own customer, with the owner-approved configuration. */
  createPortalSession(params: Stripe.BillingPortal.SessionCreateParams): Promise<Stripe.BillingPortal.Session>;
  /** E2E: a refund of an approved amount on one of our charges. */
  createRefund(params: { charge: string; amount: number; metadata: { mawica_refund_id: string } }, idempotencyKey: string): Promise<Stripe.Refund>;
  retrieveRefund(refundId: string): Promise<Stripe.Refund>;
  /** E2E: a charge with its refunds (for charge.refunded and the financial report). */
  retrieveCharge(chargeId: string): Promise<Stripe.Charge>;
  retrieveDispute(disputeId: string): Promise<Stripe.Dispute>;
  /** P2B: the account this key belongs to, as Stripe reports it (GET /v1/account): authenticated identity, never the key prefix. */
  retrieveOwnAccount(): Promise<Pick<Stripe.Account, "id" | "country" | "default_currency" | "charges_enabled">>;
}

export class StripeUnavailableError extends Error {
  constructor() { super("Stripe is not configured with a restricted key for this deployment's mode"); }
}

/** Per-request limit. Webhook re-fetches run before the claim transaction opens; a short limit keeps a slow Stripe read from stalling delivery. */
export const STRIPE_READ_TIMEOUT_MS = 8_000;
export const STRIPE_WRITE_TIMEOUT_MS = 15_000;

function client(): Stripe {
  // The test runner loads .env.local, which may hold a real sandbox key: tests must always install a fake (never the network).
  if (process.env.VITEST) throw new StripeUnavailableError();
  const stripe = getStripe();
  if (!stripe) throw new StripeUnavailableError();
  return stripe;
}

export const restrictedKeyGateway: StripeGateway = {
  async listPricesByLookupKey(lookupKey) {
    const res = await client().prices.list({ lookup_keys: [lookupKey], limit: 10, expand: ["data.product"] }, { timeout: STRIPE_READ_TIMEOUT_MS, maxNetworkRetries: 1 });
    return res.data;
  },
  async createCustomer({ accountId, email }, idempotencyKey) {
    // The opaque wallet id, plus (P2E, owner decision O-7, superseding E2B D-2 for email only) the user's verified email so Stripe can
    // send receipts and failed-payment emails. Never a name, address or phone. The caller passes an email only when it is verified.
    // P-3: a local sandbox window may bind new customers to a test clock (refused everywhere else; see sandboxTestClockId).
    const testClock = sandboxTestClockId();
    return client().customers.create(
      { description: "Mawica wallet", metadata: { mawica_account_id: accountId }, ...(email ? { email } : {}), ...(testClock ? { test_clock: testClock } : {}) },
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
  async listCompletedCheckoutSessions({ createdGte, limit, startingAfter }) {
    const res = await client().checkout.sessions.list(
      { created: { gte: createdGte }, status: "complete", limit: Math.min(Math.max(limit, 1), 100), ...(startingAfter ? { starting_after: startingAfter } : {}) },
      { timeout: STRIPE_READ_TIMEOUT_MS, maxNetworkRetries: 1 },
    );
    return { data: res.data, hasMore: res.has_more };
  },
  async retrieveSubscription(subscriptionId) {
    return client().subscriptions.retrieve(subscriptionId, { expand: ["items.data.price"] }, { timeout: STRIPE_READ_TIMEOUT_MS, maxNetworkRetries: 1 });
  },
  async retrieveInvoice(invoiceId) {
    // E2E: payments (with their PaymentIntent) so a paid subscription invoice can be recorded as a BillingPayment.
    return client().invoices.retrieve(invoiceId, { expand: ["lines.data", "payments.data.payment.payment_intent"] }, { timeout: STRIPE_READ_TIMEOUT_MS, maxNetworkRetries: 1 });
  },
  async listPaidSubscriptionInvoices(subscriptionId, { createdGte, startingAfter }) {
    const res = await client().invoices.list(
      { subscription: subscriptionId, status: "paid", created: { gte: createdGte }, limit: 100, ...(startingAfter ? { starting_after: startingAfter } : {}) },
      { timeout: STRIPE_READ_TIMEOUT_MS, maxNetworkRetries: 1 },
    );
    return { data: res.data, hasMore: res.has_more };
  },
  async updateSubscription(subscriptionId, params, idempotencyKey) {
    return client().subscriptions.update(subscriptionId, params, { idempotencyKey, timeout: STRIPE_WRITE_TIMEOUT_MS });
  },
  async cancelSubscription(subscriptionId, idempotencyKey) {
    return client().subscriptions.cancel(subscriptionId, { prorate: false, invoice_now: false }, { idempotencyKey, timeout: STRIPE_WRITE_TIMEOUT_MS });
  },
  async retrieveSubscriptionSchedule(scheduleId) {
    return client().subscriptionSchedules.retrieve(scheduleId, {}, { timeout: STRIPE_READ_TIMEOUT_MS, maxNetworkRetries: 1 });
  },
  async createSubscriptionSchedule(params, idempotencyKey) {
    return client().subscriptionSchedules.create(params, { idempotencyKey, timeout: STRIPE_WRITE_TIMEOUT_MS });
  },
  async updateSubscriptionSchedule(scheduleId, params, idempotencyKey) {
    return client().subscriptionSchedules.update(scheduleId, params, { idempotencyKey, timeout: STRIPE_WRITE_TIMEOUT_MS });
  },
  async releaseSubscriptionSchedule(scheduleId, idempotencyKey) {
    return client().subscriptionSchedules.release(scheduleId, {}, { idempotencyKey, timeout: STRIPE_WRITE_TIMEOUT_MS });
  },
  async createPortalSession(params) {
    return client().billingPortal.sessions.create(params, { timeout: STRIPE_WRITE_TIMEOUT_MS });
  },
  async createRefund(params, idempotencyKey) {
    return client().refunds.create({ charge: params.charge, amount: params.amount, metadata: { ...params.metadata } }, { idempotencyKey, timeout: STRIPE_WRITE_TIMEOUT_MS });
  },
  async retrieveRefund(refundId) {
    return client().refunds.retrieve(refundId, {}, { timeout: STRIPE_READ_TIMEOUT_MS, maxNetworkRetries: 1 });
  },
  async retrieveCharge(chargeId) {
    return client().charges.retrieve(chargeId, { expand: ["refunds"] }, { timeout: STRIPE_READ_TIMEOUT_MS, maxNetworkRetries: 1 });
  },
  async retrieveDispute(disputeId) {
    return client().disputes.retrieve(disputeId, {}, { timeout: STRIPE_READ_TIMEOUT_MS, maxNetworkRetries: 1 });
  },
  async retrieveOwnAccount() {
    const a = await client().accounts.retrieveCurrent(undefined, { timeout: STRIPE_READ_TIMEOUT_MS, maxNetworkRetries: 1 });
    return { id: a.id, country: a.country, default_currency: a.default_currency, charges_enabled: a.charges_enabled };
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
