/**
 * P2B (WP-L, owner directive 10 December 2026): the ONE source of the billing mode for this process.
 *
 * Every billing rule that used to say "must be sandbox" now says "must match this environment's mode". The mode follows from the
 * deployment only, never from a request, a key prefix or a Stripe object:
 *
 *   MAWICA_DEPLOY_ENV unset / "local"   → test (sandbox)
 *   MAWICA_DEPLOY_ENV "staging"         → test (sandbox)
 *   MAWICA_DEPLOY_ENV "production"      → live
 *   anything else                       → null: billing is disabled (fail closed), the free service is unaffected
 *
 * So a sandbox environment refuses live keys, live events and live objects, and production refuses sandbox ones. Whether billing may
 * actually run in an environment is decided elsewhere (config.ts for the key, readiness.ts for authenticated account verification,
 * purchase-gate.ts for purchases and management). The database enforces the same rule independently (BillingEnvironment trigger).
 *
 * Tests only: MAWICA_TEST_BILLING_MODE=live-simulated (honoured only under the test runner) runs the suite as if in live mode, against
 * the fake gateway; the real gateway refuses every call under the test runner, so no live Stripe call is possible.
 */

export type BillingMode = "test" | "live";
export type DeployEnv = "local" | "staging" | "production";
type Env = Record<string, string | undefined>;

export function deployEnvOf(env: Env = process.env): DeployEnv | null {
  const d = env.MAWICA_DEPLOY_ENV?.trim();
  if (!d || d === "local") return "local";
  if (d === "staging" || d === "production") return d;
  return null;
}

function liveSimulated(env: Env): boolean {
  return env.MAWICA_TEST_BILLING_MODE === "live-simulated" && (env.VITEST !== undefined || env.NODE_ENV === "test");
}

/** The mode this deployment must use, or null when the deployment is not recognised (billing disabled). */
export function expectedBillingMode(env: Env = process.env): BillingMode | null {
  const d = deployEnvOf(env);
  if (!d) return null;
  if (liveSimulated(env) && d === "local") return "live";
  return d === "production" ? "live" : "test";
}

/**
 * The `livemode` value every record this process writes or reads must carry. For an unrecognised deployment it returns false, but
 * nothing can be written there: resolveStripeApiConfig is disabled (no Stripe object ever arrives) and modeMatches refuses everything.
 */
export function billingLivemode(env: Env = process.env): boolean {
  return expectedBillingMode(env) === "live";
}

/** True only when an object's (or event's) `livemode` matches this deployment's mode. Unknown deployment → false. */
export function modeMatches(livemode: unknown, env: Env = process.env): boolean {
  const m = expectedBillingMode(env);
  return m !== null && typeof livemode === "boolean" && livemode === (m === "live");
}

/** The refusal outcome for a mismatched object, named after what arrived (kept stable for logs and existing tests). */
export function mismatchOutcome(livemode: unknown): "LIVE_MODE" | "TEST_MODE" {
  return livemode === true ? "LIVE_MODE" : "TEST_MODE";
}
