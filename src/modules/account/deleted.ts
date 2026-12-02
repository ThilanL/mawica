import "server-only";
import { db } from "@/lib/db";

/**
 * Restore safeguard (Phase 3F): true when this USER ID went through a confirmed account deletion. A user row restored from a backup
 * taken before the deletion can therefore never sign in again. Matching is by the opaque user id only, so the same person can still
 * create a brand-new account later.
 */
export async function isDeletedUser(userId: string): Promise<boolean> {
  const [r] = await db.$queryRaw<{ n: bigint }[]>`SELECT COUNT(*) AS n FROM "AccountDeletion" WHERE status <> 'REQUESTED' AND "userId" = ${userId}::uuid`;
  return Number(r.n) > 0;
}
