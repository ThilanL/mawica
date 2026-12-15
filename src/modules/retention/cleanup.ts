import "server-only";
import { createHash } from "node:crypto";
import { Prisma } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { expireResolutionContacts } from "@/modules/account/resolutions";
import { cutoffFor, FINANCIAL_PURGE_ENABLED, RETENTION_POLICY, type RetentionCategory } from "./policy";

/**
 * Controlled retention cleanup (Stripe Phase 3F). Dry run first, always:
 *   plan    → lists candidates past their deadline, MINUS everything under an active legal hold, with an open dispute, an unresolved
 *             refund or an open financial matter; records a DRY_RUN RetentionRun with a plan hash. Deletes nothing.
 *   execute → only with the matching plan hash, an authorised actor (STAFF or the SYSTEM scheduler), under a row cap (mass-deletion
 *             guard), re-checking every exclusion at execution time, idempotently (already-gone rows are simply not counted).
 * Financial categories can be PLANNED (deadlines, exclusions) but never executed while FINANCIAL_PURGE_ENABLED is false. Not scheduled
 * anywhere: running it in production is a separate, approved deployment step.
 */
export type CleanupActor = { type: "STAFF" | "SYSTEM"; id: string };
export type CleanupPlan = { runId: string; category: RetentionCategory; cutoff: Date; candidateIds: string[]; excluded: number; planHash: string };
export const MAX_ROWS_PER_RUN = 500;
/** A dry run must be executed within a day; older plans are stale and must be planned again. */
export const PLAN_MAX_AGE_MS = 24 * 3_600_000;

const hashOf = (category: string, cutoff: Date, ids: string[]) => createHash("sha256").update(`${category}|${cutoff.toISOString()}|${[...ids].sort().join(",")}`).digest("hex");

/** Accounts / refunds under an active legal hold. */
const HELD_ACCOUNTS = `SELECT "accountId" FROM "LegalHold" WHERE "releasedAt" IS NULL AND "accountId" IS NOT NULL
  UNION SELECT r."accountId" FROM "LegalHold" h JOIN "RefundRequest" r ON r.id = h."refundId" WHERE h."releasedAt" IS NULL`;

async function candidates(category: RetentionCategory, cutoff: Date): Promise<{ ids: string[]; excluded: number }> {
  switch (category) {
    case "APPLICATION_LOG": {
      const rows = await db.$queryRawUnsafe<{ id: string; held: boolean }[]>(`
        SELECT l.id::text, (l."actorId" IS NOT NULL AND EXISTS (SELECT 1 FROM "CreditAccount" a WHERE a."userId" = l."actorId" AND a.id IN (${HELD_ACCOUNTS}))) AS held
          FROM "AuditLog" l WHERE l."createdAt" < $1 AND l.action NOT LIKE 'account.%' AND l.action NOT LIKE 'billing.%' ORDER BY l.id`, cutoff); // PG2C: billing.* = FINANCIAL_AUDIT, never purged
      return { ids: rows.filter((r) => !r.held).map((r) => r.id), excluded: rows.filter((r) => r.held).length };
    }
    case "NOTIFICATION": {
      const rows = await db.$queryRawUnsafe<{ id: string; held: boolean }[]>(`
        SELECT n.id::text, n."accountId" IN (${HELD_ACCOUNTS}) AS held FROM "NotificationIntent" n WHERE n."createdAt" < $1 ORDER BY n.id`, cutoff);
      return { ids: rows.filter((r) => !r.held).map((r) => r.id), excluded: rows.filter((r) => r.held).length };
    }
    case "EXPIRED_SESSION": {
      const rows = await db.$queryRaw<{ id: string }[]>`SELECT id::text FROM "session" WHERE "expiresAt" < ${cutoff} ORDER BY id`;
      return { ids: rows.map((r) => r.id), excluded: 0 };
    }
    case "RESOLUTION_CONTACT": {
      const rows = await db.$queryRaw<{ id: string }[]>`SELECT id::text FROM "FinancialResolution" WHERE "contactRetainUntil" <= ${cutoff} ORDER BY id`;
      return { ids: rows.map((r) => r.id), excluded: 0 };
    }
    case "FINANCIAL_TRANSACTION": {
      // Payments past 7 years from their own payment date, excluding holds, disputes, open refunds and open financial matters.
      const rows = await db.$queryRawUnsafe<{ id: string; excluded: boolean }[]>(`
        SELECT p.id::text, (p."accountId" IN (${HELD_ACCOUNTS}) OR p.disputed
               OR EXISTS (SELECT 1 FROM "RefundRequest" r WHERE r."paymentId" = p.id AND r.status::text NOT IN ('REFUNDED','REJECTED','CANCELLED','FAILED'))
               OR EXISTS (SELECT 1 FROM "FinancialResolution" f WHERE f."accountId" = p."accountId" AND f.status = 'OPEN')) AS excluded
          FROM "BillingPayment" p WHERE COALESCE(p."paidAt", p."createdAt") < $1 ORDER BY p.id`, cutoff);
      return { ids: rows.filter((r) => !r.excluded).map((r) => r.id), excluded: rows.filter((r) => r.excluded).length };
    }
    case "EXPIRED_VERIFICATION": {
      const rows = await db.$queryRaw<{ id: string }[]>`SELECT id::text FROM "verification" WHERE "expiresAt" < ${cutoff} ORDER BY id`;
      return { ids: rows.map((r) => r.id), excluded: 0 };
    }
    case "UNCLAIMED_MEDIA": {
      const rows = await db.$queryRaw<{ id: string }[]>`SELECT id::text FROM "CardMedia" WHERE "cardId" IS NULL AND "createdAt" < ${cutoff} ORDER BY id`;
      return { ids: rows.map((r) => r.id), excluded: 0 };
    }
    case "RETIRED_CARD_MEDIA": {
      const rows = await db.$queryRaw<{ id: string }[]>`SELECT m.id::text FROM "CardMedia" m WHERE ${RETIRED_MEDIA(cutoff)} ORDER BY m.id`;
      return { ids: rows.map((r) => r.id), excluded: 0 };
    }
    case "CONTENT_REPORT": {
      const rows = await db.$queryRaw<{ id: string }[]>`SELECT id::text FROM "Report" WHERE "resolvedAt" IS NOT NULL AND "resolvedAt" < ${cutoff} ORDER BY id`;
      return { ids: rows.map((r) => r.id), excluded: 0 };
    }
    case "RATE_LIMIT": {
      const rows = await db.$queryRaw<{ id: string }[]>`SELECT key AS id FROM "RateLimit" WHERE "expiresAt" < ${cutoff} ORDER BY key`;
      return { ids: rows.map((r) => r.id), excluded: 0 };
    }
    case "AUTH_RATE_LIMIT": {
      // Better Auth stores lastRequest as Date.now() (epoch milliseconds, BIGINT column), not a timestamp.
      const rows = await db.$queryRaw<{ id: string }[]>`SELECT id::text FROM "authRateLimit" WHERE "lastRequest" < ${BigInt(cutoff.getTime())} ORDER BY id`;
      return { ids: rows.map((r) => r.id), excluded: 0 };
    }
    default:
      return { ids: [], excluded: 0 }; // planned per record type in a later, reviewed phase; never executed automatically
  }
}

/** Photos of a card that is REMOVED (moderation or account deletion) or CANCELLED (its schedule was cancelled), past the cutoff. */
const RETIRED_MEDIA = (cutoff: Date) => Prisma.sql`EXISTS (SELECT 1 FROM "Card" c LEFT JOIN "ScheduledDelivery" s ON s."cardId" = c.id WHERE c.id = m."cardId"
  AND ((c.status = 'REMOVED' AND c."removedAt" < ${cutoff}) OR (c.status = 'CANCELLED' AND s."cancelledAt" < ${cutoff})))`;

/**
 * B12 operator CLI: the plan of a stored DRY_RUN, re-derived from the database at the run's own cutoff (a separate job execution has no
 * in-memory plan). If the candidates changed since the dry run, the hash no longer matches and executeRetentionCleanup refuses.
 */
export async function storedPlan(runId: string): Promise<CleanupPlan | null> {
  const [run] = await db.$queryRaw<{ mode: string; category: RetentionCategory; cutoff: Date; planHash: string }[]>`
    SELECT mode, category, cutoff, "planHash" FROM "RetentionRun" WHERE id = ${runId}::uuid`;
  if (!run || run.mode !== "DRY_RUN" || !(run.category in RETENTION_POLICY)) return null;
  const { ids, excluded } = await candidates(run.category, run.cutoff);
  return { runId, category: run.category, cutoff: run.cutoff, candidateIds: ids, excluded, planHash: run.planHash };
}

export async function planRetentionCleanup(category: RetentionCategory, now: Date, actor: CleanupActor): Promise<CleanupPlan> {
  const cutoff = cutoffFor(category, now);
  if (!cutoff) throw new Error(`${category} is not time-based (${RETENTION_POLICY[category].executable})`);
  const { ids, excluded } = await candidates(category, cutoff);
  const planHash = hashOf(category, cutoff, ids);
  const [run] = await db.$queryRaw<{ id: string }[]>`
    INSERT INTO "RetentionRun" (mode, category, cutoff, candidates, excluded, "planHash", "actorType", "actorId", outcome, "startedAt", "finishedAt")
    VALUES ('DRY_RUN', ${category}, ${cutoff}, ${ids.length}, ${excluded}, ${planHash}, ${actor.type}::"AuditActorType", ${actor.id.slice(0, 80)}, 'PLANNED', ${now}, ${now}) RETURNING id::text`;
  return { runId: run.id, category, cutoff, candidateIds: ids, excluded, planHash };
}

export type CleanupResult = { outcome: "DELETED" | "REFUSED_FINANCIAL_PURGE_DISABLED" | "REFUSED_PLAN_MISMATCH" | "REFUSED_TOO_MANY" | "REFUSED_NOT_EXECUTABLE"; deleted: number; runId: string };

export async function executeRetentionCleanup(input: { plan: CleanupPlan; confirmPlanHash: string; actor: CleanupActor; now: Date; maxRows?: number }): Promise<CleanupResult> {
  const { plan } = input;
  const rule = RETENTION_POLICY[plan.category];
  const refuse = async (outcome: CleanupResult["outcome"], detail: string) => {
    const [run] = await db.$queryRaw<{ id: string }[]>`
      INSERT INTO "RetentionRun" (mode, category, cutoff, candidates, excluded, "planHash", "actorType", "actorId", outcome, detail, "startedAt", "finishedAt")
      VALUES ('EXECUTE', ${plan.category}, ${plan.cutoff}, ${plan.candidateIds.length}, ${plan.excluded}, ${plan.planHash}, ${input.actor.type}::"AuditActorType", ${input.actor.id.slice(0, 80)}, ${outcome}, ${detail}, ${input.now}, ${input.now}) RETURNING id::text`;
    return { outcome, deleted: 0, runId: run.id };
  };
  if (rule.financial && !FINANCIAL_PURGE_ENABLED) return refuse("REFUSED_FINANCIAL_PURGE_DISABLED", "financial purging is disabled in code");
  if (rule.executable !== "CLEANUP_SERVICE") return refuse("REFUSED_NOT_EXECUTABLE", rule.executable);
  // Phase 3G (F5): execution is bound to the STORED dry run, not to whatever plan object the caller passes: the run must exist, be a
  // recent DRY_RUN of this category, its cutoff must be the server-derived one at planning time, and the ids must hash to its hash.
  const [run] = await db.$queryRaw<{ mode: string; category: string; cutoff: Date; planHash: string; candidates: number; startedAt: Date }[]>`
    SELECT mode, category, cutoff, "planHash", candidates, "startedAt" FROM "RetentionRun" WHERE id = ${plan.runId}::uuid`;
  const derived = run ? cutoffFor(plan.category, run.startedAt) : null;
  if (!run || run.mode !== "DRY_RUN" || run.category !== plan.category || !derived || run.cutoff.getTime() !== derived.getTime()
      || input.now.getTime() - run.startedAt.getTime() > PLAN_MAX_AGE_MS || run.candidates !== plan.candidateIds.length
      || input.confirmPlanHash !== run.planHash || hashOf(plan.category, run.cutoff, plan.candidateIds) !== run.planHash) {
    return refuse("REFUSED_PLAN_MISMATCH", "plan does not match an approved recent dry run");
  }
  plan.cutoff = run.cutoff;
  if (plan.candidateIds.length > (input.maxRows ?? MAX_ROWS_PER_RUN)) return refuse("REFUSED_TOO_MANY", `more than ${input.maxRows ?? MAX_ROWS_PER_RUN} rows`);
  const ids = plan.candidateIds;
  const deleted = await db.$transaction(async (tx) => {
    switch (plan.category) {
      case "APPLICATION_LOG": // exclusions re-checked at execution (a hold placed after planning still wins)
        return tx.$executeRawUnsafe(`DELETE FROM "AuditLog" l WHERE l.id::text = ANY($1::text[]) AND l."createdAt" < $2 AND l.action NOT LIKE 'account.%' AND l.action NOT LIKE 'billing.%'
          AND NOT (l."actorId" IS NOT NULL AND EXISTS (SELECT 1 FROM "CreditAccount" a WHERE a."userId" = l."actorId" AND a.id IN (${HELD_ACCOUNTS})))`, ids, plan.cutoff);
      case "NOTIFICATION":
        await tx.$executeRaw`SELECT set_config('mawica.retention_cleanup', 'on', true)`;
        return tx.$executeRawUnsafe(`DELETE FROM "NotificationIntent" n WHERE n.id::text = ANY($1::text[]) AND n."createdAt" < $2 AND n."accountId" NOT IN (${HELD_ACCOUNTS})`, ids, plan.cutoff);
      case "EXPIRED_SESSION":
        return tx.$executeRaw`DELETE FROM "session" WHERE id::text = ANY(${ids}::text[]) AND "expiresAt" < ${plan.cutoff}`;
      case "RESOLUTION_CONTACT":
        return expireResolutionContacts(tx, plan.cutoff);
      // B12: each delete re-checks its own condition, so a row that changed since planning (e.g. a photo claimed by a card) stays.
      case "EXPIRED_VERIFICATION":
        return tx.$executeRaw`DELETE FROM "verification" WHERE id::text = ANY(${ids}::text[]) AND "expiresAt" < ${plan.cutoff}`;
      case "UNCLAIMED_MEDIA": // CardMediaBlob rows (the bytes) go with their CardMedia row (ON DELETE CASCADE)
        return tx.$executeRaw`DELETE FROM "CardMedia" WHERE id::text = ANY(${ids}::text[]) AND "cardId" IS NULL AND "createdAt" < ${plan.cutoff}`;
      case "RETIRED_CARD_MEDIA":
        return tx.$executeRaw`DELETE FROM "CardMedia" m WHERE m.id::text = ANY(${ids}::text[]) AND ${RETIRED_MEDIA(plan.cutoff)}`;
      case "CONTENT_REPORT":
        return tx.$executeRaw`DELETE FROM "Report" WHERE id::text = ANY(${ids}::text[]) AND "resolvedAt" IS NOT NULL AND "resolvedAt" < ${plan.cutoff}`;
      case "RATE_LIMIT":
        return tx.$executeRaw`DELETE FROM "RateLimit" WHERE key = ANY(${ids}::text[]) AND "expiresAt" < ${plan.cutoff}`;
      case "AUTH_RATE_LIMIT": // a row used again since planning (lastRequest moved forward) stays
        return tx.$executeRaw`DELETE FROM "authRateLimit" WHERE id::text = ANY(${ids}::text[]) AND "lastRequest" < ${BigInt(plan.cutoff.getTime())}`;
      default:
        return 0;
    }
  }, { timeout: 30_000, maxWait: 30_000 });
  await db.$executeRaw`
    INSERT INTO "RetentionRun" (mode, category, cutoff, candidates, deleted, excluded, "planHash", "actorType", "actorId", outcome, "startedAt", "finishedAt")
    VALUES ('EXECUTE', ${plan.category}, ${plan.cutoff}, ${ids.length}, ${deleted}, ${plan.excluded}, ${plan.planHash}, ${input.actor.type}::"AuditActorType", ${input.actor.id.slice(0, 80)}, 'DELETED', ${input.now}, ${input.now})`;
  return { outcome: "DELETED", deleted, runId: plan.runId };
}

// ------------------------------------------------------------------ legal holds

export class LegalHoldError extends Error {}

export async function placeLegalHold(input: { target: { accountId: string } | { refundId: string }; reason: string; actor: { type: "STAFF"; id: string }; now: Date }): Promise<string> {
  if (input.actor.type !== "STAFF" || !input.reason.trim()) throw new LegalHoldError("Legal holds are placed by staff with a reason");
  const scope = "accountId" in input.target ? "ACCOUNT" : "REFUND";
  const [h] = await db.$queryRaw<{ id: string }[]>`
    INSERT INTO "LegalHold" (scope, "accountId", "refundId", reason, "placedBy", "placedAt")
    VALUES (${scope}, ${"accountId" in input.target ? input.target.accountId : null}::uuid, ${"refundId" in input.target ? input.target.refundId : null}::uuid, ${input.reason.slice(0, 300)}, ${input.actor.id.slice(0, 80)}, ${input.now})
    RETURNING id::text`;
  return h.id;
}

export async function releaseLegalHold(input: { holdId: string; actor: { type: "STAFF"; id: string }; now: Date }): Promise<boolean> {
  if (input.actor.type !== "STAFF") throw new LegalHoldError("Legal holds are released by staff");
  const n = await db.$executeRaw`UPDATE "LegalHold" SET "releasedAt" = ${input.now}, "releasedBy" = ${input.actor.id.slice(0, 80)} WHERE id = ${input.holdId}::uuid AND "releasedAt" IS NULL`;
  return n === 1;
}
