import { spawnSync } from "node:child_process";
import path from "node:path";
import Stripe from "stripe";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CATALOGUE } from "@/modules/billing/catalogue";
import { resolveStripeApiConfig } from "@/modules/billing/config";
import {
  classifyKeyForm,
  classifyStripeError,
  createPreflightStripe,
  EXIT_FAIL,
  EXIT_PASS,
  EXIT_UNKNOWN,
  EXIT_USAGE,
  LIVE_ACCOUNT_ENV,
  LIVE_PRICES_ENV,
  parsePreflightArgs,
  parsePriceIds,
  PREFLIGHT_API_VERSION,
  PREFLIGHT_PRODUCT_CODES,
  PREFLIGHT_STRIPE_PRODUCTS,
  readerFromStripe,
  runPreflight,
  safeRequirementNames,
  scrubSecrets,
  type CheckResult,
} from "@/modules/billing/preflight";
import { E2B_CHECKOUT_PRODUCTS } from "@/modules/billing/prices";
import * as readiness from "@/modules/billing/readiness";
import { STRIPE_API_VERSION } from "@/lib/stripe";

/*
 * Every Stripe response here comes from an in-memory fake behind the real SDK's fetch HTTP client: no network, no real key.
 * The fake keys are recognisable and assembled at runtime (so the secret scanner never sees a key-shaped literal in this file).
 */
const FAKE_LIVE_KEY = ["rk", "live", "PreflightFakeKey" + "Zq7Xw9".repeat(6)].join("_");
const FAKE_SK_LIVE = ["sk", "live", "PreflightFakeFull" + "Zq7Xw9".repeat(6)].join("_");
const FAKE_RK_TEST = ["rk", "test", "PreflightFakeTest" + "Zq7Xw9".repeat(6)].join("_");
const FAKE_PK_LIVE = ["pk", "live", "PreflightFakePub" + "Zq7Xw9".repeat(6)].join("_");
const KEY_TAIL = "Zq7Xw9Zq7Xw9"; // any fragment of the fake keys
const ACCOUNT = "acct_1LiveMawicaAcct0001";
const PRICE_IDS = { premium_card: "price_1PremiumLive0001", plus_month: "price_1PlusMonthLive01", plus_year: "price_1PlusYearLive001" } as const;
const PREMIUM_ONLY_ENV = { [LIVE_ACCOUNT_ENV]: ACCOUNT, [LIVE_PRICES_ENV]: `premium_card=${PRICE_IDS.premium_card}` };
const ALL_ENV = { [LIVE_ACCOUNT_ENV]: ACCOUNT, [LIVE_PRICES_ENV]: Object.entries(PRICE_IDS).map(([c, id]) => `${c}=${id}`).join(",") };

type Json = Record<string, unknown>;
type Call = { method: string; path: string; query: URLSearchParams };

function livePrice(code: keyof typeof PRICE_IDS): Json {
  const e = CATALOGUE.find((x) => x.code === code)!;
  return {
    id: PRICE_IDS[code], object: "price", active: true, livemode: true, currency: "aud", unit_amount: e.amountCents, unit_amount_decimal: String(e.amountCents),
    billing_scheme: "per_unit", type: e.kind === "one_time" ? "one_time" : "recurring",
    recurring: e.interval ? { interval: e.interval, interval_count: 1, usage_type: "licensed" } : null,
    lookup_key: e.lookupKey, product: PREFLIGHT_STRIPE_PRODUCTS[code], metadata: { mawica_catalogue_code: code },
  };
}

type World = {
  account: Json;
  prices: Record<string, Json>;
  products: Record<string, Json>;
  listItem: Json;
  /** path prefix → failure */
  fail: Record<string, "deny" | "unauth" | "network" | "timeout" | "notfound" | "ratelimit">;
};

function defaultWorld(): World {
  return {
    account: {
      id: ACCOUNT, object: "account", country: "AU", default_currency: "aud", charges_enabled: true, payouts_enabled: true,
      capabilities: { card_payments: "active", transfers: "active" },
      requirements: { currently_due: [], past_due: [], eventually_due: [], disabled_reason: null },
    },
    prices: Object.fromEntries((Object.keys(PRICE_IDS) as (keyof typeof PRICE_IDS)[]).map((c) => [PRICE_IDS[c], livePrice(c)])),
    products: {
      mawica_premium_pass: { id: "mawica_premium_pass", object: "product", active: true, livemode: true },
      mawica_plus: { id: "mawica_plus", object: "product", active: true, livemode: true },
    },
    listItem: { id: "obj_1", livemode: true },
    fail: {},
  };
}

const jsonResponse = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "request-id": "req_fake" } });

function fakeFetch(world: World, calls: Call[]) {
  return async (url: string | URL, init?: RequestInit): Promise<Response> => {
    const u = new URL(String(url));
    const method = (init?.method ?? "GET").toUpperCase();
    calls.push({ method, path: u.pathname, query: u.searchParams });
    if (method !== "GET") return jsonResponse(500, { error: { type: "api_error", message: "fake: non-GET refused" } });
    const failure = Object.entries(world.fail).find(([prefix]) => u.pathname.startsWith(prefix))?.[1];
    // Worst case: Stripe's real 403/401 messages quote part of the key. The fake quotes ALL of it, to prove it is never echoed.
    if (failure === "deny") return jsonResponse(403, { error: { type: "invalid_request_error", message: `The provided key '${FAKE_LIVE_KEY}' does not have the required permissions for this endpoint. Having the 'rak_fake_resource_read' permission would allow this request.` } });
    if (failure === "unauth") return jsonResponse(401, { error: { type: "invalid_request_error", message: `Invalid API Key provided: ${FAKE_LIVE_KEY}` } });
    if (failure === "notfound") return jsonResponse(404, { error: { type: "invalid_request_error", code: "resource_missing", message: "No such object" } });
    if (failure === "ratelimit") return jsonResponse(429, { error: { type: "rate_limit_error", message: "slow down" } });
    if (failure === "network") throw new TypeError(`fetch failed ${FAKE_LIVE_KEY}`);
    if (failure === "timeout") {
      return new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }))));
    }
    const p = u.pathname;
    if (p === "/v1/account") return jsonResponse(200, world.account);
    if (p === "/v1/prices") {
      const keys = [...u.searchParams.entries()].filter(([k]) => k.startsWith("lookup_keys")).map(([, v]) => v);
      return jsonResponse(200, { object: "list", has_more: false, url: p, data: Object.values(world.prices).filter((x) => keys.includes(String(x.lookup_key))) });
    }
    const price = /^\/v1\/prices\/([^/]+)$/.exec(p);
    if (price) return world.prices[price[1]] ? jsonResponse(200, world.prices[price[1]]) : jsonResponse(404, { error: { type: "invalid_request_error", message: "No such price" } });
    const product = /^\/v1\/products\/([^/]+)$/.exec(p);
    if (product) return world.products[product[1]] ? jsonResponse(200, world.products[product[1]]) : jsonResponse(404, { error: { type: "invalid_request_error", message: "No such product" } });
    return jsonResponse(200, { object: "list", has_more: false, url: p, data: [world.listItem] });
  };
}

type RunOpts = { world?: World; env?: Record<string, string | undefined>; key?: string; timeoutMs?: number };
async function run(argv: string[], opts: RunOpts = {}) {
  const world = opts.world ?? defaultWorld();
  const calls: Call[] = [];
  const out: string[] = [];
  const err: string[] = [];
  let prompted = 0;
  const code = await runPreflight({
    argv,
    env: opts.env ?? PREMIUM_ONLY_ENV,
    promptKey: async () => { prompted++; return opts.key ?? FAKE_LIVE_KEY; },
    makeReader: (k) => readerFromStripe(createPreflightStripe(k, { httpClient: Stripe.createFetchHttpClient(fakeFetch(world, calls) as typeof fetch), timeoutMs: opts.timeoutMs ?? 2_000 })),
    out: (s) => out.push(s),
    err: (s) => err.push(s),
  });
  const stdout = out.join("\n");
  const stderr = err.join("\n");
  let checks: CheckResult[] = [];
  if (argv.includes("--json") && stdout) checks = (JSON.parse(stdout) as { checks: CheckResult[] }).checks;
  const check = (c: string) => checks.find((x) => x.code === c);
  return { code, stdout, stderr, calls, checks, check, prompted };
}
const PREMIUM = ["--production-key", "--json"];
const BOTH = ["--production-key", "--products", "premium,subscriptions", "--json"];

// Every console line the process emits during a test is captured, so the key's absence can be asserted for all of them.
let consoleLines: string[] = [];
beforeEach(() => {
  consoleLines = [];
  for (const m of ["log", "info", "warn", "error", "debug"] as const) vi.spyOn(console, m).mockImplementation((...a: unknown[]) => { consoleLines.push(a.map(String).join(" ")); });
});
afterEach(() => vi.restoreAllMocks());

function expectNoKey(...texts: string[]) {
  for (const t of [...texts, ...consoleLines]) {
    for (const k of [FAKE_LIVE_KEY, FAKE_SK_LIVE, FAKE_RK_TEST, FAKE_PK_LIVE]) expect(t).not.toContain(k);
    expect(t).not.toContain(KEY_TAIL);
    expect(t).not.toMatch(/(sk|rk|pk)_(live|test)_[A-Za-z0-9]/);
  }
}
const allGet = (calls: Call[]) => calls.every((c) => c.method === "GET");

describe("constants are pinned to the app's own", () => {
  it("API version, env names, product codes, Stripe products", () => {
    expect(PREFLIGHT_API_VERSION).toBe(STRIPE_API_VERSION);
    expect(LIVE_ACCOUNT_ENV).toBe(readiness.LIVE_ACCOUNT_ENV);
    expect(LIVE_PRICES_ENV).toBe(readiness.LIVE_PRICES_ENV);
    expect(PREFLIGHT_PRODUCT_CODES).toEqual(readiness.PRODUCT_CODES);
    expect(PREFLIGHT_STRIPE_PRODUCTS).toEqual(E2B_CHECKOUT_PRODUCTS);
  });
  it("price-id parsing matches readiness.livePriceFingerprints", () => {
    for (const raw of [undefined, "", ALL_ENV[LIVE_PRICES_ENV], PREMIUM_ONLY_ENV[LIVE_PRICES_ENV], "premium_card=price_short", "premium_card=price_1PremiumLive0001,plus_month", "a=price_1PremiumLive0001,a=price_1PremiumLive0002", "x=price_1PremiumLive0001=y"]) {
      expect(parsePriceIds(raw)).toEqual(readiness.livePriceFingerprints({ [LIVE_PRICES_ENV]: raw }));
    }
  });
  it("key classification agrees with the production key validator", () => {
    for (const k of [FAKE_LIVE_KEY, FAKE_SK_LIVE, FAKE_RK_TEST, FAKE_PK_LIVE, "rk_live_short", "", "sk_org_live_" + "A".repeat(30)]) {
      const accepted = resolveStripeApiConfig({ STRIPE_SECRET_KEY: k, MAWICA_DEPLOY_ENV: "production" }).enabled;
      expect(classifyKeyForm(k) === "restricted_live").toBe(accepted);
    }
  });
});

describe("happy paths", () => {
  it("premium only: every required check passes, exit 0, GET only", async () => {
    const r = await run(PREMIUM);
    expect(r.code).toBe(EXIT_PASS);
    expect(r.checks.filter((c) => c.required && c.status !== "PASS")).toEqual([]);
    for (const c of ["KEY_FORM", "CONFIG_ACCOUNT", "CONFIG_PRICE_IDS", "ACCOUNT_READ", "ACCOUNT_ID", "ACCOUNT_COUNTRY", "ACCOUNT_CURRENCY", "ACCOUNT_CHARGES_ENABLED", "ACCOUNT_PAYOUTS_ENABLED", "ACCOUNT_CAP_CARD_PAYMENTS", "ACCOUNT_CAP_TRANSFERS", "ACCOUNT_REQUIREMENTS", "PRICE_PREMIUM_CARD", "PRICE_PREMIUM_CARD_LOOKUP", "PRODUCT_PREMIUM_CARD", "PERM_CHECKOUT_SESSIONS_READ", "PERM_CUSTOMERS_READ", "PERM_PAYMENT_INTENTS_READ", "PERM_CHARGES_READ", "PERM_REFUNDS_READ", "PERM_DISPUTES_READ", "PERM_EVENTS_READ", "LIVEMODE", "ACCOUNT_IDENTITY"]) {
      expect(r.check(c)?.status, c).toBe("PASS");
    }
    expect(r.check("PERM_WRITES_UNVERIFIED")).toMatchObject({ status: "WARN", required: false });
    expect(allGet(r.calls)).toBe(true);
    expect(r.prompted).toBe(1);
    expectNoKey(r.stdout, r.stderr);
  });

  it("premium only never touches Plus prices or subscription resources, and does not need Plus config", async () => {
    const world = defaultWorld();
    world.fail["/v1/subscriptions"] = "deny";
    world.fail["/v1/invoices"] = "deny";
    world.prices[PRICE_IDS.plus_month].unit_amount = 1; // broken Plus prices must not matter
    const r = await run(PREMIUM, { world });
    expect(r.code).toBe(EXIT_PASS);
    expect(r.calls.some((c) => /subscription|invoice/.test(c.path))).toBe(false);
    expect(r.calls.some((c) => c.path.includes(PRICE_IDS.plus_month) || c.path.includes(PRICE_IDS.plus_year) || c.path.includes("mawica_plus"))).toBe(false);
    expect(r.checks.some((c) => c.code.includes("PLUS") || c.code.includes("SUBSCRIPTION") || c.code.includes("INVOICES"))).toBe(false);
  });

  it("premium,subscriptions checks all three prices and the billing probes", async () => {
    const r = await run(BOTH, { env: ALL_ENV });
    expect(r.code).toBe(EXIT_PASS);
    for (const c of ["PRICE_PLUS_MONTH", "PRICE_PLUS_YEAR", "PRICE_PLUS_MONTH_LOOKUP", "PRODUCT_PLUS_YEAR", "PERM_SUBSCRIPTIONS_READ", "PERM_INVOICES_READ", "PERM_SUBSCRIPTION_SCHEDULES_READ"]) expect(r.check(c)?.status, c).toBe("PASS");
    expect(allGet(r.calls)).toBe(true);
  });

  it("subscriptions requested without Plus price ids fails, premium-only config is not enough", async () => {
    const r = await run(BOTH, { env: PREMIUM_ONLY_ENV });
    expect(r.code).toBe(EXIT_FAIL);
    expect(r.check("CONFIG_PRICE_IDS")).toMatchObject({ status: "FAIL", reason: "MISSING_CODES" });
    expect(r.check("PRICE_PLUS_MONTH")).toMatchObject({ status: "FAIL", reason: "NOT_CONFIGURED" });
  });

  it("text output is a ticket-safe table with a RESULT line", async () => {
    const r = await run(["--production-key"]);
    expect(r.code).toBe(EXIT_PASS);
    expect(r.stdout).toMatch(/^PASS\s+KEY_FORM\s+OK\s+restricted live key \(rk_live_\)$/m);
    expect(r.stdout).toMatch(/RESULT: PASS \(exit 0\)/);
    expect(r.stdout).toContain("acct_…0001");
    expect(r.stdout).not.toContain(ACCOUNT);
    expectNoKey(r.stdout, r.stderr);
  });
});

describe("key form (no network on refusal)", () => {
  it.each([
    [FAKE_SK_LIVE, "KEY_UNRESTRICTED"],
    [FAKE_RK_TEST, "KEY_TEST_MODE"],
    [["sk", "test", "X".repeat(30)].join("_"), "KEY_TEST_MODE"],
    [FAKE_PK_LIVE, "KEY_PUBLISHABLE"],
    ["sk_org_live_" + "Q".repeat(30), "KEY_ORGANIZATION"],
    ["rk_live_short", "KEY_MALFORMED"],
    ["", "KEY_MISSING"],
  ])("refuses %#", async (key, reason) => {
    const r = await run(PREMIUM, { key });
    expect(r.code).toBe(EXIT_FAIL);
    expect(r.check("KEY_FORM")).toMatchObject({ status: "FAIL", reason });
    expect(r.calls).toEqual([]);
    expectNoKey(r.stdout, r.stderr);
  });

  it("--from-env reads STRIPE_SECRET_KEY instead of prompting; sk_live from env is refused too", async () => {
    const ok = await run([...PREMIUM, "--from-env"], { env: { ...PREMIUM_ONLY_ENV, STRIPE_SECRET_KEY: FAKE_LIVE_KEY }, key: "unused" });
    expect(ok.prompted).toBe(0);
    expect(ok.code).toBe(EXIT_PASS);
    const bad = await run([...PREMIUM, "--from-env"], { env: { ...PREMIUM_ONLY_ENV, STRIPE_SECRET_KEY: FAKE_SK_LIVE } });
    expect(bad.check("KEY_FORM")?.reason).toBe("KEY_UNRESTRICTED");
    expect(bad.calls).toEqual([]);
    expectNoKey(ok.stdout, bad.stdout);
  });
});

describe("argv", () => {
  it.each([
    [["--production-key", FAKE_LIVE_KEY]],
    [["--production-key", `--key=${FAKE_LIVE_KEY}`]],
    [["--production-key", "--key", "anything"]],
    [["--production-key", "--account", FAKE_SK_LIVE]],
  ])("refuses key material on the command line without echoing it %#", async (argv) => {
    const r = await run(argv);
    expect(r.code).toBe(EXIT_USAGE);
    expect(r.stderr).toMatch(/REFUSED: key material on the command line/);
    expect(r.prompted).toBe(0);
    expect(r.calls).toEqual([]);
    expectNoKey(r.stdout, r.stderr);
  });
  it("requires --production-key, validates --products, never echoes unknown arguments", () => {
    expect(parsePreflightArgs([])).toMatchObject({ ok: false, reason: "PRODUCTION_KEY_FLAG_REQUIRED" });
    expect(parsePreflightArgs(["--production-key", "--products", "plus"])).toMatchObject({ ok: false, reason: "BAD_PRODUCTS" });
    const unknown = parsePreflightArgs(["--production-key", "mystery-value-123"]);
    expect(unknown).toMatchObject({ ok: false, reason: "UNKNOWN_ARGUMENT" });
    expect(!unknown.ok && unknown.message).not.toContain("mystery-value-123");
    expect(parsePreflightArgs(["--production-key", "--products", "premium,subscriptions", "--account", ACCOUNT])).toMatchObject({ ok: true, args: { products: ["premium", "subscriptions"], account: ACCOUNT } });
  });
  it("--account / --price-ids override the environment", async () => {
    const r = await run([...PREMIUM, "--account", ACCOUNT, "--price-ids", `premium_card=${PRICE_IDS.premium_card}`], { env: {} });
    expect(r.code).toBe(EXIT_PASS);
  });
});

describe("account checks", () => {
  const mutate = async (f: (a: Json) => void, env = PREMIUM_ONLY_ENV) => {
    const world = defaultWorld();
    f(world.account);
    return run(PREMIUM, { world, env });
  };
  it("account id mismatch", async () => {
    const r = await mutate((a) => { a.id = "acct_1SomeOtherAccount99"; });
    expect(r.code).toBe(EXIT_FAIL);
    expect(r.check("ACCOUNT_ID")).toMatchObject({ status: "FAIL", reason: "ACCOUNT_MISMATCH" });
    expect(r.check("ACCOUNT_IDENTITY")?.status).toBe("FAIL");
    expect(r.stdout).toContain("acct_…nt99");
    expect(r.stdout).not.toContain("acct_1SomeOtherAccount99");
  });
  it("missing / malformed expected account", async () => {
    const r = await run(PREMIUM, { env: { [LIVE_PRICES_ENV]: PREMIUM_ONLY_ENV[LIVE_PRICES_ENV] } });
    expect(r.check("CONFIG_ACCOUNT")).toMatchObject({ status: "FAIL", reason: "MISSING" });
    expect(r.check("ACCOUNT_ID")).toMatchObject({ status: "FAIL", reason: "NO_EXPECTED_ACCOUNT" });
    const m = await run(PREMIUM, { env: { ...PREMIUM_ONLY_ENV, [LIVE_ACCOUNT_ENV]: "acct_x" } });
    expect(m.check("CONFIG_ACCOUNT")?.reason).toBe("MALFORMED");
    expect(m.code).toBe(EXIT_FAIL);
  });
  it.each([
    ["ACCOUNT_COUNTRY", "COUNTRY_MISMATCH", (a: Json) => { a.country = "US"; }],
    ["ACCOUNT_CURRENCY", "CURRENCY_MISMATCH", (a: Json) => { a.default_currency = "usd"; }],
    ["ACCOUNT_CHARGES_ENABLED", "CHARGES_DISABLED", (a: Json) => { a.charges_enabled = false; }],
    ["ACCOUNT_PAYOUTS_ENABLED", "PAYOUTS_DISABLED", (a: Json) => { a.payouts_enabled = false; }],
    ["ACCOUNT_CAP_CARD_PAYMENTS", "CAPABILITY_INACTIVE", (a: Json) => { a.capabilities = { card_payments: "pending", transfers: "active" }; }],
    ["ACCOUNT_CAP_TRANSFERS", "CAPABILITY_INACTIVE", (a: Json) => { a.capabilities = { card_payments: "active", transfers: "inactive" }; }],
  ] as const)("%s fails with %s", async (code, reason, f) => {
    const r = await mutate(f);
    expect(r.code).toBe(EXIT_FAIL);
    expect(r.check(code)).toMatchObject({ status: "FAIL", reason });
  });
  it("transfers not reported is an advisory WARN, not a failure", async () => {
    const r = await mutate((a) => { a.capabilities = { card_payments: "active" }; });
    expect(r.check("ACCOUNT_CAP_TRANSFERS")).toMatchObject({ status: "WARN", required: false });
    expect(r.code).toBe(EXIT_PASS);
  });
  it("outstanding requirements: names only, ids shortened; eventually_due is advisory", async () => {
    const r = await mutate((a) => {
      a.requirements = { currently_due: ["person_1AbCdEfGhIjKlMn.verification.document", "external_account"], past_due: ["business_profile.url"], eventually_due: ["company.tax_id"], disabled_reason: "requirements.past_due" };
    });
    expect(r.code).toBe(EXIT_FAIL);
    const c = r.check("ACCOUNT_REQUIREMENTS")!;
    expect(c).toMatchObject({ status: "FAIL", reason: "ACCOUNT_DISABLED" });
    expect(c.detail).toContain("person_….verification.document");
    expect(c.detail).toContain("external_account");
    expect(c.detail).toContain("business_profile.url");
    expect(c.detail).not.toContain("1AbCdEfGhIjKlMn");
    expect(r.check("ACCOUNT_REQUIREMENTS_EVENTUALLY_DUE")).toMatchObject({ status: "WARN", required: false });
    const only = await mutate((a) => { a.requirements = { currently_due: [], past_due: [], eventually_due: ["company.tax_id"], disabled_reason: null }; });
    expect(only.code).toBe(EXIT_PASS);
  });
  it("requirement names are sanitised", () => {
    expect(safeRequirementNames(["a b<script>", "ba_1234567890.x"])).toEqual(["abscript", "ba_….x"]);
    expect(safeRequirementNames(Array.from({ length: 30 }, (_, i) => `r${i}`), 3)).toEqual(["r0", "r1", "r2", "(+27 more)"]);
  });
});

describe("restricted-key permissions", () => {
  it("GET /v1/account denied → ACCOUNT_READ_DENIED, identity UNVERIFIED with price evidence, exit non-zero", async () => {
    const world = defaultWorld();
    world.fail["/v1/account"] = "deny";
    const r = await run(PREMIUM, { world });
    expect(r.code).toBe(EXIT_FAIL);
    expect(r.check("ACCOUNT_READ")).toMatchObject({ status: "FAIL", reason: "ACCOUNT_READ_DENIED" });
    expect(r.check("ACCOUNT_READ")?.detail).toContain("rak_fake_resource_read");
    expect(r.check("ACCOUNT_COUNTRY")).toMatchObject({ status: "UNKNOWN", reason: "NOT_CHECKED" });
    const id = r.check("ACCOUNT_IDENTITY")!;
    expect(id).toMatchObject({ status: "UNKNOWN", reason: "UNVERIFIED" });
    expect(id.detail).toMatch(/UNVERIFIED.*1 configured price id\(s\) resolve to live AUD prices/);
    expect(r.check("PRICE_PREMIUM_CARD")?.status).toBe("PASS"); // the fallback evidence still ran
    expectNoKey(r.stdout, r.stderr);
  });
  it.each([
    ["/v1/checkout/sessions", "PERM_CHECKOUT_SESSIONS_READ", "Checkout Sessions: Read"],
    ["/v1/customers", "PERM_CUSTOMERS_READ", "Customers: Read"],
    ["/v1/payment_intents", "PERM_PAYMENT_INTENTS_READ", "PaymentIntents: Read"],
    ["/v1/refunds", "PERM_REFUNDS_READ", "Refunds: Read"],
    ["/v1/events", "PERM_EVENTS_READ", "Events: Read"],
  ])("%s denied → %s PERMISSION_DENIED naming the permission", async (prefix, code, label) => {
    const world = defaultWorld();
    world.fail[prefix] = "deny";
    const r = await run(PREMIUM, { world });
    expect(r.code).toBe(EXIT_FAIL);
    expect(r.check(code)).toMatchObject({ status: "FAIL", reason: "PERMISSION_DENIED" });
    expect(r.check(code)?.detail).toContain(label);
    expect(r.checks.filter((c) => c.reason === "PERMISSION_DENIED").map((c) => c.code)).toEqual([code]);
    expectNoKey(r.stdout, r.stderr);
  });
  it("subscriptions / invoices denied fails only when subscriptions are requested", async () => {
    const world = defaultWorld();
    world.fail["/v1/invoices"] = "deny";
    expect((await run(PREMIUM, { world })).code).toBe(EXIT_PASS);
    const r = await run(BOTH, { world, env: ALL_ENV });
    expect(r.check("PERM_INVOICES_READ")).toMatchObject({ status: "FAIL", reason: "PERMISSION_DENIED" });
  });
  it("prices / products read denied", async () => {
    const world = defaultWorld();
    world.fail["/v1/prices"] = "deny";
    world.fail["/v1/products"] = "deny";
    const r = await run(PREMIUM, { world });
    expect(r.check("PRICE_PREMIUM_CARD")).toMatchObject({ status: "FAIL", reason: "PERMISSION_DENIED" });
    expect(r.check("PRICE_PREMIUM_CARD")?.detail).toContain("Prices: Read");
    expect(r.check("PRODUCT_PREMIUM_CARD")?.detail).toContain("Products: Read");
  });
  it("a rejected key (401) stops further calls", async () => {
    const world = defaultWorld();
    world.fail["/v1/"] = "unauth";
    const r = await run(PREMIUM, { world });
    expect(r.code).toBe(EXIT_FAIL);
    expect(r.check("ACCOUNT_READ")).toMatchObject({ status: "FAIL", reason: "AUTHENTICATION_FAILED" });
    expect(r.calls).toHaveLength(1);
    expectNoKey(r.stdout, r.stderr);
  });
});

describe("prices", () => {
  const withPrice = (code: keyof typeof PRICE_IDS, f: (p: Json) => void) => { const w = defaultWorld(); f(w.prices[PRICE_IDS[code]]); return w; };
  it.each([
    ["premium_card", "AMOUNT_MISMATCH", (p: Json) => { p.unit_amount = 300; p.unit_amount_decimal = "300"; }],
    ["premium_card", "CURRENCY_MISMATCH", (p: Json) => { p.currency = "usd"; }],
    ["premium_card", "INACTIVE", (p: Json) => { p.active = false; }],
    ["premium_card", "TEST_MODE", (p: Json) => { p.livemode = false; }],
    ["premium_card", "TYPE_MISMATCH", (p: Json) => { p.type = "recurring"; p.recurring = { interval: "month", interval_count: 1 }; }],
    ["premium_card", "LOOKUP_KEY_MISMATCH", (p: Json) => { p.lookup_key = "mawica_premium_card_aud_v2"; }],
    ["premium_card", "PRODUCT_MISMATCH", (p: Json) => { p.product = "prod_other"; }],
    ["premium_card", "METADATA_MISMATCH", (p: Json) => { p.metadata = {}; }],
    ["plus_month", "INTERVAL_MISMATCH", (p: Json) => { p.recurring = { interval: "year", interval_count: 1 }; }],
    ["plus_month", "AMOUNT_MISMATCH", (p: Json) => { p.unit_amount = 999; p.unit_amount_decimal = "999"; }],
    ["plus_year", "INTERVAL_MISMATCH", (p: Json) => { p.recurring = { interval: "year", interval_count: 2 }; }],
    ["plus_year", "TYPE_MISMATCH", (p: Json) => { p.type = "one_time"; p.recurring = null; }],
  ] as const)("%s → %s", async (code, reason, f) => {
    const r = await run(code === "premium_card" ? PREMIUM : BOTH, { world: withPrice(code, f), env: ALL_ENV });
    expect(r.code).toBe(EXIT_FAIL);
    const c = r.check(`PRICE_${code.toUpperCase()}`)!;
    expect(c.status).toBe("FAIL");
    expect(c.detail).toContain(reason);
  });
  it("expected amounts are the catalogue's: 299 one_time, 1000/month, 6000/year", async () => {
    const r = await run(BOTH, { env: ALL_ENV });
    expect(r.check("PRICE_PREMIUM_CARD")?.detail).toContain("299 aud one_time");
    expect(r.check("PRICE_PLUS_MONTH")?.detail).toContain("1000 aud recurring/month");
    expect(r.check("PRICE_PLUS_YEAR")?.detail).toContain("6000 aud recurring/year");
  });
  it("configured price id not found", async () => {
    const r = await run(PREMIUM, { env: { ...PREMIUM_ONLY_ENV, [LIVE_PRICES_ENV]: "premium_card=price_1DoesNotExist00" } });
    expect(r.check("PRICE_PREMIUM_CARD")).toMatchObject({ status: "FAIL", reason: "NOT_FOUND" });
    expect(r.check("PRICE_PREMIUM_CARD_LOOKUP")).toMatchObject({ status: "FAIL", reason: "FINGERPRINT_MISMATCH" });
  });
  it("lookup key ambiguous or missing", async () => {
    const w = defaultWorld();
    w.prices.price_1PremiumDup00001 = { ...livePrice("premium_card"), id: "price_1PremiumDup00001" };
    expect((await run(PREMIUM, { world: w })).check("PRICE_PREMIUM_CARD_LOOKUP")).toMatchObject({ status: "FAIL", reason: "AMBIGUOUS" });
  });
  it("inactive or test-mode product", async () => {
    const w = defaultWorld();
    w.products.mawica_premium_pass.active = false;
    const r = await run(PREMIUM, { world: w });
    expect(r.check("PRODUCT_PREMIUM_CARD")).toMatchObject({ status: "FAIL", reason: "PRODUCT_INACTIVE" });
    const t = defaultWorld();
    t.products.mawica_premium_pass.livemode = false;
    expect((await run(PREMIUM, { world: t })).check("PRODUCT_PREMIUM_CARD")?.reason).toBe("TEST_MODE");
  });
  it("malformed price-id variable fails the whole config, like the app", async () => {
    const r = await run(PREMIUM, { env: { ...PREMIUM_ONLY_ENV, [LIVE_PRICES_ENV]: `premium_card=${PRICE_IDS.premium_card},plus_month=bad` } });
    expect(r.check("CONFIG_PRICE_IDS")).toMatchObject({ status: "FAIL", reason: "MALFORMED" });
    expect(r.code).toBe(EXIT_FAIL);
  });
});

describe("livemode", () => {
  it("test-mode responses fail LIVEMODE even when everything else looks right", async () => {
    const w = defaultWorld();
    w.listItem = { id: "obj", livemode: false };
    const r = await run(PREMIUM, { world: w });
    expect(r.code).toBe(EXIT_FAIL);
    expect(r.check("LIVEMODE")).toMatchObject({ status: "FAIL", reason: "TEST_MODE_OBJECT" });
  });
  it("a fully test-mode world fails prices, products and livemode", async () => {
    const w = defaultWorld();
    w.listItem = { id: "obj", livemode: false };
    for (const p of Object.values(w.prices)) p.livemode = false;
    for (const p of Object.values(w.products)) p.livemode = false;
    const r = await run(PREMIUM, { world: w });
    expect(r.check("PRICE_PREMIUM_CARD")?.detail).toContain("TEST_MODE");
    expect(r.check("PRODUCT_PREMIUM_CARD")?.reason).toBe("TEST_MODE");
    expect(r.check("LIVEMODE")?.status).toBe("FAIL");
  });
});

describe("network", () => {
  it("connection failures are UNKNOWN with a non-zero exit, and never echo the error message", async () => {
    const w = defaultWorld();
    w.fail["/v1/"] = "network";
    const r = await run(PREMIUM, { world: w });
    expect(r.code).toBe(EXIT_UNKNOWN);
    expect(r.check("ACCOUNT_READ")).toMatchObject({ status: "UNKNOWN", reason: "NETWORK" });
    expect(r.check("PERM_EVENTS_READ")).toMatchObject({ status: "UNKNOWN", reason: "NETWORK" });
    expectNoKey(r.stdout, r.stderr);
  });
  it("timeouts are UNKNOWN (TIMEOUT)", async () => {
    const w = defaultWorld();
    w.fail["/v1/events"] = "timeout";
    const r = await run(PREMIUM, { world: w, timeoutMs: 50 });
    expect(r.code).toBe(EXIT_UNKNOWN);
    expect(r.check("PERM_EVENTS_READ")).toMatchObject({ status: "UNKNOWN", reason: "TIMEOUT" });
  });
  it("rate limiting is UNKNOWN; FAIL wins over UNKNOWN in the exit code", async () => {
    const w = defaultWorld();
    w.fail["/v1/customers"] = "ratelimit";
    expect((await run(PREMIUM, { world: w })).code).toBe(EXIT_UNKNOWN);
    w.account.country = "NZ";
    expect((await run(PREMIUM, { world: w })).code).toBe(EXIT_FAIL);
  });
  it("classifies errors without their message", () => {
    expect(classifyStripeError(new Stripe.errors.StripePermissionError({ message: `x ${FAKE_LIVE_KEY} rak_charge_read`, statusCode: 403 } as never))).toEqual({ kind: "PERMISSION_DENIED", httpStatus: 403, permission: "rak_charge_read" });
    expect(classifyStripeError(new Error("boom"))).toMatchObject({ kind: "UNEXPECTED" });
    expect(classifyStripeError(undefined)).toMatchObject({ kind: "UNEXPECTED" });
  });
});

describe("read-only and secret hygiene", () => {
  it("every request in every scenario is a GET to an allowed read endpoint", async () => {
    const all: Call[] = [];
    for (const [argv, env] of [[PREMIUM, PREMIUM_ONLY_ENV], [BOTH, ALL_ENV]] as const) {
      const w = defaultWorld();
      all.push(...(await run([...argv], { world: w, env })).calls);
      w.fail["/v1/account"] = "deny";
      all.push(...(await run([...argv], { world: w, env })).calls);
    }
    expect(all.length).toBeGreaterThan(20);
    expect(all.filter((c) => c.method !== "GET")).toEqual([]);
    const allowed = /^\/v1\/(account|prices(\/[^/]+)?|products\/[^/]+|checkout\/sessions|customers|payment_intents|charges|refunds|disputes|events|subscriptions|invoices|subscription_schedules)$/;
    expect(all.filter((c) => !allowed.test(c.path))).toEqual([]);
    for (const c of all.filter((x) => !/^\/v1\/(account|prices\/|products\/)/.test(x.path) && x.path !== "/v1/prices")) expect(c.query.get("limit")).toBe("1");
  });

  it("the reader exposes only retrieve/list calls on the SDK (a recording proxy sees no write method)", async () => {
    const used: string[] = [];
    const proxy = (pathSoFar: string[]): unknown => new Proxy(() => undefined, {
      get: (_t, prop) => (typeof prop === "string" && prop !== "then" ? proxy([...pathSoFar, prop]) : undefined),
      apply: () => { used.push(pathSoFar.join(".")); return Promise.resolve({ data: [], id: "x" }); },
    });
    const reader = readerFromStripe(proxy([]) as Stripe);
    await reader.account();
    await reader.price("price_x");
    await reader.pricesByLookupKey("k");
    await reader.product("prod_x");
    for (const r of ["checkout_sessions", "customers", "payment_intents", "charges", "refunds", "disputes", "events", "subscriptions", "invoices", "subscription_schedules"] as const) await reader.probe(r);
    expect(used.length).toBe(14);
    for (const u of used) expect(u).toMatch(/\.(retrieve|retrieveCurrent|list)$/);
  });

  it("the key never appears in text or JSON output, in any scenario, even when Stripe's errors quote it", async () => {
    const worlds: World[] = [];
    for (const f of ["deny", "unauth", "network", "notfound"] as const) { const w = defaultWorld(); w.fail["/v1/"] = f; worlds.push(w); }
    worlds.push(defaultWorld());
    for (const w of worlds) {
      for (const argv of [PREMIUM, ["--production-key"], BOTH]) {
        const r = await run([...argv], { world: w, env: ALL_ENV });
        expectNoKey(r.stdout, r.stderr, JSON.stringify(r.checks));
      }
    }
  });

  it("scrubSecrets removes the key and anything key-shaped", () => {
    expect(scrubSecrets(`a ${FAKE_LIVE_KEY} b`, FAKE_LIVE_KEY)).toBe("a [redacted] b");
    expect(scrubSecrets(`x ${FAKE_SK_LIVE} y`)).toBe("x sk_live_[redacted] y");
    expect(scrubSecrets("restricted live key (rk_live_)")).toBe("restricted live key (rk_live_)"); // a bare prefix is kept
  });
});

describe("script process (exits before any network call)", () => {
  const tsx = path.resolve("node_modules/.bin/tsx");
  const script = path.resolve("scripts/stripe-live-preflight.mts");
  const exec = (args: string[], env: Record<string, string>) => {
    const r = spawnSync(tsx, [script, ...args], { encoding: "utf8", timeout: 60_000, env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", ...env } as unknown as NodeJS.ProcessEnv, stdio: ["pipe", "pipe", "pipe"] });
    return { code: r.status, out: `${r.stdout}\n${r.stderr}` };
  };
  it("refuses a key in argv (exit 2, key not echoed)", () => {
    const r = exec(["--production-key", FAKE_LIVE_KEY], {});
    expect(r.code).toBe(EXIT_USAGE);
    expect(r.out).toContain("REFUSED");
    expect(r.out).not.toContain(FAKE_LIVE_KEY);
    expect(r.out).not.toContain(KEY_TAIL);
  }, 60_000);
  it("needs a terminal for the hidden prompt", () => {
    const r = exec(["--production-key"], {});
    expect(r.code).toBe(EXIT_USAGE);
    expect(r.out).toMatch(/terminal is required/);
  }, 60_000);
  it("--from-env with sk_live is refused before any call", () => {
    const r = exec(["--production-key", "--from-env", "--json"], { STRIPE_SECRET_KEY: FAKE_SK_LIVE });
    expect(r.code).toBe(EXIT_FAIL);
    expect(r.out).toContain("KEY_UNRESTRICTED");
    expect(r.out).not.toContain(FAKE_SK_LIVE);
    expect(r.out).not.toContain(KEY_TAIL);
  }, 60_000);
});
