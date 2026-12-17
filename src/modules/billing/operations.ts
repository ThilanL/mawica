import "server-only";
import { db } from "@/lib/db";
import { errorCause, type ErrorCause } from "@/modules/billing/monitoring";
import { recoverMissedPayments } from "@/modules/billing/checkout/recovery";
import { reconcilePendingCheckoutOrders, type SweepSummary } from "@/modules/billing/checkout/sweep";
import { sweepRefunds } from "@/modules/billing/finance";
import { reconcileAll } from "@/modules/billing/integrity";
import { sweepLifecycle } from "@/modules/billing/lifecycle";
import { reconcileSubscriptions } from "@/modules/billing/subscriptions/sweep";

/**
 * E2F: one operational pass over billing, in dependency order. Every step is idempotent and safe to run while webhooks are being
 * processed (same adapters and locks); a failing step is counted and the remaining steps still run, so one Stripe outage never hides
 * an integrity problem.
 *   1. Premium Pass checkout orders still PENDING                  → their sessions' verified state (E2B)
 *   1b. P2D missing-webhook recovery: paid sessions whose order was never settled (unrecorded session, closed order, missing pass)
 *   2. subscriptions: checkouts, sync, unconfirmed changes, schedules, refund-ended cancellations (E2C/E2D/E2E)
 *   3. refunds awaiting Stripe                                      → their verified outcome (E2E)
 *   4. lifecycle clock: grace deadlines and period-end cancellations (Phase 3C; no Stripe call)
 *   5. integrity checks (read-only)                                 → problems by check, with row references
 * `stripe: false` runs only the local steps (4 and 5): for an outage or a closed-key window. Never runs automatically today.
 */
export type ReconcileReport = {
  at: string;
  steps: Record<string, SweepSummary | { advanced: number } | { failed: true; cause?: ErrorCause }>;
  problems: { check: string; ref: string }[];
  problemCounts: Record<string, number>;
};

export async function runBillingReconciliation(opts: { now?: Date; accountId?: string; stripe?: boolean } = {}): Promise<ReconcileReport> {
  const now = opts.now ?? new Date();
  const steps: ReconcileReport["steps"] = {};
  const step = async <T extends ReconcileReport["steps"][string]>(name: string, run: () => Promise<T>) => {
    // Phase 3A: a sanitised cause category (type and code only, never the message) so monitoring can tell Stripe from database failures.
    try { steps[name] = await run(); } catch (e) { steps[name] = { failed: true, cause: errorCause(e) }; }
  };
  if (opts.stripe !== false) {
    await step("checkoutOrders", () => reconcilePendingCheckoutOrders({ now, accountId: opts.accountId }));
    await step("paymentRecovery", () => recoverMissedPayments({ now, accountId: opts.accountId }));
    await step("subscriptions", () => reconcileSubscriptions({ now, accountId: opts.accountId }));
    await step("refunds", () => sweepRefunds({ now, accountId: opts.accountId }));
  }
  await step("lifecycle", async () => ({ advanced: await sweepLifecycle(now) }));
  let problems: { check: string; ref: string }[] = [];
  try {
    problems = await db.$transaction((tx) => reconcileAll(tx, now), { timeout: 60_000, maxWait: 15_000 });
  } catch (e) {
    steps.integrity = { failed: true, cause: errorCause(e) };
  }
  const problemCounts: Record<string, number> = {};
  for (const p of problems) problemCounts[p.check] = (problemCounts[p.check] ?? 0) + 1;
  return { at: now.toISOString(), steps, problems, problemCounts };
}
