import "server-only";
import { db } from "@/lib/db";
import type { Prisma } from "@/generated/prisma/client";
import { beginPassRefund, completePassRefund, failPassRefund, forfeitPass, passRefundEligibility, recordUsedPassStatutoryRefund, VOLUNTARY_REFUND_DAYS, type Actor } from "@/modules/wallet/passes";
import { openResolution, resolveResolutionsForRefund } from "@/modules/account/resolutions";
import { endSubscriptionForRefund } from "./lifecycle";
import { refundPolicy, type RefundAction } from "./refund-policy";
import { randomUUID } from "node:crypto";
import { recordFinancialAudit, type AuditContext, type FinancialAuditAction } from "./financial-audit";

/**
 * Refunds (Stripe Phase 3F, P3-1). ONE authoritative record per refund (RefundRequest) with an append-only history (RefundEvent).
 *
 * Policy:
 *  - Voluntary: an UNUSED purchased premium pass, requested within 14 days of its VERIFIED purchase time (measured at the request).
 *    A pass reserved by an undelivered scheduled card is not assessed until the customer cancels that schedule (never auto-cancelled).
 *  - Used passes are not voluntarily refundable. Statutory consumer rights always prevail: staff may approve a STATUTORY refund for a
 *    used pass or outside the window, a DUPLICATE_PAYMENT or a DEFECTIVE_SERVICE refund, always with an authorised actor, a reason and an
 *    evidence reference (database CHECK), and an immutable history. There is no blanket exclusion of statutory rights.
 *  - A request alone never touches the pass. Approval of an unused-pass refund holds the pass out of the balance (Phase 3A REFUND_HOLD),
 *    so it cannot be redeemed concurrently. Only a VERIFIED settlement fact completes (REFUNDED) or fails (FAILED, entitlement restored)
 *    a refund; duplicates are no-ops. Amounts are integer AUD minor units, never above the original payment (database trigger).
 *  - A statutory refund of a USED pass returns money only: no new pass, no negative balance.
 *  - Subscription refunds record the original payment, amount, reason, coverage and an explicit staff entitlement decision
 *    (KEEP_COVERAGE by default, or END_COVERAGE_NOW, applied only when the refund is verified; nothing is clawed back and purchased
 *    passes are never touched). Never automatic on cancellation or account deletion.
 * Phase 3F used a simulated adapter only. E2E adds the restricted-key Stripe adapter and verified provider facts (stripe-refunds.ts);
 * the simulated adapter stays the default here, so nothing reaches Stripe unless a caller passes the Stripe adapter.
 */
type Tx = Prisma.TransactionClient;
/** PG2C (D-A): staff roles are FINANCE and OWNER only (the operator registry's roles); what each may do is src/modules/billing/refund-policy.ts. */
export type RefundActor = { type: "CUSTOMER" | "STAFF" | "SYSTEM"; id: string; role?: "FINANCE" | "OWNER" };
export type RefundStatus = "REQUESTED" | "UNDER_REVIEW" | "APPROVED" | "REJECTED" | "AWAITING_PROVIDER" | "REFUNDED" | "FAILED" | "CANCELLED";
export type RefundBasis = "VOLUNTARY_14_DAY" | "STATUTORY" | "DUPLICATE_PAYMENT" | "DEFECTIVE_SERVICE";
export type RefundView = {
  id: string; subject: "PREMIUM_PASS" | "SUBSCRIPTION_PAYMENT" | "PAYMENT"; basis: RefundBasis; status: RefundStatus; amountMinor: number; currency: "aud";
  passId: string | null; requestedAt: string; entitlementDecision: string | null; providerRefundRef: string | null;
};
export class RefundRejectedError extends Error {
  constructor(public readonly code: "NOT_FOUND" | "INELIGIBLE" | "PASS_RESERVED" | "NOT_AUTHORISED" | "KEY_REUSED" | "MALFORMED" | "STATE" | "AMOUNT" | "DISPUTED", message: string, public readonly details: Record<string, unknown> = {}) { super(message); }
}

/** Simulated provider adapter. Phase 3F never calls a payment provider; a later, separately authorised phase swaps the implementation. */
export interface RefundProviderAdapter {
  submit(r: { refundId: string; amountMinor: number; currency: "aud"; chargeRef: string | null }): Promise<{ providerRefundRef: string }>;
  /**
   * PG2C (F-4): before a RESUMED submission, the provider refund this refund already created, if any (matched by metadata, validated
   * like submit). null = none exists, so creating one cannot pay twice. Throws when the provider state is ambiguous (more than one
   * match, or the charge's refund list is incomplete). Needed because the provider keeps idempotency keys only for about 24 hours.
   */
  findExisting?(r: { refundId: string; amountMinor: number; currency: "aud"; chargeRef: string | null }): Promise<{ providerRefundRef: string } | null>;
}
export const simulatedRefundAdapter: RefundProviderAdapter = { async submit(r) { return { providerRefundRef: `re_sim_${r.refundId.replace(/-/g, "")}` }; } };

const OPEN: RefundStatus[] = ["REQUESTED", "UNDER_REVIEW", "APPROVED", "AWAITING_PROVIDER"];
const STAFF_APPROVERS = new Set(["FINANCE", "OWNER"]);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
type Row = {
  id: string; accountId: string; subject: RefundView["subject"]; basis: RefundBasis; status: RefundStatus; amountMinor: number; passId: string | null; orderId: string | null;
  paymentId: string | null; subscriptionId: string | null; requestedAt: Date; entitlementDecision: string | null; providerRefundRef: string | null; requestKey: string;
};
const COLS = `id::text, "accountId"::text AS "accountId", subject::text AS subject, basis::text AS basis, status::text AS status, "amountMinor", "passId"::text AS "passId",
  "orderId"::text AS "orderId", "paymentId"::text AS "paymentId", "subscriptionId"::text AS "subscriptionId", "requestedAt", "entitlementDecision", "providerRefundRef", "requestKey"`;
const view = (r: Row): RefundView => ({ id: r.id, subject: r.subject, basis: r.basis, status: r.status, amountMinor: r.amountMinor, currency: "aud", passId: r.passId, requestedAt: r.requestedAt.toISOString(), entitlementDecision: r.entitlementDecision, providerRefundRef: r.providerRefundRef });
const passActor = (a: RefundActor): Actor => ({ type: a.type, id: a.id });

/**
 * PG2C (PS-1): the library-level authorisation, inside the caller's transaction. A CUSTOMER's ownership of the wallet is read from the
 * database (CreditAccount.userId = the actor id), never taken from the caller's word. A customer acting on someone else's refund sees
 * NOT_FOUND (no existence leak); every other refusal is NOT_AUTHORISED, raised before any row changes or any provider call.
 */
async function authorise(tx: Tx, action: RefundAction, actor: RefundActor, accountId: string): Promise<void> {
  let owns = false;
  if (actor?.type === "CUSTOMER" && typeof actor.id === "string" && UUID_RE.test(actor.id)) {
    const [a] = await tx.$queryRaw<{ ok: number }[]>`SELECT 1 AS ok FROM "CreditAccount" WHERE id = ${accountId}::uuid AND "userId" = ${actor.id}::uuid`;
    owns = !!a;
  }
  const d = refundPolicy(action, actor, owns);
  if (d.allowed) return;
  if (actor?.type === "CUSTOMER" && !owns && (action === "cancel" || action === "request")) throw new RefundRejectedError("NOT_FOUND", action === "cancel" ? "No such refund" : "No such premium pass for this account");
  throw new RefundRejectedError("NOT_AUTHORISED", `Not authorised: ${d.why}`);
}

/**
 * PG2C (A-1): the ONE financial audit outcome of a refund's submission (refund.submit.sent or refund.submit.adopted), written in the
 * same transaction that records the provider refund ref. The provider ref is recorded exactly once per refund (row lock plus
 * "providerRefundRef IS NULL"), and the outcome shares one idempotency key per refund, so an operator resume, a webhook delivery, a
 * repeated delivery and the reconcile sweep can never record two outcomes. The row names who recovered it (the operator, or the
 * SYSTEM refund-provider actor for webhook and sweep recovery) and references the submission intent (its audit row id and correlation
 * id) and the original approving and submitting actors, so the whole operation stays traceable.
 */
async function recordSubmissionOutcome(tx: Tx, r: Pick<Row, "id" | "amountMinor">, action: "refund.submit.sent" | "refund.submit.adopted", actor: RefundActor, now: Date,
  o: { providerRefundRef: string; source: "operator" | "operator-resume" | "webhook" | "sweep"; simulated?: boolean; reason: string; context?: AuditContext; attemptId?: string }) {
  const [intent] = await tx.$queryRaw<{ id: bigint; actorId: string; actorRole: string | null; correlationId: string | null }[]>`
    SELECT id, "actorId", "actorRole", "correlationId" FROM "FinancialAuditEvent"
     WHERE "subjectType" = 'REFUND' AND "subjectId" = ${r.id} AND action = 'refund.submit.intent' ORDER BY id LIMIT 1`;
  const [d] = await tx.$queryRaw<{ decidedById: string | null; decidedByRole: string | null }[]>`SELECT "decidedById", "decidedByRole" FROM "RefundRequest" WHERE id = ${r.id}::uuid`;
  return recordFinancialAudit(tx, {
    action, subjectType: "REFUND", subjectId: r.id, occurredAt: now, actor, amountMinor: r.amountMinor, currency: "aud", reason: o.reason,
    // The recovery keeps the original operation's correlation id when the recoverer has none of its own (webhook, sweep).
    context: { ...o.context, correlationId: o.context?.correlationId ?? intent?.correlationId ?? undefined },
    idempotencyKey: `refund.submit.outcome:${r.id}`,
    detail: {
      providerRefundRef: o.providerRefundRef, source: o.source, simulated: o.simulated ?? false, attemptId: o.attemptId ?? null,
      intentEventId: intent ? String(intent.id) : null, submittedBy: intent?.actorId ?? null, submittedByRole: intent?.actorRole ?? null,
      approvedBy: d?.decidedById ?? null, approvedByRole: d?.decidedByRole ?? null,
    },
  });
}

/** PG2C (PS-2): the financial audit row for a refund, in the same transaction as the change it records. */
function auditRefund(tx: Tx, action: FinancialAuditAction, r: Pick<Row, "id" | "amountMinor">, actor: RefundActor, now: Date, context?: AuditContext,
  extra: { reason?: string | null; evidenceRef?: string | null; detail?: Record<string, string | number | boolean | null>; idempotencyKey?: string } = {}) {
  return recordFinancialAudit(tx, { action, subjectType: "REFUND", subjectId: r.id, occurredAt: now, actor, amountMinor: r.amountMinor, currency: "aud", context, ...extra });
}

async function lockRefund(tx: Tx, id: string): Promise<Row> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new RefundRejectedError("NOT_FOUND", "No such refund");
  const [r] = await tx.$queryRawUnsafe<Row[]>(`SELECT ${COLS} FROM "RefundRequest" WHERE id = $1::uuid FOR UPDATE`, id);
  if (!r) throw new RefundRejectedError("NOT_FOUND", "No such refund");
  return r;
}
async function transition(tx: Tx, r: Row, to: RefundStatus, actor: RefundActor, now: Date, set: { decision?: boolean; reason?: string; evidenceRef?: string; entitlementDecision?: string; providerRefundRef?: string; failureReason?: string; settled?: boolean; factId?: string } = {}) {
  await tx.$executeRaw`
    UPDATE "RefundRequest" SET status = ${to}::"RefundStatus", "updatedAt" = ${now},
           "decidedByType" = CASE WHEN ${set.decision ?? false} THEN ${actor.type}::"AuditActorType" ELSE "decidedByType" END,
           "decidedById" = CASE WHEN ${set.decision ?? false} THEN ${actor.id} ELSE "decidedById" END,
           "decidedByRole" = CASE WHEN ${set.decision ?? false} THEN ${actor.role ?? null} ELSE "decidedByRole" END,
           "decidedAt" = CASE WHEN ${set.decision ?? false} THEN ${now} ELSE "decidedAt" END,
           "decisionReason" = COALESCE(${set.decision ? set.reason ?? null : null}, "decisionReason"),
           "evidenceRef" = COALESCE(${set.decision ? set.evidenceRef ?? null : null}, "evidenceRef"),
           "entitlementDecision" = COALESCE(${set.entitlementDecision ?? null}, "entitlementDecision"),
           "providerRefundRef" = COALESCE(${set.providerRefundRef ?? null}, "providerRefundRef"),
           "failureReason" = COALESCE(${set.failureReason ?? null}, "failureReason"),
           "settledAt" = CASE WHEN ${set.settled ?? false} THEN ${now} ELSE "settledAt" END
     WHERE id = ${r.id}::uuid`;
  await tx.$executeRaw`
    INSERT INTO "RefundEvent" ("refundId","fromStatus","toStatus","actorType","actorId","actorRole",reason,"evidenceRef","factId","amountMinor","occurredAt")
    VALUES (${r.id}::uuid, ${r.status}, ${to}, ${actor.type}::"AuditActorType", ${actor.id.slice(0, 80)}, ${actor.role ?? null}, ${set.reason?.slice(0, 300) ?? null}, ${set.evidenceRef?.slice(0, 200) ?? null}, ${set.factId ?? null}, ${r.amountMinor}, ${now})`;
  r.status = to;
  if (set.providerRefundRef) r.providerRefundRef = set.providerRefundRef;
  if (set.entitlementDecision) r.entitlementDecision = set.entitlementDecision;
}

async function passFacts(tx: Tx, accountId: string, passId: string) {
  const [p] = await tx.$queryRaw<{ id: string; accountId: string; orderId: string; status: string; purchasedAt: Date; amountTotal: number; quantity: number; currency: string; orderStatus: string }[]>`
    SELECT p.id::text, p."accountId"::text AS "accountId", p."orderId"::text AS "orderId", p.status::text AS status, p."purchasedAt", o."amountTotal", o.quantity, o.currency, o.status::text AS "orderStatus"
      FROM "PremiumPass" p JOIN "BillingOrder" o ON o.id = p."orderId" WHERE p.id = ${passId}::uuid`;
  if (!p || p.accountId !== accountId) throw new RefundRejectedError("NOT_FOUND", "No such premium pass for this account");
  return { ...p, unitAmount: Math.floor(p.amountTotal / p.quantity) };
}

/** Customer: voluntary refund REQUEST for an unused purchased pass. Never touches the pass. Idempotent per requestKey. */
export async function requestPassRefund(input: { accountId: string; passId: string; requestKey: string; now: Date; actor: RefundActor; reason?: string; context?: AuditContext }): Promise<RefundView> {
  if (!/^[A-Za-z0-9_-]{8,80}$/.test(input.requestKey)) throw new RefundRejectedError("MALFORMED", "Invalid request key");
  if (!UUID_RE.test(input.accountId)) throw new RefundRejectedError("NOT_FOUND", "No such premium pass for this account");
  return db.$transaction(async (tx) => {
    await authorise(tx, "request", input.actor, input.accountId);
    const [existing] = await tx.$queryRawUnsafe<Row[]>(`SELECT ${COLS} FROM "RefundRequest" WHERE "accountId" = $1::uuid AND "requestKey" = $2`, input.accountId, input.requestKey);
    if (existing) {
      if (existing.passId !== input.passId) throw new RefundRejectedError("KEY_REUSED", "Request key reused for a different refund");
      return view(existing);
    }
    const p = await passFacts(tx, input.accountId, input.passId);
    await tx.$queryRaw`SELECT id FROM "PremiumPass" WHERE id = ${p.id}::uuid FOR UPDATE`;
    const [open] = await tx.$queryRawUnsafe<Row[]>(`SELECT ${COLS} FROM "RefundRequest" WHERE "passId" = $1::uuid AND status::text = ANY($2::text[])`, p.id, OPEN);
    if (open) return view(open);
    if (p.status === "HELD") throw new RefundRejectedError("PASS_RESERVED", "This pass is reserved for a scheduled card. Cancel that scheduled card first, then request the refund.");
    const elig = passRefundEligibility(p, input.now);
    if (!elig.eligible) {
      throw new RefundRejectedError("INELIGIBLE", elig.reason === "VOLUNTARY_WINDOW_EXPIRED"
        ? `Unused passes can be refunded within ${VOLUNTARY_REFUND_DAYS} days of purchase. Your rights under the Australian Consumer Law are not affected: contact us if something went wrong.`
        : "Used passes aren't covered by the voluntary refund policy. Your rights under the Australian Consumer Law are not affected: contact us if something went wrong.", { reason: elig.reason });
    }
    const [row] = await tx.$queryRawUnsafe<Row[]>(
      `INSERT INTO "RefundRequest" ("accountId",subject,basis,status,"requestKey","passId","orderId","amountMinor",currency,"purchasedAt","requestedByType","requestedById","requestReason","requestedAt","updatedAt")
       VALUES ($1::uuid,'PREMIUM_PASS','VOLUNTARY_14_DAY','REQUESTED',$2,$3::uuid,$4::uuid,$5,'aud',$6,$7::"AuditActorType",$8,$9,$10,$10) RETURNING ${COLS}`,
      input.accountId, input.requestKey, p.id, p.orderId, p.unitAmount, p.purchasedAt, input.actor.type, input.actor.id.slice(0, 80), input.reason?.slice(0, 300) ?? null, input.now);
    await tx.$executeRaw`INSERT INTO "RefundEvent" ("refundId","toStatus","actorType","actorId",reason,"amountMinor","occurredAt") VALUES (${row.id}::uuid, 'REQUESTED', ${input.actor.type}::"AuditActorType", ${input.actor.id.slice(0, 80)}, 'voluntary 14-day refund requested', ${row.amountMinor}, ${input.now})`;
    await auditRefund(tx, "refund.requested", row, input.actor, input.now, input.context, { reason: input.reason ?? "voluntary 14-day refund requested", detail: { basis: "VOLUNTARY_14_DAY", subject: "PREMIUM_PASS" } });
    return view(row);
  }, { timeout: 15_000, maxWait: 15_000 });
}

/**
 * Staff: record an exceptional refund (statutory, duplicate payment, defective service; or any subscription refund) for review.
 * Amount in AUD minor units; the database caps it at the original payment.
 */
export async function openExceptionalRefund(input: {
  accountId: string; requestKey: string; now: Date; actor: RefundActor; basis: Exclude<RefundBasis, "VOLUNTARY_14_DAY">; amountMinor: number; reason: string;
  target: { kind: "PASS"; passId: string } | { kind: "PAYMENT"; paymentId: string } | { kind: "SUBSCRIPTION_PAYMENT"; paymentId: string };
  context?: AuditContext;
}): Promise<RefundView> {
  const allowed = refundPolicy("open_exceptional", input.actor);
  if (!allowed.allowed) throw new RefundRejectedError("NOT_AUTHORISED", `Exceptional refunds are recorded by finance or owner staff (${allowed.why})`);
  if (!Number.isSafeInteger(input.amountMinor) || input.amountMinor <= 0) throw new RefundRejectedError("AMOUNT", "Refund amounts are positive integer minor units");
  return db.$transaction(async (tx) => {
    const [existing] = await tx.$queryRawUnsafe<Row[]>(`SELECT ${COLS} FROM "RefundRequest" WHERE "accountId" = $1::uuid AND "requestKey" = $2`, input.accountId, input.requestKey);
    if (existing) {
      // Phase 3G (F9): a reused key must describe the SAME refund, otherwise the new request would be silently dropped.
      const target = input.target.kind === "PASS" ? existing.passId === input.target.passId : existing.paymentId === input.target.paymentId;
      if (!target || existing.basis !== input.basis || existing.amountMinor !== input.amountMinor) throw new RefundRejectedError("KEY_REUSED", "Request key reused for a different refund");
      return view(existing);
    }
    let row: Row;
    const common = [input.accountId, input.requestKey, input.amountMinor, input.actor.id.slice(0, 80), input.reason.slice(0, 300), input.now] as const;
    if (input.target.kind === "PASS") {
      const p = await passFacts(tx, input.accountId, input.target.passId);
      if (p.status === "HELD") throw new RefundRejectedError("PASS_RESERVED", "This pass is reserved for a scheduled card. The customer must cancel that scheduled card first.");
      if (p.status !== "AVAILABLE" && p.status !== "REDEEMED") throw new RefundRejectedError("STATE", `The pass is ${p.status}`);
      [row] = await tx.$queryRawUnsafe<Row[]>(
        `INSERT INTO "RefundRequest" ("accountId",subject,basis,status,"requestKey","passId","orderId","amountMinor",currency,"purchasedAt","requestedByType","requestedById","requestReason","requestedAt","updatedAt")
         VALUES ($1::uuid,'PREMIUM_PASS',$7::"RefundBasis",'REQUESTED',$2,$8::uuid,$9::uuid,$3,'aud',$10,'STAFF',$4,$5,$6,$6) RETURNING ${COLS}`,
        ...common, input.basis, p.id, p.orderId, p.purchasedAt);
    } else {
      const [pay] = await tx.$queryRaw<{ id: string; accountId: string; subscriptionId: string | null; paidAt: Date | null; createdAt: Date; currency: string }[]>`
        SELECT id::text, "accountId"::text AS "accountId", "subscriptionId"::text AS "subscriptionId", "paidAt", "createdAt", currency FROM "BillingPayment" WHERE id = ${input.target.paymentId}::uuid`;
      if (!pay || pay.accountId !== input.accountId) throw new RefundRejectedError("NOT_FOUND", "No such payment for this account");
      if (pay.currency !== "aud") throw new RefundRejectedError("MALFORMED", "Only AUD payments are refundable here");
      const sub = input.target.kind === "SUBSCRIPTION_PAYMENT";
      if (sub && !pay.subscriptionId) throw new RefundRejectedError("MALFORMED", "That payment is not a membership payment");
      const [cov] = sub ? await tx.$queryRaw<{ from: Date | null; to: Date | null }[]>`
        SELECT MIN("coveredFrom") AS "from", MAX("coveredTo") AS "to" FROM "SubscriptionLifecycleEvent" e JOIN "BillingPayment" p ON p."stripeInvoiceId" = e."invoiceRef"
         WHERE p.id = ${pay.id}::uuid AND e."coveredFrom" IS NOT NULL` : [{ from: null, to: null }];
      [row] = await tx.$queryRawUnsafe<Row[]>(
        `INSERT INTO "RefundRequest" ("accountId",subject,basis,status,"requestKey","paymentId","subscriptionId","amountMinor",currency,"purchasedAt","coverageFrom","coverageTo","requestedByType","requestedById","requestReason","requestedAt","updatedAt")
         VALUES ($1::uuid,$7::"RefundSubject",$8::"RefundBasis",'REQUESTED',$2,$9::uuid,$10::uuid,$3,'aud',$11,$12,$13,'STAFF',$4,$5,$6,$6) RETURNING ${COLS}`,
        ...common, sub ? "SUBSCRIPTION_PAYMENT" : "PAYMENT", input.basis, pay.id, sub ? pay.subscriptionId : null, pay.paidAt ?? pay.createdAt, cov?.from ?? null, cov?.to ?? null);
    }
    await tx.$executeRaw`INSERT INTO "RefundEvent" ("refundId","toStatus","actorType","actorId","actorRole",reason,"amountMinor","occurredAt") VALUES (${row.id}::uuid, 'REQUESTED', 'STAFF', ${input.actor.id.slice(0, 80)}, ${input.actor.role ?? null}, ${input.reason.slice(0, 300)}, ${row.amountMinor}, ${input.now})`;
    await transition(tx, row, "UNDER_REVIEW", input.actor, input.now, { reason: "exceptional refund under review" });
    await auditRefund(tx, "refund.opened_exceptional", row, input.actor, input.now, input.context, { reason: input.reason, detail: { basis: input.basis, subject: row.subject } });
    return view(row);
  }, { timeout: 15_000, maxWait: 15_000 });
}

/**
 * Approves a refund. Voluntary: SYSTEM or STAFF, eligibility as at the REQUEST (the customer asked within the window), pass must still be
 * unused now. Exceptional: STAFF with a FINANCE/OWNER role, a reason and an evidence reference. Unused passes are held out of the balance
 * (REFUND_PENDING) in the same transaction, so a concurrent spend either took the pass first (approval refused) or cannot take it.
 */
export async function approveRefund(input: { refundId: string; actor: RefundActor; now: Date; reason?: string; evidenceRef?: string; entitlementDecision?: "KEEP_COVERAGE" | "END_COVERAGE_NOW"; context?: AuditContext }): Promise<RefundView> {
  return db.$transaction(async (tx) => {
    const r = await lockRefund(tx, input.refundId);
    await authorise(tx, "approve", input.actor, r.accountId);
    if (r.status === "APPROVED" || r.status === "AWAITING_PROVIDER" || r.status === "REFUNDED") return view(r);
    if (r.status !== "REQUESTED" && r.status !== "UNDER_REVIEW") throw new RefundRejectedError("STATE", `The refund is ${r.status}`);
    const exceptional = r.basis !== "VOLUNTARY_14_DAY";
    if (exceptional && (input.actor.type !== "STAFF" || !STAFF_APPROVERS.has(input.actor.role ?? "") || !input.reason?.trim() || !input.evidenceRef?.trim())) {
      throw new RefundRejectedError("NOT_AUTHORISED", "Exceptional refunds need a finance or owner staff approval with a reason and an evidence reference");
    }
    let decision: string;
    if (r.subject === "PREMIUM_PASS") {
      const [p] = await tx.$queryRaw<{ status: string }[]>`SELECT status::text AS status FROM "PremiumPass" WHERE id = ${r.passId}::uuid`;
      if (p.status === "HELD") throw new RefundRejectedError("PASS_RESERVED", "The pass is now reserved for a scheduled card");
      if (p.status === "AVAILABLE") {
        await beginPassRefund(tx, {
          accountId: r.accountId, passId: r.passId!, now: exceptional ? input.now : r.requestedAt, actor: passActor(input.actor), refundRef: r.id,
          ...(exceptional ? { statutory: { authorisedBy: input.actor.id, reference: input.evidenceRef! } } : {}),
        });
        decision = "PASS_WITHDRAWN";
      } else if (p.status === "REDEEMED" && exceptional) {
        decision = "NO_CHANGE"; // money only: the card stays delivered, no new pass, no negative balance
      } else throw new RefundRejectedError(p.status === "REDEEMED" ? "INELIGIBLE" : "STATE", p.status === "REDEEMED" ? "A used pass needs a staff statutory review" : `The pass is ${p.status}`);
    } else if (r.subject === "SUBSCRIPTION_PAYMENT") {
      decision = input.entitlementDecision ?? "KEEP_COVERAGE";
      if (decision === "END_COVERAGE_NOW") {
        // Phase 3G (F3): only the payment for the CURRENT paid coverage can end it; refunding an older invoice never ends newer coverage.
        const [c] = await tx.$queryRaw<{ coverageTo: Date | null; paidThrough: Date | null }[]>`
          SELECT r."coverageTo", s."paidThrough" FROM "RefundRequest" r JOIN "BillingSubscription" s ON s.id = r."subscriptionId" WHERE r.id = ${r.id}::uuid`;
        if (!c?.coverageTo || !c.paidThrough || c.coverageTo < c.paidThrough) {
          throw new RefundRejectedError("STATE", "This payment does not cover the current membership period, so it cannot end the membership. Keep coverage, or refund the current period's payment.");
        }
      }
    } else decision = "NO_CHANGE";
    await transition(tx, r, "APPROVED", input.actor, input.now, { decision: true, reason: input.reason ?? "voluntary 14-day refund of an unused pass", evidenceRef: input.evidenceRef, entitlementDecision: decision });
    await auditRefund(tx, "refund.approved", r, input.actor, input.now, input.context, { reason: input.reason ?? "voluntary 14-day refund of an unused pass", evidenceRef: input.evidenceRef, detail: { basis: r.basis, entitlementDecision: decision } });
    return view(r);
  }, { timeout: 15_000, maxWait: 15_000 });
}

export async function rejectRefund(input: { refundId: string; actor: RefundActor; now: Date; reason: string; context?: AuditContext }): Promise<RefundView> {
  return db.$transaction(async (tx) => {
    const r = await lockRefund(tx, input.refundId);
    await authorise(tx, "reject", input.actor, r.accountId);
    if (r.status === "REJECTED") return view(r);
    if (r.status !== "REQUESTED" && r.status !== "UNDER_REVIEW") throw new RefundRejectedError("STATE", `The refund is ${r.status}`);
    await transition(tx, r, "REJECTED", input.actor, input.now, { decision: true, reason: input.reason });
    await auditRefund(tx, "refund.rejected", r, input.actor, input.now, input.context, { reason: input.reason });
    await afterRefundClosedOnClosedWallet(tx, r, input.now);
    return view(r);
  });
}

/** Withdraw a refund before it reaches the provider. The owner (customer) or staff. An approved hold is released (Phase 3A). */
export async function cancelRefund(input: { refundId: string; actor: RefundActor; accountId?: string; now: Date; reason?: string; context?: AuditContext }): Promise<RefundView> {
  return db.$transaction(async (tx) => {
    const r = await lockRefund(tx, input.refundId);
    if (input.actor?.type === "CUSTOMER" && input.accountId !== undefined && r.accountId !== input.accountId) throw new RefundRejectedError("NOT_FOUND", "No such refund");
    await authorise(tx, "cancel", input.actor, r.accountId); // a customer must own the wallet (read from the database)
    if (r.status === "CANCELLED") return view(r);
    if (!["REQUESTED", "UNDER_REVIEW", "APPROVED"].includes(r.status)) throw new RefundRejectedError("STATE", `The refund is ${r.status}`);
    if (r.status === "APPROVED" && r.entitlementDecision === "PASS_WITHDRAWN") {
      await failPassRefund(tx, { accountId: r.accountId, passId: r.passId!, now: input.now, actor: passActor(input.actor), refundRef: r.id, reason: "refund withdrawn" });
    }
    await transition(tx, r, "CANCELLED", input.actor, input.now, { reason: input.reason ?? "withdrawn" });
    await auditRefund(tx, "refund.cancelled", r, input.actor, input.now, input.context, { reason: input.reason ?? "withdrawn" });
    await afterRefundClosedOnClosedWallet(tx, r, input.now);
    return view(r);
  });
}

/** The charge an approved refund returns money on: its own payment, or the (single) payment of the pass's order. */
async function paymentUnderDispute(tx: Tx, chargeRef: string): Promise<boolean> {
  const [d] = await tx.$queryRaw<{ n: number }[]>`
    SELECT count(*)::int AS n FROM "BillingDispute" d JOIN "BillingPayment" b ON b.id = d."paymentId"
     WHERE b."stripeChargeId" = ${chargeRef} AND d.status NOT IN ('won','warning_closed')`;
  return d.n > 0;
}

async function chargeOf(tx: Tx, r: Row): Promise<string | null> {
  const [p] = await tx.$queryRaw<{ ref: string }[]>`
    SELECT "stripeChargeId" AS ref FROM "BillingPayment"
     WHERE (${r.paymentId}::uuid IS NOT NULL AND id = ${r.paymentId}::uuid) OR (${r.paymentId}::uuid IS NULL AND ${r.orderId}::uuid IS NOT NULL AND "orderId" = ${r.orderId}::uuid)
     ORDER BY "createdAt", id LIMIT 1`;
  return p?.ref ?? null;
}

/**
 * Submits an approved refund through the provider adapter (simulated by default; E2E: stripe-refunds.ts). P2D: three steps, and NO
 * database transaction is open while the provider is called:
 *  1. intent (one short transaction): APPROVED → AWAITING_PROVIDER with no provider ref yet. From here the refund can no longer be
 *     cancelled or rejected (the status trigger forbids it), which is what the old row lock across the provider call guaranteed.
 *  2. the provider call, outside any transaction, with a deterministic idempotency key (the refund id): repeating it after an
 *     interruption returns the same provider refund, never a second one.
 *  3. apply (one short transaction): record the provider ref exactly once; a concurrent or repeated apply is a no-op, and a different
 *     ref for the same refund is refused.
 * Interrupted between 1 and 3 (crash, timeout, provider error): the refund stays AWAITING_PROVIDER without a ref. Calling submitRefund
 * again resumes at step 2; the verified provider event adopts the ref on its own (adoptProviderRefundTx); refund reconciliation
 * reports SUBMISSION_UNCONFIRMED until one of those happens.
 */
export async function submitRefund(input: { refundId: string; now: Date; actor: RefundActor; adapter?: RefundProviderAdapter; context?: AuditContext; attemptId?: string }): Promise<RefundView> {
  const adapter = input.adapter ?? simulatedRefundAdapter;
  // PG2C (A-2): one durable id per submission ATTEMPT keys its attempt-level audit rows (resumed, failed). Two genuinely separate
  // attempts always differ, whatever their timestamps; reprocessing the same attempt (the same attemptId, e.g. an operator command's
  // correlation id) records once. Never derived from the caller's clock.
  const attemptId = (input.attemptId ?? input.context?.correlationId ?? randomUUID()).slice(0, 80);
  const intent = await db.$transaction(async (tx) => {
    const r = await lockRefund(tx, input.refundId);
    await authorise(tx, "submit", input.actor, r.accountId); // PG2C (D-A): money leaves only on an OWNER's submission
    if (r.status === "AWAITING_PROVIDER" && !r.providerRefundRef) {
      await auditRefund(tx, "refund.submit.resumed", r, input.actor, input.now, input.context, { idempotencyKey: `refund.submit.resumed:${r.id}:${attemptId}`, reason: "interrupted submission resumed", detail: { attemptId } });
      return { r, chargeRef: await chargeOf(tx, r), resume: true };
    }
    if (r.status === "AWAITING_PROVIDER" || r.status === "REFUNDED" || r.status === "FAILED") return { r, chargeRef: null, done: true };
    if (r.status !== "APPROVED") throw new RefundRejectedError("STATE", `The refund is ${r.status}`);
    const chargeRef = await chargeOf(tx, r);
    if (!chargeRef && adapter !== simulatedRefundAdapter) throw new RefundRejectedError("STATE", "No recorded payment to refund");
    // PG2D: no money leaves for a payment under a card dispute that was not resolved in Mawica's favour (open, lost, prevented, on
    // appeal): the cardholder's bank already holds or returned those funds, so a refund would return them twice. The dispute decides.
    if (chargeRef && (await paymentUnderDispute(tx, chargeRef))) throw new RefundRejectedError("DISPUTED", "This payment is under a card dispute; the dispute decides the outcome, not a refund");
    await transition(tx, r, "AWAITING_PROVIDER", { type: "SYSTEM", id: "refund-adapter" }, input.now, { reason: "submission started (provider call pending)" });
    await auditRefund(tx, "refund.submit.intent", r, input.actor, input.now, input.context, { reason: "submission started (provider call pending)", detail: { simulated: adapter === simulatedRefundAdapter, attemptId } });
    return { r, chargeRef, resume: false };
  }, { timeout: 15_000, maxWait: 15_000 });
  if ("done" in intent) return view(intent.r);

  const request = { refundId: intent.r.id, amountMinor: intent.r.amountMinor, currency: "aud" as const, chargeRef: intent.chargeRef };
  let providerRefundRef: string;
  let adopted = false;
  try {
    // PG2C (F-4): a resume first looks for the refund an earlier attempt may already have created, so a resume after the provider's
    // idempotency window cannot pay twice. A first submission needs no lookup (nothing can exist yet; the key covers retries).
    const existing = intent.resume && adapter.findExisting ? await adapter.findExisting(request) : null;
    if (existing) {
      providerRefundRef = existing.providerRefundRef;
      adopted = true;
    } else {
      ({ providerRefundRef } = await adapter.submit(request));
    }
  } catch (e) {
    // Best effort: the provider error happened outside any transaction. The refund stays AWAITING_PROVIDER without a ref (resumable).
    await db.$transaction((tx) => auditRefund(tx, "refund.submit.failed", intent.r, input.actor, new Date(), input.context, {
      idempotencyKey: `refund.submit.failed:${intent.r.id}:${attemptId}`, detail: { attemptId }, reason: `provider call failed: ${e instanceof RefundRejectedError ? e.code : e instanceof Error ? e.name : "error"}`.slice(0, 300),
    })).catch(() => undefined);
    throw e;
  }

  return db.$transaction(async (tx) => {
    const r = await lockRefund(tx, input.refundId);
    if (r.providerRefundRef === providerRefundRef) return view(r); // already recorded, with its one audit outcome (the webhook or a parallel resume)
    if (r.providerRefundRef) throw new RefundRejectedError("STATE", "A different provider refund is already recorded for this refund");
    if (r.status !== "AWAITING_PROVIDER") throw new RefundRejectedError("STATE", `The refund is ${r.status}`);
    await recordProviderRef(tx, r, providerRefundRef, input.now, adopted ? "existing provider refund adopted (resumed)" : adapter === simulatedRefundAdapter ? "submitted (simulated provider)" : intent.resume ? "submitted to the provider (resumed)" : "submitted to the provider");
    await recordSubmissionOutcome(tx, r, adopted ? "refund.submit.adopted" : "refund.submit.sent", input.actor, input.now, {
      providerRefundRef, source: intent.resume ? "operator-resume" : "operator", simulated: adapter === simulatedRefundAdapter, context: input.context, attemptId,
      reason: adopted ? "existing provider refund adopted on resume (no new refund)" : "submitted to the provider",
    });
    return view(r);
  }, { timeout: 15_000, maxWait: 15_000 });
}

/** Sets the provider ref of a refund that is AWAITING_PROVIDER without one (no status change), with a history row. */
async function recordProviderRef(tx: Tx, r: Row, providerRefundRef: string, now: Date, reason: string): Promise<void> {
  await tx.$executeRaw`UPDATE "RefundRequest" SET "providerRefundRef" = ${providerRefundRef}, "updatedAt" = ${now} WHERE id = ${r.id}::uuid AND "providerRefundRef" IS NULL`;
  await tx.$executeRaw`
    INSERT INTO "RefundEvent" ("refundId","fromStatus","toStatus","actorType","actorId",reason,"amountMinor","occurredAt")
    VALUES (${r.id}::uuid, ${r.status}, ${r.status}, 'SYSTEM', 'refund-adapter', ${reason}, ${r.amountMinor}, ${now})`;
  r.providerRefundRef = providerRefundRef;
}

/** E2E: the charge and amount Mawica approved for a refund (for verifying a provider refund that claims to be this one). */
export async function refundExpectation(tx: Tx, refundId: string): Promise<{ status: RefundStatus; chargeRef: string | null; amountMinor: number; providerRefundRef: string | null } | null> {
  if (!/^[0-9a-f-]{36}$/i.test(refundId)) return null;
  const [r] = await tx.$queryRawUnsafe<Row[]>(`SELECT ${COLS} FROM "RefundRequest" WHERE id = $1::uuid`, refundId);
  return r ? { status: r.status, chargeRef: await chargeOf(tx, r), amountMinor: r.amountMinor, providerRefundRef: r.providerRefundRef } : null;
}

/**
 * E2E: a verified provider refund exists for a refund whose submission was never recorded (a timeout or crash): adopt it. P2D: that
 * is a refund AWAITING_PROVIDER without a provider ref (intent recorded, apply step lost); APPROVED is still accepted for refunds
 * whose intent predates P2D.
 */
export async function adoptProviderRefundTx(tx: Tx, refundId: string, providerRefundRef: string, now: Date, source: "webhook" | "sweep" = "webhook"): Promise<boolean> {
  const r = await lockRefund(tx, refundId);
  const system: RefundActor = { type: "SYSTEM", id: "refund-provider" };
  if (r.status === "AWAITING_PROVIDER" && !r.providerRefundRef) {
    await recordProviderRef(tx, r, providerRefundRef, now, "submission confirmed by the provider");
    // PG2C (A-1): the recovered submission's audit outcome, in this same transaction, attributed to the provider-fact actor.
    await recordSubmissionOutcome(tx, r, "refund.submit.adopted", system, now, { providerRefundRef, source, reason: `interrupted submission recovered from a verified provider fact (${source}); no new refund` });
    return true;
  }
  if (r.status !== "APPROVED") return false;
  await transition(tx, r, "AWAITING_PROVIDER", system, now, { providerRefundRef, reason: "submission confirmed by the provider" });
  await recordSubmissionOutcome(tx, r, "refund.submit.adopted", system, now, { providerRefundRef, source, reason: `provider refund adopted from a verified provider fact (${source}) without a recorded submission intent` });
  return true;
}

export type RefundOutcomeFact = { factId: string; refundId: string; providerRefundRef: string; outcome: "SUCCEEDED" | "FAILED" | "PENDING"; amountMinor?: number; currency?: string; failureReason?: string; occurredAt: Date };

/**
 * Applies ONE verified (simulated) provider outcome. Duplicate facts are no-ops (unique per refund); a fact for a refund that is not
 * awaiting the provider is stale. SUCCEEDED completes; FAILED restores what the refund held — except on a closed wallet, where nothing
 * is silently credited: the pass is forfeited and the money still owed is kept in an account-independent resolution record.
 */
export async function applyRefundOutcome(f: RefundOutcomeFact, now: Date): Promise<{ outcome: "APPLIED" | "DUPLICATE" | "STALE"; status: RefundStatus }> {
  if (!f.factId || f.factId.length > 150) throw new RefundRejectedError("MALFORMED", "Malformed refund fact");
  return db.$transaction((tx) => applyRefundOutcomeTx(tx, f, now), { timeout: 15_000, maxWait: 15_000 });
}

/** E2E: the same rules inside the caller's transaction (the webhook's, so the event claim and its effects commit together). */
export async function applyRefundOutcomeTx(tx: Tx, f: RefundOutcomeFact, now: Date): Promise<{ outcome: "APPLIED" | "DUPLICATE" | "STALE"; status: RefundStatus }> {
  if (!f.factId || f.factId.length > 150) throw new RefundRejectedError("MALFORMED", "Malformed refund fact");
  {
    const r = await lockRefund(tx, f.refundId);
    const [dup] = await tx.$queryRaw<{ n: bigint }[]>`SELECT COUNT(*) AS n FROM "RefundEvent" WHERE "refundId" = ${r.id}::uuid AND "factId" = ${f.factId}`;
    if (Number(dup.n) > 0) return { outcome: "DUPLICATE" as const, status: r.status };
    const system: RefundActor = { type: "SYSTEM", id: "refund-provider" };
    if (r.status !== "AWAITING_PROVIDER" || r.providerRefundRef !== f.providerRefundRef) {
      await tx.$executeRaw`INSERT INTO "RefundEvent" ("refundId","fromStatus","toStatus","actorType","actorId",reason,"factId","occurredAt") VALUES (${r.id}::uuid, ${r.status}, ${r.status}, 'SYSTEM', 'refund-provider', ${`stale ${f.outcome}`}, ${f.factId}, ${f.occurredAt})`;
      return { outcome: "STALE" as const, status: r.status };
    }
    if (f.outcome === "PENDING") {
      await tx.$executeRaw`INSERT INTO "RefundEvent" ("refundId","fromStatus","toStatus","actorType","actorId",reason,"factId","occurredAt") VALUES (${r.id}::uuid, ${r.status}, ${r.status}, 'SYSTEM', 'refund-provider', 'provider: pending', ${f.factId}, ${f.occurredAt})`;
      return { outcome: "APPLIED" as const, status: r.status };
    }
    const closed = await walletClosed(tx, r.accountId);
    if (f.outcome === "SUCCEEDED") {
      if (f.amountMinor !== r.amountMinor || f.currency !== "aud") throw new RefundRejectedError("AMOUNT", "Settled amount or currency differs from the approved refund");
      await transition(tx, r, "REFUNDED", system, now, { settled: true, factId: f.factId, reason: "provider: refunded" });
      if (r.subject === "PREMIUM_PASS") {
        const [p] = await tx.$queryRaw<{ status: string }[]>`SELECT status::text AS status FROM "PremiumPass" WHERE id = ${r.passId}::uuid`;
        if (p.status === "REFUND_PENDING") await completePassRefund(tx, { accountId: r.accountId, passId: r.passId!, now, actor: passActor(system), refundRef: r.id });
        else await recordUsedPassStatutoryRefund(tx, { accountId: r.accountId, passId: r.passId!, actor: passActor(system), refundRef: r.id, reason: `statutory refund ${r.basis}` });
        // Phase 3G (F1): mirror the money onto the order's payment record when one exists (the same mirror payment refunds use).
        await tx.$executeRaw`
          UPDATE "BillingPayment" SET "amountRefunded" = "amountRefunded" + ${r.amountMinor}, "updatedAt" = now()
           WHERE id = (SELECT id FROM "BillingPayment" WHERE "orderId" = ${r.orderId}::uuid AND amount - "amountRefunded" >= ${r.amountMinor} ORDER BY "createdAt", id LIMIT 1)`;
      } else {
        await tx.$executeRaw`UPDATE "BillingPayment" SET "amountRefunded" = "amountRefunded" + ${r.amountMinor}, "updatedAt" = now() WHERE id = ${r.paymentId}::uuid`;
        if (r.subject === "SUBSCRIPTION_PAYMENT" && r.entitlementDecision === "END_COVERAGE_NOW") {
          const [c] = await tx.$queryRaw<{ coverageTo: Date | null; paidThrough: Date | null }[]>`
            SELECT r."coverageTo", s."paidThrough" FROM "RefundRequest" r JOIN "BillingSubscription" s ON s.id = r."subscriptionId" WHERE r.id = ${r.id}::uuid`;
          if (c?.coverageTo && c.paidThrough && c.coverageTo >= c.paidThrough) await endSubscriptionForRefund(tx, r.subscriptionId!, r.id, f.occurredAt, now);
          else await tx.$executeRaw`INSERT INTO "RefundEvent" ("refundId","fromStatus","toStatus","actorType","actorId",reason,"occurredAt") VALUES (${r.id}::uuid, 'REFUNDED', 'REFUNDED', 'SYSTEM', 'refund-provider', 'coverage kept: newer paid coverage exists since approval', ${now})`;
        }
      }
      await resolveResolutionsForRefund(tx, r.id, now, "refund completed");
      return { outcome: "APPLIED" as const, status: r.status };
    }
    await transition(tx, r, "FAILED", system, now, { settled: true, factId: f.factId, failureReason: f.failureReason?.slice(0, 120) ?? "provider failure", reason: "provider: failed" });
    if (r.subject === "PREMIUM_PASS" && r.entitlementDecision === "PASS_WITHDRAWN") {
      if (closed) await forfeitPass(tx, { accountId: r.accountId, passId: r.passId!, actor: passActor(system), reason: "refund failed after account closure (money owed: see resolution)", evidenceRef: r.id });
      else await failPassRefund(tx, { accountId: r.accountId, passId: r.passId!, now, actor: passActor(system), refundRef: r.id, reason: f.failureReason ?? "provider failure" });
    }
    if (closed) {
      await openResolution(tx, { accountId: r.accountId, kind: "REFUND_FAILED_AFTER_CLOSURE", dedupeKey: `refund_failed:${r.id}`, refundId: r.id, amountMinor: r.amountMinor, now, carryContactFromRefund: r.id });
      await resolveResolutionsForRefund(tx, r.id, now, "superseded: refund failed after closure", { onlyKind: "REFUND_OPEN_AT_CLOSURE" });
    }
    return { outcome: "APPLIED" as const, status: r.status };
  }
}

async function walletClosed(tx: Tx, accountId: string): Promise<boolean> {
  const [a] = await tx.$queryRaw<{ closedAt: Date | null }[]>`SELECT "closedAt" FROM "CreditAccount" WHERE id = ${accountId}::uuid`;
  return !!a?.closedAt;
}

/** A refund rejected or withdrawn after account closure: the pass it covered cannot go back to a closed wallet; it is forfeited. */
async function afterRefundClosedOnClosedWallet(tx: Tx, r: Row, now: Date): Promise<void> {
  if (!(await walletClosed(tx, r.accountId))) return;
  if (r.subject === "PREMIUM_PASS") {
    const [p] = await tx.$queryRaw<{ status: string }[]>`SELECT status::text AS status FROM "PremiumPass" WHERE id = ${r.passId}::uuid`;
    if (p.status === "AVAILABLE") await forfeitPass(tx, { accountId: r.accountId, passId: r.passId!, actor: { type: "SYSTEM", id: "account-deletion" }, reason: "refund not granted after account closure", evidenceRef: r.id });
  }
  await resolveResolutionsForRefund(tx, r.id, now, `refund ${r.status.toLowerCase()}`);
}

/** The account's refunds, newest first (customer view / deletion summary). */
export async function listRefunds(tx: Tx, accountId: string): Promise<RefundView[]> {
  return (await tx.$queryRawUnsafe<Row[]>(`SELECT ${COLS} FROM "RefundRequest" WHERE "accountId" = $1::uuid ORDER BY "requestedAt" DESC, id`, accountId)).map(view);
}

export type RefundDrift = { refundId: string; problem: "PASS_STATE_MISMATCH" | "PAYMENT_REFUNDED_MISMATCH" | "OVER_ORIGINAL_PAYMENT" | "STALE_AWAITING_PROVIDER" | "CLOSED_WALLET_OPEN_REFUND_UNRECORDED" | "SUBMISSION_UNCONFIRMED" };

/** Refund reconciliation (expected: no rows). */
export async function reconcileRefunds(tx: Tx, now: Date, accountId?: string): Promise<RefundDrift[]> {
  const acc = accountId ?? null;
  const rows = await tx.$queryRaw<{ refundId: string; problem: RefundDrift["problem"] }[]>`
    SELECT r.id::text AS "refundId", 'PASS_STATE_MISMATCH' AS problem FROM "RefundRequest" r JOIN "PremiumPass" p ON p.id = r."passId"
     WHERE (${acc}::uuid IS NULL OR r."accountId" = ${acc}::uuid) AND (
           (r.status IN ('APPROVED','AWAITING_PROVIDER') AND r."entitlementDecision" = 'PASS_WITHDRAWN' AND p.status::text NOT IN ('REFUND_PENDING'))
        OR (r.status = 'REFUNDED' AND r."entitlementDecision" = 'PASS_WITHDRAWN' AND p.status::text <> 'REFUNDED')
        OR (r.status = 'REFUNDED' AND r."entitlementDecision" = 'NO_CHANGE' AND p.status::text <> 'REDEEMED'))
    UNION ALL
    SELECT r.id::text, 'OVER_ORIGINAL_PAYMENT' FROM "RefundRequest" r JOIN "BillingOrder" o ON o.id = r."orderId"
     WHERE (${acc}::uuid IS NULL OR r."accountId" = ${acc}::uuid) AND r.status::text NOT IN ('REJECTED','CANCELLED','FAILED')
       AND (SELECT SUM(x."amountMinor") FROM "RefundRequest" x WHERE x."orderId" = o.id AND x.status::text NOT IN ('REJECTED','CANCELLED','FAILED')) > o."amountTotal"
    UNION ALL
    SELECT MIN(r.id::text), 'PAYMENT_REFUNDED_MISMATCH' FROM "RefundRequest" r JOIN "BillingPayment" p ON p.id = r."paymentId"
     WHERE (${acc}::uuid IS NULL OR r."accountId" = ${acc}::uuid)
     GROUP BY p.id, p."amountRefunded" HAVING p."amountRefunded" < COALESCE(SUM(r."amountMinor") FILTER (WHERE r.status = 'REFUNDED'), 0)
    UNION ALL
    SELECT MIN(r.id::text), 'OVER_ORIGINAL_PAYMENT' FROM "RefundRequest" r JOIN "BillingPayment" p ON p.id = r."paymentId" OR p."orderId" = r."orderId"
     WHERE (${acc}::uuid IS NULL OR r."accountId" = ${acc}::uuid) AND r.status::text NOT IN ('REJECTED','CANCELLED','FAILED') AND p."orderId" IS NOT NULL
     GROUP BY p."orderId" HAVING SUM(r."amountMinor") > (SELECT SUM(x.amount) FROM "BillingPayment" x WHERE x."orderId" = p."orderId")
    UNION ALL
    SELECT r.id::text, 'STALE_AWAITING_PROVIDER' FROM "RefundRequest" r
     WHERE (${acc}::uuid IS NULL OR r."accountId" = ${acc}::uuid) AND r.status = 'AWAITING_PROVIDER' AND r."updatedAt" < ${new Date(now.getTime() - 7 * 86_400_000)}
    UNION ALL
    SELECT r.id::text, 'SUBMISSION_UNCONFIRMED' FROM "RefundRequest" r
     WHERE (${acc}::uuid IS NULL OR r."accountId" = ${acc}::uuid) AND r.status = 'AWAITING_PROVIDER' AND r."providerRefundRef" IS NULL
       AND r."updatedAt" < ${new Date(now.getTime() - 15 * 60_000)}
    UNION ALL
    SELECT r.id::text, 'CLOSED_WALLET_OPEN_REFUND_UNRECORDED' FROM "RefundRequest" r JOIN "CreditAccount" a ON a.id = r."accountId"
     WHERE (${acc}::uuid IS NULL OR r."accountId" = ${acc}::uuid) AND a."closedAt" IS NOT NULL AND r.status::text IN ('REQUESTED','UNDER_REVIEW','APPROVED','AWAITING_PROVIDER')
       AND EXISTS (SELECT 1 FROM "AccountDeletion" d WHERE d."accountId" = a.id AND d."financialRecordedAt" IS NOT NULL)
       AND NOT EXISTS (SELECT 1 FROM "FinancialResolution" f WHERE f."refundId" = r.id)`;
  return rows;
}
