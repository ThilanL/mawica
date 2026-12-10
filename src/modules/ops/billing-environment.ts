import "server-only";
import { resolveStripeApiConfig } from "@/modules/billing/config";
import { PAYMENT_GATES } from "@/modules/billing/flags";
import { stagingOperationsCheck, verifyStagingAccount } from "@/modules/billing/staging-sandbox";

/**
 * P2D: "is this environment's billing mode known and verified" for the operator billing commands, behind a small interface.
 *
 * MERGE NOTE (Stream A / P2B): this is a LOCAL PLACEHOLDER. P2B adds `billingMode()` in src/modules/billing/mode.ts (one mode source,
 * live verification for production). When both branches are merged, replace `placeholderBillingEnvironment` with an adapter over
 * `billingMode()` and delete the placeholder; the CLI depends only on `BillingEnvironmentPort`. Until then production is reported as
 * DISABLED, so no production billing operation (refund submission, payment recovery) can run from this branch.
 *
 * Read-only commands and database-only refund steps (request, approve, reject, cancel) need `database: true`; anything that calls
 * Stripe (submit, recovery, the Stripe side of the finance report) needs `stripe: true`.
 */
export type BillingEnvironmentStatus = { mode: "sandbox" | "live" | "disabled"; stripe: boolean; reason: string };
export interface BillingEnvironmentPort {
  status(opsEnv: "production" | "staging" | "test", env: Record<string, string | undefined>): Promise<BillingEnvironmentStatus>;
}

export const placeholderBillingEnvironment: BillingEnvironmentPort = {
  async status(opsEnv, env) {
    if (PAYMENT_GATES.livePayments) return { mode: "disabled", stripe: false, reason: "LIVE_PAYMENTS_PENDING_P2B" };
    if (opsEnv === "production") {
      // TODO(P2B merge): return billingMode() — live and verified (P2B §2.2) — instead of refusing.
      return { mode: "disabled", stripe: false, reason: "PRODUCTION_MODE_PENDING_P2B" };
    }
    if (opsEnv === "staging") {
      const ops = stagingOperationsCheck(env);
      if (!ops.ok) return { mode: "disabled", stripe: false, reason: `STAGING_${ops.reason}` };
      return (await verifyStagingAccount(env)) ? { mode: "sandbox", stripe: true, reason: "STAGING_VERIFIED" } : { mode: "disabled", stripe: false, reason: "STAGING_ACCOUNT_UNVERIFIED" };
    }
    return { mode: "sandbox", stripe: resolveStripeApiConfig(env).enabled, reason: "LOCAL_TEST" };
  },
};
