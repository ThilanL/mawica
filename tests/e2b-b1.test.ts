import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type Stripe from "stripe";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { PAYMENT_GATES } from "@/modules/billing/flags";
import { CatalogueUnavailableError, PRICE_CACHE_TTL_MS, clearPriceCache, resolveCataloguePrice } from "@/modules/billing/prices";
import { BillingCustomerError, customerIdempotencyKey, ensureBillingCustomer } from "@/modules/billing/customers";
import { __setStripeGatewayForTests, type StripeGateway } from "@/modules/billing/stripe-gateway";
import { AccountClosedError } from "@/modules/wallet/engine";
import { ensureWallet } from "@/modules/wallet/wallet";
import { noSubscriptionWrites } from "./stubs/fake-stripe-subscriptions";

// E2B phase B1: price resolution, Stripe Customer creation and reuse, and the BillingOrder guards. No network: a fake gateway
// stands in for Stripe. Obviously fake Stripe-shaped ids only.

const T0 = new Date("2027-04-01T09:00:00.000Z");
let n = 0;
const uid = (p: string) => `${p}${Date.now().toString(36)}${(++n).toString(36)}`;

type FakeOpts = { prices?: () => Stripe.Price[]; customer?: (accountId: string, key: string) => Partial<Stripe.Customer>; idempotent?: boolean };
type Calls = { listPrices: number; createCustomer: string[] };
function fakeGateway(opts: FakeOpts = {}): { gateway: StripeGateway; calls: Calls } {
  const calls: Calls = { listPrices: 0, createCustomer: [] };
  const byKey = new Map<string, Stripe.Customer>();
  const gateway: StripeGateway = {
    async retrieveOwnAccount() { return { id: "acct_fake0000000000000", country: "AU", default_currency: "aud", charges_enabled: true }; }, // P2B
    async listPricesByLookupKey() { calls.listPrices++; return opts.prices ? opts.prices() : [goodPrice()]; },
    async createCustomer({ accountId }, key) {
      calls.createCustomer.push(key);
      await new Promise((r) => setTimeout(r, 5)); // let concurrent callers interleave
      if (opts.idempotent !== false && byKey.has(key)) return byKey.get(key)!;
      const c = { id: uid("cus_fake"), object: "customer", livemode: false, metadata: { mawica_account_id: accountId }, ...(opts.customer?.(accountId, key) ?? {}) } as Stripe.Customer;
      byKey.set(key, c);
      return c;
    },
    async createCheckoutSession() { throw new Error("not used in B1"); },
    async retrieveCheckoutSession() { throw new Error("not used in B1"); },
    async expireCheckoutSession() { throw new Error("not used in B1"); },
    async retrieveSubscription() { throw new Error("subscriptions are not used here (E2C)"); },
    async retrieveInvoice() { throw new Error("invoices are not used here (E2C)"); },
    ...noSubscriptionWrites,
  };
  return { gateway, calls };
}

/** The SDK types unit_amount_decimal as a Decimal object; a toString()-only stand-in matches how the resolver reads it. */
const dec = (v: string) => ({ toString: () => v }) as unknown as Stripe.Price["unit_amount_decimal"];

function goodPrice(over: Partial<Stripe.Price> = {}, product: Partial<Stripe.Product> | string = {}): Stripe.Price {
  const prod = typeof product === "string" ? product : ({ id: "mawica_premium_pass", object: "product", active: true, ...product } as Stripe.Product);
  return {
    id: "price_fake_premium", object: "price", active: true, livemode: false, lookup_key: "mawica_premium_card_aud_v1", currency: "aud",
    unit_amount: 299, unit_amount_decimal: dec("299"), billing_scheme: "per_unit", type: "one_time", recurring: null,
    metadata: { mawica_catalogue_code: "premium_card" }, product: prod, ...over,
  } as Stripe.Price;
}

const deletionRef = () => {
  const r = () => Array.from({ length: 4 }, () => "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ"[Math.floor(Math.random() * 36)]).join("");
  return `MWC-${r()}-${r()}`;
};

async function mkUser() {
  const id = crypto.randomUUID();
  const u = { id, email: `${id}@e2b.example.test`, emailVerified: false };
  await db.user.create({ data: { id, name: "", email: u.email, emailVerified: false } });
  const acc = await db.$transaction((tx) => ensureWallet(tx, u, T0));
  return { u, accountId: acc.id };
}

beforeAll(() => clearPriceCache());
afterEach(() => { __setStripeGatewayForTests(null); clearPriceCache(); });
afterAll(async () => { await db.$disconnect(); });

describe("E2B gates", () => {
  it("purchasing stays disabled in committed code", () => {
    expect(PAYMENT_GATES.checkout).toBe(false);
    expect(PAYMENT_GATES.premiumPurchases).toBe(false);
    expect(PAYMENT_GATES.livePayments).toBe(false);
  });
});

describe("server-side price resolution", () => {
  it("accepts only the provisioned AUD 2.99 one-time price and caches it for five minutes", async () => {
    const f = fakeGateway();
    __setStripeGatewayForTests(f.gateway);
    const p = await resolveCataloguePrice("premium_card", 1_000);
    expect(p).toEqual({ code: "premium_card", priceId: "price_fake_premium", productId: "mawica_premium_pass", lookupKey: "mawica_premium_card_aud_v1", amountCents: 299, currency: "aud" });
    await resolveCataloguePrice("premium_card", 1_000 + PRICE_CACHE_TTL_MS - 1);
    expect(f.calls.listPrices).toBe(1);
    await resolveCataloguePrice("premium_card", 1_000 + PRICE_CACHE_TTL_MS + 1);
    expect(f.calls.listPrices).toBe(2);
  });

  it("accepts the SDK's Decimal object for unit_amount_decimal (as the real sandbox returns it)", async () => {
    __setStripeGatewayForTests(fakeGateway({ prices: () => [goodPrice({ unit_amount_decimal: dec("299") })] }).gateway);
    await expect(resolveCataloguePrice("premium_card")).resolves.toMatchObject({ amountCents: 299 });
  });

  const bad: [string, () => Stripe.Price[]][] = [
    ["NOT_FOUND", () => []],
    ["AMBIGUOUS", () => [goodPrice(), goodPrice({ id: "price_fake_2" })]],
    ["LIVE_MODE", () => [goodPrice({ livemode: true })]],
    ["INACTIVE", () => [goodPrice({ active: false })]],
    ["AMOUNT_MISMATCH", () => [goodPrice({ unit_amount: 199, unit_amount_decimal: dec("199") })]],
    ["AMOUNT_MISMATCH", () => [goodPrice({ unit_amount_decimal: dec("299.5") })]],
    ["CURRENCY_MISMATCH", () => [goodPrice({ currency: "usd" })]],
    ["TYPE_MISMATCH", () => [goodPrice({ type: "recurring", recurring: { interval: "month", interval_count: 1 } as Stripe.Price.Recurring })]],
    ["PRODUCT_MISMATCH", () => [goodPrice({}, { id: "prod_someone_else" })]],
    ["PRODUCT_MISMATCH", () => [goodPrice({}, "mawica_plus")]],
    ["PRODUCT_INACTIVE", () => [goodPrice({}, { active: false })]],
    ["METADATA_MISMATCH", () => [goodPrice({ metadata: {} })]],
  ];
  for (const [problem, prices] of bad) {
    it(`refuses a price with ${problem} (no fallback, nothing cached)`, async () => {
      const f = fakeGateway({ prices });
      __setStripeGatewayForTests(f.gateway);
      await expect(resolveCataloguePrice("premium_card")).rejects.toMatchObject({ problem });
      await expect(resolveCataloguePrice("premium_card")).rejects.toBeInstanceOf(CatalogueUnavailableError);
      expect(f.calls.listPrices).toBe(2);
    });
  }

  it("refuses catalogue codes that are not purchasable in E2B without calling Stripe", async () => {
    const f = fakeGateway();
    __setStripeGatewayForTests(f.gateway);
    // E2C made plus_month / plus_year purchasable (product mawica_plus); Corporate, Unlimited and Event stay closed (master plan §4).
    for (const code of ["corporate_month", "corporate_year", "unlimited_month", "unlimited_year", "event"] as const) {
      await expect(resolveCataloguePrice(code)).rejects.toMatchObject({ problem: "NOT_PURCHASABLE_IN_E2B" });
    }
    expect(f.calls.listPrices).toBe(0);
  });

  it("contains no hard-coded Stripe price id", () => {
    const src = readFileSync(path.resolve(__dirname, "../src/modules/billing/prices.ts"), "utf8");
    expect(src).not.toMatch(/price_[A-Za-z0-9]{8,}/);
  });
});

describe("Stripe Customer creation and reuse", () => {
  it("creates one Customer per wallet with the opaque wallet id only, then reuses it without calling Stripe", async () => {
    const f = fakeGateway();
    __setStripeGatewayForTests(f.gateway);
    const { u, accountId } = await mkUser();
    const first = await ensureBillingCustomer(u, T0);
    expect(first).toMatchObject({ accountId, created: true });
    expect(f.calls.createCustomer).toEqual([customerIdempotencyKey(accountId)]);
    const again = await ensureBillingCustomer(u, T0);
    expect(again).toEqual({ ...first, created: false });
    expect(f.calls.createCustomer).toHaveLength(1);
    const row = await db.billingCustomer.findUniqueOrThrow({ where: { id: first.billingCustomerId } });
    expect(row).toMatchObject({ accountId, userId: u.id, stripeCustomerRef: first.stripeCustomerRef, refType: "CUSTOMER", livemode: false });
  });

  it("concurrent first purchases record exactly one mapping (same Stripe idempotency key)", async () => {
    const f = fakeGateway();
    __setStripeGatewayForTests(f.gateway);
    const { u, accountId } = await mkUser();
    const out = await Promise.all(Array.from({ length: 6 }, () => ensureBillingCustomer(u, T0)));
    expect(new Set(out.map((o) => o.stripeCustomerRef)).size).toBe(1);
    expect(out.filter((o) => o.created)).toHaveLength(1);
    expect(new Set(f.calls.createCustomer)).toEqual(new Set([customerIdempotencyKey(accountId)]));
    expect(await db.billingCustomer.count({ where: { accountId } })).toBe(1);
  });

  it("if Stripe returned different Customers to concurrent requests, the first stored mapping wins and the extra is reported", async () => {
    const f = fakeGateway({ idempotent: false });
    __setStripeGatewayForTests(f.gateway);
    const { u, accountId } = await mkUser();
    const warn = console.warn;
    const lines: string[] = [];
    console.warn = (l: string) => { lines.push(l); };
    try {
      const out = await Promise.all(Array.from({ length: 4 }, () => ensureBillingCustomer(u, T0)));
      expect(new Set(out.map((o) => o.stripeCustomerRef)).size).toBe(1);
    } finally { console.warn = warn; }
    expect(await db.billingCustomer.count({ where: { accountId } })).toBe(1);
    expect(lines.length).toBeGreaterThanOrEqual(1);
    for (const l of lines) {
      expect(JSON.parse(l)).toMatchObject({ scope: "billing_customer", message: "orphan stripe customer" });
      expect(l).not.toMatch(/@|rk_|sk_|whsec_/);
    }
  });

  it("refuses a closed wallet before any Stripe call", async () => {
    const f = fakeGateway();
    __setStripeGatewayForTests(f.gateway);
    const { u, accountId } = await mkUser();
    await db.$executeRaw`UPDATE "CreditAccount" SET "closedAt" = ${T0} WHERE id = ${accountId}::uuid`;
    await expect(ensureBillingCustomer(u, T0)).rejects.toBeInstanceOf(AccountClosedError);
    expect(f.calls.createCustomer).toHaveLength(0);
  });

  it("refuses while an account deletion is in progress", async () => {
    const f = fakeGateway();
    __setStripeGatewayForTests(f.gateway);
    const { u, accountId } = await mkUser();
    await db.$executeRaw`
      INSERT INTO "AccountDeletion" ("accountId","userId",reference,"requestKey",summary,"requestedAt","updatedAt")
      VALUES (${accountId}::uuid, ${u.id}::uuid, ${deletionRef()}, ${uid("rk")}, '{}'::jsonb, ${T0}, now())`;
    await expect(ensureBillingCustomer(u, T0)).rejects.toMatchObject({ code: "DELETION_IN_PROGRESS" });
    expect(f.calls.createCustomer).toHaveLength(0);
  });

  it("refuses during a backup restore (restore lock)", async () => {
    const f = fakeGateway();
    __setStripeGatewayForTests(f.gateway);
    const { u } = await mkUser();
    const before = process.env.MAWICA_RESTORE_LOCK;
    process.env.MAWICA_RESTORE_LOCK = "1";
    try {
      await expect(ensureBillingCustomer(u, T0)).rejects.toMatchObject({ code: "RESTORE_LOCKED" });
    } finally {
      if (before === undefined) delete process.env.MAWICA_RESTORE_LOCK; else process.env.MAWICA_RESTORE_LOCK = before;
    }
    expect(f.calls.createCustomer).toHaveLength(0);
  });

  it("refuses a live-mode or mismatched Customer from Stripe and records nothing", async () => {
    for (const [bad, code] of [[{ livemode: true }, "UNEXPECTED_LIVE_CUSTOMER"], [{ metadata: { mawica_account_id: "someone-else" } }, "CUSTOMER_METADATA_MISMATCH"]] as const) {
      const f = fakeGateway({ customer: () => bad as Partial<Stripe.Customer> });
      __setStripeGatewayForTests(f.gateway);
      const { u, accountId } = await mkUser();
      await expect(ensureBillingCustomer(u, T0)).rejects.toBeInstanceOf(BillingCustomerError);
      await expect(ensureBillingCustomer(u, T0)).rejects.toMatchObject({ code });
      expect(await db.billingCustomer.count({ where: { accountId } })).toBe(0);
    }
  });
});

describe("BillingOrder database guards (migration 20261204090000_e2b_premium_checkout)", () => {
  async function checkoutOrder(accountId: string, over: Record<string, unknown> = {}) {
    return db.billingOrder.create({
      data: {
        accountId, kind: "PREMIUM_PASS", catalogueCode: "premium_card", amountTotal: 299, status: "PENDING", idempotencyKey: uid("o"),
        requestHash: "h", livemode: false, stripePriceId: "price_fake_premium", purpose: "general", ...over,
      },
    });
  }
  const sqlError = (p: Promise<unknown>) => expect(p).rejects.toThrow();

  it("a checkout order's price, amount and purpose cannot change", async () => {
    const { accountId } = await mkUser();
    const o = await checkoutOrder(accountId);
    for (const set of [{ amountTotal: 1 }, { currency: "usd" }, { stripePriceId: "price_other" }, { purpose: "card", intentRef: "x".repeat(64) }, { quantity: 2 }]) {
      await sqlError(db.billingOrder.update({ where: { id: o.id }, data: set }));
    }
  });

  it("purpose card requires the earmark reference; general forbids it", async () => {
    const { accountId } = await mkUser();
    await sqlError(checkoutOrder(accountId, { purpose: "card" }));
    await sqlError(checkoutOrder(accountId, { purpose: "general", intentRef: "x".repeat(64) }));
    await sqlError(checkoutOrder(accountId, { purpose: "other" }));
    await expect(checkoutOrder(accountId, { purpose: "card", intentRef: "y".repeat(64) })).resolves.toBeTruthy();
  });

  it("a checkout order is sandbox-only and cannot be PAID without a PaymentIntent and payment time", async () => {
    const { accountId } = await mkUser();
    await sqlError(checkoutOrder(accountId, { livemode: true }));
    const o = await checkoutOrder(accountId);
    await sqlError(db.billingOrder.update({ where: { id: o.id }, data: { status: "PAID" } }));
    await sqlError(db.billingOrder.update({ where: { id: o.id }, data: { status: "PAID", stripePaymentIntentId: uid("pi_fake") } }));
    await expect(db.billingOrder.update({ where: { id: o.id }, data: { status: "PAID", stripePaymentIntentId: uid("pi_fake"), paidAt: T0 } })).resolves.toMatchObject({ status: "PAID" });
  });

  it("status moves forward only; money received after expiry or failure is still recorded; PAID never reverts", async () => {
    const { accountId } = await mkUser();
    const o = await checkoutOrder(accountId, { stripeCheckoutSessionId: uid("cs_fake") });
    await expect(db.billingOrder.update({ where: { id: o.id }, data: { status: "EXPIRED" } })).resolves.toBeTruthy();
    await expect(db.billingOrder.update({ where: { id: o.id }, data: { status: "PAID", stripePaymentIntentId: uid("pi_fake"), paidAt: T0 } })).resolves.toBeTruthy();
    for (const status of ["PENDING", "EXPIRED", "FAILED"] as const) await sqlError(db.billingOrder.update({ where: { id: o.id }, data: { status } }));
    await sqlError(db.billingOrder.update({ where: { id: o.id }, data: { stripeCheckoutSessionId: uid("cs_other") } }));
    await sqlError(db.billingOrder.update({ where: { id: o.id }, data: { stripePaymentIntentId: uid("pi_other") } }));
    await expect(db.billingOrder.update({ where: { id: o.id }, data: { status: "PARTIALLY_REFUNDED" } })).resolves.toBeTruthy();
    await sqlError(db.billingOrder.update({ where: { id: o.id }, data: { status: "PAID" } }));
  });

  it("every order keeps its owner and kind; amounts must be positive", async () => {
    const { accountId } = await mkUser();
    const other = await mkUser();
    const o = await checkoutOrder(accountId);
    await sqlError(db.billingOrder.update({ where: { id: o.id }, data: { accountId: other.accountId } }));
    await sqlError(db.billingOrder.update({ where: { id: o.id }, data: { kind: "EVENT_PASS" } }));
    await sqlError(checkoutOrder(accountId, { amountTotal: 0 }));
  });
});

describe("Stripe gateway surface", () => {
  it("can only list prices, create customers, use Checkout Sessions, manage our own subscriptions and refund approved amounts (no delete, payment or payout call)", () => {
    const src = readFileSync(path.resolve(__dirname, "../src/modules/billing/stripe-gateway.ts"), "utf8");
    const calls = [...src.matchAll(/client\(\)\.([\w.]+)\(/g)].map((m) => m[1]).sort();
    // E2C adds two READS (subscription and invoice re-fetch). E2D adds subscription management (update, immediate cancel, schedules)
    // and Customer Portal sessions, each behind provider.ts / manage.ts (asserted below). E2E adds staff-approved refund creation
    // (finance.ts only) and reads of refunds, charges and disputes.
    // P2B adds one read: accounts.retrieveCurrent (GET /v1/account), the authenticated identity of the live account (readiness.ts).
    // P2D adds one READ: listing completed Checkout Sessions for missing-webhook recovery (checkout/recovery.ts), which settles them
    // through the same fulfilment path. P2C (D4) adds one READ: listing a subscription's paid invoices, so reconciliation can record
    // payments whose webhook was missed (subscriptions/adapter.ts only, asserted below).
    expect(calls).toEqual([
      "accounts.retrieveCurrent", "billingPortal.sessions.create", "charges.retrieve", "checkout.sessions.create", "checkout.sessions.expire", "checkout.sessions.list", "checkout.sessions.retrieve", "customers.create", "disputes.retrieve",
      "invoices.list", "invoices.retrieve", "prices.list", "refunds.create", "refunds.retrieve",
      "subscriptionSchedules.create", "subscriptionSchedules.release", "subscriptionSchedules.retrieve", "subscriptionSchedules.update", "subscriptions.cancel", "subscriptions.retrieve", "subscriptions.update",
    ]);
    expect(src).not.toMatch(/email\s*:|customers\.update|invoices\.(pay|update|create|finalize)|\.del\(|refunds\.(update|cancel)|payouts|transfers|disputes\.(update|close)|paymentIntents\.(create|confirm|capture)|subscriptions\.create/);
    // The subscription writes are only ever called from the E2D provider module (and the Portal from the management service).
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const f = path.join(dir, e.name);
        if (e.isDirectory()) walk(f);
        else if (/\.tsx?$/.test(e.name) && !f.endsWith("stripe-gateway.ts")) {
          const text = readFileSync(f, "utf8");
          if (/\.(updateSubscription|cancelSubscription|createSubscriptionSchedule|updateSubscriptionSchedule|releaseSubscriptionSchedule)\(/.test(text) && !f.endsWith(path.join("subscriptions", "provider.ts"))) offenders.push(f);
          if (/\.createPortalSession\(/.test(text) && !f.endsWith(path.join("subscriptions", "manage.ts"))) offenders.push(f);
          if (/\.createRefund\(/.test(text) && !f.endsWith(path.join("billing", "finance.ts"))) offenders.push(f);
          if (/\.listPaidSubscriptionInvoices\(/.test(text) && !f.endsWith(path.join("subscriptions", "adapter.ts"))) offenders.push(f);
        }
      }
    };
    walk(path.resolve(__dirname, "../src"));
    expect(offenders).toEqual([]);
  });
});
