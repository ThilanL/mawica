import { readFileSync } from "node:fs";
import Stripe from "stripe";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { POST as webhook } from "@/app/api/stripe/webhook/route";
import { createSubscriptionCheckout } from "@/modules/billing/checkout/subscription";
import { stripeFinancialReport, submitApprovedRefundToStripe } from "@/modules/billing/finance";
import { runBillingReconciliation } from "@/modules/billing/operations";
import { PAYMENT_GATES } from "@/modules/billing/flags";
import { clearPriceCache } from "@/modules/billing/prices";
import { approveRefund, openExceptionalRefund, type RefundActor } from "@/modules/billing/refunds";
import { __setStripeGatewayForTests, StripeUnavailableError, type StripeGateway } from "@/modules/billing/stripe-gateway";
import { requestPlanChange } from "@/modules/billing/subscriptions/manage";
import { ensureWallet } from "@/modules/wallet/wallet";
import { fakeStripe, nowS } from "./stubs/fake-stripe-subscriptions";

// PG2C (D-A): money leaves only on an OWNER's submission; the library now requires the submitting actor.
const OWNER_SUBMIT = { type: "STAFF" as const, id: "owner-vitest", role: "OWNER" as const };

// E2F: the consolidated operational pass. One customer's whole billing life against fake Stripe (subscribe → annual upgrade → missed
// renewal webhook → staff refund with a missed webhook → dispute opened and closed), recovered and verified by `runBillingReconciliation`
// alone; a Stripe outage never hides the local checks; the operator script is local-only and prints counts only.

const SECRET = "whsec_vitest_only_" + "e2fe2fe2fe2fe2fe2fe2fe2fe2fe2fe2f";
const PREFIX = `evt_vitest_e2f_${Date.now().toString(36)}_`;
const STAFF: RefundActor = { type: "STAFF", id: "staff-finance-e2f", role: "FINANCE" };
const key = () => crypto.randomUUID().replace(/-/g, "");
let ev = 0;
const sendEvent = async (type: string, object: Record<string, unknown>) => {
  const id = `${PREFIX}${++ev}`;
  const payload = JSON.stringify({ id, object: "event", api_version: "2026-11-18.endive", created: nowS(), livemode: false, type, data: { object } });
  const sig = Stripe.webhooks.generateTestHeaderString({ payload, secret: SECRET });
  const res = await webhook(new Request("http://localhost:3000/api/stripe/webhook", { method: "POST", headers: { "content-type": "application/json", "stripe-signature": sig }, body: payload }));
  expect(res.status).toBe(200);
  return db.stripeEvent.findUniqueOrThrow({ where: { id } }).then((r) => ({ status: r.status, outcome: r.outcome }));
};
let fake: ReturnType<typeof fakeStripe>;
const install = () => { fake = fakeStripe(); __setStripeGatewayForTests(fake.gateway); };
const invObj = (invId: string) => ({ id: invId, object: "invoice", parent: { subscription_details: { subscription: fake.invoices.get(invId)!.sub, metadata: fake.subs.get(fake.invoices.get(invId)!.sub)!.metadata } } });
/** Integrity problems that belong to this customer's rows (the database is shared with other suites). */
const own = (problems: { check: string; ref: string }[], refs: string[]) => problems.filter((p) => refs.includes(p.ref));
const LATER = () => new Date(Date.now() + 10 * 60_000); // past the sweeps' minimum age

async function member() {
  const id = crypto.randomUUID();
  const u = { id, email: `${id}@e2f.example.test`, emailVerified: true };
  await db.user.create({ data: { id, name: "", email: u.email, emailVerified: true } });
  const acc = await db.$transaction((tx) => ensureWallet(tx, u, new Date()));
  const out = await createSubscriptionCheckout(u, { plan: "plus", interval: "month" }, { idempotencyKey: key(), gateOpen: () => true, siteUrl: "http://localhost:3000" });
  const a = await db.subscriptionCheckout.findUniqueOrThrow({ where: { id: out.checkoutId } });
  const { subId } = fake.pay(a.stripeCheckoutSessionId!);
  await sendEvent("checkout.session.completed", { id: a.stripeCheckoutSessionId!, object: "checkout.session" });
  const sub = await db.billingSubscription.findUniqueOrThrow({ where: { stripeSubscriptionId: subId } });
  return { u, accountId: acc.id, subId, sub };
}

let savedSecret: string | undefined;
// P2C: these suites model an open sandbox window, so the kill switch is open (a closed switch is covered in p2c-payment-controls).
let savedSwitch: string | undefined;
beforeAll(() => {
  savedSecret = process.env.STRIPE_WEBHOOK_SECRET; process.env.STRIPE_WEBHOOK_SECRET = SECRET;
  savedSwitch = process.env.MAWICA_NEW_PURCHASES; process.env.MAWICA_NEW_PURCHASES = "open";
});
afterEach(() => { __setStripeGatewayForTests(null); clearPriceCache(); });
afterAll(async () => {
  if (savedSecret === undefined) delete process.env.STRIPE_WEBHOOK_SECRET; else process.env.STRIPE_WEBHOOK_SECRET = savedSecret;
  if (savedSwitch === undefined) delete process.env.MAWICA_NEW_PURCHASES; else process.env.MAWICA_NEW_PURCHASES = savedSwitch;
  await db.$disconnect();
});

describe("E2F operational reconciliation", () => {
  it("every purchasing gate is still closed", () => {
    expect(Object.values(PAYMENT_GATES).every((g) => g === false)).toBe(true);
  });

  it("recovers a whole billing life from missed webhooks and ends clean", async () => {
    install();
    const m = await member();

    // Monthly → annual, settled by the verified proration invoice.
    const c = await requestPlanChange(m.u, { plan: "plus", interval: "year" }, { idempotencyKey: key() });
    await sendEvent("invoice.paid", invObj(fake.subs.get(m.subId)!.latest!));
    expect(await db.subscriptionChange.findUniqueOrThrow({ where: { id: c.change.id } })).toMatchObject({ status: "APPLIED" });

    // The annual renewal's webhook never arrives: the pass catches up from Stripe.
    const renewal = fake.renew(m.subId, true);
    const r1 = await runBillingReconciliation({ accountId: m.accountId, now: LATER() });
    expect(Object.values(r1.steps).some((s) => "failed" in s)).toBe(false);
    expect((r1.steps.subscriptions as { errors: number }).errors).toBe(0);
    const synced = await db.billingSubscription.findUniqueOrThrow({ where: { id: m.sub.id } });
    expect(synced.paidThrough!.getTime()).toBe(fake.invoices.get(renewal)!.end * 1000);
    expect(await db.billingPayment.count({ where: { subscriptionId: m.sub.id } })).toBeGreaterThanOrEqual(2);

    // A staff-approved refund whose webhook is lost: the pass applies the verified outcome.
    const pay = await db.billingPayment.findFirstOrThrow({ where: { subscriptionId: m.sub.id }, orderBy: { createdAt: "asc" } });
    const req = await openExceptionalRefund({ accountId: m.accountId, requestKey: key(), now: new Date(), actor: STAFF, basis: "DEFECTIVE_SERVICE", amountMinor: 300, reason: "service problem", target: { kind: "SUBSCRIPTION_PAYMENT", paymentId: pay.id } });
    await approveRefund({ refundId: req.id, actor: STAFF, now: new Date(), reason: "approved", evidenceRef: "case-e2f", entitlementDecision: "KEEP_COVERAGE" });
    expect((await submitApprovedRefundToStripe(req.id, OWNER_SUBMIT)).status).toBe("AWAITING_PROVIDER");
    const r2 = await runBillingReconciliation({ accountId: m.accountId, now: LATER() });
    expect((r2.steps.refunds as { outcomes: Record<string, number> }).outcomes.REFUND_APPLIED).toBe(1);
    expect(await db.refundRequest.findUniqueOrThrow({ where: { id: req.id } })).toMatchObject({ status: "REFUNDED" });

    // A dispute is reported until Stripe closes it.
    const dp = fake.openDispute(pay.stripeChargeId, 500);
    await sendEvent("charge.dispute.created", { id: dp, object: "dispute", charge: pay.stripeChargeId });
    const dispute = await db.billingDispute.findUniqueOrThrow({ where: { stripeDisputeId: dp } });
    const r3 = await runBillingReconciliation({ accountId: m.accountId, now: LATER() });
    expect(own(r3.problems, [dispute.id])).toEqual([{ check: "DISPUTE_OPEN", ref: dispute.id }]);
    expect(r3.problemCounts.DISPUTE_OPEN).toBeGreaterThanOrEqual(1);
    fake.disputes.get(dp)!.status = "won";
    await sendEvent("charge.dispute.closed", { id: dp, object: "dispute", charge: pay.stripeChargeId });

    // End state: nothing to recover, no problem on this customer's rows, Stripe and the ledger agree; a second pass writes nothing.
    const writes = fake.writes.length;
    const r4 = await runBillingReconciliation({ accountId: m.accountId, now: LATER() });
    expect(own(r4.problems, [m.accountId, m.sub.id, c.change.id, pay.id, req.id, dispute.id])).toEqual([]);
    expect(fake.writes.length).toBe(writes);
    expect((await stripeFinancialReport({ accountId: m.accountId })).findings).toEqual([]);
    expect(await db.billingSubscription.findUniqueOrThrow({ where: { id: m.sub.id } })).toMatchObject({ entitlementState: "ACTIVE", interval: "YEAR" });
  });

  it("a Stripe outage is reported per step and never stops the local checks; --local makes no Stripe call", async () => {
    install();
    const m = await member();
    let calls = 0;
    const down = new Proxy(fake.gateway, { get: () => async () => { calls++; throw new StripeUnavailableError(); } }) as StripeGateway;
    __setStripeGatewayForTests(down);
    const r = await runBillingReconciliation({ accountId: m.accountId, now: LATER() });
    expect(calls).toBeGreaterThan(0);
    expect((r.steps.subscriptions as { errors: number }).errors).toBeGreaterThan(0);
    expect(r.steps.lifecycle).toMatchObject({ advanced: expect.any(Number) });
    expect(r.steps.integrity).toBeUndefined(); // integrity ran
    expect(await db.billingSubscription.findUniqueOrThrow({ where: { id: m.sub.id } })).toMatchObject({ entitlementState: "ACTIVE" }); // nothing taken away

    calls = 0;
    const local = await runBillingReconciliation({ accountId: m.accountId, now: LATER(), stripe: false });
    expect(calls).toBe(0);
    expect(Object.keys(local.steps).sort()).toEqual(["lifecycle"]);
  });

  it("the operator script is local-only, refuses a non-sandbox key, and prints counts only", () => {
    const src = readFileSync("scripts/billing-reconcile.mts", "utf8");
    expect(src).toMatch(/MAWICA_DEPLOY_ENV/);
    expect(src).toMatch(/NODE_ENV === "production"/);
    expect(src).toMatch(/purchaseRuntimeAllowed\(\)/);
    const logs = src.match(/console\.log\([^\n]*/g) ?? [];
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("problems: r.problemCounts");
    expect(logs[0]).not.toMatch(/r\.problems[^C]/);
    expect(JSON.parse(readFileSync("package.json", "utf8")).scripts["billing:reconcile"]).toBe("tsx --conditions=react-server scripts/billing-reconcile.mts");
  });
});
