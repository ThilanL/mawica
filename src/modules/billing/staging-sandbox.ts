import "server-only";
import { resolveStripeApiConfig } from "@/modules/billing/config";
import { PAYMENT_GATES, type PaymentGate } from "@/modules/billing/flags";
import { errorCause, type ErrorCause } from "@/modules/billing/monitoring";

/**
 * C-1 / C-2 (owner-approved 3 December 2026; MAWICA-BILLING-STAGING-DEPLOYMENT-PLAN.md §2): the explicitly authorised STAGING sandbox
 * purchase mode. The committed gate constants stay `false`; staging purchasing is opened only by environment, and only when EVERY
 * condition below holds. Anything missing, malformed or inconsistent keeps purchasing closed (fail closed). It never reads request
 * headers: the host, identity and switches come only from the server's own environment.
 *
 *  1. MAWICA_DEPLOY_ENV is exactly "staging".
 *  2. The site URLs (NEXT_PUBLIC_SITE_URL and BETTER_AUTH_URL) are both exactly https://staging.mawica.com.
 *  3. STRIPE_SECRET_KEY is a restricted sandbox key (rk_test_) whose embedded account is the authoritative sandbox.
 *  4. Live payments are off (code constant) and no test-only switch is present (MAWICA_ENV=local, STRIPE_TEST_CLOCK_ID).
 *  5. The authoritative account is verified against Stripe: the catalogue prices it returns are exactly the E2A-provisioned sandbox
 *     prices (verifyStagingAccount; cached; fails closed).
 *  6. MAWICA_STAGING_SANDBOX_PAYMENTS is exactly "1" (the switch for the test window; default off).
 *  7. MAWICA_STAGING_GATES names only checkout, premiumPurchases and subscriptions (anything else refuses the whole list).
 *  8. MAWICA_STAGING_PURCHASE_ALLOWLIST holds at least one valid email; only those verified users may reach any billing surface.
 * Conditions 1–5 alone ("staging operations") let the scheduled reconciliation read Stripe even while purchasing is closed.
 * The local sandbox path (purchaseRuntimeAllowed) is separate and unchanged; the two can never both apply (1 vs. "unset or local").
 */

export const STAGING_ORIGIN = "https://staging.mawica.com";
/** The owner-designated sandbox (2 December 2026). Not secret; also in scripts/stripe-sandbox.mts (a test keeps them equal). */
export const AUTHORITATIVE_SANDBOX_ACCOUNT = "acct_1UenarLaifZsdpf9";
/**
 * The prices provisioned in E2A on the authoritative sandbox (STRIPE-E2A-CATALOGUE-PROVISIONING-REPORT.md). Verification fingerprints
 * ONLY: compared with what the configured key returns, never sent to Stripe and never used to charge (prices are always resolved by
 * lookup key, prices.ts).
 */
export const SANDBOX_PRICE_FINGERPRINTS = Object.freeze({
  premium_card: "price_1Ui8sJLaifZsdpf9Nsc3dP3v",
  plus_month: "price_1Ui8sKLaifZsdpf90ekoEQGw",
  plus_year: "price_1Ui8sLLaifZsdpf9LfUjMuTD",
} as const);
export const STAGING_OPENABLE_GATES = ["checkout", "premiumPurchases", "subscriptions"] as const satisfies readonly PaymentGate[];
type OpenableGate = (typeof STAGING_OPENABLE_GATES)[number];

type Env = Record<string, string | undefined>;
export type StagingRefusal =
  | "NOT_STAGING" | "HOST" | "KEY" | "ACCOUNT" | "LIVE_PAYMENTS" | "TEST_ONLY_SWITCH" | "SWITCH_OFF" | "SWITCH_MALFORMED" | "GATES" | "ALLOWLIST";
export type StagingCheck = { ok: true } | { ok: false; reason: StagingRefusal };
export type StagingPurchaseConfig = { ok: true; gates: ReadonlySet<OpenableGate>; allowlist: ReadonlySet<string> } | { ok: false; reason: StagingRefusal };

const EMAIL_RE = /^[^\s@,]{1,64}@[^\s@,]{1,190}\.[a-z]{2,24}$/;

/** The account a restricted key belongs to (Stripe embeds it after `rk_test_5`), or null. The key itself is never returned or logged. */
function keyAccount(key: string): string | null {
  const m = /^rk_test_5([A-Za-z0-9]{16})/.exec(key);
  return m ? `acct_${m[1]}` : null;
}

/** Conditions 1–4 (pure, synchronous): the process is the staging deployment, on the sandbox, with nothing test-only switched on. */
export function stagingOperationsCheck(env: Env = process.env): StagingCheck {
  if (env.MAWICA_DEPLOY_ENV !== "staging") return { ok: false, reason: "NOT_STAGING" };
  if (env.NEXT_PUBLIC_SITE_URL !== STAGING_ORIGIN || env.BETTER_AUTH_URL !== STAGING_ORIGIN) return { ok: false, reason: "HOST" };
  const stripe = resolveStripeApiConfig(env);
  if (!stripe.enabled) return { ok: false, reason: "KEY" };
  if (keyAccount(stripe.secretKey) !== AUTHORITATIVE_SANDBOX_ACCOUNT) return { ok: false, reason: "ACCOUNT" };
  if (PAYMENT_GATES.livePayments) return { ok: false, reason: "LIVE_PAYMENTS" };
  if (env.MAWICA_ENV !== undefined || (env.STRIPE_TEST_CLOCK_ID ?? "") !== "") return { ok: false, reason: "TEST_ONLY_SWITCH" };
  return { ok: true };
}

/** Conditions 1–4 and 6–8 (pure). Condition 5 is the cached verification below. */
export function stagingPurchaseConfig(env: Env = process.env): StagingPurchaseConfig {
  const ops = stagingOperationsCheck(env);
  if (!ops.ok) return ops;
  const sw = env.MAWICA_STAGING_SANDBOX_PAYMENTS;
  if (sw === undefined || sw === "" || sw === "0") return { ok: false, reason: "SWITCH_OFF" };
  if (sw !== "1") return { ok: false, reason: "SWITCH_MALFORMED" };
  const names = (env.MAWICA_STAGING_GATES ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (names.length === 0 || names.some((n) => !(STAGING_OPENABLE_GATES as readonly string[]).includes(n))) return { ok: false, reason: "GATES" };
  const emails = (env.MAWICA_STAGING_PURCHASE_ALLOWLIST ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (emails.length === 0 || emails.some((e) => !EMAIL_RE.test(e))) return { ok: false, reason: "ALLOWLIST" };
  return { ok: true, gates: new Set(names as OpenableGate[]), allowlist: new Set(emails) };
}

// ------------------------------------------------------------------ condition 5: authoritative account verification (cached)

export const VERIFY_OK_TTL_MS = 6 * 60 * 60_000;
export const VERIFY_RETRY_MS = 5 * 60_000;
let verification: { ok: boolean; at: number; key: string; cause: VerificationCause | null } | null = null;
/** Phase 3A: why the last verification for the current key failed: "MISMATCH" (Stripe answered, the prices are not the authoritative
 *  sandbox's) or a sanitised error category (Stripe could not be read). Reporting only: the verdict and its caching are unchanged. */
export type VerificationCause = "MISMATCH" | ErrorCause;
let inflight: Promise<boolean> | null = null;

/** A fingerprint of the configured key (never the key): a new key needs a new verification. */
function keyTag(env: Env): string {
  const k = env.STRIPE_SECRET_KEY?.trim() ?? "";
  return `${k.length}:${k.slice(-4)}`;
}

/** True while a successful verification for the current key is fresh. Synchronous, so the sync gates can use it. */
export function stagingAccountVerified(env: Env = process.env, now: number = Date.now()): boolean {
  return !!verification && verification.ok && verification.key === keyTag(env) && now - verification.at < VERIFY_OK_TTL_MS;
}

/**
 * Verifies, against Stripe, that the configured key sees exactly the E2A sandbox prices (and so is on the authoritative account). Only
 * runs where conditions 1–4 hold. A failure is cached for VERIFY_RETRY_MS so a misconfigured staging deployment cannot hammer Stripe.
 */
export async function verifyStagingAccount(env: Env = process.env, now: number = Date.now()): Promise<boolean> {
  if (!stagingOperationsCheck(env).ok) return false;
  if (verification && verification.key === keyTag(env)) {
    if (verification.ok && now - verification.at < VERIFY_OK_TTL_MS) return true;
    if (!verification.ok && now - verification.at < VERIFY_RETRY_MS) return false;
  }
  inflight ??= (async () => {
    let ok = false;
    let cause: VerificationCause | null = null;
    try {
      const { resolveCataloguePrice } = await import("@/modules/billing/prices"); // lazy: prices → gateway → purchase-gate → here
      ok = true;
      for (const [code, expected] of Object.entries(SANDBOX_PRICE_FINGERPRINTS) as [keyof typeof SANDBOX_PRICE_FINGERPRINTS, string][]) {
        if ((await resolveCataloguePrice(code, now)).priceId !== expected) ok = false;
      }
      if (!ok) cause = "MISMATCH";
    } catch (e) {
      ok = false;
      cause = errorCause(e);
    }
    verification = { ok, at: now, key: keyTag(env), cause };
    console.info(JSON.stringify({ event: "staging_sandbox_verification", ok })); // no ids, keys or amounts
    return ok;
  })().finally(() => { inflight = null; });
  return inflight;
}

/** Phase 3A: the cause of the last failed verification of the current key, for monitoring; null when none failed or the key changed. */
export function stagingVerificationCause(env: Env = process.env): VerificationCause | null {
  return verification && !verification.ok && verification.key === keyTag(env) ? verification.cause : null;
}

/** Called by billing pages and routes before the synchronous gates: verifies once (cached) where staging operations apply. */
export async function prepareStagingSandbox(env: Env = process.env): Promise<void> {
  if (env.MAWICA_DEPLOY_ENV === "staging" && stagingPurchaseConfig(env).ok) await verifyStagingAccount(env);
  // P2B: the same hook (called by every billing page and route before the synchronous gates) prepares production readiness.
  if (env.MAWICA_DEPLOY_ENV === "production") {
    const { prepareProductionBilling } = await import("@/modules/billing/readiness");
    await prepareProductionBilling(env);
  }
}

/** Staging purchase path for a set of gates: all eight conditions. */
export function stagingPurchaseOpen(names: readonly PaymentGate[], env: Env = process.env): boolean {
  const c = stagingPurchaseConfig(env);
  return c.ok && stagingAccountVerified(env) && names.every((n) => (c.gates as ReadonlySet<string>).has(n));
}

/**
 * Condition 8 for one user. Outside staging this is always true (the local sandbox has no allowlist). In staging the user must be
 * email-verified and on the allowlist; a missing or invalid allowlist refuses everyone.
 */
export function stagingUserAllowed(user: { email: string; emailVerified: boolean } | null, env: Env = process.env): boolean {
  if (env.MAWICA_DEPLOY_ENV === "production") return productionUserAllowed(user, env);
  if (env.MAWICA_DEPLOY_ENV !== "staging") return true;
  const c = stagingPurchaseConfig(env);
  return !!user && user.emailVerified && c.ok && c.allowlist.has(user.email.trim().toLowerCase());
}

/**
 * P2B controlled live acceptance (P4): while MAWICA_PURCHASE_ALLOWLIST is set in production, only those email-verified users reach any
 * billing surface (others get the same 404 as a closed gate). Unset = everyone (public release). Set but empty or malformed = nobody.
 */
export const PRODUCTION_ALLOWLIST_ENV = "MAWICA_PURCHASE_ALLOWLIST";
export function productionUserAllowed(user: { email: string; emailVerified: boolean } | null, env: Env = process.env): boolean {
  const raw = env[PRODUCTION_ALLOWLIST_ENV];
  if (raw === undefined) return true;
  const emails = raw.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (emails.length === 0 || emails.some((e) => !EMAIL_RE.test(e))) return false;
  return !!user && user.emailVerified && emails.includes(user.email.trim().toLowerCase());
}

/** Tests only. */
export function __resetStagingVerificationForTests(): void {
  verification = null;
  inflight = null;
}
