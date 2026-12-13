import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Staging readiness C-1 / C-2 (owner-approved 3 December 2026): the staging sandbox purchase guard and the test-user allowlist.
// The committed gates stay false; these tests switch the code gates only through a mocked flags module (to prove the local path is
// unchanged and that the staging path does not depend on them), and stand in for Stripe with a mocked price resolver. No network,
// no real key: an obviously fake key of the right shape. Text-only checks.

const gates = vi.hoisted(() => ({ checkout: false, subscriptions: false, premiumPurchases: false, corporate: false, events: false, unlimited: false, livePayments: false }));
vi.mock("@/modules/billing/flags", async (importActual) => {
  const actual = await importActual<typeof import("@/modules/billing/flags")>();
  return { ...actual, PAYMENT_GATES: gates };
});
const stripe = vi.hoisted(() => ({ ids: {} as Record<string, string>, calls: 0, fail: false }));
vi.mock("@/modules/billing/prices", async (importActual) => {
  const actual = await importActual<typeof import("@/modules/billing/prices")>();
  return {
    ...actual,
    resolveCataloguePrice: async (code: string) => {
      stripe.calls++;
      if (stripe.fail) throw new Error("stripe down (contains acct_secretish and cus_123)");
      return { code, priceId: stripe.ids[code] ?? "price_other", productId: "prod_x", lookupKey: "k", amountCents: 1, currency: "aud" };
    },
  };
});
const session = vi.hoisted(() => ({ user: null as null | { id: string; email: string; emailVerified: boolean } }));
vi.mock("@/modules/auth/session", () => ({ getSessionUser: async () => session.user, getRequestUser: async () => session.user }));
vi.mock("@/lib/auth", () => ({ allowedOrigins: ["https://staging.mawica.com"] })); // the staging deployment's own origin
vi.mock("next/server", async (importActual) => ({ ...(await importActual<typeof import("next/server")>()), connection: async () => undefined }));

// Pages are imported here, before any test sets NODE_ENV=production (React picks its JSX runtime when the module loads).
import MembershipPage from "@/app/(site)/account/membership/page";
import { purchasePageOrder } from "@/app/(site)/account/purchase/guard";
import CreatePage from "@/app/(site)/create/page";
import { authorizeBilling } from "@/modules/billing/http";
import { premiumCheckoutOpen, purchaseRuntimeAllowed, sandboxTestClockId, stagingSandboxModeFor, subscriptionCheckoutOpen, TestClockRefusedError } from "@/modules/billing/purchase-gate";
import {
  __resetStagingVerificationForTests, AUTHORITATIVE_SANDBOX_ACCOUNT, SANDBOX_PRICE_FINGERPRINTS, STAGING_ORIGIN, prepareStagingSandbox, stagingAccountVerified,
  stagingOperationsCheck, stagingPurchaseConfig, stagingPurchaseOpen, stagingUserAllowed, verifyStagingAccount, VERIFY_OK_TTL_MS, VERIFY_RETRY_MS,
} from "@/modules/billing/staging-sandbox";

const ROOT = path.resolve(__dirname, "..");
const read = (f: string) => readFileSync(path.join(ROOT, f), "utf8");
const KEY = `rk_test_51UenarLaifZsdpf9${"Z".repeat(80)}`; // fake, shaped like a restricted key of the authoritative sandbox
const OTHER_ACCOUNT_KEY = `rk_test_51AbCdEfGhIjKlMnOp${"Z".repeat(80)}`;
// P2C: both fixtures model an open window, so the purchase kill switch is open; a closed switch is covered in p2c-payment-controls.
const LOCAL = { STRIPE_SECRET_KEY: `rk_test_${"Z".repeat(40)}`, NODE_ENV: "development", MAWICA_NEW_PURCHASES: "open" } as Record<string, string | undefined>;
const STAGING: Record<string, string | undefined> = {
  MAWICA_NEW_PURCHASES: "open",
  NODE_ENV: "production", MAWICA_DEPLOY_ENV: "staging", NEXT_PUBLIC_SITE_URL: STAGING_ORIGIN, BETTER_AUTH_URL: STAGING_ORIGIN, STRIPE_SECRET_KEY: KEY,
  MAWICA_STAGING_SANDBOX_PAYMENTS: "1", MAWICA_STAGING_GATES: "checkout,premiumPurchases,subscriptions", MAWICA_STAGING_PURCHASE_ALLOWLIST: "Tester@Example.test, second@example.test",
};
const TESTER = { id: "7c9e6679-7425-40de-944b-e07fc1f90ae7", email: "tester@example.test", emailVerified: true };
const STRANGER = { id: "8d0f7780-8536-41ef-a55c-f18ad2fa1bf8", email: "customer@example.test", emailVerified: true };
const thrown = async (p: Promise<unknown>) => { try { await p; return null; } catch (e) { return String((e as { digest?: string }).digest ?? e); } };

const ENV_KEYS = ["NODE_ENV", "MAWICA_DEPLOY_ENV", "NEXT_PUBLIC_SITE_URL", "BETTER_AUTH_URL", "STRIPE_SECRET_KEY", "MAWICA_STAGING_SANDBOX_PAYMENTS", "MAWICA_STAGING_GATES", "MAWICA_STAGING_PURCHASE_ALLOWLIST", "MAWICA_ENV", "STRIPE_TEST_CLOCK_ID", "MAWICA_NEW_PURCHASES"];
/** Sets exactly these process variables for one test (unset when absent); restored by vi.unstubAllEnvs. */
function useEnv(env: Record<string, string | undefined>) {
  for (const k of ENV_KEYS) vi.stubEnv(k, env[k]);
}

beforeEach(() => {
  Object.assign(gates, { checkout: false, subscriptions: false, premiumPurchases: false, livePayments: false });
  stripe.ids = { ...SANDBOX_PRICE_FINGERPRINTS }; stripe.calls = 0; stripe.fail = false;
  session.user = null;
  __resetStagingVerificationForTests();
  vi.spyOn(console, "info").mockImplementation(() => {});
});
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe("local sandbox purchasing is unchanged", () => {
  it("the committed gates keep everything closed locally", () => {
    expect(premiumCheckoutOpen(LOCAL)).toBe(false);
    expect(subscriptionCheckoutOpen(LOCAL)).toBe(false);
  });
  it("with the code gates on (the owner's local window), the local runtime guard alone decides, as before", () => {
    Object.assign(gates, { checkout: true, subscriptions: true, premiumPurchases: true });
    expect(premiumCheckoutOpen(LOCAL)).toBe(true);
    expect(subscriptionCheckoutOpen(LOCAL)).toBe(true);
    expect(premiumCheckoutOpen({ ...LOCAL, MAWICA_DEPLOY_ENV: "local" })).toBe(true);
    for (const env of [{ ...LOCAL, NODE_ENV: "production" }, { ...LOCAL, MAWICA_DEPLOY_ENV: "staging" }, { ...LOCAL, MAWICA_DEPLOY_ENV: "production" }, { ...LOCAL, STRIPE_SECRET_KEY: "sk_test_" + "Z".repeat(40) }, { ...LOCAL, STRIPE_SECRET_KEY: "" }]) {
      expect(premiumCheckoutOpen(env)).toBe(false);
      expect(subscriptionCheckoutOpen(env)).toBe(false);
    }
    gates.subscriptions = false;
    expect(subscriptionCheckoutOpen(LOCAL)).toBe(false);
    expect(premiumCheckoutOpen(LOCAL)).toBe(true);
  });
  it("there is no allowlist locally and no Stripe verification call", async () => {
    expect(stagingUserAllowed(null, LOCAL)).toBe(true);
    expect(stagingUserAllowed({ email: "anyone@example.test", emailVerified: false }, LOCAL)).toBe(true);
    await prepareStagingSandbox(LOCAL);
    expect(stripe.calls).toBe(0);
  });
  it("the local runtime guard itself is unchanged", () => {
    expect(purchaseRuntimeAllowed(LOCAL)).toBe(true);
    expect(purchaseRuntimeAllowed(STAGING)).toBe(false); // staging can never use the local path
  });
});

describe("C-1 staging: every condition is required", () => {
  it("opens only when all eight hold, after verification", async () => {
    expect(stagingPurchaseConfig(STAGING)).toMatchObject({ ok: true });
    expect(premiumCheckoutOpen(STAGING)).toBe(false); // conditions 1–4 and 6–8 hold, but the account is not verified yet
    await prepareStagingSandbox(STAGING);
    expect(stagingAccountVerified(STAGING)).toBe(true);
    expect(premiumCheckoutOpen(STAGING)).toBe(true);
    expect(subscriptionCheckoutOpen(STAGING)).toBe(true);
  });

  it("does not depend on the committed code gates, and they cannot open it either", async () => {
    await verifyStagingAccount(STAGING);
    expect(Object.values(gates).every((v) => v === false)).toBe(true);
    expect(premiumCheckoutOpen(STAGING)).toBe(true);
    Object.assign(gates, { checkout: true, subscriptions: true, premiumPurchases: true });
    expect(premiumCheckoutOpen({ ...STAGING, MAWICA_STAGING_SANDBOX_PAYMENTS: "0" })).toBe(false);
  });

  const cases: [string, Record<string, string | undefined>, string][] = [
    ["explicit staging identity", { MAWICA_DEPLOY_ENV: undefined }, "NOT_STAGING"],
    ["staging identity spelled differently", { MAWICA_DEPLOY_ENV: "Staging" }, "NOT_STAGING"],
    ["production identity", { MAWICA_DEPLOY_ENV: "production" }, "NOT_STAGING"],
    ["approved hostname (site URL)", { NEXT_PUBLIC_SITE_URL: "https://mawica.com" }, "HOST"],
    ["approved hostname (auth URL)", { BETTER_AUTH_URL: "https://ca-mawica-stg.example.azurecontainerapps.io" }, "HOST"],
    ["approved hostname (trailing path)", { NEXT_PUBLIC_SITE_URL: `${STAGING_ORIGIN}/` }, "HOST"],
    ["http instead of https", { NEXT_PUBLIC_SITE_URL: "http://staging.mawica.com", BETTER_AUTH_URL: "http://staging.mawica.com" }, "HOST"],
    ["restricted sandbox key (missing)", { STRIPE_SECRET_KEY: undefined }, "KEY"],
    ["restricted sandbox key (full-access)", { STRIPE_SECRET_KEY: `sk_test_51UenarLaifZsdpf9${"Z".repeat(80)}` }, "KEY"],
    ["restricted sandbox key (live)", { STRIPE_SECRET_KEY: `rk_live_51UenarLaifZsdpf9${"Z".repeat(80)}` }, "KEY"],
    ["authoritative account", { STRIPE_SECRET_KEY: OTHER_ACCOUNT_KEY }, "ACCOUNT"],
    ["no test-only switch (MAWICA_ENV)", { MAWICA_ENV: "local" }, "TEST_ONLY_SWITCH"],
    ["no test-only switch (test clock)", { STRIPE_TEST_CLOCK_ID: "clock_1AbCdEfGhIjK" }, "TEST_ONLY_SWITCH"],
    ["purchase switch (absent)", { MAWICA_STAGING_SANDBOX_PAYMENTS: undefined }, "SWITCH_OFF"],
    ["purchase switch (off)", { MAWICA_STAGING_SANDBOX_PAYMENTS: "0" }, "SWITCH_OFF"],
    ["purchase switch (malformed)", { MAWICA_STAGING_SANDBOX_PAYMENTS: "true" }, "SWITCH_MALFORMED"],
    ["purchase switch (padded)", { MAWICA_STAGING_SANDBOX_PAYMENTS: " 1" }, "SWITCH_MALFORMED"],
    ["gates (none)", { MAWICA_STAGING_GATES: undefined }, "GATES"],
    ["gates (unknown gate refuses the whole list)", { MAWICA_STAGING_GATES: "checkout,premiumPurchases,livePayments" }, "GATES"],
    ["gates (not openable)", { MAWICA_STAGING_GATES: "checkout,unlimited" }, "GATES"],
    ["allowlist (missing)", { MAWICA_STAGING_PURCHASE_ALLOWLIST: undefined }, "ALLOWLIST"],
    ["allowlist (malformed entry)", { MAWICA_STAGING_PURCHASE_ALLOWLIST: "tester@example.test,not-an-address" }, "ALLOWLIST"],
    ["allowlist (blank)", { MAWICA_STAGING_PURCHASE_ALLOWLIST: " , " }, "ALLOWLIST"],
  ];
  for (const [what, change, reason] of cases) {
    it(`fails closed without: ${what}`, async () => {
      await verifyStagingAccount(STAGING); // even with a fresh verification for the real configuration
      const env = { ...STAGING, ...change };
      for (const [k, v] of Object.entries(change)) if (v === undefined) delete env[k];
      expect(stagingPurchaseConfig(env)).toEqual({ ok: false, reason });
      expect(premiumCheckoutOpen(env)).toBe(false);
      expect(subscriptionCheckoutOpen(env)).toBe(false);
    });
  }

  it("live payments are permanently refused in staging mode", async () => {
    await verifyStagingAccount(STAGING);
    gates.livePayments = true;
    expect(stagingOperationsCheck(STAGING)).toEqual({ ok: false, reason: "LIVE_PAYMENTS" });
    expect(premiumCheckoutOpen(STAGING)).toBe(false);
    expect(read("src/modules/billing/flags.ts")).toMatch(/livePayments:\s*false/); // and the committed value is false
  });

  it("opens only the listed gates", async () => {
    await verifyStagingAccount(STAGING);
    const premiumOnly = { ...STAGING, MAWICA_STAGING_GATES: "checkout,premiumPurchases" };
    expect(premiumCheckoutOpen(premiumOnly)).toBe(true);
    expect(subscriptionCheckoutOpen(premiumOnly)).toBe(false);
    const subsOnly = { ...STAGING, MAWICA_STAGING_GATES: " subscriptions , checkout " };
    expect(premiumCheckoutOpen(subsOnly)).toBe(false);
    expect(subscriptionCheckoutOpen(subsOnly)).toBe(true);
    expect(stagingPurchaseOpen(["checkout"], { ...STAGING, MAWICA_STAGING_GATES: "premiumPurchases" })).toBe(false);
  });

  it("the test clock can never be used in staging", () => {
    expect(() => sandboxTestClockId({ ...STAGING, STRIPE_TEST_CLOCK_ID: "clock_1AbCdEfGhIjK" })).toThrow(TestClockRefusedError);
    expect(sandboxTestClockId(STAGING)).toBeNull();
  });
});

describe("C-1 authoritative Stripe account verification", () => {
  it("passes only when the key sees exactly the E2A sandbox prices; caches success for 6 h", async () => {
    const t = Date.now();
    expect(await verifyStagingAccount(STAGING, t)).toBe(true);
    expect(stripe.calls).toBe(3);
    expect(await verifyStagingAccount(STAGING, t + VERIFY_OK_TTL_MS - 1)).toBe(true);
    expect(stripe.calls).toBe(3);
    expect(stagingAccountVerified(STAGING, t + VERIFY_OK_TTL_MS + 1)).toBe(false); // expired: the sync gate closes until re-verified
    expect(await verifyStagingAccount(STAGING, t + VERIFY_OK_TTL_MS + 1)).toBe(true);
    expect(stripe.calls).toBe(6);
  });

  it("fails closed on a different account's prices, a missing price or a Stripe error; retries only after 5 minutes", async () => {
    const t = Date.now();
    stripe.ids = { ...SANDBOX_PRICE_FINGERPRINTS, plus_year: "price_1OtherAccount0000000000" };
    expect(await verifyStagingAccount(STAGING, t)).toBe(false);
    expect(premiumCheckoutOpen(STAGING)).toBe(false);
    stripe.ids = { ...SANDBOX_PRICE_FINGERPRINTS };
    expect(await verifyStagingAccount(STAGING, t + VERIFY_RETRY_MS - 1)).toBe(false); // cached failure: no Stripe call
    expect(stripe.calls).toBe(3);
    expect(await verifyStagingAccount(STAGING, t + VERIFY_RETRY_MS + 1)).toBe(true);
    __resetStagingVerificationForTests();
    stripe.fail = true;
    const log = vi.spyOn(console, "info").mockImplementation(() => {});
    expect(await verifyStagingAccount(STAGING)).toBe(false);
    expect(log.mock.calls.at(-1)?.join(" ")).toBe('{"event":"staging_sandbox_verification","ok":false}'); // no error text, ids or keys
  });

  it("a changed key needs a new verification", async () => {
    await verifyStagingAccount(STAGING);
    const rotated = { ...STAGING, STRIPE_SECRET_KEY: `rk_test_51UenarLaifZsdpf9${"Y".repeat(80)}` };
    expect(stagingAccountVerified(rotated)).toBe(false);
    expect(premiumCheckoutOpen(rotated)).toBe(false);
  });

  it("never calls Stripe outside staging or when the staging conditions do not hold", async () => {
    expect(await verifyStagingAccount(LOCAL)).toBe(false);
    expect(await verifyStagingAccount({ ...STAGING, STRIPE_SECRET_KEY: OTHER_ACCOUNT_KEY })).toBe(false);
    await prepareStagingSandbox({ ...STAGING, MAWICA_STAGING_SANDBOX_PAYMENTS: "0" });
    expect(stripe.calls).toBe(0);
  });

  it("concurrent requests share one verification", async () => {
    const r = await Promise.all([verifyStagingAccount(STAGING), verifyStagingAccount(STAGING), prepareStagingSandbox(STAGING)]);
    expect(r.slice(0, 2)).toEqual([true, true]);
    expect(stripe.calls).toBe(3);
  });

  it("the fingerprints and account are the E2A-provisioned ones, and agree with the sandbox tooling", () => {
    const report = read("STRIPE-E2A-CATALOGUE-PROVISIONING-REPORT.md");
    for (const id of Object.values(SANDBOX_PRICE_FINGERPRINTS)) expect(report).toContain(id);
    expect(read("scripts/stripe-sandbox.mts")).toContain(AUTHORITATIVE_SANDBOX_ACCOUNT);
    expect(read("src/modules/billing/prices.ts")).not.toMatch(/price_1/); // never used to charge: prices resolve by lookup key
  });
});

describe("C-2 approved test-user allowlist", () => {
  it("only email-verified addresses on the list, case-insensitively; everyone else and anonymous visitors are refused", () => {
    expect(stagingUserAllowed(TESTER, STAGING)).toBe(true);
    expect(stagingUserAllowed({ ...TESTER, email: "  TESTER@example.TEST " }, STAGING)).toBe(true);
    expect(stagingUserAllowed({ ...TESTER, emailVerified: false }, STAGING)).toBe(false);
    expect(stagingUserAllowed(STRANGER, STAGING)).toBe(false);
    expect(stagingUserAllowed({ ...TESTER, email: "tester@example.test.evil.test" }, STAGING)).toBe(false);
    expect(stagingUserAllowed(null, STAGING)).toBe(false);
  });
  it("a missing or invalid allowlist, or any other refused condition, refuses everyone in staging", () => {
    expect(stagingUserAllowed(TESTER, { ...STAGING, MAWICA_STAGING_PURCHASE_ALLOWLIST: "" })).toBe(false);
    expect(stagingUserAllowed(TESTER, { ...STAGING, MAWICA_STAGING_SANDBOX_PAYMENTS: "0" })).toBe(false);
    expect(stagingUserAllowed(TESTER, { ...STAGING, STRIPE_SECRET_KEY: OTHER_ACCOUNT_KEY })).toBe(false);
  });
});

describe("billing routes: no bypass through request headers", () => {
  const FORGED = {
    origin: STAGING_ORIGIN, host: "staging.mawica.com", "x-forwarded-host": "staging.mawica.com", "x-forwarded-proto": "https", "x-original-host": "staging.mawica.com",
    "x-mawica-deploy-env": "staging", "x-mawica-staging-sandbox-payments": "1", "x-mawica-staging-gates": "checkout,premiumPurchases,subscriptions",
    "x-mawica-user-email": TESTER.email, "x-user-email": TESTER.email, "x-ms-client-principal-name": TESTER.email, cookie: "mawica_staging=1",
  };
  const req = (headers: Record<string, string> = FORGED) => new Request(`${STAGING_ORIGIN}/api/billing/checkout/premium-pass`, { method: "POST", headers });
  const guard = (h?: Record<string, string>) => authorizeBilling(req(h), { mutating: true, bucket: "staging-test", limit: 1000 });
  const status = async (h?: Record<string, string>) => { const r = await guard(h); return "response" in r ? r.response.status : 200; };

  it("locally, with the gates closed, forged staging headers still get 404", async () => {
    useEnv({ ...LOCAL, NEXT_PUBLIC_SITE_URL: "http://localhost:3000" });
    session.user = TESTER;
    expect(await status()).toBe(404);
    expect(stripe.calls).toBe(0);
  });

  it("in staging with the switch off, forged headers get 404 and Stripe is never called", async () => {
    useEnv({ ...STAGING, MAWICA_STAGING_SANDBOX_PAYMENTS: "0" });
    session.user = TESTER;
    expect(await status()).toBe(404);
    expect(stripe.calls).toBe(0);
  });

  it("in staging with every condition, a signed-in user NOT on the allowlist gets 404, whatever the headers claim", async () => {
    useEnv(STAGING);
    session.user = STRANGER;
    expect(await status()).toBe(404);
    session.user = { ...TESTER, emailVerified: false };
    expect(await status()).toBe(404);
    session.user = null;
    expect(await status()).toBe(401);
  });

  it("in staging with every condition, an allowlisted verified test user passes (the user comes only from the session)", async () => {
    useEnv(STAGING);
    session.user = TESTER;
    const r = await guard({ origin: STAGING_ORIGIN });
    expect(r).toEqual({ user: TESTER });
    expect(await status({ origin: "https://evil.example" })).toBe(403); // Origin still refuses a cross-site mutation
  });

  it("a wrong verification result closes the routes even for an allowlisted user", async () => {
    useEnv(STAGING);
    stripe.ids = { ...SANDBOX_PRICE_FINGERPRINTS, premium_card: "price_1Other" };
    session.user = TESTER;
    expect(await status()).toBe(404);
  });

  it("the guard reads no header but Origin, and the staging module reads no request data at all", () => {
    const staging = read("src/modules/billing/staging-sandbox.ts").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, ""); // code only
    expect(staging).not.toMatch(/headers\(|\.headers|cookies\(|Request|x-forwarded|searchParams/i);
    const http = read("src/modules/billing/http.ts");
    expect(http.match(/request\.headers/g)).toHaveLength(1); // isAllowedOrigin(request.headers, …): a refusal, never a permission
    expect(http).toMatch(/if \(!stagingUserAllowed\(user\)\) return \{ response: notFound\(\) \};/);
  });
});

describe("billing pages in staging", () => {
  it("membership and purchase return pages: 404 for non-allowlisted users, sign-in for anonymous, open for the test user", async () => {
    useEnv(STAGING);
    const params = (o: Record<string, string>) => Promise.resolve(o);
    const ORDER = "3f2b8c1e-4d5a-4b6c-8d7e-9f0a1b2c3d4e";
    session.user = STRANGER;
    expect(await thrown(MembershipPage({ searchParams: params({}) }))).toMatch(/404/);
    expect(await thrown(purchasePageOrder(params({ order: ORDER }), "success"))).toMatch(/404/);
    session.user = null;
    expect(await thrown(MembershipPage({ searchParams: params({}) }))).toMatch(/sign-in/);
    session.user = TESTER;
    expect(await thrown(MembershipPage({ searchParams: params({}) }))).toBeNull();
    expect(await purchasePageOrder(params({ order: ORDER }), "success")).toBe(ORDER);
    useEnv({ ...STAGING, MAWICA_STAGING_SANDBOX_PAYMENTS: "0" });
    expect(await thrown(MembershipPage({ searchParams: params({}) }))).toMatch(/404/);
  });

  it("the create page decides per request in staging and offers purchases only to the test user", async () => {
    type El = { type: unknown; props: { purchaseEnabled?: boolean; children?: El; fallback?: El } };
    useEnv(LOCAL);
    expect((CreatePage() as unknown as El).props.purchaseEnabled).toBe(false); // prerendered form, committed gates closed
    useEnv(STAGING);
    const shell = CreatePage() as unknown as El;
    expect(shell.props.fallback!.props.purchaseEnabled).toBe(false);
    const dynamic = shell.props.children!;
    // The tester gets [banner, wizard] (staging sandbox payment mode); everyone else gets the wizard alone.
    const page = async () => (await (dynamic.type as () => Promise<El>)()) as unknown as { props: { purchaseEnabled?: boolean; children?: unknown } };
    const wizardOf = (el: Awaited<ReturnType<typeof page>>) => (Array.isArray(el.props.children) ? (el.props.children[1] as El) : (el as unknown as El));
    const render = async () => wizardOf(await page()).props.purchaseEnabled;
    const banner = async () => Array.isArray((await page()).props.children);
    session.user = TESTER;
    expect(await render()).toBe(true);
    expect(await banner()).toBe(true);
    session.user = STRANGER;
    expect(await render()).toBe(false);
    expect(await banner()).toBe(false);
    session.user = null;
    expect(await render()).toBe(false);
    expect(await banner()).toBe(false);
  });

  it("the wallet and account pages combine the gate with the allowlist", () => {
    expect(read("src/app/(site)/account/wallet/page.tsx")).toContain("const purchaseEnabled = premiumCheckoutOpen() && stagingUserAllowed(user);");
    expect(read("src/app/(site)/account/page.tsx")).toContain("const membership = subscriptionManagementOpen() && stagingUserAllowed(user);");
  });
});

describe("staging sandbox payment mode banner (owner request, 3 December 2026)", () => {
  it("shows only in staging, with the window open and verified, to an allowlisted verified user", async () => {
    expect(stagingSandboxModeFor(TESTER, STAGING)).toBe(false); // not verified yet: nothing shown
    await verifyStagingAccount(STAGING);
    expect(stagingSandboxModeFor(TESTER, STAGING)).toBe(true);
    expect(stagingSandboxModeFor(STRANGER, STAGING)).toBe(false);
    expect(stagingSandboxModeFor({ ...TESTER, emailVerified: false }, STAGING)).toBe(false);
    expect(stagingSandboxModeFor(null, STAGING)).toBe(false);
  });

  it("never shows locally, in production, with the switch off, or with live payments on", async () => {
    await verifyStagingAccount(STAGING);
    expect(stagingSandboxModeFor(TESTER, { ...LOCAL })).toBe(false);
    Object.assign(gates, { checkout: true, subscriptions: true, premiumPurchases: true });
    expect(stagingSandboxModeFor(TESTER, { ...LOCAL })).toBe(false); // local purchasing open: still no banner
    expect(stagingSandboxModeFor(TESTER, { ...STAGING, MAWICA_DEPLOY_ENV: "production" })).toBe(false);
    expect(stagingSandboxModeFor(TESTER, { ...STAGING, MAWICA_DEPLOY_ENV: undefined })).toBe(false);
    expect(stagingSandboxModeFor(TESTER, { ...STAGING, MAWICA_STAGING_SANDBOX_PAYMENTS: "0" })).toBe(false);
    expect(stagingSandboxModeFor(TESTER, { ...STAGING, MAWICA_STAGING_GATES: "" })).toBe(false);
    Object.assign(gates, { livePayments: true });
    expect(stagingSandboxModeFor(TESTER, STAGING)).toBe(false);
  });

  it("the banner and test cards live in one display-only component, rendered only behind stagingSandboxModeFor", () => {
    const banner = read("src/components/billing/SandboxModeBanner.tsx");
    expect(banner).toContain("Sandbox Mode — No real money will be charged.");
    expect(banner).not.toMatch(/"use client"|fetch\(|onClick|href=/);
    const users = ["src/app/(site)/account/wallet/page.tsx", "src/app/(site)/account/membership/page.tsx", "src/app/(site)/create/page.tsx"];
    for (const f of users) expect(read(f), f).toMatch(/stagingSandboxModeFor\(user\)/);
    expect(read("src/app/(site)/account/wallet/page.tsx")).toContain("{sandbox && <div className=\"mt-6\"><SandboxModeBanner /></div>}");
    expect(read("src/app/(site)/account/membership/page.tsx")).toContain("{stagingSandboxModeFor(user) && <div className=\"mt-6\"><SandboxModeBanner /></div>}");
    expect(read("src/app/(site)/create/page.tsx")).toContain("if (!stagingSandboxModeFor(user)) return wizard;");
    // The test card numbers appear nowhere else in the application.
    const walk = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]);
    const hits = walk(path.join(ROOT, "src")).filter((f) => /\.(ts|tsx)$/.test(f) && /4242 4242 4242 4242|4000 0027 6000 3184/.test(readFileSync(f, "utf8")));
    expect(hits.map((f) => path.relative(ROOT, f))).toEqual(["src/components/billing/SandboxModeBanner.tsx"]);
  });

  it("the wallet links to Plus only with the same gates as the membership page", () => {
    expect(read("src/app/(site)/account/wallet/page.tsx")).toContain("const plusAvailable = subscriptionCheckoutOpen() && stagingUserAllowed(user);");
    expect(read("src/components/wallet/WalletView.tsx")).toMatch(/plusAvailable = false/);
  });
});

describe("gated billing pages are never prerendered (3 December 2026: build-time 404 cached on staging)", () => {
  // A page that decides notFound() from the gates before any request-time API is prerendered at build time (gates closed) and served
  // as a cached 404 for a year, even after the staging window opens. Each must wait for the request first.
  const files = ["src/app/(site)/account/membership/page.tsx", "src/app/(site)/account/purchase/guard.ts", "src/app/(site)/create/page.tsx", "src/modules/billing/http.ts"];
  it.each(files)("%s awaits connection() before the staging gate", (f) => {
    const src = read(f);
    expect(src).toContain('import { connection } from "next/server"');
    expect(src.indexOf("await connection()")).toBeGreaterThan(-1);
    expect(src.indexOf("await connection()")).toBeLessThan(src.indexOf("await prepareStagingSandbox()"));
  });
});
