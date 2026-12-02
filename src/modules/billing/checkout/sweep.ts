import "server-only";
import { db } from "@/lib/db";
import { applyCheckoutSession, lockStripeObject } from "@/modules/billing/checkout/fulfil";
import { CHECKOUT_LIFETIME_MS } from "@/modules/billing/checkout/premium-pass";
import { stripeGateway } from "@/modules/billing/stripe-gateway";

/**
 * E2B phase B3: the safety net for missed or delayed webhooks (plan §11), and the rollback tool (plan §16, step 2).
 * Network calls run OUTSIDE transactions; each order is then applied in its own short transaction under the same per-session lock the
 * webhook takes, through the same `applyCheckoutSession`, so webhook and sweep can run at the same time without double effects.
 * Never runs automatically in E2B: invoked by script (scripts/e2b-sweep.mts) or tests.
 */

export const SWEEP_MIN_AGE_MS = 5 * 60_000;
export const SWEEP_BATCH = 50;

/** `accountId` limits a run to one wallet (operator use, and isolation in tests). */
export type SweepOptions = { now?: Date; limit?: number; accountId?: string };
export type SweepSummary = { checked: number; outcomes: Record<string, number>; errors: number };

const tally = (s: SweepSummary, k: string) => { s.outcomes[k] = (s.outcomes[k] ?? 0) + 1; };

/**
 * Re-checks PENDING Checkout orders older than five minutes against Stripe: paid → fulfilled, expired → EXPIRED, open → unchanged.
 * An order whose creation never recorded a session (crash between the order and the session) is closed once it could no longer be
 * payable (`NO_SESSION`), so it stops counting towards the pending cap.
 */
export async function reconcilePendingCheckoutOrders(opts: SweepOptions = {}): Promise<SweepSummary> {
  const now = opts.now ?? new Date();
  const summary: SweepSummary = { checked: 0, outcomes: {}, errors: 0 };

  const abandonedBefore = new Date(now.getTime() - CHECKOUT_LIFETIME_MS - SWEEP_MIN_AGE_MS);
  const closed = await db.$executeRaw`
    UPDATE "BillingOrder" SET status = 'EXPIRED', "statusReason" = 'NO_SESSION', "updatedAt" = now()
     WHERE status = 'PENDING' AND "stripePriceId" IS NOT NULL AND "stripeCheckoutSessionId" IS NULL AND "createdAt" < ${abandonedBefore}
       AND (${opts.accountId ?? null}::uuid IS NULL OR "accountId" = ${opts.accountId ?? null}::uuid)`;
  if (closed) summary.outcomes.NO_SESSION = closed;

  const due = await db.$queryRaw<{ sessionId: string }[]>`
    SELECT "stripeCheckoutSessionId" AS "sessionId" FROM "BillingOrder"
     WHERE status = 'PENDING' AND "stripePriceId" IS NOT NULL AND "stripeCheckoutSessionId" IS NOT NULL
       AND "createdAt" < ${new Date(now.getTime() - SWEEP_MIN_AGE_MS)}
       AND (${opts.accountId ?? null}::uuid IS NULL OR "accountId" = ${opts.accountId ?? null}::uuid)
     ORDER BY "createdAt" LIMIT ${opts.limit ?? SWEEP_BATCH}`;
  for (const { sessionId } of due) {
    summary.checked++;
    try {
      const session = await stripeGateway().retrieveCheckoutSession(sessionId);
      const r = await db.$transaction(async (tx) => { await lockStripeObject(tx, sessionId); return applyCheckoutSession(tx, session); }, { timeout: 15_000, maxWait: 15_000 });
      tally(summary, r.outcome);
    } catch {
      summary.errors++; // counted, never logged with identifiers; the next run retries
    }
  }
  return summary;
}

/**
 * Rollback step: expires every still-open session of a PENDING Checkout order (Stripe write, Checkout Sessions: Write), then applies
 * the session's state. A session that completed meanwhile cannot be expired; it is fulfilled instead.
 */
export async function expireOpenCheckoutSessions(opts: SweepOptions = {}): Promise<SweepSummary> {
  const now = opts.now ?? new Date();
  const summary: SweepSummary = { checked: 0, outcomes: {}, errors: 0 };
  const open = await db.$queryRaw<{ sessionId: string }[]>`
    SELECT "stripeCheckoutSessionId" AS "sessionId" FROM "BillingOrder"
     WHERE status = 'PENDING' AND "stripePriceId" IS NOT NULL AND "stripeCheckoutSessionId" IS NOT NULL AND ("checkoutExpiresAt" IS NULL OR "checkoutExpiresAt" > ${now})
       AND (${opts.accountId ?? null}::uuid IS NULL OR "accountId" = ${opts.accountId ?? null}::uuid)
     ORDER BY "createdAt" LIMIT ${opts.limit ?? SWEEP_BATCH}`;
  for (const { sessionId } of open) {
    summary.checked++;
    try {
      await stripeGateway().expireCheckoutSession(sessionId).catch(() => undefined); // already complete or expired: re-read below decides
      const session = await stripeGateway().retrieveCheckoutSession(sessionId);
      const r = await db.$transaction(async (tx) => { await lockStripeObject(tx, sessionId); return applyCheckoutSession(tx, session); }, { timeout: 15_000, maxWait: 15_000 });
      tally(summary, r.outcome);
    } catch {
      summary.errors++;
    }
  }
  return summary;
}
