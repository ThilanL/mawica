import "server-only";
import { db } from "@/lib/db";
import { deployEnvOf } from "@/modules/billing/mode";
import { productionEnvironmentCheck } from "@/modules/billing/readiness";
import { recordFinancialAudit, type AuditContext } from "@/modules/billing/financial-audit";

/**
 * P2B: switching THIS database to live billing (`billing mode set-live`). Owner-approved and owner-operated in P4, once, in production.
 * The operator CLI wires it up with the authenticated operator attribution designed in P2D (WP-R); this module holds the rules:
 *  - only in the production deployment, with every shared production billing condition holding (live key, live account configured,
 *    live payments on in code);
 *  - only while EVERY billing table is empty: production has never held a Stripe record, and a database that has must never change
 *    mode (sandbox rows in a live database, or the reverse, would break the isolation the triggers enforce);
 *  - dry run unless `execute`; the row is then locked in the same transaction, and the database triggers refuse any later change;
 *  - one AuditLog row (action billing.mode_set_live) with the operator and reason; no ids, keys or amounts.
 */

type Env = Record<string, string | undefined>;
const BILLING_TABLES = ["BillingCustomer", "BillingSubscription", "BillingOrder", "BillingPayment", "BillingDispute", "StripeEvent", "SubscriptionCheckout"] as const;

export type SetLivePlan =
  | { ok: true; alreadyLive: false; counts: Record<string, number> }
  | { ok: true; alreadyLive: true }
  | { ok: false; code: "NOT_PRODUCTION" | "PRODUCTION_CONDITIONS" | "NOT_EMPTY" | "LOCKED_SANDBOX"; detail?: string; counts?: Record<string, number> };

async function counts(): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const t of BILLING_TABLES) {
    const [r] = await db.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM "${t}"`); // fixed table names only
    out[t] = r.n;
  }
  return out;
}

/** Read-only: what set-live would do here. */
export async function planSetLive(env: Env = process.env): Promise<SetLivePlan> {
  if (deployEnvOf(env) !== "production") return { ok: false, code: "NOT_PRODUCTION" };
  const prod = productionEnvironmentCheck(env);
  if (!prod.ok) return { ok: false, code: "PRODUCTION_CONDITIONS", detail: prod.reason };
  const row = await db.billingEnvironment.findUniqueOrThrow({ where: { id: 1 } });
  if (row.livemode === true) return { ok: true, alreadyLive: true };
  if (row.lockedAt) return { ok: false, code: "LOCKED_SANDBOX" };
  const c = await counts();
  if (Object.values(c).some((n) => n > 0)) return { ok: false, code: "NOT_EMPTY", counts: c };
  return { ok: true, alreadyLive: false, counts: c };
}

/** Executes set-live (after the same checks, re-made inside one transaction that locks the mode row). */
export async function setBillingModeLive(opts: { operator: string; reason: string; env?: Env; context?: AuditContext }): Promise<SetLivePlan> {
  const plan = await planSetLive(opts.env);
  if (!plan.ok || plan.alreadyLive) return plan;
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "BillingEnvironment" WHERE id = 1 FOR UPDATE`;
    for (const t of BILLING_TABLES) {
      const [r] = await tx.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM "${t}"`);
      if (r.n > 0) return { ok: false as const, code: "NOT_EMPTY" as const, counts: { [t]: r.n } };
    }
    await tx.$executeRaw`UPDATE "BillingEnvironment" SET livemode = true, "changedBy" = ${opts.operator.slice(0, 120)}, reason = ${opts.reason.slice(0, 500)}, "updatedAt" = now() WHERE id = 1`;
    await tx.$executeRaw`UPDATE "BillingEnvironment" SET "lockedAt" = now() WHERE id = 1`;
    await tx.auditLog.create({ data: { action: "billing.mode_set_live", meta: { operator: opts.operator.slice(0, 120), reason: opts.reason.slice(0, 200) } } });
    // PG2C (D-D): the durable, append-only record of the switch to live billing, in the same transaction as the switch.
    await recordFinancialAudit(tx, { action: "billing.mode.set_live", subjectType: "BILLING_ENVIRONMENT", subjectId: "1", occurredAt: new Date(),
      actor: { type: "STAFF", id: opts.operator }, reason: opts.reason, context: opts.context, idempotencyKey: "billing.mode.set_live:1" });
    return { ok: true as const, alreadyLive: false as const, counts: plan.counts };
  });
}
