import "server-only";
import type { Prisma } from "@/generated/prisma/client";
import { db } from "@/lib/db";

/**
 * P2C (D5): optimistic concurrency for Stripe snapshots fetched OUTSIDE a database transaction.
 *
 * The pattern every caller follows:
 *   1. `snapshotToken(objectId)`        plain read, no transaction, BEFORE any Stripe read of that object;
 *   2. the Stripe re-fetch(es)           no transaction, no connection held;
 *   3. one transaction: `claimSnapshot(tx, objectId, token)` (takes the per-object advisory lock and moves the generation on only if it
 *      is still the one read in step 1), then apply the snapshot.
 * If another snapshot of the same object was applied between steps 1 and 3, the claim throws `StaleSnapshotError`, the transaction
 * rolls back, and the caller starts again from step 1 (`withFreshSnapshot`). So a snapshot is only ever applied when nothing newer can
 * have been applied before it: the same guarantee the old "re-fetch under the lock" gave, without holding the lock during the fetch.
 * Used where applying an older snapshot after a newer one could move state backwards (subscriptions and their invoices, disputes).
 * Checkout orders and refunds only move forward, so they do not need it.
 */

type Tx = Prisma.TransactionClient;

export class StaleSnapshotError extends Error {
  constructor(readonly objectId: string) { super("A newer Stripe snapshot of this object was applied meanwhile"); }
}

/** Attempts per operation before giving up (the webhook then answers 5xx and Stripe retries; the sweep retries next run). */
export const SNAPSHOT_ATTEMPTS = 4;

export async function snapshotToken(objectId: string, reader: Pick<Tx, "$queryRaw"> = db): Promise<number> {
  const [r] = await reader.$queryRaw<{ generation: number }[]>`SELECT generation FROM "StripeObjectSync" WHERE "objectId" = ${objectId}`;
  return r?.generation ?? 0;
}

/** Inside the apply transaction, before applying: locks the object and claims the next generation, or throws StaleSnapshotError. */
export async function claimSnapshot(tx: Tx, objectId: string, token: number): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${"stripe-object:" + objectId}, 0))`;
  const claimed = await tx.$queryRaw<{ generation: number }[]>`
    INSERT INTO "StripeObjectSync" ("objectId", generation, "updatedAt") VALUES (${objectId}, ${token + 1}, now())
    ON CONFLICT ("objectId") DO UPDATE SET generation = "StripeObjectSync".generation + 1, "updatedAt" = now()
      WHERE "StripeObjectSync".generation = ${token}
    RETURNING generation`;
  // token 0 with an existing row: the INSERT conflicts and the guarded UPDATE matches nothing (stale), as intended.
  if (!claimed[0] || claimed[0].generation !== token + 1) throw new StaleSnapshotError(objectId);
}

/** Runs fetch-then-apply again while a newer snapshot keeps overtaking this one (bounded). */
export async function withFreshSnapshot<T>(attempt: () => Promise<T>, attempts = SNAPSHOT_ATTEMPTS): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await attempt();
    } catch (e) {
      if (!(e instanceof StaleSnapshotError) || i >= attempts) throw e;
    }
  }
}
