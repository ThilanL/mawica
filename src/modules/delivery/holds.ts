import "server-only";
import { db } from "@/lib/db";
import { scheduledDeliveryGate, type DeliveryGate, type Tx } from "@/modules/billing/lifecycle-core";
import { recordInApp, type InAppReason } from "@/modules/notifications/inapp";
import { billingLivemode } from "@/modules/billing/mode";

/**
 * Scheduled-delivery holds (Stripe Phase 3E). The lifecycle decides; this module only mirrors that decision onto schedule rows and records
 * one consolidated in-app notification per episode. It is NOT what protects delivery: the worker re-checks the same gate inside its publish
 * transaction (queue.ts), so a card never goes out while paused even if this sync has not run yet.
 *
 *   pause    SCHEDULED -> PAUSED (reason + lifecycle episode); entitlements untouched (approved policy: keep held credits and passes)
 *   release  PAUSED -> SCHEDULED when its time is still ahead, PAUSED -> AWAITING_CONFIRMATION (OVERDUE) when it passed: never sent
 *            automatically. The retry budget restarts. Customer-cancelled rows are never touched (they are not PAUSED).
 * Idempotent: repeated calls change nothing and add no notification (row-status guards + unique notification keys).
 */
export type HoldSync = { gate: DeliveryGate; paused: number; resumed: number; overdue: number };

const releaseReason = (g: DeliveryGate): InAppReason =>
  g.state === "ACTIVE" || g.state === "CANCEL_SCHEDULED" ? "RECOVERED" : g.state === "GRACE" ? "GRACE" : "MEMBERSHIP_ENDED";

async function pauseAccount(tx: Tx, accountId: string, g: DeliveryGate, now: Date): Promise<number> {
  const reason = g.reason!, ref = g.ref!;
  const paused = await tx.$executeRaw`
    WITH due AS (
      SELECT d.id FROM "ScheduledDelivery" d JOIN "CreditReservation" r ON r.id = d."reservationId"
       WHERE r."accountId" = ${accountId}::uuid AND (d.status = 'SCHEDULED' OR (d.status = 'PAUSED' AND d."holdRef" <> ${ref}))
       ORDER BY d.id FOR UPDATE OF d)
    UPDATE "ScheduledDelivery" d SET status = 'PAUSED', "holdReason" = ${reason}, "lastPauseReason" = ${reason}, "holdRef" = ${ref},
           "pausedAt" = CASE WHEN d.status = 'PAUSED' THEN d."pausedAt" ELSE ${now} END, "updatedAt" = ${now}, version = d.version + 1
      FROM due WHERE d.id = due.id`;
  const [held] = await tx.$queryRaw<{ n: bigint }[]>`
    SELECT COUNT(*) AS n FROM "ScheduledDelivery" d JOIN "CreditReservation" r ON r.id = d."reservationId"
     WHERE r."accountId" = ${accountId}::uuid AND d.status = 'PAUSED' AND d."holdRef" = ${ref}`;
  if (Number(held.n) > 0) {
    if (await recordInApp(tx, { accountId, kind: "SCHEDULED_DELIVERIES_PAUSED", dedupeKey: `paused:${accountId}:${ref}`, reason, subjectRef: g.subscriptionId })) {
      await tx.auditLog.create({ data: { action: "delivery.holds_paused", meta: { accountRef: accountId, reason, count: Number(held.n) } } });
    }
  }
  return paused;
}

async function releaseAccount(tx: Tx, accountId: string, g: DeliveryGate, now: Date): Promise<{ resumed: number; overdue: number }> {
  const rows = await tx.$queryRaw<{ holdRef: string; overdue: boolean }[]>`
    WITH held AS (
      SELECT d.id, d."holdRef", d."deliverAtUtc" <= ${now} AS overdue FROM "ScheduledDelivery" d JOIN "CreditReservation" r ON r.id = d."reservationId"
       WHERE r."accountId" = ${accountId}::uuid AND d.status = 'PAUSED' ORDER BY d.id FOR UPDATE OF d)
    UPDATE "ScheduledDelivery" d SET
           status = CASE WHEN held.overdue THEN 'AWAITING_CONFIRMATION' ELSE 'SCHEDULED' END::"ScheduleStatus",
           "holdReason" = CASE WHEN held.overdue THEN 'OVERDUE' END,
           "resumedAt" = ${now}, "attemptBase" = d."attemptCount", "updatedAt" = ${now}, version = d.version + 1
      FROM held WHERE d.id = held.id
    RETURNING held."holdRef" AS "holdRef", held.overdue AS overdue`;
  const reason = releaseReason(g);
  for (const ref of new Set(rows.map((r) => r.holdRef))) {
    const mine = rows.filter((r) => r.holdRef === ref);
    if (mine.some((r) => !r.overdue)) await recordInApp(tx, { accountId, kind: "SCHEDULED_DELIVERIES_RESUMED", dedupeKey: `resumed:${accountId}:${ref}`, reason, subjectRef: g.subscriptionId });
    if (mine.some((r) => r.overdue)) await recordInApp(tx, { accountId, kind: "OVERDUE_CARDS_NEED_CONFIRMATION", dedupeKey: `overdue:${accountId}:${ref}`, reason, subjectRef: g.subscriptionId });
  }
  if (rows.length) await tx.auditLog.create({ data: { action: "delivery.holds_released", meta: { accountRef: accountId, reason, resumed: rows.filter((r) => !r.overdue).length, overdue: rows.filter((r) => r.overdue).length } } });
  return { resumed: rows.filter((r) => !r.overdue).length, overdue: rows.filter((r) => r.overdue).length };
}

/**
 * Mirrors the account's current delivery gate onto its schedules, inside the caller's transaction. Lock order everywhere is
 * subscription row first, then schedule rows (the lifecycle already holds its subscription row; customer actions call this first).
 */
export async function syncScheduleHolds(tx: Tx, accountId: string, now: Date, opts: { lock?: boolean } = {}): Promise<HoldSync> {
  const gate = await scheduledDeliveryGate(tx, accountId, now, opts);
  if (gate.gate !== "ELIGIBLE") return { gate, paused: await pauseAccount(tx, accountId, gate, now), resumed: 0, overdue: 0 };
  return { gate, paused: 0, ...(await releaseAccount(tx, accountId, gate, now)) };
}

/** Pauses every waiting schedule of an account for the given (blocked) gate. Used by the worker after it holds a claimed card. */
export const pauseForGate = (tx: Tx, accountId: string, gate: DeliveryGate, now: Date) => pauseAccount(tx, accountId, gate, now);

/**
 * Sweep (part of every delivery cycle): accounts that have schedules waiting while their lifecycle now blocks delivery, or paused schedules
 * whose lifecycle now allows it. Each account runs in its own transaction. Only for display and notifications: delivery safety does not
 * depend on it.
 */
export async function syncDueHolds(now: Date, limit = 100): Promise<number> {
  const accounts = await db.$queryRaw<{ accountId: string }[]>`
    SELECT "accountId" FROM (
      SELECT DISTINCT r."accountId"::text AS "accountId" FROM "ScheduledDelivery" d JOIN "CreditReservation" r ON r.id = d."reservationId" WHERE d.status = 'PAUSED'
      UNION
      SELECT DISTINCT b."accountId"::text FROM "BillingSubscription" b
       WHERE b.livemode = ${billingLivemode()} AND (b."entitlementState" = 'SUSPENDED' OR (b."entitlementState" = 'GRACE' AND b."graceEndsAt" <= ${now})
          OR (b."entitlementState" = 'ACTIVE' AND NOT b."cancelAtPeriodEnd" AND b."paidThrough" <= ${now}))
         AND EXISTS (SELECT 1 FROM "ScheduledDelivery" d JOIN "CreditReservation" r ON r.id = d."reservationId" WHERE r."accountId" = b."accountId" AND d.status = 'SCHEDULED')
    ) a ORDER BY "accountId" LIMIT ${limit}`;
  let changed = 0;
  for (const { accountId } of accounts) {
    try {
      const r = await db.$transaction((tx) => syncScheduleHolds(tx, accountId, now, { lock: true }), { timeout: 20_000, maxWait: 20_000 });
      changed += r.paused + r.resumed + r.overdue;
    } catch { /* transient: retried next cycle */ }
  }
  return changed;
}
