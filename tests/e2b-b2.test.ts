import { readFileSync } from "node:fs";
import path from "node:path";
import type Stripe from "stripe";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";

// E2B phase B2: Premium Pass Checkout creation and the order-status API. Purchasing stays closed in committed code, so the service is
// exercised through its `gateOpen` seam and the routes through a mocked gate (closed by default, exactly as committed). No network: a
// fake gateway stands in for Stripe. Obviously fake Stripe-shaped ids only.

const session = vi.hoisted(() => ({ user: null as null | { id: string; email: string; emailVerified: boolean } }));
vi.mock("next/server", async (importActual) => ({ ...(await importActual<typeof import("next/server")>()), connection: async () => undefined })); // authorizeBilling awaits connection() (request time only)
vi.mock("@/modules/auth/session", () => ({
  getRequestUser: async () => session.user, getSessionUser: async () => session.user,
  getRequestSession: async () => (session.user ? { user: session.user, createdAt: new Date() } : null),
}));
const gate = vi.hoisted(() => ({ forceOpen: false }));
vi.mock("@/modules/billing/purchase-gate", async (importActual) => {
  const actual = await importActual<typeof import("@/modules/billing/purchase-gate")>();
  return {
    ...actual,
    premiumCheckoutOpen: (...a: Parameters<typeof actual.premiumCheckoutOpen>) => gate.forceOpen || actual.premiumCheckoutOpen(...a),
    premiumBillingAvailable: (...a: Parameters<typeof actual.premiumBillingAvailable>) => gate.forceOpen || actual.premiumBillingAvailable(...a),
    newPurchasesOpen: (...a: Parameters<typeof actual.newPurchasesOpen>) => gate.forceOpen || actual.newPurchasesOpen(...a),
  };
});

import { POST } from "@/app/api/billing/checkout/premium-pass/route";
import { GET } from "@/app/api/billing/orders/[id]/route";
import { CHECKOUT_LIFETIME_MS, CheckoutError, MAX_PENDING_ORDERS, checkoutIdempotencyKey, createPremiumPassCheckout, getOwnOrderStatus, premiumCheckoutParams, premiumCheckoutSchema } from "@/modules/billing/checkout/premium-pass";
import { clearPriceCache } from "@/modules/billing/prices";
import { premiumCheckoutOpen, purchaseRuntimeAllowed } from "@/modules/billing/purchase-gate";
import { __setStripeGatewayForTests, type StripeGateway } from "@/modules/billing/stripe-gateway";
import { AccountClosedError, intentRefFor } from "@/modules/wallet/engine";
import { ensureWallet } from "@/modules/wallet/wallet";
import { noSubscriptionWrites } from "./stubs/fake-stripe-subscriptions";

const T0 = new Date("2027-04-01T09:00:00.000Z");
const SITE = "http://localhost:3000";
let n = 0;
const uid = (p: string) => `${p}${Date.now().toString(36)}${(++n).toString(36)}`;
const key = () => crypto.randomUUID().replace(/-/g, "");
const dec = (v: string) => ({ toString: () => v }) as unknown as Stripe.Price["unit_amount_decimal"];
const RK = `rk_test_${"A".repeat(24)}`;

function goodPrice(): Stripe.Price {
  return {
    id: "price_fake_premium", object: "price", active: true, livemode: false, lookup_key: "mawica_premium_card_aud_v1", currency: "aud",
    unit_amount: 299, unit_amount_decimal: dec("299"), billing_scheme: "per_unit", type: "one_time", recurring: null,
    metadata: { mawica_catalogue_code: "premium_card" }, product: { id: "mawica_premium_pass", object: "product", active: true } as Stripe.Product,
  } as unknown as Stripe.Price;
}

type FakeOpts = { prices?: () => Stripe.Price[]; tamper?: (s: Stripe.Checkout.Session) => Partial<Stripe.Checkout.Session> };
type Calls = { createSession: { params: Stripe.Checkout.SessionCreateParams; key: string }[]; retrieve: string[]; expire: string[]; createCustomer: number; listPrices: number };
function fakeGateway(opts: FakeOpts = {}) {
  const calls: Calls = { createSession: [], retrieve: [], expire: [], createCustomer: 0, listPrices: 0 };
  const customers = new Map<string, Stripe.Customer>();
  const byKey = new Map<string, Stripe.Checkout.Session>();
  const byId = new Map<string, Stripe.Checkout.Session>();
  const gateway: StripeGateway = {
    async retrieveOwnAccount() { return { id: "acct_fake0000000000000", country: "AU", default_currency: "aud", charges_enabled: true }; }, // P2B
    async listPricesByLookupKey() { calls.listPrices++; return opts.prices ? opts.prices() : [goodPrice()]; },
    async createCustomer({ accountId }, k) {
      calls.createCustomer++;
      if (!customers.has(k)) customers.set(k, { id: uid("cus_fake"), object: "customer", livemode: false, metadata: { mawica_account_id: accountId } } as unknown as Stripe.Customer);
      return customers.get(k)!;
    },
    async createCheckoutSession(params, k) {
      calls.createSession.push({ params, key: k });
      await new Promise((r) => setTimeout(r, 5)); // let concurrent callers interleave
      if (!byKey.has(k)) {
        const id = uid("cs_test_fake");
        const s = {
          id, object: "checkout.session", livemode: false, mode: "payment", status: "open", client_reference_id: params.client_reference_id,
          metadata: params.metadata, customer: params.customer, amount_total: 299, currency: "aud", expires_at: params.expires_at,
          url: `https://checkout.stripe.com/c/pay/${id}`,
        } as unknown as Stripe.Checkout.Session;
        Object.assign(s, opts.tamper?.(s) ?? {});
        byKey.set(k, s);
        byId.set(id, s);
      }
      return { ...byKey.get(k)! };
    },
    async retrieveCheckoutSession(id) { calls.retrieve.push(id); return { ...byId.get(id)! }; },
    async expireCheckoutSession(id) { calls.expire.push(id); const s = byId.get(id); if (s) s.status = "expired"; return { ...s! }; },
    async retrieveSubscription() { throw new Error("subscriptions are not used here (E2C)"); },
    async retrieveInvoice() { throw new Error("invoices are not used here (E2C)"); },
    ...noSubscriptionWrites,
  };
  return { gateway, calls, sessions: byId };
}

async function mkUser() {
  const id = crypto.randomUUID();
  const u = { id, email: `${id}@e2b2.example.test`, emailVerified: false };
  await db.user.create({ data: { id, name: "", email: u.email, emailVerified: false } });
  const acc = await db.$transaction((tx) => ensureWallet(tx, u, T0));
  return { u, accountId: acc.id };
}

const open = () => true;
const buy = (u: { id: string; email: string; emailVerified: boolean }, idempotencyKey: string, input: Parameters<typeof createPremiumPassCheckout>[1] = { purpose: "general" }, now = T0) =>
  createPremiumPassCheckout(u, input, { idempotencyKey, now, gateOpen: open, siteUrl: SITE });

beforeEach(async () => { await db.rateLimit.deleteMany(); session.user = null; gate.forceOpen = false; });
afterEach(() => { __setStripeGatewayForTests(null); clearPriceCache(); });
afterAll(async () => { await db.rateLimit.deleteMany(); await db.$disconnect(); });

describe("D-1 runtime purchase guard", () => {
  it("allows only a restricted sandbox key on a local, non-production process", () => {
    expect(purchaseRuntimeAllowed({ STRIPE_SECRET_KEY: RK, NODE_ENV: "development" })).toBe(true);
    expect(purchaseRuntimeAllowed({ STRIPE_SECRET_KEY: RK, NODE_ENV: "test", MAWICA_DEPLOY_ENV: "local" })).toBe(true);
  });
  const refused: [string, Record<string, string | undefined>][] = [
    ["no key", { NODE_ENV: "development" }],
    ["a full-access test key", { STRIPE_SECRET_KEY: `sk_test_${"A".repeat(24)}`, NODE_ENV: "development" }],
    ["a live restricted key", { STRIPE_SECRET_KEY: `rk_live_${"A".repeat(24)}`, NODE_ENV: "development" }],
    ["a production build", { STRIPE_SECRET_KEY: RK, NODE_ENV: "production" }],
    ["a staging deployment", { STRIPE_SECRET_KEY: RK, NODE_ENV: "development", MAWICA_DEPLOY_ENV: "staging" }],
    ["a production deployment", { STRIPE_SECRET_KEY: RK, NODE_ENV: "development", MAWICA_DEPLOY_ENV: "production" }],
  ];
  for (const [what, env] of refused) it(`refuses ${what}`, () => expect(purchaseRuntimeAllowed(env)).toBe(false));

  it("the committed code gates keep Checkout closed even with a valid sandbox key", () => {
    expect(premiumCheckoutOpen({ STRIPE_SECRET_KEY: RK, NODE_ENV: "development" })).toBe(false);
  });
});

describe("Checkout session parameters (plan §6)", () => {
  it("are exactly one AUD 2.99 pass, card only, sandbox customer, server-chosen URLs and metadata", () => {
    const price = { code: "premium_card" as const, priceId: "price_fake_premium", productId: "mawica_premium_pass", lookupKey: "mawica_premium_card_aud_v1", amountCents: 299, currency: "aud" as const };
    const p = premiumCheckoutParams({ orderId: "ord-1", accountId: "acc-1", price, customerRef: "cus_fake_1", now: T0, siteUrl: SITE });
    const metadata = { mawica_account_id: "acc-1", mawica_order_id: "ord-1", mawica_catalogue_code: "premium_card" };
    expect(p).toEqual({
      mode: "payment", line_items: [{ price: "price_fake_premium", quantity: 1 }], customer: "cus_fake_1", client_reference_id: "ord-1",
      metadata, payment_intent_data: { metadata }, allowed_payment_method_types: ["card"], adaptive_pricing: { enabled: false },
      expires_at: Math.floor((T0.getTime() + CHECKOUT_LIFETIME_MS) / 1000),
      success_url: `${SITE}/account/purchase/success?order=ord-1`, cancel_url: `${SITE}/account/purchase/cancelled?order=ord-1`,
      submit_type: "pay", allow_promotion_codes: false,
    });
    expect(JSON.stringify(p)).not.toMatch(/email|@/);
  });

  it("the request body accepts only the purpose (and a draft publish key for card purchases)", () => {
    expect(premiumCheckoutSchema.safeParse({ purpose: "general" }).success).toBe(true);
    expect(premiumCheckoutSchema.safeParse({ purpose: "card", publishKey: key() }).success).toBe(true);
    for (const bad of [{}, { purpose: "card" }, { purpose: "card", publishKey: "short" }, { purpose: "general", amount: 1 }, { purpose: "general", price: "price_x" },
      { purpose: "general", quantity: 5 }, { purpose: "general", accountId: crypto.randomUUID() }, { purpose: "gift" }]) {
      expect(premiumCheckoutSchema.safeParse(bad).success).toBe(false);
    }
  });
});

describe("Premium Pass Checkout creation (gate seam open)", () => {
  it("is refused while the gate is closed, before any Stripe call", async () => {
    const f = fakeGateway();
    __setStripeGatewayForTests(f.gateway);
    const { u } = await mkUser();
    await expect(createPremiumPassCheckout(u, { purpose: "general" }, { idempotencyKey: key(), now: T0 })).rejects.toMatchObject({ code: "NOT_AVAILABLE" });
    expect(f.calls.listPrices + f.calls.createCustomer + f.calls.createSession.length).toBe(0);
  });

  it("creates one PENDING order and one session with the per-order Stripe idempotency key", async () => {
    const f = fakeGateway();
    __setStripeGatewayForTests(f.gateway);
    const { u, accountId } = await mkUser();
    const k = key();
    const out = await buy(u, k);
    expect(out.replay).toBe(false);
    expect(out.checkoutUrl).toMatch(/^https:\/\/checkout\.stripe\.com\//);
    expect(f.calls.createSession).toHaveLength(1);
    expect(f.calls.createSession[0].key).toBe(checkoutIdempotencyKey(out.orderId));
    expect(f.calls.createSession[0].params).toMatchObject({ client_reference_id: out.orderId, metadata: { mawica_account_id: accountId, mawica_order_id: out.orderId } });
    const o = await db.billingOrder.findUniqueOrThrow({ where: { id: out.orderId } });
    expect(o).toMatchObject({
      accountId, kind: "PREMIUM_PASS", catalogueCode: "premium_card", quantity: 1, amountTotal: 299, currency: "aud", status: "PENDING", idempotencyKey: k,
      stripePriceId: "price_fake_premium", purpose: "general", intentRef: null, livemode: false, stripePaymentIntentId: null, paidAt: null,
    });
    expect(o.stripeCheckoutSessionId).toMatch(/^cs_test_fake/);
    expect(o.checkoutExpiresAt?.getTime()).toBe(Math.floor((T0.getTime() + CHECKOUT_LIFETIME_MS) / 1000) * 1000);
    expect(await db.premiumPass.count({ where: { accountId } })).toBe(0); // creation never grants
  });

  it("a card purchase carries the draft's earmark reference", async () => {
    __setStripeGatewayForTests(fakeGateway().gateway);
    const { u, accountId } = await mkUser();
    const publishKey = key();
    const out = await buy(u, key(), { purpose: "card", publishKey });
    expect(await db.billingOrder.findUniqueOrThrow({ where: { id: out.orderId } })).toMatchObject({ purpose: "card", intentRef: intentRefFor(accountId, publishKey) });
  });

  it("a retry with the same key and body resumes the same open session without creating another", async () => {
    const f = fakeGateway();
    __setStripeGatewayForTests(f.gateway);
    const { u, accountId } = await mkUser();
    const k = key();
    const first = await buy(u, k);
    const again = await buy(u, k);
    expect(again).toEqual({ ...first, replay: true });
    expect(f.calls.createSession).toHaveLength(1);
    expect(f.calls.retrieve).toHaveLength(1);
    expect(await db.billingOrder.count({ where: { accountId } })).toBe(1);
  });

  it("the same key with a different body is refused", async () => {
    __setStripeGatewayForTests(fakeGateway().gateway);
    const { u } = await mkUser();
    const k = key();
    await buy(u, k);
    await expect(buy(u, k, { purpose: "card", publishKey: key() })).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_REUSED", status: 422 });
  });

  it("concurrent requests with one key produce exactly one order and one session", async () => {
    const f = fakeGateway();
    __setStripeGatewayForTests(f.gateway);
    const { u, accountId } = await mkUser();
    const k = key();
    const out = await Promise.all(Array.from({ length: 5 }, () => buy(u, k)));
    expect(new Set(out.map((o) => o.orderId)).size).toBe(1);
    expect(new Set(out.map((o) => o.checkoutUrl)).size).toBe(1);
    expect(await db.billingOrder.count({ where: { accountId } })).toBe(1);
    expect(f.sessions.size).toBe(1);
    expect(new Set(f.calls.createSession.map((c) => c.key))).toEqual(new Set([checkoutIdempotencyKey(out[0].orderId)]));
  });

  it(`allows at most ${MAX_PENDING_ORDERS} open pending orders per wallet, even under concurrency; expired ones do not count`, async () => {
    __setStripeGatewayForTests(fakeGateway().gateway);
    const { u, accountId } = await mkUser();
    const res = await Promise.allSettled(Array.from({ length: 5 }, () => buy(u, key())));
    expect(res.filter((r) => r.status === "fulfilled")).toHaveLength(MAX_PENDING_ORDERS);
    for (const r of res.filter((r) => r.status === "rejected")) expect((r as PromiseRejectedResult).reason).toMatchObject({ code: "TOO_MANY_PENDING_ORDERS" });
    expect(await db.billingOrder.count({ where: { accountId } })).toBe(MAX_PENDING_ORDERS);
    const later = new Date(T0.getTime() + CHECKOUT_LIFETIME_MS + 60_000);
    await expect(buy(u, key(), { purpose: "general" }, later)).resolves.toMatchObject({ replay: false });
  });

  it("an existing session that expired closes the order; a completed one reports processing; a paid order is never re-sold", async () => {
    const f = fakeGateway();
    __setStripeGatewayForTests(f.gateway);
    const { u } = await mkUser();
    const k1 = key();
    const a = await buy(u, k1);
    f.sessions.get((await db.billingOrder.findUniqueOrThrow({ where: { id: a.orderId } })).stripeCheckoutSessionId!)!.status = "expired";
    await expect(buy(u, k1)).rejects.toMatchObject({ code: "ORDER_CLOSED" });
    expect(await db.billingOrder.findUniqueOrThrow({ where: { id: a.orderId } })).toMatchObject({ status: "EXPIRED", statusReason: "SESSION_EXPIRED" });
    await expect(buy(u, k1)).rejects.toMatchObject({ code: "ORDER_CLOSED" });

    const k2 = key();
    const b = await buy(u, k2);
    f.sessions.get((await db.billingOrder.findUniqueOrThrow({ where: { id: b.orderId } })).stripeCheckoutSessionId!)!.status = "complete";
    await expect(buy(u, k2)).rejects.toMatchObject({ code: "PAYMENT_PROCESSING", orderId: b.orderId });
    await db.billingOrder.update({ where: { id: b.orderId }, data: { status: "PAID", stripePaymentIntentId: uid("pi_fake"), paidAt: T0 } });
    await expect(buy(u, k2)).rejects.toMatchObject({ code: "ALREADY_PAID", orderId: b.orderId });
  });

  const tampered: [string, FakeOpts["tamper"]][] = [
    ["live mode", () => ({ livemode: true })],
    ["another amount", () => ({ amount_total: 199 })],
    ["another currency", () => ({ currency: "usd" })],
    ["another order", () => ({ client_reference_id: "someone-else" })],
    ["another customer", () => ({ customer: "cus_fake_other" })],
    ["a non-Stripe URL", (s) => ({ url: `https://evil.example/pay/${s.id}` })],
    ["a plain-http URL", (s) => ({ url: `http://checkout.stripe.com/c/pay/${s.id}` })],
    ["no URL", () => ({ url: null })],
  ];
  for (const [what, tamper] of tampered) {
    it(`never hands out a session with ${what}, and expires it`, async () => {
      const f = fakeGateway({ tamper });
      __setStripeGatewayForTests(f.gateway);
      const { u } = await mkUser();
      const err = await buy(u, key()).catch((e) => e);
      expect(err).toBeInstanceOf(CheckoutError);
      expect(err).toMatchObject({ code: "PROVIDER_RESPONSE_INVALID", status: 502 });
      expect(f.calls.expire).toHaveLength(1);
      expect((await db.billingOrder.findUniqueOrThrow({ where: { id: err.orderId } })).stripeCheckoutSessionId).toBeNull();
    });
  }

  it("refuses a closed wallet, an account being deleted, and a restore in progress without creating a session", async () => {
    const f = fakeGateway();
    __setStripeGatewayForTests(f.gateway);
    const closed = await mkUser();
    await db.$executeRaw`UPDATE "CreditAccount" SET "closedAt" = ${T0} WHERE id = ${closed.accountId}::uuid`;
    await expect(buy(closed.u, key())).rejects.toBeInstanceOf(AccountClosedError);

    const deleting = await mkUser();
    const r = () => Array.from({ length: 4 }, () => "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ"[Math.floor(Math.random() * 36)]).join("");
    await db.$executeRaw`
      INSERT INTO "AccountDeletion" ("accountId","userId",reference,"requestKey",summary,"requestedAt","updatedAt")
      VALUES (${deleting.accountId}::uuid, ${deleting.u.id}::uuid, ${`MWC-${r()}-${r()}`}, ${uid("rk")}, '{}'::jsonb, ${T0}, now())`;
    await expect(buy(deleting.u, key())).rejects.toMatchObject({ code: "DELETION_IN_PROGRESS" });

    const locked = await mkUser();
    const before = process.env.MAWICA_RESTORE_LOCK;
    process.env.MAWICA_RESTORE_LOCK = "1";
    try { await expect(buy(locked.u, key())).rejects.toMatchObject({ code: "RESTORE_LOCKED" }); } finally {
      if (before === undefined) delete process.env.MAWICA_RESTORE_LOCK; else process.env.MAWICA_RESTORE_LOCK = before;
    }
    expect(f.calls.createSession).toHaveLength(0);
    expect(await db.billingOrder.count({ where: { accountId: { in: [closed.accountId, deleting.accountId, locked.accountId] } } })).toBe(0);
  });

  it("an unavailable or mismatched catalogue price creates no order and no session", async () => {
    const f = fakeGateway({ prices: () => [{ ...goodPrice(), unit_amount: 199, unit_amount_decimal: dec("199") } as Stripe.Price] });
    __setStripeGatewayForTests(f.gateway);
    const { u, accountId } = await mkUser();
    await expect(buy(u, key())).rejects.toMatchObject({ code: "CATALOGUE_UNAVAILABLE", status: 503 });
    expect(f.calls.createSession).toHaveLength(0);
    expect(await db.billingOrder.count({ where: { accountId } })).toBe(0);
  });

  it("an invalid Idempotency-Key is refused", async () => {
    __setStripeGatewayForTests(fakeGateway().gateway);
    const { u } = await mkUser();
    await expect(buy(u, "short")).rejects.toMatchObject({ code: "INVALID_IDEMPOTENCY_KEY" });
  });
});

describe("order status (owner only)", () => {
  it("returns the owner's order without Stripe ids or amounts; anyone else gets nothing", async () => {
    __setStripeGatewayForTests(fakeGateway().gateway);
    const a = await mkUser();
    const b = await mkUser();
    const out = await buy(a.u, key());
    const s = await getOwnOrderStatus(a.u, out.orderId);
    expect(s).toMatchObject({ orderId: out.orderId, kind: "PREMIUM_PASS", status: "PENDING", purpose: "general", passGranted: false });
    expect(JSON.stringify(s)).not.toMatch(/cs_|pi_|cus_|price_|299/);
    expect(await getOwnOrderStatus(b.u, out.orderId)).toBeNull();
    expect(await getOwnOrderStatus(a.u, "not-a-uuid")).toBeNull();
    expect(await getOwnOrderStatus(a.u, crypto.randomUUID())).toBeNull();
  });
});

describe("billing routes", () => {
  const post = (body: unknown, h: Record<string, string> = {}) => new Request("http://t/api/billing/checkout/premium-pass", {
    method: "POST", body: JSON.stringify(body),
    headers: { "x-forwarded-for": "1.1.1.1, 198.51.100.61", cookie: "mawica.session_token=x.y", origin: SITE, "content-type": "application/json", ...h },
  });
  const get = (id: string) => GET(new Request(`http://t/api/billing/orders/${id}`, { headers: { "x-forwarded-for": "1.1.1.1, 198.51.100.61", cookie: "mawica.session_token=x.y" } }), { params: Promise.resolve({ id }) });

  it("answer 404 to everyone while purchasing is closed (the committed state), before any other check", async () => {
    const f = fakeGateway();
    __setStripeGatewayForTests(f.gateway);
    const { u } = await mkUser();
    for (const user of [null, u]) {
      session.user = user;
      const r = await POST(post({ purpose: "general" }, { "idempotency-key": key() }));
      expect(r.status).toBe(404);
      expect(await r.json()).toEqual({ error: "Not found" });
      expect((await get(crypto.randomUUID())).status).toBe(404);
    }
    expect(f.calls.listPrices + f.calls.createCustomer + f.calls.createSession.length).toBe(0);
  });

  it("with the gate open: origin, session, key and body are enforced; a purchase starts and replays; status is owner-only", async () => {
    gate.forceOpen = true;
    __setStripeGatewayForTests(fakeGateway().gateway);
    const a = await mkUser();
    const b = await mkUser();
    expect((await POST(post({ purpose: "general" }, { "idempotency-key": key() }))).status).toBe(401);
    session.user = a.u;
    expect((await POST(post({ purpose: "general" }, { "idempotency-key": key(), origin: "https://evil.example" }))).status).toBe(403);
    expect((await POST(post({ purpose: "general" }))).status).toBe(400);
    expect((await POST(post({ purpose: "general", amount: 1 }, { "idempotency-key": key() }))).status).toBe(400);

    const k = key();
    const r1 = await POST(post({ purpose: "general" }, { "idempotency-key": k }));
    expect(r1.status).toBe(201);
    const j1 = await r1.json();
    expect(Object.keys(j1).sort()).toEqual(["checkoutUrl", "orderId"]);
    const r2 = await POST(post({ purpose: "general" }, { "idempotency-key": k }));
    expect(r2.status).toBe(200);
    expect(await r2.json()).toEqual(j1);

    const own = await get(j1.orderId);
    expect(own.status).toBe(200);
    expect(await own.json()).toMatchObject({ orderId: j1.orderId, status: "PENDING", passGranted: false });
    session.user = b.u;
    expect((await get(j1.orderId)).status).toBe(404);
    expect((await get("not-a-uuid")).status).toBe(404);
  });

  it("errors are short and never leak identifiers", async () => {
    gate.forceOpen = true;
    __setStripeGatewayForTests(fakeGateway({ tamper: () => ({ amount_total: 1 }) }).gateway);
    const { u } = await mkUser();
    session.user = u;
    const r = await POST(post({ purpose: "general" }, { "idempotency-key": key() }));
    expect(r.status).toBe(502);
    const body = JSON.stringify(await r.json());
    expect(body).not.toMatch(/cs_|cus_|price_|[0-9a-f]{8}-[0-9a-f]{4}/);
  });
});

describe("B2 source invariants", () => {
  it("routes take no price, amount, currency, customer or account from the client and grant nothing", () => {
    const route = readFileSync(path.resolve(__dirname, "../src/app/api/billing/checkout/premium-pass/route.ts"), "utf8");
    const svc = readFileSync(path.resolve(__dirname, "../src/modules/billing/checkout/premium-pass.ts"), "utf8");
    expect(route).not.toMatch(/grantPremiumPasses|body\.(price|amount|currency|customer|accountId)/);
    expect(svc).not.toMatch(/grantPremiumPasses|price_[A-Za-z0-9]{8,}|email/);
  });
});
