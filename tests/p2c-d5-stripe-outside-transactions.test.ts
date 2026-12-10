import Stripe from "stripe";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { POST as webhook } from "@/app/api/stripe/webhook/route";
import { createSubscriptionCheckout } from "@/modules/billing/checkout/subscription";
import { submitApprovedRefundToStripe } from "@/modules/billing/finance";
import { clearPriceCache } from "@/modules/billing/prices";
import { approveRefund, openExceptionalRefund, type RefundActor } from "@/modules/billing/refunds";
import { __setStripeGatewayForTests } from "@/modules/billing/stripe-gateway";
import { ensureWallet } from "@/modules/wallet/wallet";
import { fakeStripe, nowS } from "./stubs/fake-stripe-subscriptions";
import { callsInsideTransactions, transactionGuardedGateway, type GatewayCall } from "./stubs/tx-detector";

// P2C (D5): Stripe network calls never run while a database transaction (pooled connection, advisory and row locks) is held.
// Every gateway call made by the flows below is checked against pg_stat_activity (tests/stubs/tx-detector.ts). The Premium Pass
// flows are covered in tests/e2b-b3.test.ts. Fake Stripe; obviously fake ids; the committed gates stay closed.

const SECRET = "whsec_vitest_only_" + "d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5";
const PREFIX = `evt_vitest_d5_${Date.now().toString(36)}_`;
const STAFF: RefundActor = { type: "STAFF", id: "staff-finance-d5", role: "FINANCE" };
const key = () => crypto.randomUUID().replace(/-/g, "");
let ev = 0;
async function sendEvent(type: string, object: Record<string, unknown>, created = nowS()) {
  const id = `${PREFIX}${++ev}`;
  const payload = JSON.stringify({ id, object: "event", api_version: "2026-11-18.endive", created, livemode: false, type, data: { object } });
  const sig = Stripe.webhooks.generateTestHeaderString({ payload, secret: SECRET });
  const res = await webhook(new Request("http://localhost:3000/api/stripe/webhook", { method: "POST", headers: { "content-type": "application/json", "stripe-signature": sig }, body: payload }));
  return { http: res.status, ...(await db.stripeEvent.findUnique({ where: { id } }).then((r) => ({ status: r?.status, outcome: r?.outcome }))) };
}

let fake: ReturnType<typeof fakeStripe>;
let calls: GatewayCall[];
const install = () => { fake = fakeStripe(); calls = []; __setStripeGatewayForTests(transactionGuardedGateway(fake.gateway, calls)); };

async function member(interval: "month" | "year" = "month") {
  const id = crypto.randomUUID();
  const u = { id, email: `${id}@d5.example.test`, emailVerified: true };
  await db.user.create({ data: { id, name: "", email: u.email, emailVerified: true } });
  const acc = await db.$transaction((tx) => ensureWallet(tx, u, new Date()));
  const out = await createSubscriptionCheckout(u, { plan: "plus", interval }, { idempotencyKey: key(), gateOpen: () => true, siteUrl: "http://localhost:3000" });
  const a = await db.subscriptionCheckout.findUniqueOrThrow({ where: { id: out.checkoutId } });
  const { subId, invId } = fake.pay(a.stripeCheckoutSessionId!);
  await sendEvent("checkout.session.completed", { id: a.stripeCheckoutSessionId!, object: "checkout.session" });
  const sub = await db.billingSubscription.findUniqueOrThrow({ where: { stripeSubscriptionId: subId } });
  return { u, accountId: acc.id, subId, invId, sub, sessionId: a.stripeCheckoutSessionId! };
}

let savedSecret: string | undefined;
beforeAll(() => { savedSecret = process.env.STRIPE_WEBHOOK_SECRET; process.env.STRIPE_WEBHOOK_SECRET = SECRET; });
afterEach(() => { __setStripeGatewayForTests(null); clearPriceCache(); });
afterAll(async () => {
  if (savedSecret === undefined) delete process.env.STRIPE_WEBHOOK_SECRET; else process.env.STRIPE_WEBHOOK_SECRET = savedSecret;
  await db.$disconnect();
});

describe("refund webhooks (Release A: pass and subscription payments share them)", () => {
  it("refund.created / refund.updated / charge.refunded re-fetch outside the transaction and converge in any order", async () => {
    install();
    const m = await member();
    const pay = await db.billingPayment.findFirstOrThrow({ where: { subscriptionId: m.sub.id } });
    const r = await openExceptionalRefund({ accountId: m.accountId, requestKey: key(), now: new Date(), actor: STAFF, basis: "DEFECTIVE_SERVICE", amountMinor: 300, reason: "service problem", target: { kind: "SUBSCRIPTION_PAYMENT", paymentId: pay.id } });
    await approveRefund({ refundId: r.id, actor: STAFF, now: new Date(), reason: "approved", evidenceRef: "case-d5", entitlementDecision: "KEEP_COVERAGE" });
    fake.knobs.refundStatus = "pending";
    const reId = (await submitApprovedRefundToStripe(r.id)).providerRefundRef!;
    calls.length = 0;
    // Out of order: the later state (succeeded) arrives first; the older "created" notification re-fetches the same current state.
    fake.refunds.get(reId)!.status = "succeeded";
    expect(await sendEvent("refund.updated", { id: reId, object: "refund", charge: pay.stripeChargeId })).toMatchObject({ http: 200, status: "PROCESSED", outcome: "REFUND_APPLIED" });
    expect(await sendEvent("refund.created", { id: reId, object: "refund", charge: pay.stripeChargeId }, nowS() - 60)).toMatchObject({ http: 200, outcome: "REFUND_DUPLICATE" });
    expect(await sendEvent("charge.refunded", { id: pay.stripeChargeId, object: "charge" })).toMatchObject({ http: 200, outcome: "REFUND_DUPLICATE" });
    expect(await db.refundRequest.findUniqueOrThrow({ where: { id: r.id } })).toMatchObject({ status: "REFUNDED" });
    expect((await db.billingPayment.findUniqueOrThrow({ where: { id: pay.id } })).amountRefunded).toBe(300);
    expect(calls.map((c) => c.method)).toEqual(["retrieveRefund", "retrieveRefund", "retrieveCharge"]);
    expect(callsInsideTransactions(calls)).toEqual([]);
  });

  it("a refund snapshot taken before the provider failed it, applied after the failure, does not complete it", async () => {
    install();
    const m = await member();
    const pay = await db.billingPayment.findFirstOrThrow({ where: { subscriptionId: m.sub.id } });
    const r = await openExceptionalRefund({ accountId: m.accountId, requestKey: key(), now: new Date(), actor: STAFF, basis: "DEFECTIVE_SERVICE", amountMinor: 1000, reason: "service problem", target: { kind: "SUBSCRIPTION_PAYMENT", paymentId: pay.id } });
    await approveRefund({ refundId: r.id, actor: STAFF, now: new Date(), reason: "approved", evidenceRef: "case-d5", entitlementDecision: "KEEP_COVERAGE" });
    fake.knobs.refundStatus = "succeeded";
    const reId = (await submitApprovedRefundToStripe(r.id)).providerRefundRef!;
    let release!: () => void;
    const held = new Promise<void>((res) => { release = res; });
    let first = true;
    const base = fake.gateway;
    __setStripeGatewayForTests({ ...base, async retrieveRefund(id) { const s = await base.retrieveRefund(id); if (first) { first = false; await held; } return s; } });
    const slow = sendEvent("refund.created", { id: reId, object: "refund", charge: pay.stripeChargeId }); // its snapshot says "succeeded"
    while (first) await new Promise((res) => setTimeout(res, 5));
    Object.assign(fake.refunds.get(reId)!, { status: "failed", failureReason: "expired_or_canceled_card" });
    expect(await sendEvent("refund.updated", { id: reId, object: "refund", charge: pay.stripeChargeId })).toMatchObject({ outcome: "REFUND_APPLIED" });
    release();
    expect(await slow).toMatchObject({ http: 200, outcome: "REFUND_STALE" });
    expect(await db.refundRequest.findUniqueOrThrow({ where: { id: r.id } })).toMatchObject({ status: "FAILED" });
    expect((await db.billingPayment.findUniqueOrThrow({ where: { id: pay.id } })).amountRefunded).toBe(0);
  });
});
