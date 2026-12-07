import "server-only";
import type { Prisma } from "@/generated/prisma/client";
import { db } from "@/lib/db";

/**
 * Account suspension (B12 operator moderation; migration 20261209090000). Set and lifted ONLY by the operator CLI (scripts/ops.mts);
 * there is no route. While an AccountSuspension row exists for a user:
 *   - no new session is created (src/lib/auth.ts session.create.before), and suspending revokes every existing session;
 *   - publishing and scheduling refuse (AccountSuspendedError, checked inside the publish / schedule transaction);
 *   - the delivery worker does not claim the owner's scheduled cards (they wait, unchanged, until the suspension is lifted).
 * Nothing is deleted or refunded by a suspension. Account deletion remains a separate, explicit operator action.
 */
type Tx = Prisma.TransactionClient;

export class AccountSuspendedError extends Error {
  readonly code = "ACCOUNT_SUSPENDED" as const;
  constructor() { super("This account is suspended"); }
}

export async function isSuspendedUser(userId: string, tx: Tx | typeof db = db): Promise<boolean> {
  const [r] = await tx.$queryRaw<{ n: bigint }[]>`SELECT COUNT(*) AS n FROM "AccountSuspension" WHERE "userId" = ${userId}::uuid`;
  return Number(r.n) > 0;
}

/** Throws AccountSuspendedError for a suspended owner. Call inside the publish / schedule transaction. */
export async function assertNotSuspended(tx: Tx, userId: string): Promise<void> {
  if (await isSuspendedUser(userId, tx)) throw new AccountSuspendedError();
}

export type SuspensionResult = { changed: boolean; sessionsRevoked: number };

/** Idempotent: suspending a suspended account changes nothing (its sessions are still revoked again). */
export async function suspendAccount(input: { userId: string; reason: string; operator: string; now: Date }): Promise<SuspensionResult> {
  return db.$transaction(async (tx) => {
    const [u] = await tx.$queryRaw<{ id: string }[]>`SELECT id::text FROM "user" WHERE id = ${input.userId}::uuid FOR UPDATE`;
    if (!u) throw new Error("No such account");
    const inserted = await tx.$executeRaw`
      INSERT INTO "AccountSuspension" ("userId", "suspendedAt", reason, "suspendedBy") VALUES (${input.userId}::uuid, ${input.now}, ${input.reason.slice(0, 200)}, ${input.operator.slice(0, 80)})
      ON CONFLICT ("userId") DO NOTHING`;
    const revoked = await tx.session.deleteMany({ where: { userId: input.userId } });
    await tx.auditLog.create({ data: { action: "moderation.account_suspended", meta: { operator: input.operator.slice(0, 80), subject: input.userId, changed: inserted === 1, sessionsRevoked: revoked.count } } });
    return { changed: inserted === 1, sessionsRevoked: revoked.count };
  });
}

export async function unsuspendAccount(input: { userId: string; operator: string; now: Date }): Promise<SuspensionResult> {
  return db.$transaction(async (tx) => {
    const removed = await tx.$executeRaw`DELETE FROM "AccountSuspension" WHERE "userId" = ${input.userId}::uuid`;
    await tx.auditLog.create({ data: { action: "moderation.account_unsuspended", meta: { operator: input.operator.slice(0, 80), subject: input.userId, changed: removed === 1 } } });
    return { changed: removed === 1, sessionsRevoked: 0 };
  });
}
