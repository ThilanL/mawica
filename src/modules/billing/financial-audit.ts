import "server-only";
import { createHash } from "node:crypto";
import type { Prisma } from "@/generated/prisma/client";

/**
 * PG2C (PS-2, F-2/F-3; owner decisions D-C, D-D): durable financial audit. One append-only row per financial decision, written IN THE
 * SAME TRANSACTION as the state change it records, so a decision never exists without its audit row (and the reverse). The table is
 * protected by UPDATE/DELETE/TRUNCATE triggers. Retention: Mawica's PROVISIONAL policy is 7 years (retention category FINANCIAL_AUDIT),
 * an operational choice pending the final legal, privacy and accounting review, not a confirmed statutory minimum (the ATO generally
 * requires five years, with exceptions that need longer). Automatic deletion stays disabled until that review: nothing purges it. It holds ids, amounts and operator identifiers only: no email, name or other direct personal data, so account
 * deletion keeps it. A unique idempotency key makes a retried command record once.
 *
 * Money submission is recorded in steps around the provider call (which runs outside any transaction): refund.submit.intent with the
 * AWAITING_PROVIDER transition, then refund.submit.sent with the provider ref, or refund.submit.failed (best effort: the provider error
 * happened outside a transaction). An intent without an outcome is what refund reconciliation reports as SUBMISSION_UNCONFIRMED.
 */
export const FINANCIAL_AUDIT_ACTIONS = [
  "refund.requested", "refund.opened_exceptional", "refund.approved", "refund.rejected", "refund.cancelled",
  "refund.submit.intent", "refund.submit.resumed", "refund.submit.sent", "refund.submit.adopted", "refund.submit.failed",
  "billing.mode.set_live",
  // PG2D: verified dispute observations (status and funds) and the entitlement adjustments they cause (SYSTEM actor
  // "stripe-dispute"; subjectId = the Stripe dispute id; amount = the verified dispute amount).
  "dispute.recorded", "dispute.status_changed", "dispute.funds_withdrawn", "dispute.funds_reinstated",
  "dispute.entitlement_held", "dispute.entitlement_released", "dispute.entitlement_clawed_back", "dispute.entitlement_restored",
  "dispute.review_required",
] as const;
export type FinancialAuditAction = (typeof FINANCIAL_AUDIT_ACTIONS)[number];

/** Who is acting, beyond the actor id the refund history records: the operator's directory identity and the command it belongs to. */
export type AuditContext = {
  operator?: { oid: string; evidence: string; tokenId?: string | null };
  /** One id per operator command, shared by every row that command writes. */
  correlationId?: string;
};

export type FinancialAuditEvent = {
  action: FinancialAuditAction; subjectType: "REFUND" | "BILLING_ENVIRONMENT" | "DISPUTE"; subjectId: string; occurredAt: Date;
  actor: { type: "CUSTOMER" | "STAFF" | "SYSTEM"; id: string; role?: string | null };
  amountMinor?: number | null; currency?: string | null; reason?: string | null; evidenceRef?: string | null;
  detail?: Record<string, string | number | boolean | null>;
  /** Unique per recorded fact. Default: `${action}:${subjectId}` (decisions happen once per refund). */
  idempotencyKey?: string;
  context?: AuditContext;
};

const sha256 = (v: string) => createHash("sha256").update(v).digest("hex");

/** Appends one financial audit row in `tx`. Returns false when the idempotency key was already recorded (a retry). */
export async function recordFinancialAudit(tx: Prisma.TransactionClient, e: FinancialAuditEvent): Promise<boolean> {
  const key = (e.idempotencyKey ?? `${e.action}:${e.subjectId}`).slice(0, 160);
  const op = e.context?.operator;
  const n = await tx.$executeRaw`
    INSERT INTO "FinancialAuditEvent" ("occurredAt",action,"subjectType","subjectId","amountMinor",currency,"actorType","actorId","actorRole",
                                       "operatorOid","evidenceMode","tokenIdHash","correlationId",reason,"evidenceRef",detail,"idempotencyKey")
    VALUES (${e.occurredAt}, ${e.action}, ${e.subjectType}, ${e.subjectId.slice(0, 80)}, ${e.amountMinor ?? null}, ${e.currency ?? null},
            ${e.actor.type}::"AuditActorType", ${e.actor.id.slice(0, 80)}, ${e.actor.role ?? null},
            ${op?.oid?.slice(0, 36) ?? null}, ${op?.evidence?.slice(0, 20) ?? null}, ${op?.tokenId ? sha256(op.tokenId) : null},
            ${e.context?.correlationId?.slice(0, 80) ?? null}, ${e.reason?.slice(0, 300) ?? null}, ${e.evidenceRef?.slice(0, 200) ?? null},
            ${e.detail ? JSON.stringify(e.detail) : null}::jsonb, ${key})
    ON CONFLICT ("idempotencyKey") DO NOTHING`;
  return n === 1;
}
