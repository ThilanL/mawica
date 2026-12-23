import "server-only";
import { randomInt } from "node:crypto";
import type { Prisma } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { postgresMediaStore, type MediaStore } from "@/modules/media/store";
import { cancelAllForOwner } from "@/modules/scheduling/service";
import { forfeitPass, passRefundEligibility, VOLUNTARY_REFUND_DAYS } from "@/modules/wallet/passes";
import { settleReservation } from "@/modules/wallet/engine";
import { lifecycleStateOf, type SubRow } from "@/modules/billing/lifecycle-core";
import { openResolution } from "./resolutions";
import { configuredDeletionRegistry, RegistryUnavailableError, type DeletionRegistry } from "./registry";
import type { CancellationAdapter } from "@/modules/billing/provider-adapters";
import { stripeCancellationAdapter } from "@/modules/billing/subscriptions/provider";

/**
 * Account deletion (Stripe Phase 3F, P3-2). Durable and resumable: one AccountDeletion row moves through
 *   REQUESTED → IDENTITY_CONFIRMED → ACCOUNT_RESTRICTED → BILLING_CANCELLATION_PENDING → FINANCIAL_RESOLUTION_PENDING → DATA_REMOVAL_PENDING → COMPLETED
 * (RETRY_REQUIRED on any failure, resuming at the failed step). Each step is its own transaction and idempotent. The row keeps the
 * opaque user id (restore safeguard) and counts only; never the email, names or card content.
 *
 *  - Confirmation needs the signed-in owner, a RECENT sign-in, the typed confirmation, and (when passes would be given up) an explicit,
 *    informed forfeiture acknowledgement. Arrears never block a request. Duplicate requests return the open deletion.
 *  - Restriction (immediately on confirmation): the wallet is closed (never reopened), every session is revoked, every undelivered
 *    schedule is cancelled and its reservation released, remaining unused passes without an open refund are forfeited with a
 *    compensating ledger entry. Open refunds continue; nothing is refunded automatically.
 *  - Billing: future renewals are cancelled through the provider adapter (E2E: Stripe, immediate cancel), called OUTSIDE the step's
 *    transaction (P2C D5); the step completes only on a VERIFIED provider fact (cancellation scheduled or subscription ended).
 *  - Financial resolution: every open money matter (open refund, arrears) is copied into an account-independent record; the contact
 *    email is kept there ONLY while the matter is open (owner decision).
 *  - Data removal: published card links are revoked, card text is erased, personal media bytes are deleted through the media store
 *    (never catalogue assets: they are static files, not owned rows), recipients, profile, settings, sign-in methods and the user row go.
 *    Financial records stay (wallet, ledger, orders, payments, passes, subscriptions, refunds, lifecycle history), all linked only to the
 *    pseudonymous wallet id.
 */
type Tx = Prisma.TransactionClient;
export const RECENT_AUTH_MS = 15 * 60_000;
export const DELETION_CONFIRMATION = "DELETE";
export type DeletionStatus = "REQUESTED" | "IDENTITY_CONFIRMED" | "ACCOUNT_RESTRICTED" | "BILLING_CANCELLATION_PENDING" | "FINANCIAL_RESOLUTION_PENDING" | "DATA_REMOVAL_PENDING" | "COMPLETED" | "RETRY_REQUIRED";

export class DeletionRejectedError extends Error {
  constructor(public readonly code: "RECENT_AUTH_REQUIRED" | "CONFIRMATION_REQUIRED" | "FORFEITURE_NOT_ACKNOWLEDGED" | "NOT_FOUND" | "MALFORMED", message: string) { super(message); }
}

export { simulatedCancellationAdapter, type CancellationAdapter } from "@/modules/billing/provider-adapters";
/** registry: undefined → the configured one; null → none configured (deletions stop before data removal and escalate). */
export type DeletionDeps = { media?: MediaStore; cancellation?: CancellationAdapter; registry?: DeletionRegistry | null };

// Phase 3G approved operational design: bounded exponential backoff, escalation to staff, never a false completion, and no indefinite
// retention of personal data while a provider cancellation stays unconfirmed. Configurable here; documented in the billing runbook.
export const RETRY_BASE_MS = 5 * 60_000;
export const RETRY_MAX_MS = 6 * 3_600_000;
export const ESCALATE_AFTER_ATTEMPTS = 6;
export const BILLING_ESCALATE_AFTER_MS = 7 * 86_400_000;
export const BILLING_PROCEED_AFTER_MS = 30 * 86_400_000;
export const retryDelayMs = (attempts: number) => Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.max(0, attempts - 1));

// ------------------------------------------------------------------ summary shown before confirmation

export type DeletionSummary = {
  passes: {
    available: number; reserved: number; refundPending: number; originalValueMinor: number;
    items: { id: string; status: string; purchasedAt: string; unitAmountMinor: number; voluntaryRefundUntil: string; voluntarilyRefundable: boolean; openRefund: boolean }[];
    /** Passes that would be given up on deletion (no open refund). */
    forfeitable: number;
  };
  refunds: { open: number };
  membership: { plan: string; state: string; renews: boolean; paidThrough: string | null; arrears: boolean } | null;
  scheduledCards: { waiting: number; paused: number; awaitingConfirmation: number };
  publishedCards: number; personalMedia: number; savedRecipients: number;
  deletion: { status: DeletionStatus; reference: string; requestedAt: string } | null;
};

export async function deletionSummary(userId: string, now: Date): Promise<DeletionSummary> {
  return db.$transaction(async (tx) => {
    const acc = await tx.creditAccount.findUnique({ where: { userId }, select: { id: true } });
    const accountId = acc?.id ?? "00000000-0000-0000-0000-000000000000";
    const passes = await tx.$queryRaw<{ id: string; status: string; purchasedAt: Date; unit: number; openRefund: boolean }[]>`
      SELECT p.id::text, p.status::text AS status, p."purchasedAt", (o."amountTotal" / o.quantity) AS unit,
             EXISTS (SELECT 1 FROM "RefundRequest" r WHERE r."passId" = p.id AND r.status IN ('REQUESTED','UNDER_REVIEW','APPROVED','AWAITING_PROVIDER')) AS "openRefund"
        FROM "PremiumPass" p JOIN "BillingOrder" o ON o.id = p."orderId"
       WHERE p."accountId" = ${accountId}::uuid AND p.status::text IN ('AVAILABLE','HELD','REFUND_PENDING') ORDER BY p."purchasedAt"`;
    const items = passes.map((p) => {
      const until = new Date(p.purchasedAt.getTime() + VOLUNTARY_REFUND_DAYS * 86_400_000);
      return { id: p.id, status: p.status, purchasedAt: p.purchasedAt.toISOString(), unitAmountMinor: Number(p.unit), voluntaryRefundUntil: until.toISOString(), voluntarilyRefundable: p.status === "AVAILABLE" && !p.openRefund && passRefundEligibility(p, now).eligible, openRefund: p.openRefund };
    });
    const [refunds] = await tx.$queryRaw<{ n: bigint }[]>`SELECT COUNT(*) AS n FROM "RefundRequest" WHERE "accountId" = ${accountId}::uuid AND status IN ('REQUESTED','UNDER_REVIEW','APPROVED','AWAITING_PROVIDER')`;
    const [sub] = await tx.$queryRaw<(SubRow & { catalogueCode: string })[]>`
      SELECT id::text, "accountId"::text AS "accountId", "entitlementState"::text AS state, livemode, "billingAnchor", "paidThrough", "graceStartedAt", "graceEndsAt", "graceInvoiceId", "cancelAtPeriodEnd", "lastStripeEventAt", "catalogueCode"
        FROM "BillingSubscription" WHERE "accountId" = ${accountId}::uuid AND "entitlementState" <> 'ENDED' ORDER BY "updatedAt" DESC LIMIT 1`;
    const [sched] = await tx.$queryRaw<{ waiting: bigint; paused: bigint; awaiting: bigint }[]>`
      SELECT COUNT(*) FILTER (WHERE status IN ('SCHEDULED','PROCESSING')) AS waiting, COUNT(*) FILTER (WHERE status = 'PAUSED') AS paused, COUNT(*) FILTER (WHERE status = 'AWAITING_CONFIRMATION') AS awaiting
        FROM "ScheduledDelivery" WHERE "ownerId" = ${userId}::uuid`;
    const [counts] = await tx.$queryRaw<{ published: bigint; media: bigint; recipients: bigint }[]>`
      SELECT (SELECT COUNT(*) FROM "Card" WHERE "ownerId" = ${userId}::uuid AND status = 'PUBLISHED') AS published,
             (SELECT COUNT(*) FROM "CardMedia" WHERE "ownerId" = ${userId}::uuid) AS media,
             (SELECT COUNT(*) FROM "Recipient" WHERE "ownerId" = ${userId}::uuid) AS recipients`;
    const [del] = await tx.$queryRaw<{ status: DeletionStatus; reference: string; requestedAt: Date }[]>`
      SELECT status::text AS status, reference, "requestedAt" FROM "AccountDeletion" WHERE "accountId" = ${accountId}::uuid ORDER BY "requestedAt" DESC LIMIT 1`;
    const state = sub ? lifecycleStateOf(sub, now) : null;
    return {
      passes: {
        available: items.filter((p) => p.status === "AVAILABLE").length, reserved: items.filter((p) => p.status === "HELD").length,
        refundPending: items.filter((p) => p.status === "REFUND_PENDING").length,
        originalValueMinor: items.filter((p) => p.status !== "REFUND_PENDING").reduce((a, p) => a + p.unitAmountMinor, 0),
        items, forfeitable: items.filter((p) => (p.status === "AVAILABLE" || p.status === "HELD") && !p.openRefund).length,
      },
      refunds: { open: Number(refunds.n) },
      membership: sub && state ? { plan: sub.catalogueCode.split("_")[0], state, renews: state !== "CANCEL_SCHEDULED" && state !== "ENDED" && sub.state !== "PENDING", paidThrough: sub.paidThrough?.toISOString() ?? null, arrears: state === "GRACE" || state === "SUSPENDED" } : null,
      scheduledCards: { waiting: Number(sched.waiting), paused: Number(sched.paused), awaitingConfirmation: Number(sched.awaiting) },
      publishedCards: Number(counts.published), personalMedia: Number(counts.media), savedRecipients: Number(counts.recipients),
      deletion: del ? { status: del.status, reference: del.reference, requestedAt: del.requestedAt.toISOString() } : null,
    };
  });
}

// ------------------------------------------------------------------ request (confirmation)

const ALPHABET = "0123456789ABCDEFGHJKLMNPQRSTUVWXYZ".replace(/[OI]/g, "");
const newReference = () => `MWC-${Array.from({ length: 4 }, () => ALPHABET[randomInt(ALPHABET.length)]).join("")}-${Array.from({ length: 4 }, () => ALPHABET[randomInt(ALPHABET.length)]).join("")}`;
export type DeletionView = { id: string; status: DeletionStatus; reference: string; requestedAt: string };

/**
 * The signed-in owner confirms deletion. `authenticatedAt` is when their current session was created (recent sign-in required).
 * Idempotent per requestKey and per account (one open deletion). The RESTRICTION happens in the same transaction as the confirmation
 * (Phase 3G, F7/F8): the wallet is closed, every session revoked, schedules cancelled and passes forfeited atomically with the
 * confirmation, and the forfeiture acknowledgement is checked against the pass rows locked in that transaction.
 */
export type DeletionOperator = { id: string; verifiedBy: OwnershipVerification };
/** How a staff operator verified that the requester owns the account (B12; recorded in the audit log, never the evidence itself). */
export const OWNERSHIP_VERIFICATIONS = ["email-reply", "signed-in-request"] as const;
export type OwnershipVerification = (typeof OWNERSHIP_VERIFICATIONS)[number];

/**
 * B12: `operator` marks a deletion requested by the verified owner through support and carried out by staff with the operator CLI
 * (self-service deletion is off). The recent-sign-in check is replaced by the operator's ownership verification attestation, which is
 * recorded in the audit entry together with the operator reference. Everything else is the same workflow.
 */
export async function requestAccountDeletion(input: {
  user: { id: string; email: string }; authenticatedAt: Date; requestKey: string; confirmation: string; acknowledgeForfeiture: boolean; now: Date;
  operator?: DeletionOperator;
}, deps: DeletionDeps = {}): Promise<DeletionView> {
  if (!/^[A-Za-z0-9_-]{8,80}$/.test(input.requestKey)) throw new DeletionRejectedError("MALFORMED", "Invalid request key");
  if (input.confirmation !== DELETION_CONFIRMATION) throw new DeletionRejectedError("CONFIRMATION_REQUIRED", `Type ${DELETION_CONFIRMATION} to confirm`);
  if (input.operator) {
    if (!/^[A-Za-z0-9._-]{2,80}$/.test(input.operator.id) || !OWNERSHIP_VERIFICATIONS.includes(input.operator.verifiedBy)) throw new DeletionRejectedError("MALFORMED", "Invalid operator attestation");
  } else if (input.now.getTime() - input.authenticatedAt.getTime() > RECENT_AUTH_MS || input.authenticatedAt > input.now) {
    throw new DeletionRejectedError("RECENT_AUTH_REQUIRED", "For your security, please sign in again before deleting your account.");
  }
  const summary = await deletionSummary(input.user.id, input.now);
  const created = await db.$transaction(async (tx) => {
    const acc = await tx.creditAccount.findUnique({ where: { userId: input.user.id }, select: { id: true } });
    if (!acc) throw new DeletionRejectedError("NOT_FOUND", "No account");
    await tx.$queryRaw`SELECT id FROM "CreditAccount" WHERE id = ${acc.id}::uuid FOR NO KEY UPDATE`; // one request at a time per account (wallet → grants/passes → schedules)
    const [existing] = await tx.$queryRaw<{ id: string; status: DeletionStatus; reference: string; requestedAt: Date }[]>`
      SELECT id::text, status::text AS status, reference, "requestedAt" FROM "AccountDeletion"
       WHERE "accountId" = ${acc.id}::uuid AND ("requestKey" = ${input.requestKey} OR status <> 'COMPLETED') ORDER BY "requestedAt" DESC LIMIT 1`;
    if (existing) return { id: existing.id, fresh: false };
    const [f] = await tx.$queryRaw<{ n: bigint }[]>`
      SELECT COUNT(*) AS n FROM (SELECT p.id FROM "PremiumPass" p JOIN "CreditGrant" g ON g.id = p."grantId"
        WHERE p."accountId" = ${acc.id}::uuid AND p.status::text IN ('AVAILABLE','HELD')
          AND NOT EXISTS (SELECT 1 FROM "RefundRequest" r WHERE r."passId" = p.id AND r.status IN ('REQUESTED','UNDER_REVIEW','APPROVED','AWAITING_PROVIDER'))
        FOR UPDATE OF g, p) x`;
    const forfeitable = Number(f.n); // counted with the pass rows locked: what the customer acknowledges is what is forfeited
    if (forfeitable > 0 && !input.acknowledgeForfeiture) {
      throw new DeletionRejectedError("FORFEITURE_NOT_ACKNOWLEDGED", "Please confirm that you understand what happens to your remaining premium passes.");
    }
    const snapshot = { passes: { available: summary.passes.available, reserved: summary.passes.reserved, refundPending: summary.passes.refundPending, forfeitable, originalValueMinor: summary.passes.originalValueMinor },
      refundsOpen: summary.refunds.open, membership: summary.membership ? { plan: summary.membership.plan, state: summary.membership.state, arrears: summary.membership.arrears } : null,
      scheduledCards: summary.scheduledCards, publishedCards: summary.publishedCards, personalMedia: summary.personalMedia };
    const reference = newReference();
    const [row] = await tx.$queryRaw<{ id: string }[]>`
      INSERT INTO "AccountDeletion" ("accountId","userId",reference,status,"requestKey","forfeitureAcknowledged",summary,"requestedAt","updatedAt")
      VALUES (${acc.id}::uuid, ${input.user.id}::uuid, ${reference}, 'REQUESTED', ${input.requestKey}, ${input.acknowledgeForfeiture}, ${JSON.stringify(snapshot)}::jsonb, ${input.now}, ${input.now})
      RETURNING id::text`;
    await tx.$executeRaw`UPDATE "AccountDeletion" SET status = 'IDENTITY_CONFIRMED', "identityConfirmedAt" = ${input.now}, "updatedAt" = ${input.now} WHERE id = ${row.id}::uuid`;
    await restrict(tx, { id: row.id, accountId: acc.id, userId: input.user.id, status: "IDENTITY_CONFIRMED", resumeAt: null, reference }, input.now);
    await tx.auditLog.create({ data: { action: "account.deletion_confirmed", actorId: input.user.id, meta: input.operator ? { forfeitable, via: "operator", operator: input.operator.id, verifiedBy: input.operator.verifiedBy } : { forfeitable } } });
    return { id: row.id, fresh: true };
  }, { timeout: 15_000, maxWait: 15_000 });
  await advanceDeletion(created.id, input.now, deps);
  return deletionView(created.id);
}

export async function deletionView(id: string): Promise<DeletionView> {
  const d = await db.accountDeletion.findUniqueOrThrow({ where: { id }, select: { id: true, status: true, reference: true, requestedAt: true } });
  return { id: d.id, status: d.status, reference: d.reference, requestedAt: d.requestedAt.toISOString() };
}

// ------------------------------------------------------------------ the resumable pipeline

type DRow = { id: string; accountId: string; userId: string; status: DeletionStatus; resumeAt: DeletionStatus | null; reference: string };
async function lockDeletion(tx: Tx, id: string): Promise<DRow> {
  const [d] = await tx.$queryRaw<DRow[]>`
    SELECT id::text, "accountId"::text AS "accountId", "userId"::text AS "userId", status::text AS status, "resumeAt"::text AS "resumeAt", reference
      FROM "AccountDeletion" WHERE id = ${id}::uuid FOR UPDATE`;
  if (!d) throw new DeletionRejectedError("NOT_FOUND", "No such deletion");
  return d;
}
const move = (tx: Tx, id: string, to: DeletionStatus, now: Date, stamp?: string) =>
  tx.$executeRawUnsafe(`UPDATE "AccountDeletion" SET status = $2::"AccountDeletionStatus", "resumeAt" = NULL, "updatedAt" = $3${stamp ? `, "${stamp}" = $3` : ""}${to === "COMPLETED" ? `, "completedAt" = $3` : ""} WHERE id = $1::uuid`, id, to, now);

/** Runs steps until the deletion completes or has to wait (billing confirmation). Safe to call repeatedly and concurrently. */
export async function advanceDeletion(id: string, now: Date, deps: DeletionDeps = {}): Promise<DeletionStatus> {
  for (let i = 0; i < 10; i++) {
    let status: DeletionStatus | "WAIT";
    try {
      // P2C (D5): the Stripe cancellation of the ACCOUNT_RESTRICTED step runs here, before its transaction (no connection or row lock
      // is held during the network call); the step then only records it, and only if it covered every subscription still open.
      const cancelled = await requestCancellationsBeforeStep(id, deps);
      status = await db.$transaction(async (tx) => step(tx, await lockDeletion(tx, id), now, deps, cancelled), { timeout: 30_000, maxWait: 30_000 });
    } catch (e) {
      await db.$transaction(async (tx) => {
        const d = await lockDeletion(tx, id);
        if (d.status === "COMPLETED" || d.status === "RETRY_REQUIRED" || d.status === "REQUESTED") return;
        const [row] = await tx.$queryRaw<{ attempts: number; escalatedAt: Date | null }[]>`SELECT attempts, "escalatedAt" FROM "AccountDeletion" WHERE id = ${id}::uuid`;
        const attempts = Number(row.attempts) + 1;
        const escalate = !row.escalatedAt && (attempts >= ESCALATE_AFTER_ATTEMPTS || e instanceof RegistryUnavailableError);
        // The account stays restricted throughout; nothing is restored. Bounded exponential backoff; persistent failure → staff.
        await tx.$executeRaw`UPDATE "AccountDeletion" SET status = 'RETRY_REQUIRED', "resumeAt" = ${d.status}::"AccountDeletionStatus", attempts = ${attempts},
                               "lastError" = ${(e instanceof Error ? e.message : "error").replace(/[^\w .:-]/g, "").slice(0, 200)}, "updatedAt" = ${now},
                               "nextAttemptAt" = ${new Date(now.getTime() + retryDelayMs(attempts))},
                               "escalatedAt" = CASE WHEN ${escalate} THEN ${now} ELSE "escalatedAt" END,
                               "escalationReason" = CASE WHEN ${escalate} THEN ${e instanceof RegistryUnavailableError ? "DELETION_REGISTRY_UNAVAILABLE" : "PERSISTENT_STEP_FAILURE"} ELSE "escalationReason" END
                          WHERE id = ${id}::uuid`;
        if (escalate) await tx.auditLog.create({ data: { action: "account.deletion_escalated", meta: { deletionId: id, attempts } } });
      });
      return "RETRY_REQUIRED";
    }
    if (status === "WAIT") return "BILLING_CANCELLATION_PENDING";
    if (status === "COMPLETED" || status === "REQUESTED") return status;
  }
  return (await deletionView(id)).status;
}

const restrictedSubscriptions = (reader: Pick<Tx, "$queryRaw">, accountId: string) => reader.$queryRaw<{ id: string; ref: string }[]>`
  SELECT id::text, "stripeSubscriptionId" AS ref FROM "BillingSubscription" WHERE "accountId" = ${accountId}::uuid AND "entitlementState" <> 'ENDED' AND NOT "cancelAtPeriodEnd"`;

/**
 * Outside any transaction: when the deletion is at ACCOUNT_RESTRICTED, asks the provider to cancel every subscription the step would
 * cancel, and returns their ids (null at any other status). The adapter reads Stripe first and uses a per-subscription Idempotency-Key,
 * so a repeat (retry, concurrent advance) never cancels twice. A failure throws into the caller's RETRY_REQUIRED path, as before.
 */
async function requestCancellationsBeforeStep(id: string, deps: DeletionDeps): Promise<Set<string> | null> {
  const [d] = await db.$queryRaw<{ status: string; accountId: string }[]>`SELECT status::text AS status, "accountId"::text AS "accountId" FROM "AccountDeletion" WHERE id = ${id}::uuid`;
  if (d?.status !== "ACCOUNT_RESTRICTED") return null;
  const subs = await restrictedSubscriptions(db, d.accountId);
  // E2E: the real adapter by default (approved policy: immediate cancellation, no proration, no automatic refund).
  for (const s of subs) await (deps.cancellation ?? stripeCancellationAdapter).requestCancellation({ subscriptionId: s.id, stripeSubscriptionId: s.ref, reason: "ACCOUNT_DELETION" });
  return new Set(subs.map((s) => s.id));
}

/**
 * One step. "WAIT": nothing to do until a verified billing fact arrives. `cancelled`: the subscriptions whose cancellation was
 * requested just before this transaction (requestCancellationsBeforeStep); the step makes no provider call itself.
 */
async function step(tx: Tx, d: DRow, now: Date, deps: DeletionDeps, cancelled: Set<string> | null = null): Promise<DeletionStatus | "WAIT"> {
  switch (d.status) {
    case "RETRY_REQUIRED":
      await tx.$executeRaw`UPDATE "AccountDeletion" SET status = "resumeAt", "resumeAt" = NULL, "updatedAt" = ${now} WHERE id = ${d.id}::uuid`;
      return d.resumeAt!;
    case "REQUESTED":
      return "REQUESTED"; // identity not confirmed: nothing happens
    case "IDENTITY_CONFIRMED": {
      // Recorded OUTSIDE the database first (restore protection). No registry → this step fails and escalates; access stays revoked.
      const registry = deps.registry === undefined ? configuredDeletionRegistry() : deps.registry;
      if (!registry) throw new RegistryUnavailableError("not configured");
      await registry.record({ userId: d.userId, accountId: d.accountId, reference: d.reference, stage: "CONFIRMED", at: now.toISOString() });
      await restrict(tx, d, now);
      await move(tx, d.id, "ACCOUNT_RESTRICTED", now, "restrictedAt");
      return "ACCOUNT_RESTRICTED";
    }
    case "ACCOUNT_RESTRICTED": {
      const subs = await restrictedSubscriptions(tx, d.accountId);
      // The cancellations were requested before this transaction (D5). A subscription that appeared since (or a step reached without
      // the pre-step, e.g. straight after RETRY_REQUIRED) is not recorded yet: stay here, and the next round requests it first.
      if (!cancelled || subs.some((s) => !cancelled.has(s.id))) return "ACCOUNT_RESTRICTED";
      if (subs.length) await tx.auditLog.create({ data: { action: "account.deletion_cancellation_requested", meta: { subscriptions: subs.length } } });
      await move(tx, d.id, "BILLING_CANCELLATION_PENDING", now);
      return "BILLING_CANCELLATION_PENDING";
    }
    case "BILLING_CANCELLATION_PENDING": {
      // Completed only on VERIFIED provider facts: every subscription has ended or has its cancellation confirmed.
      const [open] = await tx.$queryRaw<{ n: bigint }[]>`
        SELECT COUNT(*) AS n FROM "BillingSubscription" WHERE "accountId" = ${d.accountId}::uuid AND "entitlementState" <> 'ENDED' AND NOT ("cancelAtPeriodEnd" AND "entitlementState" <> 'PENDING')`;
      if (Number(open.n) > 0) {
        const [w] = await tx.$queryRaw<{ restrictedAt: Date; escalatedAt: Date | null }[]>`SELECT "restrictedAt", "escalatedAt" FROM "AccountDeletion" WHERE id = ${d.id}::uuid`;
        const waited = now.getTime() - w.restrictedAt.getTime();
        if (waited < BILLING_ESCALATE_AFTER_MS) return "WAIT";
        if (!w.escalatedAt) {
          await tx.$executeRaw`UPDATE "AccountDeletion" SET "escalatedAt" = ${now}, "escalationReason" = 'BILLING_CANCELLATION_UNCONFIRMED', "updatedAt" = ${now} WHERE id = ${d.id}::uuid`;
          await tx.auditLog.create({ data: { action: "account.deletion_escalated", meta: { deletionId: d.id, reason: "billing cancellation unconfirmed" } } });
        }
        if (waited < BILLING_PROCEED_AFTER_MS) return "WAIT";
        // Bounded wait over: personal data is not kept indefinitely. The cancellation stays an OPEN matter (never marked confirmed);
        // a later verified fact resolves it, and any later payment is recorded for refund review (closed wallet).
        const [u] = await tx.$queryRaw<{ email: string }[]>`SELECT email FROM "user" WHERE id = ${d.userId}::uuid`;
        const pending = await tx.$queryRaw<{ id: string }[]>`
          SELECT id::text FROM "BillingSubscription" WHERE "accountId" = ${d.accountId}::uuid AND "entitlementState" <> 'ENDED' AND NOT ("cancelAtPeriodEnd" AND "entitlementState" <> 'PENDING')`;
        for (const p of pending) await openResolution(tx, { accountId: d.accountId, kind: "CANCELLATION_UNCONFIRMED", dedupeKey: `cancel_unconfirmed:${p.id}`, subscriptionId: p.id, contactEmail: u?.email ?? null, now });
        await move(tx, d.id, "FINANCIAL_RESOLUTION_PENDING", now, "billingUnconfirmedAt");
        return "FINANCIAL_RESOLUTION_PENDING";
      }
      await move(tx, d.id, "FINANCIAL_RESOLUTION_PENDING", now, "billingConfirmedAt");
      return "FINANCIAL_RESOLUTION_PENDING";
    }
    case "FINANCIAL_RESOLUTION_PENDING":
      await recordOpenMatters(tx, d, now);
      await move(tx, d.id, "DATA_REMOVAL_PENDING", now, "financialRecordedAt");
      return "DATA_REMOVAL_PENDING";
    case "DATA_REMOVAL_PENDING": {
      const registry = deps.registry === undefined ? configuredDeletionRegistry() : deps.registry;
      if (!registry) throw new RegistryUnavailableError("not configured");
      await registry.record({ userId: d.userId, accountId: d.accountId, reference: d.reference, stage: "COMPLETED", at: now.toISOString() });
      await removePersonalData(tx, d.userId, now, deps.media ?? postgresMediaStore);
      await tx.$executeRaw`UPDATE "AccountDeletion" SET "registeredAt" = ${now}, "nextAttemptAt" = NULL WHERE id = ${d.id}::uuid`;
      await move(tx, d.id, "COMPLETED", now, "dataRemovedAt");
      return "COMPLETED";
    }
    case "COMPLETED":
      return "COMPLETED";
  }
}

/** Close the wallet, revoke sessions, cancel undelivered schedules (releasing reservations), forfeit remaining passes. */
async function restrict(tx: Tx, d: DRow, now: Date): Promise<void> {
  await tx.$queryRaw`SELECT id FROM "CreditAccount" WHERE id = ${d.accountId}::uuid FOR NO KEY UPDATE`; // never blocks ledger FK checks (F6)
  await tx.$executeRaw`UPDATE "CreditAccount" SET "closedAt" = ${now} WHERE id = ${d.accountId}::uuid AND "closedAt" IS NULL`;
  await tx.session.deleteMany({ where: { userId: d.userId } });
  await cancelAllForOwner(tx, d.userId, now);
  // Phase 3G: every other outstanding hold is released too (wallet rules: passes return, allowance credit only within its period), except
  // a card the worker is publishing right now (it fails at publish on the closed wallet and releases its own credit).
  const held = await tx.$queryRaw<{ id: string }[]>`
    SELECT r.id::text FROM "CreditReservation" r WHERE r."accountId" = ${d.accountId}::uuid AND r.status = 'HELD'
       AND NOT EXISTS (SELECT 1 FROM "ScheduledDelivery" x WHERE x."reservationId" = r.id AND x.status = 'PROCESSING') ORDER BY r.id`;
  for (const h of held) await settleReservation(tx, d.accountId, h.id, "RELEASE", { now });
  const passes = await tx.$queryRaw<{ id: string }[]>`
    SELECT p.id::text FROM "PremiumPass" p WHERE p."accountId" = ${d.accountId}::uuid AND p.status = 'AVAILABLE'
       AND NOT EXISTS (SELECT 1 FROM "RefundRequest" r WHERE r."passId" = p.id AND r.status IN ('REQUESTED','UNDER_REVIEW','APPROVED','AWAITING_PROVIDER'))`;
  for (const p of passes) await forfeitPass(tx, { accountId: d.accountId, passId: p.id, actor: { type: "CUSTOMER", id: d.userId }, reason: "given up at account deletion (informed confirmation)", evidenceRef: d.reference });
}

/** Copy open money matters into account-independent resolution records (contact email only while open). */
async function recordOpenMatters(tx: Tx, d: DRow, now: Date): Promise<void> {
  const [u] = await tx.$queryRaw<{ email: string }[]>`SELECT email FROM "user" WHERE id = ${d.userId}::uuid`;
  const refunds = await tx.$queryRaw<{ id: string; amountMinor: number }[]>`
    SELECT id::text, "amountMinor" FROM "RefundRequest" WHERE "accountId" = ${d.accountId}::uuid AND status IN ('REQUESTED','UNDER_REVIEW','APPROVED','AWAITING_PROVIDER')`;
  for (const r of refunds) await openResolution(tx, { accountId: d.accountId, kind: "REFUND_OPEN_AT_CLOSURE", dedupeKey: `refund_open:${r.id}`, refundId: r.id, amountMinor: r.amountMinor, contactEmail: u?.email ?? null, now });
  const arrears = await tx.$queryRaw<{ id: string; invoice: string | null }[]>`
    SELECT id::text, "graceInvoiceId" AS invoice FROM "BillingSubscription" WHERE "accountId" = ${d.accountId}::uuid AND ("entitlementState" IN ('GRACE','SUSPENDED') OR "graceInvoiceId" IS NOT NULL)`;
  for (const a of arrears) await openResolution(tx, { accountId: d.accountId, kind: "ARREARS_AT_CLOSURE", dedupeKey: `arrears:${a.id}:${a.invoice ?? "none"}`, subscriptionId: a.id, invoiceRef: a.invoice, contactEmail: u?.email ?? null, now });
}

/**
 * Removes the person's data, idempotently. Financial and audit records are untouched (they reference the wallet, which stays).
 * Card links are revoked first (REMOVED), then every owned card's personal text is erased.
 */
export async function removePersonalData(tx: Tx, userId: string, now: Date, media: MediaStore): Promise<void> {
  await tx.$executeRaw`UPDATE "Card" SET status = 'REMOVED', "removedAt" = ${now}, "removedReason" = 'owner account deleted' WHERE "ownerId" = ${userId}::uuid AND status = 'PUBLISHED'`;
  await tx.$executeRaw`UPDATE "Card" SET "recipientName" = '', "senderName" = '', message = '' WHERE "ownerId" = ${userId}::uuid`;
  await tx.cardSharePreview.deleteMany({ where: { card: { ownerId: userId } } }); // the sender-written preview wish and its settings
  const owned = await tx.$queryRaw<{ id: string }[]>`SELECT id::text FROM "CardMedia" WHERE "ownerId" = ${userId}::uuid`;
  for (const m of owned) await media.delete(tx, m.id);
  await tx.cardMedia.deleteMany({ where: { ownerId: userId } });
  await tx.recipient.deleteMany({ where: { ownerId: userId } });
  const [u] = await tx.$queryRaw<{ email: string }[]>`SELECT email FROM "user" WHERE id = ${userId}::uuid`;
  // Exact identifiers only (F10): a substring match could remove another person's pending code.
  if (u) await tx.verification.deleteMany({ where: { identifier: { in: [`sign-in-otp-${u.email}`, `email-verification-otp-${u.email}`, `forget-password-otp-${u.email}`, u.email] } } });
  await tx.session.deleteMany({ where: { userId } });
  await tx.account.deleteMany({ where: { userId } }); // sign-in methods (passwords / provider tokens)
  await tx.$executeRaw`DELETE FROM "user" WHERE id = ${userId}::uuid`; // cascades profile, settings, reminders, cancelled schedules
}

/** Sweep: resumes every unfinished deletion (retries, waiting billing confirmations). */
export async function resumeDeletions(now: Date, deps: DeletionDeps = {}): Promise<number> {
  const open = await db.$queryRaw<{ id: string }[]>`
    SELECT id::text FROM "AccountDeletion" WHERE status NOT IN ('COMPLETED','REQUESTED') AND ("nextAttemptAt" IS NULL OR "nextAttemptAt" <= ${now})
     ORDER BY "updatedAt" LIMIT 100`;
  for (const d of open) await advanceDeletion(d.id, now, deps);
  return open.length;
}

// ------------------------------------------------------------------ restore safeguards

export { isDeletedUser } from "./deleted";

/**
 * After restoring a database backup taken before a deletion, a deleted user row can reappear. This re-applies every completed deletion
 * whose user row exists again: sessions revoked, wallet closed, personal data removed. Run it after ANY restore (runbook). It is the
 * only automatic step; restored accounts are never reactivated.
 */
export async function reapplyDeletionsAfterRestore(now: Date, deps: DeletionDeps = {}): Promise<number> {
  const back = await db.$queryRaw<{ id: string; userId: string; accountId: string }[]>`
    SELECT d.id::text, d."userId"::text AS "userId", d."accountId"::text AS "accountId" FROM "AccountDeletion" d JOIN "user" u ON u.id = d."userId" WHERE d.status = 'COMPLETED'`;
  for (const d of back) {
    await db.$transaction(async (tx) => {
      await tx.$executeRaw`UPDATE "CreditAccount" SET "closedAt" = ${now} WHERE id = ${d.accountId}::uuid AND "closedAt" IS NULL`;
      await tx.session.deleteMany({ where: { userId: d.userId } });
      await cancelAllForOwner(tx, d.userId, now);
      await removePersonalData(tx, d.userId, now, deps.media ?? postgresMediaStore);
      await tx.auditLog.create({ data: { action: "account.deletion_reapplied", meta: { deletionId: d.id } } });
    }, { timeout: 30_000, maxWait: 30_000 });
  }
  return back.length;
}

/**
 * Restore procedure (Phase 3G). Run with MAWICA_RESTORE_LOCK=1 (no sessions, no dispatch) right after restoring ANY database snapshot.
 * The independent registry is the source of truth: every deletion it records is reapplied to the restored database (wallet closed,
 * sessions revoked, schedules cancelled, personal data removed, the deletion marker recreated). Financial records are kept.
 * Fails safe: if the registry cannot be read, it throws and changes nothing, so the lock stays on and customer access stays closed.
 * Returns the subscriptions that must be reconciled with the provider before billing resumes.
 */
export async function reapplyDeletionsFromRegistry(registry: DeletionRegistry, now: Date, deps: DeletionDeps = {}): Promise<{ reapplied: number; subscriptionsToReconcile: string[] }> {
  const entries = await registry.entries(); // throws RegistryUnavailableError → nothing changed
  let reapplied = 0;
  const toReconcile: string[] = [];
  for (const e of entries) {
    await db.$transaction(async (tx) => {
      const [w] = await tx.$queryRaw<{ closedAt: Date | null }[]>`SELECT "closedAt" FROM "CreditAccount" WHERE id = ${e.accountId}::uuid FOR UPDATE`;
      const [u] = await tx.$queryRaw<{ id: string }[]>`SELECT id::text FROM "user" WHERE id = ${e.userId}::uuid`;
      // OL-30: a snapshot can hold the user row without its wallet (the wallet is created right after sign-up, or lazily): the personal
      // data is still removed; only the wallet-bound steps (closing, the marker, subscriptions) need the wallet.
      if (!w && !u) return; // neither exists in this snapshot: nothing to reapply
      const [marker] = await tx.$queryRaw<{ n: bigint }[]>`SELECT COUNT(*) AS n FROM "AccountDeletion" WHERE "accountId" = ${e.accountId}::uuid AND status <> 'REQUESTED'`;
      if (w?.closedAt && !u && Number(marker.n) > 0) return; // already consistent
      await tx.$executeRaw`UPDATE "CreditAccount" SET "closedAt" = ${now} WHERE id = ${e.accountId}::uuid AND "closedAt" IS NULL`;
      await tx.session.deleteMany({ where: { userId: e.userId } });
      await cancelAllForOwner(tx, e.userId, now);
      if (u) await removePersonalData(tx, e.userId, now, deps.media ?? postgresMediaStore);
      if (w && Number(marker.n) === 0) {
        await tx.$executeRaw`
          INSERT INTO "AccountDeletion" ("accountId","userId",reference,status,"requestKey","forfeitureAcknowledged",summary,"requestedAt","identityConfirmedAt","restrictedAt","dataRemovedAt","completedAt","registeredAt","updatedAt")
          VALUES (${e.accountId}::uuid, ${e.userId}::uuid, ${e.reference}, 'COMPLETED', ${`restore_${e.reference}`}, true, '{"reapplied":true}'::jsonb, ${new Date(e.at)}, ${new Date(e.at)}, ${now}, ${now}, ${now}, ${now}, ${now})`; // no ON CONFLICT: an unexpected clash stops the restore (fail-safe)
      }
      const subs = await tx.$queryRaw<{ id: string }[]>`SELECT id::text FROM "BillingSubscription" WHERE "accountId" = ${e.accountId}::uuid AND "entitlementState" <> 'ENDED'`;
      toReconcile.push(...subs.map((x) => x.id));
      await tx.auditLog.create({ data: { action: "account.deletion_reapplied", meta: { reference: e.reference } } });
      reapplied++;
    }, { timeout: 30_000, maxWait: 30_000 });
  }
  return { reapplied, subscriptionsToReconcile: toReconcile };
}
