import "server-only";
import { db } from "@/lib/db";
import { CHECKOUT_LIFETIME_MS } from "@/modules/billing/checkout/premium-pass";
import { SWEEP_BATCH, SWEEP_MIN_AGE_MS, type SweepOptions, type SweepSummary } from "@/modules/billing/checkout/sweep";
import { stripeGateway } from "@/modules/billing/stripe-gateway";
import { syncSubscription, syncSubscriptionCheckoutSession } from "@/modules/billing/subscriptions/adapter";
import { releaseOrphanSchedule, stripeCancellationAdapter, submitChange } from "@/modules/billing/subscriptions/provider";
import { failUnsubmittedChange } from "@/modules/billing/switching";
import { billingLivemode } from "@/modules/billing/mode";

/** E2D: an unsubmitted change is retried for this long, then closed as FAILED (the customer can request again). */
export const CHANGE_SUBMIT_GIVE_UP_MS = 24 * 3_600_000;

/**
 * E2C: the safety net for missed or delayed subscription webhooks (master plan §5). Same adapter and locks as the webhook, so the
 * two can run at the same time without double effects. Never runs automatically: invoked by script (`npm run billing:sweep --
 * subscriptions`) or tests. Errors are counted (never logged with identifiers); the next run retries.
 *  1. subscription checkout attempts still OPEN after five minutes → their session's state (complete → subscription synced; expired → closed);
 *     attempts that never recorded a session are closed once they could no longer be payable (NO_SESSION);
 *  2. every subscription that has not ENDED → re-synced from Stripe (renewals, failures, cancellations, suspension, end), including
 *     its older paid invoices not yet recorded as payments (P2C D4);
 *  3. E2D: open changes Stripe has not confirmed after five minutes → sent again (Stripe's state is checked first, so nothing repeats);
 *     after a day of failures → FAILED; Mawica schedules no open change needs any more → released;
 *  4. E2E: a subscription whose coverage a verified refund ended (END_COVERAGE_NOW, ended in the last 35 days) is cancelled at Stripe if
 *     Stripe still has it running (the refund path records the end without a network call inside its transaction).
 */
export const REFUND_END_CHECK_DAYS = 35;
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
      const r = await syncSubscriptionCheckoutSession(session, { eventAt: now, now }); // D5: Stripe reads first, then one short transaction
      tally(r.outcome);
    } catch {
      summary.errors++;
    }
  }

  const subs = await db.$queryRaw<{ ref: string }[]>`
    SELECT "stripeSubscriptionId" AS ref FROM "BillingSubscription"
     WHERE "entitlementState" <> 'ENDED' AND livemode = ${billingLivemode()} AND (${scope}::uuid IS NULL OR "accountId" = ${scope}::uuid)
     ORDER BY "lastSweptAt" ASC NULLS FIRST, "createdAt" ASC LIMIT ${opts.limit ?? SWEEP_BATCH}`;
  // P2C (D1): round robin. Before, the batch was ordered by "updatedAt", which an unchanged sync never moves, so with more than one
  // batch of live subscriptions the same rows were re-checked every run and the rest never were. Every attempt (success or failure)
  // now moves the row to the back of the queue, so each subscription is re-checked within ceil(n / batch) runs.
  for (const { ref } of subs) {
    summary.checked++;
    try {
      // D5: Stripe reads first, then one short transaction. D4: the sweep also records older paid invoices whose webhook was missed.
      const r = await syncSubscription(ref, { eventAt: now, now, history: true });
      tally(r.outcome);
      const released = await releaseOrphanSchedule(ref);
      if (released === "RELEASED" || released === "FOREIGN") tally(`SCHEDULE_${released}`);
    } catch {
      summary.errors++;
    } finally {
      // The database clock (not opts.now), so the queue always moves on, even across runs given the same simulated time.
      await db.$executeRaw`UPDATE "BillingSubscription" SET "lastSweptAt" = clock_timestamp() WHERE "stripeSubscriptionId" = ${ref}`.catch(() => undefined);
    }
  }

  const changes = await db.$queryRaw<{ id: string; createdAt: Date }[]>`
    SELECT id::text, "createdAt" FROM "SubscriptionChange"
     WHERE status IN ('AWAITING_SETTLEMENT','SCHEDULED') AND "providerSubmittedAt" IS NULL AND "createdAt" < ${new Date(now.getTime() - SWEEP_MIN_AGE_MS)}
       AND (${scope}::uuid IS NULL OR "accountId" = ${scope}::uuid)
     ORDER BY "createdAt" LIMIT ${opts.limit ?? SWEEP_BATCH}`;
  for (const c of changes) {
    summary.checked++;
    try {
      const r = await submitChange(c.id, now);
      tally(`CHANGE_${r}`);
    } catch {
      if (c.createdAt.getTime() < now.getTime() - CHANGE_SUBMIT_GIVE_UP_MS && await failUnsubmittedChange(c.id, now).catch(() => false)) tally("CHANGE_FAILED_UNSUBMITTED");
      else summary.errors++;
    }
  }

  const refundEnded = await db.$queryRaw<{ id: string; ref: string }[]>`
    SELECT id::text, "stripeSubscriptionId" AS ref FROM "BillingSubscription"
     WHERE "entitlementState" = 'ENDED' AND "endedReason" = 'REFUNDED' AND livemode = ${billingLivemode()} AND "endedAt" > ${new Date(now.getTime() - REFUND_END_CHECK_DAYS * 86_400_000)}
       AND (${scope}::uuid IS NULL OR "accountId" = ${scope}::uuid)
     ORDER BY "endedAt" LIMIT ${opts.limit ?? SWEEP_BATCH}`;
  for (const s of refundEnded) {
    summary.checked++;
    try {
      await stripeCancellationAdapter.requestCancellation({ subscriptionId: s.id, stripeSubscriptionId: s.ref, reason: "REFUND_ENDED_COVERAGE" });
      tally("REFUND_END_CANCEL_ENSURED");
    } catch {
      summary.errors++;
    }
  }
  return summary;
}
