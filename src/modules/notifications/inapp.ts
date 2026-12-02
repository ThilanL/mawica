import "server-only";
import type { Prisma } from "@/generated/prisma/client";

/**
 * In-app notifications (Stripe Phase 3E, P3-8). Built on the Phase 3C NotificationIntent outbox: one row per event (unique dedupeKey),
 * account-scoped, no personal or payment data. "In-app" means the customer READS them in their account; nothing is pushed anywhere and
 * sentAt stays NULL (database CHECK). A customer may acknowledge (dismiss) a notification; that never changes any subscription or schedule.
 */
type Tx = Prisma.TransactionClient;

export type InAppKind = "SCHEDULED_DELIVERIES_PAUSED" | "SCHEDULED_DELIVERIES_RESUMED" | "OVERDUE_CARDS_NEED_CONFIRMATION" | "CARD_NEEDS_ENTITLEMENT" | "PAYMENT_RECOVERED";
export const IN_APP_KINDS: readonly InAppKind[] = ["SCHEDULED_DELIVERIES_PAUSED", "SCHEDULED_DELIVERIES_RESUMED", "OVERDUE_CARDS_NEED_CONFIRMATION", "CARD_NEEDS_ENTITLEMENT", "PAYMENT_RECOVERED"];
export type InAppReason = "SUSPENDED" | "RENEWAL_UNVERIFIED" | "RECOVERED" | "GRACE" | "MEMBERSHIP_ENDED" | "UNLIMITED_ENDED";

/** Records an in-app notification once (idempotent by dedupeKey). Returns true when it was new. */
export async function recordInApp(tx: Tx, n: { accountId: string; kind: Exclude<InAppKind, "PAYMENT_RECOVERED">; dedupeKey: string; reason: InAppReason | null; subjectRef?: string | null }): Promise<boolean> {
  const inserted = await tx.$executeRaw`
    INSERT INTO "NotificationIntent" ("accountId", kind, "dedupeKey", "subjectRef", reason)
    VALUES (${n.accountId}::uuid, ${n.kind}::"NotificationIntentKind", ${n.dedupeKey.slice(0, 200)}, ${n.subjectRef?.slice(0, 255) ?? null}, ${n.reason})
    ON CONFLICT ("dedupeKey") DO NOTHING`;
  return inserted === 1;
}

export type Action = { label: string; href: string };
export type Message = { title: string; body: string; actions: Action[] };
const REVIEW_CARDS: Action = { label: "Review scheduled cards", href: "/account/scheduled" };
const REVIEW_MEMBERSHIP: Action = { label: "Review membership", href: "/account/wallet" };

/** Customer-facing wording. Accurate to the cause: an unknown renewal outcome is never described as a failed payment. */
export function messageFor(kind: InAppKind, reason: string | null): Message {
  switch (kind) {
    case "SCHEDULED_DELIVERIES_PAUSED":
      return reason === "RENEWAL_UNVERIFIED"
        ? { title: "Confirming your renewal", body: "We're confirming your membership renewal. Your scheduled cards are temporarily paused.", actions: [REVIEW_MEMBERSHIP, REVIEW_CARDS] }
        : { title: "Scheduled deliveries paused", body: "Your scheduled deliveries are paused. Your cards are safe and will remain saved while your membership payment is resolved.", actions: [REVIEW_MEMBERSHIP, REVIEW_CARDS] };
    case "SCHEDULED_DELIVERIES_RESUMED":
      return reason === "RECOVERED"
        ? { title: "Scheduled deliveries resumed", body: "Your membership is active again. Upcoming scheduled cards will be delivered at their chosen times.", actions: [REVIEW_CARDS] }
        : reason === "GRACE"
          ? { title: "Scheduled deliveries resumed", body: "Your upcoming scheduled cards will be delivered at their chosen times while your membership payment is retried.", actions: [REVIEW_MEMBERSHIP, REVIEW_CARDS] }
          : { title: "Scheduled deliveries resumed", body: "Your paid membership has ended. Upcoming scheduled cards that already have a reserved card credit will be delivered at their chosen times.", actions: [REVIEW_CARDS] };
    case "OVERDUE_CARDS_NEED_CONFIRMATION":
      return reason === "RECOVERED"
        ? { title: "Cards need your review", body: "Your membership is active again. Review any cards that missed their scheduled delivery time.", actions: [REVIEW_CARDS] }
        : { title: "Cards need your review", body: "Some scheduled cards missed their delivery time while deliveries were paused. Review them to send now, choose a new time or cancel.", actions: [REVIEW_CARDS] };
    case "CARD_NEEDS_ENTITLEMENT":
      return { title: "A scheduled card needs a card credit", body: "Your membership no longer includes unlimited cards, so this scheduled card needs a card credit before it can be delivered. It's saved and waiting for you.", actions: [REVIEW_CARDS, REVIEW_MEMBERSHIP] };
    case "PAYMENT_RECOVERED":
      return { title: "Membership active again", body: "Your membership payment has been confirmed and your membership is active.", actions: [REVIEW_CARDS] };
  }
}

export type NotificationDto = { id: string; kind: InAppKind; createdAt: string; acknowledgedAt: string | null } & Message;

/** The account's in-app notifications, newest first (read-only; account-scoped by construction). */
export async function listInApp(tx: Tx, accountId: string, opts: { limit?: number; unacknowledgedOnly?: boolean } = {}): Promise<NotificationDto[]> {
  const rows = await tx.$queryRaw<{ id: string; kind: InAppKind; reason: string | null; createdAt: Date; acknowledgedAt: Date | null }[]>`
    SELECT id::text, kind::text AS kind, reason, "createdAt", "acknowledgedAt" FROM "NotificationIntent"
     WHERE "accountId" = ${accountId}::uuid AND kind::text = ANY(${[...IN_APP_KINDS]}::text[])
       AND (${opts.unacknowledgedOnly ?? false} = false OR "acknowledgedAt" IS NULL)
     ORDER BY "createdAt" DESC, id LIMIT ${opts.limit ?? 50}`;
  return rows.map((r) => ({ id: r.id, kind: r.kind, createdAt: r.createdAt.toISOString(), acknowledgedAt: r.acknowledgedAt?.toISOString() ?? null, ...messageFor(r.kind, r.reason) }));
}

export class NotificationNotFoundError extends Error {}

/**
 * Acknowledges one of the account's own in-app notifications (idempotent). Another account's id is indistinguishable from "not found".
 * Only acknowledgedAt changes (database trigger); sentAt is never touched.
 */
export async function acknowledgeInApp(tx: Tx, accountId: string, id: string, now: Date): Promise<{ id: string; acknowledgedAt: string }> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) throw new NotificationNotFoundError();
  const [row] = await tx.$queryRaw<{ acknowledgedAt: Date | null }[]>`
    SELECT "acknowledgedAt" FROM "NotificationIntent" WHERE id = ${id}::uuid AND "accountId" = ${accountId}::uuid AND kind::text = ANY(${[...IN_APP_KINDS]}::text[]) FOR UPDATE`;
  if (!row) throw new NotificationNotFoundError();
  if (row.acknowledgedAt) return { id, acknowledgedAt: row.acknowledgedAt.toISOString() };
  await tx.$executeRaw`UPDATE "NotificationIntent" SET "acknowledgedAt" = ${now} WHERE id = ${id}::uuid AND "accountId" = ${accountId}::uuid AND "acknowledgedAt" IS NULL`;
  return { id, acknowledgedAt: now.toISOString() };
}

/** Notification reconciliation: nothing sent externally; every in-app notification belongs to an existing wallet. Expected: zeros. */
export async function reconcileNotifications(tx: Tx): Promise<{ sent: number; orphaned: number }> {
  const [r] = await tx.$queryRaw<{ sent: bigint; orphaned: bigint }[]>`
    SELECT (SELECT COUNT(*) FROM "NotificationIntent" WHERE "sentAt" IS NOT NULL) AS sent,
           (SELECT COUNT(*) FROM "NotificationIntent" n WHERE NOT EXISTS (SELECT 1 FROM "CreditAccount" a WHERE a.id = n."accountId")) AS orphaned`;
  return { sent: Number(r.sent), orphaned: Number(r.orphaned) };
}
