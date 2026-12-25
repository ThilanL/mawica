import "server-only";
import { createHash } from "node:crypto";
import type { Prisma } from "@/generated/prisma/client";
import { loadEntitlements, type Entitlements } from "./entitlements";
import { periodFor, type Period } from "./periods";
import { pickComplimentary } from "./complimentary";
import { ensureAllowances, plannedSubscriptionGrants, type Membership } from "./allowances";
import { PLAN_ENTITLEMENTS } from "@/modules/billing/catalogue";

/**
 * The credit transaction engine. Every function takes a transaction client: callers own the transaction so that spending
 * can commit atomically with other writes (publishing a card). Rules proven by the isolated spike and the tests:
 *  - balances live in CreditGrant.remaining and change ONLY by a conditional decrement (WHERE remaining > 0) on a row locked
 *    FOR UPDATE, backed by CHECK constraints: concurrent spenders cannot overspend and balances cannot go negative;
 *  - TOTAL is spent before PREMIUM, so a premium send that lacks total allowance leaves the welcome credit untouched;
 *  - credits expiring soonest are spent first, never-expiring (welcome) last;
 *  - a reservation stays tied to the exact grants it drew from; a release restores only while THAT grant is still valid;
 *  - LedgerEntry is append-only (database trigger) and reconciles to grant balances.
 * `now` is explicit so period boundaries are deterministic in tests; production passes the current time.
 */
export type Tx = Prisma.TransactionClient;
export type Unit = "TOTAL" | "PREMIUM";

/**
 * HW7: which premium entitlements may pay for a premium send (decided by the server from the template key: templates/registry.ts
 * premiumEntitlementPolicy). ANY_PREMIUM is every rule as before. PAID_PREMIUM (HoloWish) accepts only paid entitlements: premium credit of a
 * live paid subscription (source SUBSCRIPTION_PERIOD, which allowances.ts expires as soon as that membership stops being live), purchased
 * passes, and a live Unlimited membership. It never selects the welcome gift (WELCOME), internally assigned plan credit (PLAN_PERIOD) or
 * adjustments (ADJUSTMENT). The one exception is a complimentary allowance whose record includes HoloWish (complimentary.ts).
 */
export type PremiumPolicy = "ANY_PREMIUM" | "PAID_PREMIUM";

export class InsufficientCreditsError extends Error {
  constructor(public readonly unit: Unit, public readonly policy: PremiumPolicy = "ANY_PREMIUM") { super(`Insufficient ${unit} credits`); }
}
export class IdempotencyKeyReuseError extends Error {
  constructor() { super("Idempotency key was already used with a different request"); }
}
export class ReservationNotFoundError extends Error {}

/** Canonical (key-sorted, recursive) JSON hash of a request, so the same logical request always hashes the same. */
export function requestHash(request: unknown): string {
  const canon = (v: unknown): unknown => Array.isArray(v) ? v.map(canon) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => [k, canon(x)])) : v;
  return createHash("sha256").update(JSON.stringify(canon(request))).digest("hex");
}

type GrantInput = { accountId: string; unit: Unit | "PREMIUM_PASS"; source: "WELCOME" | "PLAN_PERIOD" | "PURCHASE" | "ADJUSTMENT"; grantKey: string; amount: number; remaining?: number; validFrom: Date; validTo: Date | null; reason?: string };

/** Creates a grant and its GRANT ledger entry. Returns null (and writes nothing) when this grantKey already exists: idempotent. */
export async function grantCredit(tx: Tx, g: GrantInput): Promise<string | null> {
  const remaining = g.remaining ?? g.amount;
  const rows = await tx.$queryRaw<{ id: string }[]>`
    INSERT INTO "CreditGrant" ("accountId", unit, source, "grantKey", amount, remaining, "validFrom", "validTo")
    VALUES (${g.accountId}::uuid, ${g.unit}::"GrantUnit", ${g.source}::"GrantSource", ${g.grantKey}, ${g.amount}, ${remaining}, ${g.validFrom}, ${g.validTo})
    ON CONFLICT ("accountId", "grantKey") DO NOTHING RETURNING id::text`;
  if (!rows[0]) return null;
  await tx.$executeRaw`INSERT INTO "LedgerEntry" ("accountId","grantId",kind,delta,reason) VALUES (${g.accountId}::uuid, ${rows[0].id}::uuid, 'GRANT', ${remaining}, ${g.reason ?? g.grantKey})`;
  return rows[0].id;
}

type AccountRef = { id: string; planKey: string; periodAnchor: Date };

export type PeriodInfo = { period: Period; entitlements: Entitlements; membership: Membership };

/** Entitlements of a live paid subscription for the period containing `now` (amounts from the authoritative catalogue). */
async function subscriptionEntitlements(tx: Tx, m: Extract<Membership, { source: "SUBSCRIPTION" }>, now: Date): Promise<Entitlements> {
  const planned = plannedSubscriptionGrants(m, now);
  const amount = (unit: "TOTAL" | "PREMIUM") => planned.find((g) => g.unit === unit)?.amount ?? 0;
  // Scheduling horizon: Plus keeps its seeded value; Corporate/Unlimited horizons are not decided yet (P3-10), so none is granted.
  const scheduleMonthsAhead = m.planKey === "plus" ? (await loadEntitlements(tx, "plus")).scheduleMonthsAhead : null;
  return {
    planKey: m.planKey, name: PLAN_ENTITLEMENTS[m.planKey].name, purchasable: false,
    sendsTotal: amount("TOTAL"), sendsPremium: amount("PREMIUM"), welcomePremium: 0, scheduleMonthsAhead,
    periodMonths: m.planKey === "corporate" && m.interval === "YEAR" ? 12 : 1, unlimited: m.planKey === "unlimited",
  };
}

/**
 * Creates the current period's allowance if missing (idempotent, safe under concurrency). There is no reset job.
 * A live paid subscription is allocated by allowances.ts (subscription anchor, paid coverage). Otherwise the account plan path is
 * exactly the pre-Phase-3B behaviour, with the Free reconciliation of P3-6 (allowances.ts) run first.
 */
/** Re-runs allocation for an account after a membership change (used by the subscription lifecycle, in its transaction). */
export async function reallocateAccount(tx: Tx, accountId: string, now: Date): Promise<PeriodInfo> {
  const account = await tx.creditAccount.findUniqueOrThrow({ where: { id: accountId }, select: { id: true, planKey: true, periodAnchor: true } });
  return ensurePeriodGrants(tx, account, now);
}

/** Phase 3F: the owner confirmed account deletion. Nothing can be reserved, sent, scheduled or switched for this wallet any more. */
export class AccountClosedError extends Error { constructor() { super("This account is closed"); } }

/**
 * Refuses a closed wallet. The wallet row is locked FOR NO KEY UPDATE: it conflicts with the closure (an UPDATE of a non-key column),
 * so a spend and a concurrent account closure serialise (either the spend commits first and the deletion then cancels / releases it,
 * or it sees the closure), while foreign-key checks from ledger inserts (KEY SHARE) are never blocked. Lock order everywhere:
 * subscription row (if any) → wallet row → grants / schedules.
 */
export async function assertWalletOpen(tx: Tx, accountId: string): Promise<void> {
  const [a] = await tx.$queryRaw<{ closedAt: Date | null }[]>`SELECT "closedAt" FROM "CreditAccount" WHERE id = ${accountId}::uuid FOR NO KEY UPDATE`;
  if (a?.closedAt) throw new AccountClosedError();
}

/** The wallet reference the engine needs, by account id (Phase 3E: used by delivery revalidation, which never reads the plan itself). */
export async function accountRef(tx: Tx, accountId: string): Promise<AccountRef> {
  return tx.creditAccount.findUniqueOrThrow({ where: { id: accountId }, select: { id: true, planKey: true, periodAnchor: true } });
}

export async function ensurePeriodGrants(tx: Tx, account: AccountRef, now: Date): Promise<PeriodInfo> {
  const alloc = await ensureAllowances(tx, account, now);
  if (alloc.membership.source === "SUBSCRIPTION") {
    return { period: alloc.period, entitlements: await subscriptionEntitlements(tx, alloc.membership, now), membership: alloc.membership };
  }
  const entitlements = await loadEntitlements(tx, account.planKey);
  const period = periodFor(account.periodAnchor, now, entitlements.periodMonths);
  const stamp = period.start.toISOString();
  await grantCredit(tx, { accountId: account.id, unit: "TOTAL", source: "PLAN_PERIOD", grantKey: `period:${account.planKey}:${stamp}:TOTAL`, amount: entitlements.sendsTotal, validFrom: period.start, validTo: period.end });
  if (entitlements.sendsPremium > 0) {
    await grantCredit(tx, { accountId: account.id, unit: "PREMIUM", source: "PLAN_PERIOD", grantKey: `period:${account.planKey}:${stamp}:PREMIUM`, amount: entitlements.sendsPremium, validFrom: period.start, validTo: period.end });
  }
  return { period, entitlements, membership: alloc.membership };
}

async function spendOne(tx: Tx, accountId: string, unit: Unit, reservationId: string, now: Date) {
  const picked = await tx.$queryRaw<{ id: string }[]>`
    SELECT id::text FROM "CreditGrant"
     WHERE "accountId" = ${accountId}::uuid AND unit = ${unit}::"GrantUnit" AND remaining > 0
       AND "validFrom" <= ${now} AND ("validTo" IS NULL OR "validTo" > ${now})
     ORDER BY "validTo" NULLS LAST, id
     LIMIT 1 FOR UPDATE`;
  if (!picked[0]) throw new InsufficientCreditsError(unit);
  const updated = await tx.$executeRaw`UPDATE "CreditGrant" SET remaining = remaining - 1 WHERE id = ${picked[0].id}::uuid AND remaining > 0`;
  if (updated !== 1) throw new InsufficientCreditsError(unit);
  await tx.$executeRaw`INSERT INTO "LedgerEntry" ("accountId","grantId","reservationId",kind,delta) VALUES (${accountId}::uuid, ${picked[0].id}::uuid, ${reservationId}::uuid, 'RESERVE', -1)`;
}

export type ReserveResult = { reservationId: string; replay: boolean; status: "HELD" | "COMMITTED" | "RELEASED"; cardId: string | null };

/**
 * Reserves 1 TOTAL credit (+ 1 PREMIUM when `premium`), or 1 complimentary credit where the account has one, atomically. Throws InsufficientCreditsError (the caller's transaction
 * must roll back, which also removes the reservation row), or IdempotencyKeyReuseError for the same key with a different request.
 * A repeated call with the same key and request returns the original reservation without spending again.
 */
export async function reserveCredits(tx: Tx, account: AccountRef, opts: { key: string; request: unknown; premium: boolean; deliverAt?: Date | null; now: Date; premiumPolicy?: PremiumPolicy }): Promise<ReserveResult> {
  const hash = requestHash(opts.request);
  await assertWalletOpen(tx, account.id); // Phase 3F: a closed wallet never reserves (manual sends, schedules, revalidation)
  const info = await ensurePeriodGrants(tx, account, opts.now);
  // A complimentary allowance (one named account, complimentary.ts) pays first: one credit for one card of any type, so no plan credit and
  // no purchased pass is touched while it lasts. The wallet row locked above serialises concurrent sends, so a month cannot be overspent.
  const complimentary = await pickComplimentary(tx, account, opts.now, opts.premiumPolicy === "PAID_PREMIUM");
  // Unlimited membership: no artificial balance is decremented; the reservation itself (unlimited = true) is the auditable usage
  // record. A premium send still uses a pass bought for THIS card first (approved Phase 3A rule 1); general passes are kept.
  const earmarked = !complimentary && opts.premium && info.entitlements.unlimited ? await pickPass(tx, account.id, opts.now, intentRefFor(account.id, opts.key)) : null;
  const unlimited = !complimentary && info.entitlements.unlimited === true && !earmarked;
  const ins = await tx.$queryRaw<{ id: string }[]>`
    INSERT INTO "CreditReservation" ("accountId","idempotencyKey","requestHash",premium,"deliverAt",unlimited)
    VALUES (${account.id}::uuid, ${opts.key}, ${hash}, ${opts.premium}, ${opts.deliverAt ?? null}, ${unlimited})
    ON CONFLICT ("accountId","idempotencyKey") DO NOTHING RETURNING id::text`;
  if (!ins[0]) {
    const [ex] = await tx.$queryRaw<{ id: string; requestHash: string; status: ReserveResult["status"]; cardId: string | null }[]>`
      SELECT id::text, "requestHash", status::text AS status, "cardId"::text AS "cardId" FROM "CreditReservation" WHERE "accountId" = ${account.id}::uuid AND "idempotencyKey" = ${opts.key}`;
    if (ex.requestHash !== hash) throw new IdempotencyKeyReuseError();
    return { reservationId: ex.id, replay: true, status: ex.status, cardId: ex.cardId };
  }
  if (complimentary) {
    await decrementGrant(tx, account.id, complimentary, "COMPLIMENTARY", ins[0].id);
    return { reservationId: ins[0].id, replay: false, status: "HELD", cardId: null };
  }
  if (unlimited) return { reservationId: ins[0].id, replay: false, status: "HELD", cardId: null };
  if (earmarked) {
    await spendPass(tx, account.id, earmarked, ins[0].id);
    return { reservationId: ins[0].id, replay: false, status: "HELD", cardId: null };
  }
  if (!opts.premium) {
    await spendOne(tx, account.id, "TOTAL", ins[0].id, opts.now); // standard sends never use premium passes
    return { reservationId: ins[0].id, replay: false, status: "HELD", cardId: null };
  }
  await spendPremium(tx, account.id, ins[0].id, opts.key, opts.now, opts.premiumPolicy ?? "ANY_PREMIUM");
  return { reservationId: ins[0].id, replay: false, status: "HELD", cardId: null };
}

/**
 * HoloWish pilot only: spends 1 complimentary credit on a card that the pilot itself does not charge for. Null when the account has no
 * allowance that covers HoloWish, or none left this month: the pilot's own rules then apply unchanged, and nothing was written.
 */
export async function spendComplimentary(tx: Tx, account: AccountRef, opts: { key: string; request: unknown; cardId: string; now: Date }): Promise<string | null> {
  await assertWalletOpen(tx, account.id);
  const grant = await pickComplimentary(tx, account, opts.now, true);
  if (!grant) return null;
  const [r] = await tx.$queryRaw<{ id: string }[]>`
    INSERT INTO "CreditReservation" ("accountId","idempotencyKey","requestHash",premium) VALUES (${account.id}::uuid, ${opts.key}, ${requestHash(opts.request)}, true) RETURNING id::text`;
  await decrementGrant(tx, account.id, grant, "COMPLIMENTARY", r.id);
  await settleReservation(tx, account.id, r.id, "COMMIT", { now: opts.now, cardId: opts.cardId });
  return r.id;
}

/** sha256(account id | Idempotency-Key): identifies "this card" for a card-specific premium pass purchase (the earmark). */
export function intentRefFor(accountId: string, idempotencyKey: string): string {
  return createHash("sha256").update(`premium-intent|${accountId}|${idempotencyKey}`).digest("hex");
}

/** Locks (FOR UPDATE) the next spendable grant of one unit without spending it. `paidOnly` (HW7): premium credit of a paid membership only. */
async function pickGrant(tx: Tx, accountId: string, unit: Unit, now: Date, paidOnly = false): Promise<string | null> {
  if (paidOnly) {
    const paid = await tx.$queryRaw<{ id: string }[]>`
      SELECT id::text FROM "CreditGrant"
       WHERE "accountId" = ${accountId}::uuid AND unit = ${unit}::"GrantUnit" AND source = 'SUBSCRIPTION_PERIOD' AND remaining > 0
         AND "validFrom" <= ${now} AND ("validTo" IS NULL OR "validTo" > ${now})
       ORDER BY "validTo" NULLS LAST, id
       LIMIT 1 FOR UPDATE`;
    return paid[0]?.id ?? null;
  }
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT id::text FROM "CreditGrant"
     WHERE "accountId" = ${accountId}::uuid AND unit = ${unit}::"GrantUnit" AND remaining > 0
       AND "validFrom" <= ${now} AND ("validTo" IS NULL OR "validTo" > ${now})
     ORDER BY "validTo" NULLS LAST, id
     LIMIT 1 FOR UPDATE`;
  return rows[0]?.id ?? null;
}

async function decrementGrant(tx: Tx, accountId: string, grantId: string, unit: Unit | "PREMIUM_PASS" | "COMPLIMENTARY", reservationId: string): Promise<void> {
  const updated = await tx.$executeRaw`UPDATE "CreditGrant" SET remaining = remaining - 1 WHERE id = ${grantId}::uuid AND remaining > 0`;
  if (updated !== 1) throw new InsufficientCreditsError(unit === "TOTAL" ? "TOTAL" : "PREMIUM");
  await tx.$executeRaw`INSERT INTO "LedgerEntry" ("accountId","grantId","reservationId",kind,delta) VALUES (${accountId}::uuid, ${grantId}::uuid, ${reservationId}::uuid, 'RESERVE', -1)`;
}

/**
 * Locks the next spendable premium pass. `intentRef` given: only the pass earmarked for THAT card (while its earmark is active).
 * Otherwise: only general passes (never earmarked, or earmark expired / released), oldest purchase first.
 */
async function pickPass(tx: Tx, accountId: string, now: Date, intentRef: string | null): Promise<{ grantId: string; passId: string } | null> {
  const rows = intentRef
    ? await tx.$queryRaw<{ grantId: string; passId: string }[]>`
        SELECT g.id::text AS "grantId", p.id::text AS "passId" FROM "CreditGrant" g JOIN "PremiumPass" p ON p."grantId" = g.id
         WHERE g."accountId" = ${accountId}::uuid AND g.unit = 'PREMIUM_PASS' AND g.remaining > 0 AND p.status = 'AVAILABLE'
           AND p."intentRef" = ${intentRef} AND p."intentExpiresAt" > ${now}
         ORDER BY p."purchasedAt", p.id LIMIT 1 FOR UPDATE OF g, p`
    : await tx.$queryRaw<{ grantId: string; passId: string }[]>`
        SELECT g.id::text AS "grantId", p.id::text AS "passId" FROM "CreditGrant" g JOIN "PremiumPass" p ON p."grantId" = g.id
         WHERE g."accountId" = ${accountId}::uuid AND g.unit = 'PREMIUM_PASS' AND g.remaining > 0 AND p.status = 'AVAILABLE'
           AND (p."intentRef" IS NULL OR p."intentExpiresAt" <= ${now})
         ORDER BY p."purchasedAt", p.id LIMIT 1 FOR UPDATE OF g, p`;
  return rows[0] ?? null;
}

async function spendPass(tx: Tx, accountId: string, pass: { grantId: string; passId: string }, reservationId: string): Promise<void> {
  await decrementGrant(tx, accountId, pass.grantId, "PREMIUM_PASS", reservationId);
  const held = await tx.$executeRaw`UPDATE "PremiumPass" SET status = 'HELD', "reservationId" = ${reservationId}::uuid, "updatedAt" = now() WHERE id = ${pass.passId}::uuid AND status = 'AVAILABLE'`;
  if (held !== 1) throw new InsufficientCreditsError("PREMIUM");
  await tx.$executeRaw`INSERT INTO "PremiumPassEvent" ("passId", kind, "actorType", "actorId", "reservationId") VALUES (${pass.passId}::uuid, 'HELD', 'SYSTEM', 'wallet-engine', ${reservationId}::uuid)`;
}

/**
 * Premium send, approved order (STRIPE-PHASE-1B-DECISIONS.md D20, Phase 3 instruction):
 *  1. A pass purchased specifically for THIS card (earmark matches the request's Idempotency-Key, still within 7 days) is used first:
 *     the explicit purchase intent is respected even if an allowance is available.
 *  2. Otherwise the allowance: 1 TOTAL + 1 PREMIUM (period premium or the welcome gift), exactly as before Phase 3.
 *  3. Otherwise a general purchased pass alone. A pass is a self-contained premium send: no TOTAL credit is needed.
 *  4. Otherwise InsufficientCreditsError: "TOTAL" when the regular allowance is empty, else "PREMIUM" (unchanged messages).
 * Locks are always taken in the order TOTAL -> PREMIUM -> PREMIUM_PASS (or a single earmarked pass alone), so concurrent sends
 * cannot deadlock. Earmarked passes of OTHER cards are never touched.
 * HW7 PAID_PREMIUM (HoloWish): the same order, except that step 2 takes premium credit of a paid membership only. The welcome gift and
 * unpaid plan credit are never locked or touched, so they stay exactly as they were.
 */
async function spendPremium(tx: Tx, accountId: string, reservationId: string, key: string, now: Date, policy: PremiumPolicy = "ANY_PREMIUM"): Promise<void> {
  const earmarked = await pickPass(tx, accountId, now, intentRefFor(accountId, key));
  if (earmarked) return spendPass(tx, accountId, earmarked, reservationId);
  const total = await pickGrant(tx, accountId, "TOTAL", now);
  if (total) {
    const premium = await pickGrant(tx, accountId, "PREMIUM", now, policy === "PAID_PREMIUM");
    if (premium) {
      await decrementGrant(tx, accountId, total, "TOTAL", reservationId);
      await decrementGrant(tx, accountId, premium, "PREMIUM", reservationId);
      return;
    }
  }
  const general = await pickPass(tx, accountId, now, null);
  if (general) return spendPass(tx, accountId, general, reservationId);
  throw new InsufficientCreditsError(total ? "PREMIUM" : "TOTAL", policy);
}

export type SettleResult = { settled: boolean; status: "HELD" | "COMMITTED" | "RELEASED" };

/**
 * Commit (the credit is spent for good) or Release (cancel). Only HELD reservations of THIS account can change; anything else
 * is a no-op that reports its state, which makes repeated cancels idempotent and makes releasing a committed reservation impossible.
 * Release restores a credit only while the grant it came from is still valid at `now`; after that period ended nothing is restored
 * and nothing is moved into another period (a zero-delta RELEASE records why).
 */
export async function settleReservation(tx: Tx, accountId: string, reservationId: string, outcome: "COMMIT" | "RELEASE", opts: { now: Date; cardId?: string | null }): Promise<SettleResult> {
  const status = outcome === "COMMIT" ? "COMMITTED" : "RELEASED";
  const upd = await tx.$queryRaw<{ id: string }[]>`
    UPDATE "CreditReservation" SET status = ${status}::"ReservationStatus", "settledAt" = ${opts.now}, "cardId" = COALESCE(${opts.cardId ?? null}::uuid, "cardId")
     WHERE id = ${reservationId}::uuid AND "accountId" = ${accountId}::uuid AND status = 'HELD' RETURNING id::text`;
  if (!upd[0]) {
    const [cur] = await tx.$queryRaw<{ status: SettleResult["status"] }[]>`SELECT status::text AS status FROM "CreditReservation" WHERE id = ${reservationId}::uuid AND "accountId" = ${accountId}::uuid`;
    if (!cur) throw new ReservationNotFoundError();
    return { settled: false, status: cur.status };
  }
  const spent = await tx.$queryRaw<{ grantId: string }[]>`SELECT "grantId"::text AS "grantId" FROM "LedgerEntry" WHERE "reservationId" = ${reservationId}::uuid AND kind = 'RESERVE' ORDER BY id`;
  for (const s of spent) {
    if (outcome === "COMMIT") {
      await tx.$executeRaw`INSERT INTO "LedgerEntry" ("accountId","grantId","reservationId",kind,delta) VALUES (${accountId}::uuid, ${s.grantId}::uuid, ${reservationId}::uuid, 'COMMIT', 0)`;
    } else {
      const restored = await tx.$executeRaw`UPDATE "CreditGrant" SET remaining = remaining + 1 WHERE id = ${s.grantId}::uuid AND "validFrom" <= ${opts.now} AND ("validTo" IS NULL OR "validTo" > ${opts.now})`;
      await tx.$executeRaw`INSERT INTO "LedgerEntry" ("accountId","grantId","reservationId",kind,delta,reason) VALUES (${accountId}::uuid, ${s.grantId}::uuid, ${reservationId}::uuid, 'RELEASE', ${restored}, ${restored ? null : "grant expired"})`;
    }
  }
  // Premium passes held by this reservation follow it, in the same transaction: commit = redeemed; release = available again
  // (a pass never expires, so its release always restores the credit above).
  const passes = outcome === "COMMIT"
    ? await tx.$queryRaw<{ id: string }[]>`UPDATE "PremiumPass" SET status = 'REDEEMED', "redeemedAt" = ${opts.now}, "updatedAt" = now() WHERE "reservationId" = ${reservationId}::uuid AND status = 'HELD' RETURNING id::text`
    : await tx.$queryRaw<{ id: string }[]>`UPDATE "PremiumPass" SET status = 'AVAILABLE', "reservationId" = NULL, "updatedAt" = now() WHERE "reservationId" = ${reservationId}::uuid AND status = 'HELD' RETURNING id::text`;
  for (const p of passes) {
    await tx.$executeRaw`INSERT INTO "PremiumPassEvent" ("passId", kind, "actorType", "actorId", "reservationId") VALUES (${p.id}::uuid, ${outcome === "COMMIT" ? "REDEEMED" : "RELEASED"}::"PremiumPassEventKind", 'SYSTEM', 'wallet-engine', ${reservationId}::uuid)`;
  }
  return { settled: true, status };
}

/** Cancels every HELD reservation of an account (used when an account is being closed). Committed ones are never touched. */
export async function releaseAllHeld(tx: Tx, accountId: string, now: Date): Promise<number> {
  const held = await tx.$queryRaw<{ id: string }[]>`SELECT id::text FROM "CreditReservation" WHERE "accountId" = ${accountId}::uuid AND status = 'HELD' ORDER BY "createdAt" FOR UPDATE`;
  let n = 0;
  for (const h of held) if ((await settleReservation(tx, accountId, h.id, "RELEASE", { now })).settled) n++;
  return n;
}

/** Writes EXPIRE entries for grants whose period ended with credit left, so ledger and balances keep reconciling. Idempotent. */
export async function expireGrants(tx: Tx, accountId: string, now: Date): Promise<number> {
  return tx.$executeRaw`
    WITH due AS (SELECT id, remaining FROM "CreditGrant" WHERE "accountId" = ${accountId}::uuid AND "validTo" IS NOT NULL AND "validTo" <= ${now} AND remaining > 0 FOR UPDATE),
    upd AS (UPDATE "CreditGrant" g SET remaining = 0 FROM due WHERE g.id = due.id RETURNING g.id AS id, due.remaining AS gone)
    INSERT INTO "LedgerEntry" ("accountId","grantId",kind,delta,reason) SELECT ${accountId}::uuid, id, 'EXPIRE', -gone, 'period ended' FROM upd`;
}

/** `passes` counts spendable purchased premium passes (including ones earmarked for a specific card); never mixed into `premium`. */
export type Balances = { total: number; premium: number; premiumFromWelcome: number; premiumFromPeriod: number; passes: number; premiumFromPaidMembership: number };

/** Spendable credit right now (valid grants only). */
export async function balances(tx: Tx, accountId: string, now: Date): Promise<Balances> {
  const rows = await tx.$queryRaw<{ unit: Unit; source: string; n: bigint }[]>`
    SELECT unit::text AS unit, source::text AS source, COALESCE(SUM(remaining), 0) AS n FROM "CreditGrant"
     WHERE "accountId" = ${accountId}::uuid AND "validFrom" <= ${now} AND ("validTo" IS NULL OR "validTo" > ${now}) GROUP BY unit, source`;
  const sum = (f: (r: (typeof rows)[number]) => boolean) => rows.filter(f).reduce((a, r) => a + Number(r.n), 0);
  return {
    total: sum((r) => r.unit === "TOTAL"),
    premium: sum((r) => r.unit === "PREMIUM"),
    premiumFromWelcome: sum((r) => r.unit === "PREMIUM" && r.source === "WELCOME"),
    premiumFromPeriod: sum((r) => r.unit === "PREMIUM" && (r.source === "PLAN_PERIOD" || r.source === "SUBSCRIPTION_PERIOD")),
    passes: sum((r) => (r.unit as string) === "PREMIUM_PASS"),
    premiumFromPaidMembership: sum((r) => r.unit === "PREMIUM" && r.source === "SUBSCRIPTION_PERIOD"), // HW7: what PAID_PREMIUM may use
  };
}

export type Drift = { grantId: string; remaining: number; ledgerSum: number };

/** Integrity check: every grant's remaining must equal the sum of its ledger deltas. Returns the drifted grants (expected: none). */
export async function reconcile(tx: Tx, accountId?: string): Promise<Drift[]> {
  const rows = await tx.$queryRaw<{ id: string; remaining: number; s: bigint }[]>`
    SELECT g.id::text AS id, g.remaining, COALESCE(SUM(l.delta), 0) AS s FROM "CreditGrant" g LEFT JOIN "LedgerEntry" l ON l."grantId" = g.id
     WHERE (${accountId ?? null}::uuid IS NULL OR g."accountId" = ${accountId ?? null}::uuid)
     GROUP BY g.id, g.remaining HAVING g.remaining <> COALESCE(SUM(l.delta), 0)`;
  return rows.map((r) => ({ grantId: r.id, remaining: r.remaining, ledgerSum: Number(r.s) }));
}
