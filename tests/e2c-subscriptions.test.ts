import { readFileSync } from "node:fs";
import Stripe from "stripe";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { POST as webhook } from "@/app/api/stripe/webhook/route";
import { POST as subscribeRoute } from "@/app/api/billing/checkout/subscription/route";
import { GET as statusRoute } from "@/app/api/billing/subscription/route";
import { createSubscriptionCheckout, getOwnSubscriptionStatus, subscriptionCheckoutParams, SubscriptionCheckoutError } from "@/modules/billing/checkout/subscription";
import { SWEEP_MIN_AGE_MS } from "@/modules/billing/checkout/sweep";
import { allPurchasingDisabled, PAYMENT_GATES } from "@/modules/billing/flags";
import { reconcileAll } from "@/modules/billing/integrity";
import { clearPriceCache, type ResolvedPrice } from "@/modules/billing/prices";
import { subscriptionCheckoutOpen } from "@/modules/billing/purchase-gate";
import { __setStripeGatewayForTests } from "@/modules/billing/stripe-gateway";
import { invoiceFacts, statusFacts } from "@/modules/billing/subscriptions/adapter";
import { reconcileSubscriptions } from "@/modules/billing/subscriptions/sweep";
import { ensureWallet, walletSummary } from "@/modules/wallet/wallet";
import { fakeStripe, nowS, PRICES, seq } from "./stubs/fake-stripe-subscriptions";
vi.mock("next/server", async (importActual) => ({ ...(await importActual<typeof import("next/server")>()), connection: async () => undefined })); // authorizeBilling awaits connection() (request time only)

// E2C: Plus subscription Checkout, the Stripe → Mawica subscription adapter (through the real signed webhook route), the subscription
// sweep and the new reconciliation checks. Stripe is a fake gateway (no network); obviously fake Stripe-shaped ids only. The committed
// gates stay closed throughout: checkouts are created through the service's gate seam, which also proves that a subscription started
// while purchasing was open is still synced after it closes (D-3, applied to subscriptions).

const SECRET = "whsec_vitest_only_" + "e2ce2ce2ce2ce2ce2ce2ce2ce2ce2ce2c";
const PREFIX = `evt_vitest_e2c_${Date.now().toString(36)}_`;
const key = () => crypto.randomUUID().replace(/-/g, "");

function signedPost(event: object) {
  const payload = JSON.stringify(event);
  const sig = Stripe.webhooks.generateTestHeaderString({ payload, secret: SECRET });
  return webhook(new Request("http://localhost:3000/api/stripe/webhook", { method: "POST", headers: { "content-type": "application/json", "stripe-signature": sig }, body: payload }));
}
let ev = 0;
const sendEvent = async (type: string, object: Record<string, unknown>) => {
  const id = `${PREFIX}${++ev}`;
  const res = await signedPost({ id, object: "event", api_version: "2026-11-18.endive", created: nowS(), livemode: false, type, data: { object } });
  expect(res.status).toBe(200);
  return db.stripeEvent.findUniqueOrThrow({ where: { id } }).then((r) => ({ id, status: r.status, outcome: r.outcome }));
};

let fake: ReturnType<typeof fakeStripe>;
async function mkUser() {
  const id = crypto.randomUUID();
  const u = { id, email: `${id}@e2c.example.test`, emailVerified: true };
  await db.user.create({ data: { id, name: "", email: u.email, emailVerified: true } });
  const acc = await db.$transaction((tx) => ensureWallet(tx, u, new Date()));
  return { u, accountId: acc.id };
}
const open = { gateOpen: () => true, siteUrl: "http://localhost:3000" };
async function subscribe(interval: "month" | "year" = "month") {
  const { u, accountId } = await mkUser();
  const out = await createSubscriptionCheckout(u, { plan: "plus", interval }, { idempotencyKey: key(), ...open });
  const a = await db.subscriptionCheckout.findUniqueOrThrow({ where: { id: out.checkoutId } });
  return { u, accountId, checkoutId: out.checkoutId, sessionId: a.stripeCheckoutSessionId!, url: out.checkoutUrl };
}
const subObj = (subId: string) => ({ id: subId, object: "subscription", customer: fake.subs.get(subId)!.customer, metadata: fake.subs.get(subId)!.metadata });
const invObj = (invId: string) => ({ id: invId, object: "invoice", parent: { subscription_details: { subscription: fake.invoices.get(invId)!.sub, metadata: fake.subs.get(fake.invoices.get(invId)!.sub)!.metadata } } });
const local = (subId: string) => db.billingSubscription.findUnique({ where: { stripeSubscriptionId: subId } });
const problemsFor = async (refs: string[]) => (await db.$transaction((tx) => reconcileAll(tx, new Date()))).filter((p) => refs.includes(p.ref));

let savedSecret: string | undefined;
beforeAll(() => { savedSecret = process.env.STRIPE_WEBHOOK_SECRET; process.env.STRIPE_WEBHOOK_SECRET = SECRET; });
afterEach(() => { __setStripeGatewayForTests(null); clearPriceCache(); });
afterAll(async () => {
  if (savedSecret === undefined) delete process.env.STRIPE_WEBHOOK_SECRET; else process.env.STRIPE_WEBHOOK_SECRET = savedSecret;
  await db.$disconnect();
});
const install = () => { fake = fakeStripe(); __setStripeGatewayForTests(fake.gateway); };

describe("committed state: subscription purchasing is closed", () => {
  it("every gate is off; both routes answer 404 to everyone; the service refuses before any Stripe call", async () => {
    expect(allPurchasingDisabled()).toBe(true);
    expect(PAYMENT_GATES.subscriptions).toBe(false);
    expect(subscriptionCheckoutOpen()).toBe(false);
    const post = await subscribeRoute(new Request("http://localhost:3000/api/billing/checkout/subscription", { method: "POST", headers: { "content-type": "application/json", "idempotency-key": key() }, body: JSON.stringify({ plan: "plus", interval: "month" }) }));
    expect(post.status).toBe(404);
    expect((await statusRoute(new Request("http://localhost:3000/api/billing/subscription"))).status).toBe(404);
    install();
    const { u } = await mkUser();
    await expect(createSubscriptionCheckout(u, { plan: "plus", interval: "month" }, { idempotencyKey: key() })).rejects.toMatchObject({ code: "NOT_AVAILABLE", status: 404 });
    expect(fake.calls.create).toBe(0);
  });
});

describe("subscription Checkout creation", () => {
  it("uses exactly the approved session parameters: subscription mode, server price, card only, AUD only, no promotion codes, no trial", () => {
    const price: ResolvedPrice = { code: "plus_year", priceId: "price_x", productId: "mawica_plus", lookupKey: "k", amountCents: 6000, currency: "aud" };
    const p = subscriptionCheckoutParams({ checkoutId: "c1", accountId: "a1", price, customerRef: "cus_1", now: new Date(0), siteUrl: "https://x.test" });
    expect(p).toMatchObject({ mode: "subscription", line_items: [{ price: "price_x", quantity: 1 }], customer: "cus_1", client_reference_id: "c1", allowed_payment_method_types: ["card"], adaptive_pricing: { enabled: false }, allow_promotion_codes: false, expires_at: 31 * 60 });
    expect(p.subscription_data).toEqual({ metadata: { mawica_account_id: "a1", mawica_subscription_checkout_id: "c1", mawica_catalogue_code: "plus_year" } });
    expect(JSON.stringify(p)).not.toMatch(/trial|discount|coupon|[{,]"payment_method_types"/);
    expect(p.success_url).toBe("https://x.test/account/membership?checkout=c1");
  });

  it("creates one attempt and one session; the same key resumes it; another key for the same plan resumes the open session", async () => {
    install();
    const { u } = await mkUser();
    const k = key();
    const a = await createSubscriptionCheckout(u, { plan: "plus", interval: "month" }, { idempotencyKey: k, ...open });
    expect(a.replay).toBe(false);
    expect(new URL(a.checkoutUrl).host).toBe("checkout.stripe.com");
    const again = await createSubscriptionCheckout(u, { plan: "plus", interval: "month" }, { idempotencyKey: k, ...open });
    const other = await createSubscriptionCheckout(u, { plan: "plus", interval: "month" }, { idempotencyKey: key(), ...open });
    expect([again.checkoutId, other.checkoutId]).toEqual([a.checkoutId, a.checkoutId]);
    expect(fake.calls.create).toBe(1);
    await expect(createSubscriptionCheckout(u, { plan: "plus", interval: "year" }, { idempotencyKey: k, ...open })).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_REUSED" });
  });

  it("choosing the other interval replaces the open checkout: the old session is expired first, never two payable sessions", async () => {
    install();
    const { u, accountId } = await mkUser();
    const m = await createSubscriptionCheckout(u, { plan: "plus", interval: "month" }, { idempotencyKey: key(), ...open });
    const y = await createSubscriptionCheckout(u, { plan: "plus", interval: "year" }, { idempotencyKey: key(), ...open });
    expect(y.checkoutId).not.toBe(m.checkoutId);
    expect(fake.calls.expire).toBe(1);
    const rows = await db.subscriptionCheckout.findMany({ where: { accountId }, orderBy: { createdAt: "asc" } });
    expect(rows.map((r) => [r.status, r.statusReason, r.catalogueCode])).toEqual([["EXPIRED", "REPLACED", "plus_month"], ["OPEN", null, "plus_year"]]);
  });

  it("20 concurrent requests with one key create exactly one attempt and one session", async () => {
    install();
    const { u, accountId } = await mkUser();
    const k = key();
    const out = await Promise.all(Array.from({ length: 20 }, () => createSubscriptionCheckout(u, { plan: "plus", interval: "month" }, { idempotencyKey: k, ...open })));
    expect(new Set(out.map((o) => o.checkoutId)).size).toBe(1);
    expect(out.filter((o) => !o.replay)).toHaveLength(1);
    expect(await db.subscriptionCheckout.count({ where: { accountId } })).toBe(1);
    expect(new Set([...fake.sessions.keys()].filter((id) => fake.sessions.get(id)!.params.client_reference_id === out[0].checkoutId)).size).toBe(1);
  });

  it("a wallet with a membership that has not ended cannot start another; a closed wallet cannot subscribe", async () => {
    install();
    const s = await subscribe();
    const { subId } = fake.pay(s.sessionId);
    await sendEvent("checkout.session.completed", { id: s.sessionId, object: "checkout.session" });
    expect((await local(subId))!.entitlementState).toBe("ACTIVE");
    await expect(createSubscriptionCheckout(s.u, { plan: "plus", interval: "year" }, { idempotencyKey: key(), ...open })).rejects.toMatchObject({ code: "ALREADY_SUBSCRIBED", status: 409 });
    const c = await mkUser();
    await db.creditAccount.update({ where: { id: c.accountId }, data: { closedAt: new Date() } });
    await expect(createSubscriptionCheckout(c.u, { plan: "plus", interval: "month" }, { idempotencyKey: key(), ...open })).rejects.toThrow();
    expect(SubscriptionCheckoutError).toBeDefined();
  });
});

describe("activation through verified facts (webhook)", () => {
  it("checkout.session.completed → the subscription is mirrored and activated from its PAID first invoice: Plus 50 cards / 5 premium", async () => {
    install();
    const s = await subscribe();
    const { subId } = fake.pay(s.sessionId);
    const r = await sendEvent("checkout.session.completed", { id: s.sessionId, object: "checkout.session" });
    expect(r).toMatchObject({ status: "PROCESSED", outcome: "SYNCED" });
    const row = (await local(subId))!;
    expect(row).toMatchObject({ entitlementState: "ACTIVE", accountId: s.accountId, planKey: "plus", interval: "MONTH", catalogueCode: "plus_month", stripePriceId: PRICES.plus_month.id, livemode: false });
    expect(await db.subscriptionCheckout.findUniqueOrThrow({ where: { id: s.checkoutId } })).toMatchObject({ status: "COMPLETED", stripeSubscriptionId: subId });
    const w = await walletSummary(s.u);
    expect(w.plan.key).toBe("plus");
    expect(w.sends.limit).toBe(50);
    expect(w.premium.perPeriodLimit).toBe(5);
    expect(await getOwnSubscriptionStatus(s.u, s.checkoutId)).toMatchObject({ subscription: { plan: "plus", interval: "month", state: "ACTIVE", cancelAtPeriodEnd: false }, checkout: { status: "COMPLETED" } });
    expect(await problemsFor([s.checkoutId, row.id, s.accountId])).toEqual([]);
  });

  it("any delivery order converges: invoice.paid before checkout.session.completed, subscription.created in between; duplicates change nothing", async () => {
    install();
    const s = await subscribe("year");
    const { subId, invId } = fake.pay(s.sessionId);
    expect(await sendEvent("invoice.paid", invObj(invId))).toMatchObject({ status: "PROCESSED", outcome: "SYNCED" });
    expect(await sendEvent("customer.subscription.created", subObj(subId))).toMatchObject({ status: "PROCESSED", outcome: "NO_CHANGE" });
    expect(await sendEvent("checkout.session.completed", { id: s.sessionId, object: "checkout.session" })).toMatchObject({ status: "PROCESSED", outcome: "NO_CHANGE" });
    expect(await sendEvent("invoice.paid", invObj(invId))).toMatchObject({ status: "PROCESSED" });
    const row = (await local(subId))!;
    expect(row).toMatchObject({ entitlementState: "ACTIVE", interval: "YEAR" });
    expect(await db.subscriptionLifecycleEvent.count({ where: { subscriptionId: row.id, kind: "ACTIVATED" } })).toBe(1);
    expect(await db.billingSubscription.count({ where: { accountId: s.accountId } })).toBe(1);
  });

  it("renewal, failed renewal → 72 h grace, then recovery; cancellation scheduled and revoked; deletion ends it", async () => {
    install();
    const s = await subscribe();
    const { subId } = fake.pay(s.sessionId);
    await sendEvent("checkout.session.completed", { id: s.sessionId, object: "checkout.session" });
    const first = (await local(subId))!.paidThrough!;

    const fail = fake.renew(subId, false);
    expect(await sendEvent("invoice.payment_failed", invObj(fail))).toMatchObject({ outcome: "SYNCED" });
    const g = (await local(subId))!;
    expect(g.entitlementState).toBe("GRACE");
    expect(g.graceEndsAt!.getTime() - g.graceStartedAt!.getTime()).toBe(72 * 3_600_000);
    // The retry succeeds: same invoice now paid → recovered, coverage moves forward.
    Object.assign(fake.invoices.get(fail)!, { status: "paid", amountPaid: 1000, paidAt: nowS() });
    fake.subs.get(subId)!.status = "active";
    expect(await sendEvent("invoice.paid", invObj(fail))).toMatchObject({ outcome: "SYNCED" });
    const rec = (await local(subId))!;
    expect(rec.entitlementState).toBe("ACTIVE");
    expect(rec.paidThrough!.getTime()).toBeGreaterThan(first.getTime());

    Object.assign(fake.subs.get(subId)!, { cancelAtPeriodEnd: true, canceledAt: nowS() });
    await sendEvent("customer.subscription.updated", subObj(subId));
    expect((await local(subId))!.cancelAtPeriodEnd).toBe(true);
    expect((await getOwnSubscriptionStatus(s.u, null)).subscription?.state).toBe("CANCEL_SCHEDULED");
    Object.assign(fake.subs.get(subId)!, { cancelAtPeriodEnd: false });
    await sendEvent("customer.subscription.updated", subObj(subId));
    expect((await local(subId))!.cancelAtPeriodEnd).toBe(false);

    Object.assign(fake.subs.get(subId)!, { status: "canceled", endedAt: nowS() });
    await sendEvent("customer.subscription.deleted", subObj(subId));
    expect((await local(subId))!).toMatchObject({ entitlementState: "ENDED", endedReason: "BILLING_ENDED" });
    expect((await walletSummary(s.u)).plan.key).toBe("free");
  });

  it("an initial payment that never succeeds ends the subscription as INITIAL_PAYMENT_FAILED without any paid allowance", async () => {
    install();
    const s = await subscribe();
    const { subId, invId } = fake.pay(s.sessionId, { paid: false });
    await sendEvent("invoice.payment_failed", invObj(invId));
    expect((await local(subId))!.entitlementState).toBe("PENDING");
    Object.assign(fake.subs.get(subId)!, { status: "incomplete_expired", endedAt: nowS() });
    await sendEvent("customer.subscription.updated", subObj(subId));
    expect((await local(subId))!).toMatchObject({ entitlementState: "ENDED", endedReason: "INITIAL_PAYMENT_FAILED" });
    expect((await walletSummary(s.u)).plan.key).toBe("free");
  });
});

describe("refusals: nothing is mirrored or activated", () => {
  it("a subscription that did not come from a Mawica checkout keeps the Phase 2 behaviour and creates nothing", async () => {
    install();
    const subId = `sub_fake_foreign_${seq()}`;
    fake.subs.set(subId, { customer: "cus_fake_unknown", price: PRICES.plus_month.id, status: "active", cancelAtPeriodEnd: false, canceledAt: null, endedAt: null, latest: null, metadata: {} });
    const r = await sendEvent("customer.subscription.updated", subObj(subId));
    expect(r.outcome).toMatch(/^DEFERRED/);
    expect(await local(subId)).toBeNull();
    expect(fake.calls.retrieveSub).toBe(0);
  });

  it("a subscription whose customer maps to another wallet, a different price, or an invoice with the wrong amount is refused", async () => {
    install();
    const a = await subscribe();
    const b = await subscribe();
    const { subId } = fake.pay(a.sessionId);
    fake.subs.get(subId)!.customer = fake.sessions.get(b.sessionId)!.params.customer as string; // belongs to b's customer, claims a's attempt
    expect(await sendEvent("customer.subscription.updated", subObj(subId))).toMatchObject({ status: "IGNORED", outcome: "OWNERSHIP_MISMATCH" });
    expect(await local(subId)).toBeNull();

    const c = await subscribe();
    const paidC = fake.pay(c.sessionId);
    fake.subs.get(paidC.subId)!.price = PRICES.plus_year.id;
    expect(await sendEvent("customer.subscription.updated", subObj(paidC.subId))).toMatchObject({ status: "IGNORED", outcome: "PRICE_MISMATCH" });

    const d = await subscribe();
    const paidD = fake.pay(d.sessionId, { amount: 1 });
    expect(await sendEvent("invoice.paid", invObj(paidD.invId))).toMatchObject({ status: "IGNORED", outcome: "INVOICE_MISMATCH" });
    expect((await local(paidD.subId))!.entitlementState).toBe("PENDING");
  });

  it("pure fact builders: proration invoices are left to E2D; only differences become status facts", () => {
    const inv = { id: "in_1", livemode: false, currency: "aud", status: "paid", billing_reason: "subscription_update", amount_paid: 500, parent: { subscription_details: { subscription: "sub_1" } }, lines: { data: [] } } as unknown as Stripe.Invoice;
    expect(invoiceFacts(inv, { accountId: "a", subscriptionRef: "sub_1", priceId: "price_1", amount: 1000 }, new Date())).toBe("SKIP");
    const sub = { id: "sub_1", status: "active", cancel_at_period_end: false, cancel_at: null, canceled_at: null, ended_at: null, latest_invoice: null } as unknown as Stripe.Subscription;
    expect(statusFacts(sub, { accountId: "a", state: "ACTIVE", cancelAtPeriodEnd: false, paidThrough: null, graceInvoiceId: null }, new Date())).toEqual([]);
    expect(statusFacts({ ...sub, status: "unpaid" } as Stripe.Subscription, { accountId: "a", state: "GRACE", cancelAtPeriodEnd: false, paidThrough: null, graceInvoiceId: "in_9" }, new Date()).map((f) => f.kind)).toEqual(["ACCESS_SUSPENDED"]);
  });
});

describe("missed-webhook recovery and reconciliation", () => {
  it("with every webhook missed, the sweep mirrors and activates the subscription, and closes an expired checkout", async () => {
    install();
    const s = await subscribe();
    const { subId } = fake.pay(s.sessionId);
    const late = new Date(Date.now() + SWEEP_MIN_AGE_MS + 1_000);
    const r = await reconcileSubscriptions({ now: late, accountId: s.accountId });
    expect(r.errors).toBe(0);
    expect((await local(subId))!.entitlementState).toBe("ACTIVE");
    expect(await reconcileSubscriptions({ now: late, accountId: s.accountId })).toMatchObject({ errors: 0, outcomes: { NO_CHANGE: 1 } });

    const e = await subscribe();
    fake.sessions.get(e.sessionId)!.phase = "expired";
    await reconcileSubscriptions({ now: late, accountId: e.accountId });
    expect(await db.subscriptionCheckout.findUniqueOrThrow({ where: { id: e.checkoutId } })).toMatchObject({ status: "EXPIRED", statusReason: "SESSION_EXPIRED" });
  });

  it("a second paid subscription for a wallet that already has one is never absorbed: reconciliation reports it", async () => {
    install();
    const s = await subscribe();
    const first = fake.pay(s.sessionId);
    await sendEvent("checkout.session.completed", { id: s.sessionId, object: "checkout.session" });
    // A second attempt row for the same wallet (simulating a race that got past the checks), paid at Stripe.
    const cust = await db.billingCustomer.findFirstOrThrow({ where: { accountId: s.accountId } });
    const second = await db.subscriptionCheckout.create({ data: { accountId: s.accountId, customerId: cust.id, catalogueCode: "plus_month", stripePriceId: PRICES.plus_month.id, amountTotal: 1000, idempotencyKey: key(), requestHash: "h", livemode: false, status: "EXPIRED", stripeCheckoutSessionId: `cs_test_fake_${seq()}` } });
    const subId = `sub_fake_${seq()}`;
    fake.subs.set(subId, { customer: cust.stripeCustomerRef, price: PRICES.plus_month.id, status: "active", cancelAtPeriodEnd: false, canceledAt: null, endedAt: null, latest: null, metadata: { mawica_subscription_checkout_id: second.id, mawica_account_id: s.accountId } });
    expect(await sendEvent("customer.subscription.created", subObj(subId))).toMatchObject({ status: "IGNORED", outcome: "SECOND_LIVE_SUBSCRIPTION" });
    expect(await db.billingSubscription.count({ where: { accountId: s.accountId } })).toBe(1);
    expect((await local(first.subId))!.entitlementState).toBe("ACTIVE");
    expect((await problemsFor([second.id])).map((p) => p.check)).toEqual(["SUBSCRIPTION_CHECKOUT_UNLINKED"]);
  });
});

describe("boundaries", () => {
  it("the adapter changes the lifecycle only through applyBillingFactTx and never writes allowances, passes or the wallet plan directly", () => {
    const src = readFileSync("src/modules/billing/subscriptions/adapter.ts", "utf8");
    expect(src).toMatch(/applyBillingFactTx\(tx, f, opts\.now\)/);
    expect(src).not.toMatch(/INSERT INTO "CreditGrant"|creditGrant\.|grantPremiumPasses|reserveCredits|assignPlan|UPDATE "CreditAccount"|SET "entitlementState"|"paidThrough" =/);
    const gw = readFileSync("src/modules/billing/stripe-gateway.ts", "utf8");
    expect(gw).not.toMatch(/subscriptions\.create|invoices\.(pay|update|create)/);
    expect(src).not.toMatch(/createRefund|refunds\./); // E2E: refunds live in finance.ts only
    // E2D: the adapter only reads Stripe; subscription writes live in provider.ts.
    expect(src).not.toMatch(/updateSubscription|cancelSubscription|Schedule\(|createPortalSession/);
  });
});
