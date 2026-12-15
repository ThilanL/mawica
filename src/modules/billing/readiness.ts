import "server-only";
import { resolveStripeApiConfig } from "@/modules/billing/config";
import { PAYMENT_GATES } from "@/modules/billing/flags";
import { deployEnvOf } from "@/modules/billing/mode";
import { isStripeAccountId } from "@/modules/billing/account-id";

/**
 * P2B (WP-L, owner directive 10 December 2026): PRODUCTION billing readiness, split so that each capability depends only on what it
 * really needs. Local and staging keep their own paths (purchase-gate.ts D-1, staging-sandbox.ts C-1); nothing here applies to them.
 *
 *  1. Shared environment readiness (`productionEnvironmentCheck` + `productionAccountVerified`): the production deployment on
 *     https://www.mawica.com, a restricted LIVE key (rk_live_), the configured live account, live payments enabled in code, no
 *     test-only switch, AND the account identity proven by Stripe's authenticated response (GET /v1/account with this key returns the
 *     configured account id, country AU, currency AUD, charges enabled). The key prefix alone never suffices.
 *     → enough for webhooks, reconciliation, refunds, disputes, deletion and existing customers' management.
 *  2. Premium Pass readiness (`productionProductVerified("premium")`): shared, plus the premium_card price resolves by lookup key to the
 *     configured live price id with the catalogue's exact amount, currency and type. It never depends on the Plus prices.
 *  3. Subscription readiness (`productionProductVerified("subscriptions")`): shared, plus plus_month and plus_year likewise.
 *  4. New purchase availability: the product's readiness AND the kill switch (purchase-gate.ts).
 *  5. Existing customer management: shared readiness and the product's code gate; never the kill switch, never price availability.
 *  6. Webhook and reconciliation availability: the key and signing secret for this mode only (no gates, no switch, no product).
 *
 * Every verification is cached (6 h when good, 5 min retry when bad) and fails closed; nothing here logs ids, keys or amounts.
 */

type Env = Record<string, string | undefined>;

export const PRODUCTION_ORIGIN = "https://www.mawica.com";
/** The live account id is configuration, not a secret (P3 owner checklist). */
export const LIVE_ACCOUNT_ENV = "MAWICA_STRIPE_LIVE_ACCOUNT";
/** Comma-separated `code=price_…` fingerprints of the live prices (configuration, not secrets), set after P3 provisioning. */
export const LIVE_PRICES_ENV = "MAWICA_STRIPE_LIVE_PRICE_IDS";
const PRICE_RE = /^price_[A-Za-z0-9]{8,64}$/;

export type ProductionRefusal = "NOT_PRODUCTION" | "HOST" | "KEY" | "ACCOUNT_CONFIG" | "LIVE_PAYMENTS_OFF" | "TEST_ONLY_SWITCH";
export type ProductionCheck = { ok: true; account: string } | { ok: false; reason: ProductionRefusal };
export type BillingProduct = "premium" | "subscriptions";
export const PRODUCT_CODES: Readonly<Record<BillingProduct, readonly ("premium_card" | "plus_month" | "plus_year")[]>> = Object.freeze({
  premium: ["premium_card"],
  subscriptions: ["plus_month", "plus_year"],
});

/** Shared readiness, synchronous part (no network). */
export function productionEnvironmentCheck(env: Env = process.env): ProductionCheck {
  if (deployEnvOf(env) !== "production") return { ok: false, reason: "NOT_PRODUCTION" };
  if (env.NEXT_PUBLIC_SITE_URL !== PRODUCTION_ORIGIN || env.BETTER_AUTH_URL !== PRODUCTION_ORIGIN) return { ok: false, reason: "HOST" };
  const key = resolveStripeApiConfig(env);
  if (!key.enabled || key.mode !== "live") return { ok: false, reason: "KEY" };
  const account = env[LIVE_ACCOUNT_ENV]?.trim() ?? "";
  if (!isStripeAccountId(account)) return { ok: false, reason: "ACCOUNT_CONFIG" };
  if (!PAYMENT_GATES.livePayments) return { ok: false, reason: "LIVE_PAYMENTS_OFF" };
  if (env.MAWICA_ENV !== undefined || (env.STRIPE_TEST_CLOCK_ID ?? "") !== "" || env.MAWICA_TEST_BILLING_MODE !== undefined) return { ok: false, reason: "TEST_ONLY_SWITCH" };
  return { ok: true, account };
}

/** The configured live price fingerprints, or null when missing or malformed (fail closed). */
export function livePriceFingerprints(env: Env = process.env): Partial<Record<string, string>> | null {
  const raw = env[LIVE_PRICES_ENV]?.trim();
  if (!raw) return null;
  const out: Record<string, string> = {};
  for (const part of raw.split(",")) {
    const [code, id, extra] = part.split("=").map((s) => s.trim());
    if (extra !== undefined || !code || !id || !PRICE_RE.test(id) || out[code]) return null;
    out[code] = id;
  }
  return out;
}

// ------------------------------------------------------------------ authenticated verification (cached)

export const READY_OK_TTL_MS = 6 * 60 * 60_000;
export const READY_RETRY_MS = 5 * 60_000;
type Verdict = { ok: boolean; at: number; tag: string };
const verdicts = new Map<string, Verdict>();
const inflight = new Map<string, Promise<boolean>>();

/** A fingerprint of the configuration a verdict was made for (never the key): any change needs a new verification. */
function tagOf(env: Env): string {
  const k = env.STRIPE_SECRET_KEY?.trim() ?? "";
  return `${k.length}:${k.slice(-4)}|${env[LIVE_ACCOUNT_ENV] ?? ""}|${env[LIVE_PRICES_ENV] ?? ""}`;
}

function fresh(name: string, env: Env, now: number): boolean {
  const v = verdicts.get(name);
  return !!v && v.ok && v.tag === tagOf(env) && now - v.at < READY_OK_TTL_MS;
}

async function cached(name: string, env: Env, now: number, run: () => Promise<boolean>): Promise<boolean> {
  const v = verdicts.get(name);
  if (v && v.tag === tagOf(env)) {
    if (v.ok && now - v.at < READY_OK_TTL_MS) return true;
    if (!v.ok && now - v.at < READY_RETRY_MS) return false;
  }
  let p = inflight.get(name);
  if (!p) {
    p = (async () => {
      let ok = false;
      try { ok = await run(); } catch { ok = false; }
      verdicts.set(name, { ok, at: now, tag: tagOf(env) });
      console.info(JSON.stringify({ event: "billing_readiness", check: name, ok })); // no ids, keys or amounts
      return ok;
    })().finally(() => inflight.delete(name));
    inflight.set(name, p);
  }
  return p;
}

/** Shared readiness: the key's account, as Stripe itself reports it, is the configured live account (AU, AUD, charges enabled). */
export async function verifyProductionAccount(env: Env = process.env, now: number = Date.now()): Promise<boolean> {
  const c = productionEnvironmentCheck(env);
  if (!c.ok) return false;
  return cached("account", env, now, async () => {
    const { stripeGateway } = await import("@/modules/billing/stripe-gateway"); // lazy: gateway → purchase-gate → here
    const a = await stripeGateway().retrieveOwnAccount();
    return a.id === c.account && a.country === "AU" && a.default_currency === "aud" && a.charges_enabled === true;
  });
}

/** Product readiness: every price of the product resolves (lookup key, amount, currency, type, product) to its configured live id. */
export async function verifyProductionProduct(product: BillingProduct, env: Env = process.env, now: number = Date.now()): Promise<boolean> {
  if (!(await verifyProductionAccount(env, now))) return false;
  const fp = livePriceFingerprints(env);
  if (!fp) return false;
  return cached(product, env, now, async () => {
    const { resolveCataloguePrice } = await import("@/modules/billing/prices");
    for (const code of PRODUCT_CODES[product]) {
      if (!fp[code] || (await resolveCataloguePrice(code, now)).priceId !== fp[code]) return false;
    }
    return true;
  });
}

/** Synchronous views for the gates (call `prepareProductionBilling` first, as pages and routes do). */
export function productionAccountVerified(env: Env = process.env, now: number = Date.now()): boolean {
  return productionEnvironmentCheck(env).ok && fresh("account", env, now);
}
export function productionProductVerified(product: BillingProduct, env: Env = process.env, now: number = Date.now()): boolean {
  return productionAccountVerified(env, now) && fresh(product, env, now);
}

/** Runs the cached verifications where the production conditions hold. Each product is verified independently. */
export async function prepareProductionBilling(env: Env = process.env): Promise<void> {
  if (!productionEnvironmentCheck(env).ok) return;
  if (!(await verifyProductionAccount(env))) return;
  await Promise.all([
    PAYMENT_GATES.premiumPurchases ? verifyProductionProduct("premium", env) : Promise.resolve(false),
    PAYMENT_GATES.subscriptions ? verifyProductionProduct("subscriptions", env) : Promise.resolve(false),
  ]);
}

/** Tests only. */
export function __resetProductionReadinessForTests(): void {
  verdicts.clear();
  inflight.clear();
}
