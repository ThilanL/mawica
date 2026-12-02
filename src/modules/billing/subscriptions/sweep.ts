import "server-only";
import { db } from "@/lib/db";
import { CHECKOUT_LIFETIME_MS } from "@/modules/billing/checkout/premium-pass";
import { SWEEP_BATCH, SWEEP_MIN_AGE_MS, type SweepOptions, type SweepSummary } from "@/modules/billing/checkout/sweep";
import { stripeGateway } from "@/modules/billing/stripe-gateway";
import { applySubscriptionCheckoutSession, syncSubscription } from "@/modules/billing/subscriptions/adapter";

/**
 * E2C: the safety net for missed or delayed subscription webhooks (master plan §5). Same adapter and locks as the webhook, so the
 * two can run at the same time without double effects. Never runs automatically: invoked by script (`npm run billing:sweep --
 * subscriptions`) or tests. Errors are counted (never logged with identifiers); the next run retries.
 *  1. subscription checkout attempts still OPEN after five minutes → their session's state (complete → subscription synced; expired → closed);
 *     attempts that never recorded a session are closed once they could no longer be payable (NO_SESSION);
 *  2. every subscription that has not ENDED → re-synced from Stripe (renewals, failures, cancellations, suspension, end).
 */
export async function reconcileSubscriptions(opts: SweepOptions = {}): Promise<SweepSummary> {
  const now = opts.now ?? new Date();
  const summary: SweepSummary = { checked: 0, outcomes: {}, errors: 0 };
  const tally = (k: string) => { summary.outcomes[k] = (summary.outcomes[k] ?? 0) + 1; };
  const scope = opts.accountId ?? null;

  const closed = await db.$executeRaw`
    UPDATE "SubscriptionCheckout" SET status = 'EXPIRED', "statusReason" = 'NO_SESSION', "updatedAt" = now()
     WHERE status = 'OPEN' AND "stripeCheckoutSessionId" IS NULL AND "createdAt" < ${new Date(now.getTime() - CHECKOUT_LIFETIME_MS - SWEEP_MIN_AGE_MS)}
       AND (${scope}::uuid IS NULL OR "accountId" = ${scope}::uuid)`;
  if (closed) summary.outcomes.NO_SESSION = closed;

  const attempts = await db.$queryRaw<{ sessionId: string }[]>`
    SELECT "stripeCheckoutSessionId" AS "sessionId" FROM "SubscriptionCheckout"
     WHERE status = 'OPEN' AND "stripeCheckoutSessionId" IS NOT NULL AND "createdAt" < ${new Date(now.getTime() - SWEEP_MIN_AGE_MS)}
       AND (${scope}::uuid IS NULL OR "accountId" = ${scope}::uuid)
     ORDER BY "createdAt" LIMIT ${opts.limit ?? SWEEP_BATCH}`;
  for (const { sessionId } of attempts) {
    summary.checked++;
    try {
      const session = await stripeGateway().retrieveCheckoutSession(sessionId);
      const r = await db.$transaction((tx) => applySubscriptionCheckoutSession(tx, session, { eventAt: now, now }), { timeout: 30_000, maxWait: 15_000 });
      tally(r.outcome);
    } catch {
      summary.errors++;
    }
  }

  const subs = await db.$queryRaw<{ ref: string }[]>`
    SELECT "stripeSubscriptionId" AS ref FROM "BillingSubscription"
     WHERE "entitlementState" <> 'ENDED' AND livemode = false AND (${scope}::uuid IS NULL OR "accountId" = ${scope}::uuid)
     ORDER BY "updatedAt" LIMIT ${opts.limit ?? SWEEP_BATCH}`;
  for (const { ref } of subs) {
    summary.checked++;
    try {
      const r = await db.$transaction((tx) => syncSubscription(tx, ref, { eventAt: now, now }), { timeout: 30_000, maxWait: 15_000 });
      tally(r.outcome);
    } catch {
      summary.errors++;
    }
  }
  return summary;
}
