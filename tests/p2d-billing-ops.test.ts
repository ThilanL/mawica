import { spawnSync } from "node:child_process";
import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import Stripe from "stripe";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { POOL_CEILING, poolMaxFor, processKind, sessionOptionsFor } from "@/lib/db-pool";
import { createPremiumPassCheckout } from "@/modules/billing/checkout/premium-pass";
import { executePaymentRecovery, planPaymentRecovery } from "@/modules/billing/checkout/recovery";
import { reconcilePendingCheckoutOrders } from "@/modules/billing/checkout/sweep";
import { sweepRefunds } from "@/modules/billing/finance";
import { runBillingReconciliation } from "@/modules/billing/operations";
import { clearPriceCache } from "@/modules/billing/prices";
import { newPurchasesOpen, premiumCheckoutOpen } from "@/modules/billing/purchase-gate";
import { __setStripeGatewayForTests, type StripeGateway } from "@/modules/billing/stripe-gateway";
import type { ModeAdmin } from "@/modules/ops/billing";
import { billingEnvironment, type BillingEnvironmentPort } from "@/modules/ops/billing-environment";
import { runOps } from "@/modules/ops/cli";
import { authenticateOperator, AZURE_CLI_CLIENT_ID, OperatorAuthError, parseOperatorRegistry, verifyEntraAccessToken } from "@/modules/ops/operator-auth";
import { ensureWallet } from "@/modules/wallet/wallet";
import { noSubscriptionWrites } from "./stubs/fake-stripe-subscriptions";

// P2D (WP-J connection budget, WP-R operator billing CLI with authenticated attribution, Release A Premium Pass reconciliation and
// missing-webhook recovery). Fake Stripe only (no network), locally generated signing keys standing in for Entra, obviously fake ids.
// The purchase kill switch is CLOSED for every billing operation below: refunds, recovery and reconciliation must not depend on it.

// ------------------------------------------------------------------ fake Entra
const TID = "11111111-2222-4333-8444-555555555555";
const OWNER_OID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const FIN_OID = "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff";
const STRANGER_OID = "cccccccc-dddd-4eee-8fff-000000000000";
const AUD = "https://ossrdbms-aad.database.windows.net";
const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
const other = generateKeyPairSync("rsa", { modulusLength: 2048 });
const JWKS = { keys: [{ ...keys.publicKey.export({ format: "jwk" }), kid: "kid-vitest-1", use: "sig" }] };
const REGISTRY = JSON.stringify([{ oid: OWNER_OID, handle: "owner", roles: ["OWNER", "FINANCE"] }, { oid: FIN_OID, handle: "finance-1", roles: ["FINANCE"] }]);
const nowS = () => Math.floor(Date.now() / 1000);
function jwt(over: Record<string, unknown> = {}, key: KeyObject = keys.privateKey, header: Record<string, unknown> = {}) {
  const h = { alg: "RS256", typ: "JWT", kid: "kid-vitest-1", ...header };
  const p = { aud: AUD, iss: `https://sts.windows.net/${TID}/`, tid: TID, oid: OWNER_OID, appid: AZURE_CLI_CLIENT_ID, scp: "user_impersonation", amr: ["pwd", "mfa"], iat: nowS() - 60, nbf: nowS() - 60, exp: nowS() + 3600, uti: "uti-vitest-1", ...over };
  const data = `${Buffer.from(JSON.stringify(h)).toString("base64url")}.${Buffer.from(JSON.stringify(p)).toString("base64url")}`;
  return `${data}.${sign("RSA-SHA256", Buffer.from(data), key).toString("base64url")}`;
}
const AUTH_ENV = (token: string) => ({ MAWICA_OPERATORS: REGISTRY, MAWICA_ENTRA_TENANT_ID: TID, MAWICA_OPERATOR_TOKEN: token, MAWICA_OPERATOR_TEST_JWKS: JSON.stringify(JWKS) });

// ------------------------------------------------------------------ fake Stripe (Premium Pass + refunds + listing)
const LOOKUP = "mawica_premium_card_aud_v1";
let n = 0;
const seq = () => `${Date.now().toString(36)}${(++n).toString(36)}`;
const key = () => crypto.randomUUID().replace(/-/g, "");
type Phase = "open" | "paid" | "expired";
type Rec = { params: Stripe.Checkout.SessionCreateParams; phase: Phase; piId: string; chargeId: string; created: number; tamper?: boolean };

function fakeStripe() {
  const recs = new Map<string, Rec>();
  const refunds = new Map<string, Stripe.Refund>();
  const writes: { op: string; key: string }[] = [];
  const customers = new Map<string, Stripe.Customer>();
  let crashAfterCreate = false;
  const build = (id: string): Stripe.Checkout.Session => {
    const r = recs.get(id);
    if (!r) throw new Error("No such checkout session");
    const md = r.params.metadata!;
    const charge = { id: r.chargeId, object: "charge", livemode: false, paid: true, captured: true, status: "succeeded", amount: 299, currency: "aud", created: r.created + 30, payment_intent: r.piId };
    const pi = r.phase === "paid" ? { id: r.piId, object: "payment_intent", livemode: false, amount_received: 299, currency: "aud", customer: r.params.customer, metadata: { ...md }, status: "succeeded", latest_charge: charge } : null;
    return {
      id, object: "checkout.session", livemode: false, mode: "payment", created: r.created, client_reference_id: r.tamper ? crypto.randomUUID() : r.params.client_reference_id, metadata: { ...md }, customer: r.params.customer,
      amount_total: 299, currency: "aud", expires_at: r.params.expires_at, url: r.phase === "open" ? `https://checkout.stripe.com/c/pay/${id}` : null,
      status: r.phase === "open" ? "open" : r.phase === "expired" ? "expired" : "complete", payment_status: r.phase === "paid" ? "paid" : "unpaid", payment_intent: pi,
      line_items: { object: "list", has_more: false, data: [{ id: `li_fake_${id}`, quantity: 1, amount_total: 299, currency: "aud", price: { id: (r.params.line_items![0] as { price: string }).price, lookup_key: LOOKUP } }] },
    } as unknown as Stripe.Checkout.Session;
  };
  const gateway: StripeGateway = {
    ...noSubscriptionWrites,
    async retrieveOwnAccount() { return { id: "acct_fake0000000000000", country: "AU", default_currency: "aud", charges_enabled: true }; }, // P2B
    async listPricesByLookupKey() {
      return [{ id: "price_fake_premium", object: "price", active: true, livemode: false, lookup_key: LOOKUP, currency: "aud", unit_amount: 299, unit_amount_decimal: { toString: () => "299" },
        billing_scheme: "per_unit", type: "one_time", recurring: null, metadata: { mawica_catalogue_code: "premium_card" }, product: { id: "mawica_premium_pass", object: "product", active: true } } as unknown as Stripe.Price];
    },
    async createCustomer({ accountId }, k) {
      if (!customers.has(k)) customers.set(k, { id: `cus_fake_${seq()}`, object: "customer", livemode: false, metadata: { mawica_account_id: accountId } } as unknown as Stripe.Customer);
      return customers.get(k)!;
    },
    async createCheckoutSession(params) {
      const id = `cs_test_fake_${seq()}`;
      recs.set(id, { params, phase: "open", piId: `pi_fake_${seq()}`, chargeId: `ch_fake_${seq()}`, created: nowS() });
      if (crashAfterCreate) { crashAfterCreate = false; throw new Error("simulated process stop after the session was created"); }
      return build(id);
    },
    async retrieveCheckoutSession(id) { return build(id); },
    async expireCheckoutSession(id) { const r = recs.get(id)!; if (r.phase !== "open") throw new Error("not open"); r.phase = "expired"; return build(id); },
    async listCompletedCheckoutSessions({ createdGte, limit, startingAfter }) {
      const all = [...recs.entries()].filter(([, r]) => r.phase === "paid" && r.created >= createdGte).map(([id]) => build(id)).reverse();
      const from = startingAfter ? all.findIndex((s) => s.id === startingAfter) + 1 : 0;
      const data = all.slice(from, from + limit);
      return { data, hasMore: from + limit < all.length };
    },
    async retrieveSubscription() { throw new Error("not used"); },
    async retrieveInvoice() { throw new Error("not used"); },
    async createRefund(params, k) {
      writes.push({ op: "refund", key: k });
      const existing = [...refunds.values()].find((r) => r.metadata?.mawica_refund_id === params.metadata.mawica_refund_id);
      if (existing) return existing;
      const r = { id: `re_fake_${seq()}`, object: "refund", amount: params.amount, currency: "aud", charge: params.charge, status: "succeeded", metadata: { ...params.metadata } } as unknown as Stripe.Refund;
      refunds.set(r.id, r);
      return r;
    },
    async retrieveRefund(id) { const r = refunds.get(id); if (!r) throw new Error("no such refund"); return r; },
  };
  return {
    gateway, recs, writes, refunds,
    pay: (id: string) => { recs.get(id)!.phase = "paid"; },
    crashNextCreate: () => { crashAfterCreate = true; },
    /** A second paid session for the same order (as if a duplicate had been created and paid). */
    duplicate: (id: string) => { const r = recs.get(id)!; const d = `cs_test_fake_${seq()}`; recs.set(d, { ...r, piId: `pi_fake_${seq()}`, chargeId: `ch_fake_${seq()}`, phase: "paid" }); return d; },
    tamper: (id: string) => { recs.get(id)!.tamper = true; },
  };
}

let fake: ReturnType<typeof fakeStripe>;
const install = () => { fake = fakeStripe(); __setStripeGatewayForTests(fake.gateway); };

async function mkUser() {
  const id = crypto.randomUUID();
  const u = { id, email: `${id}@p2d.example.test`, emailVerified: true };
  await db.user.create({ data: { id, name: "", email: u.email, emailVerified: true } });
  const acc = await db.$transaction((tx) => ensureWallet(tx, u, new Date()));
  return { u, accountId: acc.id };
}
/** An order created while purchases were open (the gate seam); every test then runs with the kill switch closed. */
async function order() {
  const { u, accountId } = await mkUser();
  const out = await createPremiumPassCheckout(u, { purpose: "general" }, { idempotencyKey: key(), gateOpen: () => true, siteUrl: "http://localhost:3000" });
  const o = await db.billingOrder.findUniqueOrThrow({ where: { id: out.orderId } });
  return { u, accountId, orderId: out.orderId, sessionId: o.stripeCheckoutSessionId! };
}
const passes = (orderId: string) => db.premiumPass.count({ where: { orderId } });

let saved: string | undefined;
beforeAll(() => { saved = process.env.MAWICA_NEW_PURCHASES; process.env.MAWICA_NEW_PURCHASES = "closed"; });
afterEach(() => { __setStripeGatewayForTests(null); clearPriceCache(); });
afterAll(async () => {
  if (saved === undefined) delete process.env.MAWICA_NEW_PURCHASES; else process.env.MAWICA_NEW_PURCHASES = saved;
  await db.$disconnect();
});

// ================================================================== WP-J connection budget
describe("P2D connection budget: pool ceilings and session limits per process kind", () => {
  it("deployed processes are clamped to their kind's ceiling (the historical web value 5 becomes 3); local runs keep their setting", () => {
    expect(poolMaxFor(5, { MAWICA_DEPLOY_ENV: "production" })).toBe(3);
    expect(poolMaxFor(undefined, { MAWICA_DEPLOY_ENV: "production" })).toBe(3);
    expect(poolMaxFor(1, { MAWICA_DEPLOY_ENV: "production" })).toBe(1); // smaller is honoured
    expect(poolMaxFor(10, { MAWICA_DEPLOY_ENV: "production", MAWICA_PROCESS_KIND: "job" })).toBe(2);
    expect(poolMaxFor(undefined, { MAWICA_DEPLOY_ENV: "staging", MAWICA_PROCESS_KIND: "ops" })).toBe(2);
    expect(poolMaxFor(undefined, { MAWICA_DEPLOY_ENV: "production", MAWICA_PROCESS_KIND: "worker" })).toBe(1);
    expect(poolMaxFor(undefined, {})).toBe(10);
    expect(poolMaxFor(7, { MAWICA_DEPLOY_ENV: "local" })).toBe(7);
    expect(() => processKind({ MAWICA_PROCESS_KIND: "webb" })).toThrow(/web, job, ops or worker/);
  });

  it("the worst case stays within the role limit of 25 (two web revisions at 3 replicas, one billing job, one operator, the migrator has its own role)", () => {
    const worst = 2 * 3 * POOL_CEILING.web + POOL_CEILING.job + POOL_CEILING.ops;
    expect(worst).toBeLessThanOrEqual(25);
    expect(worst).toBe(22);
  });

  it("every connection carries statement and idle-in-transaction limits never laxer than the role's (30 s / 60 s)", () => {
    for (const kind of ["web", "job", "ops", "worker"]) {
      const o = sessionOptionsFor({ MAWICA_PROCESS_KIND: kind });
      expect(o).toMatch(/^-c timezone=UTC /);
      const st = Number(/statement_timeout=(\d+)/.exec(o)![1]), idle = Number(/idle_in_transaction_session_timeout=(\d+)/.exec(o)![1]);
      expect(st).toBeLessThanOrEqual(30_000);
      expect(idle).toBeLessThanOrEqual(60_000);
      expect(idle).toBeGreaterThan(15_000); // above the longest Stripe call made inside a transaction (15 s write timeout)
    }
  });

  it("the running test connection really has the limits applied", async () => {
    const [r] = await db.$queryRaw<{ st: string; idle: string }[]>`SELECT current_setting('statement_timeout') AS st, current_setting('idle_in_transaction_session_timeout') AS idle`;
    expect(r).toEqual({ st: "15s", idle: "45s" });
  });
});

// ================================================================== WP-R operator authentication
describe("P2D operator authentication: verified Entra evidence, not a typed handle", () => {
  const check = (over: Partial<Parameters<typeof verifyEntraAccessToken>[1]> = {}) => ({ tenantId: TID, audience: AUD, clientIds: [AZURE_CLI_CLIENT_ID], requireMfa: true, now: new Date(), keys: JWKS.keys, ...over });
  const code = (f: () => unknown) => { try { f(); } catch (e) { return (e as OperatorAuthError).code; } return "OK"; };

  it("accepts a valid MFA user token from the Azure CLI and returns its object id and token id", () => {
    expect(verifyEntraAccessToken(jwt(), check())).toMatchObject({ oid: OWNER_OID, tid: TID, uti: "uti-vitest-1" });
    expect(verifyEntraAccessToken(jwt({ iss: `https://login.microsoftonline.com/${TID}/v2.0`, aud: `${AUD}/` }), check()).oid).toBe(OWNER_OID);
  });

  it("refuses forged, foreign, stale, application and non-MFA tokens", () => {
    expect(code(() => verifyEntraAccessToken(jwt({}, other.privateKey), check()))).toBe("TOKEN_SIGNATURE");
    expect(code(() => verifyEntraAccessToken(jwt({}, keys.privateKey, { kid: "unknown" }), check()))).toBe("TOKEN_KEY");
    expect(code(() => verifyEntraAccessToken(jwt({}, keys.privateKey, { alg: "HS256" }), check()))).toBe("TOKEN_ALG");
    expect(code(() => verifyEntraAccessToken(jwt({ tid: "99999999-2222-4333-8444-555555555555" }), check()))).toBe("TOKEN_TENANT");
    expect(code(() => verifyEntraAccessToken(jwt({ iss: "https://evil.example/" }), check()))).toBe("TOKEN_ISSUER");
    expect(code(() => verifyEntraAccessToken(jwt({ aud: "https://management.azure.com/" }), check()))).toBe("TOKEN_AUDIENCE");
    expect(code(() => verifyEntraAccessToken(jwt({ appid: "00000000-0000-4000-8000-000000000000" }), check()))).toBe("TOKEN_CLIENT");
    expect(code(() => verifyEntraAccessToken(jwt({ scp: undefined, idtyp: "app", roles: ["x"] }), check()))).toBe("TOKEN_NOT_USER");
    expect(code(() => verifyEntraAccessToken(jwt({ amr: ["pwd"] }), check()))).toBe("TOKEN_MFA");
    expect(code(() => verifyEntraAccessToken(jwt({ exp: nowS() - 5 }), check()))).toBe("TOKEN_EXPIRED");
    expect(code(() => verifyEntraAccessToken(jwt({ iat: nowS() - 3 * 3600, nbf: nowS() - 3 * 3600 }), check()))).toBe("TOKEN_TOO_OLD");
    expect(code(() => verifyEntraAccessToken("not.a.jwt", check()))).toBe("TOKEN_MALFORMED");
    // tampered payload with the original signature
    const [h, , s] = jwt().split(".");
    const forged = `${h}.${Buffer.from(JSON.stringify({ oid: STRANGER_OID })).toString("base64url")}.${s}`;
    expect(code(() => verifyEntraAccessToken(forged, check()))).toBe("TOKEN_SIGNATURE");
  });

  it("the registry decides who is an operator and with which roles; --operator must match; test keys only with --env test", async () => {
    const now = new Date();
    await expect(authenticateOperator(AUTH_ENV(jwt()), { now, opsEnv: "test" })).resolves.toMatchObject({ handle: "owner", roles: ["OWNER", "FINANCE"], evidence: "entra-token", oid: OWNER_OID, tokenId: "uti-vitest-1" });
    await expect(authenticateOperator(AUTH_ENV(jwt({ oid: STRANGER_OID })), { now, opsEnv: "test" })).rejects.toMatchObject({ code: "NOT_AN_OPERATOR" });
    await expect(authenticateOperator(AUTH_ENV(jwt()), { now, opsEnv: "test", claimedHandle: "finance-1" })).rejects.toMatchObject({ code: "HANDLE_MISMATCH" });
    await expect(authenticateOperator({ ...AUTH_ENV(jwt()), MAWICA_OPERATORS: "" }, { now, opsEnv: "test" })).rejects.toMatchObject({ code: "NO_OPERATORS" });
    await expect(authenticateOperator({ ...AUTH_ENV(""), MAWICA_OPERATOR_TOKEN: undefined }, { now, opsEnv: "test" })).rejects.toMatchObject({ code: "NO_TOKEN" });
    await expect(authenticateOperator(AUTH_ENV(jwt()), { now, opsEnv: "staging" })).rejects.toMatchObject({ code: "TEST_KEYS" });
    // Outside tests the keys come from the tenant's discovery document (injected here); MFA cannot be relaxed there.
    const prod = { ...AUTH_ENV(jwt({ amr: ["pwd"] })), MAWICA_OPERATOR_TEST_JWKS: undefined, MAWICA_OPERATOR_REQUIRE_MFA: "0" };
    await expect(authenticateOperator(prod, { now, opsEnv: "production", fetchJwks: async () => JWKS.keys })).rejects.toMatchObject({ code: "TOKEN_MFA" });
    await expect(authenticateOperator({ ...prod, MAWICA_OPERATOR_TOKEN: jwt() }, { now, opsEnv: "production", fetchJwks: async () => JWKS.keys })).resolves.toMatchObject({ handle: "owner" });
    expect(() => parseOperatorRegistry('[{"oid":"x","handle":"owner","roles":["OWNER"]}]')).toThrow(/malformed/);
    expect(() => parseOperatorRegistry('[{"oid":"' + OWNER_OID + '","handle":"owner","roles":["ADMIN"]}]')).toThrow(/malformed/);
  });

  it("pg-session evidence (prepared): the database principal must be a registered person, never the application role", async () => {
    const env = { MAWICA_OPERATOR_AUTH: "pg-session", MAWICA_OPERATORS: JSON.stringify([{ oid: OWNER_OID, handle: "owner", roles: ["OWNER"], pgPrincipal: "owner@mawica.example" }]) };
    await expect(authenticateOperator(env, { now: new Date(), opsEnv: "production", sessionUser: async () => "mawica_app" })).rejects.toMatchObject({ code: "APP_ROLE" });
    await expect(authenticateOperator(env, { now: new Date(), opsEnv: "production", sessionUser: async () => "someone@else.example" })).rejects.toMatchObject({ code: "NOT_AN_OPERATOR" });
    await expect(authenticateOperator(env, { now: new Date(), opsEnv: "production", sessionUser: async () => "owner@mawica.example" })).resolves.toMatchObject({ handle: "owner", evidence: "pg-session", tokenId: null });
  });

  it("the billing environment comes from P2B (mode.ts, readiness.ts) and the database's own mode row", async () => {
    // Production with a database that is still sandbox (before set-live): every billing command except `billing mode` is refused.
    expect(await billingEnvironment.status("production", { MAWICA_DEPLOY_ENV: "production" })).toMatchObject({ mode: "disabled", reason: "DATABASE_NOT_LIVE" });
    expect(await billingEnvironment.status("test", { MAWICA_DEPLOY_ENV: "qa" })).toMatchObject({ mode: "disabled", reason: "UNKNOWN_DEPLOYMENT" });
    expect(await billingEnvironment.status("production", {})).toMatchObject({ mode: "disabled", reason: "DEPLOYMENT_MISMATCH" });
    expect(await billingEnvironment.status("test", { MAWICA_TEST_BILLING_MODE: "live-simulated", VITEST: "1" })).toMatchObject({ mode: "disabled", reason: "DATABASE_NOT_LIVE" });
    expect(await billingEnvironment.status("test", {})).toMatchObject({ mode: "sandbox", reason: "LOCAL_TEST" });
  });
});

// ================================================================== Release A: missing-webhook recovery
describe("P2D Premium Pass recovery: paid sessions without fulfilment are settled exactly once, with purchases closed", () => {
  it("the kill switch is closed for this whole suite", () => {
    expect(newPurchasesOpen()).toBe(false);
    expect(premiumCheckoutOpen()).toBe(false);
  });

  it("a lost webhook: the paid PENDING order is settled once; repeated and concurrent runs add nothing", async () => {
    install();
    const o = await order();
    fake.pay(o.sessionId); // paid at Stripe; the webhook never arrives
    const plan = await planPaymentRecovery({ accountId: o.accountId });
    expect(plan.items).toEqual([expect.objectContaining({ sessionId: o.sessionId, orderId: o.orderId, action: "SETTLE", problem: null, amountMinor: 299 })]);
    const [a, b] = await Promise.all([executePaymentRecovery(plan.items), executePaymentRecovery(plan.items)]);
    expect([...a.settled, ...b.settled].map((x) => x.outcome).sort()).toEqual(["ALREADY_PAID", "PAID"]);
    expect(await passes(o.orderId)).toBe(1);
    expect((await planPaymentRecovery({ accountId: o.accountId })).items).toEqual([]);
    expect(await reconcilePendingCheckoutOrders({ accountId: o.accountId, now: new Date(Date.now() + 3_600_000) })).toMatchObject({ checked: 0 });
    expect(await passes(o.orderId)).toBe(1);
  });

  it("an unrecorded session (process stopped after Stripe created it): the order closed as NO_SESSION is adopted and settled once", async () => {
    install();
    const { u, accountId } = await mkUser();
    fake.crashNextCreate();
    await expect(createPremiumPassCheckout(u, { purpose: "general" }, { idempotencyKey: key(), gateOpen: () => true, siteUrl: "http://localhost:3000" })).rejects.toThrow(/simulated/);
    const ord = await db.billingOrder.findFirstOrThrow({ where: { accountId } });
    expect(ord.stripeCheckoutSessionId).toBeNull();
    const sid = [...fake.recs.entries()].find(([, r]) => r.params.client_reference_id === ord.id)![0];
    fake.pay(sid);
    await reconcilePendingCheckoutOrders({ accountId, now: new Date(Date.now() + 2 * 3_600_000) }); // closes it: NO_SESSION
    expect(await db.billingOrder.findUniqueOrThrow({ where: { id: ord.id } })).toMatchObject({ status: "EXPIRED", statusReason: "NO_SESSION" });
    const plan = await planPaymentRecovery({ accountId });
    expect(plan.items).toEqual([expect.objectContaining({ sessionId: sid, orderId: ord.id, action: "ADOPT_AND_SETTLE", orderStatus: "EXPIRED" })]);
    const r = await executePaymentRecovery(plan.items);
    expect(r.settled).toEqual([{ orderId: ord.id, outcome: "PAID" }]);
    expect(await db.billingOrder.findUniqueOrThrow({ where: { id: ord.id } })).toMatchObject({ status: "PAID", stripeCheckoutSessionId: sid, statusReason: "PAID_AFTER_EXPIRED" });
    expect(await passes(ord.id)).toBe(1);
    expect(await db.billingPayment.count({ where: { orderId: ord.id } })).toBe(1);
    expect(await executePaymentRecovery(plan.items)).toMatchObject({ settled: [{ orderId: ord.id, outcome: "ALREADY_PAID" }] });
    expect(await passes(ord.id)).toBe(1);
  });

  it("an adoption whose session fails verification is rolled back: nothing is recorded on the order", async () => {
    install();
    const { u, accountId } = await mkUser();
    fake.crashNextCreate();
    await expect(createPremiumPassCheckout(u, { purpose: "general" }, { idempotencyKey: key(), gateOpen: () => true, siteUrl: "http://localhost:3000" })).rejects.toThrow();
    const ord = await db.billingOrder.findFirstOrThrow({ where: { accountId } });
    const sid = [...fake.recs.entries()].find(([, r]) => r.params.client_reference_id === ord.id)![0];
    fake.pay(sid);
    fake.tamper(sid);
    const r = await executePaymentRecovery((await planPaymentRecovery({ accountId })).items);
    expect(r.settled).toEqual([{ orderId: ord.id, outcome: "ORDER_MISMATCH" }]);
    expect(await db.billingOrder.findUniqueOrThrow({ where: { id: ord.id } })).toMatchObject({ stripeCheckoutSessionId: null, status: "PENDING" });
    expect(await passes(ord.id)).toBe(0);
  });

  it("a second paid session for an order is reported (DUPLICATE_PAID_SESSION), never fulfilled: still exactly one pass", async () => {
    install();
    const o = await order();
    fake.pay(o.sessionId);
    const dup = fake.duplicate(o.sessionId);
    const plan = await planPaymentRecovery({ accountId: o.accountId });
    expect(plan.items.find((i) => i.sessionId === dup)).toMatchObject({ action: null, problem: "DUPLICATE_PAID_SESSION", orderId: o.orderId });
    await executePaymentRecovery(plan.items);
    expect(await passes(o.orderId)).toBe(1);
  });

  it("the scheduled reconciliation runs the recovery step with purchases closed", async () => {
    install();
    const o = await order();
    fake.pay(o.sessionId);
    const r = await runBillingReconciliation({ accountId: o.accountId });
    expect(r.steps.paymentRecovery).toMatchObject({ errors: 0, outcomes: { PAID: 1 } });
    expect(await passes(o.orderId)).toBe(1);
  });
});

// ================================================================== Release A: operator billing CLI
describe("P2D operator billing CLI (test environment, purchases closed)", () => {
  const sandboxEnv: BillingEnvironmentPort = { async status() { return { mode: "sandbox", stripe: true, reason: "VITEST" }; } };
  const BASE = { ...process.env, MAWICA_DEPLOY_ENV: "test", MAWICA_NEW_PURCHASES: "closed" } as Record<string, string | undefined>;
  async function ops(args: string[], token: string | null = jwt(), extra: Record<string, string | undefined> = {}) {
    const out: string[] = [], err: string[] = [];
    const env = { ...BASE, ...(token === null ? { MAWICA_OPERATORS: REGISTRY, MAWICA_ENTRA_TENANT_ID: TID, MAWICA_OPERATOR_TEST_JWKS: JSON.stringify(JWKS) } : AUTH_ENV(token)), ...extra };
    const code = await runOps(["--env", "test", ...args], env, { out: (l) => out.push(l), err: (l) => err.push(l), billing: { environment: sandboxEnv } });
    return { code, out: out.join("\n"), err: err.join("\n") };
  }
  const confirmIn = (text: string) => /--confirm (\S+)/.exec(text.split("To execute:").pop()!)![1];
  async function paidOrder() {
    install();
    const o = await order();
    fake.pay(o.sessionId);
    await executePaymentRecovery((await planPaymentRecovery({ accountId: o.accountId })).items);
    expect(await passes(o.orderId)).toBe(1);
    return o;
  }

  it("refuses without operator proof, with a stranger's token, or with a mismatching --operator", async () => {
    expect(await ops(["billing", "refund", "list"], null)).toMatchObject({ code: 2, err: expect.stringContaining("NO_TOKEN") });
    expect(await ops(["billing", "refund", "list"], jwt({ oid: STRANGER_OID }))).toMatchObject({ code: 2, err: expect.stringContaining("NOT_AN_OPERATOR") });
    expect(await ops(["billing", "refund", "list"], jwt({}, other.privateKey))).toMatchObject({ code: 2, err: expect.stringContaining("TOKEN_SIGNATURE") });
    expect(await ops(["--operator", "finance-1", "billing", "refund", "list"])).toMatchObject({ code: 2, err: expect.stringContaining("HANDLE_MISMATCH") });
    expect(await ops(["--operator", "owner", "billing", "refund", "list"])).toMatchObject({ code: 0 });
  });

  it("full voluntary refund: request → approve → submit (OWNER only) → verified completion, each step typed and audited", async () => {
    const o = await paidOrder();
    const args = ["billing", "refund", "request", "--order", o.orderId, "--basis", "VOLUNTARY_14_DAY", "--reason", "customer asked within 14 days"];
    const dry = await ops(args);
    expect(dry.code).toBe(0);
    const c1 = confirmIn(dry.out);
    expect(c1).toBe(`299@order:${o.orderId.replace(/-/g, "").slice(0, 8)}`);
    expect(await db.refundRequest.count({ where: { orderId: o.orderId } })).toBe(0); // dry run changed nothing
    expect(await ops([...args, "--execute", "--confirm", `2990@order:${o.orderId.replace(/-/g, "").slice(0, 8)}`])).toMatchObject({ code: 3 }); // wrong amount
    expect(await ops([...args, "--execute", "--confirm", c1])).toMatchObject({ code: 0 });
    expect(await ops([...args, "--execute", "--confirm", c1])).toMatchObject({ code: 0 }); // re-run: the same refund
    const rf = await db.refundRequest.findFirstOrThrow({ where: { orderId: o.orderId } });
    expect(await db.refundRequest.count({ where: { orderId: o.orderId } })).toBe(1);
    expect(rf).toMatchObject({ status: "REQUESTED", basis: "VOLUNTARY_14_DAY", amountMinor: 299, requestedByType: "STAFF", requestedById: `op:owner:${OWNER_OID}` });

    const ap = ["billing", "refund", "approve", "--refund", rf.id, "--reason", "within policy"];
    const c2 = confirmIn((await ops(ap)).out);
    expect(await ops([...ap, "--execute", "--confirm", c2], jwt({ oid: FIN_OID }))).toMatchObject({ code: 0 }); // FINANCE may approve
    expect(await db.refundRequest.findUniqueOrThrow({ where: { id: rf.id } })).toMatchObject({ status: "APPROVED", decidedByRole: "FINANCE", entitlementDecision: "PASS_WITHDRAWN" });
    expect(await db.premiumPass.findFirstOrThrow({ where: { orderId: o.orderId } })).toMatchObject({ status: "REFUND_PENDING" });

    const sb = ["billing", "refund", "submit", "--refund", rf.id];
    const c3 = confirmIn((await ops(sb)).out);
    expect(await ops([...sb, "--execute", "--confirm", c3], jwt({ oid: FIN_OID }))).toMatchObject({ code: 2, err: expect.stringContaining("OWNER") }); // money leaves: OWNER only
    expect(fake.writes).toHaveLength(0);
    expect(await ops([...sb, "--execute", "--confirm", c3])).toMatchObject({ code: 0 });
    expect(fake.writes).toEqual([{ op: "refund", key: `mawica-refund-${rf.id}` }]);
    expect(await db.refundRequest.findUniqueOrThrow({ where: { id: rf.id } })).toMatchObject({ status: "AWAITING_PROVIDER" });
    expect(await ops([...sb, "--execute", "--confirm", c3])).toMatchObject({ code: 0 }); // repeat: no second Stripe refund
    expect(fake.writes).toHaveLength(1);

    // Completion is fact-driven: the reconcile job's refund sweep re-reads Stripe (no webhook needed), still with purchases closed.
    expect(await sweepRefunds({ accountId: o.accountId, now: new Date(Date.now() + 10 * 60_000) })).toMatchObject({ outcomes: { REFUND_APPLIED: 1 }, errors: 0 });
    expect(await db.refundRequest.findUniqueOrThrow({ where: { id: rf.id } })).toMatchObject({ status: "REFUNDED" });
    expect(await db.premiumPass.findFirstOrThrow({ where: { orderId: o.orderId } })).toMatchObject({ status: "REFUNDED" });

    const show = await ops(["billing", "refund", "show", "--refund", rf.id]);
    expect(show.code).toBe(0);
    expect(show.out).toMatch(/"to": "REFUNDED"/);
    expect(show.out).not.toMatch(/@p2d\.example\.test/);
    const audit = await db.auditLog.findMany({ where: { action: { startsWith: "billing.refund." }, meta: { path: ["refundId"], equals: rf.id } }, orderBy: { id: "asc" } });
    expect(audit.map((a) => a.action)).toEqual(["billing.refund.requested", "billing.refund.requested", "billing.refund.approved", "billing.refund.submitted", "billing.refund.submitted"]);
    expect(audit[2].meta).toMatchObject({ operator: "finance-1", operatorOid: FIN_OID, evidence: "entra-token", tokenId: "uti-vitest-1" });
    expect(JSON.stringify(audit.map((a) => a.meta))).not.toMatch(/@|eyJ/); // no email, no token
  });

  it("exceptional refunds need FINANCE/OWNER approval with evidence; reject and cancel are typed and audited too", async () => {
    const o = await paidOrder();
    const args = ["billing", "refund", "request", "--order", o.orderId, "--basis", "DEFECTIVE_SERVICE", "--amount", "150", "--reason", "card failed to render"];
    const c1 = confirmIn((await ops(args)).out);
    expect(c1).toMatch(/^150@order:/);
    expect(await ops([...args, "--execute", "--confirm", c1])).toMatchObject({ code: 0 });
    const rf = await db.refundRequest.findFirstOrThrow({ where: { orderId: o.orderId } });
    const ap = ["billing", "refund", "approve", "--refund", rf.id, "--reason", "rendering bug"];
    expect(await ops([...ap, "--execute", "--confirm", confirmIn((await ops(ap)).out)])).toMatchObject({ code: 4, err: expect.stringContaining("NOT_AUTHORISED") }); // no evidence
    const rj = ["billing", "refund", "reject", "--refund", rf.id, "--reason", "duplicate request"];
    const c3 = confirmIn((await ops(rj)).out);
    expect(c3).toBe(`reject@refund:${rf.id.replace(/-/g, "").slice(0, 8)}`);
    expect(await ops([...rj, "--execute", "--confirm", c3])).toMatchObject({ code: 0 });
    expect(await db.refundRequest.findUniqueOrThrow({ where: { id: rf.id } })).toMatchObject({ status: "REJECTED" });
    expect(await ops(["billing", "refund", "list", "--status", "REJECTED"])).toMatchObject({ code: 0, out: expect.stringContaining(rf.id) });
    // over the pass price is blocked before anything is written
    expect(await ops(["billing", "refund", "request", "--order", o.orderId, "--basis", "STATUTORY", "--amount", "300", "--reason", "too much"])).toMatchObject({ code: 4 });
  });

  it("missing-webhook recovery from the CLI: dry run lists, typed confirmation names count and total, execution is audited", async () => {
    install();
    const o = await order();
    fake.pay(o.sessionId);
    const scope = ["--account", o.accountId]; // the shared test database holds other suites' rows
    const dry = await ops(["billing", "payments", "recover", ...scope]);
    expect(dry.code).toBe(0);
    const c = confirmIn(dry.out);
    expect(c).toMatch(/^\d+x\d+@recover:[0-9a-f]{8}$/);
    expect(await passes(o.orderId)).toBe(0);
    expect(c).toMatch(/^1x299@recover:/);
    expect(await ops(["billing", "payments", "recover", ...scope, "--execute", "--confirm", "1x1@recover:00000000"])).toMatchObject({ code: 3 });
    const run = await ops(["billing", "payments", "recover", ...scope, "--execute", "--confirm", c]);
    expect(run.code).toBe(0);
    expect(await passes(o.orderId)).toBe(1);
    const a = await db.auditLog.findFirstOrThrow({ where: { action: "billing.payment_recovered", meta: { path: ["orderId"], equals: o.orderId } } });
    expect(a.meta).toMatchObject({ operator: "owner", operatorOid: OWNER_OID, outcome: "PAID" });
  });

  it("disputes list and the finance report are read-only, need operator proof and show no customer data", async () => {
    const o = await paidOrder();
    const pay = await db.billingPayment.findFirstOrThrow({ where: { orderId: o.orderId } });
    await db.$executeRaw`INSERT INTO "BillingDispute" ("accountId","paymentId","stripeDisputeId",status,reason,amount,currency,livemode,"openedAt","updatedAt")
      VALUES (${o.accountId}::uuid, ${pay.id}::uuid, ${`dp_fake_${seq()}`}, 'needs_response', 'fraudulent', 299, 'aud', false, now(), now())`;
    const d = await ops(["billing", "disputes", "list", "--open"]);
    expect(d.code).toBe(0);
    expect(d.out).toContain(pay.id);
    expect(d.out).toContain("needs_response");
    expect(await ops(["billing", "disputes", "list", "--execute", "--confirm", "x@y:z"])).toMatchObject({ code: 2 });
    const f = await ops(["billing", "finance", "report", "--since", "2026-01-01"]);
    expect(f.code).toBe(0);
    expect(f.out).toMatch(/"paidOrdersWithoutPass": \d+/); // a shared test database: other suites leave rows
    expect(f.out).toMatch(/"open": [1-9]/);
    expect(f.out).not.toMatch(/@p2d\.example\.test|cus_fake|ch_fake/);
  });

  it("a manual reconciliation pass runs the job's work under the job lease and is audited", async () => {
    install();
    expect(await ops(["billing", "reconcile", "--execute", "--confirm", "recon"])).toMatchObject({ code: 3 });
    const r = await ops(["billing", "reconcile", "--execute", "--confirm", "reconcile"]);
    expect([0, 4]).toContain(r.code); // 4 only if the shared test database already holds unrelated integrity problems
    expect(r.out).toMatch(/"status": "(SUCCEEDED|FAILED)"/);
    expect(await db.auditLog.count({ where: { action: "billing.reconcile_manual" } })).toBeGreaterThan(0);
  });

  describe("billing mode (P2B set-live, wired with authenticated operator attribution)", () => {
    const calls: { operator: string; reason: string }[] = [];
    const fakeAdmin: ModeAdmin = {
      plan: async () => ({ ok: true, alreadyLive: false, counts: { BillingOrder: 0 } }),
      setLive: async (o) => { calls.push({ operator: o.operator, reason: o.reason }); return { ok: true, alreadyLive: false, counts: { BillingOrder: 0 } }; },
      verifyAccount: async () => true,
      account: () => "acct_fake_live_1",
    };
    async function mode(args: string[], token: string, admin?: ModeAdmin) {
      const out: string[] = [], err: string[] = [];
      const code = await runOps(["--env", "test", "billing", "mode", ...args], { ...BASE, ...AUTH_ENV(token) }, {
        out: (l) => out.push(l), err: (l) => err.push(l), billing: { environment: { async status() { throw new Error("mode commands must not need the billing environment"); } }, ...(admin ? { modeAdmin: admin } : {}) },
      });
      return { code, out: out.join("\n"), err: err.join("\n") };
    }

    it("show is read-only and works before the database is live; set-live needs OWNER", async () => {
      const shown = await mode(["show"], jwt({ oid: FIN_OID }));
      expect(shown.code).toBe(0);
      expect(shown.out).toContain('"code": "NOT_PRODUCTION"'); // the real P2B rules: this is not a production deployment
      expect(await mode(["show", "--execute"], jwt())).toMatchObject({ code: 2 });
      expect(await mode(["set-live", "--reason", "launch day"], jwt({ oid: FIN_OID }), fakeAdmin)).toMatchObject({ code: 2, err: expect.stringContaining("OWNER") });
      const blocked = await mode(["set-live", "--reason", "launch day"], jwt());
      expect(blocked).toMatchObject({ code: 4, out: expect.stringContaining("BLOCKED: NOT_PRODUCTION") });
    });

    it("set-live: dry run names the live account; a wrong confirmation changes nothing; the right one runs once with the authenticated operator", async () => {
      calls.length = 0;
      const dry = await mode(["set-live", "--reason", "launch day"], jwt(), fakeAdmin);
      expect(dry.code).toBe(0);
      expect(confirmIn(dry.out)).toBe("live@acct_fake_live_1");
      expect(await mode(["set-live", "--reason", "launch day", "--execute", "--confirm", "live@acct_other"], jwt(), fakeAdmin)).toMatchObject({ code: 3 });
      expect(calls).toEqual([]);
      const before = await db.auditLog.count({ where: { action: "billing.mode_set_live_operator" } });
      expect(await mode(["set-live", "--reason", "launch day", "--execute", "--confirm", "live@acct_fake_live_1"], jwt(), fakeAdmin)).toMatchObject({ code: 0 });
      expect(calls).toEqual([{ operator: `op:owner:${OWNER_OID}`, reason: "launch day" }]);
      const row = await db.auditLog.findFirstOrThrow({ where: { action: "billing.mode_set_live_operator" }, orderBy: { createdAt: "desc" } });
      expect(await db.auditLog.count({ where: { action: "billing.mode_set_live_operator" } })).toBe(before + 1);
      expect(row.meta).toMatchObject({ operator: "owner", operatorOid: OWNER_OID, evidence: "entra-token", tokenId: "uti-vitest-1", result: "LIVE" });
      // An unverified live account blocks before any confirmation is offered.
      const unverified = await mode(["set-live", "--reason", "launch day"], jwt(), { ...fakeAdmin, verifyAccount: async () => false });
      expect(unverified).toMatchObject({ code: 4, out: expect.stringContaining("ACCOUNT_UNVERIFIED") });
    });
  });

  it("a billing environment that is not verified refuses every billing command", async () => {
    const out: string[] = [], err: string[] = [];
    const code = await runOps(["--env", "test", "billing", "refund", "list"], { ...BASE, ...AUTH_ENV(jwt()) }, {
      out: (l) => out.push(l), err: (l) => err.push(l), billing: { environment: { async status() { return { mode: "disabled", stripe: false, reason: "PRODUCTION_MODE_PENDING_P2B" }; } } },
    });
    expect(code).toBe(2);
    expect(err.join("\n")).toContain("PRODUCTION_MODE_PENDING_P2B");
  });
});

// ================================================================== WP-J / WP-M prepared infrastructure (files only; nothing deployed)
describe("P2D prepared production IaC: billing.json, prod.sh billing modes, ops_override token hand-off", () => {
  type Res = { type: string; name: string; condition?: string; properties: Record<string, unknown> };
  const tpl = JSON.parse(readFileSync("infra/production/billing.json", "utf8")) as { parameters: Record<string, { defaultValue?: unknown }>; variables: Record<string, unknown>; resources: Res[] };

  it("adds resources only; schedules default OFF; every job is pool 2 with its process kind; the Stripe key is a Key Vault reference", () => {
    expect(tpl.parameters.enableSchedules.defaultValue).toBe(false);
    expect(tpl.parameters.operatorRegistry.defaultValue).toBe("[]"); // nobody until the owner sets it
    const jobs = tpl.resources.filter((r) => r.type === "Microsoft.App/jobs");
    expect(jobs.map((j) => j.name)).toEqual(["[variables('jobs')[copyIndex()].name]", "caj-mawica-prd-billing-ops"]);
    expect((tpl.variables.jobs as { name: string }[]).map((j) => j.name)).toEqual(["caj-mawica-prd-billing-reconcile", "caj-mawica-prd-deletion-resume", "caj-mawica-prd-billing-finance"]);
    const base = tpl.variables.baseEnv as { name: string; value?: string; secretRef?: string }[];
    expect(Object.fromEntries(base.map((e) => [e.name, e.value ?? `secret:${e.secretRef}`]))).toMatchObject({ MAWICA_DEPLOY_ENV: "production", DATABASE_POOL_MAX: "2", DATABASE_URL: "secret:database-app-url", STRIPE_SECRET_KEY: "secret:stripe-secret-key" });
    expect(String(tpl.variables.jobEnv)).toContain("'MAWICA_PROCESS_KIND', 'value', 'job'");
    expect(String(tpl.variables.opsEnv)).toContain("'MAWICA_PROCESS_KIND', 'value', 'ops'");
    expect(String(tpl.variables.opsEnv)).toContain("'MAWICA_OPERATORS', 'value', parameters('operatorRegistry')");
    const ops = jobs[1] as Res & { properties: { configuration: Record<string, unknown>; template: { containers: { name: string; command: string[] }[] } } };
    expect(ops.properties.configuration).toMatchObject({ triggerType: "Manual", replicaRetryLimit: 0, manualTriggerConfig: { parallelism: 1, replicaCompletionCount: 1 } });
    expect(ops.properties.template.containers[0]).toMatchObject({ name: "ops", command: ["node_modules/.bin/tsx", "--conditions=react-server", "scripts/ops.mts"] });
    expect(JSON.stringify(tpl)).not.toMatch(/rk_live_|sk_live_|whsec_|@mawica\.com|password/i);
    expect(tpl.resources.filter((r) => r.type.startsWith("Microsoft.Insights/")).length).toBe(13);
    expect(tpl.resources.some((r) => r.type === "Microsoft.App/containerApps" || r.type.startsWith("Microsoft.DBforPostgreSQL"))).toBe(false);
    const conn = tpl.resources.find((r) => r.name === "alert-mawica-prd-db-connections")!;
    expect(JSON.stringify(conn.properties)).toContain('"threshold":20');
  });

  const job = (extraEnv: { name: string; value?: string }[] = []) => JSON.stringify({
    name: "ops", image: `acrmawicaprdtest0.azurecr.io/mawica/jobs@sha256:${"a".repeat(64)}`, command: ["node_modules/.bin/tsx", "--conditions=react-server", "scripts/ops.mts"],
    env: [{ name: "MAWICA_DEPLOY_ENV", value: "production" }, { name: "DATABASE_URL", secretRef: "database-app-url" }, ...extraEnv], resources: { cpu: 0.5, memory: "1Gi" },
  });
  const override = (input: string, token?: string) => spawnSync("python3", ["-I", "infra/production/ops_override.py", "@b64:abc"], { input, encoding: "utf8", env: { ...process.env, OPS_OPERATOR_TOKEN: token ?? "" } });

  it("ops_override.py hands the operator's token to the billing operator job only, never to the general operator job", () => {
    const tok = jwt();
    const ok = override(job([{ name: "MAWICA_OPERATORS", value: "[]" }]), tok);
    expect(ok.status, ok.stderr).toBe(0);
    const env = (JSON.parse(ok.stdout) as { containers: { env: { name: string; value?: string }[] }[] }).containers[0].env;
    expect(env.filter((e) => e.name === "MAWICA_OPERATOR_TOKEN")).toEqual([{ name: "MAWICA_OPERATOR_TOKEN", value: tok }]);
    const general = override(job(), tok);
    expect(general.status).toBe(1);
    expect(general.stderr).toContain("only passed to the billing operator job");
    expect(override(job([{ name: "MAWICA_OPERATORS", value: "[]" }]), "not-a-token").status).toBe(1);
    const none = override(job());
    expect(none.status, none.stderr).toBe(0);
    expect(none.stdout).not.toContain("MAWICA_OPERATOR_TOKEN");
  });

  it("prod.sh: billing modes exist, need APPROVED=yes to deploy, and fetch the operator's own token for the tenant", () => {
    const sh = readFileSync("infra/production/prod.sh", "utf8");
    expect(sh).toContain("billing-what-if|billing-deploy)");
    expect(sh).toContain('[[ "${APPROVED:-}" == yes ]] || { echo "STOP: re-run with APPROVED=yes once the owner has approved the billing operations deployment');
    expect(sh).toContain('az account get-access-token --tenant "$TENANT" --resource');
    expect(sh).toContain('OPS_JOB="caj-mawica-prd-billing-ops"');
    expect(spawnSync("bash", ["-n", "infra/production/prod.sh"]).status).toBe(0);
  });
});
