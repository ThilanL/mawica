// PG2D: Stripe dispute lifecycle (API 2026-11-18.endive), lost-dispute entitlement recovery (1B §11.5) and durable dispute audit.
// Isolated local test database and a fake Stripe gateway only: verified webhooks are signed locally, the dispute is "re-fetched"
// from a snapshot this file controls. No Stripe call, no real money, no staging access.
import Stripe from "stripe";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { POST as webhook } from "@/app/api/stripe/webhook/route";
import { applyStripeDisputeTx, DISPUTE_PHASE, disputeFunds } from "@/modules/billing/disputes";
import { FINANCIAL_AUDIT_ACTIONS } from "@/modules/billing/financial-audit";
import { PAYMENT_GATES } from "@/modules/billing/flags";
import { createSubscriptionCheckout } from "@/modules/billing/checkout/subscription";
import { reconcileAll } from "@/modules/billing/integrity";
import { clearPriceCache } from "@/modules/billing/prices";
import { approveRefund, openExceptionalRefund, requestPassRefund, submitRefund, type RefundActor } from "@/modules/billing/refunds";
import { stripeRefundAdapter } from "@/modules/billing/finance";
import { __setStripeGatewayForTests, type StripeGateway } from "@/modules/billing/stripe-gateway";
import { DISPUTE_EVENT_TYPES, SUPPORTED_EVENT_TYPES } from "@/modules/billing/webhook/handlers";
import { reserveCredits, settleReservation, type Tx } from "@/modules/wallet/engine";
import { grantPremiumPasses, reconcilePasses } from "@/modules/wallet/passes";
import { ensureWallet } from "@/modules/wallet/wallet";
import { fakeStripe, nowS } from "./stubs/fake-stripe-subscriptions";

const SECRET = "whsec_vitest_only_" + "pg2d".repeat(8);
const PREFIX = `evt_vitest_pg2d_${Date.now().toString(36)}_`;
const T0 = new Date();
const run = <T,>(fn: (tx: Tx) => Promise<T>) => db.$transaction(fn, { timeout: 30000, maxWait: 30000 });
let n = 0;
const uid = (p: string) => `${p}${Date.now().toString(36)}${(++n).toString(36)}`;
const key = () => uid("pg2d_").padEnd(16, "x");
const FINANCE: RefundActor = { type: "STAFF", id: "staff-finance-pg2d", role: "FINANCE" };
const OWNER: RefundActor = { type: "STAFF", id: "staff-owner-pg2d", role: "OWNER" };

// ------------------------------------------------------------------ the fake provider: dispute snapshots this file controls
type Snap = { charge: string; amount: number; currency: string; status: string; livemode: boolean; bts: number[] };
const snaps = new Map<string, Snap>();
let fake: ReturnType<typeof fakeStripe>;
let fetchHook: ((id: string) => Promise<void>) | null = null;
function install() {
  fake = fakeStripe();
  const gateway: StripeGateway = {
    ...fake.gateway,
    async retrieveDispute(id: string) {
      const s = snaps.get(id);
      if (!s) throw new Error("No such dispute");
      const copy = { ...s, bts: [...s.bts] }; // the snapshot is taken when Stripe answers
      if (fetchHook) await fetchHook(id);
      return disputeObject(id, copy);
    },
  };
  __setStripeGatewayForTests(gateway);
}
const disputeObject = (id: string, s: Snap) => ({
  id, object: "dispute", livemode: s.livemode, charge: s.charge, amount: s.amount, currency: s.currency, status: s.status, reason: "fraudulent", created: nowS(),
  balance_transactions: s.bts.map((amount, i) => ({ id: `txn_fake_${id}_${i}`, object: "balance_transaction", amount, currency: "aud", reporting_category: amount < 0 ? "dispute" : "dispute_reversal" })),
}) as unknown as Stripe.Dispute;
const open = (charge: string, amount: number, over: Partial<Snap> = {}) => { const id = uid("dp_fake_pg2d_"); snaps.set(id, { charge, amount, currency: "aud", status: "needs_response", livemode: false, bts: [], ...over }); return id; };
const set = (id: string, over: Partial<Snap>) => snaps.set(id, { ...snaps.get(id)!, ...over });

let ev = 0;
async function sendRaw(type: string, object: Record<string, unknown>) {
  const id = `${PREFIX}${++ev}`;
  const payload = JSON.stringify({ id, object: "event", api_version: "2026-11-18.endive", created: nowS(), livemode: false, type, data: { object } });
  const sig = Stripe.webhooks.generateTestHeaderString({ payload, secret: SECRET });
  const res = await webhook(new Request("http://localhost:3000/api/stripe/webhook", { method: "POST", headers: { "content-type": "application/json", "stripe-signature": sig }, body: payload }));
  expect(res.status).toBe(200);
}
async function deliver(type: string, disputeId: string, opts: { eventId?: string; secret?: string; charge?: string } = {}) {
  const id = opts.eventId ?? `${PREFIX}${++ev}`;
  const payload = JSON.stringify({ id, object: "event", api_version: "2026-11-18.endive", created: nowS(), livemode: false, type, data: { object: { id: disputeId, object: "dispute", charge: opts.charge ?? snaps.get(disputeId)?.charge } } });
  const sig = Stripe.webhooks.generateTestHeaderString({ payload, secret: opts.secret ?? SECRET });
  const res = await webhook(new Request("http://localhost:3000/api/stripe/webhook", { method: "POST", headers: { "content-type": "application/json", "stripe-signature": sig }, body: payload }));
  const row = await db.stripeEvent.findUnique({ where: { id } });
  return { http: res.status, eventId: id, status: row?.status ?? null, outcome: row?.outcome ?? null };
}

// ------------------------------------------------------------------ fixtures (isolated, synthetic)
async function person() {
  const id = crypto.randomUUID();
  const u = { id, email: `${id}@pg2d.example.test`, emailVerified: false }; // unverified: no welcome gift, so a premium send uses a pass
  await db.user.create({ data: { id, name: "", email: u.email, emailVerified: false } });
  await db.profile.create({ data: { userId: id, displayName: "Fixture", termsAcceptedAt: T0 } });
  const acc = await run((tx) => ensureWallet(tx, u, T0));
  const cust = await db.billingCustomer.create({ data: { accountId: acc.id, userId: id, stripeCustomerRef: uid("cus_t"), livemode: false } });
  return { u, acc, cust };
}
type P = Awaited<ReturnType<typeof person>>;
async function passOrder(p: P, quantity: number, unit = 299) {
  const o = await db.billingOrder.create({ data: { accountId: p.acc.id, customerId: p.cust.id, kind: "PREMIUM_PASS", catalogueCode: "premium_card", quantity, amountTotal: unit * quantity, status: "PAID", idempotencyKey: uid("o"), requestHash: "h", livemode: false } });
  const pay = await db.billingPayment.create({ data: { accountId: p.acc.id, orderId: o.id, stripeChargeId: uid("ch_fake_pg2d_"), amount: unit * quantity, currency: "aud", paidAt: T0, livemode: false } });
  const passes = await run((tx) => grantPremiumPasses(tx, { orderId: o.id, paidAt: T0, actor: { type: "SYSTEM", id: "vitest" } }));
  return { order: o, pay, passIds: passes.map((x) => x.passId) };
}
const passStates = async (orderId: string) => (await db.premiumPass.findMany({ where: { orderId }, orderBy: { ordinal: "asc" } })).map((x) => x.status);
const balance = async (orderId: string) => (await db.$queryRaw<{ s: number }[]>`SELECT COALESCE(SUM(g.remaining),0)::int AS s FROM "PremiumPass" p JOIN "CreditGrant" g ON g.id = p."grantId" WHERE p."orderId" = ${orderId}::uuid`)[0].s;
const mirror = (stripeDisputeId: string) => db.billingDispute.findUniqueOrThrow({ where: { stripeDisputeId } });
const history = async (stripeDisputeId: string) => db.billingDisputeEvent.findMany({ where: { dispute: { stripeDisputeId } }, orderBy: { id: "asc" } });
const audit = (stripeDisputeId: string) => db.financialAuditEvent.findMany({ where: { subjectType: "DISPUTE", subjectId: stripeDisputeId }, orderBy: { id: "asc" } });
const actions = async (d: string) => (await audit(d)).map((x) => x.action);
/** A pass spent on a delivered card (REDEEMED) or reserved by a scheduled card (HELD), through the real spend path. */
async function spend(p: P, outcome: "REDEEMED" | "SCHEDULED") {
  const r = await run((tx) => reserveCredits(tx, { id: p.acc.id, planKey: "free", periodAnchor: T0 }, { key: key(), request: { k: key() }, premium: true, deliverAt: outcome === "SCHEDULED" ? new Date(Date.now() + 86_400_000) : null, now: new Date() }));
  if (outcome === "REDEEMED") await run((tx) => settleReservation(tx, p.acc.id, r.reservationId, "COMMIT", { now: new Date() }));
}

let savedSecret: string | undefined;
beforeAll(() => { savedSecret = process.env.STRIPE_WEBHOOK_SECRET; process.env.STRIPE_WEBHOOK_SECRET = SECRET; });
afterEach(() => { __setStripeGatewayForTests(null); clearPriceCache(); fetchHook = null; });
afterAll(async () => {
  if (savedSecret === undefined) delete process.env.STRIPE_WEBHOOK_SECRET; else process.env.STRIPE_WEBHOOK_SECRET = savedSecret;
  await db.$disconnect();
});

describe("D0 scope and gates", () => {
  it("the configured API version's dispute statuses and events are all handled; live payments stay off", () => {
    for (const s of ["warning_needs_response", "warning_under_review", "warning_closed", "needs_response", "under_review", "won", "lost", "prevented", "appeal_needs_response", "appeal_under_review"]) expect(DISPUTE_PHASE[s]).toBeDefined();
    for (const t of ["charge.dispute.created", "charge.dispute.updated", "charge.dispute.closed", "charge.dispute.funds_withdrawn", "charge.dispute.funds_reinstated"]) {
      expect(SUPPORTED_EVENT_TYPES as readonly string[]).toContain(t);
      expect(DISPUTE_EVENT_TYPES as readonly string[]).toContain(t);
    }
    expect(Object.values(PAYMENT_GATES).every((v) => v === false)).toBe(true);
    expect(FINANCIAL_AUDIT_ACTIONS.filter((a) => a.startsWith("dispute."))).toHaveLength(9);
    expect(disputeFunds({ balance_transactions: [{ amount: -897 }, { amount: 897 }] } as unknown as Stripe.Dispute)).toEqual({ withdrawn: 897, reinstated: 897 });
  });
});

describe("D1 lifecycle of a pass-order dispute: open, funds withdrawn, lost, appeal, won, funds reinstated", () => {
  it("holds unspent passes, claws them back when lost, restores them when won on appeal; each step once, fully audited", async () => {
    install();
    const p = await person();
    const { order, pay } = await passOrder(p, 3);
    const dp = open(pay.stripeChargeId, 897);
    expect(await deliver("charge.dispute.created", dp)).toMatchObject({ http: 200, status: "PROCESSED", outcome: "DISPUTE_OPEN" });
    expect(await passStates(order.id)).toEqual(["DISPUTE_HOLD", "DISPUTE_HOLD", "DISPUTE_HOLD"]);
    expect(await balance(order.id)).toBe(0); // cannot be spent while the dispute is open
    expect((await db.billingPayment.findUniqueOrThrow({ where: { id: pay.id } })).disputed).toBe(true);

    set(dp, { bts: [-897] });
    await deliver("charge.dispute.funds_withdrawn", dp);
    expect(await mirror(dp)).toMatchObject({ fundsWithdrawnMinor: 897, entitlementState: "HELD" });
    set(dp, { status: "under_review" });
    await deliver("charge.dispute.updated", dp);
    set(dp, { status: "lost" });
    expect(await deliver("charge.dispute.closed", dp)).toMatchObject({ outcome: "DISPUTE_CLOSED" });
    expect(await passStates(order.id)).toEqual(["DISPUTE_LOST", "DISPUTE_LOST", "DISPUTE_LOST"]);
    expect(await balance(order.id)).toBe(0);
    expect(await mirror(dp)).toMatchObject({ entitlementState: "CLAWED_BACK", reviewRequired: false });

    set(dp, { status: "appeal_needs_response" });
    await deliver("charge.dispute.updated", dp);
    expect(await passStates(order.id)).toEqual(["DISPUTE_LOST", "DISPUTE_LOST", "DISPUTE_LOST"]); // an appeal changes nothing yet
    expect((await mirror(dp)).closedAt).toBeNull();
    set(dp, { status: "won", bts: [-897, 897] });
    await deliver("charge.dispute.closed", dp);
    expect(await passStates(order.id)).toEqual(["AVAILABLE", "AVAILABLE", "AVAILABLE"]);
    expect(await balance(order.id)).toBe(3);
    expect(await mirror(dp)).toMatchObject({ entitlementState: "RESTORED", fundsReinstatedMinor: 897 });

    expect((await history(dp)).map((h) => [h.fromStatus, h.toStatus, h.entitlementAction])).toEqual([
      [null, "needs_response", "HELD"], ["needs_response", "needs_response", "NONE"], ["needs_response", "under_review", "NONE"],
      ["under_review", "lost", "CLAWED_BACK"], ["lost", "appeal_needs_response", "NONE"], ["appeal_needs_response", "won", "RESTORED"],
    ]);
    expect(await actions(dp)).toEqual([
      "dispute.recorded", "dispute.entitlement_held", "dispute.funds_withdrawn", "dispute.status_changed", "dispute.status_changed",
      "dispute.entitlement_clawed_back", "dispute.status_changed", "dispute.status_changed", "dispute.funds_reinstated", "dispute.entitlement_restored",
    ]);
    expect(await run((tx) => reconcilePasses(tx, p.acc.id))).toEqual([]); // ledger and pass states agree throughout
  });

  it("a dispute won outright releases the held passes; an inquiry closed in Mawica's favour does too", async () => {
    install();
    const p = await person();
    const a = await passOrder(p, 2);
    const dp = open(a.pay.stripeChargeId, 598);
    await deliver("charge.dispute.created", dp);
    set(dp, { status: "won" });
    await deliver("charge.dispute.closed", dp);
    expect(await passStates(a.order.id)).toEqual(["AVAILABLE", "AVAILABLE"]);
    expect(await mirror(dp)).toMatchObject({ entitlementState: "RELEASED" });
    const b = await passOrder(p, 1);
    const inq = open(b.pay.stripeChargeId, 299, { status: "warning_needs_response" });
    await deliver("charge.dispute.created", inq);
    expect(await passStates(b.order.id)).toEqual(["DISPUTE_HOLD"]);
    set(inq, { status: "warning_closed" });
    await deliver("charge.dispute.closed", inq);
    expect(await passStates(b.order.id)).toEqual(["AVAILABLE"]);
    expect(await balance(a.order.id) + (await balance(b.order.id))).toBe(3);
  });
});

describe("D2 duplicates, concurrency, ordering and interrupted processing", () => {
  it("the same event delivered repeatedly and concurrently applies once", async () => {
    install();
    const p = await person();
    const { order, pay } = await passOrder(p, 2);
    const dp = open(pay.stripeChargeId, 598, { status: "lost" });
    const eventId = `${PREFIX}dup_${++ev}`;
    const out = await Promise.all([1, 2, 3, 4].map(() => deliver("charge.dispute.closed", dp, { eventId })));
    expect(out.every((o) => o.http === 200 || o.http === 500)).toBe(true);
    await deliver("charge.dispute.closed", dp, { eventId }); // a later redelivery
    expect(await passStates(order.id)).toEqual(["DISPUTE_LOST", "DISPUTE_LOST"]);
    expect(await history(dp)).toHaveLength(1);
    expect((await actions(dp)).filter((a) => a === "dispute.entitlement_clawed_back")).toHaveLength(1);
    expect(await db.ledgerEntry.count({ where: { reason: { startsWith: `dispute lost ${dp}` } } })).toBe(2); // one hold per pass, once
  });

  it("different events carrying the same verified state, processed concurrently, apply once", async () => {
    install();
    const p = await person();
    const { order, pay } = await passOrder(p, 3);
    const dp = open(pay.stripeChargeId, 897);
    await Promise.all(["charge.dispute.created", "charge.dispute.updated", "charge.dispute.funds_withdrawn", "charge.dispute.updated", "charge.dispute.updated"].map((t) => deliver(t, dp)));
    expect(await passStates(order.id)).toEqual(["DISPUTE_HOLD", "DISPUTE_HOLD", "DISPUTE_HOLD"]);
    expect(await history(dp)).toHaveLength(1);
    expect((await actions(dp)).filter((a) => a === "dispute.entitlement_held")).toHaveLength(1);
    expect(await db.ledgerEntry.count({ where: { reason: `dispute hold ${dp}` } })).toBe(3);
  });

  it("out of order: a late, older event never moves a lost dispute back, and an overtaken snapshot is refused", async () => {
    install();
    const p = await person();
    const { order, pay } = await passOrder(p, 1);
    const dp = open(pay.stripeChargeId, 299, { status: "lost" });
    await deliver("charge.dispute.closed", dp);
    await deliver("charge.dispute.created", dp); // delivered late: the verified re-fetch says "lost", nothing regresses
    expect((await mirror(dp)).status).toBe("lost");
    expect(await passStates(order.id)).toEqual(["DISPUTE_LOST"]);

    // An event whose snapshot was taken BEFORE a newer one was applied: its transaction finds the generation moved on and retries
    // with a fresh snapshot (never applies the old one).
    const q = await person();
    const o2 = await passOrder(q, 1);
    const d2 = open(o2.pay.stripeChargeId, 299);
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let first = true;
    fetchHook = async (id) => { if (id === d2 && first) { first = false; await gate; } };
    const slow = deliver("charge.dispute.created", d2); // snapshot: needs_response, then blocked
    await new Promise((r) => setTimeout(r, 50));
    set(d2, { status: "won" });
    await deliver("charge.dispute.closed", d2); // applied first: won
    release();
    await slow;
    expect((await mirror(d2)).status).toBe("won");
    expect(await passStates(o2.order.id)).toEqual(["AVAILABLE"]);
    expect((await history(d2)).map((h) => h.toStatus)).toEqual(["won"]); // the overtaken needs_response snapshot was never recorded
  });

  it("a failure part-way through rolls back everything; the redelivered event applies exactly once", async () => {
    install();
    const p = await person();
    const { order, pay } = await passOrder(p, 2);
    const dp = open(pay.stripeChargeId, 598);
    // Inject a failure into the financial audit write for this dispute only (isolated test database; removed right after).
    await db.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION pg2d_vitest_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF NEW."subjectId" = '${dp}' AND NEW.action = 'dispute.entitlement_held' THEN RAISE EXCEPTION 'injected audit failure'; END IF; RETURN NEW; END $$`);
    await db.$executeRawUnsafe(`CREATE TRIGGER pg2d_vitest_fail BEFORE INSERT ON "FinancialAuditEvent" FOR EACH ROW EXECUTE FUNCTION pg2d_vitest_fail()`);
    const eventId = `${PREFIX}crash_${++ev}`;
    try {
      const r = await deliver("charge.dispute.created", dp, { eventId });
      expect(r.http).toBe(500);
      expect(await db.billingDispute.findUnique({ where: { stripeDisputeId: dp } })).toBeNull();
      expect(await passStates(order.id)).toEqual(["AVAILABLE", "AVAILABLE"]);
      expect(await audit(dp)).toEqual([]);
    } finally {
      await db.$executeRawUnsafe(`DROP TRIGGER pg2d_vitest_fail ON "FinancialAuditEvent"`);
      await db.$executeRawUnsafe(`DROP FUNCTION pg2d_vitest_fail()`);
    }
    expect(await deliver("charge.dispute.created", dp, { eventId })).toMatchObject({ http: 200, status: "PROCESSED" }); // Stripe's retry
    expect(await passStates(order.id)).toEqual(["DISPUTE_HOLD", "DISPUTE_HOLD"]);
    expect(await actions(dp)).toEqual(["dispute.recorded", "dispute.entitlement_held"]);
  });

  it("one provider fact is applied once even if replayed with a different snapshot (defence behind the event claim)", async () => {
    const p = await person();
    const { order, pay } = await passOrder(p, 2);
    const id = uid("dp_fake_pg2d_");
    const fact = { eventId: `${PREFIX}replay_${++ev}`, eventType: "charge.dispute.updated" };
    const snap = (status: string) => disputeObject(id, { charge: pay.stripeChargeId, amount: 598, currency: "aud", status, livemode: false, bts: [] });
    await run((tx) => applyStripeDisputeTx(tx, snap("needs_response"), new Date(), { eventId: `${PREFIX}replay_${++ev}`, eventType: "charge.dispute.created" }));
    await run((tx) => applyStripeDisputeTx(tx, snap("under_review"), new Date(), fact));
    // The same provider event arrives again (e.g. an operator replay) while the dispute has moved on: nothing more happens.
    const again = await run((tx) => applyStripeDisputeTx(tx, snap("lost"), new Date(), fact));
    expect(again).toMatchObject({ status: "PROCESSED" });
    expect(await passStates(order.id)).toEqual(["DISPUTE_HOLD", "DISPUTE_HOLD"]);
    expect((await history(id)).map((h) => h.toStatus)).toEqual(["needs_response", "under_review"]);
    expect(await actions(id)).not.toContain("dispute.entitlement_clawed_back");
  });
});

describe("D3 entitlement recovery policy", () => {
  it("partial dispute: holds ceil(amount / unit), claws back floor(amount / unit), releases the rest", async () => {
    install();
    const p = await person();
    const { order, pay } = await passOrder(p, 4);
    const dp = open(pay.stripeChargeId, 400); // 1.34 passes' worth
    await deliver("charge.dispute.created", dp);
    expect(await passStates(order.id)).toEqual(["AVAILABLE", "AVAILABLE", "DISPUTE_HOLD", "DISPUTE_HOLD"]);
    set(dp, { status: "lost" });
    await deliver("charge.dispute.closed", dp);
    expect(await passStates(order.id)).toEqual(["AVAILABLE", "AVAILABLE", "AVAILABLE", "DISPUTE_LOST"]);
    expect(await balance(order.id)).toBe(3);
    const row = (await audit(dp)).find((x) => x.action === "dispute.entitlement_clawed_back")!;
    expect(row.detail).toMatchObject({ clawBackTarget: 1, clawedBack: 1, releasedBeyondAmount: 1 });
  });

  it("used passes are never taken back and the balance never goes negative; a scheduled card is not cancelled but flagged", async () => {
    install();
    const p = await person();
    const { order, pay } = await passOrder(p, 3);
    await spend(p, "REDEEMED");
    await spend(p, "SCHEDULED");
    expect((await passStates(order.id)).sort()).toEqual(["AVAILABLE", "HELD", "REDEEMED"]);
    const dp = open(pay.stripeChargeId, 897);
    await deliver("charge.dispute.created", dp);
    set(dp, { status: "lost" });
    await deliver("charge.dispute.closed", dp);
    expect((await passStates(order.id)).sort()).toEqual(["DISPUTE_LOST", "HELD", "REDEEMED"]);
    expect(await balance(order.id)).toBe(0);
    expect(await mirror(dp)).toMatchObject({ entitlementState: "CLAWED_BACK", reviewRequired: true, reviewReason: "LOST_SCHEDULED_PASS_DECISION" });
    expect(await db.creditReservation.count({ where: { accountId: p.acc.id, status: "HELD" } })).toBe(1); // the scheduled card still stands
    const review = (await audit(dp)).find((x) => x.action === "dispute.review_required")!;
    expect(review.detail).toMatchObject({ scheduledPasses: 1, shortfall: 2, usedNotRecovered: 1 });
  });

  it("membership payments: no automatic change to coverage or allowances; a lost dispute asks for a staff decision", async () => {
    install();
    const id = crypto.randomUUID();
    const u = { id, email: `${id}@pg2d.example.test`, emailVerified: true };
    await db.user.create({ data: { id, name: "", email: u.email, emailVerified: true } });
    const out = await createSubscriptionCheckout(u, { plan: "plus", interval: "month" }, { idempotencyKey: key().replace(/_/g, "x"), gateOpen: () => true, siteUrl: "http://localhost:3000" });
    const a = await db.subscriptionCheckout.findUniqueOrThrow({ where: { id: out.checkoutId } });
    const { subId } = fake.pay(a.stripeCheckoutSessionId!);
    await sendRaw("checkout.session.completed", { id: a.stripeCheckoutSessionId!, object: "checkout.session" });
    const sub = await db.billingSubscription.findUniqueOrThrow({ where: { stripeSubscriptionId: subId } });
    const pay = await db.billingPayment.findFirstOrThrow({ where: { subscriptionId: sub.id } });
    const before = await db.billingSubscription.findUniqueOrThrow({ where: { id: sub.id } });
    const dp = open(pay.stripeChargeId, pay.amount);
    await deliver("charge.dispute.created", dp);
    set(dp, { status: "lost" });
    await deliver("charge.dispute.closed", dp);
    expect(await mirror(dp)).toMatchObject({ entitlementState: "NONE", reviewRequired: true, reviewReason: "LOST_SUBSCRIPTION_POLICY_UNDEFINED" });
    const after = await db.billingSubscription.findUniqueOrThrow({ where: { id: sub.id } });
    expect({ ...after, updatedAt: null }).toEqual({ ...before, updatedAt: null });
    expect(await actions(dp)).toEqual(["dispute.recorded", "dispute.status_changed", "dispute.review_required"]);
  }, 60_000);

  it("refunds and disputes never recover twice: no refund leaves for a disputed payment; an overlap is flagged; a held pass cannot be refunded", async () => {
    install();
    const p = await person();
    // (a) approved refund, then the payment is disputed: submission is refused before any provider call
    const a = await passOrder(p, 1);
    const rf = await openExceptionalRefund({ accountId: p.acc.id, requestKey: key(), now: new Date(), actor: FINANCE, basis: "DEFECTIVE_SERVICE", amountMinor: 299, reason: "test", target: { kind: "PASS", passId: a.passIds[0] } });
    await approveRefund({ refundId: rf.id, actor: FINANCE, now: new Date(), reason: "ok", evidenceRef: "case-pg2d" });
    const dpa = open(a.pay.stripeChargeId, 299);
    await deliver("charge.dispute.created", dpa);
    await expect(submitRefund({ refundId: rf.id, now: new Date(), actor: OWNER, adapter: stripeRefundAdapter })).rejects.toMatchObject({ code: "DISPUTED" });
    expect(fake.writes.filter((w) => w.op === "refund")).toHaveLength(0);
    expect((await db.refundRequest.findUniqueOrThrow({ where: { id: rf.id } })).status).toBe("APPROVED");
    // (b) a held pass cannot be requested for a refund
    const b = await passOrder(p, 1);
    const dpb = open(b.pay.stripeChargeId, 299);
    await deliver("charge.dispute.created", dpb);
    await expect(requestPassRefund({ accountId: p.acc.id, passId: b.passIds[0], requestKey: key(), now: new Date(), actor: { type: "CUSTOMER", id: p.u.id } })).rejects.toMatchObject({ code: expect.stringMatching(/STATE|INELIGIBLE/) });
    // (c) part of the payment was already refunded and the dispute is then lost for the full amount: flagged, nothing taken twice
    const c = await passOrder(p, 2);
    await db.billingPayment.update({ where: { id: c.pay.id }, data: { amountRefunded: 299 } });
    const dpc = open(c.pay.stripeChargeId, 598, { status: "lost" });
    await deliver("charge.dispute.closed", dpc);
    expect(await mirror(dpc)).toMatchObject({ reviewRequired: true, reviewReason: "REFUND_AND_DISPUTE_OVERLAP" });
    expect(fake.writes.filter((w) => w.op === "refund")).toHaveLength(0); // never an automatic refund
  });

  it("prevented and unknown statuses change nothing automatically and ask for a decision", async () => {
    install();
    const p = await person();
    const { order, pay } = await passOrder(p, 1);
    const dp = open(pay.stripeChargeId, 299);
    await deliver("charge.dispute.created", dp);
    set(dp, { status: "prevented" });
    await deliver("charge.dispute.closed", dp);
    expect(await passStates(order.id)).toEqual(["DISPUTE_HOLD"]);
    expect(await mirror(dp)).toMatchObject({ reviewRequired: true, reviewReason: "PREVENTED_POLICY_UNDEFINED" });
    const q = await passOrder(p, 1);
    const du = open(q.pay.stripeChargeId, 299, { status: "some_future_status" });
    await deliver("charge.dispute.created", du);
    expect(await passStates(q.order.id)).toEqual(["AVAILABLE"]);
    expect(await mirror(du)).toMatchObject({ reviewRequired: true, reviewReason: "UNKNOWN_STATUS" });
  });

  it("a pass given back to a closed (deleted) account is forfeited, as at deletion", async () => {
    install();
    const p = await person();
    const { order, pay } = await passOrder(p, 1);
    const dp = open(pay.stripeChargeId, 299);
    await deliver("charge.dispute.created", dp);
    await db.creditAccount.update({ where: { id: p.acc.id }, data: { closedAt: new Date() } });
    set(dp, { status: "won" });
    await deliver("charge.dispute.closed", dp);
    expect(await passStates(order.id)).toEqual(["FORFEITED"]);
    expect(await balance(order.id)).toBe(0);
  });
});

describe("D4 verification of the provider fact", () => {
  it("an invalid signature is refused and changes nothing", async () => {
    install();
    const p = await person();
    const { order, pay } = await passOrder(p, 1);
    const dp = open(pay.stripeChargeId, 299, { status: "lost" });
    const r = await deliver("charge.dispute.closed", dp, { secret: "whsec_vitest_only_" + "wrong".repeat(6) });
    expect(r.http).toBe(400);
    expect(r.status).toBeNull();
    expect(await db.billingDispute.findUnique({ where: { stripeDisputeId: dp } })).toBeNull();
    expect(await passStates(order.id)).toEqual(["AVAILABLE"]);
  });

  it("wrong payment, currency, amount or mode is never applied", async () => {
    install();
    const p = await person();
    const { order, pay } = await passOrder(p, 1);
    const unknown = open(uid("ch_fake_unknown_"), 299);
    expect((await deliver("charge.dispute.created", unknown)).outcome).not.toMatch(/DISPUTE_(OPEN|CLOSED)/);
    const usd = open(pay.stripeChargeId, 299, { currency: "usd" });
    expect((await deliver("charge.dispute.created", usd)).outcome).toBe("DISPUTE_MISMATCH");
    const tooMuch = open(pay.stripeChargeId, 300);
    expect((await deliver("charge.dispute.created", tooMuch)).outcome).toBe("DISPUTE_MISMATCH");
    const live = disputeObject(uid("dp_fake_live_"), { charge: pay.stripeChargeId, amount: 299, currency: "aud", status: "lost", livemode: true, bts: [] });
    expect((await run((tx) => applyStripeDisputeTx(tx, live, new Date()))).status).toBe("IGNORED");
    for (const d of [unknown, usd, tooMuch]) expect(await db.billingDispute.findUnique({ where: { stripeDisputeId: d } })).toBeNull();
    expect(await passStates(order.id)).toEqual(["AVAILABLE"]);
    // a dispute already recorded against one payment can never be re-pointed at another
    const other = await passOrder(p, 1);
    const dp = open(pay.stripeChargeId, 299);
    await deliver("charge.dispute.created", dp);
    const moved = disputeObject(dp, { charge: other.pay.stripeChargeId, amount: 299, currency: "aud", status: "lost", livemode: false, bts: [] });
    expect(await run((tx) => applyStripeDisputeTx(tx, moved, new Date()))).toMatchObject({ status: "IGNORED", outcome: "DISPUTE_MISMATCH" });
    expect(await passStates(other.order.id)).toEqual(["AVAILABLE"]);
  });
});

describe("D5 audit content and integrity", () => {
  it("audit rows carry references, statuses, amounts and the provider event, and no personal data or payload", async () => {
    install();
    const p = await person();
    const { pay } = await passOrder(p, 1);
    const dp = open(pay.stripeChargeId, 299);
    const r = await deliver("charge.dispute.created", dp);
    const rows = await audit(dp);
    for (const x of rows) {
      expect(x).toMatchObject({ subjectType: "DISPUTE", amountMinor: 299, currency: "aud", actorType: "SYSTEM", actorId: "stripe-dispute", correlationId: r.eventId });
      expect(x.detail).toMatchObject({ disputeRef: dp, paymentId: pay.id, chargeRef: pay.stripeChargeId, toStatus: "needs_response", providerEventId: r.eventId, outcome: "DISPUTE_OPEN" });
      const text = JSON.stringify({ ...x, id: String(x.id) });
      expect(text).not.toContain(p.u.email);
      expect(text).not.toMatch(/\b\d{12,19}\b|last4|fingerprint|billing_details|cardholder|"email"/i); // no card data, no payload, no contact
      const allowed = ["disputeRef", "paymentId", "chargeRef", "fromStatus", "toStatus", "providerEventId", "providerEventType", "financialOperationRef", "fundsWithdrawnMinor",
        "fundsReinstatedMinor", "outcome", "entitlementAdjustmentRef", "passIds", "ledgerEntryIds", "passCount", "holdTarget", "clawBackTarget", "clawedBack", "releasedBeyondAmount",
        "usedNotRecovered", "scheduledPasses", "shortfall", "reviewReason"];
      expect(Object.keys(x.detail as object).filter((k) => !allowed.includes(k))).toEqual([]);
    }
    expect(rows.find((x) => x.action === "dispute.entitlement_held")!.detail).toMatchObject({ passCount: 1, entitlementAdjustmentRef: expect.stringMatching(/^dispute-history:\d+$/) });
    await expect(db.$executeRawUnsafe(`UPDATE "BillingDisputeEvent" SET outcome = 'x' WHERE "disputeId" = (SELECT id FROM "BillingDispute" WHERE "stripeDisputeId" = $1)`, dp)).rejects.toThrow(/append-only/);
    await expect(db.$executeRawUnsafe(`DELETE FROM "FinancialAuditEvent" WHERE "subjectId" = $1`, dp)).rejects.toThrow(/append-only/);
  });

  it("integrity: open and review-required disputes are reported; pass and dispute states always agree", async () => {
    const problems = await db.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM "PremiumPass" p JOIN "BillingDispute" d ON d.id = p."disputeId"
       WHERE (p.status::text = 'DISPUTE_HOLD' AND d.status IN ('won','warning_closed','lost'))
          OR (p.status::text = 'DISPUTE_LOST' AND d.status NOT IN ('lost','appeal_needs_response','appeal_under_review'))`;
    expect(problems[0].n).toBe(0);
    const [review] = await db.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM "BillingDispute" d JOIN "CreditAccount" a ON a.id = d."accountId" JOIN "user" u ON u.id = a."userId"
       WHERE d."reviewRequired" AND u.email LIKE '%@pg2d.example.test'`;
    expect(review.n).toBeGreaterThanOrEqual(4);
    const [flagged] = await db.$queryRaw<{ id: string }[]>`
      SELECT d.id::text FROM "BillingDispute" d JOIN "CreditAccount" a ON a.id = d."accountId" JOIN "user" u ON u.id = a."userId"
       WHERE d."reviewRequired" AND u.email LIKE '%@pg2d.example.test' LIMIT 1`;
    const problems2 = await db.$transaction((tx) => reconcileAll(tx, new Date()), { timeout: 60000 });
    expect(problems2).toContainEqual({ check: "DISPUTE_REVIEW_REQUIRED", ref: flagged.id });
    expect(problems2.filter((x) => x.check === "DISPUTE_PASS_MISMATCH")).toEqual([]);
  });
});
