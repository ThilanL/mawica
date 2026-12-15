/**
 * PG2B (N-2): the ONE definition of a valid Stripe account id for Mawica's configuration (MAWICA_STRIPE_LIVE_ACCOUNT, the live
 * preflight's expected account). No imports and no server-only marker, so the runtime checks, the preflight and the infrastructure
 * parity tests share it. The same rule is used by infra/production/prod.sh (ACCT_RE) and bounds the ARM parameters
 * (billing.json stripeLiveAccount: min/max length; app.json stripeLiveAccount: max length, empty = live billing off).
 * tests/pg2b-billing-config-guards.test.ts keeps all of them equal.
 */
export const STRIPE_ACCOUNT_ID_PREFIX = "acct_";
export const STRIPE_ACCOUNT_ID_MIN_SUFFIX = 16;
export const STRIPE_ACCOUNT_ID_MAX_SUFFIX = 32;
export const STRIPE_ACCOUNT_ID_RE = /^acct_[A-Za-z0-9]{16,32}$/;

export function isStripeAccountId(value: string | undefined | null): value is string {
  return typeof value === "string" && STRIPE_ACCOUNT_ID_RE.test(value);
}
