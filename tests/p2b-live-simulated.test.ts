import Stripe from "stripe";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Premium Pass RC: the SIMULATED LIVE-MODE suite. MAWICA_TEST_BILLING_MODE=live-simulated (honoured only under the test runner, local
// deployment only) makes this process expect LIVE billing objects. Every Stripe call goes to a fake defined below: the real gateway
// refuses under the runner (asserted), so no live (or sandbox) Stripe call is possible. Production scenarios stub process.env with an
// obviously fake production configuration (fake rk_live_ key, fake acct_/price_ ids).
//
// The code constants (PAYMENT_GATES) are replaced by a MUTABLE copy of the committed values, reset before every test, so a test can open
// one gate at a time; nothing is committed open. The same mock is a TRIPWIRE for item 9: while armed, reading any payment gate or calling
// any purchase/readiness gate function records the call and throws.
//
// The database: the single BillingEnvironment row is sandbox (livemode false). Scenarios that must WRITE live billing rows flip it to
// live through the path the migration's guard allows (an UPDATE false → true, which the application role may do while the row is
// unlocked) and restore it afterwards. Going back (true → false) is refused by the guard, so the restore disables that one trigger
// inside a transaction (the application role owns the table on the test cluster), resets the row and re-enables it in the same
// transaction. A leftover live row from an interrupted run is restored the same way before anything else runs.

const h = vi.hoisted(() => ({
  gates: {} as Record<string, boolean>,
  committed: {} as Record<string, boolean>,
  trip: { armed: false, calls: [] as string[] },
}));
/** Wraps a module's gate functions with the tripwire (hoisted with the mocks that use it). */
const { wrap } = vi.hoisted(() => ({
  wrap: (mod: Record<string, unknown>, names: readonly string[]) => {
    const out: Record<string, unknown> = { ...mod };
    for (const n of names) {
      const fn = mod[n] as (...a: unknown[]) => unknown;
      out[n] = (...a: unknown[]) => {
        if (h.trip.armed) { h.trip.calls.push(n); throw new Error(`billing gate consulted on a free path: ${n}`); }
        return fn(...a);
      };
    }
    return out;
  },
}));

vi.mock("@/modules/billing/flags", async (importActual) => {
  const actual = await importActual<typeof import("@/modules/billing/flags")>();
  Object.assign(h.committed, actual.PAYMENT_GATES);
  Object.assign(h.gates, actual.PAYMENT_GATES);
  const gates = new Proxy(h.gates, {
    get(t, p, r) {
      if (typeof p === "string" && p in t && h.trip.armed) { h.trip.calls.push(`PAYMENT_GATES.${p}`); throw new Error(`billing gate consulted on a free path: PAYMENT_GATES.${p}`); }
      return Reflect.get(t, p, r);
    },
  });
  return { ...actual, PAYMENT_GATES: gates };
});
vi.mock("@/modules/billing/purchase-gate", async (importActual) => wrap(await importActual<Record<string, unknown>>(), [
  "purchaseRuntimeAllowed", "newPurchasesOpen", "premiumBillingAvailable", "subscriptionManagementOpen", "premiumCheckoutOpen", "subscriptionCheckoutOpen",
  "prepareStagingSandbox", "stagingUserAllowed", "stagingSandboxModeFor",
]));
vi.mock("@/modules/billing/readiness", async (importActual) => wrap(await importActual<Record<string, unknown>>(), [
  "productionEnvironmentCheck", "verifyProductionAccount", "verifyProductionProduct", "productionAccountVerified", "productionProductVerified", "prepareProductionBilling",
]));

import { db } from "@/lib/db";
import { CATALOGUE } from "@/modules/billing/catalogue";
import { executePaymentRecovery, planPaymentRecovery } from "@/modules/billing/checkout/recovery";
import { applyCheckoutSession } from "@/modules/billing/checkout/fulfil";
import { CheckoutError, createPremiumPassCheckout } from "@/modules/billing/checkout/premium-pass";
import { SubscriptionCheckoutError, createSubscriptionCheckout } from "@/modules/billing/checkout/subscription";
import { resolveStripeApiConfig } from "@/modules/billing/config";
import { BillingCustomerError, ensureBillingCustomer } from "@/modules/billing/customers";
import { submitApprovedRefundToStripe } from "@/modules/billing/finance";
import { jobEnvironmentCheck, verifyJobEnvironment } from "@/modules/billing/job-commands";
import { planSetLive, setBillingModeLive } from "@/modules/billing/mode-admin";
import { billingLivemode, expectedBillingMode, modeMatches } from "@/modules/billing/mode";
import { runBillingReconciliation } from "@/modules/billing/operations";
import { checkPrice, clearPriceCache, resolveCataloguePrice } from "@/modules/billing/prices";
import {
  newPurchasesOpen, premiumBillingAvailable, premiumCheckoutOpen, purchaseRuntimeAllowed, stagingSandboxModeFor, stagingUserAllowed, subscriptionCheckoutOpen, subscriptionManagementOpen,
} from "@/modules/billing/purchase-gate";
import {
  __resetProductionReadinessForTests, prepareProductionBilling, productionEnvironmentCheck, verifyProductionAccount, verifyProductionProduct,
} from "@/modules/billing/readiness";
import { approveRefund, requestPassRefund } from "@/modules/billing/refunds";
import { productionUserAllowed } from "@/modules/billing/staging-sandbox";
import { __setStripeGatewayForTests, restrictedKeyGateway, StripeUnavailableError, type StripeGateway } from "@/modules/billing/stripe-gateway";
import { syncSubscription } from "@/modules/billing/subscriptions/adapter";
import { processStripeEvent } from "@/modules/billing/webhook/process";
import { verifyStripeWebhook } from "@/modules/billing/webhook/verify";
import { createCard, getPublishedCard } from "@/modules/cards/service";
import { grantPremiumPasses } from "@/modules/wallet/passes";
import { publishOwnedCard } from "@/modules/wallet/publish";
import { ensureWallet, walletSummary } from "@/modules/wallet/wallet";
import { noSubscriptionWrites } from "./stubs/fake-stripe-subscriptions";

// PG2C (D-A): money leaves only on an OWNER's submission; the library now requires the submitting actor.
const OWNER_SUBMIT = { type: "STAFF" as const, id: "owner-vitest", role: "OWNER" as const };

// ------------------------------------------------------------------ fixed fake configuration (no real key, account or price)
const LIVE_KEY = `rk_live_${"L".repeat(40)}`;
const TEST_KEY = `rk_test_${"T".repeat(40)}`;
const WEBHOOK_SECRET = `whsec_${"w".repeat(32)}`;
const ACCOUNT = "acct_LiveSimFake000000";
const FP = { premium_card: "price_LiveSimPremium01", plus_month: "price_LiveSimPlusMonth1", plus_year: "price_LiveSimPlusYear01" } as const;
type Code = keyof typeof FP;
const FP_ALL = `premium_card=${FP.premium_card},plus_month=${FP.plus_month},plus_year=${FP.plus_year}`;
/** The live simulation, as an explicit environment (the runner's own variables are not needed: VITEST marks the runner). */
const LS = { MAWICA_TEST_BILLING_MODE: "live-simulated", VITEST: "true" } as const;
const PROD_BARE = { MAWICA_DEPLOY_ENV: "production", NODE_ENV: "production", NEXT_PUBLIC_SITE_URL: "https://www.mawica.com", BETTER_AUTH_URL: "https://www.mawica.com" };
const PROD = { ...PROD_BARE, STRIPE_SECRET_KEY: LIVE_KEY, MAWICA_STRIPE_LIVE_ACCOUNT: ACCOUNT, MAWICA_STRIPE_LIVE_PRICE_IDS: FP_ALL, MAWICA_NEW_PURCHASES: "open" } as Record<string, string | undefined>;
const ENV_KEYS = [
  ...Object.keys(PROD), "MAWICA_ENV", "STRIPE_TEST_CLOCK_ID", "MAWICA_TEST_BILLING_MODE", "MAWICA_PURCHASE_ALLOWLIST", "STRIPE_WEBHOOK_SECRET",
  "MAWICA_STAGING_SANDBOX_PAYMENTS", "MAWICA_STAGING_GATES", "MAWICA_STAGING_PURCHASE_ALLOWLIST",
];
function useEnv(env: Record<string, string | undefined>) {
  for (const k of ENV_KEYS) vi.stubEnv(k, env[k]);
}
/** This process in the live simulation: local deployment, a (fake) restricted live key, the purchase switch CLOSED. */
const LIVE_SIM_PROCESS = { MAWICA_TEST_BILLING_MODE: "live-simulated", STRIPE_SECRET_KEY: LIVE_KEY, STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET, MAWICA_NEW_PURCHASES: "closed", NEXT_PUBLIC_SITE_URL: "http://localhost:3000" };
const openGates = (...names: string[]) => { for (const n of names) h.gates[n] = true; };

// ------------------------------------------------------------------ fake Stripe (live objects by default)
let n = 0;
const seq = () => `${Date.now().toString(36)}${(++n).toString(36)}`;
const nowS = () => Math.floor(Date.now() / 1000);
const key = () => crypto.randomUUID().replace(/-/g, "");

function price(code: Code, over: Record<string, unknown> = {}): Stripe.Price {
  const e = CATALOGUE.find((c) => c.code === code)!;
  return {
    id: FP[code], object: "price", livemode: true, active: true, lookup_key: e.lookupKey, currency: "aud", unit_amount: e.amountCents,
    unit_amount_decimal: String(e.amountCents), billing_scheme: "per_unit", type: e.kind === "one_time" ? "one_time" : "recurring",
    recurring: e.interval ? { interval: e.interval, interval_count: 1 } : null,
    product: { id: e.kind === "one_time" ? "mawica_premium_pass" : "mawica_plus", object: "product", active: true },
    metadata: { mawica_catalogue_code: code }, ...over,
  } as unknown as Stripe.Price;
}

type Phase = "open" | "paid" | "expired";
type Rec = { params: Stripe.Checkout.SessionCreateParams; phase: Phase; piId: string; chargeId: string; created: number };
type Modes = { session: boolean; pi: boolean; charge: boolean; customer: boolean; dispute: boolean; subscription: boolean };

function fakeStripe() {
  const recs = new Map<string, Rec>();
  const customers = new Map<string, Stripe.Customer>();
  const refunds = new Map<string, Stripe.Refund>();
  const subs = new Map<string, { customer: string; price: string; status: string }>();
  const disputes = new Map<string, { charge: string }>();
  const modes: Modes = { session: true, pi: true, charge: true, customer: true, dispute: true, subscription: true };
  const calls: string[] = [];
  let account = { id: ACCOUNT, country: "AU", default_currency: "aud", charges_enabled: true };
  let prices: Partial<Record<Code, Stripe.Price[]>> = { premium_card: [price("premium_card")], plus_month: [price("plus_month")], plus_year: [price("plus_year")] };
  const LOOKUP = CATALOGUE.find((e) => e.code === "premium_card")!.lookupKey;
  const build = (id: string): Stripe.Checkout.Session => {
    const r = recs.get(id);
    if (!r) throw new Error("No such checkout session");
    const md = r.params.metadata!;
    const charge = { id: r.chargeId, object: "charge", livemode: modes.charge, paid: true, captured: true, status: "succeeded", amount: 299, currency: "aud", created: r.created + 30, payment_intent: r.piId };
    const pi = r.phase === "paid" ? { id: r.piId, object: "payment_intent", livemode: modes.pi, amount_received: 299, currency: "aud", customer: r.params.customer, metadata: { ...md }, status: "succeeded", latest_charge: charge } : null;
    return {
      id, object: "checkout.session", livemode: modes.session, mode: "payment", created: r.created, client_reference_id: r.params.client_reference_id, metadata: { ...md }, customer: r.params.customer,
      amount_total: 299, currency: "aud", expires_at: r.params.expires_at, url: r.phase === "open" ? `https://checkout.stripe.com/c/pay/${id}` : null,
      status: r.phase === "open" ? "open" : r.phase === "expired" ? "expired" : "complete", payment_status: r.phase === "paid" ? "paid" : "unpaid", payment_intent: pi,
      line_items: { object: "list", has_more: false, data: [{ id: `li_fake_${id}`, quantity: 1, amount_total: 299, currency: "aud", price: { id: (r.params.line_items![0] as { price: string }).price, lookup_key: LOOKUP } }] },
    } as unknown as Stripe.Checkout.Session;
  };
  const gateway: StripeGateway = {
    ...noSubscriptionWrites,
    async retrieveOwnAccount() { calls.push("account"); return account; },
    async listPricesByLookupKey(lookup) {
      calls.push("prices");
      return Object.entries(prices).filter(([c]) => CATALOGUE.find((e) => e.code === c)!.lookupKey === lookup).flatMap(([, p]) => p ?? []);
    },
    async createCustomer({ accountId }, k) {
      calls.push("createCustomer");
      if (!customers.has(k)) customers.set(k, { id: `cus_live_fake_${seq()}`, object: "customer", livemode: modes.customer, metadata: { mawica_account_id: accountId } } as unknown as Stripe.Customer);
      return customers.get(k)!;
    },
    async createCheckoutSession(params) {
      calls.push("createCheckoutSession");
      const id = `cs_live_fake_${seq()}`;
      recs.set(id, { params, phase: "open", piId: `pi_live_fake_${seq()}`, chargeId: `ch_live_fake_${seq()}`, created: nowS() });
      return build(id);
    },
    async retrieveCheckoutSession(id) { calls.push("retrieveCheckoutSession"); return build(id); },
    async expireCheckoutSession(id) { calls.push("expireCheckoutSession"); const r = recs.get(id)!; if (r.phase === "open") r.phase = "expired"; return build(id); },
    async listCompletedCheckoutSessions({ createdGte, limit, startingAfter }) {
      const all = [...recs.entries()].filter(([, r]) => r.phase === "paid" && r.created >= createdGte).map(([id]) => build(id)).reverse();
      const from = startingAfter ? all.findIndex((s) => s.id === startingAfter) + 1 : 0;
      return { data: all.slice(from, from + limit), hasMore: from + limit < all.length };
    },
    async retrieveSubscription(id) {
      const s = subs.get(id);
      if (!s) throw new Error("No such subscription");
      return {
        id, object: "subscription", livemode: modes.subscription, customer: s.customer, status: s.status, cancel_at_period_end: false, cancel_at: null, canceled_at: null, ended_at: null,
        latest_invoice: null, schedule: null, metadata: {}, items: { object: "list", data: [{ id: `si_${id}`, quantity: 1, price: { id: s.price }, current_period_start: nowS(), current_period_end: nowS() + 30 * 86_400 }] },
      } as unknown as Stripe.Subscription;
    },
    async retrieveInvoice() { throw new Error("invoices are not used here"); },
    async createRefund(params, k) {
      calls.push(`createRefund:${k}`);
      const existing = [...refunds.values()].find((r) => r.metadata?.mawica_refund_id === params.metadata.mawica_refund_id);
      if (existing) return existing;
      const r = { id: `re_live_fake_${seq()}`, object: "refund", amount: params.amount, currency: "aud", charge: params.charge, status: "succeeded", metadata: { ...params.metadata }, created: nowS() } as unknown as Stripe.Refund;
      refunds.set(r.id, r);
      return r;
    },
    async retrieveRefund(id) { const r = refunds.get(id); if (!r) throw new Error("No such refund"); return r; },
    async retrieveDispute(id) {
      const d = disputes.get(id);
      if (!d) throw new Error("No such dispute");
      return { id, object: "dispute", livemode: modes.dispute, charge: d.charge, amount: 299, currency: "aud", status: "needs_response", reason: "fraudulent", created: nowS() } as unknown as Stripe.Dispute;
    },
  };
  return {
    gateway, recs, refunds, subs, disputes, modes, calls,
    pay: (id: string) => { recs.get(id)!.phase = "paid"; },
    expire: (id: string) => { recs.get(id)!.phase = "expired"; },
    setAccount: (a: Partial<typeof account>) => { account = { ...account, ...a }; },
    setPrices: (p: Partial<Record<Code, Stripe.Price[]>>) => { prices = p; },
  };
}
let fake: ReturnType<typeof fakeStripe>;
const install = () => { fake = fakeStripe(); __setStripeGatewayForTests(fake.gateway); };

/** A signed delivery, verified like the webhook route does, then processed. */
function deliver(type: string, object: Record<string, unknown>, livemode = true, id = `evt_livesim_${seq()}`) {
  const payload = JSON.stringify({ id, object: "event", type, created: nowS(), livemode, api_version: "2026-01-28.clover", data: { object } });
  return verifyStripeWebhook(Buffer.from(payload), Stripe.webhooks.generateTestHeaderString({ payload, secret: WEBHOOK_SECRET }));
}

// ------------------------------------------------------------------ database helpers
async function dbMode() { return db.billingEnvironment.findUniqueOrThrow({ where: { id: 1 } }); }
async function assertTestDatabase() {
  const [r] = await db.$queryRaw<{ d: string }[]>`SELECT current_database() AS d`;
  if (!/^mawica_test(_[a-z0-9_]+)?$/.test(r.d)) throw new Error("refusing to change the billing mode outside a mawica_test database");
}
/** Back to the committed state (sandbox, unlocked). The guard refuses true → false, so it is bypassed for this one statement only. */
async function restoreSandboxDatabase() {
  await assertTestDatabase();
  const row = await dbMode();
  if (!row.livemode && !row.lockedAt) return;
  await db.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`ALTER TABLE "BillingEnvironment" DISABLE TRIGGER billing_environment_guard`);
    await tx.$executeRaw`UPDATE "BillingEnvironment" SET livemode = false, "lockedAt" = NULL, "changedBy" = NULL, reason = NULL, "updatedAt" = now() WHERE id = 1`;
    await tx.$executeRawUnsafe(`ALTER TABLE "BillingEnvironment" ENABLE TRIGGER billing_environment_guard`);
  });
}
/** Live, through the path the guard itself allows (false → true while unlocked); never locked, so it can be restored. */
async function goLiveDatabase() {
  await assertTestDatabase();
  await db.$executeRaw`UPDATE "BillingEnvironment" SET livemode = true, "changedBy" = 'vitest-live-simulated', "updatedAt" = now() WHERE id = 1`;
}
/** Registers the live database for the enclosing describe block. */
function withLiveDatabase() {
  beforeAll(async () => { await goLiveDatabase(); expect(await dbMode()).toMatchObject({ livemode: true, lockedAt: null }); });
  afterAll(async () => { await restoreSandboxDatabase(); });
}

async function mkUser() {
  const id = crypto.randomUUID();
  const u = { id, email: `${id}@livesim.example.test`, emailVerified: true };
  await db.user.create({ data: { id, name: "", email: u.email, emailVerified: true } });
  const acc = await db.$transaction((tx) => ensureWallet(tx, u, new Date()));
  return { u, accountId: acc.id };
}
/** A Premium Pass order created while purchases were open (the gate seam); the switch is closed again for everything after. */
async function liveOrder() {
  const { u, accountId } = await mkUser();
  const out = await createPremiumPassCheckout(u, { purpose: "general" }, { idempotencyKey: key(), gateOpen: () => true, siteUrl: "http://localhost:3000" });
  const o = await db.billingOrder.findUniqueOrThrow({ where: { id: out.orderId } });
  return { u, accountId, orderId: out.orderId, sessionId: o.stripeCheckoutSessionId!, order: o };
}
const passes = (orderId: string) => db.premiumPass.count({ where: { orderId } });
/**
 * A PAID live order with its live payment and pass, written exactly as markPaid does (UPDATE, BillingPayment, grantPremiumPasses), for
 * the refund and dispute scenarios that must not depend on the fulfilment defect reported below.
 */
async function paidLiveOrder() {
  const o = await liveOrder();
  fake.pay(o.sessionId);
  const rec = fake.recs.get(o.sessionId)!;
  const paidAt = new Date();
  await db.$transaction(async (tx) => {
    await tx.$executeRaw`UPDATE "BillingOrder" SET status = 'PAID', "stripePaymentIntentId" = ${rec.piId}, "paidAt" = ${paidAt}, "updatedAt" = now() WHERE id = ${o.orderId}::uuid AND status = 'PENDING'`;
    await tx.$executeRaw`
      INSERT INTO "BillingPayment" ("accountId","orderId","stripeChargeId","stripePaymentIntentId",amount,currency,"paidAt",livemode,"updatedAt")
      VALUES (${o.accountId}::uuid, ${o.orderId}::uuid, ${rec.chargeId}, ${rec.piId}, 299, 'aud', ${paidAt}, ${billingLivemode()}, now())`;
    await grantPremiumPasses(tx, { orderId: o.orderId, paidAt, actor: { type: "SYSTEM", id: "vitest-live-sim" } });
  });
  return { ...o, chargeId: rec.chargeId, piId: rec.piId };
}

// ------------------------------------------------------------------ lifecycle
beforeAll(async () => { await restoreSandboxDatabase(); });
beforeEach(() => {
  for (const k of Object.keys(h.gates)) h.gates[k] = h.committed[k];
  h.trip.armed = false;
  h.trip.calls = [];
  useEnv(LIVE_SIM_PROCESS);
  __resetProductionReadinessForTests();
  clearPriceCache();
  install();
});
afterEach(() => {
  h.trip.armed = false;
  vi.unstubAllEnvs();
  __setStripeGatewayForTests(null);
  clearPriceCache();
  __resetProductionReadinessForTests();
});
afterAll(async () => {
  await restoreSandboxDatabase();
  expect(await dbMode()).toMatchObject({ livemode: false, lockedAt: null });
  await db.$disconnect();
});

// ================================================================== 1
describe("1. sandbox vs live isolation (live-simulated process)", () => {
  it("the simulation makes this process live: live objects match, test objects never do", () => {
    expect(expectedBillingMode()).toBe("live");
    expect(billingLivemode()).toBe(true);
    expect(modeMatches(true)).toBe(true);
    expect(modeMatches(false)).toBe(false);
    expect(modeMatches(undefined)).toBe(false);
    vi.stubEnv("MAWICA_TEST_BILLING_MODE", undefined); // the same process without the simulation is sandbox again
    expect(expectedBillingMode()).toBe("test");
    expect(modeMatches(true)).toBe(false);
    expect(modeMatches(false)).toBe(true);
  });

  it("the real gateway refuses every call under the test runner (no live or sandbox network call is possible)", async () => {
    await expect(restrictedKeyGateway.retrieveOwnAccount()).rejects.toBeInstanceOf(StripeUnavailableError);
    await expect(restrictedKeyGateway.listPricesByLookupKey("x")).rejects.toBeInstanceOf(StripeUnavailableError);
  });

  it("events: a signed sandbox event is refused before it reaches the database; a live one is accepted", () => {
    expect(deliver("checkout.session.completed", {}, false)).toMatchObject({ ok: false, status: 400, code: "test_event_refused" });
    expect(deliver("checkout.session.completed", {}, true)).toMatchObject({ ok: true });
  });

  it("prices: a sandbox price is refused (TEST_MODE) and never cached; a live one resolves", async () => {
    fake.setPrices({ premium_card: [price("premium_card", { livemode: false })] });
    await expect(resolveCataloguePrice("premium_card")).rejects.toMatchObject({ problem: "TEST_MODE" });
    fake.setPrices({ premium_card: [price("premium_card")] });
    await expect(resolveCataloguePrice("premium_card")).resolves.toMatchObject({ priceId: FP.premium_card, amountCents: 299 });
  });

  it("customers: a sandbox Customer returned to a live process is refused before anything is recorded", async () => {
    const { u, accountId } = await mkUser();
    fake.modes.customer = false;
    await expect(ensureBillingCustomer(u)).rejects.toBeInstanceOf(BillingCustomerError);
    await expect(ensureBillingCustomer(u)).rejects.toMatchObject({ code: "UNEXPECTED_LIVE_CUSTOMER" }); // name kept from E2B: "wrong mode"
    expect(await db.billingCustomer.count({ where: { accountId } })).toBe(0);
  });

  describe("with a live database", () => {
    withLiveDatabase();

    it("sessions: a sandbox Checkout Session returned for a live order is never handed out (expired at once, order refused)", async () => {
      const { u } = await mkUser();
      fake.modes.session = false;
      const err = await createPremiumPassCheckout(u, { purpose: "general" }, { idempotencyKey: key(), gateOpen: () => true, siteUrl: "http://localhost:3000" }).catch((e) => e);
      expect(err).toBeInstanceOf(CheckoutError);
      expect(err).toMatchObject({ code: "PROVIDER_RESPONSE_INVALID" });
      expect(fake.calls).toContain("expireCheckoutSession");
      expect(await db.billingOrder.findUniqueOrThrow({ where: { id: err.orderId } })).toMatchObject({ livemode: true, stripeCheckoutSessionId: null });
    });

    it("fulfilment: a sandbox session, PaymentIntent or charge never settles a live order (no payment, no pass)", async () => {
      for (const part of ["session", "pi", "charge"] as const) {
        install();
        const o = await liveOrder();
        fake.pay(o.sessionId);
        fake.modes[part] = false;
        const s = await fake.gateway.retrieveCheckoutSession(o.sessionId);
        const r = await db.$transaction((tx) => applyCheckoutSession(tx, s));
        expect([part, r.status]).toEqual([part, "IGNORED"]);
        expect(["LIVE_MODE", "PAYMENT_INTENT_MISMATCH", "CHARGE_MISMATCH", "OWNERSHIP_MISMATCH"]).toContain(r.outcome);
        expect(await db.billingPayment.count({ where: { orderId: o.orderId } })).toBe(0);
        expect(await passes(o.orderId)).toBe(0);
        if (part === "session") expect(r.outcome).toBe("LIVE_MODE");
      }
    });

    it("rows: a live database refuses a sandbox row on every billing table it guards (StripeEvent, BillingCustomer)", async () => {
      await expect(db.$executeRaw`INSERT INTO "StripeEvent" (id, type, livemode, "stripeCreatedAt", status, attempts) VALUES (${`evt_livesim_sbx_${seq()}`}, 'x', false, now(), 'PROCESSING', 1)`)
        .rejects.toThrow(/billing mode mismatch/);
      const { u, accountId } = await mkUser();
      await expect(db.$executeRaw`INSERT INTO "BillingCustomer" ("accountId","userId","stripeCustomerRef","refType",livemode,"updatedAt") VALUES (${accountId}::uuid, ${u.id}::uuid, ${`cus_sbx_${seq()}`}, 'CUSTOMER', false, now())`)
        .rejects.toThrow(/billing mode mismatch/);
    });

    it("a sandbox event that bypassed verification still cannot be recorded in a live database (fails closed, nothing stored)", async () => {
      const id = `evt_livesim_bypass_${seq()}`;
      const r = await processStripeEvent({ id, object: "event", type: "checkout.session.completed", created: nowS(), livemode: false, data: { object: { id: "cs_x", object: "checkout.session" } } } as unknown as Stripe.Event);
      expect(r).toEqual({ kind: "failed" });
      expect(await db.stripeEvent.count({ where: { id } })).toBe(0);
    });
  });
});

// ================================================================== 2
describe("2. cross-mode rejection (keys, events, prices)", () => {
  it("live expected (live-simulated): sandbox keys are refused, a restricted live key is accepted, full-access and publishable keys never", () => {
    expect(resolveStripeApiConfig({ ...LS, STRIPE_SECRET_KEY: TEST_KEY })).toEqual({ enabled: false, reason: "test_key_refused" });
    expect(resolveStripeApiConfig({ ...LS, STRIPE_SECRET_KEY: `sk_test_${"T".repeat(40)}` })).toEqual({ enabled: false, reason: "test_key_refused" });
    expect(resolveStripeApiConfig({ ...LS, STRIPE_SECRET_KEY: `pk_test_${"T".repeat(40)}` })).toEqual({ enabled: false, reason: "test_key_refused" });
    expect(resolveStripeApiConfig({ ...LS, STRIPE_SECRET_KEY: LIVE_KEY })).toMatchObject({ enabled: true, mode: "live", keyKind: "restricted" });
    expect(resolveStripeApiConfig({ ...LS, STRIPE_SECRET_KEY: `sk_live_${"L".repeat(40)}` })).toEqual({ enabled: false, reason: "full_access_key_refused" });
    expect(resolveStripeApiConfig({ ...LS, STRIPE_SECRET_KEY: `pk_live_${"L".repeat(40)}` })).toEqual({ enabled: false, reason: "publishable_key_in_secret_slot" });
    expect(resolveStripeApiConfig({ ...LS, STRIPE_SECRET_KEY: "rk_live_short" })).toEqual({ enabled: false, reason: "malformed_secret_key" });
    // The returned config never echoes a refused key.
    expect(JSON.stringify(resolveStripeApiConfig({ ...LS, STRIPE_SECRET_KEY: TEST_KEY }))).not.toContain(TEST_KEY);
  });

  it("test expected: rk_live_, sk_live_ and pk_live_ are refused as live; sk_test_ / pk_test_ are refused for their kind; rk_test_ is accepted", () => {
    for (const k of [LIVE_KEY, `sk_live_${"L".repeat(40)}`, `pk_live_${"L".repeat(40)}`]) expect(resolveStripeApiConfig({ STRIPE_SECRET_KEY: k })).toEqual({ enabled: false, reason: "live_key_refused" });
    expect(resolveStripeApiConfig({ STRIPE_SECRET_KEY: `sk_test_${"T".repeat(40)}` })).toEqual({ enabled: false, reason: "full_access_key_refused" });
    expect(resolveStripeApiConfig({ STRIPE_SECRET_KEY: `pk_test_${"T".repeat(40)}` })).toEqual({ enabled: false, reason: "publishable_key_in_secret_slot" });
    expect(resolveStripeApiConfig({ STRIPE_SECRET_KEY: TEST_KEY })).toMatchObject({ enabled: true, mode: "test" });
  });

  it("the simulation is honoured only under the runner and only for the local deployment", () => {
    expect(expectedBillingMode({ MAWICA_TEST_BILLING_MODE: "live-simulated" })).toBe("test"); // no runner marker
    expect(expectedBillingMode({ ...LS, MAWICA_DEPLOY_ENV: "staging" })).toBe("test");
    expect(resolveStripeApiConfig({ ...LS, MAWICA_DEPLOY_ENV: "staging", STRIPE_SECRET_KEY: LIVE_KEY })).toEqual({ enabled: false, reason: "live_key_refused" });
    expect(expectedBillingMode({ MAWICA_TEST_BILLING_MODE: "live", VITEST: "true" })).toBe("test"); // only the exact value
    expect(productionEnvironmentCheck({ ...PROD, MAWICA_TEST_BILLING_MODE: "live-simulated" })).toMatchObject({ ok: false });
  });

  it("events: live events are refused in test (live_event_refused) and test events in live (test_event_refused)", () => {
    expect(deliver("invoice.paid", {}, false)).toMatchObject({ ok: false, code: "test_event_refused" }); // live-simulated process
    vi.stubEnv("MAWICA_TEST_BILLING_MODE", undefined);
    expect(deliver("invoice.paid", {}, true)).toMatchObject({ ok: false, code: "live_event_refused" });
    expect(deliver("invoice.paid", {}, false)).toMatchObject({ ok: true });
  });

  it("prices of the wrong mode: LIVE_MODE in test, TEST_MODE in live, for every purchasable code", () => {
    for (const code of Object.keys(FP) as Code[]) {
      const entry = CATALOGUE.find((e) => e.code === code)!;
      const product = entry.kind === "one_time" ? "mawica_premium_pass" : "mawica_plus";
      expect(checkPrice(price(code, { livemode: false }), entry, product)).toBe("TEST_MODE");
      expect(checkPrice(price(code), entry, product)).toBeNull();
      vi.stubEnv("MAWICA_TEST_BILLING_MODE", undefined);
      expect(checkPrice(price(code), entry, product)).toBe("LIVE_MODE");
      expect(checkPrice(price(code, { livemode: false }), entry, product)).toBeNull();
      vi.stubEnv("MAWICA_TEST_BILLING_MODE", "live-simulated");
    }
  });

  it("webhook handlers refuse a wrong-mode event even if it reached them (IGNORED, named after what arrived)", async () => {
    vi.stubEnv("MAWICA_TEST_BILLING_MODE", undefined); // sandbox database and sandbox process: a live event is recorded and ignored
    const id = `evt_livesim_handler_${seq()}`;
    await expect(db.$executeRaw`INSERT INTO "StripeEvent" (id, type, livemode, "stripeCreatedAt", status, attempts) VALUES (${id}, 'x', true, now(), 'PROCESSING', 1)`).rejects.toThrow(/billing mode mismatch/);
    const r = await processStripeEvent({ id, object: "event", type: "checkout.session.completed", created: nowS(), livemode: false, data: { object: { id: "cs_none", object: "checkout.session" } } } as unknown as Stripe.Event);
    expect(r).toMatchObject({ kind: "processed", status: "IGNORED", outcome: "NOT_MAWICA_ORDER" });
    vi.stubEnv("MAWICA_TEST_BILLING_MODE", "live-simulated"); // live process, sandbox database: the handler refuses first...
    const id2 = `evt_livesim_handler_${seq()}`;
    const r2 = await processStripeEvent({ id: id2, object: "event", type: "checkout.session.completed", created: nowS(), livemode: false, data: { object: { id: "cs_none", object: "checkout.session" } } } as unknown as Stripe.Event);
    expect(r2).toMatchObject({ kind: "processed", status: "IGNORED", outcome: "TEST_MODE" });
    expect(fake.calls).not.toContain("retrieveCheckoutSession");
  });
});

// ================================================================== 3
describe("3. database billing-mode enforcement", () => {
  it("the sandbox database refuses the rows a live process would write (trigger), whatever the process believes", async () => {
    expect(await dbMode()).toMatchObject({ livemode: false, lockedAt: null });
    const { u, accountId } = await mkUser();
    await expect(ensureBillingCustomer(u)).rejects.toThrow(/billing mode mismatch/); // live Customer from the fake, sandbox database
    expect(await db.billingCustomer.count({ where: { accountId } })).toBe(0);
    for (const t of ["StripeEvent"]) {
      await expect(db.$executeRawUnsafe(`INSERT INTO "${t}" (id, type, livemode, "stripeCreatedAt", status, attempts) VALUES ($1, 'x', true, now(), 'PROCESSING', 1)`, `evt_livesim_row_${seq()}`))
        .rejects.toThrow(/billing mode mismatch/);
    }
  });

  it("an update that flips a row's livemode is refused too", async () => {
    const id = `evt_livesim_flip_${seq()}`;
    await db.$executeRaw`INSERT INTO "StripeEvent" (id, type, livemode, "stripeCreatedAt", status, attempts) VALUES (${id}, 'x', false, now(), 'PROCESSING', 1)`;
    await expect(db.$executeRaw`UPDATE "StripeEvent" SET livemode = true WHERE id = ${id}`).rejects.toThrow(/billing mode mismatch/);
  });

  it("set-live preconditions: refused outside production (including the live simulation), without every production condition, and on a non-empty database", async () => {
    expect(await planSetLive({ ...LS, STRIPE_SECRET_KEY: LIVE_KEY })).toEqual({ ok: false, code: "NOT_PRODUCTION" });
    expect(await planSetLive({ ...PROD, MAWICA_DEPLOY_ENV: "staging" })).toEqual({ ok: false, code: "NOT_PRODUCTION" });
    expect(await planSetLive(PROD)).toEqual({ ok: false, code: "PRODUCTION_CONDITIONS", detail: "LIVE_PAYMENTS_OFF" }); // committed gates
    openGates("livePayments");
    expect(await planSetLive({ ...PROD, MAWICA_TEST_BILLING_MODE: "live-simulated" })).toEqual({ ok: false, code: "PRODUCTION_CONDITIONS", detail: "TEST_ONLY_SWITCH" });
    expect(await planSetLive({ ...PROD, STRIPE_SECRET_KEY: TEST_KEY })).toEqual({ ok: false, code: "PRODUCTION_CONDITIONS", detail: "KEY" });
    await db.$executeRaw`INSERT INTO "StripeEvent" (id, type, livemode, "stripeCreatedAt", status, attempts) VALUES (${`evt_livesim_nonempty_${seq()}`}, 'x', false, now(), 'PROCESSING', 1)`;
    const plan = await planSetLive(PROD);
    expect(plan).toMatchObject({ ok: false, code: "NOT_EMPTY" });
    expect((plan as { counts: Record<string, number> }).counts.StripeEvent).toBeGreaterThan(0);
    expect(await setBillingModeLive({ operator: "vitest", reason: "must refuse", env: PROD })).toMatchObject({ ok: false, code: "NOT_EMPTY" });
    expect(await dbMode()).toMatchObject({ livemode: false, lockedAt: null });
  });

  describe("with a live database", () => {
    withLiveDatabase();

    it("set-live on an already-live database is a no-op plan (alreadyLive), and the live row cannot go back to sandbox through the guard", async () => {
      openGates("livePayments");
      expect(await planSetLive(PROD)).toEqual({ ok: true, alreadyLive: true });
      await expect(db.$executeRaw`UPDATE "BillingEnvironment" SET livemode = false WHERE id = 1`).rejects.toThrow(/only move from sandbox to live/);
      expect(await dbMode()).toMatchObject({ livemode: true });
    });

    it("a live database accepts a live row and refuses a sandbox one", async () => {
      const ok = `evt_livesim_liverow_${seq()}`;
      await db.$executeRaw`INSERT INTO "StripeEvent" (id, type, livemode, "stripeCreatedAt", status, attempts, outcome) VALUES (${ok}, 'x', true, now(), 'PROCESSING', 1, NULL)`;
      expect(await db.stripeEvent.findUniqueOrThrow({ where: { id: ok } })).toMatchObject({ livemode: true });
      await expect(db.$executeRaw`INSERT INTO "StripeEvent" (id, type, livemode, "stripeCreatedAt", status, attempts) VALUES (${`evt_livesim_sbxrow_${seq()}`}, 'x', false, now(), 'PROCESSING', 1)`)
        .rejects.toThrow(/billing mode mismatch/);
    });
  });
});

// ================================================================== 4
describe("4. production billing is disabled by default", () => {
  it("the committed code constants keep every payment gate closed, live payments included", () => {
    for (const [name, on] of Object.entries(h.committed)) expect([name, on]).toEqual([name, false]);
  });

  it("production with no live configuration: billing disabled, every gate closed, jobs refused, free-only", async () => {
    useEnv({ ...PROD_BARE, MAWICA_NEW_PURCHASES: "open" });
    openGates("checkout", "premiumPurchases", "subscriptions", "livePayments"); // even with every code gate on
    expect(resolveStripeApiConfig()).toEqual({ enabled: false, reason: "missing_secret_key" });
    expect(productionEnvironmentCheck()).toEqual({ ok: false, reason: "KEY" });
    await prepareProductionBilling();
    expect(fake.calls).toEqual([]); // nothing was even asked of Stripe
    expect([purchaseRuntimeAllowed(), premiumBillingAvailable(), premiumCheckoutOpen(), subscriptionCheckoutOpen(), subscriptionManagementOpen()]).toEqual([false, false, false, false, false]);
    expect(stagingSandboxModeFor({ email: "a@example.test", emailVerified: true })).toBe(false);
    expect(jobEnvironmentCheck("reconcile")).toMatchObject({ ok: false, code: "PRODUCTION_KEY" });
    expect(await verifyProductionAccount()).toBe(false);
    await expect(createPremiumPassCheckout({ id: crypto.randomUUID(), email: "a@example.test", emailVerified: true }, { purpose: "general" }, { idempotencyKey: key() }))
      .rejects.toMatchObject({ code: "NOT_AVAILABLE" });
  });

  it("production with the full live configuration but PAYMENT_GATES.livePayments false: LIVE_PAYMENTS_OFF, nothing verified, everything closed", async () => {
    useEnv(PROD);
    openGates("checkout", "premiumPurchases", "subscriptions"); // product gates on, live payments off (committed)
    expect(productionEnvironmentCheck()).toEqual({ ok: false, reason: "LIVE_PAYMENTS_OFF" });
    await prepareProductionBilling();
    expect(fake.calls).toEqual([]);
    expect(await verifyProductionAccount()).toBe(false);
    expect(await verifyProductionProduct("premium")).toBe(false);
    expect([premiumBillingAvailable(), premiumCheckoutOpen(), subscriptionCheckoutOpen(), subscriptionManagementOpen()]).toEqual([false, false, false, false]);
    expect(jobEnvironmentCheck("reconcile")).toMatchObject({ ok: false, code: "PRODUCTION_LIVE_PAYMENTS_OFF" });
    expect(await planSetLive()).toEqual({ ok: false, code: "PRODUCTION_CONDITIONS", detail: "LIVE_PAYMENTS_OFF" });
  });

  it("an unrecognised deployment disables billing (fail closed), the live key notwithstanding", () => {
    useEnv({ ...PROD, MAWICA_DEPLOY_ENV: "prod" });
    openGates("checkout", "premiumPurchases", "subscriptions", "livePayments");
    expect(resolveStripeApiConfig()).toEqual({ enabled: false, reason: "unknown_deploy_env" });
    expect([premiumBillingAvailable(), premiumCheckoutOpen(), subscriptionManagementOpen()]).toEqual([false, false, false]);
    expect(modeMatches(true)).toBe(false);
    expect(modeMatches(false)).toBe(false);
  });
});

// ================================================================== 5
describe("5. Premium Pass readiness is independent of Plus", () => {
  beforeEach(() => { openGates("checkout", "premiumPurchases", "subscriptions", "livePayments"); });

  it("only the premium_card fingerprint configured: Premium verified and on sale, Plus not on sale, Plus management unaffected", async () => {
    useEnv({ ...PROD, MAWICA_STRIPE_LIVE_PRICE_IDS: `premium_card=${FP.premium_card}` });
    await prepareProductionBilling();
    expect(await verifyProductionProduct("premium")).toBe(true);
    expect(await verifyProductionProduct("subscriptions")).toBe(false);
    expect(premiumCheckoutOpen()).toBe(true);
    expect(subscriptionCheckoutOpen()).toBe(false);
    expect(subscriptionManagementOpen()).toBe(true);
  });

  for (const [label, plus] of [
    ["missing at Stripe", {}],
    ["sandbox-mode Plus prices", { plus_month: [price("plus_month", { livemode: false })], plus_year: [price("plus_year", { livemode: false })] }],
    ["wrong amount", { plus_month: [price("plus_month", { unit_amount: 1, unit_amount_decimal: "1" })], plus_year: [price("plus_year")] }],
    ["ambiguous (two prices for one lookup key)", { plus_month: [price("plus_month"), price("plus_month", { id: "price_LiveSimOther0001" })], plus_year: [price("plus_year")] }],
    ["not the configured fingerprint", { plus_month: [price("plus_month", { id: "price_LiveSimRogue00001" })], plus_year: [price("plus_year")] }],
  ] as [string, Partial<Record<Code, Stripe.Price[]>>][]) {
    it(`broken Plus prices (${label}) never affect Premium Pass readiness or sales`, async () => {
      useEnv(PROD);
      fake.setPrices({ premium_card: [price("premium_card")], ...plus });
      await prepareProductionBilling();
      expect(await verifyProductionProduct("subscriptions")).toBe(false);
      expect(await verifyProductionProduct("premium")).toBe(true);
      expect(premiumCheckoutOpen()).toBe(true);
      expect(premiumBillingAvailable()).toBe(true);
      expect(subscriptionCheckoutOpen()).toBe(false);
    });
  }

  it("the reverse: a broken Premium price closes Premium sales only, never Plus or anything Premium buyers already have", async () => {
    useEnv(PROD);
    fake.setPrices({ premium_card: [price("premium_card", { livemode: false })], plus_month: [price("plus_month")], plus_year: [price("plus_year")] });
    await prepareProductionBilling();
    expect(await verifyProductionProduct("premium")).toBe(false);
    expect(await verifyProductionProduct("subscriptions")).toBe(true);
    expect(premiumCheckoutOpen()).toBe(false);
    expect(premiumBillingAvailable()).toBe(true); // in-flight orders and their status pages
    expect(subscriptionCheckoutOpen()).toBe(true);
  });

  it("with the Plus code gate off, Premium is verified and sold without ever reading a Plus price", async () => {
    h.gates.subscriptions = false;
    useEnv(PROD);
    await prepareProductionBilling();
    expect(premiumCheckoutOpen()).toBe(true);
    expect(subscriptionManagementOpen()).toBe(false);
    expect(fake.calls.filter((c) => c === "prices")).toHaveLength(1); // premium_card only
  });

  it("an unverified account closes Premium too: product readiness always needs the shared account proof", async () => {
    useEnv(PROD);
    fake.setAccount({ id: "acct_SomeoneElse0000000" });
    await prepareProductionBilling();
    expect([premiumBillingAvailable(), premiumCheckoutOpen()]).toEqual([false, false]);
  });
});

// ================================================================== 6
describe("6. purchase allowlist (MAWICA_PURCHASE_ALLOWLIST) in production", () => {
  const owner = { email: "Owner@Example.test", emailVerified: true };
  const other = { email: "someone@example.test", emailVerified: true };
  const P = (allow?: string) => ({ ...PROD, MAWICA_PURCHASE_ALLOWLIST: allow });

  it("unset: everyone (public release)", () => {
    expect(productionUserAllowed(owner, P(undefined))).toBe(true);
    expect(productionUserAllowed(other, P(undefined))).toBe(true);
    expect(stagingUserAllowed(other, P(undefined))).toBe(true);
  });

  it("set but empty, blank or malformed: nobody, not even a listed address", () => {
    for (const bad of ["", " ", " , ", "owner@example.test,not-an-address", "owner@example.test;other@example.test"]) {
      expect([bad, productionUserAllowed(owner, P(bad))]).toEqual([bad, false]);
      expect([bad, stagingUserAllowed(owner, P(bad))]).toEqual([bad, false]);
    }
  });

  it("listed: only listed, email-verified users (case and spaces ignored); unlisted, unverified and signed-out users are refused", () => {
    const allow = " owner@example.test , second@example.test ";
    expect(productionUserAllowed(owner, P(allow))).toBe(true);
    expect(productionUserAllowed({ email: " SECOND@example.test ", emailVerified: true }, P(allow))).toBe(true);
    expect(productionUserAllowed({ ...owner, emailVerified: false }, P(allow))).toBe(false);
    expect(productionUserAllowed(other, P(allow))).toBe(false);
    expect(productionUserAllowed(null, P(allow))).toBe(false);
    expect(stagingUserAllowed(other, P(allow))).toBe(false); // the hook every billing page and route uses
  });

  it("the allowlist is per user only: it never opens or closes a gate, and it is ignored outside production (the live simulation included)", async () => {
    openGates("checkout", "premiumPurchases", "subscriptions", "livePayments");
    useEnv(P(""));
    await prepareProductionBilling();
    expect(premiumCheckoutOpen()).toBe(true);
    useEnv({ ...LIVE_SIM_PROCESS, MAWICA_PURCHASE_ALLOWLIST: "" });
    expect(stagingUserAllowed(other)).toBe(true);
  });
});

// ================================================================== 7
describe("7. emergency closure (MAWICA_NEW_PURCHASES)", () => {
  beforeEach(() => { openGates("checkout", "premiumPurchases", "subscriptions", "livePayments"); });

  for (const sw of [undefined, "", "closed", "OPEN", "open ", "1", "true"]) {
    it(`production, switch ${JSON.stringify(sw)}: new checkout refused for both products; existing-customer paths stay available`, async () => {
      useEnv({ ...PROD, MAWICA_NEW_PURCHASES: sw });
      await prepareProductionBilling();
      expect(newPurchasesOpen()).toBe(false);
      expect([premiumCheckoutOpen(), subscriptionCheckoutOpen()]).toEqual([false, false]);
      expect([premiumBillingAvailable(), subscriptionManagementOpen()]).toEqual([true, true]);
      expect(await verifyJobEnvironment("reconcile")).toEqual({ ok: true, deploy: "production" });
    });
  }

  it("production, switch closed: checkout creation is refused before any Stripe call or database write", async () => {
    useEnv({ ...PROD, MAWICA_NEW_PURCHASES: "closed" });
    await prepareProductionBilling();
    const before = fake.calls.length;
    const user = { id: crypto.randomUUID(), email: "a@example.test", emailVerified: true };
    await expect(createPremiumPassCheckout(user, { purpose: "general" }, { idempotencyKey: key() })).rejects.toBeInstanceOf(CheckoutError);
    await expect(createPremiumPassCheckout(user, { purpose: "general" }, { idempotencyKey: key() })).rejects.toMatchObject({ code: "NOT_AVAILABLE", status: 404 });
    await expect(createSubscriptionCheckout(user, { plan: "plus", interval: "month" }, { idempotencyKey: key() })).rejects.toBeInstanceOf(SubscriptionCheckoutError);
    await expect(createSubscriptionCheckout(user, { plan: "plus", interval: "year" }, { idempotencyKey: key() })).rejects.toMatchObject({ code: "NOT_AVAILABLE" });
    expect(fake.calls.length).toBe(before);
  });

  it("re-opening the switch restores sales without a new verification", async () => {
    useEnv({ ...PROD, MAWICA_NEW_PURCHASES: "closed" });
    await prepareProductionBilling();
    const calls = fake.calls.length;
    vi.stubEnv("MAWICA_NEW_PURCHASES", "open");
    expect([premiumCheckoutOpen(), subscriptionCheckoutOpen()]).toEqual([true, true]);
    expect(fake.calls.length).toBe(calls);
  });

  it("live-simulated local process, switch closed: checkout refused while the billing path and management stay configured", async () => {
    h.gates.livePayments = false; // the local path needs live payments off
    expect(purchaseRuntimeAllowed()).toBe(true); // restricted (fake) live key matches the simulated live mode
    expect([premiumBillingAvailable(), subscriptionManagementOpen()]).toEqual([true, true]);
    expect([premiumCheckoutOpen(), subscriptionCheckoutOpen()]).toEqual([false, false]);
    await expect(createPremiumPassCheckout({ id: crypto.randomUUID(), email: "a@example.test", emailVerified: true }, { purpose: "general" }, { idempotencyKey: key() }))
      .rejects.toMatchObject({ code: "NOT_AVAILABLE" });
    expect(fake.calls).toEqual([]);
    vi.stubEnv("MAWICA_NEW_PURCHASES", "open");
    expect([premiumCheckoutOpen(), subscriptionCheckoutOpen()]).toEqual([true, true]);
  });
});

// ================================================================== 8
describe("8. with purchases closed, existing payments, refunds and reconciliation still work (live-simulated, live database, fakes)", () => {
  withLiveDatabase();
  beforeEach(() => { openGates("checkout", "premiumPurchases", "subscriptions"); });

  it("the switch is closed and new checkout refused for every test in this block", () => {
    expect(newPurchasesOpen()).toBe(false);
    expect(premiumCheckoutOpen()).toBe(false);
    expect(premiumBillingAvailable()).toBe(true);
  });

  it("an order created while open is a live order with a live customer", async () => {
    const o = await liveOrder();
    expect(o.order).toMatchObject({ livemode: true, status: "PENDING", amountTotal: 299, currency: "aud" });
    expect(await db.billingCustomer.findFirstOrThrow({ where: { accountId: o.accountId } })).toMatchObject({ livemode: true });
  });

  it("[DEFECT-1 fulfil.ts:74] webhook fulfilment of an already-created session grants exactly one pass; redelivery is a duplicate", async () => {
    const o = await liveOrder();
    fake.pay(o.sessionId);
    const v = deliver("checkout.session.completed", { id: o.sessionId, object: "checkout.session" });
    expect(v.ok).toBe(true);
    if (!v.ok) return;
    const first = await processStripeEvent(v.event);
    expect(first).toMatchObject({ kind: "processed", status: "PROCESSED", outcome: "PAID" });
    expect(await passes(o.orderId)).toBe(1);
    expect(await processStripeEvent(v.event)).toMatchObject({ kind: "duplicate" });
    const again = deliver("checkout.session.async_payment_succeeded", { id: o.sessionId, object: "checkout.session" });
    if (again.ok) expect(await processStripeEvent(again.event)).toMatchObject({ kind: "processed", outcome: "ALREADY_PAID" });
    expect(await passes(o.orderId)).toBe(1);
    expect(await db.billingOrder.findUniqueOrThrow({ where: { id: o.orderId } })).toMatchObject({ status: "PAID", livemode: true });
    expect(await db.billingPayment.findFirstOrThrow({ where: { orderId: o.orderId } })).toMatchObject({ livemode: true, amount: 299 });
  });

  it("[DEFECT-1 fulfil.ts:74] an expired session closes its live order (no pass)", async () => {
    const o = await liveOrder();
    fake.expire(o.sessionId);
    const v = deliver("checkout.session.expired", { id: o.sessionId, object: "checkout.session" });
    if (!v.ok) throw new Error(v.code);
    expect(await processStripeEvent(v.event)).toMatchObject({ kind: "processed", status: "PROCESSED", outcome: "EXPIRED" });
    expect(await db.billingOrder.findUniqueOrThrow({ where: { id: o.orderId } })).toMatchObject({ status: "EXPIRED" });
  });

  it("[DEFECT-1 fulfil.ts:74] missing-webhook recovery settles a paid live order exactly once", async () => {
    const o = await liveOrder();
    fake.pay(o.sessionId);
    const plan = await planPaymentRecovery({ accountId: o.accountId });
    expect(plan.items).toEqual([expect.objectContaining({ sessionId: o.sessionId, orderId: o.orderId, action: "SETTLE", problem: null })]);
    const [a, b] = await Promise.all([executePaymentRecovery(plan.items), executePaymentRecovery(plan.items)]);
    expect([...a.settled, ...b.settled].map((x) => x.outcome).sort()).toEqual(["ALREADY_PAID", "PAID"]);
    expect(await passes(o.orderId)).toBe(1);
  });

  it("[DEFECT-1 fulfil.ts:74] the scheduled reconciliation settles a lost webhook with purchases closed", async () => {
    const o = await liveOrder();
    fake.pay(o.sessionId);
    const r = await runBillingReconciliation({ accountId: o.accountId });
    expect(r.steps.paymentRecovery).toMatchObject({ errors: 0, outcomes: { PAID: 1 } });
    expect(await passes(o.orderId)).toBe(1);
  });

  it("refunds: request → approve → submit (one live refund, idempotent) → refund webhook applies it once", async () => {
    const o = await paidLiveOrder();
    const pass = await db.premiumPass.findFirstOrThrow({ where: { orderId: o.orderId } });
    const now = new Date();
    const req = await requestPassRefund({ accountId: o.accountId, passId: pass.id, requestKey: key(), now, actor: { type: "CUSTOMER", id: o.u.id } });
    expect(req).toMatchObject({ status: "REQUESTED", amountMinor: 299 });
    expect(await approveRefund({ refundId: req.id, actor: { type: "STAFF", id: "op:finance", role: "FINANCE" }, now })).toMatchObject({ status: "APPROVED" });
    expect(await submitApprovedRefundToStripe(req.id, OWNER_SUBMIT)).toMatchObject({ status: "AWAITING_PROVIDER" });
    expect(await submitApprovedRefundToStripe(req.id, OWNER_SUBMIT)).toMatchObject({ status: "AWAITING_PROVIDER" }); // repeat: no second refund
    expect(fake.calls.filter((c) => c.startsWith("createRefund"))).toEqual([`createRefund:mawica-refund-${req.id}`]);
    const re = [...fake.refunds.values()][0];
    const v = deliver("refund.updated", { id: re.id, object: "refund", charge: o.chargeId });
    if (!v.ok) throw new Error(v.code);
    expect(await processStripeEvent(v.event)).toMatchObject({ kind: "processed", status: "PROCESSED", outcome: "REFUND_APPLIED" });
    expect(await processStripeEvent(v.event)).toMatchObject({ kind: "duplicate" });
    expect(await db.refundRequest.findUniqueOrThrow({ where: { id: req.id } })).toMatchObject({ status: "REFUNDED" });
    expect(await db.premiumPass.findUniqueOrThrow({ where: { id: pass.id } })).toMatchObject({ status: "REFUNDED" });
    const sbx = deliver("refund.updated", { id: re.id, object: "refund", charge: o.chargeId }, false);
    expect(sbx).toMatchObject({ ok: false, code: "test_event_refused" });
  });

  it("disputes: a live dispute on a live payment is mirrored once; a sandbox dispute snapshot is refused", async () => {
    const o = await paidLiveOrder();
    const dp = `dp_live_fake_${seq()}`;
    fake.disputes.set(dp, { charge: o.chargeId });
    const v = deliver("charge.dispute.created", { id: dp, object: "dispute", charge: o.chargeId });
    if (!v.ok) throw new Error(v.code);
    expect(await processStripeEvent(v.event)).toMatchObject({ kind: "processed", status: "PROCESSED", outcome: "DISPUTE_OPEN" });
    expect(await db.billingDispute.findUniqueOrThrow({ where: { stripeDisputeId: dp } })).toMatchObject({ livemode: true });
    const dp2 = `dp_live_fake_${seq()}`;
    fake.disputes.set(dp2, { charge: o.chargeId });
    fake.modes.dispute = false;
    const v2 = deliver("charge.dispute.created", { id: dp2, object: "dispute", charge: o.chargeId });
    if (!v2.ok) throw new Error(v2.code);
    expect(await processStripeEvent(v2.event)).toMatchObject({ kind: "processed", status: "IGNORED", outcome: "TEST_MODE" });
    expect(await db.billingDispute.count({ where: { stripeDisputeId: dp2 } })).toBe(0);
  });

  it("reconciliation runs with purchases closed and reports no integrity problem for a settled live order", async () => {
    const o = await paidLiveOrder();
    const r = await runBillingReconciliation({ accountId: o.accountId });
    for (const [name, s] of Object.entries(r.steps)) expect([name, "failed" in s]).toEqual([name, false]);
    expect(r.steps.paymentRecovery).toMatchObject({ errors: 0 });
  });

  it("[DEFECT-2 subscriptions/adapter.ts:224] a live subscription of a live customer is recognised as owned when synced", async () => {
    const { u, accountId } = await mkUser();
    const c = await ensureBillingCustomer(u);
    const ref = `sub_live_fake_${seq()}`;
    await db.billingSubscription.create({ data: {
      accountId, customerId: c.billingCustomerId, stripeSubscriptionId: ref, stripePriceId: FP.plus_month, catalogueCode: "plus_month", planKey: "plus", interval: "MONTH",
      stripeStatus: "incomplete", livemode: true,
    } });
    fake.subs.set(ref, { customer: c.stripeCustomerRef, price: FP.plus_month, status: "incomplete" });
    const r = await syncSubscription(ref, { eventAt: new Date(), now: new Date() });
    expect(r.outcome).not.toBe("OWNERSHIP_MISMATCH");
  });
});

// ================================================================== 9
describe("9. free-card functionality is unaffected (no billing gate is consulted)", () => {
  const body = { templateKey: "snow-globe" as const, recipientName: "LiveSim", senderName: "Sam", message: "Hello", musicTrackId: "snowlight-on-the-sleigh-path" as const };

  it("the tripwire works: any gate read while armed is recorded and throws", () => {
    h.trip.armed = true;
    expect(() => premiumCheckoutOpen()).toThrow(/billing gate consulted/);
    expect(() => h.gates.checkout).not.toThrow(); // the raw state is not the gate the code reads
    h.trip.armed = false;
    expect(h.trip.calls).toEqual(["premiumCheckoutOpen"]);
  });

  it("welcome claim, wallet summary, member publish, guest create and public read never consult a billing gate (live simulation, switch closed)", async () => {
    const id = crypto.randomUUID();
    const u = { id, email: `${id}@livesim.example.test`, emailVerified: true };
    await db.user.create({ data: { id, name: "", email: u.email, emailVerified: true } });
    h.trip.armed = true;
    const wallet = await db.$transaction((tx) => ensureWallet(tx, u, new Date())); // the welcome grant (free card claim)
    const summary = await walletSummary(u);
    const pub = await publishOwnedCard(body, u, { idempotencyKey: key() });
    const second = await publishOwnedCard(body, u, { idempotencyKey: key() });
    const guest = await createCard({ ...body } as Parameters<typeof createCard>[0]);
    const read = await getPublishedCard(pub.slug);
    h.trip.armed = false;
    expect(h.trip.calls).toEqual([]);
    expect(wallet.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(summary).toBeTruthy();
    expect(pub).toMatchObject({ replay: false });
    expect(second.remaining).toBe(pub.remaining - 1);
    expect(guest.slug).toMatch(/\S/);
    expect(read).toMatchObject({ recipientName: "LiveSim" });
    expect(await db.billingCustomer.count({ where: { accountId: wallet.id } })).toBe(0); // no billing record for a free user
    expect(fake.calls).toEqual([]); // and no Stripe call
  });

  it("the same free paths work with every gate and switch on, in production configuration (gates closed or open make no difference)", async () => {
    openGates("checkout", "premiumPurchases", "subscriptions", "livePayments");
    useEnv({ ...PROD, MAWICA_NEW_PURCHASES: "open" });
    const id = crypto.randomUUID();
    const u = { id, email: `${id}@livesim.example.test`, emailVerified: true };
    await db.user.create({ data: { id, name: "", email: u.email, emailVerified: true } });
    h.trip.armed = true;
    const pub = await publishOwnedCard(body, u, { idempotencyKey: key() });
    h.trip.armed = false;
    expect(h.trip.calls).toEqual([]);
    expect(pub.slug).toMatch(/\S/);
  });
});
