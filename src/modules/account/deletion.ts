import "server-only";
import { randomInt } from "node:crypto";
import type { Prisma } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { postgresMediaStore, type MediaStore } from "@/modules/media/store";
import { cancelAllForOwner } from "@/modules/scheduling/service";
import { forfeitPass, passRefundEligibility, VOLUNTARY_REFUND_DAYS } from "@/modules/wallet/passes";
import { lifecycleStateOf, type SubRow } from "@/modules/billing/lifecycle-core";
import { openResolution } from "./resolutions";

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
 *  - Billing: future renewals are cancelled through a SIMULATED adapter; the step completes only on a VERIFIED provider fact
 *    (cancellation scheduled or subscription ended). No Stripe call.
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

/** Simulated billing-cancellation adapter (Phase 3F). A future Stripe adapter needs its own authorisation. */
export interface CancellationAdapter { requestCancellation(s: { subscriptionId: string; stripeSubscriptionId: string }): Promise<{ requested: true }> }
export const simulatedCancellationAdapter: CancellationAdapter = { async requestCancellation() { return { requested: true }; } };
export type DeletionDeps = { media?: MediaStore; cancellation?: CancellationAdapter };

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
 * Idempotent per requestKey and per account (one open deletion). Runs the restriction step immediately (sessions revoked, wallet closed).
 */
export async function requestAccountDeletion(input: {
  user: { id: string; email: string }; authenticatedAt: Date; requestKey: string; confirmation: string; acknowledgeForfeiture: boolean; now: Date;
}, deps: DeletionDeps = {}): Promise<DeletionView> {
  if (!/^[A-Za-z0-9_-]{8,80}$/.test(input.requestKey)) throw new DeletionRejectedError("MALFORMED", "Invalid request key");
  if (input.confirmation !== DELETION_CONFIRMATION) throw new DeletionRejectedError("CONFIRMATION_REQUIRED", `Type ${DELETION_CONFIRMATION} to confirm`);
  if (input.now.getTime() - input.authenticatedAt.getTime() > RECENT_AUTH_MS || input.authenticatedAt > input.now) {
    throw new DeletionRejectedError("RECENT_AUTH_REQUIRED", "For your security, please sign in again before deleting your account.");
  }
  const summary = await deletionSummary(input.user.id, input.now);
  const created = await db.$transaction(async (tx) => {
    const acc = await tx.creditAccount.findUnique({ where: { userId: input.user.id }, select: { id: true } });
    if (!acc) throw new DeletionRejectedError("NOT_FOUND", "No account");
    await tx.$queryRaw`SELECT id FROM "CreditAccount" WHERE id = ${acc.id}::uuid FOR UPDATE`; // one request at a time per account
    const [existing] = await tx.$queryRaw<{ id: string; status: DeletionStatus; reference: string; requestedAt: Date }[]>`
      SELECT id::text, status::text AS status, reference, "requestedAt" FROM "AccountDeletion"
       WHERE "accountId" = ${acc.id}::uuid AND ("requestKey" = ${input.requestKey} OR status <> 'COMPLETED') ORDER BY "requestedAt" DESC LIMIT 1`;
    if (existing) return { id: existing.id, fresh: false };
    if (summary.passes.forfeitable > 0 && !input.acknowledgeForfeiture) {
      throw new DeletionRejectedError("FORFEITURE_NOT_ACKNOWLEDGED", "Please confirm that you understand what happens to your remaining premium passes.");
    }
    const snapshot = { passes: { available: summary.passes.available, reserved: summary.passes.reserved, refundPending: summary.passes.refundPending, forfeitable: summary.passes.forfeitable, originalValueMinor: summary.passes.originalValueMinor },
      refundsOpen: summary.refunds.open, membership: summary.membership ? { plan: summary.membership.plan, state: summary.membership.state, arrears: summary.membership.arrears } : null,
      scheduledCards: summary.scheduledCards, publishedCards: summary.publishedCards, personalMedia: summary.personalMedia };
    const [row] = await tx.$queryRaw<{ id: string }[]>`
      INSERT INTO "AccountDeletion" ("accountId","userId",reference,status,"requestKey","forfeitureAcknowledged",summary,"requestedAt","updatedAt")
      VALUES (${acc.id}::uuid, ${input.user.id}::uuid, ${newReference()}, 'REQUESTED', ${input.requestKey}, ${input.acknowledgeForfeiture}, ${JSON.stringify(snapshot)}::jsonb, ${input.now}, ${input.now})
      RETURNING id::text`;
    await tx.$executeRaw`UPDATE "AccountDeletion" SET status = 'IDENTITY_CONFIRMED', "identityConfirmedAt" = ${input.now}, "updatedAt" = ${input.now} WHERE id = ${row.id}::uuid`;
    await tx.auditLog.create({ data: { action: "account.deletion_confirmed", actorId: input.user.id, meta: { forfeitable: summary.passes.forfeitable } } });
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
      status = await db.$transaction(async (tx) => step(tx, await lockDeletion(tx, id), now, deps), { timeout: 30_000, maxWait: 30_000 });
    } catch (e) {
      await db.$transaction(async (tx) => {
        const d = await lockDeletion(tx, id);
        if (d.status === "COMPLETED" || d.status === "RETRY_REQUIRED" || d.status === "REQUESTED") return;
        await tx.$executeRaw`UPDATE "AccountDeletion" SET status = 'RETRY_REQUIRED', "resumeAt" = ${d.status}::"AccountDeletionStatus", attempts = attempts + 1,
                               "lastError" = ${(e instanceof Error ? e.message : "error").replace(/[^\w .:-]/g, "").slice(0, 200)}, "updatedAt" = ${now} WHERE id = ${id}::uuid`;
      });
      return "RETRY_REQUIRED";
    }
    if (status === "WAIT") return "BILLING_CANCELLATION_PENDING";
    if (status === "COMPLETED" || status === "REQUESTED") return status;
  }
  return (await deletionView(id)).status;
}

/** One step. "WAIT": nothing to do until a verified billing fact arrives. */
async function step(tx: Tx, d: DRow, now: Date, deps: DeletionDeps): Promise<DeletionStatus | "WAIT"> {
  switch (d.status) {
    case "RETRY_REQUIRED":
      await tx.$executeRaw`UPDATE "AccountDeletion" SET status = "resumeAt", "resumeAt" = NULL, "updatedAt" = ${now} WHERE id = ${d.id}::uuid`;
      return d.resumeAt!;
    case "REQUESTED":
      return "REQUESTED"; // identity not confirmed: nothing happens
    case "IDENTITY_CONFIRMED":
      await restrict(tx, d, now);
      await move(tx, d.id, "ACCOUNT_RESTRICTED", now, "restrictedAt");
      return "ACCOUNT_RESTRICTED";
    case "ACCOUNT_RESTRICTED": {
      const subs = await tx.$queryRaw<{ id: string; ref: string }[]>`
        SELECT id::text, "stripeSubscriptionId" AS ref FROM "BillingSubscription" WHERE "accountId" = ${d.accountId}::uuid AND "entitlementState" <> 'ENDED' AND NOT "cancelAtPeriodEnd"`;
      for (const s of subs) await (deps.cancellation ?? simulatedCancellationAdapter).requestCancellation({ subscriptionId: s.id, stripeSubscriptionId: s.ref });
      if (subs.length) await tx.auditLog.create({ data: { action: "account.deletion_cancellation_requested", meta: { subscriptions: subs.length } } });
      await move(tx, d.id, "BILLING_CANCELLATION_PENDING", now);
      return "BILLING_CANCELLATION_PENDING";
    }
    case "BILLING_CANCELLATION_PENDING": {
      // Completed only on VERIFIED provider facts: every subscription has ended or has its cancellation confirmed.
      const [open] = await tx.$queryRaw<{ n: bigint }[]>`
        SELECT COUNT(*) AS n FROM "BillingSubscription" WHERE "accountId" = ${d.accountId}::uuid AND "entitlementState" <> 'ENDED' AND NOT ("cancelAtPeriodEnd" AND "entitlementState" <> 'PENDING')`;
      if (Number(open.n) > 0) return "WAIT";
      await move(tx, d.id, "FINANCIAL_RESOLUTION_PENDING", now, "billingConfirmedAt");
      return "FINANCIAL_RESOLUTION_PENDING";
    }
    case "FINANCIAL_RESOLUTION_PENDING":
      await recordOpenMatters(tx, d, now);
      await move(tx, d.id, "DATA_REMOVAL_PENDING", now, "financialRecordedAt");
      return "DATA_REMOVAL_PENDING";
    case "DATA_REMOVAL_PENDING":
      await removePersonalData(tx, d.userId, now, deps.media ?? postgresMediaStore);
      await move(tx, d.id, "COMPLETED", now, "dataRemovedAt");
      return "COMPLETED";
    case "COMPLETED":
      return "COMPLETED";
  }
}

/** Close the wallet, revoke sessions, cancel undelivered schedules (releasing reservations), forfeit remaining passes. */
async function restrict(tx: Tx, d: DRow, now: Date): Promise<void> {
  await tx.$queryRaw`SELECT id FROM "CreditAccount" WHERE id = ${d.accountId}::uuid FOR UPDATE`;
  await tx.$executeRaw`UPDATE "CreditAccount" SET "closedAt" = ${now} WHERE id = ${d.accountId}::uuid AND "closedAt" IS NULL`;
  await tx.session.deleteMany({ where: { userId: d.userId } });
  await cancelAllForOwner(tx, d.userId, now);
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
  const owned = await tx.$queryRaw<{ id: string }[]>`SELECT id::text FROM "CardMedia" WHERE "ownerId" = ${userId}::uuid`;
  for (const m of owned) await media.delete(tx, m.id);
  await tx.cardMedia.deleteMany({ where: { ownerId: userId } });
  await tx.recipient.deleteMany({ where: { ownerId: userId } });
  const [u] = await tx.$queryRaw<{ email: string }[]>`SELECT email FROM "user" WHERE id = ${userId}::uuid`;
  if (u) await tx.verification.deleteMany({ where: { identifier: { contains: u.email } } });
  await tx.session.deleteMany({ where: { userId } });
  await tx.account.deleteMany({ where: { userId } }); // sign-in methods (passwords / provider tokens)
  await tx.$executeRaw`DELETE FROM "user" WHERE id = ${userId}::uuid`; // cascades profile, settings, reminders, cancelled schedules
}

/** Sweep: resumes every unfinished deletion (retries, waiting billing confirmations). */
export async function resumeDeletions(now: Date, deps: DeletionDeps = {}): Promise<number> {
  const open = await db.$queryRaw<{ id: string }[]>`SELECT id::text FROM "AccountDeletion" WHERE status NOT IN ('COMPLETED','REQUESTED') ORDER BY "updatedAt" LIMIT 100`;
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
