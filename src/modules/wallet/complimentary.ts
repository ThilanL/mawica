import "server-only";
import type { Prisma } from "@/generated/prisma/client";
import { periodFor, type Period } from "./periods";

/**
 * Complimentary monthly allowance of ONE named account (docs/wallet.md). The record (ComplimentaryAllowance) is bound to the database user
 * id and is created and revoked only by the operator CLI (modules/ops): no route, setting or request can create one, and nobody's address
 * is written in code.
 *
 *  - One credit publishes one card of any type. It is its own ledger unit (COMPLIMENTARY), so plan, premium and purchased balances, and
 *    everything that reads them, are unchanged.
 *  - Months are the wallet's own (CreditAccount.periodAnchor, periods.ts). Each month's grant is created on first use, like the Free
 *    allowance; it ends with the month, so nothing carries over and there is no reset job.
 *  - Consumption happens in engine.ts, inside the same locked transaction, reservation and ledger as every other credit. Suspension,
 *    moderation, consent, availability and upload rules are checked by the callers exactly as before.
 *  - HoloWish needs `includesHoloWish`, and still needs HoloWish to be open to the account (holowish/flags.ts).
 */
type Tx = Prisma.TransactionClient;
type AccountRef = { id: string; periodAnchor: Date };

export const MAX_COMPLIMENTARY_CARDS = 100;

export type ActiveAllowance = { id: string; monthlyCards: number; includesHoloWish: boolean };
export type ComplimentaryState = ActiveAllowance & { period: Period; grantKey: string; granted: boolean; remaining: number };

/** The account's active allowance: not revoked, wallet open, address still verified. */
export async function activeAllowance(tx: Tx, accountId: string): Promise<ActiveAllowance | null> {
  const [a] = await tx.$queryRaw<ActiveAllowance[]>`
    SELECT c.id::text AS id, c."monthlyCards", c."includesHoloWish"
      FROM "ComplimentaryAllowance" c JOIN "CreditAccount" a ON a."userId" = c."userId" JOIN "user" u ON u.id = c."userId"
     WHERE a.id = ${accountId}::uuid AND a."closedAt" IS NULL AND c."revokedAt" IS NULL AND u."emailVerified"`;
  return a ?? null;
}

/** Read-only state for the wallet month containing `now`; `remaining` is what is, or would be, available. */
export async function complimentaryState(tx: Tx, account: AccountRef, now: Date): Promise<ComplimentaryState | null> {
  const a = await activeAllowance(tx, account.id);
  if (!a) return null;
  const period = periodFor(account.periodAnchor, now, 1);
  const grantKey = `comp:${a.id}:${period.start.toISOString()}`;
  const [g] = await tx.$queryRaw<{ remaining: number }[]>`SELECT remaining FROM "CreditGrant" WHERE "accountId" = ${account.id}::uuid AND "grantKey" = ${grantKey}`;
  if (g) return { ...a, period, grantKey, granted: true, remaining: g.remaining };
  // Not granted yet: cards already used this month under an earlier, revoked allowance still count, so re-granting never adds credit.
  const [u] = await tx.$queryRaw<{ used: bigint }[]>`
    SELECT COALESCE(-SUM(l.delta), 0) AS used FROM "LedgerEntry" l JOIN "CreditGrant" g ON g.id = l."grantId"
     WHERE g."accountId" = ${account.id}::uuid AND g.unit = 'COMPLIMENTARY' AND g."validFrom" = ${period.start} AND l.kind IN ('RESERVE','RELEASE')`;
  return { ...a, period, grantKey, granted: false, remaining: Math.max(0, a.monthlyCards - Number(u.used)) };
}

/** Creates this month's grant if it is due (idempotent and safe under concurrency: unique grantKey). */
export async function ensureComplimentary(tx: Tx, account: AccountRef, now: Date): Promise<ComplimentaryState | null> {
  const s = await complimentaryState(tx, account, now);
  if (!s || s.granted || s.remaining < 1) return s;
  const [g] = await tx.$queryRaw<{ id: string }[]>`
    INSERT INTO "CreditGrant" ("accountId", unit, source, "grantKey", amount, remaining, "validFrom", "validTo")
    VALUES (${account.id}::uuid, 'COMPLIMENTARY', 'COMPLIMENTARY', ${s.grantKey}, ${s.monthlyCards}, ${s.remaining}, ${s.period.start}, ${s.period.end})
    ON CONFLICT ("accountId", "grantKey") DO NOTHING RETURNING id::text`;
  if (!g) return complimentaryState(tx, account, now); // a concurrent request created it
  await tx.$executeRaw`INSERT INTO "LedgerEntry" ("accountId","grantId",kind,delta,reason) VALUES (${account.id}::uuid, ${g.id}::uuid, 'GRANT', ${s.remaining}, 'complimentary monthly allowance')`;
  return { ...s, granted: true };
}

/** Locks this month's grant when it can pay for a card. Null: no allowance, none left, or HoloWish is not included. */
export async function pickComplimentary(tx: Tx, account: AccountRef, now: Date, holowish: boolean): Promise<string | null> {
  const s = await ensureComplimentary(tx, account, now);
  if (!s || s.remaining < 1 || (holowish && !s.includesHoloWish)) return null;
  const [g] = await tx.$queryRaw<{ id: string }[]>`
    SELECT id::text FROM "CreditGrant" WHERE "accountId" = ${account.id}::uuid AND "grantKey" = ${s.grantKey} AND remaining > 0
       AND "validFrom" <= ${now} AND "validTo" > ${now} FOR UPDATE`;
  return g?.id ?? null;
}

export class AllowanceError extends Error {
  constructor(public readonly code: "NOT_FOUND" | "BLOCKED", message: string) { super(message); }
}

/** Serialises with every spend: reservations lock the same wallet row first (engine.ts assertWalletOpen). */
const lockWallet = (tx: Tx, userId: string) =>
  tx.$queryRaw<{ id: string; closedAt: Date | null }[]>`SELECT id::text, "closedAt" FROM "CreditAccount" WHERE "userId" = ${userId}::uuid FOR NO KEY UPDATE`;

/** Operator CLI only. One active allowance per account (partial unique index). No payment, order, plan or role is created or changed. */
export async function grantAllowance(tx: Tx, a: { userId: string; monthlyCards: number; includesHoloWish: boolean; reason: string; operator: string; now: Date }): Promise<{ id: string }> {
  if (!Number.isInteger(a.monthlyCards) || a.monthlyCards < 1 || a.monthlyCards > MAX_COMPLIMENTARY_CARDS) throw new AllowanceError("BLOCKED", `Cards per month must be 1 to ${MAX_COMPLIMENTARY_CARDS}`);
  const [u] = await tx.$queryRaw<{ emailVerified: boolean }[]>`SELECT "emailVerified" FROM "user" WHERE id = ${a.userId}::uuid FOR KEY SHARE`;
  if (!u) throw new AllowanceError("NOT_FOUND", "No such account");
  if (!u.emailVerified) throw new AllowanceError("BLOCKED", "The account's address is not verified");
  const [w] = await lockWallet(tx, a.userId);
  if (w?.closedAt) throw new AllowanceError("BLOCKED", "The wallet is closed");
  const [row] = await tx.$queryRaw<{ id: string }[]>`
    INSERT INTO "ComplimentaryAllowance" ("userId", "monthlyCards", "includesHoloWish", reason, "grantedBy", "grantedAt")
    VALUES (${a.userId}::uuid, ${a.monthlyCards}, ${a.includesHoloWish}, ${a.reason.slice(0, 120)}, ${a.operator.slice(0, 80)}, ${a.now})
    ON CONFLICT ("userId") WHERE "revokedAt" IS NULL DO NOTHING RETURNING id::text`;
  if (!row) throw new AllowanceError("BLOCKED", "This account already has an active allowance: revoke it first");
  await tx.auditLog.create({ data: { action: "wallet.complimentary_granted", meta: { operator: a.operator.slice(0, 80), subject: a.userId, allowanceId: row.id, monthlyCards: a.monthlyCards, includesHoloWish: a.includesHoloWish, reason: a.reason.slice(0, 120) } } });
  return row;
}

/**
 * Operator CLI only. Unused complimentary credit is withdrawn at once and normal entitlement rules apply to the next card. Published cards
 * stay published, and a card already scheduled keeps the credit it reserved.
 */
export async function revokeAllowance(tx: Tx, a: { userId: string; reason: string; operator: string; now: Date }): Promise<{ id: string; withdrawn: number }> {
  await lockWallet(tx, a.userId);
  const [row] = await tx.$queryRaw<{ id: string }[]>`
    UPDATE "ComplimentaryAllowance" SET "revokedAt" = ${a.now}, "revokedBy" = ${a.operator.slice(0, 80)}, "revokedReason" = ${a.reason.slice(0, 120)}
     WHERE "userId" = ${a.userId}::uuid AND "revokedAt" IS NULL RETURNING id::text`;
  if (!row) throw new AllowanceError("NOT_FOUND", "This account has no active allowance");
  const gone = await tx.$queryRaw<{ delta: number }[]>`
    WITH due AS (SELECT id, "accountId", remaining FROM "CreditGrant" WHERE unit = 'COMPLIMENTARY' AND remaining > 0
                    AND "accountId" = (SELECT id FROM "CreditAccount" WHERE "userId" = ${a.userId}::uuid) FOR UPDATE),
    upd AS (UPDATE "CreditGrant" g SET remaining = 0 FROM due WHERE g.id = due.id RETURNING g.id AS id, due."accountId" AS account, due.remaining AS gone)
    INSERT INTO "LedgerEntry" ("accountId","grantId",kind,delta,reason) SELECT account, id, 'EXPIRE', -gone, 'complimentary allowance revoked' FROM upd RETURNING delta`;
  const withdrawn = gone.reduce((n, r) => n - r.delta, 0);
  await tx.auditLog.create({ data: { action: "wallet.complimentary_revoked", meta: { operator: a.operator.slice(0, 80), subject: a.userId, allowanceId: row.id, withdrawn, reason: a.reason.slice(0, 120) } } });
  return { id: row.id, withdrawn };
}
