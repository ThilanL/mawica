import "server-only";
import type { Prisma } from "@/generated/prisma/client";

/**
 * Account-independent financial resolution records (Stripe Phase 3F, P3-2). Created when an account is deleted with a financial matter
 * still open (an unsettled refund, arrears), or when money arrives / a refund fails after closure. They carry the account-independent
 * reference given to the customer, the wallet id (pseudonymous, still personal information) and amounts only.
 *
 * Owner decision: a contact email is kept ONLY while the matter is OPEN, with a stated purpose and a deadline, and is erased when the
 * matter is resolved (database CHECK). A closed wallet is never silently credited.
 */
type Tx = Prisma.TransactionClient;
export type ResolutionKind = "REFUND_OPEN_AT_CLOSURE" | "REFUND_FAILED_AFTER_CLOSURE" | "PAYMENT_AFTER_CLOSURE" | "ARREARS_AT_CLOSURE";
export const CONTACT_RETENTION_MS = 2 * 365 * 86_400_000; // hard deadline; erased earlier on resolution

const PURPOSE: Record<ResolutionKind, string> = {
  REFUND_OPEN_AT_CLOSURE: "Contact about a refund that was still open when the account was deleted",
  REFUND_FAILED_AFTER_CLOSURE: "Contact to return money for a refund that failed after the account was deleted",
  PAYMENT_AFTER_CLOSURE: "Contact to return a payment received after the account was deleted",
  ARREARS_AT_CLOSURE: "Contact about a membership invoice that was unpaid when the account was deleted",
};

/** The reference of the account's (latest) deletion: the number the customer was given. */
async function referenceFor(tx: Tx, accountId: string): Promise<{ reference: string; deletionId: string } | null> {
  const [d] = await tx.$queryRaw<{ reference: string; id: string }[]>`
    SELECT reference, id::text FROM "AccountDeletion" WHERE "accountId" = ${accountId}::uuid ORDER BY "requestedAt" DESC LIMIT 1`;
  return d ? { reference: d.reference, deletionId: d.id } : null;
}

export async function openResolution(tx: Tx, r: {
  accountId: string; kind: ResolutionKind; dedupeKey: string; now: Date; refundId?: string | null; invoiceRef?: string | null; subscriptionId?: string | null;
  amountMinor?: number | null; contactEmail?: string | null; carryContactFromRefund?: string;
}): Promise<boolean> {
  const ref = await referenceFor(tx, r.accountId);
  if (!ref) return false; // only for wallets closed through the deletion workflow
  let email = r.contactEmail ?? null;
  if (!email && r.carryContactFromRefund) {
    const [prev] = await tx.$queryRaw<{ contactEmail: string | null }[]>`
      SELECT "contactEmail" FROM "FinancialResolution" WHERE "refundId" = ${r.carryContactFromRefund}::uuid AND status = 'OPEN' AND "contactEmail" IS NOT NULL LIMIT 1`;
    email = prev?.contactEmail ?? null;
  }
  const n = await tx.$executeRaw`
    INSERT INTO "FinancialResolution" (reference, "accountId", "deletionId", kind, "dedupeKey", "refundId", "invoiceRef", "subscriptionId", "amountMinor", "contactEmail", "contactPurpose", "contactRetainUntil")
    VALUES (${ref.reference}, ${r.accountId}::uuid, ${ref.deletionId}::uuid, ${r.kind}::"FinancialResolutionKind", ${r.dedupeKey.slice(0, 200)}, ${r.refundId ?? null}::uuid, ${r.invoiceRef ?? null},
            ${r.subscriptionId ?? null}::uuid, ${r.amountMinor ?? null}, ${email}, ${email ? PURPOSE[r.kind] : null}, ${email ? new Date(r.now.getTime() + CONTACT_RETENTION_MS) : null})
    ON CONFLICT ("dedupeKey") DO NOTHING`;
  return n === 1;
}

/** Resolves the open matters tied to a refund and erases their contact details. */
export async function resolveResolutionsForRefund(tx: Tx, refundId: string, now: Date, note: string, opts: { onlyKind?: ResolutionKind } = {}): Promise<number> {
  return tx.$executeRaw`
    UPDATE "FinancialResolution" SET status = 'RESOLVED', "resolvedAt" = ${now}, "resolutionNote" = ${note.slice(0, 300)}, "contactEmail" = NULL, "contactPurpose" = NULL, "contactRetainUntil" = NULL
     WHERE "refundId" = ${refundId}::uuid AND status = 'OPEN' AND (${opts.onlyKind ?? null}::text IS NULL OR kind::text = ${opts.onlyKind ?? null})`;
}

/** Staff: mark a matter resolved (e.g. money returned by another channel). Contact details are erased in the same statement. */
export async function resolveResolution(tx: Tx, id: string, now: Date, note: string): Promise<boolean> {
  const n = await tx.$executeRaw`
    UPDATE "FinancialResolution" SET status = 'RESOLVED', "resolvedAt" = ${now}, "resolutionNote" = ${note.slice(0, 300)}, "contactEmail" = NULL, "contactPurpose" = NULL, "contactRetainUntil" = NULL
     WHERE id = ${id}::uuid AND status = 'OPEN'`;
  return n === 1;
}

/** Contact details past their deadline are erased even if the matter is still open (the matter itself stays). */
export async function expireResolutionContacts(tx: Tx, now: Date): Promise<number> {
  return tx.$executeRaw`UPDATE "FinancialResolution" SET "contactEmail" = NULL, "contactPurpose" = NULL, "contactRetainUntil" = NULL WHERE "contactRetainUntil" <= ${now}`;
}
