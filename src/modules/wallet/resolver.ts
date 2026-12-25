import "server-only";
import { Prisma } from "@/generated/prisma/client";
import { PLAN_ENTITLEMENTS } from "@/modules/billing/catalogue";
import { bucketState, freeBucket, plannedSubscriptionGrants, plannedWithCarry, resolveMembership, subscriptionPeriod, type Membership } from "./allowances";
import { intentRefFor } from "./engine";
import { complimentaryState } from "./complimentary";
import { loadEntitlements } from "./entitlements";
import { lifecycleSnapshot, type LifecycleSnapshot } from "@/modules/billing/lifecycle";
import { openChangeView, type ChangeView } from "@/modules/billing/switching";
import { periodFor } from "./periods";

type Reader = Prisma.TransactionClient;

/**
 * Central, READ-ONLY entitlement resolver (Stripe Phase 3B). It never writes: no grant is created, no reservation, no expiry.
 * Allowances that are due but not yet allocated are reported as projected (`allocation.allocated = false`) with the amounts the
 * allocator WOULD grant. Separation of responsibilities:
 *   inspection  → resolveEntitlements (this file)
 *   allocation  → ensureAllowances / ensurePeriodGrants (allowances.ts, engine.ts)
 *   consumption → reserveCredits / settleReservation (engine.ts)
 * Period boundaries are [start, end) UTC instants (see allowances.ts).
 */

export type PremiumVia = "COMPLIMENTARY" | "EARMARKED_PASS" | "UNLIMITED" | "ALLOWANCE" | "PASS";
export type RejectionReason = "NO_REGULAR_ALLOWANCE" | "NO_PREMIUM_ENTITLEMENT";

export type EntitlementSnapshot = {
  asOf: string;
  membership: {
    plan: string;
    name: string;
    source: Membership["source"];
    interval: "MONTH" | "YEAR" | null;
    /** FREE for the Free plan; ACCOUNT_PLAN for a legacy internally assigned plan; ACTIVE/GRACE for a live paid subscription. */
    state: "FREE" | "ACCOUNT_PLAN" | "ACTIVE" | "GRACE";
    subscriptionId: string | null;
    /** Paid membership benefits currently apply. */
    paid: boolean;
  };
  period: { kind: "MONTH" | "SUBSCRIPTION_YEAR"; start: string; end: string; boundaries: "[start, end) UTC"; anchor: string; monthInYear: number | null; covered: boolean };
  allocation: { allocated: boolean; totalPerPeriod: number | null; premiumPerPeriod: number | null };
  regular: { remaining: number | null };
  premiumAllowance: { remaining: number | null };
  welcome: { available: number };
  passes: { general: number; earmarked: number; earmarkedForThisCard: number; refundPending: number };
  /** Complimentary monthly allowance of a named account (complimentary.ts); null for everyone else. Used before anything below. */
  complimentary: { perPeriod: number; remaining: number; includesHoloWish: boolean; start: string; end: string } | null;
  unlimited: { active: boolean; usageThisPeriod: number };
  reserved: { held: number; heldPremium: number };
  sends: {
    regular: { allowed: boolean; available: number | null; reason: RejectionReason | null };
    premium: { allowed: boolean; available: number | null; via: PremiumVia | null; reason: RejectionReason | null };
    /**
     * HW7: a premium send under the PAID_PREMIUM policy (HoloWish). Same order as the engine, except that only premium credit of a live
     * paid membership counts toward the allowance: the welcome gift and internally assigned (unpaid) plan credit never do.
     */
    paidPremium: { allowed: boolean; available: number | null; via: PremiumVia | null; reason: RejectionReason | null };
  };
  /** Mawica subscription lifecycle at `now` (time rules applied at read time; independent of Stripe's status mirror). */
  lifecycle: LifecycleSnapshot;
  /** ALL scheduled deliveries pause while a paid membership is suspended. Exposed here; enforced by the delivery worker in Phase 3E. */
  scheduledDelivery: LifecycleSnapshot["scheduledDelivery"];
  /** Phase 3D: the open plan/interval change (awaiting verified settlement or scheduled for the renewal), if any. */
  pendingChange: ChangeView | null;
};

const sumBig = (v: bigint | null | undefined) => Number(v ?? 0);

/**
 * @param intentKey the Idempotency-Key of a specific card being sent, to check for a pass bought for that card (optional).
 */
export async function resolveEntitlements(tx: Reader, accountId: string, now: Date, opts: { intentKey?: string } = {}): Promise<EntitlementSnapshot> {
  const account = await tx.creditAccount.findUniqueOrThrow({ where: { id: accountId }, select: { id: true, planKey: true, periodAnchor: true } });
  const m = await resolveMembership(tx, account, now);

  let period: EntitlementSnapshot["period"];
  let regular = 0, premium = 0, allocated = true, totalPerPeriod: number | null, premiumPerPeriod: number | null, unlimited = false;
  const activeSum = async (where: Prisma.Sql) => {
    const rows = await tx.$queryRaw<{ unit: string; n: bigint }[]>`
      SELECT unit::text AS unit, COALESCE(SUM(remaining), 0) AS n FROM "CreditGrant"
       WHERE "accountId" = ${accountId}::uuid AND "validFrom" <= ${now} AND "validTo" > ${now} AND ${where} GROUP BY unit`;
    return { total: sumBig(rows.find((r) => r.unit === "TOTAL")?.n), premium: sumBig(rows.find((r) => r.unit === "PREMIUM")?.n) };
  };

  if (m.source === "SUBSCRIPTION") {
    const p = subscriptionPeriod(m, now);
    period = { kind: p.kind, start: p.start.toISOString(), end: p.end.toISOString(), boundaries: "[start, end) UTC", anchor: m.anchor.toISOString(), monthInYear: p.monthInYear, covered: p.covered };
    unlimited = m.planKey === "unlimited";
    if (unlimited) {
      totalPerPeriod = null; premiumPerPeriod = null;
    } else {
      const nominal = plannedSubscriptionGrants(m, now);
      totalPerPeriod = nominal.find((g) => g.unit === "TOTAL")?.amount ?? 0;
      premiumPerPeriod = nominal.find((g) => g.unit === "PREMIUM")?.amount ?? 0;
      const planned = await plannedWithCarry(tx, m, now); // P3-3 / P3-4: usage carried from the replaced plan or period is deducted
      const s = await activeSum(Prisma.sql`source = 'SUBSCRIPTION_PERIOD' AND "grantKey" LIKE ${`sub:${m.subscriptionId}:%`}`);
      regular = s.total; premium = s.premium;
      for (const g of planned) { // projected (what the allocator would add now), never written here
        const b = await bucketState(tx, accountId, g.grantKey, g.amount, now);
        if (b.toRestore > 0 && g.validFrom <= now && g.validTo > now) { allocated = false; if (g.unit === "TOTAL") regular += b.toRestore; else premium += b.toRestore; }
      }
      if (m.state === "GRACE" && m.graceEndsAt && now >= m.paidThrough) { // grace carry-over of the last paid period (projected if not yet written)
        for (const g of await plannedWithCarry(tx, m, new Date(m.paidThrough.getTime() - 1))) {
          const b = await bucketState(tx, accountId, g.grantKey, g.amount, now);
          if (b.toRestore > 0) { allocated = false; if (g.unit === "TOTAL") regular += b.toRestore; else premium += b.toRestore; }
        }
      }
    }
  } else {
    const ent = await loadEntitlements(tx, account.planKey);
    const p = periodFor(account.periodAnchor, now, ent.periodMonths);
    period = { kind: "MONTH", start: p.start.toISOString(), end: p.end.toISOString(), boundaries: "[start, end) UTC", anchor: account.periodAnchor.toISOString(), monthInYear: null, covered: true };
    totalPerPeriod = ent.sendsTotal; premiumPerPeriod = ent.sendsPremium;
    const s = await activeSum(Prisma.sql`source = 'PLAN_PERIOD' AND "grantKey" LIKE ${`period:${account.planKey}:${p.start.toISOString()}:%`}`);
    regular = s.total; premium = s.premium;
    if (account.planKey === "free") {
      const fb = await freeBucket(tx, account, now);
      const f = await bucketState(tx, accountId, fb.baseKey, fb.amount, now);
      if (f.toRestore > 0) { allocated = false; regular += f.toRestore; }
    } else {
      const keys = [`period:${account.planKey}:${p.start.toISOString()}:TOTAL`, ...(ent.sendsPremium > 0 ? [`period:${account.planKey}:${p.start.toISOString()}:PREMIUM`] : [])];
      const have = await tx.creditGrant.count({ where: { accountId, grantKey: { in: keys } } });
      if (have < keys.length) { allocated = false; regular = Math.max(regular, ent.sendsTotal); premium = Math.max(premium, ent.sendsPremium); }
    }
  }

  const [welcomeRow] = await tx.$queryRaw<{ n: bigint }[]>`
    SELECT COALESCE(SUM(remaining), 0) AS n FROM "CreditGrant" WHERE "accountId" = ${accountId}::uuid AND unit = 'PREMIUM' AND source = 'WELCOME' AND "validFrom" <= ${now}`;
  const welcome = sumBig(welcomeRow?.n);
  const intentRef = opts.intentKey ? intentRefFor(accountId, opts.intentKey) : null;
  const [passRow] = await tx.$queryRaw<{ general: bigint; earmarked: bigint; mine: bigint; refunding: bigint }[]>`
    SELECT COUNT(*) FILTER (WHERE status = 'AVAILABLE' AND ("intentRef" IS NULL OR "intentExpiresAt" <= ${now})) AS general,
           COUNT(*) FILTER (WHERE status = 'AVAILABLE' AND "intentRef" IS NOT NULL AND "intentExpiresAt" > ${now}) AS earmarked,
           COUNT(*) FILTER (WHERE status = 'AVAILABLE' AND "intentRef" = ${intentRef} AND "intentExpiresAt" > ${now}) AS mine,
           COUNT(*) FILTER (WHERE status = 'REFUND_PENDING') AS refunding
      FROM "PremiumPass" WHERE "accountId" = ${accountId}::uuid`;
  const passes = { general: sumBig(passRow?.general), earmarked: sumBig(passRow?.earmarked), earmarkedForThisCard: sumBig(passRow?.mine), refundPending: sumBig(passRow?.refunding) };
  const [heldRow] = await tx.$queryRaw<{ held: bigint; premium: bigint }[]>`
    SELECT COUNT(*) AS held, COUNT(*) FILTER (WHERE premium) AS premium FROM "CreditReservation" WHERE "accountId" = ${accountId}::uuid AND status = 'HELD'`;
  const [usageRow] = await tx.$queryRaw<{ n: bigint }[]>`
    SELECT COUNT(*) AS n FROM "CreditReservation" WHERE "accountId" = ${accountId}::uuid AND unlimited AND status <> 'RELEASED'
       AND "createdAt" >= ${new Date(period.start)} AND "createdAt" < ${new Date(period.end)}`;

  // Premium order mirrors engine.spendPremium (approved Phase 3A order) and the Unlimited rule.
  const comp = await complimentaryState(tx, account, now);
  const compAny = comp?.remaining ?? 0, compHolo = comp?.includesHoloWish ? comp.remaining : 0;
  const allowancePremium = Math.min(regular, premium + welcome);
  let via: PremiumVia | null = null;
  if (compAny > 0) via = "COMPLIMENTARY";
  else if (passes.earmarkedForThisCard > 0) via = "EARMARKED_PASS";
  else if (unlimited) via = "UNLIMITED";
  else if (allowancePremium > 0) via = "ALLOWANCE";
  else if (passes.general > 0) via = "PASS";
  const premiumAvailable = unlimited ? null : compAny + allowancePremium + passes.general + passes.earmarkedForThisCard;

  const paid = m.source === "SUBSCRIPTION";
  // HW7 PAID_PREMIUM: only premium credit of a live paid subscription (resolveMembership already applies the verified-subscription rules).
  const paidAllowance = paid ? Math.min(regular, premium) : 0;
  let paidVia: PremiumVia | null = null;
  if (compHolo > 0) paidVia = "COMPLIMENTARY";
  else if (passes.earmarkedForThisCard > 0) paidVia = "EARMARKED_PASS";
  else if (unlimited) paidVia = "UNLIMITED";
  else if (paidAllowance > 0) paidVia = "ALLOWANCE";
  else if (passes.general > 0) paidVia = "PASS";
  const paidAvailable = unlimited ? null : compHolo + paidAllowance + passes.general + passes.earmarkedForThisCard;
  const lifecycle = await lifecycleSnapshot(tx, accountId, now);
  const planName = paid ? PLAN_ENTITLEMENTS[m.planKey].name : (await loadEntitlements(tx, account.planKey)).name;
  return {
    asOf: now.toISOString(),
    membership: {
      plan: m.planKey, name: planName, source: m.source, interval: paid ? m.interval : null,
      state: paid ? m.state : account.planKey === "free" ? "FREE" : "ACCOUNT_PLAN",
      subscriptionId: paid ? m.subscriptionId : null, paid,
    },
    period,
    allocation: { allocated, totalPerPeriod, premiumPerPeriod },
    regular: { remaining: unlimited ? null : regular },
    premiumAllowance: { remaining: unlimited ? null : premium },
    welcome: { available: welcome },
    passes,
    complimentary: comp && { perPeriod: comp.monthlyCards, remaining: comp.remaining, includesHoloWish: comp.includesHoloWish, start: comp.period.start.toISOString(), end: comp.period.end.toISOString() },
    unlimited: { active: unlimited, usageThisPeriod: sumBig(usageRow?.n) },
    reserved: { held: sumBig(heldRow?.held), heldPremium: sumBig(heldRow?.premium) },
    sends: {
      regular: unlimited ? { allowed: true, available: null, reason: null } : { allowed: compAny + regular > 0, available: compAny + regular, reason: compAny + regular > 0 ? null : "NO_REGULAR_ALLOWANCE" },
      premium: { allowed: via !== null, available: premiumAvailable, via, reason: via ? null : regular > 0 || passes.general > 0 ? "NO_PREMIUM_ENTITLEMENT" : "NO_REGULAR_ALLOWANCE" },
      paidPremium: { allowed: paidVia !== null, available: paidAvailable, via: paidVia, reason: paidVia ? null : regular > 0 || passes.general > 0 ? "NO_PREMIUM_ENTITLEMENT" : "NO_REGULAR_ALLOWANCE" },
    },
    lifecycle,
    scheduledDelivery: lifecycle.scheduledDelivery,
    pendingChange: lifecycle.subscriptionId ? await openChangeView(tx, lifecycle.subscriptionId) : null,
  };
}
