import Stripe from "stripe";
import { isStripeAccountId } from "@/modules/billing/account-id";
import { CATALOGUE, type CatalogueCode } from "@/modules/billing/catalogue";

/**
 * P3 production-key preflight (Premium Pass RC): the pure logic behind scripts/stripe-live-preflight.mts.
 *
 * READ-ONLY. Every Stripe call goes through `readerFromStripe`, which exposes GET requests only (account retrieve, price retrieve and
 * list by lookup key, product retrieve, and `list?limit=1` permission probes). No create, update, delete, expire or confirm call
 * exists here, and no write-capable probe is ever attempted: write permissions are reported as "confirm in the Dashboard".
 *
 * SECRET HANDLING. The key is never placed in any output, detail, reason or error. Stripe error messages are never echoed (a
 * restricted-key 403 message quotes part of the key); only the error class, HTTP status and a `rak_…` permission name are used.
 * As a last line of defence every rendered line is scrubbed of the key and of anything shaped like a Stripe secret.
 *
 * Deliberately free of `server-only` imports so the owner can run the script with plain `npx tsx`. The constants that mirror
 * readiness.ts, prices.ts, config.ts and lib/stripe.ts are pinned to them by tests/stripe-live-preflight.test.ts.
 */

export const PREFLIGHT_API_VERSION = "2026-11-18.endive" as const; // == STRIPE_API_VERSION (lib/stripe.ts), test-enforced
export const PREFLIGHT_TIMEOUT_MS = 10_000;
export const LIVE_ACCOUNT_ENV = "MAWICA_STRIPE_LIVE_ACCOUNT"; // == readiness.ts
export const LIVE_PRICES_ENV = "MAWICA_STRIPE_LIVE_PRICE_IDS"; // == readiness.ts
const PRICE_RE = /^price_[A-Za-z0-9]{8,64}$/; // == readiness.ts
const RESTRICTED_LIVE_KEY = /^rk_live_[A-Za-z0-9]{16,255}$/; // == config.ts
/** Anything shaped like a Stripe API key or webhook secret (scrubbed from every output line). */
const SECRET_SHAPE = /\b(sk|rk|pk)_(live|test)_[A-Za-z0-9]+|\bsk_org_[A-Za-z0-9_]+|\bwhsec_[A-Za-z0-9+/=_-]+/g;

export type PreflightProduct = "premium" | "subscriptions";
/** == readiness.ts PRODUCT_CODES. */
export const PREFLIGHT_PRODUCT_CODES: Readonly<Record<PreflightProduct, readonly CatalogueCode[]>> = Object.freeze({
  premium: ["premium_card"],
  subscriptions: ["plus_month", "plus_year"],
});
/** == prices.ts E2B_CHECKOUT_PRODUCTS (the provisioned Stripe product each price must belong to). */
export const PREFLIGHT_STRIPE_PRODUCTS: Readonly<Partial<Record<CatalogueCode, string>>> = Object.freeze({
  premium_card: "mawica_premium_pass",
  plus_month: "mawica_plus",
  plus_year: "mawica_plus",
});

// ------------------------------------------------------------------ results

export type CheckStatus = "PASS" | "FAIL" | "WARN" | "UNKNOWN";
export type CheckResult = {
  /** Fixed check identifier, e.g. ACCOUNT_COUNTRY. */
  code: string;
  status: CheckStatus;
  /** A required check must PASS for exit code 0. */
  required: boolean;
  /** Fixed outcome code, e.g. OK, PERMISSION_DENIED, AMOUNT_MISMATCH. */
  reason: string;
  /** Human text built only from non-secret values. */
  detail: string;
};

export const EXIT_PASS = 0;
export const EXIT_FAIL = 1;
export const EXIT_USAGE = 2;
export const EXIT_UNKNOWN = 3;

/** 0 only when every required check passed; FAIL wins over UNKNOWN. */
export function exitCodeOf(checks: readonly CheckResult[]): number {
  const req = checks.filter((c) => c.required);
  if (req.some((c) => c.status === "FAIL")) return EXIT_FAIL;
  if (req.some((c) => c.status !== "PASS")) return EXIT_UNKNOWN;
  return req.length > 0 ? EXIT_PASS : EXIT_UNKNOWN;
}

// ------------------------------------------------------------------ arguments

export type PreflightArgs = {
  products: PreflightProduct[];
  json: boolean;
  fromEnv: boolean;
  account?: string;
  priceIds?: string;
};
export type ArgsOutcome = { ok: true; args: PreflightArgs } | { ok: false; help?: boolean; reason: "ARGV_KEY_REFUSED" | "PRODUCTION_KEY_FLAG_REQUIRED" | "BAD_PRODUCTS" | "UNKNOWN_ARGUMENT" | "MISSING_VALUE" | "HELP"; message: string };

export const USAGE = [
  "Usage: npx tsx scripts/stripe-live-preflight.mts --production-key [--products premium|premium,subscriptions] [--json] [--from-env]",
  "         [--account acct_…] [--price-ids code=price_…,…]",
  "  The key is read from a hidden prompt (or STRIPE_SECRET_KEY with --from-env), never from the command line.",
  `  Expected configuration: ${LIVE_ACCOUNT_ENV} and ${LIVE_PRICES_ENV} from the environment, or --account / --price-ids.`,
  "  Read-only: GET requests only. Exit 0 = every required check passed; 1 = a check failed; 2 = usage; 3 = unknown (network).",
].join("\n");

/** Anything in argv that looks like key material: refused, and never echoed. */
function looksLikeKey(arg: string): boolean {
  return /(sk|rk|pk)_(live|test)_/.test(arg) || /sk_org_/.test(arg) || /^--?(key|secret|api-key|stripe-key|secret-key)(=|$)/i.test(arg);
}

export function parsePreflightArgs(argv: readonly string[]): ArgsOutcome {
  if (argv.some(looksLikeKey)) {
    return { ok: false, reason: "ARGV_KEY_REFUSED", message: "REFUSED: key material on the command line is not accepted (it would be kept in shell history and process lists). Revoke/roll that key if it was real; enter the key at the hidden prompt instead." };
  }
  const out: PreflightArgs = { products: ["premium"], json: false, fromEnv: false };
  let productionKey = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = (): string | null => {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith("--")) return null;
      i++;
      return v;
    };
    if (a === "--production-key") productionKey = true;
    else if (a === "--json") out.json = true;
    else if (a === "--from-env") out.fromEnv = true;
    else if (a === "--help" || a === "-h") return { ok: false, help: true, reason: "HELP", message: USAGE };
    else if (a === "--products") {
      const v = value();
      if (v === null) return { ok: false, reason: "MISSING_VALUE", message: "ERROR: --products needs a value (premium or premium,subscriptions)" };
      const parts = [...new Set(v.split(",").map((s) => s.trim()))];
      if (parts.length === 0 || parts.some((p) => p !== "premium" && p !== "subscriptions")) {
        return { ok: false, reason: "BAD_PRODUCTS", message: "ERROR: --products accepts premium, subscriptions or premium,subscriptions" };
      }
      out.products = (["premium", "subscriptions"] as const).filter((p) => parts.includes(p));
    } else if (a === "--account") {
      const v = value();
      if (v === null) return { ok: false, reason: "MISSING_VALUE", message: "ERROR: --account needs a value" };
      out.account = v;
    } else if (a === "--price-ids") {
      const v = value();
      if (v === null) return { ok: false, reason: "MISSING_VALUE", message: "ERROR: --price-ids needs a value" };
      out.priceIds = v;
    } else {
      // The argument itself is not echoed: it could be a mistyped secret.
      return { ok: false, reason: "UNKNOWN_ARGUMENT", message: `ERROR: unknown argument at position ${i + 1} (not shown)\n${USAGE}` };
    }
  }
  if (!productionKey) return { ok: false, reason: "PRODUCTION_KEY_FLAG_REQUIRED", message: `ERROR: --production-key is required\n${USAGE}` };
  return { ok: true, args: out };
}

// ------------------------------------------------------------------ key form (no network)

export type KeyForm = "restricted_live" | "unrestricted_live" | "test_key" | "publishable" | "organization" | "malformed" | "missing";

export function classifyKeyForm(raw: string | undefined): KeyForm {
  const key = raw?.trim() ?? "";
  if (!key) return "missing";
  if (key.startsWith("sk_org_")) return "organization";
  if (key.startsWith("pk_")) return "publishable";
  if (/^(sk|rk)_test_/.test(key)) return "test_key";
  if (key.startsWith("sk_live_")) return "unrestricted_live";
  return RESTRICTED_LIVE_KEY.test(key) ? "restricted_live" : "malformed";
}

const KEY_FORM_RESULT: Record<KeyForm, Omit<CheckResult, "code" | "required">> = {
  restricted_live: { status: "PASS", reason: "OK", detail: "restricted live key (rk_live_)" },
  unrestricted_live: { status: "FAIL", reason: "KEY_UNRESTRICTED", detail: "unrestricted secret key (sk_live_) refused: create a restricted key (rk_live_) with only the approved permissions" },
  test_key: { status: "FAIL", reason: "KEY_TEST_MODE", detail: "test-mode key refused: production needs a restricted live key (rk_live_)" },
  publishable: { status: "FAIL", reason: "KEY_PUBLISHABLE", detail: "publishable key refused: a restricted live secret key (rk_live_) is required" },
  organization: { status: "FAIL", reason: "KEY_ORGANIZATION", detail: "organization key refused: a restricted live key (rk_live_) is required" },
  malformed: { status: "FAIL", reason: "KEY_MALFORMED", detail: "not a restricted live key (expected rk_live_ followed by 16-255 letters/digits)" },
  missing: { status: "FAIL", reason: "KEY_MISSING", detail: "no key entered" },
};

// ------------------------------------------------------------------ configuration (no network)

/** Same strict parse as readiness.livePriceFingerprints: one malformed entry invalidates the whole variable (the app fails closed). */
export function parsePriceIds(raw: string | undefined): Partial<Record<string, string>> | null {
  const v = raw?.trim();
  if (!v) return null;
  const out: Record<string, string> = {};
  for (const part of v.split(",")) {
    const [code, id, extra] = part.split("=").map((s) => s.trim());
    if (extra !== undefined || !code || !id || !PRICE_RE.test(id) || out[code]) return null;
    out[code] = id;
  }
  return out;
}

/** Account ids are configuration, not secrets, but only the last four characters are shown (same as the sandbox preflight). */
export function maskAccount(id: string | null | undefined): string {
  return id && /^acct_[A-Za-z0-9]{4,}$/.test(id) ? `acct_…${id.slice(-4)}` : "(none)";
}

/** Requirement names only: object ids inside them are shortened, and anything outside a safe alphabet is dropped. */
export function safeRequirementNames(names: readonly string[] | null | undefined, max = 25): string[] {
  const clean = (names ?? []).map((n) =>
    String(n).replace(/\b(person|acct|ba|card|file|src|pm|bank)_[A-Za-z0-9]{4,}/g, "$1_…").replace(/[^A-Za-z0-9_.…[\]-]/g, "").slice(0, 120),
  ).filter(Boolean);
  return clean.length > max ? [...clean.slice(0, max), `(+${clean.length - max} more)`] : clean;
}

// ------------------------------------------------------------------ the read-only Stripe surface

export type ProbeResource =
  | "checkout_sessions" | "customers" | "payment_intents" | "charges" | "refunds" | "disputes" | "events"
  | "subscriptions" | "invoices" | "subscription_schedules";

export type AccountView = Pick<Stripe.Account, "id" | "country" | "default_currency" | "charges_enabled" | "payouts_enabled" | "capabilities" | "requirements">;
export type PriceView = Pick<Stripe.Price, "id" | "active" | "livemode" | "currency" | "unit_amount" | "unit_amount_decimal" | "billing_scheme" | "type" | "recurring" | "lookup_key" | "product" | "metadata">;
export type ProductView = Pick<Stripe.Product, "id" | "active" | "livemode">;

/** Everything the preflight may ask Stripe. Each method is one GET. */
export interface PreflightReader {
  account(): Promise<AccountView>;
  price(id: string): Promise<PriceView>;
  pricesByLookupKey(lookupKey: string): Promise<PriceView[]>;
  product(id: string): Promise<ProductView>;
  /** `GET /v1/<resource>?limit=1`; returns the livemode of the first object, if any. */
  probe(resource: ProbeResource): Promise<{ livemode: boolean | null }>;
}

/**
 * The preflight's own minimal client: the same pinned API version as lib/stripe.ts's factory (whose getStripe() cannot be used here:
 * it reads the key from the deployment environment and refuses live keys outside production), no retries, a hard timeout, no telemetry.
 */
export function createPreflightStripe(key: string, opts: { httpClient?: Stripe.HttpClient; timeoutMs?: number } = {}): Stripe {
  return new Stripe(key, {
    apiVersion: PREFLIGHT_API_VERSION as Stripe.LatestApiVersion,
    maxNetworkRetries: 0,
    timeout: opts.timeoutMs ?? PREFLIGHT_TIMEOUT_MS,
    telemetry: false,
    appInfo: { name: "mawica-live-preflight" },
    ...(opts.httpClient ? { httpClient: opts.httpClient } : {}),
  });
}

/** Read-only adapter: only retrieve/retrieveCurrent/list are ever called, all of which are GET. */
export function readerFromStripe(stripe: Stripe): PreflightReader {
  const first = (r: { data: object[] }) => {
    const o = r.data[0] as { livemode?: unknown } | undefined;
    return { livemode: typeof o?.livemode === "boolean" ? o.livemode : null };
  };
  const probes: Record<ProbeResource, () => PromiseLike<{ data: object[] }>> = {
    checkout_sessions: () => stripe.checkout.sessions.list({ limit: 1 }),
    customers: () => stripe.customers.list({ limit: 1 }),
    payment_intents: () => stripe.paymentIntents.list({ limit: 1 }),
    charges: () => stripe.charges.list({ limit: 1 }),
    refunds: () => stripe.refunds.list({ limit: 1 }),
    disputes: () => stripe.disputes.list({ limit: 1 }),
    events: () => stripe.events.list({ limit: 1 }),
    subscriptions: () => stripe.subscriptions.list({ limit: 1, status: "all" }),
    invoices: () => stripe.invoices.list({ limit: 1 }),
    subscription_schedules: () => stripe.subscriptionSchedules.list({ limit: 1 }),
  };
  return {
    account: () => stripe.accounts.retrieveCurrent(),
    price: (id) => stripe.prices.retrieve(id),
    pricesByLookupKey: async (lookupKey) => (await stripe.prices.list({ lookup_keys: [lookupKey], limit: 10 })).data,
    product: (id) => stripe.products.retrieve(id),
    probe: async (resource) => first(await probes[resource]()),
  };
}

// ------------------------------------------------------------------ error classification (never the message)

export type FailureKind = "PERMISSION_DENIED" | "AUTHENTICATION_FAILED" | "NOT_FOUND" | "TIMEOUT" | "NETWORK" | "RATE_LIMITED" | "STRIPE_ERROR" | "UNEXPECTED";
export type Failure = { kind: FailureKind; httpStatus: number | null; permission: string | null };

export function classifyStripeError(e: unknown): Failure {
  const err = (e ?? {}) as { type?: unknown; statusCode?: unknown; message?: unknown; detail?: { code?: unknown } };
  const type = typeof err.type === "string" ? err.type : "";
  const status = typeof err.statusCode === "number" ? err.statusCode : null;
  // A restricted-key 403 names the missing permission as `rak_…`; that token (and nothing else of the message) is kept.
  const rak = typeof err.message === "string" ? /\brak_[a-z0-9_]{1,64}\b/.exec(err.message)?.[0] ?? null : null;
  if (type === "StripePermissionError" || status === 403) return { kind: "PERMISSION_DENIED", httpStatus: status ?? 403, permission: rak };
  if (type === "StripeAuthenticationError" || status === 401) return { kind: "AUTHENTICATION_FAILED", httpStatus: status ?? 401, permission: null };
  if (type === "StripeConnectionError") return { kind: err.detail?.code === "ETIMEDOUT" ? "TIMEOUT" : "NETWORK", httpStatus: null, permission: null };
  if (type === "StripeRateLimitError" || status === 429) return { kind: "RATE_LIMITED", httpStatus: status ?? 429, permission: null };
  if (status === 404) return { kind: "NOT_FOUND", httpStatus: 404, permission: null };
  if (type.startsWith("Stripe")) return { kind: "STRIPE_ERROR", httpStatus: status, permission: null };
  return { kind: "UNEXPECTED", httpStatus: null, permission: null };
}

/** FAIL for a definite answer from Stripe (denied, bad key, missing object); UNKNOWN for anything that could be transient. */
function failureStatus(f: Failure): CheckStatus {
  return f.kind === "PERMISSION_DENIED" || f.kind === "AUTHENTICATION_FAILED" || f.kind === "NOT_FOUND" ? "FAIL" : "UNKNOWN";
}
function failureDetail(f: Failure, what: string, permissionLabel?: string): string {
  switch (f.kind) {
    case "PERMISSION_DENIED":
      return `${what}: Stripe denied the request (403); the key needs ${permissionLabel ?? "read access"}${f.permission ? ` (Stripe permission ${f.permission})` : ""}`;
    case "AUTHENTICATION_FAILED": return `${what}: Stripe rejected the key (401: invalid, expired or revoked)`;
    case "NOT_FOUND": return `${what}: not found in this account (404)`;
    case "TIMEOUT": return `${what}: request timed out; result unknown, re-run`;
    case "NETWORK": return `${what}: could not reach Stripe; result unknown, re-run`;
    case "RATE_LIMITED": return `${what}: rate limited (429); result unknown, re-run later`;
    case "STRIPE_ERROR": return `${what}: unexpected Stripe error${f.httpStatus ? ` (HTTP ${f.httpStatus})` : ""}; result unknown`;
    default: return `${what}: unexpected error; result unknown`;
  }
}

// ------------------------------------------------------------------ checks

const PROBES: readonly { resource: ProbeResource; code: string; label: string; product: PreflightProduct | "all" }[] = [
  { resource: "checkout_sessions", code: "PERM_CHECKOUT_SESSIONS_READ", label: "Checkout Sessions: Read", product: "all" },
  { resource: "customers", code: "PERM_CUSTOMERS_READ", label: "Customers: Read", product: "all" },
  { resource: "payment_intents", code: "PERM_PAYMENT_INTENTS_READ", label: "PaymentIntents: Read", product: "all" },
  { resource: "charges", code: "PERM_CHARGES_READ", label: "Charges: Read", product: "all" },
  { resource: "refunds", code: "PERM_REFUNDS_READ", label: "Refunds: Read (Dashboard groups it with Charges)", product: "all" },
  { resource: "disputes", code: "PERM_DISPUTES_READ", label: "Disputes: Read", product: "all" },
  { resource: "events", code: "PERM_EVENTS_READ", label: "Events: Read", product: "all" },
  { resource: "subscriptions", code: "PERM_SUBSCRIPTIONS_READ", label: "Subscriptions: Read", product: "subscriptions" },
  { resource: "invoices", code: "PERM_INVOICES_READ", label: "Invoices: Read", product: "subscriptions" },
  { resource: "subscription_schedules", code: "PERM_SUBSCRIPTION_SCHEDULES_READ", label: "Subscription Schedules: Read (Billing)", product: "subscriptions" },
];

const WRITES_NEEDED: Record<PreflightProduct, string[]> = {
  premium: ["Checkout Sessions: Write", "Customers: Write", "Refunds: Write (staff refunds)"],
  subscriptions: ["Subscriptions: Write", "Subscription Schedules: Write", "Customer Portal: Write"],
};

const codeOf = (c: CatalogueCode) => c.toUpperCase();

export type PreflightConfig = { products: PreflightProduct[]; expectedAccount: string | undefined; priceIdsRaw: string | undefined };

/**
 * Runs every check. Never throws: each failure becomes a result. Network calls are made only after the key form passes, and the run
 * stops calling Stripe once the key is rejected (401).
 */
export async function runPreflightChecks(key: string, config: PreflightConfig, makeReader: (key: string) => PreflightReader): Promise<CheckResult[]> {
  const results: CheckResult[] = [];
  const add = (code: string, status: CheckStatus, reason: string, detail: string, required = true) => results.push({ code, status, required, reason, detail });

  const form = classifyKeyForm(key);
  results.push({ code: "KEY_FORM", required: true, ...KEY_FORM_RESULT[form] });
  if (form !== "restricted_live") return results; // no network call with a refused key

  // ---- configuration (no network)
  const expected = config.expectedAccount?.trim() ?? "";
  const accountConfigured = isStripeAccountId(expected);
  if (accountConfigured) add("CONFIG_ACCOUNT", "PASS", "OK", `${LIVE_ACCOUNT_ENV} set (${maskAccount(expected)})`);
  else add("CONFIG_ACCOUNT", "FAIL", expected ? "MALFORMED" : "MISSING", `${LIVE_ACCOUNT_ENV} ${expected ? "is not an acct_ id" : "is not set"}`);

  const codes = config.products.flatMap((p) => PREFLIGHT_PRODUCT_CODES[p]);
  const fp = parsePriceIds(config.priceIdsRaw);
  if (!fp) add("CONFIG_PRICE_IDS", "FAIL", config.priceIdsRaw?.trim() ? "MALFORMED" : "MISSING", `${LIVE_PRICES_ENV} ${config.priceIdsRaw?.trim() ? "is malformed (the app would refuse every product)" : "is not set"}`);
  else {
    const missing = codes.filter((c) => !fp[c]);
    if (missing.length) add("CONFIG_PRICE_IDS", "FAIL", "MISSING_CODES", `${LIVE_PRICES_ENV} lacks: ${missing.join(", ")}`);
    else add("CONFIG_PRICE_IDS", "PASS", "OK", `${LIVE_PRICES_ENV} has ${codes.join(", ")}`);
  }

  const reader = makeReader(key);
  const livemode: boolean[] = [];
  let keyRejected = false;
  const notRun = (code: string, why: string) => add(code, "UNKNOWN", "NOT_CHECKED", why);

  // ---- account (GET /v1/account)
  const ACCOUNT_SUBCHECKS = ["ACCOUNT_ID", "ACCOUNT_COUNTRY", "ACCOUNT_CURRENCY", "ACCOUNT_CHARGES_ENABLED", "ACCOUNT_PAYOUTS_ENABLED", "ACCOUNT_CAP_CARD_PAYMENTS", "ACCOUNT_CAP_TRANSFERS", "ACCOUNT_REQUIREMENTS"];
  let account: AccountView | null = null;
  let accountDenied = false;
  try {
    account = await reader.account();
    add("ACCOUNT_READ", "PASS", "OK", "GET /v1/account allowed");
  } catch (e) {
    const f = classifyStripeError(e);
    if (f.kind === "PERMISSION_DENIED") {
      accountDenied = true;
      add("ACCOUNT_READ", "FAIL", "ACCOUNT_READ_DENIED", `${failureDetail(f, "GET /v1/account", "Account: Read (the app verifies its account identity with this call)")}`);
    } else {
      if (f.kind === "AUTHENTICATION_FAILED") keyRejected = true;
      add("ACCOUNT_READ", failureStatus(f), f.kind, failureDetail(f, "GET /v1/account"));
    }
  }
  if (account) {
    if (!accountConfigured) add("ACCOUNT_ID", "FAIL", "NO_EXPECTED_ACCOUNT", `Stripe reports ${maskAccount(account.id)}; nothing configured to compare with`);
    else if (account.id === expected) add("ACCOUNT_ID", "PASS", "OK", `authenticated account ${maskAccount(account.id)} matches ${LIVE_ACCOUNT_ENV}`);
    else add("ACCOUNT_ID", "FAIL", "ACCOUNT_MISMATCH", `key belongs to ${maskAccount(account.id)}, expected ${maskAccount(expected)}`);
    if (account.country === "AU") add("ACCOUNT_COUNTRY", "PASS", "OK", "country AU");
    else add("ACCOUNT_COUNTRY", "FAIL", "COUNTRY_MISMATCH", `country ${account.country ?? "(none)"}, expected AU`);
    if (account.default_currency === "aud") add("ACCOUNT_CURRENCY", "PASS", "OK", "default currency aud");
    else add("ACCOUNT_CURRENCY", "FAIL", "CURRENCY_MISMATCH", `default currency ${account.default_currency ?? "(none)"}, expected aud`);
    if (account.charges_enabled === true) add("ACCOUNT_CHARGES_ENABLED", "PASS", "OK", "charges_enabled true");
    else add("ACCOUNT_CHARGES_ENABLED", "FAIL", "CHARGES_DISABLED", "charges_enabled is not true");
    if (account.payouts_enabled === true) add("ACCOUNT_PAYOUTS_ENABLED", "PASS", "OK", "payouts_enabled true");
    else add("ACCOUNT_PAYOUTS_ENABLED", "FAIL", "PAYOUTS_DISABLED", "payouts_enabled is not true");
    const caps = account.capabilities ?? {};
    const card = caps.card_payments;
    if (card === "active") add("ACCOUNT_CAP_CARD_PAYMENTS", "PASS", "OK", "card_payments active");
    else add("ACCOUNT_CAP_CARD_PAYMENTS", "FAIL", "CAPABILITY_INACTIVE", `card_payments ${card ?? "not reported"}`);
    const transfers = caps.transfers;
    if (transfers === "active") add("ACCOUNT_CAP_TRANSFERS", "PASS", "OK", "transfers active");
    else if (transfers === undefined) add("ACCOUNT_CAP_TRANSFERS", "WARN", "NOT_REPORTED", "transfers capability not reported for this account (not needed for direct charges; confirm payouts in the Dashboard)", false);
    else add("ACCOUNT_CAP_TRANSFERS", "FAIL", "CAPABILITY_INACTIVE", `transfers ${transfers}`);
    const r = account.requirements;
    const currently = safeRequirementNames(r?.currently_due);
    const past = safeRequirementNames(r?.past_due);
    const eventually = safeRequirementNames(r?.eventually_due);
    const disabled = r?.disabled_reason ? String(r.disabled_reason).replace(/[^a-z0-9_.]/gi, "") : null;
    if (currently.length || past.length || disabled) {
      const parts = [disabled ? `disabled_reason ${disabled}` : "", past.length ? `past_due: ${past.join(", ")}` : "", currently.length ? `currently_due: ${currently.join(", ")}` : ""].filter(Boolean);
      add("ACCOUNT_REQUIREMENTS", "FAIL", disabled ? "ACCOUNT_DISABLED" : "REQUIREMENTS_DUE", parts.join("; "));
    } else add("ACCOUNT_REQUIREMENTS", "PASS", "OK", "no currently_due or past_due requirements; not disabled");
    if (eventually.length) add("ACCOUNT_REQUIREMENTS_EVENTUALLY_DUE", "WARN", "EVENTUALLY_DUE", `eventually_due: ${eventually.join(", ")}`, false);
  } else {
    for (const c of ACCOUNT_SUBCHECKS) notRun(c, accountDenied ? "not checked: GET /v1/account denied" : "not checked: account could not be read");
  }

  // ---- prices of the requested products
  let liveAudPrices = 0;
  for (const c of codes) {
    const C = codeOf(c);
    const id = fp?.[c];
    if (keyRejected) { notRun(`PRICE_${C}`, "not checked: key rejected"); notRun(`PRICE_${C}_LOOKUP`, "not checked: key rejected"); notRun(`PRODUCT_${C}`, "not checked: key rejected"); continue; }
    if (!id) {
      add(`PRICE_${C}`, "FAIL", "NOT_CONFIGURED", `no ${c} id in ${LIVE_PRICES_ENV}`);
      add(`PRICE_${C}_LOOKUP`, "FAIL", "NOT_CONFIGURED", `no ${c} id in ${LIVE_PRICES_ENV}`);
      add(`PRODUCT_${C}`, "FAIL", "NOT_CONFIGURED", `no ${c} id in ${LIVE_PRICES_ENV}`);
      continue;
    }
    const entry = CATALOGUE.find((e) => e.code === c)!;
    const productId = PREFLIGHT_STRIPE_PRODUCTS[c]!;
    const wantType = entry.kind === "one_time" ? "one_time" : "recurring";
    const expectText = `${entry.amountCents} ${entry.currency} ${wantType}${entry.interval ? `/${entry.interval}` : ""}`;

    let price: PriceView | null = null;
    try {
      price = await reader.price(id);
    } catch (e) {
      const f = classifyStripeError(e);
      if (f.kind === "AUTHENTICATION_FAILED") keyRejected = true;
      add(`PRICE_${C}`, failureStatus(f), f.kind, failureDetail(f, `GET price (${c})`, "Prices: Read"));
    }
    if (price) {
      livemode.push(price.livemode === true);
      const problems: string[] = [];
      if (price.id !== id) problems.push("ID_MISMATCH");
      if (price.livemode !== true) problems.push("TEST_MODE");
      if (price.active !== true) problems.push("INACTIVE");
      if (price.lookup_key !== entry.lookupKey) problems.push("LOOKUP_KEY_MISMATCH");
      if (price.currency !== entry.currency) problems.push("CURRENCY_MISMATCH");
      if (price.unit_amount !== entry.amountCents || price.billing_scheme !== "per_unit" || String(price.unit_amount_decimal) !== String(entry.amountCents)) problems.push("AMOUNT_MISMATCH");
      if (price.type !== wantType) problems.push("TYPE_MISMATCH");
      if (wantType === "recurring" && (price.recurring?.interval !== entry.interval || price.recurring?.interval_count !== 1)) problems.push("INTERVAL_MISMATCH");
      const pid = typeof price.product === "string" ? price.product : price.product?.id;
      if (pid !== productId) problems.push("PRODUCT_MISMATCH");
      if (price.metadata?.mawica_catalogue_code !== c) problems.push("METADATA_MISMATCH");
      if (price.livemode === true && price.currency === "aud") liveAudPrices++;
      const observed = `${price.unit_amount ?? "?"} ${String(price.currency ?? "?").replace(/[^a-z]/gi, "")} ${price.type}${price.recurring ? `/${price.recurring.interval_count === 1 ? "" : `${price.recurring.interval_count} `}${price.recurring.interval}` : ""}${price.active ? "" : " inactive"}${price.livemode ? "" : " test-mode"}`;
      if (problems.length) add(`PRICE_${C}`, "FAIL", problems[0], `${c}: ${problems.join(", ")}; expected ${expectText}, observed ${observed}`);
      else add(`PRICE_${C}`, "PASS", "OK", `${c}: active live price, ${expectText}, lookup key and product match`);
    }

    // The runtime resolves the price by lookup key (prices.ts): it must resolve uniquely to the configured id.
    if (keyRejected) notRun(`PRICE_${C}_LOOKUP`, "not checked: key rejected");
    else {
      try {
        const found = (await reader.pricesByLookupKey(entry.lookupKey)).filter((p) => p.lookup_key === entry.lookupKey);
        for (const p of found) livemode.push(p.livemode === true);
        if (found.length === 0) add(`PRICE_${C}_LOOKUP`, "FAIL", "NOT_FOUND", `lookup key for ${c} resolves to no price`);
        else if (found.length > 1) add(`PRICE_${C}_LOOKUP`, "FAIL", "AMBIGUOUS", `lookup key for ${c} resolves to ${found.length} prices`);
        else if (found[0].id !== id) add(`PRICE_${C}_LOOKUP`, "FAIL", "FINGERPRINT_MISMATCH", `lookup key for ${c} resolves to a different price than ${LIVE_PRICES_ENV}`);
        else add(`PRICE_${C}_LOOKUP`, "PASS", "OK", `lookup key for ${c} resolves uniquely to the configured price`);
      } catch (e) {
        const f = classifyStripeError(e);
        if (f.kind === "AUTHENTICATION_FAILED") keyRejected = true;
        add(`PRICE_${C}_LOOKUP`, failureStatus(f), f.kind, failureDetail(f, `list prices by lookup key (${c})`, "Prices: Read"));
      }
    }

    if (keyRejected) notRun(`PRODUCT_${C}`, "not checked: key rejected");
    else {
      try {
        const product = await reader.product(productId);
        livemode.push(product.livemode === true);
        const problems = [product.id !== productId ? "PRODUCT_MISMATCH" : "", product.livemode !== true ? "TEST_MODE" : "", product.active !== true ? "PRODUCT_INACTIVE" : ""].filter(Boolean);
        if (problems.length) add(`PRODUCT_${C}`, "FAIL", problems[0], `product ${productId}: ${problems.join(", ")}`);
        else add(`PRODUCT_${C}`, "PASS", "OK", `product ${productId} active (live)`);
      } catch (e) {
        const f = classifyStripeError(e);
        if (f.kind === "AUTHENTICATION_FAILED") keyRejected = true;
        add(`PRODUCT_${C}`, failureStatus(f), f.kind, failureDetail(f, `GET product ${productId}`, "Products: Read"));
      }
    }
  }

  // ---- permission probes (GET list, limit 1). Writes are never probed.
  for (const p of PROBES) {
    if (p.product !== "all" && !config.products.includes(p.product)) continue;
    if (keyRejected) { notRun(p.code, "not checked: key rejected"); continue; }
    try {
      const r = await reader.probe(p.resource);
      if (r.livemode !== null) livemode.push(r.livemode);
      add(p.code, "PASS", "OK", `${p.label} allowed`);
    } catch (e) {
      const f = classifyStripeError(e);
      if (f.kind === "AUTHENTICATION_FAILED") keyRejected = true;
      add(p.code, failureStatus(f), f.kind, failureDetail(f, `list ${p.resource}`, p.label));
    }
  }
  const writes = config.products.flatMap((p) => WRITES_NEEDED[p]);
  add("PERM_WRITES_UNVERIFIED", "WARN", "DASHBOARD_CONFIRMATION_REQUIRED", `write permissions are never probed (that would need a mutation); confirm in the Dashboard that the key has exactly: ${writes.join(", ")}; everything else Read or None`, false);

  // ---- livemode of every authenticated response that carries it
  if (livemode.length === 0) add("LIVEMODE", "UNKNOWN", "NO_EVIDENCE", "no response carried a livemode flag");
  else if (livemode.every(Boolean)) add("LIVEMODE", "PASS", "OK", `all ${livemode.length} returned objects have livemode true`);
  else add("LIVEMODE", "FAIL", "TEST_MODE_OBJECT", `${livemode.filter((v) => !v).length} of ${livemode.length} returned objects are test-mode`);

  // ---- account identity summary
  if (account) {
    const idOk = results.find((r) => r.code === "ACCOUNT_ID")?.status === "PASS";
    add("ACCOUNT_IDENTITY", idOk ? "PASS" : "FAIL", idOk ? "VERIFIED" : "MISMATCH", idOk ? "verified by GET /v1/account" : "GET /v1/account does not prove the configured account");
  } else {
    const evidence = liveAudPrices > 0 ? `price evidence only: ${liveAudPrices} configured price id(s) resolve to live AUD prices in this key's account` : "no price evidence either";
    add("ACCOUNT_IDENTITY", "UNKNOWN", "UNVERIFIED", `account identity UNVERIFIED (account could not be read); ${evidence}; confirm the acct_ id in the Dashboard`);
  }
  return results;
}

// ------------------------------------------------------------------ rendering

/** Removes the key and anything shaped like a Stripe secret from a line (defence in depth: nothing should ever contain one). */
export function scrubSecrets(text: string, key?: string): string {
  let out = text;
  if (key && key.length >= 8) out = out.split(key).join("[redacted]");
  return out.replace(SECRET_SHAPE, (m) => {
    const prefix = /^(sk|rk|pk)_(live|test)_|^sk_org_|^whsec_/.exec(m)?.[0] ?? "";
    return `${prefix}[redacted]`;
  });
}

export function renderText(checks: readonly CheckResult[], products: readonly PreflightProduct[], exitCode: number): string {
  const w = Math.max(...checks.map((c) => c.code.length), 4) + 2;
  const lines = [
    "Mawica Stripe live preflight (read-only: GET requests only; no key material is printed)",
    `products: ${products.join(",")}`,
    "",
    ...checks.map((c) => `${c.status.padEnd(8)}${c.code.padEnd(w)}${c.reason.padEnd(32)}${c.detail}${c.required ? "" : " [advisory]"}`),
    "",
    `RESULT: ${exitCode === EXIT_PASS ? "PASS" : exitCode === EXIT_FAIL ? "FAIL" : "UNKNOWN"} (exit ${exitCode}); ${checks.filter((c) => c.required && c.status === "PASS").length}/${checks.filter((c) => c.required).length} required checks passed. Nothing was created or changed.`,
  ];
  return lines.join("\n");
}

export function renderJson(checks: readonly CheckResult[], products: readonly PreflightProduct[], exitCode: number): string {
  return JSON.stringify({
    tool: "stripe-live-preflight",
    readOnly: true,
    products,
    result: exitCode === EXIT_PASS ? "PASS" : exitCode === EXIT_FAIL ? "FAIL" : "UNKNOWN",
    exitCode,
    checks,
  }, null, 2);
}

// ------------------------------------------------------------------ the whole run (the script is a thin wrapper)

export type PreflightIo = {
  argv: readonly string[];
  env: Record<string, string | undefined>;
  /** Hidden-prompt reader (TTY). Must not echo. */
  promptKey: () => Promise<string>;
  makeReader: (key: string) => PreflightReader;
  out: (s: string) => void;
  err: (s: string) => void;
};

export async function runPreflight(io: PreflightIo): Promise<number> {
  const parsed = parsePreflightArgs(io.argv);
  if (!parsed.ok) {
    (parsed.help ? io.out : io.err)(parsed.message);
    return parsed.help ? EXIT_PASS : EXIT_USAGE;
  }
  const { args } = parsed;
  let key = "";
  try {
    key = (args.fromEnv ? io.env.STRIPE_SECRET_KEY ?? "" : await io.promptKey()).trim();
  } catch {
    io.err("ERROR: could not read the key from the hidden prompt (a terminal is required; or export STRIPE_SECRET_KEY and pass --from-env)");
    return EXIT_USAGE;
  }
  let checks: CheckResult[];
  try {
    checks = await runPreflightChecks(key, {
      products: args.products,
      expectedAccount: args.account ?? io.env[LIVE_ACCOUNT_ENV],
      priceIdsRaw: args.priceIds ?? io.env[LIVE_PRICES_ENV],
    }, io.makeReader);
  } catch {
    checks = [{ code: "PREFLIGHT", status: "UNKNOWN", required: true, reason: "UNEXPECTED", detail: "the preflight stopped unexpectedly; result unknown" }];
  }
  const code = exitCodeOf(checks);
  const rendered = args.json ? renderJson(checks, args.products, code) : renderText(checks, args.products, code);
  io.out(scrubSecrets(rendered, key));
  key = "";
  return code;
}
