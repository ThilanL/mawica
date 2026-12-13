import "server-only";
import { PLAN_ENTITLEMENTS } from "@/modules/billing/catalogue";
import { corporateMonthlyAllocation, CORPORATE_YEAR_PREMIUM, CORPORATE_YEAR_TOTAL } from "@/modules/billing/allocation";
import type { Prisma } from "@/generated/prisma/client";
import { loadEntitlements } from "./entitlements";
import { periodFor, type Period } from "./periods";
import { billingLivemode } from "@/modules/billing/mode";

type Tx = Prisma.TransactionClient;

/**
 * Membership ALLOCATION (Stripe Phase 3B). Writes recurring allowance grants into the existing append-only ledger, idempotently.
 * Inspection lives in resolver.ts (read-only); consumption lives in engine.ts. No balance is stored anywhere else.
 *
 * PERIODS: every boundary is a UTC instant computed by periods.ts from a FIXED anchor (anchor + n months, day-of-month clamped,
 * time-of-day kept), so short months never cause drift (31 Jan → 28/29 Feb → 31 Mar). A period is [start, end): start inclusive,
 * end exclusive. Nothing depends on the server time zone (all arithmetic is getUTC*).
 *  - Free (and legacy account plans): anchor = CreditAccount.periodAnchor, the account's original anniversary. It never changes
 *    (P3-6: suspension, cancellation or a return to Free never resets it).
 *  - Paid subscriptions: anchor = BillingSubscription.billingAnchor (Stripe's billing cycle anchor). Monthly allowance periods for
 *    Plus (monthly AND annual) and Corporate monthly; the subscription year for Corporate annual.
 *  - Coverage: an allowance period is granted only if it starts before `paidThrough` (verified paid coverage) and never extends
 *    past it. Unpaid periods receive nothing.
 *
 * IDEMPOTENCY: grantKey (unique per account) = owner (account, via the unique constraint) + subscription reference + rule + period
 * start + unit, e.g. "sub:<BillingSubscription id>:plus-m:2027-01-31T10:00:00.000Z:TOTAL". Free keeps the existing
 * "period:free:<start>:TOTAL", with reconciliation grants ":r<n>" (n = number of grants already in that Free period).
 * Allocation that needs a write takes the account row lock first, so concurrent allocation creates nothing twice.
 */

export type PaidPlanKey = "plus" | "corporate" | "unlimited";
export type Interval = "MONTH" | "YEAR";

export type Membership =
  | { source: "ACCOUNT_PLAN"; planKey: string; anchor: Date }
  | { source: "SUBSCRIPTION"; planKey: PaidPlanKey; interval: Interval; subscriptionId: string; anchor: Date; paidThrough: Date; state: "ACTIVE" | "GRACE"; graceEndsAt?: Date | null };

export type AllocationRule = "free-m" | "plus-m" | "corp-m" | "corp-y";
export type PlannedGrant = { unit: "TOTAL" | "PREMIUM"; amount: number; grantKey: string; validFrom: Date; validTo: Date; rule: AllocationRule };
export type AllowancePeriod = Period & { kind: "MONTH" | "SUBSCRIPTION_YEAR"; monthInYear: number | null; covered: boolean };

type AccountRef = { id: string; planKey: string; periodAnchor: Date };

/**
 * The account's effective membership at `now`: a live paid subscription (sandbox only in E1) wins; otherwise the account plan (Free,
 * or a plan set by the internal wallet plan operation). One live subscription per account is enforced by a partial unique index.
 * Time-based lifecycle rules are applied HERE, at read time, so they hold even if the lifecycle sweep has not run yet (Phase 3C):
 *  - GRACE is paid only while now < graceEndsAt (fixed 72 h); at the deadline the membership is Free (suspended) immediately;
 *  - ACTIVE with cancellation scheduled is paid only while now < paidThrough; at the boundary it is Free (expired);
 *  - P3-12 (approved, fail-closed): ACTIVE past paidThrough WITHOUT a verified renewal outcome is NOT paid: Free entitlements apply
 *    on the original anniversary until a verified outcome arrives (success → paid again; failure → grace from the provider's
 *    original failure time). Nothing is fabricated; the lifecycle exposes RENEWAL_UNVERIFIED and flags it after 48 h.
 */
export async function resolveMembership(tx: Tx, account: AccountRef, now: Date): Promise<Membership> {
  const rows = await tx.$queryRaw<{ id: string; planKey: string; interval: Interval; billingAnchor: Date; paidThrough: Date; state: "ACTIVE" | "GRACE"; graceEndsAt: Date | null; cancelAtPeriodEnd: boolean }[]>`
    SELECT id::text, "planKey", interval::text AS interval, "billingAnchor", "paidThrough", "entitlementState"::text AS state, "graceEndsAt", "cancelAtPeriodEnd"
      FROM "BillingSubscription"
     WHERE "accountId" = ${account.id}::uuid AND livemode = ${billingLivemode()} AND "entitlementState" IN ('ACTIVE','GRACE')
       AND "billingAnchor" IS NOT NULL AND "paidThrough" IS NOT NULL
     LIMIT 1`;
  const s = rows[0];
  const lapsed = s && ((s.state === "GRACE" && (!s.graceEndsAt || now >= s.graceEndsAt)) || (s.state === "ACTIVE" && now >= s.paidThrough));
  if (s && !lapsed && (s.planKey === "plus" || s.planKey === "corporate" || s.planKey === "unlimited")) {
    return { source: "SUBSCRIPTION", planKey: s.planKey, interval: s.interval, subscriptionId: s.id, anchor: s.billingAnchor, paidThrough: s.paidThrough, state: s.state, graceEndsAt: s.graceEndsAt };
  }
  return { source: "ACCOUNT_PLAN", planKey: account.planKey, anchor: account.periodAnchor };
}

/** The allowance period containing `now` for a paid subscription. */
export function subscriptionPeriod(m: Extract<Membership, { source: "SUBSCRIPTION" }>, now: Date): AllowancePeriod {
  if (m.planKey === "corporate" && m.interval === "YEAR") {
    const y = periodFor(m.anchor, now, 12);
    return { ...y, kind: "SUBSCRIPTION_YEAR", monthInYear: null, covered: y.start < m.paidThrough };
  }
  const slice = periodFor(m.anchor, now, 1);
  const monthInYear = m.planKey === "corporate" ? (slice.index % 12) + 1 : null;
  return { ...slice, kind: "MONTH", monthInYear, covered: slice.start < m.paidThrough };
}

/**
 * Pure: the grants a paid subscription is entitled to for the period containing `now` (empty when unpaid or Unlimited).
 *  - Plus (monthly or annual): 50 TOTAL + 5 PREMIUM per monthly period. Annual Plus gets 12 monthly periods, never 600 upfront.
 *  - Corporate annual: 1,000 TOTAL + 100 PREMIUM for the paid subscription year.
 *  - Corporate monthly: cumulative allocation by the month's POSITION in the subscription year (83/84 TOTAL, 8/9 PREMIUM), only for
 *    paid months, valid for that month only (no rollover). Interrupted-billing rules remain an open decision (P3-9).
 *  - Unlimited: none (explicit unlimited entitlement; no artificial balance).
 */
export function plannedSubscriptionGrants(m: Extract<Membership, { source: "SUBSCRIPTION" }>, now: Date): PlannedGrant[] {
  if (m.planKey === "unlimited") return [];
  const p = subscriptionPeriod(m, now);
  if (!p.covered) return [];
  const validTo = p.end < m.paidThrough ? p.end : m.paidThrough;
  const stamp = p.start.toISOString();
  const key = (rule: AllocationRule, unit: "TOTAL" | "PREMIUM") => `sub:${m.subscriptionId}:${rule}:${stamp}:${unit}`;
  let rule: AllocationRule, total: number, premium: number;
  if (m.planKey === "plus") {
    rule = "plus-m"; total = PLAN_ENTITLEMENTS.plus.sendsTotal!; premium = PLAN_ENTITLEMENTS.plus.sendsPremium!;
  } else if (p.kind === "SUBSCRIPTION_YEAR") {
    rule = "corp-y"; total = CORPORATE_YEAR_TOTAL; premium = CORPORATE_YEAR_PREMIUM;
  } else {
    const a = corporateMonthlyAllocation(p.monthInYear!);
    rule = "corp-m"; total = a.total; premium = a.premium;
  }
  return [
    { unit: "TOTAL", amount: total, grantKey: key(rule, "TOTAL"), validFrom: p.start, validTo, rule },
    { unit: "PREMIUM", amount: premium, grantKey: key(rule, "PREMIUM"), validFrom: p.start, validTo, rule },
  ];
}

async function lockAccount(tx: Tx, accountId: string): Promise<void> {
  await tx.$queryRaw`SELECT id FROM "CreditAccount" WHERE id = ${accountId}::uuid FOR UPDATE`;
}

async function insertGrant(tx: Tx, accountId: string, g: { unit: "TOTAL" | "PREMIUM"; source: "PLAN_PERIOD" | "SUBSCRIPTION_PERIOD"; grantKey: string; amount: number; validFrom: Date; validTo: Date; reason: string }): Promise<boolean> {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    INSERT INTO "CreditGrant" ("accountId", unit, source, "grantKey", amount, remaining, "validFrom", "validTo")
    VALUES (${accountId}::uuid, ${g.unit}::"GrantUnit", ${g.source}::"GrantSource", ${g.grantKey}, ${g.amount}, ${g.amount}, ${g.validFrom}, ${g.validTo})
    ON CONFLICT ("accountId", "grantKey") DO NOTHING RETURNING id::text`;
  if (!rows[0]) return false;
  await tx.$executeRaw`INSERT INTO "LedgerEntry" ("accountId","grantId",kind,delta,reason) VALUES (${accountId}::uuid, ${rows[0].id}::uuid, 'GRANT', ${g.amount}, ${g.reason.slice(0, 80)})`;
  return true;
}

/**
 * Takes still-spendable recurring grants of the OTHER membership out of the balance (compensating EXPIRE entries, nothing deleted):
 * while a paid subscription is live, Free/account-plan period grants are not spendable; when no paid subscription is live,
 * subscription grants are not spendable. Welcome gifts and purchased passes are never touched. Idempotent.
 */
async function expireOtherMembershipGrants(tx: Tx, accountId: string, now: Date, source: "PLAN_PERIOD" | "SUBSCRIPTION_PERIOD", reason: string): Promise<number> {
  return tx.$executeRaw`
    WITH due AS (SELECT id, remaining FROM "CreditGrant"
                  WHERE "accountId" = ${accountId}::uuid AND source = ${source}::"GrantSource" AND remaining > 0 AND "validTo" > ${now} FOR UPDATE),
    upd AS (UPDATE "CreditGrant" g SET remaining = 0 FROM due WHERE g.id = due.id RETURNING g.id AS id, due.remaining AS gone)
    INSERT INTO "LedgerEntry" ("accountId","grantId",kind,delta,reason) SELECT ${accountId}::uuid, id, 'EXPIRE', -gone, ${reason} FROM upd`;
}

export type BucketState = { baseKey: string; grants: number; consumed: number; activeRemaining: number; toRestore: number; amount: number };

/**
 * Read-only state of one allowance BUCKET (one entitlement for one period, e.g. the Free TOTAL of an account month, or the Plus
 * PREMIUM of a paid month): its base grant `baseKey` plus any reconciliation grants `baseKey:r<n>`.
 * Consumed = RESERVE minus RELEASE on those grants. EXPIRE (taken out of the balance while the other membership was live) is NOT
 * consumption. So the bucket can be topped back up to exactly its unconsumed part, never more than `amount`, however many
 * transitions happen in the period (P3-6 for Free; the same rule for a paid period that becomes live again).
 */
export async function bucketState(tx: Tx, accountId: string, baseKey: string, amount: number, now: Date): Promise<BucketState> {
  const [row] = await tx.$queryRaw<{ grants: bigint; remaining: bigint; consumed: bigint }[]>`
    SELECT (SELECT COUNT(*) FROM "CreditGrant" g WHERE g."accountId" = ${accountId}::uuid AND (g."grantKey" = ${baseKey} OR g."grantKey" LIKE ${baseKey + ":r%"})) AS grants,
           (SELECT COALESCE(SUM(g.remaining), 0) FROM "CreditGrant" g WHERE g."accountId" = ${accountId}::uuid AND (g."grantKey" = ${baseKey} OR g."grantKey" LIKE ${baseKey + ":r%"}) AND g."validTo" > ${now}) AS remaining,
           (SELECT COALESCE(-SUM(l.delta), 0) FROM "LedgerEntry" l JOIN "CreditGrant" g ON g.id = l."grantId"
             WHERE g."accountId" = ${accountId}::uuid AND (g."grantKey" = ${baseKey} OR g."grantKey" LIKE ${baseKey + ":r%"}) AND l.kind IN ('RESERVE','RELEASE')) AS consumed`;
  const grants = Number(row?.grants ?? 0), consumed = Number(row?.consumed ?? 0), activeRemaining = Number(row?.remaining ?? 0);
  const toRestore = grants === 0 ? amount : Math.max(0, amount - consumed - activeRemaining);
  return { baseKey, grants, consumed, activeRemaining, toRestore, amount };
}

type Bucket = { unit: "TOTAL" | "PREMIUM"; source: "PLAN_PERIOD" | "SUBSCRIPTION_PERIOD"; baseKey: string; amount: number; validFrom: Date; validTo: Date; reason: string };

/** Creates the base grant, or tops up the unconsumed part with "<base>:r<n>". Takes the account lock before any write. */
async function ensureBuckets(tx: Tx, accountId: string, buckets: Bucket[], now: Date): Promise<number> {
  const due = [];
  for (const b of buckets) if ((await bucketState(tx, accountId, b.baseKey, b.amount, now)).toRestore > 0) due.push(b);
  if (!due.length) return 0;
  await lockAccount(tx, accountId);
  let created = 0;
  for (const b of due) {
    const s = await bucketState(tx, accountId, b.baseKey, b.amount, now); // recompute under the lock
    if (s.toRestore === 0) continue;
    const ok = s.grants === 0
      ? await insertGrant(tx, accountId, { unit: b.unit, source: b.source, grantKey: b.baseKey, amount: b.amount, validFrom: b.validFrom, validTo: b.validTo, reason: b.reason })
      : await insertGrant(tx, accountId, { unit: b.unit, source: b.source, grantKey: `${b.baseKey}:r${s.grants}`, amount: s.toRestore, validFrom: now < b.validFrom ? b.validFrom : now, validTo: b.validTo, reason: "allowance restored (unconsumed part of this period)" });
    if (ok) created++;
  }
  return created;
}

/** The Free TOTAL bucket for the account period containing `now` (original anniversary anchor, never reset). */
export async function freeBucket(tx: Tx, account: AccountRef, now: Date): Promise<Bucket & { period: Period }> {
  const ent = await loadEntitlements(tx, "free");
  const period = periodFor(account.periodAnchor, now, ent.periodMonths);
  const baseKey = `period:free:${period.start.toISOString()}:TOTAL`;
  return { unit: "TOTAL", source: "PLAN_PERIOD", baseKey, amount: ent.sendsTotal, validFrom: period.start, validTo: period.end, reason: baseKey, period };
}

export type Carry = { total: number; premium: number };

/** P3-3 / P3-4: membership usage carried into ONE target period by applied subscription changes (deducted once from it). */
export async function carryFor(tx: Tx, subscriptionId: string, periodStart: Date): Promise<Carry> {
  const [row] = await tx.$queryRaw<{ total: bigint; premium: bigint }[]>`
    SELECT COALESCE(SUM("carryTotal"), 0) AS total, COALESCE(SUM("carryPremium"), 0) AS premium FROM "SubscriptionChange"
     WHERE "subscriptionId" = ${subscriptionId}::uuid AND status = 'APPLIED' AND "carryPeriodStart" = ${periodStart}`;
  return { total: Number(row?.total ?? 0), premium: Number(row?.premium ?? 0) };
}

/** Planned grants for the period containing `at`, with the applicable carry deducted (never below zero). */
export async function plannedWithCarry(tx: Tx, m: Extract<Membership, { source: "SUBSCRIPTION" }>, at: Date): Promise<PlannedGrant[]> {
  const planned = plannedSubscriptionGrants(m, at);
  if (!planned.length) return planned;
  const c = await carryFor(tx, m.subscriptionId, planned[0].validFrom);
  return planned.map((g) => ({ ...g, amount: Math.max(0, g.amount - (g.unit === "TOTAL" ? c.total : c.premium)) }));
}

/**
 * Takes out of the balance every still-spendable subscription grant that no longer belongs to the account's CURRENT allowance
 * buckets (another plan, an old period replaced by an interval change, another subscription). Compensating EXPIRE entries only.
 * Only grants whose validity has started are touched: a grant for a later period is not spendable now and is never pre-expired.
 */
async function expireNonCurrentSubscriptionGrants(tx: Tx, accountId: string, now: Date, keepBases: string[], reason: string): Promise<number> {
  return tx.$executeRaw`
    WITH due AS (SELECT id, remaining FROM "CreditGrant"
                  WHERE "accountId" = ${accountId}::uuid AND source = 'SUBSCRIPTION_PERIOD' AND remaining > 0 AND "validTo" > ${now} AND "validFrom" <= ${now}
                    AND NOT (regexp_replace("grantKey", ':r[0-9]+$', '') = ANY(${keepBases}::text[])) FOR UPDATE),
    upd AS (UPDATE "CreditGrant" g SET remaining = 0 FROM due WHERE g.id = due.id RETURNING g.id AS id, due.remaining AS gone)
    INSERT INTO "LedgerEntry" ("accountId","grantId",kind,delta,reason) SELECT ${accountId}::uuid, id, 'EXPIRE', -gone, ${reason} FROM upd`;
}

/** Membership usage (RESERVE − RELEASE; EXPIRE is not usage) in the given allowance buckets. Pass redemptions never count. */
export async function bucketsUsage(tx: Tx, accountId: string, buckets: PlannedGrant[], now: Date): Promise<Carry> {
  let total = 0, premium = 0;
  for (const b of buckets) {
    const s = await bucketState(tx, accountId, b.grantKey, b.amount, now);
    if (b.unit === "TOTAL") total += s.consumed; else premium += s.consumed;
  }
  return { total, premium };
}

/** Free sends consumed in the account's Free period (original anniversary) containing `at` (P3-3 activation carry). */
export async function freeUsageAt(tx: Tx, accountId: string, at: Date, now: Date): Promise<number> {
  const [acc] = await tx.$queryRaw<{ periodAnchor: Date }[]>`SELECT "periodAnchor" FROM "CreditAccount" WHERE id = ${accountId}::uuid`;
  const ent = await loadEntitlements(tx, "free");
  const period = periodFor(acc.periodAnchor, at, ent.periodMonths);
  return (await bucketState(tx, accountId, `period:free:${period.start.toISOString()}:TOTAL`, ent.sendsTotal, now)).consumed;
}

export type AllocationResult = { membership: Membership; period: AllowancePeriod | Period; created: number };

/**
 * Ensures the recurring allowance of the account's effective membership exists for the period containing `now`. Safe to call on
 * every request (idempotent, concurrency-safe). Called by the engine before every reservation; never called by the read-only
 * resolver.
 */
export async function ensureAllowances(tx: Tx, account: AccountRef, now: Date): Promise<AllocationResult> {
  const membership = await resolveMembership(tx, account, now);
  if (membership.source === "SUBSCRIPTION") {
    await expireOtherMembershipGrants(tx, account.id, now, "PLAN_PERIOD", "paid membership active");
    const planned = await plannedWithCarry(tx, membership, now);
    const graceLast = membership.state === "GRACE" && membership.graceEndsAt && now >= membership.paidThrough
      ? await plannedWithCarry(tx, membership, new Date(membership.paidThrough.getTime() - 1)) : [];
    await expireNonCurrentSubscriptionGrants(tx, account.id, now, [...planned, ...graceLast].map((g) => g.grantKey), "not part of the current membership allowance");
    let created = await ensureBuckets(tx, account.id, planned.map((g) => ({ unit: g.unit, source: "SUBSCRIPTION_PERIOD" as const, baseKey: g.grantKey, amount: g.amount, validFrom: g.validFrom, validTo: g.validTo, reason: `${g.rule} ${g.validFrom.toISOString().slice(0, 10)}` })), now);
    // Grace (approved Option A): the UNUSED part of the last PAID period stays spendable until the fixed grace deadline. It is the
    // same bucket (no duplicated balance): a reconciliation grant "<last period key>:r<n>" for exactly the unconsumed amount, valid
    // until graceEndsAt. Nothing is granted for the unpaid period itself.
    if (graceLast.length) {
      const last = graceLast;
      created += await ensureBuckets(tx, account.id, last.map((g) => ({ unit: g.unit, source: "SUBSCRIPTION_PERIOD" as const, baseKey: g.grantKey, amount: g.amount, validFrom: g.validFrom, validTo: membership.graceEndsAt!, reason: "grace: unused allowance of the last paid period" })), now);
    }
    return { membership, period: subscriptionPeriod(membership, now), created };
  }
  await expireOtherMembershipGrants(tx, account.id, now, "SUBSCRIPTION_PERIOD", "paid membership not active");
  const created = membership.planKey === "free" ? await ensureBuckets(tx, account.id, [await freeBucket(tx, account, now)], now) : 0;
  return { membership, period: periodFor(account.periodAnchor, now, 1), created };
}
