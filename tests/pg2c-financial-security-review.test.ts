// PG2C final financial security review: deterministic evidence for refund concurrency, recovery and audit behaviour, using the fake
// Stripe gateway (idempotency keys replayed like Stripe's; no network). `it.fails` marks a KNOWN GAP the review reports: the test
// states the required behaviour and is expected to fail until that gap is fixed (then it must be flipped to `it`).
import Stripe from "stripe";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { POST as webhook } from "@/app/api/stripe/webhook/route";
import { createSubscriptionCheckout } from "@/modules/billing/checkout/subscription";
import { stripeRefundAdapter, submitApprovedRefundToStripe } from "@/modules/billing/finance";
import { clearPriceCache } from "@/modules/billing/prices";
import { approveRefund, openExceptionalRefund, reconcileRefunds, submitRefund, type RefundActor } from "@/modules/billing/refunds";
import { __setStripeGatewayForTests, type StripeGateway } from "@/modules/billing/stripe-gateway";
import { ensureWallet } from "@/modules/wallet/wallet";
import { fakeStripe, nowS } from "./stubs/fake-stripe-subscriptions";

const SECRET = "whsec_vitest_only_" + "revw".repeat(8);
const PREFIX = `evt_vitest_pg2c_review_${Date.now().toString(36)}_`;
const FINANCE: RefundActor = { type: "STAFF", id: "staff-finance-review", role: "FINANCE" };
const OWNER: RefundActor = { type: "STAFF", id: "staff-owner-review", role: "OWNER" };
const key = () => crypto.randomUUID().replace(/-/g, "");
let ev = 0;
let fake: ReturnType<typeof fakeStripe>;
const install = (gateway?: (g: StripeGateway) => StripeGateway) => { fake = fakeStripe(); __setStripeGatewayForTests(gateway ? gateway(fake.gateway) : fake.gateway); };
const refundWrites = () => fake.writes.filter((w) => w.op === "refund");

const sendEvent = async (type: string, object: Record<string, unknown>) => {
  const id = `${PREFIX}${++ev}`;
  const payload = JSON.stringify({ id, object: "event", api_version: "2026-11-18.endive", created: nowS(), livemode: false, type, data: { object } });
  const sig = Stripe.webhooks.generateTestHeaderString({ payload, secret: SECRET });
  const res = await webhook(new Request("http://localhost:3000/api/stripe/webhook", { method: "POST", headers: { "content-type": "application/json", "stripe-signature": sig }, body: payload }));
  expect(res.status).toBe(200);
  return db.stripeEvent.findUniqueOrThrow({ where: { id } }).then((r) => ({ status: r.status, outcome: r.outcome }));
};
async function member() {
  const id = crypto.randomUUID();
  const u = { id, email: `${id}@pg2c-review.example.test`, emailVerified: true };
  await db.user.create({ data: { id, name: "", email: u.email, emailVerified: true } });
  const acc = await db.$transaction((tx) => ensureWallet(tx, u, new Date()));
  const out = await createSubscriptionCheckout(u, { plan: "plus", interval: "month" }, { idempotencyKey: key(), gateOpen: () => true, siteUrl: "http://localhost:3000" });
  const a = await db.subscriptionCheckout.findUniqueOrThrow({ where: { id: out.checkoutId } });
  const { subId } = fake.pay(a.stripeCheckoutSessionId!);
  await sendEvent("checkout.session.completed", { id: a.stripeCheckoutSessionId!, object: "checkout.session" });
  const sub = await db.billingSubscription.findUniqueOrThrow({ where: { stripeSubscriptionId: subId } });
  const pay = await db.billingPayment.findFirstOrThrow({ where: { subscriptionId: sub.id } });
  return { accountId: acc.id, pay };
}
async function approved(amount = 300) {
  const m = await member();
  const r = await openExceptionalRefund({ accountId: m.accountId, requestKey: key(), now: new Date(), actor: FINANCE, basis: "DEFECTIVE_SERVICE", amountMinor: amount, reason: "review", target: { kind: "SUBSCRIPTION_PAYMENT", paymentId: m.pay.id } });
  await approveRefund({ refundId: r.id, actor: FINANCE, now: new Date(), reason: "approved", evidenceRef: "case-review" });
  return { ...m, refundId: r.id };
}
const audit = (refundId: string) => db.financialAuditEvent.findMany({ where: { subjectType: "REFUND", subjectId: refundId }, orderBy: { id: "asc" } }).then((r) => r.map((x) => x.action));
const row = (refundId: string) => db.refundRequest.findUniqueOrThrow({ where: { id: refundId } });
/** Stripe forgets idempotency keys after about 24 hours: model it by making every later create use a key Stripe has never seen. */
const afterWindow = (g: StripeGateway): StripeGateway => ({ ...g, createRefund: (p, k) => g.createRefund(p, `${k}:after-24h:${crypto.randomUUID()}`) });

let savedSecret: string | undefined;
beforeAll(() => { savedSecret = process.env.STRIPE_WEBHOOK_SECRET; process.env.STRIPE_WEBHOOK_SECRET = SECRET; });
afterEach(() => { __setStripeGatewayForTests(null); clearPriceCache(); });
afterAll(async () => {
  // No refund drift for later suites: settle this file's refunds that still await the provider (simulated verified facts only).
  const open = await db.$queryRaw<{ id: string; ref: string | null }[]>`
    SELECT r.id::text, r."providerRefundRef" AS ref FROM "RefundRequest" r JOIN "CreditAccount" a ON a.id = r."accountId" JOIN "user" u ON u.id = a."userId"
     WHERE u.email LIKE '%@pg2c-review.example.test' AND r.status = 'AWAITING_PROVIDER'`;
  const { applyRefundOutcome, simulatedRefundAdapter } = await import("@/modules/billing/refunds");
  for (const r of open) {
    const ref = r.ref ?? (await submitRefund({ refundId: r.id, now: new Date(), actor: OWNER, adapter: simulatedRefundAdapter })).providerRefundRef!;
    const amt = (await row(r.id)).amountMinor;
    await applyRefundOutcome({ factId: `review_${crypto.randomUUID()}`, refundId: r.id, providerRefundRef: ref, outcome: "SUCCEEDED", amountMinor: amt, currency: "aud", occurredAt: new Date() }, new Date());
  }
  if (savedSecret === undefined) delete process.env.STRIPE_WEBHOOK_SECRET; else process.env.STRIPE_WEBHOOK_SECRET = savedSecret;
  await db.$disconnect();
});

describe("R1 concurrency: duplicate submissions and over-refunds", () => {
  it("two concurrent OWNER submissions of one refund create exactly one Stripe refund and record one provider ref", async () => {
    install();
    const { refundId } = await approved();
    const results = await Promise.allSettled([submitApprovedRefundToStripe(refundId, OWNER), submitApprovedRefundToStripe(refundId, OWNER)]);
    expect(results.filter((r) => r.status === "fulfilled").length).toBeGreaterThanOrEqual(1);
    expect(refundWrites()).toHaveLength(1);
    expect([...fake.refunds.values()].filter((r) => r.metadata.mawica_refund_id === refundId)).toHaveLength(1);
    expect((await row(refundId)).providerRefundRef).toMatch(/^re_fake_/);
    expect((await audit(refundId)).filter((a) => a === "refund.submit.intent")).toHaveLength(1); // one APPROVED -> AWAITING transition
  });

  it("a second refund request against the same payment cannot exceed what was paid (database trigger)", async () => {
    install();
    const m = await member();
    const total = m.pay.amount;
    await openExceptionalRefund({ accountId: m.accountId, requestKey: key(), now: new Date(), actor: FINANCE, basis: "DEFECTIVE_SERVICE", amountMinor: total - 100, reason: "first", target: { kind: "SUBSCRIPTION_PAYMENT", paymentId: m.pay.id } });
    await expect(openExceptionalRefund({ accountId: m.accountId, requestKey: key(), now: new Date(), actor: FINANCE, basis: "DUPLICATE_PAYMENT", amountMinor: 101, reason: "second", target: { kind: "SUBSCRIPTION_PAYMENT", paymentId: m.pay.id } })).rejects.toThrow(/exceed/);
    expect(await db.refundRequest.count({ where: { paymentId: m.pay.id } })).toBe(1);
  });

  it("concurrent requests for the same payment: at most the paid amount is ever requested", async () => {
    install();
    const m = await member();
    const half = Math.floor(m.pay.amount / 2) + 1; // two of these exceed the payment
    const open = (basis: "DEFECTIVE_SERVICE" | "DUPLICATE_PAYMENT") => openExceptionalRefund({ accountId: m.accountId, requestKey: key(), now: new Date(), actor: FINANCE, basis, amountMinor: half, reason: "race", target: { kind: "SUBSCRIPTION_PAYMENT", paymentId: m.pay.id } });
    const out = await Promise.allSettled([open("DEFECTIVE_SERVICE"), open("DUPLICATE_PAYMENT")]);
    expect(out.filter((o) => o.status === "fulfilled")).toHaveLength(1);
    const sum = (await db.refundRequest.findMany({ where: { paymentId: m.pay.id } })).reduce((a, r) => a + r.amountMinor, 0);
    expect(sum).toBeLessThanOrEqual(m.pay.amount);
  });
});

describe("R2 recovery: crash after Stripe accepts, and resumes after the idempotency window", () => {
  it("Stripe applied the refund but the answer was lost; a resume AFTER the key expired adopts it (still one Stripe refund)", async () => {
    install(afterWindow);
    const { refundId } = await approved();
    fake.knobs.failNext = "after";
    await expect(submitApprovedRefundToStripe(refundId, OWNER)).rejects.toThrow();
    expect(await row(refundId)).toMatchObject({ status: "AWAITING_PROVIDER", providerRefundRef: null });
    const resumed = await submitApprovedRefundToStripe(refundId, OWNER);
    expect(refundWrites()).toHaveLength(1);
    expect(resumed.providerRefundRef).toMatch(/^re_fake_/);
    expect((await audit(refundId)).slice(-2)).toEqual(["refund.submit.resumed", "refund.submit.adopted"]);
  });

  it("control: WITHOUT the lookup, the same resume would refund twice (why F-4 matters)", async () => {
    install(afterWindow);
    const { refundId } = await approved();
    fake.knobs.failNext = "after";
    await expect(submitApprovedRefundToStripe(refundId, OWNER)).rejects.toThrow();
    const noLookup = { submit: stripeRefundAdapter.submit };
    await submitRefund({ refundId, now: new Date(), actor: OWNER, adapter: noLookup });
    expect(refundWrites()).toHaveLength(2);
    // Settle the extra fake refund's record: only Mawica's own recorded ref is applied; the other would be UNTRACKED/MISMATCH.
  });

  it("a failed or incomplete lookup never authorises a create: the refund stays resumable and reconciliation reports it", async () => {
    install((g) => ({ ...afterWindow(g), retrieveCharge: async () => { throw new Error("Stripe unavailable"); } }));
    const { refundId, accountId } = await approved();
    fake.knobs.failNext = "after";
    await expect(submitApprovedRefundToStripe(refundId, OWNER)).rejects.toThrow();
    await expect(submitApprovedRefundToStripe(refundId, OWNER)).rejects.toThrow("Stripe unavailable");
    expect(refundWrites()).toHaveLength(1);
    expect(await row(refundId)).toMatchObject({ status: "AWAITING_PROVIDER", providerRefundRef: null });
    const later = new Date(Date.now() + 16 * 60_000);
    expect(await db.$transaction((tx) => reconcileRefunds(tx, later, accountId))).toEqual([{ refundId, problem: "SUBMISSION_UNCONFIRMED" }]);
    expect((await audit(refundId)).filter((a) => a === "refund.submit.failed").length).toBeGreaterThanOrEqual(1);
  });

  it("an incomplete refund list (has_more) on the charge stops the resume without creating", async () => {
    install((g) => ({ ...afterWindow(g), retrieveCharge: async (id: string) => { const c = await g.retrieveCharge(id); return { ...c, refunds: { ...c.refunds!, has_more: true } } as Stripe.Charge; } }));
    const { refundId } = await approved();
    fake.knobs.failNext = "after";
    await expect(submitApprovedRefundToStripe(refundId, OWNER)).rejects.toThrow();
    await expect(submitApprovedRefundToStripe(refundId, OWNER)).rejects.toMatchObject({ code: "STATE" });
    expect(refundWrites()).toHaveLength(1);
  });

  it("a pending Stripe refund is recorded but not treated as successful; no money is mirrored and no entitlement changes", async () => {
    install();
    const { refundId, pay } = await approved();
    fake.knobs.refundStatus = "pending";
    const v = await submitApprovedRefundToStripe(refundId, OWNER);
    expect(await sendEvent("refund.created", { id: v.providerRefundRef!, object: "refund", charge: fake.refunds.get(v.providerRefundRef!)!.charge })).toMatchObject({ status: "PROCESSED" });
    expect((await row(refundId)).status).toBe("AWAITING_PROVIDER");
    expect((await db.billingPayment.findUniqueOrThrow({ where: { id: pay.id } })).amountRefunded).toBe(0);
  });

  it.fails("KNOWN GAP A-1: when the WEBHOOK adopts a lost submission, the financial audit also records the outcome", async () => {
    install();
    const { refundId } = await approved();
    fake.knobs.failNext = "after";
    await expect(submitApprovedRefundToStripe(refundId, OWNER)).rejects.toThrow();
    const reId = [...fake.refunds.keys()].find((k) => fake.refunds.get(k)!.metadata.mawica_refund_id === refundId)!;
    await sendEvent("refund.created", { id: reId, object: "refund", charge: fake.refunds.get(reId)!.charge });
    expect((await row(refundId)).providerRefundRef).toBe(reId); // the refund itself is recovered (this part holds today)
    expect(await audit(refundId)).toContain("refund.submit.adopted"); // ...but no audit outcome row is written today
  });
});

describe("R3 audit retries cannot hide separate operations", () => {
  it.fails("KNOWN GAP A-2: two separate failed attempts given the same `now` are both recorded", async () => {
    install((g) => ({ ...g, createRefund: async () => { throw new Error("Stripe unavailable"); } }));
    const { refundId } = await approved();
    const now = new Date();
    await expect(submitApprovedRefundToStripe(refundId, OWNER, now)).rejects.toThrow();
    await expect(submitApprovedRefundToStripe(refundId, OWNER, now)).rejects.toThrow();
    expect((await audit(refundId)).filter((a) => a === "refund.submit.failed")).toHaveLength(2);
  });
});

describe("R4 financial records survive account deletion", () => {
  it("FinancialAuditEvent has no foreign key to users or accounts (nothing cascades) and the deletion workflow never touches it", async () => {
    const fks = await db.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM information_schema.table_constraints WHERE table_name = 'FinancialAuditEvent' AND constraint_type = 'FOREIGN KEY'`;
    expect(fks[0].n).toBe(0);
    const { readFileSync } = await import("node:fs");
    for (const f of ["src/modules/account/deletion.ts", "src/modules/retention/cleanup.ts"]) expect(readFileSync(f, "utf8")).not.toMatch(/FinancialAuditEvent|financialAuditEvent/);
  });
});
