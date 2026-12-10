import "server-only";
import type Stripe from "stripe";
import { db } from "@/lib/db";
import { applyCheckoutSession, lockStripeObject, type CheckoutOutcome } from "@/modules/billing/checkout/fulfil";
import { stripeGateway } from "@/modules/billing/stripe-gateway";

/**
 * P2D (Release A): Premium Pass reconciliation and MISSING-WEBHOOK RECOVERY. The E2B sweep (sweep.ts) already settles orders that are
 * still PENDING with a recorded session. This closes the remaining gaps, where a customer paid and the order is not fulfilled:
 *
 *  1. ADOPT_AND_SETTLE: Stripe has a paid session for one of our orders, but the order never recorded it (the process stopped between
 *     creating the session and recording it, so the order was later closed as NO_SESSION / EXPIRED). The session's id is recorded on
 *     the order (compare-and-set from NULL only; the database forbids changing a recorded session) and the order is settled.
 *  2. SETTLE: the order recorded the session, Stripe says paid, but the order is not PAID (EXPIRED or FAILED locally) or it is PAID
 *     without its pass (a grant that never happened). Settled.
 *  3. Problems, never settled automatically (a finance decision, usually a DUPLICATE_PAYMENT refund through the refund CLI):
 *     PAID_SESSION_NO_ORDER (metadata names no order of ours), DUPLICATE_PAID_SESSION (the order already belongs to another session).
 *
 * Settlement is EXACTLY ONCE because it goes through the one existing fulfilment path: the per-session advisory lock the webhook takes,
 * the wallet and order row locks, every §8 verification of the re-fetched session, and the wallet's pass grant with its unique grant key (this file never grants passes itself).
 * A webhook arriving at the same moment, a second operator run or the scheduled job converge on the same single pass. Stripe calls
 * run OUTSIDE transactions; each order is applied in its own short transaction. It does not depend on the purchase kill switch: a
 * payment already taken is always honoured (owner decision O-5).
 */

export const RECOVERY_WINDOW_MS = 48 * 60 * 60_000;
export const RECOVERY_MAX_SESSIONS = 300;
const PAGE = 100;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PAID_FAMILY = ["PAID", "PARTIALLY_REFUNDED", "REFUNDED", "DISPUTED"];

export type RecoveryAction = "SETTLE" | "ADOPT_AND_SETTLE";
export type RecoveryProblem = "PAID_SESSION_NO_ORDER" | "DUPLICATE_PAID_SESSION";
export type RecoveryItem = {
  sessionId: string; orderId: string | null; amountMinor: number; orderStatus: string | null;
  action: RecoveryAction | null; problem: RecoveryProblem | null; source: "stripe" | "local";
};
export type RecoveryPlan = { since: string; scanned: number; truncated: boolean; items: RecoveryItem[] };
export type RecoveryResult = { outcomes: Record<string, number>; errors: number; settled: { orderId: string; outcome: CheckoutOutcome | "ADOPT_CONFLICT" }[] };

type OrderFacts = { id: string; status: string; sessionId: string | null; amountTotal: number; kind: string; checkout: boolean; walletClosed: boolean; passes: number };

async function orderFacts(ids: string[]): Promise<Map<string, OrderFacts>> {
  if (!ids.length) return new Map();
  const rows = await db.$queryRaw<OrderFacts[]>`
    SELECT o.id::text, o.status::text AS status, o."stripeCheckoutSessionId" AS "sessionId", o."amountTotal", o.kind::text AS kind,
           (o."stripePriceId" IS NOT NULL) AS checkout, (a."closedAt" IS NOT NULL) AS "walletClosed",
           (SELECT count(*)::int FROM "PremiumPass" p WHERE p."orderId" = o.id) AS passes
      FROM "BillingOrder" o JOIN "CreditAccount" a ON a.id = o."accountId"
     WHERE o.id = ANY(${ids}::uuid[])`;
  return new Map(rows.map((r) => [r.id, r]));
}

const settled = (o: OrderFacts) => PAID_FAMILY.includes(o.status) && (o.passes > 0 || o.walletClosed);

/**
 * Read-only plan. Lists completed Stripe sessions created since `since` (bounded) and the local PAID-without-pass orders, and
 * classifies each. `accountId` scopes the local part and filters Stripe sessions by their metadata (tests, one-customer operator use).
 */
export async function planPaymentRecovery(opts: { now?: Date; since?: Date; accountId?: string; maxSessions?: number } = {}): Promise<RecoveryPlan> {
  const now = opts.now ?? new Date();
  const since = opts.since ?? new Date(now.getTime() - RECOVERY_WINDOW_MS);
  const max = opts.maxSessions ?? RECOVERY_MAX_SESSIONS;
  const sessions: Stripe.Checkout.Session[] = [];
  let after: string | undefined;
  let truncated = false;
  for (;;) {
    const page = await stripeGateway().listCompletedCheckoutSessions({ createdGte: Math.floor(since.getTime() / 1000), limit: PAGE, startingAfter: after });
    sessions.push(...page.data);
    if (!page.hasMore || page.data.length === 0) break;
    if (sessions.length >= max) { truncated = true; break; }
    after = page.data[page.data.length - 1].id;
  }
  // Only paid, one-off Premium Pass sessions that claim one of our orders; subscriptions and foreign sessions are not this path's.
  const ours = sessions.filter((s) => s.mode === "payment" && s.payment_status === "paid" && typeof s.metadata?.mawica_order_id === "string"
    && UUID_RE.test(s.metadata.mawica_order_id) && (!opts.accountId || s.metadata?.mawica_account_id === opts.accountId));
  const facts = await orderFacts([...new Set(ours.map((s) => s.metadata!.mawica_order_id))]);
  const items: RecoveryItem[] = [];
  const seen = new Set<string>();
  for (const s of ours) {
    if (seen.has(s.id)) continue;
    seen.add(s.id);
    const orderId = s.metadata!.mawica_order_id;
    const o = facts.get(orderId);
    const base = { sessionId: s.id, amountMinor: s.amount_total ?? 0, source: "stripe" as const };
    if (!o || o.kind !== "PREMIUM_PASS" || !o.checkout) { items.push({ ...base, orderId: o ? orderId : null, orderStatus: o?.status ?? null, action: null, problem: "PAID_SESSION_NO_ORDER" }); continue; }
    if (o.sessionId === s.id) { if (!settled(o)) items.push({ ...base, orderId, orderStatus: o.status, action: "SETTLE", problem: null }); continue; }
    if (o.sessionId === null) { items.push({ ...base, orderId, orderStatus: o.status, action: "ADOPT_AND_SETTLE", problem: null }); continue; }
    items.push({ ...base, orderId, orderStatus: o.status, action: null, problem: "DUPLICATE_PAID_SESSION" });
  }
  // Local gap: a PAID order without its pass on an open wallet (the grant never happened), whatever its age.
  const scope = opts.accountId ?? null;
  const gaps = await db.$queryRaw<{ id: string; sessionId: string; amountTotal: number; status: string }[]>`
    SELECT o.id::text, o."stripeCheckoutSessionId" AS "sessionId", o."amountTotal", o.status::text AS status
      FROM "BillingOrder" o JOIN "CreditAccount" a ON a.id = o."accountId"
     WHERE o.kind = 'PREMIUM_PASS' AND o."stripePriceId" IS NOT NULL AND o."stripeCheckoutSessionId" IS NOT NULL AND o.status = 'PAID'
       AND a."closedAt" IS NULL AND NOT EXISTS (SELECT 1 FROM "PremiumPass" p WHERE p."orderId" = o.id)
       AND (${scope}::uuid IS NULL OR o."accountId" = ${scope}::uuid)
     ORDER BY o."createdAt" LIMIT 200`;
  for (const g of gaps) {
    if (seen.has(g.sessionId)) continue;
    seen.add(g.sessionId);
    items.push({ sessionId: g.sessionId, orderId: g.id, amountMinor: g.amountTotal, orderStatus: g.status, action: "SETTLE", problem: null, source: "local" });
  }
  return { since: since.toISOString(), scanned: sessions.length, truncated, items };
}

class AdoptRollback extends Error { constructor(public readonly outcome: CheckoutOutcome | "ADOPT_CONFLICT") { super(outcome); } }

/**
 * Settles the plan's actionable items through the fulfilment path. Each item: re-fetch the session (outside any transaction), then
 * one transaction under the per-session lock: adopt the session if needed, then `applyCheckoutSession`. An adoption whose session
 * then fails verification is rolled back, so a session that is not this order's is never recorded on it.
 */
export async function executePaymentRecovery(items: RecoveryItem[], opts: { onSettled?: (orderId: string, outcome: string) => Promise<void> } = {}): Promise<RecoveryResult> {
  const result: RecoveryResult = { outcomes: {}, errors: 0, settled: [] };
  const tally = (k: string) => { result.outcomes[k] = (result.outcomes[k] ?? 0) + 1; };
  for (const it of items) {
    if (!it.action || !it.orderId) continue;
    const orderId = it.orderId;
    try {
      const session = await stripeGateway().retrieveCheckoutSession(it.sessionId);
      const r = await db.$transaction(async (tx) => {
        await lockStripeObject(tx, it.sessionId);
        if (it.action === "ADOPT_AND_SETTLE") {
          if (session.metadata?.mawica_order_id !== orderId || session.client_reference_id !== orderId) throw new AdoptRollback("ORDER_MISMATCH");
          const n = await tx.$executeRaw`
            UPDATE "BillingOrder" SET "stripeCheckoutSessionId" = ${it.sessionId}, "updatedAt" = now()
             WHERE id = ${orderId}::uuid AND "stripeCheckoutSessionId" IS NULL AND kind = 'PREMIUM_PASS' AND "stripePriceId" IS NOT NULL`;
          if (n !== 1) {
            const [o] = await tx.$queryRaw<{ sid: string | null }[]>`SELECT "stripeCheckoutSessionId" AS sid FROM "BillingOrder" WHERE id = ${orderId}::uuid`;
            if (o?.sid !== it.sessionId) throw new AdoptRollback("ADOPT_CONFLICT"); // another session was recorded meanwhile
          }
        }
        const applied = await applyCheckoutSession(tx, session);
        if (it.action === "ADOPT_AND_SETTLE" && applied.status !== "PROCESSED") throw new AdoptRollback(applied.outcome);
        return applied;
      }, { timeout: 15_000, maxWait: 15_000 });
      tally(r.outcome);
      result.settled.push({ orderId, outcome: r.outcome });
      if (r.status === "PROCESSED" && (r.outcome === "PAID" || r.outcome === "PAID_AFTER_CLOSURE" || r.outcome === "ALREADY_PAID")) await opts.onSettled?.(orderId, r.outcome);
    } catch (e) {
      if (e instanceof AdoptRollback) { tally(e.outcome); result.settled.push({ orderId, outcome: e.outcome }); continue; }
      result.errors++; // counted, never logged with identifiers; the next run retries
    }
  }
  return result;
}

/** Scheduled form (reconcile job): plan and settle in one pass. Problems are returned as counts for the job summary. */
export async function recoverMissedPayments(opts: { now?: Date; accountId?: string } = {}): Promise<{ checked: number; outcomes: Record<string, number>; errors: number }> {
  const plan = await planPaymentRecovery(opts);
  const r = await executePaymentRecovery(plan.items);
  for (const it of plan.items) if (it.problem) r.outcomes[it.problem] = (r.outcomes[it.problem] ?? 0) + 1;
  if (plan.truncated) r.outcomes.TRUNCATED = 1;
  return { checked: plan.items.length, outcomes: r.outcomes, errors: r.errors };
}
