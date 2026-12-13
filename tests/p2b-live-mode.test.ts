import Stripe from "stripe";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// P2B (WP-L, owner directive 10 December 2026): strict environment isolation. Sandbox environments refuse live keys, events, objects
// and rows; production refuses sandbox ones. Production readiness is split (shared account / Premium Pass / Plus / new purchases /
// management / operations). No live Stripe call is possible: every gateway here is a fake, and the real one refuses under the runner.
// Live payments are enabled ONLY through this file's mock of the code constants; nothing is committed open.
vi.mock("@/modules/billing/flags", async (importActual) => {
  const actual = await importActual<typeof import("@/modules/billing/flags")>();
  return { ...actual, PAYMENT_GATES: Object.freeze({ ...actual.PAYMENT_GATES, checkout: true, premiumPurchases: true, subscriptions: true, livePayments: true }) };
});

import { db } from "@/lib/db";
import { CATALOGUE } from "@/modules/billing/catalogue";
import { resolveStripeApiConfig } from "@/modules/billing/config";
import { jobEnvironmentCheck, verifyJobEnvironment } from "@/modules/billing/job-commands";
import { billingLivemode, expectedBillingMode, modeMatches } from "@/modules/billing/mode";
import { checkPrice, clearPriceCache } from "@/modules/billing/prices";
import {
  newPurchasesOpen, premiumBillingAvailable, premiumCheckoutOpen, subscriptionCheckoutOpen, subscriptionManagementOpen, stagingUserAllowed,
} from "@/modules/billing/purchase-gate";
import {
  __resetProductionReadinessForTests, livePriceFingerprints, prepareProductionBilling, productionEnvironmentCheck, verifyProductionAccount, verifyProductionProduct,
} from "@/modules/billing/readiness";
import { __setStripeGatewayForTests, type StripeGateway } from "@/modules/billing/stripe-gateway";
import { verifyStripeWebhook } from "@/modules/billing/webhook/verify";

const LIVE_KEY = `rk_live_${"L".repeat(40)}`;
const TEST_KEY = `rk_test_${"T".repeat(40)}`;
const ACCOUNT = "acct_LiveFake00000000";
const FP = { premium_card: "price_LivePremiumFake01", plus_month: "price_LivePlusMonthFake1", plus_year: "price_LivePlusYearFake01" };
const PROD = {
  MAWICA_DEPLOY_ENV: "production", NODE_ENV: "production", NEXT_PUBLIC_SITE_URL: "https://www.mawica.com", BETTER_AUTH_URL: "https://www.mawica.com",
  STRIPE_SECRET_KEY: LIVE_KEY, MAWICA_STRIPE_LIVE_ACCOUNT: ACCOUNT,
  MAWICA_STRIPE_LIVE_PRICE_IDS: `premium_card=${FP.premium_card},plus_month=${FP.plus_month},plus_year=${FP.plus_year}`, MAWICA_NEW_PURCHASES: "open",
} as Record<string, string | undefined>;
const ENV_KEYS = [...Object.keys(PROD), "MAWICA_ENV", "STRIPE_TEST_CLOCK_ID", "MAWICA_TEST_BILLING_MODE", "MAWICA_PURCHASE_ALLOWLIST"];
function useEnv(env: Record<string, string | undefined>) {
  for (const k of ENV_KEYS) vi.stubEnv(k, env[k]);
}

function livePrice(code: keyof typeof FP, over: Partial<Stripe.Price> = {}): Stripe.Price {
  const e = CATALOGUE.find((c) => c.code === code)!;
  return {
    id: FP[code], object: "price", livemode: true, active: true, lookup_key: e.lookupKey, currency: "aud", unit_amount: e.amountCents,
    unit_amount_decimal: String(e.amountCents), billing_scheme: "per_unit", type: e.kind === "one_time" ? "one_time" : "recurring",
    recurring: e.interval ? { interval: e.interval, interval_count: 1 } : null,
    product: { id: e.kind === "one_time" ? "mawica_premium_pass" : "mawica_plus", object: "product", active: true },
    metadata: { mawica_catalogue_code: code }, ...over,
  } as unknown as Stripe.Price;
}

let account = { id: ACCOUNT, country: "AU", default_currency: "aud", charges_enabled: true };
let prices: Partial<Record<keyof typeof FP, Stripe.Price | null>> = {};
let accountCalls = 0;
function install() {
  __setStripeGatewayForTests({
    async retrieveOwnAccount() { accountCalls++; return account; },
    async listPricesByLookupKey(lookup: string) {
      return Object.entries(prices).filter(([c, p]) => p && CATALOGUE.find((e) => e.code === c)!.lookupKey === lookup).map(([, p]) => p!) as Stripe.Price[];
    },
  } as unknown as StripeGateway);
}

beforeEach(() => {
  account = { id: ACCOUNT, country: "AU", default_currency: "aud", charges_enabled: true };
  prices = { premium_card: livePrice("premium_card"), plus_month: livePrice("plus_month"), plus_year: livePrice("plus_year") };
  accountCalls = 0;
  __resetProductionReadinessForTests();
  clearPriceCache();
  install();
});
afterEach(() => { vi.unstubAllEnvs(); __setStripeGatewayForTests(null); clearPriceCache(); });
afterAll(async () => { await db.$disconnect(); });

describe("one mode per deployment", () => {
  it("local and staging are sandbox, production is live, anything else disables billing", () => {
    expect(expectedBillingMode({})).toBe("test");
    expect(expectedBillingMode({ MAWICA_DEPLOY_ENV: "local" })).toBe("test");
    expect(expectedBillingMode({ MAWICA_DEPLOY_ENV: "staging" })).toBe("test");
    expect(expectedBillingMode({ MAWICA_DEPLOY_ENV: "production" })).toBe("live");
    for (const d of ["prod", "Production", "preview", "qa"]) expect(expectedBillingMode({ MAWICA_DEPLOY_ENV: d })).toBeNull();
    expect(modeMatches(false, { MAWICA_DEPLOY_ENV: "qa" })).toBe(false);
    expect(modeMatches(true, { MAWICA_DEPLOY_ENV: "qa" })).toBe(false);
    expect(modeMatches("false", {})).toBe(false); // not a boolean: refused
  });

  it("the live simulation is honoured only under the test runner, and only for the local deployment", () => {
    expect(expectedBillingMode({ MAWICA_TEST_BILLING_MODE: "live-simulated", VITEST: "true" })).toBe("live");
    expect(expectedBillingMode({ MAWICA_TEST_BILLING_MODE: "live-simulated", NODE_ENV: "production" })).toBe("test");
    expect(expectedBillingMode({ MAWICA_TEST_BILLING_MODE: "live-simulated", VITEST: "true", MAWICA_DEPLOY_ENV: "staging" })).toBe("test");
  });

  it("keys: sandbox refuses live keys, production refuses sandbox keys; full-access and unknown deployments are refused everywhere", () => {
    expect(resolveStripeApiConfig({ STRIPE_SECRET_KEY: TEST_KEY })).toMatchObject({ enabled: true, mode: "test" });
    expect(resolveStripeApiConfig({ STRIPE_SECRET_KEY: LIVE_KEY })).toEqual({ enabled: false, reason: "live_key_refused" });
    expect(resolveStripeApiConfig({ STRIPE_SECRET_KEY: LIVE_KEY, MAWICA_DEPLOY_ENV: "staging" })).toEqual({ enabled: false, reason: "live_key_refused" });
    expect(resolveStripeApiConfig({ STRIPE_SECRET_KEY: LIVE_KEY, MAWICA_DEPLOY_ENV: "production" })).toMatchObject({ enabled: true, mode: "live" });
    expect(resolveStripeApiConfig({ STRIPE_SECRET_KEY: TEST_KEY, MAWICA_DEPLOY_ENV: "production" })).toEqual({ enabled: false, reason: "test_key_refused" });
    expect(resolveStripeApiConfig({ STRIPE_SECRET_KEY: `sk_live_${"L".repeat(40)}`, MAWICA_DEPLOY_ENV: "production" })).toEqual({ enabled: false, reason: "full_access_key_refused" });
    expect(resolveStripeApiConfig({ STRIPE_SECRET_KEY: `pk_live_${"L".repeat(40)}`, MAWICA_DEPLOY_ENV: "production" })).toEqual({ enabled: false, reason: "publishable_key_in_secret_slot" });
    expect(resolveStripeApiConfig({ STRIPE_SECRET_KEY: "rk_live_short", MAWICA_DEPLOY_ENV: "production" })).toEqual({ enabled: false, reason: "malformed_secret_key" });
    expect(resolveStripeApiConfig({ STRIPE_SECRET_KEY: LIVE_KEY, MAWICA_DEPLOY_ENV: "prod" })).toEqual({ enabled: false, reason: "unknown_deploy_env" });
  });

  it("signed webhook events must match the deployment's mode", () => {
    const secret = `whsec_${"w".repeat(32)}`;
    const send = (livemode: boolean, env: Record<string, string>) => {
      const payload = JSON.stringify({ id: "evt_p2b_mode", object: "event", type: "checkout.session.completed", created: 1, livemode, data: { object: {} } });
      return verifyStripeWebhook(Buffer.from(payload), Stripe.webhooks.generateTestHeaderString({ payload, secret }), { STRIPE_WEBHOOK_SECRET: secret, ...env });
    };
    expect(send(false, {})).toMatchObject({ ok: true });
    expect(send(true, {})).toMatchObject({ ok: false, code: "live_event_refused" });
    expect(send(true, { MAWICA_DEPLOY_ENV: "staging" })).toMatchObject({ ok: false, code: "live_event_refused" });
    expect(send(true, { MAWICA_DEPLOY_ENV: "production" })).toMatchObject({ ok: true });
    expect(send(false, { MAWICA_DEPLOY_ENV: "production" })).toMatchObject({ ok: false, code: "test_event_refused" });
    expect(send(false, { MAWICA_DEPLOY_ENV: "qa" })).toMatchObject({ ok: false, code: "test_event_refused" });
  });

  it("prices must match the deployment's mode (sandbox here refuses a live price; production refuses a sandbox one)", () => {
    const entry = CATALOGUE.find((e) => e.code === "premium_card")!;
    expect(checkPrice(livePrice("premium_card"), entry, "mawica_premium_pass")).toBe("LIVE_MODE");
    useEnv(PROD);
    expect(billingLivemode()).toBe(true);
    expect(checkPrice(livePrice("premium_card"), entry, "mawica_premium_pass")).toBeNull();
    expect(checkPrice(livePrice("premium_card", { livemode: false }), entry, "mawica_premium_pass")).toBe("TEST_MODE");
  });
});

describe("database: one billing mode per database (replaces the eight sandbox-only CHECKs)", () => {
  const ROLLBACK = new Error("rollback");
  const inTx = (fn: (tx: Parameters<Parameters<typeof db.$transaction>[0]>[0]) => Promise<void>) =>
    db.$transaction(async (tx) => { await fn(tx); throw ROLLBACK; }).catch((e) => { if (e !== ROLLBACK) throw e; });

  it("the eight CHECKs are gone and every billing table has the mode trigger; this database is sandbox", async () => {
    const checks = await db.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM pg_constraint WHERE conname LIKE '%sandbox%'`;
    expect(checks[0].n).toBe(0);
    const triggers = await db.$queryRaw<{ t: string }[]>`
      SELECT c.relname AS t FROM pg_trigger g JOIN pg_class c ON c.oid = g.tgrelid WHERE g.tgname = 'billing_mode_matches' ORDER BY 1`;
    expect(triggers.map((r) => r.t)).toEqual(["BillingCustomer", "BillingDispute", "BillingOrder", "BillingPayment", "BillingSubscription", "StripeEvent", "SubscriptionCheckout"]);
    expect(await db.billingEnvironment.findUniqueOrThrow({ where: { id: 1 } })).toMatchObject({ livemode: false, lockedAt: null });
  });

  it("a sandbox database refuses a live row", async () => {
    await expect(db.$executeRaw`INSERT INTO "StripeEvent" (id, type, livemode, "stripeCreatedAt", status, attempts) VALUES ('evt_p2b_live_row', 'x', true, now(), 'PROCESSING', 1)`)
      .rejects.toThrow(/billing mode mismatch/);
  });

  it("a live database refuses a sandbox row and accepts a live one (checked inside a rolled-back transaction)", async () => {
    await inTx(async (tx) => {
      await tx.$executeRaw`UPDATE "BillingEnvironment" SET livemode = true WHERE id = 1`;
      await expect(tx.$executeRaw`SAVEPOINT a`).resolves.toBeDefined();
      await expect(tx.$executeRaw`INSERT INTO "StripeEvent" (id, type, livemode, "stripeCreatedAt", status, attempts) VALUES ('evt_p2b_test_row', 'x', false, now(), 'PROCESSING', 1)`).rejects.toThrow(/billing mode mismatch/);
      await tx.$executeRaw`ROLLBACK TO SAVEPOINT a`;
      await tx.$executeRaw`INSERT INTO "StripeEvent" (id, type, livemode, "stripeCreatedAt", status, attempts) VALUES ('evt_p2b_live_ok', 'x', true, now(), 'PROCESSING', 1)`;
    });
    expect(await db.stripeEvent.count({ where: { id: { in: ["evt_p2b_live_ok", "evt_p2b_test_row"] } } })).toBe(0);
  });

  it("the mode row cannot go back to sandbox, cannot change once locked, and cannot be deleted", async () => {
    await inTx(async (tx) => {
      await tx.$executeRaw`UPDATE "BillingEnvironment" SET livemode = true WHERE id = 1`;
      await tx.$executeRaw`SAVEPOINT a`;
      await expect(tx.$executeRaw`UPDATE "BillingEnvironment" SET livemode = false WHERE id = 1`).rejects.toThrow(/only move from sandbox to live/);
      await tx.$executeRaw`ROLLBACK TO SAVEPOINT a`;
      await tx.$executeRaw`UPDATE "BillingEnvironment" SET "lockedAt" = now() WHERE id = 1`;
      await tx.$executeRaw`SAVEPOINT b`;
      await expect(tx.$executeRaw`UPDATE "BillingEnvironment" SET reason = 'x' WHERE id = 1`).rejects.toThrow(/locked/);
      await tx.$executeRaw`ROLLBACK TO SAVEPOINT b`;
    });
    await expect(db.$executeRaw`DELETE FROM "BillingEnvironment"`).rejects.toThrow(/cannot be deleted/);
    await expect(db.$executeRaw`INSERT INTO "BillingEnvironment" (id, livemode) VALUES (2, true)`).rejects.toThrow();
  });
});

describe("production readiness is split by capability", () => {
  it("shared conditions: production host, a live key, the configured live account, live payments on, no test-only switch", () => {
    expect(productionEnvironmentCheck(PROD)).toEqual({ ok: true, account: ACCOUNT });
    expect(productionEnvironmentCheck({ ...PROD, MAWICA_DEPLOY_ENV: "staging" })).toMatchObject({ reason: "NOT_PRODUCTION" });
    expect(productionEnvironmentCheck({ ...PROD, NEXT_PUBLIC_SITE_URL: "https://mawica.com" })).toMatchObject({ reason: "HOST" });
    expect(productionEnvironmentCheck({ ...PROD, STRIPE_SECRET_KEY: TEST_KEY })).toMatchObject({ reason: "KEY" });
    expect(productionEnvironmentCheck({ ...PROD, MAWICA_STRIPE_LIVE_ACCOUNT: "acct_x" })).toMatchObject({ reason: "ACCOUNT_CONFIG" });
    expect(productionEnvironmentCheck({ ...PROD, STRIPE_TEST_CLOCK_ID: "clock_abcdefgh" })).toMatchObject({ reason: "TEST_ONLY_SWITCH" });
    expect(productionEnvironmentCheck({ ...PROD, MAWICA_TEST_BILLING_MODE: "live-simulated" })).toMatchObject({ reason: "TEST_ONLY_SWITCH" });
  });

  it("the account is proven by Stripe's authenticated response, not by the key prefix", async () => {
    useEnv(PROD);
    expect(await verifyProductionAccount()).toBe(true);
    for (const wrong of [{ id: "acct_SomeoneElse000000" }, { country: "US" }, { default_currency: "usd" }, { charges_enabled: false }]) {
      __resetProductionReadinessForTests();
      account = { id: ACCOUNT, country: "AU", default_currency: "aud", charges_enabled: true, ...wrong };
      expect(await verifyProductionAccount()).toBe(false);
    }
  });

  it("verdicts are cached (good 6 h, bad 5 min) and re-made for a changed key", async () => {
    useEnv(PROD);
    const t = 1_000_000;
    expect(await verifyProductionAccount(process.env, t)).toBe(true);
    expect(await verifyProductionAccount(process.env, t + 60_000)).toBe(true);
    expect(accountCalls).toBe(1);
    vi.stubEnv("STRIPE_SECRET_KEY", `rk_live_${"M".repeat(40)}`);
    expect(await verifyProductionAccount(process.env, t + 60_000)).toBe(true);
    expect(accountCalls).toBe(2);
  });

  it("Premium Pass readiness never depends on the Plus prices (and the reverse)", async () => {
    useEnv(PROD);
    prices = { premium_card: livePrice("premium_card") }; // Plus not provisioned yet
    expect(await verifyProductionProduct("premium")).toBe(true);
    expect(await verifyProductionProduct("subscriptions")).toBe(false);
    __resetProductionReadinessForTests(); clearPriceCache();
    prices = { plus_month: livePrice("plus_month"), plus_year: livePrice("plus_year") };
    expect(await verifyProductionProduct("subscriptions")).toBe(true);
    expect(await verifyProductionProduct("premium")).toBe(false);
  });

  it("a product is refused when the live price is not the configured fingerprint or the fingerprints are malformed", async () => {
    useEnv({ ...PROD, MAWICA_STRIPE_LIVE_PRICE_IDS: `premium_card=price_SomethingElse01` });
    expect(await verifyProductionProduct("premium")).toBe(false);
    for (const bad of ["", "premium_card", "premium_card=x", `premium_card=${FP.premium_card},premium_card=${FP.premium_card}`, `a=b=c`]) {
      expect(livePriceFingerprints({ MAWICA_STRIPE_LIVE_PRICE_IDS: bad })).toBeNull();
    }
  });
});

describe("production gates", () => {
  it("Premium Pass sells with only its own price verified; Plus management works while Plus sales stay closed", async () => {
    useEnv(PROD);
    prices = { premium_card: livePrice("premium_card") };
    await prepareProductionBilling();
    expect(premiumCheckoutOpen()).toBe(true);
    expect(premiumBillingAvailable()).toBe(true);
    expect(subscriptionCheckoutOpen()).toBe(false); // Plus prices not verified
    expect(subscriptionManagementOpen()).toBe(true); // existing subscribers keep management
  });

  it("closing new purchases never closes management, order follow-up or operations", async () => {
    useEnv({ ...PROD, MAWICA_NEW_PURCHASES: "closed" });
    await prepareProductionBilling();
    expect(newPurchasesOpen()).toBe(false);
    expect(premiumCheckoutOpen()).toBe(false);
    expect(subscriptionCheckoutOpen()).toBe(false);
    expect(premiumBillingAvailable()).toBe(true);
    expect(subscriptionManagementOpen()).toBe(true);
    expect(jobEnvironmentCheck("reconcile")).toEqual({ ok: true, deploy: "production" });
    expect(await verifyJobEnvironment("reconcile")).toEqual({ ok: true, deploy: "production" });
  });

  it("an unverified account closes everything in production; the jobs refuse too", async () => {
    useEnv(PROD);
    account = { ...account, id: "acct_SomeoneElse000000" };
    await prepareProductionBilling();
    expect(premiumBillingAvailable()).toBe(false);
    expect(subscriptionManagementOpen()).toBe(false);
    expect(premiumCheckoutOpen()).toBe(false);
    expect(await verifyJobEnvironment("reconcile")).toMatchObject({ ok: false, code: "PRODUCTION_ACCOUNT_UNVERIFIED" });
  });

  it("controlled live acceptance: MAWICA_PURCHASE_ALLOWLIST limits every billing surface to the listed verified users", () => {
    const owner = { email: "Owner@Example.test", emailVerified: true };
    useEnv(PROD);
    expect(stagingUserAllowed(owner)).toBe(true); // unset: public
    useEnv({ ...PROD, MAWICA_PURCHASE_ALLOWLIST: "owner@example.test" });
    expect(stagingUserAllowed(owner)).toBe(true);
    expect(stagingUserAllowed({ ...owner, emailVerified: false })).toBe(false);
    expect(stagingUserAllowed({ email: "someone@example.test", emailVerified: true })).toBe(false);
    expect(stagingUserAllowed(null)).toBe(false);
    useEnv({ ...PROD, MAWICA_PURCHASE_ALLOWLIST: "" });
    expect(stagingUserAllowed(owner)).toBe(false); // set but empty: nobody
  });
});

describe("guard: no sandbox-only literal is left in the billing code", () => {
  it("every livemode value comes from mode.ts", () => {
    const walk = (d: string): string[] => readdirSync(d).flatMap((f) => { const p = path.join(d, f); return statSync(p).isDirectory() ? walk(p) : [p]; });
    const files = ["src/modules", "src/app"].flatMap((d) => walk(path.resolve(__dirname, "..", d))).filter((f) => /\.tsx?$/.test(f));
    const offenders = files.filter((f) => {
      const src = readFileSync(f, "utf8");
      // Literal sandbox values, and truthy "is live → refuse" checks (`if (x.livemode)`, `x.livemode ||`), are both sandbox-only.
      return /livemode\s*=\s*false|livemode:\s*false|LIVEMODE\s*=\s*false/.test(src)
        || /(if \(|\|\|\s*)!?\s*(\w+\.)?livemode\s*(\)|\|\|)/.test(src)
        || (/,\s*false,\s*now\(\)\)/.test(src) && /livemode/.test(src));
    });
    expect(offenders.map((f) => path.relative(path.resolve(__dirname, ".."), f))).toEqual([]);
  });

  it("ownership is never resolved with a hard-coded mode (RC live-simulated defects DEFECT-1 fulfil.ts, DEFECT-2 subscriptions/adapter.ts)", () => {
    const walk = (d: string): string[] => readdirSync(d).flatMap((f) => { const p = path.join(d, f); return statSync(p).isDirectory() ? walk(p) : [p]; });
    const files = ["src/modules", "src/app"].flatMap((d) => walk(path.resolve(__dirname, "..", d))).filter((f) => /\.tsx?$/.test(f));
    const calls = files.flatMap((f) => [...readFileSync(f, "utf8").matchAll(/resolveOwnership\(([^;]*?)\);/g)].map((m) => ({ f: path.relative(path.resolve(__dirname, ".."), f), args: m[1] })));
    expect(calls.length).toBeGreaterThanOrEqual(3);
    expect(calls.filter((c) => /,\s*(true|false)\s*$/.test(c.args))).toEqual([]);
  });
});

describe("set-live (operator command rules; never executed against the shared test database)", () => {
  it("refuses outside production, without every production condition, and on a database that already holds billing rows", async () => {
    const { planSetLive, setBillingModeLive } = await import("@/modules/billing/mode-admin");
    expect(await planSetLive({})).toEqual({ ok: false, code: "NOT_PRODUCTION" });
    expect(await planSetLive({ ...PROD, STRIPE_SECRET_KEY: TEST_KEY })).toEqual({ ok: false, code: "PRODUCTION_CONDITIONS", detail: "KEY" });
    await db.$executeRaw`INSERT INTO "StripeEvent" (id, type, livemode, "stripeCreatedAt", status, attempts) VALUES (${`evt_p2b_nonempty_${Date.now()}`}, 'x', false, now(), 'PROCESSING', 1)`;
    expect(await planSetLive(PROD)).toMatchObject({ ok: false, code: "NOT_EMPTY" });
    expect(await setBillingModeLive({ operator: "test", reason: "test", env: PROD })).toMatchObject({ ok: false, code: "NOT_EMPTY" });
    expect(await db.billingEnvironment.findUniqueOrThrow({ where: { id: 1 } })).toMatchObject({ livemode: false, lockedAt: null });
  });
});
