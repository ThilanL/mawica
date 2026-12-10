import "server-only";
import type { Prisma } from "@/generated/prisma/client";
import { reallocateAccount } from "@/modules/wallet/engine";
import { billingLivemode } from "@/modules/billing/mode";

/** Shared subscription-lifecycle primitives (Phase 3C/3D): row locking, audit, notification intents, state writes. */
export type Tx = Prisma.TransactionClient;

/**
 * Lifecycle presented to callers. Stored entitlementState is PENDING/ACTIVE/GRACE/SUSPENDED/ENDED; CANCEL_SCHEDULED and
 * RENEWAL_UNVERIFIED are DERIVED at read time (ACTIVE + cancelAtPeriodEnd; ACTIVE past paidThrough with no verified renewal outcome,
 * P3-12), so no second state field can contradict the stored one.
 */
export type LifecycleState = "PENDING" | "ACTIVE" | "CANCEL_SCHEDULED" | "RENEWAL_UNVERIFIED" | "GRACE" | "SUSPENDED" | "ENDED";

export type SubRow = {
  id: string; accountId: string; state: "PENDING" | "ACTIVE" | "GRACE" | "SUSPENDED" | "ENDED"; livemode: boolean;
  billingAnchor: Date | null; paidThrough: Date | null; graceStartedAt: Date | null; graceEndsAt: Date | null; graceInvoiceId: string | null;
  cancelAtPeriodEnd: boolean; lastStripeEventAt: Date | null;
};

export const isDate = (d: unknown): d is Date => d instanceof Date && !Number.isNaN(d.getTime());

export function lifecycleStateOf(s: Pick<SubRow, "state" | "cancelAtPeriodEnd" | "graceEndsAt" | "paidThrough">, now: Date): LifecycleState {
  if (s.state === "GRACE") return s.graceEndsAt && now >= s.graceEndsAt ? "SUSPENDED" : "GRACE";
  if (s.state === "ACTIVE" && s.cancelAtPeriodEnd) return s.paidThrough && now >= s.paidThrough ? "ENDED" : "CANCEL_SCHEDULED";
  if (s.state === "ACTIVE" && s.paidThrough && now >= s.paidThrough) return "RENEWAL_UNVERIFIED";
  return s.state;
}

export async function lockSubscription(tx: Tx, where: { ref?: string; id?: string }): Promise<SubRow | null> {
  const rows = where.ref
    ? await tx.$queryRaw<SubRow[]>`
        SELECT id::text, "accountId"::text AS "accountId", "entitlementState"::text AS state, livemode, "billingAnchor", "paidThrough",
               "graceStartedAt", "graceEndsAt", "graceInvoiceId", "cancelAtPeriodEnd", "lastStripeEventAt"
          FROM "BillingSubscription" WHERE "stripeSubscriptionId" = ${where.ref} FOR UPDATE`
    : await tx.$queryRaw<SubRow[]>`
        SELECT id::text, "accountId"::text AS "accountId", "entitlementState"::text AS state, livemode, "billingAnchor", "paidThrough",
               "graceStartedAt", "graceEndsAt", "graceInvoiceId", "cancelAtPeriodEnd", "lastStripeEventAt"
          FROM "BillingSubscription" WHERE id = ${where.id}::uuid FOR UPDATE`;
  return rows[0] ?? null;
}

export async function audit(tx: Tx, s: SubRow, e: { kind: string; dedupeKey: string; from?: string | null; to?: string | null; invoiceRef?: string | null; coveredFrom?: Date | null; coveredTo?: Date | null; occurredAt: Date; detail?: string }): Promise<boolean> {
  const n = await tx.$executeRaw`
    INSERT INTO "SubscriptionLifecycleEvent" ("subscriptionId","accountId",kind,"dedupeKey","fromState","toState","invoiceRef","coveredFrom","coveredTo","occurredAt",detail)
    VALUES (${s.id}::uuid, ${s.accountId}::uuid, ${e.kind}::"SubscriptionLifecycleKind", ${e.dedupeKey.slice(0, 200)}, ${e.from ?? null}, ${e.to ?? null}, ${e.invoiceRef ?? null},
            ${e.coveredFrom ?? null}, ${e.coveredTo ?? null}, ${e.occurredAt}, ${e.detail?.slice(0, 120) ?? null})
    ON CONFLICT ("subscriptionId","dedupeKey",kind) DO NOTHING`;
  return n === 1;
}

export async function intent(tx: Tx, accountId: string, kind: string, dedupeKey: string, subjectRef: string): Promise<void> {
  await tx.$executeRaw`
    INSERT INTO "NotificationIntent" ("accountId", kind, "dedupeKey", "subjectRef") VALUES (${accountId}::uuid, ${kind}::"NotificationIntentKind", ${dedupeKey.slice(0, 200)}, ${subjectRef.slice(0, 255)})
    ON CONFLICT ("dedupeKey") DO NOTHING`;
}

export async function reallocate(tx: Tx, accountId: string, now: Date): Promise<void> {
  const [w] = await tx.$queryRaw<{ closedAt: Date | null }[]>`SELECT "closedAt" FROM "CreditAccount" WHERE id = ${accountId}::uuid`;
  if (w?.closedAt) return; // Phase 3F: a closed wallet never receives new allowances
  await reallocateAccount(tx, accountId, now);
}

/** Takes the grace carry-over (unused last-period allowance, valid until the old deadline) out of the balance once grace is over. */
export async function endGraceCarryOver(tx: Tx, s: SubRow, now: Date, reason: string): Promise<void> {
  if (!s.graceEndsAt) return;
  await tx.$executeRaw`
    WITH due AS (SELECT id, remaining FROM "CreditGrant" WHERE "accountId" = ${s.accountId}::uuid AND source = 'SUBSCRIPTION_PERIOD'
                  AND "grantKey" LIKE ${`sub:${s.id}:%`} AND "validTo" = ${s.graceEndsAt} AND remaining > 0 AND "validTo" > ${now} FOR UPDATE),
    upd AS (UPDATE "CreditGrant" g SET remaining = 0 FROM due WHERE g.id = due.id RETURNING g.id AS id, due.remaining AS gone)
    INSERT INTO "LedgerEntry" ("accountId","grantId",kind,delta,reason) SELECT ${s.accountId}::uuid, id, 'EXPIRE', -gone, ${reason} FROM upd`;
}

export async function setState(tx: Tx, s: SubRow, data: Record<string, unknown>): Promise<void> {
  const d = { state: s.state, paidThrough: s.paidThrough, billingAnchor: s.billingAnchor, graceStartedAt: s.graceStartedAt, graceEndsAt: s.graceEndsAt, graceInvoiceId: s.graceInvoiceId, cancelAtPeriodEnd: s.cancelAtPeriodEnd, lastStripeEventAt: s.lastStripeEventAt, ...data } as SubRow & { currentPeriodStart?: Date; currentPeriodEnd?: Date; endedReason?: string | null; endedAt?: Date | null; stripeStatus?: string };
  await tx.billingSubscription.update({
    where: { id: s.id },
    data: {
      entitlementState: d.state, paidThrough: d.paidThrough, billingAnchor: d.billingAnchor, graceStartedAt: d.graceStartedAt, graceEndsAt: d.graceEndsAt,
      graceInvoiceId: d.graceInvoiceId, cancelAtPeriodEnd: d.cancelAtPeriodEnd, lastStripeEventAt: d.lastStripeEventAt,
      ...(d.currentPeriodStart ? { currentPeriodStart: d.currentPeriodStart, currentPeriodEnd: d.currentPeriodEnd } : {}),
      ...(d.endedReason !== undefined ? { endedReason: d.endedReason, endedAt: d.endedAt } : {}),
      ...(d.stripeStatus ? { stripeStatus: d.stripeStatus } : {}),
    },
  });
  Object.assign(s, d);
}

/**
 * Phase 3E scheduled-delivery gate for one account at `now` (time rules applied here, so no background sweep is needed):
 *   SUSPENDED (incl. grace past its fixed deadline)      → BLOCKED_SUSPENDED
 *   RENEWAL_UNVERIFIED (ACTIVE past paidThrough, P3-12)  → HOLD_PENDING_RENEWAL
 *   anything else (Free, pending, active, grace, cancel-scheduled, ended) → ELIGIBLE
 * `ref` identifies the episode (one consolidated notification per episode). With `lock`, the chosen subscription row is read FOR SHARE,
 * so a dispatch and a concurrent lifecycle change serialise (the delivery worker uses this inside its publish transaction).
 */
export type DeliveryGate = {
  gate: "ELIGIBLE" | "BLOCKED_SUSPENDED" | "HOLD_PENDING_RENEWAL";
  reason: "SUSPENDED" | "RENEWAL_UNVERIFIED" | null;
  state: LifecycleState | "NONE";
  subscriptionId: string | null;
  ref: string | null;
};

export function gateOf(s: SubRow | null, now: Date): DeliveryGate {
  if (!s) return { gate: "ELIGIBLE", reason: null, state: "NONE", subscriptionId: null, ref: null };
  const state = lifecycleStateOf(s, now);
  if (state === "SUSPENDED") {
    const marker = s.graceStartedAt?.toISOString() ?? s.lastStripeEventAt?.toISOString() ?? "provider";
    return { gate: "BLOCKED_SUSPENDED", reason: "SUSPENDED", state, subscriptionId: s.id, ref: `${s.id}:S:${marker}` };
  }
  if (state === "RENEWAL_UNVERIFIED") return { gate: "HOLD_PENDING_RENEWAL", reason: "RENEWAL_UNVERIFIED", state, subscriptionId: s.id, ref: `${s.id}:U:${s.paidThrough!.toISOString()}` };
  return { gate: "ELIGIBLE", reason: null, state, subscriptionId: s.id, ref: null };
}

export async function scheduledDeliveryGate(tx: Tx, accountId: string, now: Date, opts: { lock?: boolean } = {}): Promise<DeliveryGate> {
  const rows = opts.lock
    ? await tx.$queryRaw<SubRow[]>`
        SELECT id::text, "accountId"::text AS "accountId", "entitlementState"::text AS state, livemode, "billingAnchor", "paidThrough",
               "graceStartedAt", "graceEndsAt", "graceInvoiceId", "cancelAtPeriodEnd", "lastStripeEventAt"
          FROM "BillingSubscription" WHERE "accountId" = ${accountId}::uuid AND livemode = ${billingLivemode()} AND "entitlementState" <> 'ENDED'
         ORDER BY ("entitlementState" IN ('PENDING','ACTIVE','GRACE')) DESC, "updatedAt" DESC LIMIT 1 FOR SHARE`
    : await tx.$queryRaw<SubRow[]>`
        SELECT id::text, "accountId"::text AS "accountId", "entitlementState"::text AS state, livemode, "billingAnchor", "paidThrough",
               "graceStartedAt", "graceEndsAt", "graceInvoiceId", "cancelAtPeriodEnd", "lastStripeEventAt"
          FROM "BillingSubscription" WHERE "accountId" = ${accountId}::uuid AND livemode = ${billingLivemode()} AND "entitlementState" <> 'ENDED'
         ORDER BY ("entitlementState" IN ('PENDING','ACTIVE','GRACE')) DESC, "updatedAt" DESC LIMIT 1`;
  return gateOf(rows[0] ?? null, now);
}
