import Stripe from "stripe";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { POST as webhook } from "@/app/api/stripe/webhook/route";
import { createSubscriptionCheckout } from "@/modules/billing/checkout/subscription";
import { SWEEP_MIN_AGE_MS } from "@/modules/billing/checkout/sweep";
import { refundOutcomeOf, stripeFinancialReport, stripeRefundAdapter, submitApprovedRefundToStripe, sweepRefunds } from "@/modules/billing/finance";
import { reconcileAll } from "@/modules/billing/integrity";
import { clearPriceCache } from "@/modules/billing/prices";
import { applyRefundOutcome, approveRefund, cancelRefund, openExceptionalRefund, reconcileRefunds, submitRefund, type RefundActor, type RefundProviderAdapter } from "@/modules/billing/refunds";
import { __setStripeGatewayForTests, restrictedKeyGateway, StripeUnavailableError } from "@/modules/billing/stripe-gateway";
import { reconcileSubscriptions } from "@/modules/billing/subscriptions/sweep";
import { ensureWallet } from "@/modules/wallet/wallet";
import { fakeStripe, nowS } from "./stubs/fake-stripe-subscriptions";

// PG2C (D-A): money leaves only on an OWNER's submission; the library now requires the submitting actor.
const OWNER_SUBMIT = { type: "STAFF" as const, id: "owner-vitest", role: "OWNER" as const };

// E2E: refunds through Stripe (staff-approved only), subscription payments recorded from verified invoices, refund and dispute
// webhooks, missed-webhook recovery, refund-ended coverage cancelled at Stripe, and the read-only Stripe ↔ Mawica report. Fake Stripe;
// obviously fake ids; the committed gates stay closed.

const SECRET = "whsec_vitest_only_" + "e2ee2ee2ee2ee2ee2ee2ee2ee2ee2ee2e";
const PREFIX = `evt_vitest_e2e_${Date.now().toString(36)}_`;
const STAFF: RefundActor = { type: "STAFF", id: "staff-finance-e2e", role: "FINANCE" };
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

async function member(interval: "month" | "year" = "month") {
  const id = crypto.randomUUID();
  const u = { id, email: `${id}@e2e.example.test`, emailVerified: true };
  await db.user.create({ data: { id, name: "", email: u.email, emailVerified: true } });
  const acc = await db.$transaction((tx) => ensureWallet(tx, u, new Date()));
  const out = await createSubscriptionCheckout(u, { plan: "plus", interval }, { idempotencyKey: key(), gateOpen: () => true, siteUrl: "http://localhost:3000" });
  const a = await db.subscriptionCheckout.findUniqueOrThrow({ where: { id: out.checkoutId } });
  const { subId, invId } = fake.pay(a.stripeCheckoutSessionId!);
  await sendEvent("checkout.session.completed", { id: a.stripeCheckoutSessionId!, object: "checkout.session" });
  const sub = await db.billingSubscription.findUniqueOrThrow({ where: { stripeSubscriptionId: subId } });
  return { u, accountId: acc.id, subId, invId, sub };
}
/** A staff-approved refund of the subscription's first payment (FINANCE, reason, evidence; coverage kept by default). */
async function approvedRefund(m: Awaited<ReturnType<typeof member>>, amount: number, decision: "KEEP_COVERAGE" | "END_COVERAGE_NOW" = "KEEP_COVERAGE") {
  const pay = await db.billingPayment.findFirstOrThrow({ where: { subscriptionId: m.sub.id } });
  const r = await openExceptionalRefund({ accountId: m.accountId, requestKey: key(), now: new Date(), actor: STAFF, basis: "DEFECTIVE_SERVICE", amountMinor: amount, reason: "service problem", target: { kind: "SUBSCRIPTION_PAYMENT", paymentId: pay.id } });
  await approveRefund({ refundId: r.id, actor: STAFF, now: new Date(), reason: "approved", evidenceRef: "case-e2e", entitlementDecision: decision });
  return { refundId: r.id, pay };
}
const refundObj = (id: string) => ({ id, object: "refund", charge: fake.refunds.get(id)!.charge });

let savedSecret: string | undefined;
beforeAll(() => { savedSecret = process.env.STRIPE_WEBHOOK_SECRET; process.env.STRIPE_WEBHOOK_SECRET = SECRET; });
afterEach(() => { __setStripeGatewayForTests(null); clearPriceCache(); });
afterAll(async () => {
  if (savedSecret === undefined) delete process.env.STRIPE_WEBHOOK_SECRET; else process.env.STRIPE_WEBHOOK_SECRET = savedSecret;
  await db.$disconnect();
});

describe("safety", () => {
  it("the real gateway never reaches the network under the test runner, even with a sandbox key in .env.local", async () => {
    await expect(restrictedKeyGateway.retrieveCharge("ch_fake_x")).rejects.toBeInstanceOf(StripeUnavailableError);
    await expect(restrictedKeyGateway.createRefund({ charge: "ch_fake_x", amount: 1, metadata: { mawica_refund_id: crypto.randomUUID() } }, "k")).rejects.toBeInstanceOf(StripeUnavailableError);
  });

  it("Stripe refund statuses map to Phase 3F outcomes", () => {
    expect(["succeeded", "failed", "canceled", "pending", "requires_action", null].map(refundOutcomeOf)).toEqual(["SUCCEEDED", "FAILED", "FAILED", "PENDING", "PENDING", "PENDING"]);
  });
});

describe("subscription payments are recorded from verified invoices", () => {
  it("the first invoice and each renewal become one BillingPayment (charge, PaymentIntent, invoice); duplicates add nothing", async () => {
    install();
    const m = await member();
    const pays = await db.billingPayment.findMany({ where: { subscriptionId: m.sub.id } });
    expect(pays).toHaveLength(1);
    expect(pays[0]).toMatchObject({ accountId: m.accountId, stripeChargeId: fake.chargeOf(m.invId), stripePaymentIntentId: `pi_fake_${m.invId}`, stripeInvoiceId: m.invId, amount: 1000, amountRefunded: 0, livemode: false });
    const renewal = fake.renew(m.subId, true);
    const inv = { id: renewal, object: "invoice", parent: { subscription_details: { subscription: m.subId, metadata: fake.subs.get(m.subId)!.metadata } } };
    await sendEvent("invoice.paid", inv);
    await sendEvent("invoice.paid", inv);
    expect(await db.billingPayment.count({ where: { subscriptionId: m.sub.id } })).toBe(2);
    const failed = fake.renew(m.subId, false);
    await sendEvent("invoice.payment_failed", { ...inv, id: failed });
    expect(await db.billingPayment.count({ where: { subscriptionId: m.sub.id } })).toBe(2); // no payment for a failed invoice
  });
});

describe("refunds through Stripe", () => {
  it("an approved refund is sent once (approved amount, recorded charge, idempotency key) and completes only on the verified refund", async () => {
    install();
    const m = await member();
    const { refundId, pay } = await approvedRefund(m, 400);
    const sent = await submitApprovedRefundToStripe(refundId, OWNER_SUBMIT);
    expect(sent.status).toBe("AWAITING_PROVIDER");
    const w = fake.writes.filter((x) => x.op === "refund");
    expect(w).toEqual([{ op: "refund", id: pay.stripeChargeId, key: `mawica-refund-${refundId}`, params: { charge: pay.stripeChargeId, amount: 400, metadata: { mawica_refund_id: refundId } } }]);
    expect(await submitApprovedRefundToStripe(refundId, OWNER_SUBMIT)).toMatchObject({ status: "AWAITING_PROVIDER" }); // repeat: nothing new
    expect(fake.writes.filter((x) => x.op === "refund")).toHaveLength(1);
    const reId = sent.providerRefundRef!;
    expect(reId).toMatch(/^re_fake_/);
    expect(await sendEvent("refund.created", refundObj(reId))).toMatchObject({ status: "PROCESSED", outcome: "REFUND_APPLIED" });
    expect(await db.refundRequest.findUniqueOrThrow({ where: { id: refundId } })).toMatchObject({ status: "REFUNDED" });
    expect(await db.billingPayment.findUniqueOrThrow({ where: { id: pay.id } })).toMatchObject({ amountRefunded: 400 });
    expect(await sendEvent("charge.refunded", { id: pay.stripeChargeId, object: "charge" })).toMatchObject({ status: "PROCESSED", outcome: "REFUND_DUPLICATE" });
    expect(await db.billingPayment.findUniqueOrThrow({ where: { id: pay.id } })).toMatchObject({ amountRefunded: 400 });
    expect((await stripeFinancialReport({ accountId: m.accountId })).findings).toEqual([]);
  });

  it("pending then failed: the refund is FAILED, nothing was taken from the payment record", async () => {
    install();
    const m = await member();
    const { refundId, pay } = await approvedRefund(m, 1000);
    fake.knobs.refundStatus = "pending";
    const reId = (await submitApprovedRefundToStripe(refundId, OWNER_SUBMIT)).providerRefundRef!;
    expect(await sendEvent("refund.created", refundObj(reId))).toMatchObject({ outcome: "REFUND_APPLIED" });
    expect((await db.refundRequest.findUniqueOrThrow({ where: { id: refundId } })).status).toBe("AWAITING_PROVIDER");
    Object.assign(fake.refunds.get(reId)!, { status: "failed", failureReason: "expired_or_canceled_card" });
    await sendEvent("refund.updated", refundObj(reId));
    expect(await db.refundRequest.findUniqueOrThrow({ where: { id: refundId } })).toMatchObject({ status: "FAILED" });
    expect((await db.billingPayment.findUniqueOrThrow({ where: { id: pay.id } })).amountRefunded).toBe(0);
  });

  it("a timeout after Stripe created the refund: the intent is recorded (no cancellation possible), and the verified event adopts and completes it", async () => {
    install();
    const m = await member();
    const { refundId } = await approvedRefund(m, 300);
    fake.knobs.failNext = "after";
    await expect(submitApprovedRefundToStripe(refundId, OWNER_SUBMIT)).rejects.toThrow();
    // P2D: the intent was committed before the provider call; the apply step never ran.
    expect(await db.refundRequest.findUniqueOrThrow({ where: { id: refundId } })).toMatchObject({ status: "AWAITING_PROVIDER", providerRefundRef: null });
    await expect(cancelRefund({ refundId, actor: STAFF, now: new Date() })).rejects.toMatchObject({ code: "STATE" });
    const reId = [...fake.refunds.keys()].find((k) => fake.refunds.get(k)!.metadata.mawica_refund_id === refundId)!;
    expect(await sendEvent("refund.created", refundObj(reId))).toMatchObject({ outcome: "REFUND_APPLIED" });
    expect(await db.refundRequest.findUniqueOrThrow({ where: { id: refundId } })).toMatchObject({ status: "REFUNDED", providerRefundRef: reId });
    expect(fake.writes.filter((x) => x.op === "refund")).toHaveLength(1);
  });

  it("P2D interrupted submission: reconciliation reports it, and submitting again resumes with the same idempotency key (one Stripe refund)", async () => {
    install();
    const m = await member();
    const { refundId } = await approvedRefund(m, 350);
    fake.knobs.failNext = "after"; // Stripe applied the refund, the answer was lost
    await expect(submitApprovedRefundToStripe(refundId, OWNER_SUBMIT)).rejects.toThrow();
    const later = new Date(Date.now() + 16 * 60_000);
    expect(await db.$transaction((tx) => reconcileRefunds(tx, later, m.accountId))).toEqual([{ refundId, problem: "SUBMISSION_UNCONFIRMED" }]);
    expect(await db.$transaction((tx) => reconcileRefunds(tx, new Date(), m.accountId))).toEqual([]); // young: not yet reported
    const resumed = await submitApprovedRefundToStripe(refundId, OWNER_SUBMIT);
    expect(resumed.status).toBe("AWAITING_PROVIDER");
    expect(resumed.providerRefundRef).toMatch(/^re_fake_/);
    expect(fake.writes.filter((x) => x.op === "refund")).toHaveLength(1);
    expect([...fake.refunds.values()].filter((r) => r.metadata.mawica_refund_id === refundId)).toHaveLength(1);
    expect(await submitApprovedRefundToStripe(refundId, OWNER_SUBMIT)).toMatchObject({ providerRefundRef: resumed.providerRefundRef }); // repeat: no-op
    const events = await db.refundEvent.findMany({ where: { refundId }, orderBy: { occurredAt: "asc" } });
    // PG2C (F-4): the resume first looks the refund up on the charge and adopts the one Stripe already made (no second create call).
    expect(events.map((e) => e.reason)).toEqual(expect.arrayContaining(["submission started (provider call pending)", "existing provider refund adopted (resumed)"]));
    expect(await sendEvent("refund.created", refundObj(resumed.providerRefundRef!))).toMatchObject({ outcome: "REFUND_APPLIED" });
    expect(await db.refundRequest.findUniqueOrThrow({ where: { id: refundId } })).toMatchObject({ status: "REFUNDED" });
    expect(await db.$transaction((tx) => reconcileRefunds(tx, later, m.accountId))).toEqual([]);
  });

  it("P2D interrupted before Stripe received it (connection error): the resume creates exactly one refund", async () => {
    install();
    const m = await member();
    const { refundId } = await approvedRefund(m, 120);
    fake.knobs.failNext = "before";
    await expect(submitApprovedRefundToStripe(refundId, OWNER_SUBMIT)).rejects.toThrow();
    expect(fake.writes.filter((x) => x.op === "refund")).toHaveLength(0);
    expect(await db.refundRequest.findUniqueOrThrow({ where: { id: refundId } })).toMatchObject({ status: "AWAITING_PROVIDER", providerRefundRef: null });
    const s = await submitApprovedRefundToStripe(refundId, OWNER_SUBMIT);
    expect(fake.writes.filter((x) => x.op === "refund")).toHaveLength(1);
    await sendEvent("refund.created", refundObj(s.providerRefundRef!));
    expect((await db.refundRequest.findUniqueOrThrow({ where: { id: refundId } })).status).toBe("REFUNDED");
  });

  it("P2D: no database transaction holds the refund while the provider is called", async () => {
    install();
    const m = await member();
    const { refundId } = await approvedRefund(m, 90);
    let lockedElsewhere: boolean | null = null;
    const probe: RefundProviderAdapter = {
      async submit(r) {
        // Another connection can lock the refund row immediately: nothing is open on it during the provider call.
        lockedElsewhere = await db.$transaction(async (tx) => {
          try { await tx.$queryRawUnsafe(`SELECT id FROM "RefundRequest" WHERE id = $1::uuid FOR UPDATE NOWAIT`, r.refundId); return false; } catch { return true; }
        });
        return stripeRefundAdapter.submit(r);
      },
    };
    const v = await submitRefund({ actor: OWNER_SUBMIT, refundId, now: new Date(), adapter: probe });
    expect(lockedElsewhere).toBe(false);
    await sendEvent("refund.created", refundObj(v.providerRefundRef!));
    expect((await db.refundRequest.findUniqueOrThrow({ where: { id: refundId } })).status).toBe("REFUNDED");
  });

  it("a missed refund webhook is recovered by the refund sweep", async () => {
    install();
    const m = await member();
    const { refundId } = await approvedRefund(m, 250);
    await submitApprovedRefundToStripe(refundId, OWNER_SUBMIT);
    const early = await sweepRefunds({ accountId: m.accountId });
    expect(early.checked).toBe(0); // younger than five minutes
    const s = await sweepRefunds({ accountId: m.accountId, now: new Date(Date.now() + SWEEP_MIN_AGE_MS + 60_000) });
    expect(s.outcomes.REFUND_APPLIED).toBe(1);
    expect((await db.refundRequest.findUniqueOrThrow({ where: { id: refundId } })).status).toBe("REFUNDED");
  });

  it("refunds Mawica did not request, or that do not match the approved refund, are never applied and are reported", async () => {
    install();
    const m = await member();
    const pay = await db.billingPayment.findFirstOrThrow({ where: { subscriptionId: m.sub.id } });
    const outside = fake.dashboardRefund(pay.stripeChargeId, 100);
    expect(await sendEvent("refund.created", refundObj(outside))).toMatchObject({ status: "IGNORED", outcome: "UNTRACKED_REFUND" });
    expect((await db.billingPayment.findUniqueOrThrow({ where: { id: pay.id } })).amountRefunded).toBe(0);
    const report = await stripeFinancialReport({ accountId: m.accountId });
    expect(report.findings.map((f) => f.finding).sort()).toEqual(["REFUNDED_AMOUNT_MISMATCH", "UNTRACKED_REFUND"]);

    // A refund claiming an approved RefundRequest but for a different amount is refused.
    const m2 = await member();
    const { refundId } = await approvedRefund(m2, 500);
    const pay2 = await db.billingPayment.findFirstOrThrow({ where: { subscriptionId: m2.sub.id } });
    const forged = `re_fake_forged_${key()}`;
    fake.refunds.set(forged, { charge: pay2.stripeChargeId, amount: 900, status: "succeeded", metadata: { mawica_refund_id: refundId }, created: nowS(), failureReason: null });
    expect(await sendEvent("refund.created", refundObj(forged))).toMatchObject({ status: "IGNORED", outcome: "REFUND_MISMATCH" });
    expect((await db.refundRequest.findUniqueOrThrow({ where: { id: refundId } })).status).toBe("APPROVED");
    // Refunds on charges Mawica never recorded keep the Phase 2 deferred behaviour (no Stripe call).
    expect((await sendEvent("refund.created", { id: "re_fake_foreign", object: "refund", charge: "ch_fake_not_ours" })).outcome).toMatch(/^DEFERRED/);
  });

  it("a refund without a recorded payment is refused before any Stripe call; the simulated adapter stays the default", async () => {
    install();
    await expect(stripeRefundAdapter.submit({ refundId: crypto.randomUUID(), amountMinor: 100, currency: "aud", chargeRef: null })).rejects.toMatchObject({ code: "STATE" });
    const m = await member();
    const { refundId } = await approvedRefund(m, 100);
    const sim = await submitRefund({ actor: OWNER_SUBMIT, refundId, now: new Date() });
    expect(sim.providerRefundRef).toMatch(/^re_sim_/);
    expect(fake.writes.filter((x) => x.op === "refund")).toHaveLength(0);
    // Settle it (simulated fact) so no refund is left awaiting the provider for other suites' reconciliation checks.
    await applyRefundOutcome({ factId: `sim:${refundId}`, refundId, providerRefundRef: sim.providerRefundRef!, outcome: "SUCCEEDED", amountMinor: 100, currency: "aud", occurredAt: new Date() }, new Date());
  });
});

describe("refund that ends coverage", () => {
  it("END_COVERAGE_NOW: the verified refund ends the membership; the subscription sweep cancels it at Stripe once", async () => {
    install();
    const m = await member();
    const { refundId } = await approvedRefund(m, 1000, "END_COVERAGE_NOW");
    const reId = (await submitApprovedRefundToStripe(refundId, OWNER_SUBMIT)).providerRefundRef!;
    await sendEvent("refund.created", refundObj(reId));
    expect(await db.billingSubscription.findUniqueOrThrow({ where: { id: m.sub.id } })).toMatchObject({ entitlementState: "ENDED", endedReason: "REFUNDED" });
    expect(fake.subs.get(m.subId)!.status).toBe("active"); // no network call inside the refund's transaction
    const s = await reconcileSubscriptions({ accountId: m.accountId });
    expect(s.outcomes.REFUND_END_CANCEL_ENSURED).toBe(1);
    expect(fake.subs.get(m.subId)!.status).toBe("canceled");
    await reconcileSubscriptions({ accountId: m.accountId });
    expect(fake.writes.filter((x) => x.op === "cancel")).toHaveLength(1);
  });
});

describe("disputes", () => {
  it("are mirrored as finance matters: the payment is marked disputed, reconciliation reports it until Stripe closes it; nothing else changes", async () => {
    install();
    const m = await member();
    const pay = await db.billingPayment.findFirstOrThrow({ where: { subscriptionId: m.sub.id } });
    const dp = fake.openDispute(pay.stripeChargeId, 1000);
    expect(await sendEvent("charge.dispute.created", { id: dp, object: "dispute", charge: pay.stripeChargeId })).toMatchObject({ status: "PROCESSED", outcome: "DISPUTE_OPEN" });
    const row = await db.billingDispute.findUniqueOrThrow({ where: { stripeDisputeId: dp } });
    expect(row).toMatchObject({ accountId: m.accountId, paymentId: pay.id, status: "needs_response", amount: 1000, closedAt: null });
    expect((await db.billingPayment.findUniqueOrThrow({ where: { id: pay.id } })).disputed).toBe(true);
    expect((await db.billingSubscription.findUniqueOrThrow({ where: { id: m.sub.id } })).entitlementState).toBe("ACTIVE");
    const open = (await db.$transaction((tx) => reconcileAll(tx, new Date()))).filter((p) => p.ref === row.id);
    expect(open).toEqual([{ check: "DISPUTE_OPEN", ref: row.id }]);
    fake.disputes.get(dp)!.status = "won";
    expect(await sendEvent("charge.dispute.closed", { id: dp, object: "dispute", charge: pay.stripeChargeId })).toMatchObject({ outcome: "DISPUTE_CLOSED" });
    expect((await db.billingDispute.findUniqueOrThrow({ where: { stripeDisputeId: dp } })).closedAt).not.toBeNull();
    expect((await db.$transaction((tx) => reconcileAll(tx, new Date()))).filter((p) => p.ref === row.id)).toEqual([]);
    expect((await sendEvent("charge.dispute.created", { id: "dp_fake_foreign", object: "dispute", charge: "ch_fake_not_ours" })).outcome).toMatch(/^DEFERRED/);
  });
});
