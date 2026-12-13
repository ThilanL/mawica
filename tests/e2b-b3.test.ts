import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import Stripe from "stripe";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { POST } from "@/app/api/stripe/webhook/route";
import { applyCheckoutSession, lockStripeObject } from "@/modules/billing/checkout/fulfil";
import { CHECKOUT_LIFETIME_MS, createPremiumPassCheckout } from "@/modules/billing/checkout/premium-pass";
import { expireOpenCheckoutSessions, reconcilePendingCheckoutOrders, SWEEP_MIN_AGE_MS } from "@/modules/billing/checkout/sweep";
import { PAYMENT_GATES } from "@/modules/billing/flags";
import { reconcileAll } from "@/modules/billing/integrity";
import { clearPriceCache } from "@/modules/billing/prices";
import { __setStripeGatewayForTests, type StripeGateway } from "@/modules/billing/stripe-gateway";
import { __setHandlerForTests, type EventHandler } from "@/modules/billing/webhook/handlers";
import { ensureWallet } from "@/modules/wallet/wallet";
import { noSubscriptionWrites } from "./stubs/fake-stripe-subscriptions";
import { callsInsideTransactions, transactionGuardedGateway, type GatewayCall } from "./stubs/tx-detector";

// E2B phase B3: verified fulfilment through the real signed webhook route, the sweep, and the reconciliation checks. Stripe is a fake
// gateway (no network); orders are created through the B2 service via its gate seam. The committed gates stay closed throughout, which
// also proves decision D-3 (an order created while open is fulfilled after the gates close). Obviously fake Stripe-shaped ids only.

const SECRET = "whsec_vitest_only_" + "e2b3e2b3e2b3e2b3e2b3e2b3e2b3e2b3";
const PREFIX = `evt_vitest_e2b3_${Date.now().toString(36)}_`;
let n = 0;
const seq = () => `${Date.now().toString(36)}${(++n).toString(36)}`;
const key = () => crypto.randomUUID().replace(/-/g, "");
const dec = (v: string) => ({ toString: () => v }) as unknown as Stripe.Price["unit_amount_decimal"];
const LOOKUP = "mawica_premium_card_aud_v1";

type Phase = "open" | "paid" | "expired" | "failed" | "processing";
type Rec = { params: Stripe.Checkout.SessionCreateParams; phase: Phase; piId: string; chargeId: string; paidAt: number };
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Tamper = (s: any) => void;

function fakeStripe() {
  const recs = new Map<string, Rec>();
  const calls = { retrieve: 0, expire: 0 };
  let tamper: Tamper | null = null;
  let failRetrieve = 0;
  const customers = new Map<string, Stripe.Customer>();
  const build = (id: string): Stripe.Checkout.Session => {
    const r = recs.get(id);
    if (!r) throw new Error("No such checkout session");
    const md = r.params.metadata!;
    const paidLike = r.phase === "paid" || r.phase === "failed" || r.phase === "processing";
    const charge = { id: r.chargeId, object: "charge", livemode: false, paid: true, captured: true, status: "succeeded", amount: 299, currency: "aud", created: r.paidAt, payment_intent: r.piId };
    const pi = paidLike ? {
      id: r.piId, object: "payment_intent", livemode: false, amount_received: r.phase === "paid" ? 299 : 0, currency: "aud", customer: r.params.customer, metadata: { ...md },
      status: r.phase === "paid" ? "succeeded" : r.phase === "failed" ? "requires_payment_method" : "processing", latest_charge: r.phase === "paid" ? charge : null,
    } : null;
    const s = {
      id, object: "checkout.session", livemode: false, mode: "payment", client_reference_id: r.params.client_reference_id, metadata: { ...md }, customer: r.params.customer,
      amount_total: 299, currency: "aud", expires_at: r.params.expires_at, url: r.phase === "open" ? `https://checkout.stripe.com/c/pay/${id}` : null,
      status: r.phase === "open" ? "open" : r.phase === "expired" ? "expired" : "complete", payment_status: r.phase === "paid" ? "paid" : "unpaid",
      payment_intent: pi,
      line_items: { object: "list", has_more: false, data: [{ id: `li_fake_${id}`, quantity: 1, amount_total: 299, currency: "aud", price: { id: (r.params.line_items![0] as { price: string }).price, lookup_key: LOOKUP } }] },
    };
    if (tamper) tamper(s);
    return s as unknown as Stripe.Checkout.Session;
  };
  const gateway: StripeGateway = {
    async retrieveOwnAccount() { return { id: "acct_fake0000000000000", country: "AU", default_currency: "aud", charges_enabled: true }; }, // P2B
    async listPricesByLookupKey() {
      return [{ id: "price_fake_premium", object: "price", active: true, livemode: false, lookup_key: LOOKUP, currency: "aud", unit_amount: 299, unit_amount_decimal: dec("299"),
        billing_scheme: "per_unit", type: "one_time", recurring: null, metadata: { mawica_catalogue_code: "premium_card" },
        product: { id: "mawica_premium_pass", object: "product", active: true } } as unknown as Stripe.Price];
    },
    async createCustomer({ accountId }, k) {
      if (!customers.has(k)) customers.set(k, { id: `cus_fake_${seq()}`, object: "customer", livemode: false, metadata: { mawica_account_id: accountId } } as unknown as Stripe.Customer);
      return customers.get(k)!;
    },
    async createCheckoutSession(params) {
      const id = `cs_test_fake_${seq()}`;
      recs.set(id, { params, phase: "open", piId: `pi_fake_${seq()}`, chargeId: `ch_fake_${seq()}`, paidAt: Math.floor(Date.now() / 1000) });
      return build(id);
    },
    async retrieveCheckoutSession(id) {
      calls.retrieve++;
      if (failRetrieve > 0) { failRetrieve--; throw new Error("simulated Stripe timeout"); }
      await new Promise((r) => setTimeout(r, 2));
      return build(id);
    },
    async expireCheckoutSession(id) {
      calls.expire++;
      const r = recs.get(id)!;
      if (r.phase !== "open") throw new Error("session is not open");
      r.phase = "expired";
      return build(id);
    },
    async retrieveSubscription() { throw new Error("subscriptions are not used here (E2C)"); },
    async retrieveInvoice() { throw new Error("invoices are not used here (E2C)"); },
    ...noSubscriptionWrites,
  };
  return {
    gateway, calls, recs,
    set: (id: string, phase: Phase) => { recs.get(id)!.phase = phase; },
    tamper: (t: Tamper | null) => { tamper = t; },
    failNextRetrieves: (k: number) => { failRetrieve = k; },
  };
}

function signedPost(event: object) {
  const payload = JSON.stringify(event);
  const sig = Stripe.webhooks.generateTestHeaderString({ payload, secret: SECRET });
  return POST(new Request("http://localhost:3000/api/stripe/webhook", { method: "POST", headers: { "content-type": "application/json", "stripe-signature": sig }, body: payload }));
}
let ev = 0;
const event = (type: string, sessionId: string, over: { id?: string; created?: number } = {}) => ({
  id: over.id ?? `${PREFIX}${++ev}`, object: "event", api_version: "2026-11-18.endive", created: over.created ?? Math.floor(Date.now() / 1000), livemode: false, type,
  data: { object: { id: sessionId, object: "checkout.session" } },
});
const send = (type: string, sessionId: string, over: { id?: string; created?: number } = {}) => signedPost(event(type, sessionId, over));
const outcomeOf = (id: string) => db.stripeEvent.findUniqueOrThrow({ where: { id } }).then((r) => ({ status: r.status, outcome: r.outcome }));

async function mkUser() {
  const id = crypto.randomUUID();
  const u = { id, email: `${id}@e2b3.example.test`, emailVerified: false };
  await db.user.create({ data: { id, name: "", email: u.email, emailVerified: false } });
  const acc = await db.$transaction((tx) => ensureWallet(tx, u, new Date()));
  return { u, accountId: acc.id };
}

let fake: ReturnType<typeof fakeStripe>;
async function order(purpose: "general" | "card" = "general") {
  const { u, accountId } = await mkUser();
  const input = purpose === "card" ? { purpose, publishKey: key() } as const : { purpose } as const;
  const out = await createPremiumPassCheckout(u, input, { idempotencyKey: key(), gateOpen: () => true, siteUrl: "http://localhost:3000" });
  const o = await db.billingOrder.findUniqueOrThrow({ where: { id: out.orderId } });
  return { u, accountId, orderId: out.orderId, sessionId: o.stripeCheckoutSessionId! };
}
const state = async (orderId: string, accountId: string) => ({
  order: await db.billingOrder.findUniqueOrThrow({ where: { id: orderId } }),
  passes: await db.premiumPass.count({ where: { orderId } }),
  payments: await db.billingPayment.count({ where: { orderId } }),
  grants: await db.creditGrant.count({ where: { accountId, source: "PURCHASE" } }),
});
const problemsFor = async (refs: string[]) => (await db.$transaction((tx) => reconcileAll(tx, new Date()))).filter((p) => refs.includes(p.ref));

let savedSecret: string | undefined;
beforeAll(() => { savedSecret = process.env.STRIPE_WEBHOOK_SECRET; process.env.STRIPE_WEBHOOK_SECRET = SECRET; });
afterEach(() => { __setStripeGatewayForTests(null); clearPriceCache(); vi.restoreAllMocks(); });
afterAll(async () => {
  if (savedSecret === undefined) delete process.env.STRIPE_WEBHOOK_SECRET; else process.env.STRIPE_WEBHOOK_SECRET = savedSecret;
  await db.$disconnect();
});
const install = () => { fake = fakeStripe(); __setStripeGatewayForTests(fake.gateway); vi.spyOn(console, "warn").mockImplementation(() => {}); vi.spyOn(console, "info").mockImplementation(() => {}); };

describe("verified fulfilment through the signed webhook", () => {
  it("checkout.session.completed with a verified payment marks the order PAID, records the payment and grants exactly one general pass (gates closed: D-3)", async () => {
    install();
    expect(PAYMENT_GATES.checkout || PAYMENT_GATES.premiumPurchases).toBe(false);
    const o = await order();
    fake.set(o.sessionId, "paid");
    const e = event("checkout.session.completed", o.sessionId);
    expect((await signedPost(e)).status).toBe(200);
    expect(await outcomeOf(e.id)).toEqual({ status: "PROCESSED", outcome: "PAID" });
    const s = await state(o.orderId, o.accountId);
    expect(s).toMatchObject({ passes: 1, payments: 1, grants: 1 });
    expect(s.order).toMatchObject({ status: "PAID", stripePaymentIntentId: fake.recs.get(o.sessionId)!.piId, statusReason: null });
    expect(s.order.paidAt?.getTime()).toBe(fake.recs.get(o.sessionId)!.paidAt * 1000);
    expect(s.order.fulfilledAt).not.toBeNull();
    const pay = await db.billingPayment.findFirstOrThrow({ where: { orderId: o.orderId } });
    expect(pay).toMatchObject({ accountId: o.accountId, stripeChargeId: fake.recs.get(o.sessionId)!.chargeId, amount: 299, currency: "aud", livemode: false, fee: null, net: null });
    const pass = await db.premiumPass.findFirstOrThrow({ where: { orderId: o.orderId } });
    expect(pass).toMatchObject({ accountId: o.accountId, status: "AVAILABLE", intentRef: null, ordinal: 1 });
    expect(await problemsFor([o.orderId, pass.id])).toEqual([]);
  });

  it("a card-specific purchase earmarks its pass for 7 days from payment", async () => {
    install();
    const o = await order("card");
    fake.set(o.sessionId, "paid");
    await send("checkout.session.completed", o.sessionId);
    const ord = await db.billingOrder.findUniqueOrThrow({ where: { id: o.orderId } });
    const pass = await db.premiumPass.findFirstOrThrow({ where: { orderId: o.orderId } });
    expect(pass.intentRef).toBe(ord.intentRef);
    expect(pass.intentExpiresAt?.getTime()).toBe(ord.paidAt!.getTime() + 7 * 86_400_000);
  });

  it("a replayed event is a duplicate, and a second different event for the same session changes nothing", async () => {
    install();
    const o = await order();
    fake.set(o.sessionId, "paid");
    const e = event("checkout.session.completed", o.sessionId);
    await signedPost(e);
    expect((await signedPost(e)).status).toBe(200);
    const e2 = event("checkout.session.async_payment_succeeded", o.sessionId);
    await signedPost(e2);
    expect(await outcomeOf(e2.id)).toEqual({ status: "PROCESSED", outcome: "ALREADY_PAID" });
    expect(await state(o.orderId, o.accountId)).toMatchObject({ passes: 1, payments: 1, grants: 1 });
  });

  it("10 concurrent deliveries of different events for one paid session grant exactly one pass", async () => {
    install();
    const o = await order();
    fake.set(o.sessionId, "paid");
    const types = ["checkout.session.completed", "checkout.session.async_payment_succeeded"];
    const res = await Promise.all(Array.from({ length: 10 }, (_, i) => send(types[i % 2], o.sessionId).then((r) => r.status)));
    expect(res.every((s) => s === 200)).toBe(true);
    expect(await state(o.orderId, o.accountId)).toMatchObject({ passes: 1, payments: 1, grants: 1, order: { status: "PAID" } });
  });

  it("webhook and sweep at the same time grant exactly one pass", async () => {
    install();
    const o = await order();
    fake.set(o.sessionId, "paid");
    const later = new Date(Date.now() + SWEEP_MIN_AGE_MS + 60_000);
    await Promise.all([send("checkout.session.completed", o.sessionId), reconcilePendingCheckoutOrders({ now: later, accountId: o.accountId }), send("checkout.session.completed", o.sessionId)]);
    expect(await state(o.orderId, o.accountId)).toMatchObject({ passes: 1, payments: 1, grants: 1, order: { status: "PAID" } });
  });

  it("a crash after the grant but before the event commits rolls everything back; the retry succeeds once", async () => {
    install();
    const o = await order();
    fake.set(o.sessionId, "paid");
    vi.spyOn(console, "error").mockImplementation(() => {});
    const crashing: EventHandler = async (tx, e) => {
      await applyCheckoutSession(tx, await fake.gateway.retrieveCheckoutSession((e.data.object as unknown as { id: string }).id));
      throw new Error("simulated crash after grant");
    };
    __setHandlerForTests("checkout.session.completed", crashing);
    const e = event("checkout.session.completed", o.sessionId);
    try {
      expect((await signedPost(e)).status).toBeGreaterThanOrEqual(500);
    } finally { __setHandlerForTests("checkout.session.completed", null); }
    expect(await state(o.orderId, o.accountId)).toMatchObject({ passes: 0, payments: 0, grants: 0, order: { status: "PENDING" } });
    expect(await outcomeOf(e.id)).toMatchObject({ status: "FAILED" });
    await signedPost(e);
    expect(await outcomeOf(e.id)).toEqual({ status: "PROCESSED", outcome: "PAID" });
    expect(await state(o.orderId, o.accountId)).toMatchObject({ passes: 1, payments: 1, grants: 1 });
  });

  it("a Stripe re-fetch failure answers 5xx without any change, and Stripe's retry then succeeds", async () => {
    install();
    const o = await order();
    fake.set(o.sessionId, "paid");
    vi.spyOn(console, "error").mockImplementation(() => {});
    fake.failNextRetrieves(1);
    const e = event("checkout.session.completed", o.sessionId);
    expect((await signedPost(e)).status).toBeGreaterThanOrEqual(500);
    expect(await state(o.orderId, o.accountId)).toMatchObject({ passes: 0, order: { status: "PENDING" } });
    await signedPost(e);
    expect(await state(o.orderId, o.accountId)).toMatchObject({ passes: 1, order: { status: "PAID" } });
  });

  it("a session Mawica did not create is ignored without calling Stripe", async () => {
    install();
    const e = event("checkout.session.completed", `cs_test_fake_foreign_${seq()}`);
    expect((await signedPost(e)).status).toBe(200);
    expect(await outcomeOf(e.id)).toEqual({ status: "IGNORED", outcome: "NOT_MAWICA_ORDER" });
    expect(fake.calls.retrieve).toBe(0);
  });
});

describe("§8: no pass without every check (each mismatch is IGNORED, nothing changes)", () => {
  const cases: [string, string, Tamper][] = [
    ["session amount", "AMOUNT_MISMATCH", (s) => { s.amount_total = 199; }],
    ["session currency", "AMOUNT_MISMATCH", (s) => { s.currency = "usd"; }],
    ["line item price", "LINE_ITEMS_MISMATCH", (s) => { s.line_items.data[0].price.id = "price_fake_other"; }],
    ["line item quantity", "LINE_ITEMS_MISMATCH", (s) => { s.line_items.data[0].quantity = 2; }],
    ["line item lookup key", "LINE_ITEMS_MISMATCH", (s) => { s.line_items.data[0].price.lookup_key = "mawica_plus_month_aud_v1"; }],
    ["two line items", "LINE_ITEMS_MISMATCH", (s) => { s.line_items.data.push(s.line_items.data[0]); }],
    ["PaymentIntent not succeeded", "PAYMENT_INTENT_MISMATCH", (s) => { s.payment_intent.status = "processing"; }],
    ["PaymentIntent amount", "PAYMENT_INTENT_MISMATCH", (s) => { s.payment_intent.amount_received = 1; }],
    ["PaymentIntent order metadata", "PAYMENT_INTENT_MISMATCH", (s) => { s.payment_intent.metadata.mawica_order_id = crypto.randomUUID(); }],
    ["PaymentIntent customer", "PAYMENT_INTENT_MISMATCH", (s) => { s.payment_intent.customer = "cus_fake_other"; }],
    ["PaymentIntent not expanded", "PAYMENT_INTENT_MISMATCH", (s) => { s.payment_intent = s.payment_intent.id; }],
    ["charge not captured", "CHARGE_MISMATCH", (s) => { s.payment_intent.latest_charge.captured = false; }],
    ["charge amount", "CHARGE_MISMATCH", (s) => { s.payment_intent.latest_charge.amount = 1; }],
    ["charge in live mode", "CHARGE_MISMATCH", (s) => { s.payment_intent.latest_charge.livemode = true; }],
    ["session in live mode", "LIVE_MODE", (s) => { s.livemode = true; }],
    ["another order's reference", "ORDER_MISMATCH", (s) => { s.client_reference_id = crypto.randomUUID(); }],
    ["another order in metadata", "ORDER_MISMATCH", (s) => { s.metadata.mawica_order_id = crypto.randomUUID(); }],
    ["another wallet in metadata", "OWNERSHIP_MISMATCH", (s) => { s.metadata.mawica_account_id = crypto.randomUUID(); }],
    ["an unknown customer", "OWNERSHIP_MISMATCH", (s) => { s.customer = "cus_fake_stranger"; }],
    ["payment_status unpaid with status complete", "AWAITING_PAYMENT", (s) => { s.payment_status = "unpaid"; }],
  ];
  for (const [what, outcome, t] of cases) {
    it(`refuses ${what}`, async () => {
      install();
      const o = await order();
      fake.set(o.sessionId, "paid");
      fake.tamper(t);
      const e = event("checkout.session.completed", o.sessionId);
      expect((await signedPost(e)).status).toBe(200);
      expect(await outcomeOf(e.id)).toEqual({ status: outcome === "AWAITING_PAYMENT" ? "PROCESSED" : "IGNORED", outcome });
      expect(await state(o.orderId, o.accountId)).toMatchObject({ passes: 0, payments: 0, grants: 0, order: { status: "PENDING", stripePaymentIntentId: null } });
    });
  }

  it("a session belonging to another user's order cannot pay for this one", async () => {
    install();
    const a = await order();
    const b = await order();
    fake.set(a.sessionId, "paid");
    fake.tamper((s) => { s.customer = fake.recs.get(b.sessionId)!.params.customer; s.metadata.mawica_account_id = b.accountId; });
    const e = event("checkout.session.completed", a.sessionId);
    await signedPost(e);
    expect(await outcomeOf(e.id)).toEqual({ status: "IGNORED", outcome: "OWNERSHIP_MISMATCH" });
    expect((await state(a.orderId, a.accountId)).passes + (await state(b.orderId, b.accountId)).passes).toBe(0);
  });
});

describe("expired, failed, out-of-order and closed-wallet sessions", () => {
  it("an expired unpaid session closes the order; a stale expired event for an open session changes nothing", async () => {
    install();
    const o = await order();
    const stale = event("checkout.session.expired", o.sessionId);
    await signedPost(stale);
    expect(await outcomeOf(stale.id)).toEqual({ status: "PROCESSED", outcome: "NO_CHANGE" });
    fake.set(o.sessionId, "expired");
    const e = event("checkout.session.expired", o.sessionId);
    await signedPost(e);
    expect(await outcomeOf(e.id)).toEqual({ status: "PROCESSED", outcome: "EXPIRED" });
    expect(await state(o.orderId, o.accountId)).toMatchObject({ passes: 0, order: { status: "EXPIRED", statusReason: "SESSION_EXPIRED" } });
  });

  it("an expired event processed after payment never reverts PAID", async () => {
    install();
    const o = await order();
    fake.set(o.sessionId, "paid");
    await send("checkout.session.completed", o.sessionId);
    const e = event("checkout.session.expired", o.sessionId);
    await signedPost(e);
    expect(await outcomeOf(e.id)).toEqual({ status: "PROCESSED", outcome: "ALREADY_PAID" });
    expect(await state(o.orderId, o.accountId)).toMatchObject({ passes: 1, order: { status: "PAID" } });
  });

  it("money received after the order expired is still recorded and fulfilled (EXPIRED → PAID)", async () => {
    install();
    const o = await order();
    fake.set(o.sessionId, "expired");
    await send("checkout.session.expired", o.sessionId);
    fake.set(o.sessionId, "paid");
    await send("checkout.session.completed", o.sessionId);
    expect(await state(o.orderId, o.accountId)).toMatchObject({ passes: 1, payments: 1, order: { status: "PAID", statusReason: "PAID_AFTER_EXPIRED" } });
  });

  it("an async payment failure marks the order FAILED with no effects", async () => {
    install();
    const o = await order();
    fake.set(o.sessionId, "failed");
    const e = event("checkout.session.async_payment_failed", o.sessionId);
    await signedPost(e);
    expect(await outcomeOf(e.id)).toEqual({ status: "PROCESSED", outcome: "FAILED" });
    expect(await state(o.orderId, o.accountId)).toMatchObject({ passes: 0, payments: 0, order: { status: "FAILED", statusReason: "ASYNC_PAYMENT_FAILED" } });
    fake.set(o.sessionId, "processing");
    const p = await order();
    fake.set(p.sessionId, "processing");
    const e2 = event("checkout.session.completed", p.sessionId);
    await signedPost(e2);
    expect(await outcomeOf(e2.id)).toEqual({ status: "PROCESSED", outcome: "AWAITING_PAYMENT" });
  });

  it("a payment for a wallet closed (deleted) after checkout is recorded, grants nothing and opens a finance matter", async () => {
    install();
    const o = await order();
    const r = () => Array.from({ length: 4 }, () => "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ"[Math.floor(Math.random() * 36)]).join("");
    await db.$executeRaw`
      INSERT INTO "AccountDeletion" ("accountId","userId",reference,"requestKey",summary,"requestedAt","updatedAt")
      VALUES (${o.accountId}::uuid, ${o.u.id}::uuid, ${`MWC-${r()}-${r()}`}, ${`rk${seq()}`}, '{}'::jsonb, now(), now())`;
    await db.$executeRaw`UPDATE "CreditAccount" SET "closedAt" = now() WHERE id = ${o.accountId}::uuid`;
    fake.set(o.sessionId, "paid");
    const e = event("checkout.session.completed", o.sessionId);
    await signedPost(e);
    expect(await outcomeOf(e.id)).toEqual({ status: "PROCESSED", outcome: "PAID_AFTER_CLOSURE" });
    expect(await state(o.orderId, o.accountId)).toMatchObject({ passes: 0, payments: 1, grants: 0, order: { status: "PAID", statusReason: "PAID_AFTER_CLOSURE" } });
    const m = await db.financialResolution.findUniqueOrThrow({ where: { dedupeKey: `after_closure:order:${o.orderId}` } });
    expect(m).toMatchObject({ kind: "PAYMENT_AFTER_CLOSURE", status: "OPEN", amountMinor: 299, accountId: o.accountId });
    await send("checkout.session.async_payment_succeeded", o.sessionId); // replay: still one matter, no pass
    expect(await db.financialResolution.count({ where: { dedupeKey: `after_closure:order:${o.orderId}` } })).toBe(1);
    expect(await problemsFor([o.orderId])).toEqual([]);
  });
});

describe("sweep (missed webhooks and rollback)", () => {
  it("fulfils paid orders, closes expired ones, leaves open and recent ones, and closes orders that never got a session", async () => {
    install();
    const { u, accountId } = await mkUser();
    const mk = async () => {
      const out = await createPremiumPassCheckout(u, { purpose: "general" }, { idempotencyKey: key(), gateOpen: () => true, siteUrl: "http://localhost:3000" });
      return { orderId: out.orderId, sessionId: (await db.billingOrder.findUniqueOrThrow({ where: { id: out.orderId } })).stripeCheckoutSessionId! };
    };
    const paid = await mk(), expired = await mk(), open = await mk();
    fake.set(paid.sessionId, "paid");
    fake.set(expired.sessionId, "expired");
    const noSession = await db.billingOrder.create({ data: {
      accountId, kind: "PREMIUM_PASS", catalogueCode: "premium_card", amountTotal: 299, status: "PENDING", idempotencyKey: key(), requestHash: "h", livemode: false,
      stripePriceId: "price_fake_premium", purpose: "general",
    } });
    expect(await reconcilePendingCheckoutOrders({ accountId })).toEqual({ checked: 0, outcomes: {}, errors: 0 }); // all younger than 5 minutes

    const later = new Date(Date.now() + CHECKOUT_LIFETIME_MS + SWEEP_MIN_AGE_MS + 60_000);
    const s = await reconcilePendingCheckoutOrders({ now: later, accountId });
    expect(s).toEqual({ checked: 3, outcomes: { NO_SESSION: 1, PAID: 1, EXPIRED: 1, NO_CHANGE: 1 }, errors: 0 });
    expect(await state(paid.orderId, accountId)).toMatchObject({ passes: 1, payments: 1, order: { status: "PAID" } });
    expect((await db.billingOrder.findUniqueOrThrow({ where: { id: expired.orderId } })).status).toBe("EXPIRED");
    expect((await db.billingOrder.findUniqueOrThrow({ where: { id: open.orderId } })).status).toBe("PENDING");
    expect(await db.billingOrder.findUniqueOrThrow({ where: { id: noSession.id } })).toMatchObject({ status: "EXPIRED", statusReason: "NO_SESSION" });
    expect(await reconcilePendingCheckoutOrders({ now: later, accountId })).toMatchObject({ checked: 1, outcomes: { NO_CHANGE: 1 } }); // idempotent
  });

  it("rollback expires every open session, but fulfils one that completed meanwhile", async () => {
    install();
    const { u, accountId } = await mkUser();
    const mk = async () => {
      const out = await createPremiumPassCheckout(u, { purpose: "general" }, { idempotencyKey: key(), gateOpen: () => true, siteUrl: "http://localhost:3000" });
      return { orderId: out.orderId, sessionId: (await db.billingOrder.findUniqueOrThrow({ where: { id: out.orderId } })).stripeCheckoutSessionId! };
    };
    const a = await mk(), b = await mk();
    fake.set(b.sessionId, "paid");
    const s = await expireOpenCheckoutSessions({ accountId });
    expect(s).toEqual({ checked: 2, outcomes: { EXPIRED: 1, PAID: 1 }, errors: 0 });
    expect((await db.billingOrder.findUniqueOrThrow({ where: { id: a.orderId } })).status).toBe("EXPIRED");
    expect(await state(b.orderId, accountId)).toMatchObject({ passes: 1, order: { status: "PAID" } });
  });

  it("a sweep error is counted, never fatal", async () => {
    install();
    const o = await order();
    fake.failNextRetrieves(1);
    const s = await reconcilePendingCheckoutOrders({ now: new Date(Date.now() + SWEEP_MIN_AGE_MS + 60_000), accountId: o.accountId });
    expect(s).toEqual({ checked: 1, outcomes: {}, errors: 1 });
  });
});

describe("reconciliation checks for Checkout orders (injected inside rolled-back transactions)", () => {
  class Rollback extends Error {}
  async function inject(fn: (tx: Parameters<Parameters<typeof db.$transaction>[0]>[0], ids: { accountId: string }) => Promise<string>): Promise<string[]> {
    const { accountId } = await mkUser();
    let found: string[] = [];
    await db.$transaction(async (tx) => {
      const ref = await fn(tx, { accountId });
      found = (await reconcileAll(tx, new Date())).filter((p) => p.ref === ref).map((p) => p.check).sort();
      throw new Rollback();
    }).catch((e) => { if (!(e instanceof Rollback)) throw e; });
    return found;
  }
  const base = (accountId: string, over: Record<string, unknown> = {}) => ({
    accountId, kind: "PREMIUM_PASS" as const, catalogueCode: "premium_card", amountTotal: 299, idempotencyKey: key(), requestHash: "h", livemode: false,
    stripePriceId: "price_fake_premium", purpose: "general", stripeCheckoutSessionId: `cs_test_fake_${seq()}`, ...over,
  });

  it("a paid order without its pass or payment record is reported", async () => {
    expect(await inject(async (tx, { accountId }) => (await tx.billingOrder.create({ data: base(accountId, { status: "PAID", stripePaymentIntentId: `pi_fake_${seq()}`, paidAt: new Date() }) })).id))
      .toEqual(["CHECKOUT_PAID_NOT_FULFILLED", "CHECKOUT_PAYMENT_MISMATCH"]);
  });

  it("a payment record that disagrees with its order is reported", async () => {
    expect(await inject(async (tx, { accountId }) => {
      const pi = `pi_fake_${seq()}`;
      const o = await tx.billingOrder.create({ data: base(accountId, { status: "PAID", stripePaymentIntentId: pi, paidAt: new Date() }) });
      await tx.billingPayment.create({ data: { accountId, orderId: o.id, stripeChargeId: `ch_fake_${seq()}`, stripePaymentIntentId: pi, amount: 199, livemode: false, paidAt: new Date() } });
      await tx.$executeRaw`UPDATE "BillingOrder" SET "fulfilledAt" = now() WHERE id = ${o.id}::uuid`;
      return o.id;
    })).toContain("CHECKOUT_PAYMENT_MISMATCH");
  });

  it("an unpaid order with a payment record is reported", async () => {
    expect(await inject(async (tx, { accountId }) => {
      const o = await tx.billingOrder.create({ data: base(accountId, { status: "PENDING" }) });
      await tx.billingPayment.create({ data: { accountId, orderId: o.id, stripeChargeId: `ch_fake_${seq()}`, amount: 299, livemode: false } });
      return o.id;
    })).toEqual(["CHECKOUT_UNPAID_WITH_EFFECTS"]);
  });
});

describe("B3 source invariants", () => {
  const walk = (dir: string, out: string[] = []): string[] => {
    for (const name of readdirSync(dir)) {
      const p = path.join(dir, name);
      if (name === "generated") continue;
      if (statSync(p).isDirectory()) walk(p, out); else if (/\.tsx?$/.test(name)) out.push(p.replaceAll("\\", "/"));
    }
    return out;
  };
  it("the only billing code that can grant a pass is checkout/fulfil.ts; the webhook processor and handlers never grant directly", () => {
    const granting = walk("src").filter((f) => !f.endsWith("wallet/passes.ts") && /grantPremiumPasses\(/.test(readFileSync(f, "utf8")));
    expect(granting).toEqual(["src/modules/billing/checkout/fulfil.ts"]);
    const h = readFileSync("src/modules/billing/webhook/handlers.ts", "utf8") + readFileSync("src/modules/billing/webhook/process.ts", "utf8");
    expect(h).not.toMatch(/grantPremiumPasses|grantCredit|INSERT INTO "PremiumPass"/);
  });
  it("fulfilment never trusts the event payload: it applies only a re-fetched session", () => {
    const h = readFileSync("src/modules/billing/webhook/handlers.ts", "utf8");
    expect(h).toMatch(/retrieveCheckoutSession\(sessionId\)[\s\S]*applyCheckoutSession\(tx, session/);
    expect(readFileSync("src/modules/billing/checkout/sweep.ts", "utf8")).toMatch(/lockStripeObject\(tx, sessionId\)/);
    expect(typeof lockStripeObject).toBe("function");
  });
});

describe("P2C (D5): Premium Pass Stripe calls never run inside a database transaction", () => {
  it("the detector sees a transaction held open across a gateway call (positive control)", async () => {
    install();
    const calls: GatewayCall[] = [];
    const gw = transactionGuardedGateway(fake.gateway, calls);
    await db.$transaction(async () => { await gw.listPricesByLookupKey(LOOKUP); });
    expect(callsInsideTransactions(calls)).toEqual(["listPricesByLookupKey"]);
  });

  it("checkout creation, the webhook re-fetch, the sweep and the rollback expiry all call Stripe with no transaction open", async () => {
    install();
    const calls: GatewayCall[] = [];
    __setStripeGatewayForTests(transactionGuardedGateway(fake.gateway, calls));
    const paid = await order("card");
    const open = await order();
    fake.set(paid.sessionId, "paid");
    expect((await send("checkout.session.completed", paid.sessionId)).status).toBe(200);
    const later = new Date(Date.now() + SWEEP_MIN_AGE_MS + 60_000);
    await reconcilePendingCheckoutOrders({ now: later, accountId: open.accountId });
    await expireOpenCheckoutSessions({ accountId: open.accountId });
    expect(new Set(calls.map((c) => c.method))).toEqual(new Set(["listPricesByLookupKey", "createCustomer", "createCheckoutSession", "retrieveCheckoutSession", "expireCheckoutSession"]));
    expect(callsInsideTransactions(calls)).toEqual([]);
    expect(await state(paid.orderId, paid.accountId)).toMatchObject({ passes: 1, payments: 1, grants: 1, order: { status: "PAID" } });
    expect((await db.billingOrder.findUniqueOrThrow({ where: { id: open.orderId } })).status).toBe("EXPIRED");
  });

  it("a replayed, already processed event is answered as a duplicate without calling Stripe", async () => {
    install();
    const o = await order();
    fake.set(o.sessionId, "paid");
    const e = event("checkout.session.completed", o.sessionId);
    await signedPost(e);
    const before = fake.calls.retrieve;
    expect((await signedPost(e)).status).toBe(200);
    expect(fake.calls.retrieve).toBe(before);
    expect(await state(o.orderId, o.accountId)).toMatchObject({ passes: 1, payments: 1, grants: 1 });
  });

  it("out of order: a snapshot fetched before the payment but applied after the paid one changes nothing", async () => {
    install();
    const o = await order();
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    let first = true;
    const base = fake.gateway;
    __setStripeGatewayForTests({
      ...base,
      async retrieveCheckoutSession(id) {
        const s = await base.retrieveCheckoutSession(id);
        if (first) { first = false; await held; } // this delivery's snapshot ("open") is delayed until after the payment is applied
        return s;
      },
    });
    const stale = event("checkout.session.expired", o.sessionId);
    const slow = signedPost(stale);
    while (first) await new Promise((r) => setTimeout(r, 5));
    fake.set(o.sessionId, "paid");
    const fresh = event("checkout.session.completed", o.sessionId);
    expect((await signedPost(fresh)).status).toBe(200);
    expect(await outcomeOf(fresh.id)).toEqual({ status: "PROCESSED", outcome: "PAID" });
    release();
    expect((await slow).status).toBe(200);
    expect(await outcomeOf(stale.id)).toEqual({ status: "PROCESSED", outcome: "NO_CHANGE" });
    expect(await state(o.orderId, o.accountId)).toMatchObject({ passes: 1, payments: 1, grants: 1, order: { status: "PAID" } });
  });

  it("delayed: a payment whose webhook arrives after the session expired locally is still honoured once (late payment, D-3)", async () => {
    install();
    const o = await order();
    await db.$executeRaw`UPDATE "BillingOrder" SET status = 'EXPIRED', "statusReason" = 'SESSION_EXPIRED' WHERE id = ${o.orderId}::uuid`;
    fake.set(o.sessionId, "paid");
    const e = event("checkout.session.completed", o.sessionId, { created: Math.floor(Date.now() / 1000) - 3 * 86_400 });
    await signedPost(e);
    expect(await outcomeOf(e.id)).toEqual({ status: "PROCESSED", outcome: "PAID" });
    expect(await state(o.orderId, o.accountId)).toMatchObject({ passes: 1, payments: 1, grants: 1, order: { status: "PAID", statusReason: "PAID_AFTER_EXPIRED" } });
  });
});
