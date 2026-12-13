import Stripe from "stripe";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { POST as webhook } from "@/app/api/stripe/webhook/route";
import { createSubscriptionCheckout } from "@/modules/billing/checkout/subscription";
import { SWEEP_MIN_AGE_MS } from "@/modules/billing/checkout/sweep";
import { GRACE_HOURS, sweepLifecycle } from "@/modules/billing/lifecycle";
import { clearPriceCache } from "@/modules/billing/prices";
import { __setStripeGatewayForTests } from "@/modules/billing/stripe-gateway";
import { requestPlanChange } from "@/modules/billing/subscriptions/manage";
import { reconcileSubscriptions } from "@/modules/billing/subscriptions/sweep";
import { grantPremiumPasses } from "@/modules/wallet/passes";
import { ensureWallet, walletSummary } from "@/modules/wallet/wallet";
import { DAY, fakeStripe, nowS } from "./stubs/fake-stripe-subscriptions";

// P2C stream F: the Plus lifecycle end to end through the Stripe path (fake Stripe, signed webhooks, the subscription sweep and the
// lifecycle clock), with entitlements read at simulated later times. Owner decisions: 72 h grace from the first failure, then Free
// (suspended) while Stripe's Smart Retries continue; a verified late payment restores Plus (O-4); retries exhausted → Stripe ends the
// subscription → Free; annual allowances are granted month by month (O-1); welcome credits and passes survive every change.

const SECRET = "whsec_vitest_only_" + "p2fp2fp2fp2fp2fp2fp2fp2fp2fp2fp2f";
const PREFIX = `evt_vitest_p2f_${Date.now().toString(36)}_`;
const H = 3_600_000;
const key = () => crypto.randomUUID().replace(/-/g, "");
let ev = 0;
async function sendEvent(type: string, object: Record<string, unknown>, created = nowS()) {
  const id = `${PREFIX}${++ev}`;
  const payload = JSON.stringify({ id, object: "event", api_version: "2026-11-18.endive", created, livemode: false, type, data: { object } });
  const sig = Stripe.webhooks.generateTestHeaderString({ payload, secret: SECRET });
  const res = await webhook(new Request("http://localhost:3000/api/stripe/webhook", { method: "POST", headers: { "content-type": "application/json", "stripe-signature": sig }, body: payload }));
  expect(res.status).toBe(200);
  return db.stripeEvent.findUniqueOrThrow({ where: { id } }).then((r) => ({ status: r.status, outcome: r.outcome }));
}

let fake: ReturnType<typeof fakeStripe>;
const install = () => { fake = fakeStripe(); __setStripeGatewayForTests(fake.gateway); };

async function member(interval: "month" | "year" = "month") {
  const id = crypto.randomUUID();
  const u = { id, email: `${id}@p2f.example.test`, emailVerified: true };
  await db.user.create({ data: { id, name: "", email: u.email, emailVerified: true } });
  const acc = await db.$transaction((tx) => ensureWallet(tx, u, new Date()));
  // A pass bought before subscribing (it must survive every membership change).
  const order = await db.billingOrder.create({ data: { accountId: acc.id, kind: "PREMIUM_PASS", catalogueCode: "premium_card", amountTotal: 299, status: "PAID", idempotencyKey: key(), requestHash: "h", livemode: false } });
  await db.$transaction((tx) => grantPremiumPasses(tx, { orderId: order.id, paidAt: new Date(), actor: { type: "SYSTEM", id: "vitest" } }));
  const out = await createSubscriptionCheckout(u, { plan: "plus", interval }, { idempotencyKey: key(), gateOpen: () => true, siteUrl: "http://localhost:3000" });
  const a = await db.subscriptionCheckout.findUniqueOrThrow({ where: { id: out.checkoutId } });
  const { subId, invId } = fake.pay(a.stripeCheckoutSessionId!);
  await sendEvent("checkout.session.completed", { id: a.stripeCheckoutSessionId!, object: "checkout.session" });
  const sub = await db.billingSubscription.findUniqueOrThrow({ where: { stripeSubscriptionId: subId } });
  return { u, accountId: acc.id, subId, invId, sub };
}
const subObj = (subId: string) => ({ id: subId, object: "subscription", metadata: fake.subs.get(subId)!.metadata });
const invObj = (subId: string, id: string) => ({ id, object: "invoice", parent: { subscription_details: { subscription: subId, metadata: fake.subs.get(subId)!.metadata } } });
const local = (subId: string) => db.billingSubscription.findUniqueOrThrow({ where: { stripeSubscriptionId: subId } });
/** What the customer has at `at`: plan, monthly sends, premium allowance, welcome credit and passes. */
const wallet = async (u: { id: string; email: string; emailVerified: boolean }, at: Date) => {
  const w = await walletSummary(u, at);
  return { plan: w.plan.key, sends: w.sends.limit, premium: w.premium.perPeriodLimit, welcome: w.premium.welcomeCredit, passes: w.premium.passes };
};

let savedSecret: string | undefined;
beforeAll(() => { savedSecret = process.env.STRIPE_WEBHOOK_SECRET; process.env.STRIPE_WEBHOOK_SECRET = SECRET; });
afterEach(() => { __setStripeGatewayForTests(null); clearPriceCache(); });
afterAll(async () => {
  if (savedSecret === undefined) delete process.env.STRIPE_WEBHOOK_SECRET; else process.env.STRIPE_WEBHOOK_SECRET = savedSecret;
  await db.$disconnect();
});

describe("failed renewal: 72 h grace → suspended (Free) → a verified late payment restores Plus (O-4)", () => {
  it("monthly: Plus during grace, Free once the deadline passes (clock and read time agree), Plus again when a Smart Retry succeeds on day 10", async () => {
    install();
    const m = await member("month");
    expect(await wallet(m.u, new Date())).toEqual({ plan: "plus", sends: 50, premium: 5, welcome: 1, passes: 1 });
    const T = (await local(m.subId)).paidThrough!; // the renewal date
    const failed = fake.renew(m.subId, false);
    expect(await sendEvent("invoice.payment_failed", invObj(m.subId, failed), Math.floor(T.getTime() / 1000) + 60)).toMatchObject({ outcome: "SYNCED" });
    const g = await local(m.subId);
    expect(g).toMatchObject({ entitlementState: "GRACE", graceInvoiceId: failed });
    expect(g.graceStartedAt!.getTime()).toBe(T.getTime() + 60_000);
    expect(g.graceEndsAt!.getTime() - g.graceStartedAt!.getTime()).toBe(GRACE_HOURS * H);

    expect((await wallet(m.u, new Date(T.getTime() + 24 * H))).plan).toBe("plus"); // in grace: still Plus
    const afterGrace = new Date(g.graceEndsAt!.getTime() + 1);
    expect(await wallet(m.u, afterGrace)).toEqual({ plan: "free", sends: 10, premium: 0, welcome: 1, passes: 1 }); // read time: Free
    expect(await sweepLifecycle(afterGrace)).toBeGreaterThanOrEqual(1); // the clock records the suspension once
    expect(await local(m.subId)).toMatchObject({ entitlementState: "SUSPENDED" });
    expect(await db.notificationIntent.count({ where: { accountId: m.accountId, kind: "MEMBERSHIP_SUSPENDED" } })).toBe(1);
    await sweepLifecycle(new Date(afterGrace.getTime() + H));
    expect(await db.notificationIntent.count({ where: { accountId: m.accountId, kind: "MEMBERSHIP_SUSPENDED" } })).toBe(1);

    // Stripe keeps retrying (past_due); further failures change nothing and never extend the grace.
    fake.invoices.get(failed)!.attempts = 4;
    await sendEvent("invoice.payment_failed", invObj(m.subId, failed), Math.floor(T.getTime() / 1000) + 5 * 86_400);
    expect(await local(m.subId)).toMatchObject({ entitlementState: "SUSPENDED", graceEndsAt: g.graceEndsAt });

    // Day 10: the retry succeeds → a verified payment for the current period restores Plus.
    const day10 = Math.floor(T.getTime() / 1000) + 10 * 86_400;
    Object.assign(fake.invoices.get(failed)!, { status: "paid", amountPaid: 1000, paidAt: day10, attempts: 5 });
    fake.subs.get(m.subId)!.status = "active";
    expect(await sendEvent("invoice.paid", invObj(m.subId, failed), day10)).toMatchObject({ outcome: "SYNCED" });
    const r = await local(m.subId);
    expect(r).toMatchObject({ entitlementState: "ACTIVE", graceStartedAt: null, graceEndsAt: null, graceInvoiceId: null });
    expect(r.paidThrough!.getTime()).toBe(fake.invoices.get(failed)!.end * 1000);
    expect(await wallet(m.u, new Date(day10 * 1000 + H))).toEqual({ plan: "plus", sends: 50, premium: 5, welcome: 1, passes: 1 });
    expect(await db.billingPayment.count({ where: { stripeInvoiceId: failed } })).toBe(1);
  });

  it("a missed retry webhook is recovered by the sweep: Stripe says active and paid → Plus restored without any webhook", async () => {
    install();
    const m = await member("month");
    const T = (await local(m.subId)).paidThrough!;
    const failed = fake.renew(m.subId, false);
    await sendEvent("invoice.payment_failed", invObj(m.subId, failed), Math.floor(T.getTime() / 1000));
    await sweepLifecycle(new Date(T.getTime() + 4 * 24 * H));
    expect(await local(m.subId)).toMatchObject({ entitlementState: "SUSPENDED" });
    Object.assign(fake.invoices.get(failed)!, { status: "paid", amountPaid: 1000, paidAt: Math.floor(T.getTime() / 1000) + 9 * 86_400 });
    fake.subs.get(m.subId)!.status = "active";
    expect((await reconcileSubscriptions({ accountId: m.accountId, now: new Date(Date.now() + SWEEP_MIN_AGE_MS + 60_000) })).errors).toBe(0);
    expect(await local(m.subId)).toMatchObject({ entitlementState: "ACTIVE" });
  });

  it("Stripe marks the subscription unpaid (retries exhausted, kept open): suspended; paying the open invoice in the period restores it", async () => {
    install();
    const m = await member("year");
    const T = (await local(m.subId)).paidThrough!;
    const failed = fake.renew(m.subId, false);
    await sendEvent("invoice.payment_failed", invObj(m.subId, failed), Math.floor(T.getTime() / 1000));
    fake.subs.get(m.subId)!.status = "unpaid";
    await sendEvent("customer.subscription.updated", subObj(m.subId), Math.floor(T.getTime() / 1000) + 14 * 86_400);
    expect(await local(m.subId)).toMatchObject({ entitlementState: "SUSPENDED" });
    expect((await wallet(m.u, new Date(T.getTime() + 15 * 24 * H))).plan).toBe("free");
    const paidAt = Math.floor(T.getTime() / 1000) + 20 * 86_400;
    Object.assign(fake.invoices.get(failed)!, { status: "paid", amountPaid: 6000, paidAt });
    fake.subs.get(m.subId)!.status = "active";
    await sendEvent("invoice.paid", invObj(m.subId, failed), paidAt);
    expect(await local(m.subId)).toMatchObject({ entitlementState: "ACTIVE" });
    expect(await wallet(m.u, new Date(paidAt * 1000 + H))).toEqual({ plan: "plus", sends: 50, premium: 5, welcome: 1, passes: 1 });
  });

  it("retries exhausted and Stripe cancels: the membership ends, Free resumes, the welcome credit and the pass are kept", async () => {
    install();
    const m = await member("month");
    const T = (await local(m.subId)).paidThrough!;
    const failed = fake.renew(m.subId, false);
    await sendEvent("invoice.payment_failed", invObj(m.subId, failed), Math.floor(T.getTime() / 1000));
    const end = Math.floor(T.getTime() / 1000) + 14 * 86_400;
    Object.assign(fake.subs.get(m.subId)!, { status: "canceled", endedAt: end, canceledAt: end });
    await sendEvent("customer.subscription.deleted", subObj(m.subId), end);
    expect(await local(m.subId)).toMatchObject({ entitlementState: "ENDED", endedReason: "BILLING_ENDED" });
    expect(await wallet(m.u, new Date(end * 1000 + H))).toEqual({ plan: "free", sends: 10, premium: 0, welcome: 1, passes: 1 });
    // A late payment after the end never restores benefits: it is recorded for refund review.
    Object.assign(fake.invoices.get(failed)!, { status: "paid", amountPaid: 1000, paidAt: end + 86_400 });
    await sendEvent("invoice.paid", invObj(m.subId, failed), end + 86_400);
    expect(await local(m.subId)).toMatchObject({ entitlementState: "ENDED" });
    expect(await db.financialResolution.count({ where: { accountId: m.accountId, kind: "PAYMENT_AFTER_SUBSCRIPTION_END" } })).toBe(1);
  });
});

describe("annual Plus: the allowance is granted month by month (O-1)", () => {
  it("each month of the paid year gives 50 incl. 5 premium; nothing is granted upfront or beyond paid coverage", async () => {
    install();
    const m = await member("year");
    const anchor = (await local(m.subId)).billingAnchor!;
    for (const month of [0, 1, 5, 11]) {
      const at = new Date(anchor.getTime() + month * 31 * DAY * 1000 + H);
      if (at >= (await local(m.subId)).paidThrough!) break;
      expect(await wallet(m.u, at)).toMatchObject({ plan: "plus", sends: 50, premium: 5 });
    }
    const grants = await db.creditGrant.findMany({ where: { accountId: m.accountId, source: "SUBSCRIPTION_PERIOD" } });
    expect(grants.filter((g) => g.unit === "TOTAL").every((g) => g.amount === 50)).toBe(true);
    expect(grants.filter((g) => g.unit === "PREMIUM").every((g) => g.amount === 5)).toBe(true);
    expect(grants.filter((g) => g.unit === "TOTAL").length).toBeLessThanOrEqual(4); // only the months that were read, never 12 upfront
    expect(Math.max(...grants.map((g) => g.validTo!.getTime()))).toBeLessThanOrEqual((await local(m.subId)).paidThrough!.getTime());
  });
});

describe("welcome credit and passes survive every subscription change", () => {
  it("monthly → annual (settled) → move to Free (cancel at period end) → ended: the welcome credit and the pass are untouched throughout", async () => {
    install();
    const m = await member("month");
    const keep = { welcome: 1, passes: 1 };
    const up = await requestPlanChange(m.u, { plan: "plus", interval: "year" }, { idempotencyKey: key(), upgradesOpen: () => true });
    expect(up.submitted).toBe(true);
    await sendEvent("invoice.paid", invObj(m.subId, fake.subs.get(m.subId)!.latest!));
    expect(await local(m.subId)).toMatchObject({ interval: "YEAR", entitlementState: "ACTIVE" });
    expect(await wallet(m.u, new Date())).toMatchObject({ plan: "plus", ...keep });

    await requestPlanChange(m.u, { plan: "free" }, { idempotencyKey: key() });
    await sendEvent("customer.subscription.updated", subObj(m.subId));
    const s = await local(m.subId);
    expect(s.cancelAtPeriodEnd).toBe(true);
    expect(await wallet(m.u, new Date())).toMatchObject({ plan: "plus", ...keep }); // paid until the end of the year

    const after = new Date(s.paidThrough!.getTime() + H);
    await sweepLifecycle(after);
    expect(await local(m.subId)).toMatchObject({ entitlementState: "ENDED", endedReason: "CANCELLED_AT_PERIOD_END" });
    expect(await wallet(m.u, after)).toEqual({ plan: "free", sends: 10, premium: 0, ...keep });
    const passes = await db.premiumPass.findMany({ where: { accountId: m.accountId } });
    expect(passes.map((p) => p.status)).toEqual(["AVAILABLE"]);
  });
});
