import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import Stripe from "stripe";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { POST as webhook } from "@/app/api/stripe/webhook/route";
import { advanceDeletion, requestAccountDeletion } from "@/modules/account/deletion";
import { fileDeletionRegistry } from "@/modules/account/registry";
import { createSubscriptionCheckout } from "@/modules/billing/checkout/subscription";
import { SWEEP_MIN_AGE_MS } from "@/modules/billing/checkout/sweep";
import { submitApprovedRefundToStripe } from "@/modules/billing/finance";
import { clearPriceCache } from "@/modules/billing/prices";
import { approveRefund, openExceptionalRefund, type RefundActor } from "@/modules/billing/refunds";
import { __setStripeGatewayForTests, type StripeGateway } from "@/modules/billing/stripe-gateway";
import { reconcileSubscriptions } from "@/modules/billing/subscriptions/sweep";
import { postgresMediaStore } from "@/modules/media/store";
import { ensureWallet } from "@/modules/wallet/wallet";
import { fakeStripe, nowS } from "./stubs/fake-stripe-subscriptions";
import { callsInsideTransactions, transactionGuardedGateway, type GatewayCall } from "./stubs/tx-detector";

// PG2C (D-A): money leaves only on an OWNER's submission; the library now requires the submitting actor.
const OWNER_SUBMIT = { type: "STAFF" as const, id: "owner-vitest", role: "OWNER" as const };

// P2C (D5): Stripe network calls never run while a database transaction (pooled connection, advisory and row locks) is held.
// Every gateway call made by the flows below is checked against pg_stat_activity (tests/stubs/tx-detector.ts). The Premium Pass
// flows are covered in tests/e2b-b3.test.ts. Also P2C D4 (missed older paid invoices recorded exactly once). Fake Stripe; obviously
// fake ids; the committed gates stay closed.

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
    const reId = (await submitApprovedRefundToStripe(r.id, OWNER_SUBMIT)).providerRefundRef!;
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
    const reId = (await submitApprovedRefundToStripe(r.id, OWNER_SUBMIT)).providerRefundRef!;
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

/** Holds the FIRST call of one gateway method until released (its result is the state at call time), so another flow can overtake it. */
function holdFirst<K extends keyof StripeGateway>(base: StripeGateway, method: K) {
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  let first = true;
  const fn = base[method] as unknown as (...a: unknown[]) => Promise<unknown>;
  const gateway = { ...base, [method]: async (...a: unknown[]) => { const out = await fn.apply(base, a); if (first) { first = false; await held; } return out; } } as StripeGateway;
  return { gateway, release: () => release(), waitUntilHeld: async () => { while (first) await new Promise((r) => setTimeout(r, 5)); } };
}
const subObj = (m: { subId: string }) => ({ id: m.subId, object: "subscription", metadata: fake.subs.get(m.subId)!.metadata });
const invObj = (m: { subId: string }, id: string) => ({ id, object: "invoice", parent: { subscription_details: { subscription: m.subId, metadata: fake.subs.get(m.subId)!.metadata } } });

describe("Plus: subscription, invoice, dispute, sweep and deletion flows never call Stripe inside a transaction (Release B)", () => {
  it("checkout → renewal → failed renewal → cancellation → dispute → sweep → account deletion: every gateway call with no transaction open", async () => {
    install();
    const m = await member();
    const paid = fake.renew(m.subId, true);
    await sendEvent("invoice.paid", invObj(m, paid));
    const failed = fake.renew(m.subId, false);
    await sendEvent("invoice.payment_failed", invObj(m, failed));
    Object.assign(fake.subs.get(m.subId)!, { cancelAtPeriodEnd: true, canceledAt: nowS(), cancelAt: nowS() + 86_400 });
    await sendEvent("customer.subscription.updated", subObj(m));
    const dp = fake.openDispute(fake.chargeOf(m.invId), 1000);
    expect(await sendEvent("charge.dispute.created", { id: dp, object: "dispute", charge: fake.chargeOf(m.invId) })).toMatchObject({ outcome: "DISPUTE_OPEN" });
    const sweep = await reconcileSubscriptions({ accountId: m.accountId, now: new Date(Date.now() + SWEEP_MIN_AGE_MS + 60_000) });
    expect(sweep.errors).toBe(0);
    const methods = new Set(calls.map((c) => c.method));
    for (const used of ["createCheckoutSession", "retrieveCheckoutSession", "retrieveSubscription", "retrieveInvoice", "retrieveDispute", "listPaidSubscriptionInvoices"]) expect(methods).toContain(used);
    expect(callsInsideTransactions(calls)).toEqual([]);

    // Account deletion with a live subscription: the real (fake-Stripe) cancellation adapter, outside the step's transaction.
    calls.length = 0;
    Object.assign(fake.subs.get(m.subId)!, { cancelAtPeriodEnd: false, canceledAt: null, cancelAt: null });
    await sendEvent("customer.subscription.updated", subObj(m));
    const regDir = mkdtempSync(path.join(tmpdir(), "mawica-d5-"));
    const out = await requestAccountDeletion({ user: { id: m.u.id, email: m.u.email }, authenticatedAt: new Date(), requestKey: key(), confirmation: "DELETE", acknowledgeForfeiture: true, now: new Date() },
      { media: postgresMediaStore, registry: fileDeletionRegistry(path.join(regDir, "reg.jsonl")) });
    expect(fake.writes.filter((w) => w.op === "cancel")).toEqual([{ op: "cancel", id: m.subId, key: `mawica-cancel-${m.sub.id}` }]);
    expect(out.status).toBe("BILLING_CANCELLATION_PENDING");
    await sendEvent("customer.subscription.deleted", subObj(m));
    expect(await advanceDeletion(out.id, new Date(), { media: postgresMediaStore, registry: fileDeletionRegistry(path.join(regDir, "reg.jsonl")) })).toBe("COMPLETED");
    expect(calls.map((c) => c.method)).toContain("cancelSubscription");
    expect(callsInsideTransactions(calls)).toEqual([]);
  });

  it("out of order: a subscription snapshot overtaken by a newer one is refused and fetched again (no cancellation applied backwards)", async () => {
    install();
    const m = await member();
    const s = fake.subs.get(m.subId)!;
    Object.assign(s, { cancelAtPeriodEnd: true, canceledAt: nowS(), cancelAt: nowS() + 86_400 }); // customer schedules a cancellation…
    const h = holdFirst(fake.gateway, "retrieveSubscription");
    __setStripeGatewayForTests(h.gateway);
    const slow = sendEvent("customer.subscription.updated", subObj(m)); // …this delivery's snapshot says "cancelling"
    await h.waitUntilHeld();
    Object.assign(s, { cancelAtPeriodEnd: false, canceledAt: null, cancelAt: null }); // …and keeps the membership again
    expect(await sendEvent("customer.subscription.updated", subObj(m))).toMatchObject({ status: "PROCESSED", outcome: "NO_CHANGE" });
    const before = fake.calls.retrieveSub;
    h.release();
    expect(await slow).toMatchObject({ http: 200, status: "PROCESSED", outcome: "NO_CHANGE" }); // re-prepared with the current state
    expect(fake.calls.retrieveSub).toBe(before + 1);
    expect(await db.billingSubscription.findUniqueOrThrow({ where: { id: m.sub.id } })).toMatchObject({ cancelAtPeriodEnd: false, entitlementState: "ACTIVE" });
  });

  it("out of order: a dispute snapshot overtaken by the closing one never reopens the mirror", async () => {
    install();
    const m = await member();
    const charge = fake.chargeOf(m.invId);
    const dp = fake.openDispute(charge, 1000, "under_review");
    const h = holdFirst(fake.gateway, "retrieveDispute");
    __setStripeGatewayForTests(h.gateway);
    const slow = sendEvent("charge.dispute.updated", { id: dp, object: "dispute", charge });
    await h.waitUntilHeld();
    fake.disputes.get(dp)!.status = "won";
    expect(await sendEvent("charge.dispute.closed", { id: dp, object: "dispute", charge })).toMatchObject({ outcome: "DISPUTE_CLOSED" });
    h.release();
    expect(await slow).toMatchObject({ http: 200, outcome: "DISPUTE_CLOSED" });
    const d = await db.billingDispute.findUniqueOrThrow({ where: { stripeDisputeId: dp } });
    expect(d.status).toBe("won");
    expect(d.closedAt).not.toBeNull();
  });

  it("interrupted: a Stripe failure in the sweep changes nothing and the next run applies the missed renewal", async () => {
    install();
    const m = await member();
    fake.renew(m.subId, true); // its webhook never arrives
    const base = fake.gateway;
    let fail = true;
    __setStripeGatewayForTests({ ...base, async retrieveInvoice(id) { if (fail) { fail = false; throw new Error("simulated Stripe timeout"); } return base.retrieveInvoice(id); } });
    const later = new Date(Date.now() + SWEEP_MIN_AGE_MS + 60_000);
    expect((await reconcileSubscriptions({ accountId: m.accountId, now: later })).errors).toBe(1);
    expect(await db.billingPayment.count({ where: { subscriptionId: m.sub.id } })).toBe(1);
    expect((await reconcileSubscriptions({ accountId: m.accountId, now: later })).errors).toBe(0);
    expect(await db.billingPayment.count({ where: { subscriptionId: m.sub.id } })).toBe(2);
  });

  it("interrupted: a deletion whose Stripe cancellation timed out after Stripe applied it retries without cancelling twice", async () => {
    install();
    const m = await member();
    const regDir = mkdtempSync(path.join(tmpdir(), "mawica-d5-"));
    const deps = { media: postgresMediaStore, registry: fileDeletionRegistry(path.join(regDir, "reg.jsonl")) };
    fake.knobs.failNext = "after";
    const out = await requestAccountDeletion({ user: { id: m.u.id, email: m.u.email }, authenticatedAt: new Date(), requestKey: key(), confirmation: "DELETE", acknowledgeForfeiture: true, now: new Date() }, deps);
    expect(out.status).toBe("RETRY_REQUIRED");
    expect(await db.accountDeletion.findUniqueOrThrow({ where: { id: out.id } })).toMatchObject({ resumeAt: "ACCOUNT_RESTRICTED" });
    expect(await advanceDeletion(out.id, new Date(), deps)).toBe("BILLING_CANCELLATION_PENDING");
    expect(fake.writes.filter((w) => w.op === "cancel")).toHaveLength(1); // the retry read Stripe first: already canceled
    expect(callsInsideTransactions(calls)).toEqual([]);
  });
});

describe("D4: older paid invoices whose webhook was missed are recorded exactly once", () => {
  it("the sweep lists paid invoices (paginated), retrieves only unrecorded ones, and records each payment once, also when two sweeps race", async () => {
    install();
    const m = await member();
    const r1 = fake.renew(m.subId, true);
    const r2 = fake.renew(m.subId, true);
    const r3 = fake.renew(m.subId, true); // the latest; r1 and r2 are older invoices whose invoice.paid never arrived
    fake.knobs.invoicePageSize = 2;
    const later = new Date(Date.now() + SWEEP_MIN_AGE_MS + 60_000);
    const [a, b] = await Promise.all([reconcileSubscriptions({ accountId: m.accountId, now: later }), reconcileSubscriptions({ accountId: m.accountId, now: later })]);
    expect(a.errors + b.errors).toBe(0);
    const pays = await db.billingPayment.findMany({ where: { subscriptionId: m.sub.id }, orderBy: { stripeInvoiceId: "asc" } });
    expect(pays.map((p) => p.stripeInvoiceId).sort()).toEqual([m.invId, r1, r2, r3].sort());
    expect(pays.every((p) => p.amount === 1000 && p.accountId === m.accountId)).toBe(true);
    // A further run lists again but retrieves nothing historical: everything is recorded.
    const retrieved = fake.calls.retrieveInv;
    const lists = fake.calls.listInv;
    calls.length = 0; // the racing sweeps above see each other's transactions; this run is alone
    await reconcileSubscriptions({ accountId: m.accountId, now: later });
    expect(fake.calls.listInv).toBeGreaterThan(lists);
    expect(fake.calls.retrieveInv - retrieved).toBe(1); // the latest invoice only (always part of the snapshot)
    expect(await db.billingPayment.count({ where: { subscriptionId: m.sub.id } })).toBe(4);
    expect(callsInsideTransactions(calls)).toEqual([]);
  });

  it("historical invoices are payment records only: no entitlement fact, coverage never moves backwards", async () => {
    install();
    const m = await member();
    const r1 = fake.renew(m.subId, true);
    const r2 = fake.renew(m.subId, true);
    await sendEvent("invoice.paid", invObj(m, r2)); // only the latest was delivered
    const before = await db.billingSubscription.findUniqueOrThrow({ where: { id: m.sub.id } });
    const audit = await db.subscriptionLifecycleEvent.count({ where: { subscriptionId: m.sub.id } });
    await reconcileSubscriptions({ accountId: m.accountId, now: new Date(Date.now() + SWEEP_MIN_AGE_MS + 60_000) });
    expect(await db.billingPayment.count({ where: { stripeInvoiceId: r1 } })).toBe(1);
    const after = await db.billingSubscription.findUniqueOrThrow({ where: { id: m.sub.id } });
    expect(after.paidThrough?.getTime()).toBe(before.paidThrough?.getTime());
    expect(await db.subscriptionLifecycleEvent.count({ where: { subscriptionId: m.sub.id } })).toBe(audit);
  });
});
