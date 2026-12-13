import "server-only";
import { db } from "@/lib/db";
import { resolveStripeApiConfig } from "@/modules/billing/config";
import { PAYMENT_GATES } from "@/modules/billing/flags";
import { deployEnvOf, expectedBillingMode } from "@/modules/billing/mode";
import { productionEnvironmentCheck, verifyProductionAccount } from "@/modules/billing/readiness";
import { stagingOperationsCheck, verifyStagingAccount } from "@/modules/billing/staging-sandbox";

/**
 * P2D: "is this environment's billing mode known and verified" for the operator billing commands, behind a small interface so tests
 * can inject a status. Built on P2B (mode.ts, readiness.ts); there is no second mode source here:
 *  - the mode is expectedBillingMode() (the deployment decides; unknown deployment → disabled);
 *  - production: the shared production readiness (host, live key, configured live account, live payments in code) AND Stripe's
 *    authenticated confirmation of that account (verifyProductionAccount);
 *  - staging: the staging conditions and the authoritative sandbox account (unchanged);
 *  - everywhere: this database's BillingEnvironment row must already be in the same mode. Before `billing mode set-live` a production
 *    database is still sandbox, so every billing command except `billing mode …` is refused there.
 *
 * Read-only commands and database-only refund steps (request, approve, reject, cancel) need a non-disabled mode; anything that calls
 * Stripe (submit, recovery, the Stripe side of the finance report, reconcile) also needs `stripe: true`.
 */
export type BillingEnvironmentStatus = { mode: "sandbox" | "live" | "disabled"; stripe: boolean; reason: string };
export interface BillingEnvironmentPort {
  status(opsEnv: "production" | "staging" | "test", env: Record<string, string | undefined>): Promise<BillingEnvironmentStatus>;
}

const disabled = (reason: string): BillingEnvironmentStatus => ({ mode: "disabled", stripe: false, reason });

async function databaseMode(): Promise<"sandbox" | "live"> {
  const row = await db.billingEnvironment.findUniqueOrThrow({ where: { id: 1 } });
  return row.livemode === true ? "live" : "sandbox";
}

export const billingEnvironment: BillingEnvironmentPort = {
  async status(opsEnv, env) {
    const expected = expectedBillingMode(env);
    if (!expected) return disabled("UNKNOWN_DEPLOYMENT");
    const deploy = deployEnvOf(env);
    // The operator CLI's own environment (--env) and the deployment must agree: a production ops run is a production deployment.
    if ((opsEnv === "production") !== (deploy === "production")) return disabled("DEPLOYMENT_MISMATCH");
    const mode = expected === "live" ? "live" : "sandbox";
    if ((await databaseMode()) !== mode) return disabled(mode === "live" ? "DATABASE_NOT_LIVE" : "DATABASE_NOT_SANDBOX");

    if (deploy === "production") {
      const prod = productionEnvironmentCheck(env);
      if (!prod.ok) return disabled(`PRODUCTION_${prod.reason}`);
      return (await verifyProductionAccount(env)) ? { mode: "live", stripe: true, reason: "PRODUCTION_VERIFIED" } : disabled("PRODUCTION_ACCOUNT_UNVERIFIED");
    }
    if (PAYMENT_GATES.livePayments) return disabled("LIVE_PAYMENTS_OUTSIDE_PRODUCTION");
    if (deploy === "staging") {
      const ops = stagingOperationsCheck(env);
      if (!ops.ok) return disabled(`STAGING_${ops.reason}`);
      return (await verifyStagingAccount(env)) ? { mode: "sandbox", stripe: true, reason: "STAGING_VERIFIED" } : disabled("STAGING_ACCOUNT_UNVERIFIED");
    }
    return { mode, stripe: resolveStripeApiConfig(env).enabled, reason: "LOCAL_TEST" };
  },
};
