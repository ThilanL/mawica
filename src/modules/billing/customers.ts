import "server-only";
import type { Prisma } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { restoreLockActive } from "@/modules/account/restore-lock";
import { getOwnBillingCustomer } from "@/modules/billing/ownership";
import { stripeGateway } from "@/modules/billing/stripe-gateway";
import { assertWalletOpen } from "@/modules/wallet/engine";
import { ensureWallet } from "@/modules/wallet/wallet";
import { billingLivemode } from "@/modules/billing/mode";

type Tx = Prisma.TransactionClient;
export type SessionUser = { id: string; email: string; emailVerified: boolean };
export type BillingCustomerRef = { billingCustomerId: string; accountId: string; stripeCustomerRef: string; created: boolean };

export class BillingCustomerError extends Error {
  constructor(readonly code: "RESTORE_LOCKED" | "DELETION_IN_PROGRESS" | "UNEXPECTED_LIVE_CUSTOMER" | "CUSTOMER_METADATA_MISMATCH") {
    super(`Billing customer unavailable: ${code}`);
  }
}

/** Sandbox only until release gate E4 (the app refuses live keys; this is the matching data-side value). */
/** P2B: the mode of this deployment (sandbox locally and in staging, live in production). */
const LIVEMODE = (): boolean => billingLivemode();

/** Deterministic Stripe Idempotency-Key for the wallet's first Customer: a retry within Stripe's window returns the same Customer. */
export function customerIdempotencyKey(accountId: string): string {
  return `mawica-customer-${accountId}-test`;
}

/**
 * P2E (owner decision O-7): the address Stripe sends receipts and payment emails to. Only the user's VERIFIED sign-in email (Mawica
 * signs in by emailed one-time code, so a session normally has one); anything else → undefined and the Customer is created without an
 * email, exactly as before. Mawica has no email-change flow (the auth route 404s change-email), so the address set at creation cannot
 * go stale; if a change flow is ever added it must also update the Stripe Customer (documented gap, P2E report).
 */
export function receiptEmail(user: Pick<SessionUser, "email" | "emailVerified">): string | undefined {
  const email = user.email?.trim();
  return user.emailVerified && email && /^[^\s@]+@[^\s@]+$/.test(email) && email.length <= 254 ? email : undefined;
}

async function assertNoDeletionInProgress(tx: Tx, accountId: string): Promise<void> {
  const [open] = await tx.$queryRaw<{ n: number }[]>`
    SELECT count(*)::int AS n FROM "AccountDeletion" WHERE "accountId" = ${accountId}::uuid AND status::text <> 'COMPLETED'`;
  if (open.n > 0) throw new BillingCustomerError("DELETION_IN_PROGRESS");
}

/**
 * The signed-in user's own Stripe Customer, created on first use (E2B). The wallet comes only from the session user, so nobody can
 * address another wallet's customer. Order of operations keeps the network call outside every database transaction:
 *   1. transaction: ensure the wallet, refuse a closed wallet or a deletion in progress, return the existing mapping if any;
 *   2. Stripe: create the Customer with the opaque wallet id as metadata and a deterministic Idempotency-Key;
 *   3. transaction: re-check the wallet is open, then record the mapping (ON CONFLICT: a concurrent first purchase already did;
 *      the stored mapping wins and the extra Stripe Customer is reported for reconciliation, by id only).
 */
export async function ensureBillingCustomer(user: SessionUser, now: Date = new Date()): Promise<BillingCustomerRef> {
  if (restoreLockActive()) throw new BillingCustomerError("RESTORE_LOCKED");

  const existing = await db.$transaction(async (tx) => {
    const wallet = await ensureWallet(tx, user, now);
    await assertWalletOpen(tx, wallet.id);
    await assertNoDeletionInProgress(tx, wallet.id);
    const mapped = await getOwnBillingCustomer(tx, user.id, LIVEMODE());
    return { accountId: wallet.id, mapped };
  });
  if (existing.mapped) {
    return { billingCustomerId: existing.mapped.id, accountId: existing.accountId, stripeCustomerRef: existing.mapped.stripeCustomerRef, created: false };
  }

  const customer = await stripeGateway().createCustomer({ accountId: existing.accountId, email: receiptEmail(user) }, customerIdempotencyKey(existing.accountId));
  if (customer.livemode !== LIVEMODE()) throw new BillingCustomerError("UNEXPECTED_LIVE_CUSTOMER");
  if (customer.metadata?.mawica_account_id !== existing.accountId) throw new BillingCustomerError("CUSTOMER_METADATA_MISMATCH");

  return db.$transaction(async (tx) => {
    await assertWalletOpen(tx, existing.accountId);
    await assertNoDeletionInProgress(tx, existing.accountId);
    const inserted = await tx.$queryRaw<{ id: string }[]>`
      INSERT INTO "BillingCustomer" ("accountId", "userId", "stripeCustomerRef", "refType", livemode, "updatedAt")
      VALUES (${existing.accountId}::uuid, ${user.id}::uuid, ${customer.id}, 'CUSTOMER', ${LIVEMODE()}, now())
      ON CONFLICT DO NOTHING RETURNING id::text`;
    if (inserted[0]) return { billingCustomerId: inserted[0].id, accountId: existing.accountId, stripeCustomerRef: customer.id, created: true };

    const stored = await getOwnBillingCustomer(tx, user.id, LIVEMODE());
    if (!stored) throw new Error("billing customer mapping conflict without a stored mapping");
    if (stored.stripeCustomerRef !== customer.id) {
      // Ids only: no names, emails or amounts are ever logged.
      console.warn(JSON.stringify({ scope: "billing_customer", message: "orphan stripe customer", orphanCustomer: customer.id, keptCustomer: stored.stripeCustomerRef }));
    }
    return { billingCustomerId: stored.id, accountId: existing.accountId, stripeCustomerRef: stored.stripeCustomerRef, created: false };
  });
}
