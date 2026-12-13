import "server-only";
import { db } from "@/lib/db";
import { bucketsUsage, freeUsageAt, plannedSubscriptionGrants, subscriptionPeriod, type Membership } from "@/modules/wallet/allowances";
import { audit, lifecycleStateOf, lockSubscription, type SubRow, type Tx } from "./lifecycle-core";
import { AccountClosedError, assertWalletOpen } from "@/modules/wallet/engine";
import { modeMatches } from "@/modules/billing/mode";

/**
 * Subscription switching (Stripe Phase 3D) on the ONE subscription record. Every change has a durable identity (SubscriptionChange)
 * and lifecycle: REQUESTED → AWAITING_SETTLEMENT | SCHEDULED → APPLIED | FAILED | CANCELLED | SUPERSEDED.
 *
 * Approved rules:
 *  - P3-3: an upgrade gets the new tier's allowance MINUS membership usage already consumed in the same entitlement period
 *    (passes and the welcome gift are never counted). Free → paid: Free sends used in the Free period containing the activation
 *    are deducted once from the first paid period (6 used → 44).
 *  - P3-4: monthly → annual is applied only after verified settlement and resets the billing anchor to the VERIFIED new period start;
 *    usage of the replaced monthly period is deducted from the first annual month. Annual → monthly takes effect at the end of the
 *    paid annual term. Same-interval upgrades keep the anchor; same-interval downgrades wait for the renewal.
 *  - Switching is refused while the subscription is pending, in grace, suspended, awaiting a verified renewal (P3-12) or already
 *    scheduled to cancel; an open change can always be cancelled (except a confirmed cancellation, which needs the provider).
 *  - P3-5: Corporate switching is deferred to Phase 5 (database CHECK + refusal here).
 * A request alone never changes the plan, the anchor or any allowance: only a verified billing fact does (lifecycle.ts). No Stripe
 * API is called; proration amounts come only from verified facts (integer minor units, AUD).
 */

export type SwitchTarget = { plan: "plus" | "unlimited" | "free"; interval?: "MONTH" | "YEAR" };
type ChangeKind = "UPGRADE" | "DOWNGRADE" | "INTERVAL_CHANGE" | "TO_FREE";
type Interval = "MONTH" | "YEAR";
export type ChangeView = {
  id: string; kind: ChangeKind | "ACTIVATION"; status: string; fromPlan: string; fromInterval: Interval; toPlan: string; toInterval: Interval;
  effectiveMode: "IMMEDIATE" | "AT_RENEWAL"; effectiveAt: string | null; carryTotal: number; carryPremium: number;
};

export class SwitchRejectedError extends Error {
  constructor(public readonly code: "NOT_FOUND" | "OWNERSHIP" | "LIVE_MODE" | "NOT_ALLOWED_IN_STATE" | "UNSUPPORTED" | "NO_CHANGE" | "KEY_REUSED" | "MALFORMED", message: string) { super(message); }
}

const OPEN = ["REQUESTED", "AWAITING_SETTLEMENT", "SCHEDULED"];
const TIER: Record<string, number> = { plus: 1, unlimited: 2 };
const code = (plan: string, interval: Interval) => `${plan}_${interval === "MONTH" ? "month" : "year"}`;

type ChangeRow = {
  id: string; subscriptionId: string; accountId: string; kind: ChangeView["kind"]; status: string; fromPlan: string; fromInterval: Interval;
  toPlan: string; toInterval: Interval; effectiveMode: "IMMEDIATE" | "AT_RENEWAL"; effectiveAt: Date | null; carryTotal: number; carryPremium: number;
};
const view = (c: ChangeRow): ChangeView => ({
  id: c.id, kind: c.kind, status: c.status, fromPlan: c.fromPlan, fromInterval: c.fromInterval, toPlan: c.toPlan, toInterval: c.toInterval,
  effectiveMode: c.effectiveMode, effectiveAt: c.effectiveAt?.toISOString() ?? null, carryTotal: c.carryTotal, carryPremium: c.carryPremium,
});
const COLS = `id::text, "subscriptionId"::text AS "subscriptionId", "accountId"::text AS "accountId", kind::text AS kind, status::text AS status,
  "fromPlan", "fromInterval"::text AS "fromInterval", "toPlan", "toInterval"::text AS "toInterval", "effectiveMode", "effectiveAt", "carryTotal", "carryPremium"`;

async function subPlan(tx: Tx, id: string): Promise<{ planKey: string; interval: Interval }> {
  const [r] = await tx.$queryRaw<{ planKey: string; interval: Interval }[]>`SELECT "planKey", interval::text AS interval FROM "BillingSubscription" WHERE id = ${id}::uuid`;
  return r;
}

async function openChange(tx: Tx, subscriptionId: string): Promise<ChangeRow | null> {
  const rows = await tx.$queryRawUnsafe<ChangeRow[]>(`SELECT ${COLS} FROM "SubscriptionChange" WHERE "subscriptionId" = $1::uuid AND status IN ('REQUESTED','AWAITING_SETTLEMENT','SCHEDULED') FOR UPDATE`, subscriptionId);
  return rows[0] ?? null;
}

async function changeById(tx: Tx, id: string): Promise<ChangeRow | null> {
  const rows = await tx.$queryRawUnsafe<ChangeRow[]>(`SELECT ${COLS} FROM "SubscriptionChange" WHERE id = $1::uuid FOR UPDATE`, id);
  return rows[0] ?? null;
}

async function setChangeStatus(tx: Tx, s: SubRow, c: ChangeRow, status: string, auditKind: string, occurredAt: Date, extra: { reason?: string; detail?: string } = {}): Promise<void> {
  await tx.$executeRaw`UPDATE "SubscriptionChange" SET status = ${status}::"SubscriptionChangeStatus", "failureReason" = COALESCE(${extra.reason ?? null}, "failureReason"),
    "appliedAt" = CASE WHEN ${status} = 'APPLIED' THEN ${occurredAt} ELSE "appliedAt" END, "updatedAt" = now() WHERE id = ${c.id}::uuid`;
  await audit(tx, s, { kind: auditKind, dedupeKey: `change:${c.id}:${status}`, from: c.status, to: status, occurredAt, detail: extra.detail ?? `${c.kind} ${c.fromPlan}/${c.fromInterval} → ${c.toPlan}/${c.toInterval}` });
  c.status = status;
}

function classify(from: { planKey: string; interval: Interval }, target: SwitchTarget): { kind: ChangeKind; mode: "IMMEDIATE" | "AT_RENEWAL"; toPlan: string; toInterval: Interval } {
  if (!(from.planKey in TIER) || !(target.plan === "free" || target.plan in TIER)) throw new SwitchRejectedError("UNSUPPORTED", "Corporate switching is deferred to Phase 5");
  if (target.plan === "free") return { kind: "TO_FREE", mode: "AT_RENEWAL", toPlan: "free", toInterval: from.interval };
  const toInterval = target.interval ?? from.interval;
  if (target.plan === from.planKey && toInterval === from.interval) throw new SwitchRejectedError("NO_CHANGE", "Already on this plan");
  if (target.plan !== from.planKey && toInterval !== from.interval) throw new SwitchRejectedError("UNSUPPORTED", "Change the tier and the billing interval in two steps");
  if (target.plan !== from.planKey) {
    return TIER[target.plan] > TIER[from.planKey]
      ? { kind: "UPGRADE", mode: "IMMEDIATE", toPlan: target.plan, toInterval }
      : { kind: "DOWNGRADE", mode: "AT_RENEWAL", toPlan: target.plan, toInterval };
  }
  return toInterval === "YEAR"
    ? { kind: "INTERVAL_CHANGE", mode: "IMMEDIATE", toPlan: target.plan, toInterval }
    : { kind: "INTERVAL_CHANGE", mode: "AT_RENEWAL", toPlan: target.plan, toInterval };
}

/**
 * Records a requested change for the caller's own subscription. Never changes the plan, anchor or allowances by itself.
 * Idempotent per requestKey; a different open change is SUPERSEDED (one open change per subscription, database-enforced).
 */
export async function requestSubscriptionChange(input: { accountId: string; subscriptionId: string; target: SwitchTarget; requestKey: string; now: Date }): Promise<ChangeView> {
  if (!/^[A-Za-z0-9_-]{8,80}$/.test(input.requestKey)) throw new SwitchRejectedError("MALFORMED", "Invalid request key");
  return db.$transaction(async (tx) => {
    const s = await lockSubscription(tx, { id: input.subscriptionId });
    if (!s) throw new SwitchRejectedError("NOT_FOUND", "No such subscription");
    if (s.accountId !== input.accountId) throw new SwitchRejectedError("OWNERSHIP", "Not this account's subscription");
    if (!modeMatches(s.livemode)) throw new SwitchRejectedError("LIVE_MODE", "Subscriptions from another billing mode are refused (P2B)");
    try { await assertWalletOpen(tx, s.accountId); } catch (e) { // Phase 3F: a closed account never switches (subscription → wallet order)
      if (e instanceof AccountClosedError) throw new SwitchRejectedError("NOT_ALLOWED_IN_STATE", "This account is closed");
      throw e;
    }
    const from = await subPlan(tx, s.id);
    const c = classify(from, input.target);
    const [existing] = await tx.$queryRawUnsafe<ChangeRow[]>(`SELECT ${COLS} FROM "SubscriptionChange" WHERE "subscriptionId" = $1::uuid AND "requestKey" = $2`, s.id, input.requestKey);
    if (existing) {
      if (existing.toPlan !== c.toPlan || existing.toInterval !== c.toInterval) throw new SwitchRejectedError("KEY_REUSED", "Request key reused for a different change");
      return view(existing);
    }
    const state = lifecycleStateOf(s, input.now);
    if (state !== "ACTIVE") throw new SwitchRejectedError("NOT_ALLOWED_IN_STATE", `Switching is not available while the subscription is ${state}`);
    const open = await openChange(tx, s.id);
    if (open && open.kind === c.kind && open.toPlan === c.toPlan && open.toInterval === c.toInterval) return view(open);
    if (open) await setChangeStatus(tx, s, open, "SUPERSEDED", "CHANGE_SUPERSEDED", input.now, { detail: "replaced by a newer request" });
    const effectiveAt = c.mode === "AT_RENEWAL" ? s.paidThrough : null;
    const [row] = await tx.$queryRawUnsafe<ChangeRow[]>(
      `INSERT INTO "SubscriptionChange" ("subscriptionId","accountId",kind,status,"requestKey","fromPlan","fromInterval","toPlan","toInterval","effectiveMode","effectiveAt","updatedAt")
       VALUES ($1::uuid, $2::uuid, $3::"SubscriptionChangeKind", 'REQUESTED', $4, $5, $6::"BillingInterval", $7, $8::"BillingInterval", $9, $10, now()) RETURNING ${COLS}`,
      s.id, s.accountId, c.kind, input.requestKey, from.planKey, from.interval, c.toPlan, c.toInterval, c.mode, effectiveAt);
    await audit(tx, s, { kind: "CHANGE_REQUESTED", dedupeKey: `change:${row.id}:REQUESTED`, to: "REQUESTED", occurredAt: input.now, detail: `${c.kind} ${from.planKey}/${from.interval} → ${c.toPlan}/${c.toInterval}` });
    if (c.mode === "IMMEDIATE" || c.kind === "TO_FREE") await setChangeStatus(tx, s, row, "AWAITING_SETTLEMENT", "CHANGE_REQUESTED", input.now, { detail: c.kind === "TO_FREE" ? "awaiting verified cancellation" : "awaiting verified settlement" });
    else await setChangeStatus(tx, s, row, "SCHEDULED", "CHANGE_SCHEDULED", input.now, { detail: `effective at ${effectiveAt?.toISOString()}` });
    return view(row);
  }, { timeout: 15_000, maxWait: 15_000 });
}

/** Cancels an open change of the caller's own subscription (allowed in any subscription state). Idempotent. */
export async function cancelSubscriptionChange(input: { accountId: string; changeId: string; now: Date }): Promise<ChangeView> {
  return db.$transaction(async (tx) => {
    const [ref] = await tx.$queryRaw<{ subscriptionId: string }[]>`SELECT "subscriptionId"::text AS "subscriptionId" FROM "SubscriptionChange" WHERE id = ${input.changeId}::uuid`;
    if (!ref) throw new SwitchRejectedError("NOT_FOUND", "No such change");
    const s = await lockSubscription(tx, { id: ref.subscriptionId });
    const c = await changeById(tx, input.changeId);
    if (!s || !c || c.accountId !== input.accountId) throw new SwitchRejectedError("NOT_FOUND", "No such change");
    if (!OPEN.includes(c.status)) return view(c);
    if (c.kind === "TO_FREE" && c.status === "SCHEDULED") throw new SwitchRejectedError("NOT_ALLOWED_IN_STATE", "A confirmed cancellation can only be revoked through the billing provider");
    await setChangeStatus(tx, s, c, "CANCELLED", "CHANGE_CANCELLED", input.now, { detail: "cancelled by the customer" });
    return view(c);
  }, { timeout: 15_000, maxWait: 15_000 });
}

// ------------------------------------------------------------------ hooks called by lifecycle.ts inside its fact transaction

const membershipOf = (s: SubRow, plan: { planKey: string; interval: Interval }): Extract<Membership, { source: "SUBSCRIPTION" }> => ({
  source: "SUBSCRIPTION", planKey: plan.planKey as "plus" | "unlimited", interval: plan.interval, subscriptionId: s.id, anchor: s.billingAnchor!, paidThrough: s.paidThrough!, state: "ACTIVE",
});

/** P3-3 Free → paid: records the activation with the Free usage of the Free period containing the verified start. Corporate: P3-5. */
export async function recordActivation(tx: Tx, s: SubRow, coveredFrom: Date, occurredAt: Date, now: Date): Promise<void> {
  const plan = await subPlan(tx, s.id);
  if (!(plan.planKey in TIER)) return; // Corporate activation is unchanged (Phase 5)
  const usage = await freeUsageAt(tx, s.accountId, coveredFrom, now);
  const n = await tx.$executeRawUnsafe(
    `INSERT INTO "SubscriptionChange" ("subscriptionId","accountId",kind,status,"requestKey","fromPlan","fromInterval","toPlan","toInterval","effectiveMode","carryTotal","carryPremium","carryPeriodStart","appliedAt","updatedAt")
     VALUES ($1::uuid, $2::uuid, 'ACTIVATION', 'APPLIED', 'activation', 'free', $3::"BillingInterval", $4, $3::"BillingInterval", 'IMMEDIATE', $5, 0, $6, $7, now())
     ON CONFLICT ("subscriptionId","requestKey") DO NOTHING`,
    s.id, s.accountId, plan.interval, plan.planKey, usage, coveredFrom, occurredAt);
  if (n === 1) await audit(tx, s, { kind: "CHANGE_APPLIED", dedupeKey: "change:activation", from: "free", to: plan.planKey, occurredAt, detail: `ACTIVATION from Free: ${usage} Free sends carried into the first paid period` });
}

export type SettlementFact = { factId: string; changeRef: string; invoiceRef: string; amountMinor: number; currency: string; coveredFrom: Date; coveredTo: Date; priceRef?: string; occurredAt: Date };
export type HookResult = { outcome: "APPLIED" | "STALE"; kinds: string[]; detail?: string };

/** Verified settlement of an IMMEDIATE change (upgrade, or monthly → annual). */
export async function settleChange(tx: Tx, s: SubRow, f: SettlementFact, now: Date): Promise<HookResult> {
  const c = await changeById(tx, f.changeRef);
  if (!c || c.subscriptionId !== s.id || c.accountId !== s.accountId) throw new SwitchRejectedError("OWNERSHIP", "Settlement does not belong to this subscription");
  if (c.status !== "AWAITING_SETTLEMENT" || c.effectiveMode !== "IMMEDIATE") return { outcome: "STALE", kinds: [], detail: `change is ${c.status}` };
  const settlementKind = f.amountMinor > 0 ? "CHARGE" : f.amountMinor < 0 ? "CREDIT" : "ZERO";
  await tx.$executeRaw`UPDATE "SubscriptionChange" SET "settlementFactId" = ${f.factId}, "settlementInvoiceRef" = ${f.invoiceRef}, "settlementKind" = ${settlementKind}::"SettlementKind",
    "settlementAmountMinor" = ${f.amountMinor}, "settlementCurrency" = ${f.currency}, "updatedAt" = now() WHERE id = ${c.id}::uuid`;
  if (lifecycleStateOf(s, now) !== "ACTIVE") {
    // Verified money arrived for a subscription that can no longer switch (e.g. suspended meanwhile): never activate the target;
    // the settlement is recorded for reconciliation / refund.
    await setChangeStatus(tx, s, c, "FAILED", "CHANGE_FAILED", f.occurredAt, { reason: "SUBSCRIPTION_NOT_ACTIVE", detail: "settled while not active: needs reconciliation" });
    return { outcome: "APPLIED", kinds: ["CHANGE_FAILED"] };
  }
  const plan = await subPlan(tx, s.id);
  const m = membershipOf(s, plan);
  const usage = await bucketsUsage(tx, s.accountId, plannedSubscriptionGrants(m, now), now);
  const anchorBefore = s.billingAnchor;
  if (c.kind === "UPGRADE") {
    const periodStart = subscriptionPeriod(m, now).start;
    await tx.$executeRaw`UPDATE "SubscriptionChange" SET "carryTotal" = ${usage.total}, "carryPremium" = ${usage.premium}, "carryPeriodStart" = ${periodStart},
      "anchorBefore" = ${anchorBefore}, "anchorAfter" = ${anchorBefore} WHERE id = ${c.id}::uuid`;
    await tx.billingSubscription.update({ where: { id: s.id }, data: { planKey: c.toPlan, catalogueCode: code(c.toPlan, c.toInterval), ...(f.priceRef ? { stripePriceId: f.priceRef } : {}), ...(s.paidThrough && f.coveredTo > s.paidThrough ? { paidThrough: f.coveredTo } : {}) } });
    if (s.paidThrough && f.coveredTo > s.paidThrough) s.paidThrough = f.coveredTo;
  } else {
    // Monthly → annual: the anchor becomes the VERIFIED new period start. The database permits this only for this declared change.
    await tx.$executeRaw`UPDATE "SubscriptionChange" SET "carryTotal" = ${usage.total}, "carryPremium" = ${usage.premium}, "carryPeriodStart" = ${f.coveredFrom},
      "anchorBefore" = ${anchorBefore}, "anchorAfter" = ${f.coveredFrom} WHERE id = ${c.id}::uuid`;
    await tx.$executeRaw`SELECT set_config('mawica.anchor_change', ${c.id}, true)`;
    await tx.billingSubscription.update({ where: { id: s.id }, data: { billingAnchor: f.coveredFrom, interval: c.toInterval, planKey: c.toPlan, catalogueCode: code(c.toPlan, c.toInterval), paidThrough: f.coveredTo, currentPeriodStart: f.coveredFrom, currentPeriodEnd: f.coveredTo, ...(f.priceRef ? { stripePriceId: f.priceRef } : {}) } });
    await tx.$executeRaw`SELECT set_config('mawica.anchor_change', '', true)`;
    s.billingAnchor = f.coveredFrom; s.paidThrough = f.coveredTo;
  }
  await setChangeStatus(tx, s, c, "APPLIED", "CHANGE_APPLIED", f.occurredAt, {
    detail: c.kind === "UPGRADE" ? `UPGRADE ${c.fromPlan}→${c.toPlan}; anchor kept; carry ${usage.total}/${usage.premium}` : `INTERVAL ${c.fromInterval}→${c.toInterval}; anchor ${anchorBefore?.toISOString()}→${f.coveredFrom.toISOString()}`,
  });
  return { outcome: "APPLIED", kinds: ["CHANGE_APPLIED"] };
}

/** Verified failed (or still pending) payment of an IMMEDIATE change: the target is never activated; the subscription is unaffected. */
export async function failChange(tx: Tx, s: SubRow, changeRef: string, occurredAt: Date): Promise<HookResult> {
  const c = await changeById(tx, changeRef);
  if (!c || c.subscriptionId !== s.id || c.accountId !== s.accountId) throw new SwitchRejectedError("OWNERSHIP", "Change does not belong to this subscription");
  if (c.status !== "AWAITING_SETTLEMENT") return { outcome: "STALE", kinds: [] };
  await setChangeStatus(tx, s, c, "FAILED", "CHANGE_FAILED", occurredAt, { reason: "PAYMENT_FAILED" });
  return { outcome: "APPLIED", kinds: ["CHANGE_FAILED"] };
}

/**
 * At a verified renewal (or recovery) whose coverage starts at/after a SCHEDULED change's boundary: apply the downgrade or the
 * annual → monthly switch to the new period (fresh period, no carry). Annual → monthly resets the anchor to the verified start.
 */
export async function applyScheduledAtRenewal(tx: Tx, s: SubRow, coveredFrom: Date, occurredAt: Date, priceRef?: string): Promise<string[]> {
  const c = await openChange(tx, s.id);
  if (!c || c.status !== "SCHEDULED" || (c.kind !== "DOWNGRADE" && c.kind !== "INTERVAL_CHANGE") || !c.effectiveAt || coveredFrom < c.effectiveAt) return [];
  const anchorBefore = s.billingAnchor;
  if (c.kind === "INTERVAL_CHANGE") {
    await tx.$executeRaw`UPDATE "SubscriptionChange" SET "anchorBefore" = ${anchorBefore}, "anchorAfter" = ${coveredFrom} WHERE id = ${c.id}::uuid`;
    await tx.$executeRaw`SELECT set_config('mawica.anchor_change', ${c.id}, true)`;
    await tx.billingSubscription.update({ where: { id: s.id }, data: { billingAnchor: coveredFrom, interval: c.toInterval, planKey: c.toPlan, catalogueCode: code(c.toPlan, c.toInterval), ...(priceRef ? { stripePriceId: priceRef } : {}) } });
    await tx.$executeRaw`SELECT set_config('mawica.anchor_change', '', true)`;
    s.billingAnchor = coveredFrom;
  } else {
    await tx.$executeRaw`UPDATE "SubscriptionChange" SET "anchorBefore" = ${anchorBefore}, "anchorAfter" = ${anchorBefore} WHERE id = ${c.id}::uuid`;
    await tx.billingSubscription.update({ where: { id: s.id }, data: { planKey: c.toPlan, catalogueCode: code(c.toPlan, c.toInterval), ...(priceRef ? { stripePriceId: priceRef } : {}) } });
  }
  await setChangeStatus(tx, s, c, "APPLIED", "CHANGE_APPLIED", occurredAt, {
    detail: c.kind === "INTERVAL_CHANGE" ? `INTERVAL ${c.fromInterval}→${c.toInterval} at renewal; anchor ${anchorBefore?.toISOString()}→${coveredFrom.toISOString()}` : `DOWNGRADE ${c.fromPlan}→${c.toPlan} at renewal`,
  });
  return ["CHANGE_APPLIED"];
}

/** A verified cancellation confirms a pending TO_FREE change; any other open change loses to the cancellation. */
export async function onCancellationScheduled(tx: Tx, s: SubRow, occurredAt: Date): Promise<void> {
  const c = await openChange(tx, s.id);
  if (!c) return;
  if (c.kind === "TO_FREE" && c.status === "AWAITING_SETTLEMENT") await setChangeStatus(tx, s, c, "SCHEDULED", "CHANGE_SCHEDULED", occurredAt, { detail: "cancellation confirmed by the provider" });
  else if (c.kind !== "TO_FREE") await setChangeStatus(tx, s, c, "SUPERSEDED", "CHANGE_SUPERSEDED", occurredAt, { detail: "superseded by a cancellation" });
}

export async function onCancellationRevoked(tx: Tx, s: SubRow, occurredAt: Date): Promise<void> {
  const c = await openChange(tx, s.id);
  if (c?.kind === "TO_FREE") await setChangeStatus(tx, s, c, "CANCELLED", "CHANGE_CANCELLED", occurredAt, { detail: "cancellation revoked" });
}

/** The subscription ended: a scheduled TO_FREE is applied (the customer is on Free); any other open change is cancelled. */
export async function onSubscriptionEnded(tx: Tx, s: SubRow, occurredAt: Date, endedReason: string): Promise<void> {
  const c = await openChange(tx, s.id);
  if (!c) return;
  // E2D: Stripe reports the end of a subscription whose cancellation it confirmed as BILLING_ENDED (status canceled); the customer's
  // confirmed move to Free has then happened, whichever path (local clock or provider fact) recorded the end first.
  const confirmedFree = c.kind === "TO_FREE" && (endedReason === "CANCELLED_AT_PERIOD_END" || (endedReason === "BILLING_ENDED" && c.status === "SCHEDULED"));
  if (confirmedFree) await setChangeStatus(tx, s, c, "APPLIED", "CHANGE_APPLIED", occurredAt, { detail: "paid term ended: Free" });
  else await setChangeStatus(tx, s, c, "CANCELLED", "CHANGE_CANCELLED", occurredAt, { detail: `subscription ended (${endedReason})` });
}

/**
 * E2D: a change Mawica could not send to Stripe for a day (every retry failed, and Stripe's state never showed it) is closed as
 * FAILED, so the customer can request again. Never used for a change Stripe confirmed (providerSubmittedAt set).
 */
export async function failUnsubmittedChange(changeId: string, now: Date): Promise<boolean> {
  return db.$transaction(async (tx) => {
    const [ref] = await tx.$queryRaw<{ subscriptionId: string }[]>`SELECT "subscriptionId"::text AS "subscriptionId" FROM "SubscriptionChange" WHERE id = ${changeId}::uuid`;
    if (!ref) return false;
    const s = await lockSubscription(tx, { id: ref.subscriptionId });
    const c = await changeById(tx, changeId);
    if (!s || !c || !OPEN.includes(c.status)) return false;
    const [p] = await tx.$queryRaw<{ submitted: boolean }[]>`SELECT "providerSubmittedAt" IS NOT NULL AS submitted FROM "SubscriptionChange" WHERE id = ${changeId}::uuid`;
    if (p.submitted) return false;
    await setChangeStatus(tx, s, c, "FAILED", "CHANGE_FAILED", now, { reason: "PROVIDER_UNAVAILABLE", detail: "could not be sent to the billing provider" });
    return true;
  }, { timeout: 15_000, maxWait: 15_000 });
}

/** Read-only: the subscription's open change (no lock). */
export async function openChangeView(tx: Tx, subscriptionId: string): Promise<ChangeView | null> {
  const rows = await tx.$queryRawUnsafe<ChangeRow[]>(`SELECT ${COLS} FROM "SubscriptionChange" WHERE "subscriptionId" = $1::uuid AND status IN ('REQUESTED','AWAITING_SETTLEMENT','SCHEDULED')`, subscriptionId);
  return rows[0] ? view(rows[0]) : null;
}

/** Read-only: the account's changes, newest first (for a future account page / admin). */
export async function listSubscriptionChanges(tx: Tx, accountId: string): Promise<ChangeView[]> {
  const rows = await tx.$queryRawUnsafe<ChangeRow[]>(`SELECT ${COLS} FROM "SubscriptionChange" WHERE "accountId" = $1::uuid ORDER BY "createdAt" DESC, id`, accountId);
  return rows.map(view);
}

/** Reconciliation (Phase 3D): overdue scheduled change; verified money for a change that was not applied; plan/interval ≠ latest applied change. */
export async function reconcileChanges(tx: Tx, subscriptionId: string, now: Date): Promise<("SCHEDULED_CHANGE_OVERDUE" | "SETTLED_CHANGE_NOT_APPLIED" | "CHANGE_PLAN_MISMATCH")[]> {
  const [ch] = await tx.$queryRaw<{ overdue: bigint; unapplied: bigint; mismatch: bigint }[]>`
    SELECT (SELECT COUNT(*) FROM "SubscriptionChange" c WHERE c."subscriptionId" = ${subscriptionId}::uuid AND c.status = 'SCHEDULED' AND c."effectiveAt" < ${new Date(now.getTime() - 48 * 3_600_000)}) AS overdue,
           (SELECT COUNT(*) FROM "SubscriptionChange" c WHERE c."subscriptionId" = ${subscriptionId}::uuid AND c.status <> 'APPLIED' AND c."settlementFactId" IS NOT NULL) AS unapplied,
           (SELECT COUNT(*) FROM (SELECT c."toPlan", c."toInterval" FROM "SubscriptionChange" c WHERE c."subscriptionId" = ${subscriptionId}::uuid AND c.status = 'APPLIED' AND c.kind <> 'TO_FREE'
              ORDER BY c."appliedAt" DESC, c."updatedAt" DESC LIMIT 1) last JOIN "BillingSubscription" b ON b.id = ${subscriptionId}::uuid
              WHERE b."planKey" <> last."toPlan" OR b.interval <> last."toInterval") AS mismatch`;
  const out: ("SCHEDULED_CHANGE_OVERDUE" | "SETTLED_CHANGE_NOT_APPLIED" | "CHANGE_PLAN_MISMATCH")[] = [];
  if (Number(ch.overdue) > 0) out.push("SCHEDULED_CHANGE_OVERDUE");
  if (Number(ch.unapplied) > 0) out.push("SETTLED_CHANGE_NOT_APPLIED");
  if (Number(ch.mismatch) > 0) out.push("CHANGE_PLAN_MISMATCH");
  return out;
}
