import "server-only";
import { assertNotSuspended } from "@/modules/account/suspension";
import { applySharePreview } from "@/modules/share-preview/service";
import { attachMedia } from "@/modules/media/service";
import { Prisma } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { env } from "@/lib/env";
import { newSlug } from "@/modules/cards/slug";
import { getTemplate, isAnyTemplateKey, isHoloWishTemplateKey, isVideoTemplateKey, premiumEntitlementPolicy, templateTier } from "@/modules/templates/registry";
import { availabilityContext, templateAvailability } from "@/modules/templates/availability";
import { MUSIC_NONE } from "@/modules/music/catalogue";
import { recordAudit } from "@/modules/auth/audit";
import { normalizeEmail } from "@/modules/auth/request";
import { AccountClosedError, assertWalletOpen, expireGrants, IdempotencyKeyReuseError, requestHash, reserveCredits, settleReservation, ensurePeriodGrants, type Tx } from "@/modules/wallet/engine";
import { ensureWallet } from "@/modules/wallet/wallet";
import { scheduledDeliveryGate, type DeliveryGate } from "@/modules/billing/lifecycle-core";
import { revalidateReservation } from "@/modules/delivery/entitlement";
import { pauseForGate, syncScheduleHolds } from "@/modules/delivery/holds";
import { listInApp } from "@/modules/notifications/inapp";
import type { CreateRecipientInput, CreateScheduleInput, RescheduleInput } from "./schema";
import { UUID_RE } from "./schema";
import { checkWindow, offsetLabel, resolveLocal, type Window } from "./time";

/**
 * Scheduling foundation. A scheduled card is a Card with status SCHEDULED (never public: every public guard requires PUBLISHED) plus a
 * ScheduledDelivery row, created in ONE transaction together with the credit reservation (1 total, +1 premium for a premium card).
 * Nothing here delivers or publishes anything; the reservation stays HELD until a future delivery worker settles it.
 *  - cancel: SCHEDULED -> CANCELLED, release the reservation under the wallet's rule (restore only while the original grant is valid);
 *  - reschedule: only the time changes, the SAME reservation is kept (no second deduction), guarded by a version token;
 *  - every mutation locks the delivery row FOR UPDATE and filters by ownerId, so another account's id is indistinguishable from "not found".
 */
export class ScheduleValidationError extends Error {
  constructor(public readonly code: string, message: string, public readonly details: Record<string, unknown> = {}) { super(message); }
}
export class ScheduleNotFoundError extends Error {}
export class ScheduleConflictError extends Error {
  constructor(public readonly code: "NOT_CANCELLABLE" | "NOT_EDITABLE" | "STALE_VERSION" | "NOT_AWAITING" | "DELIVERIES_PAUSED" | "NEEDS_ENTITLEMENT", message: string, public readonly details: Record<string, unknown> = {}) { super(message); }
}

export type HoldReason = "SUSPENDED" | "RENEWAL_UNVERIFIED" | "OVERDUE" | "NEEDS_ENTITLEMENT";
export type ScheduleDto = {
  id: string;
  status: "SCHEDULED" | "PROCESSING" | "PUBLISHED" | "CANCELLED" | "FAILED" | "PAUSED" | "AWAITING_CONFIRMATION";
  /**
   * Phase 3E: what the customer should see. Equals `status`, except a SCHEDULED card of an account whose deliveries are blocked RIGHT NOW
   * shows as PAUSED before the hold sync has written it (the worker enforces the same rule at dispatch either way).
   */
  display: { status: ScheduleDto["status"]; holdReason: HoldReason | null };
  /** Phase 3E hold history: the original time if the customer moved a held card, and when it was last paused / resumed / confirmed. */
  hold: { originalDeliverAtUtc: string | null; pausedAt: string | null; resumedAt: string | null; confirmedAt: string | null };
  channel: "LINK" | "EMAIL";
  deliverAtUtc: string;
  timeZone: string;
  localDate: string;
  localTime: string;
  utcOffsetMinutes: number;
  version: number;
  createdAt: string;
  card: { templateKey: string; title: string; premium: boolean; recipientName: string; senderName: string; message: string; /** Owner-only preview URL of the attached photo, if any. */ media: { src: string; width: number; height: number } | null };
  recipient: { id: string; name: string } | null;
  /** Credits held for this schedule right now (0 once cancelled or finished). */
  creditsReserved: number;
  /** The live link: present ONLY once the card has been published (never before). */
  link: string | null;
  failureNote: string | null;
  /** FAILED only: whether the held credit was released ("returned") or is being reviewed ("under_review"). Mirrors what the engine did; no credit rule changed. */
  creditOutcome: "returned" | "under_review" | null;
};

type Row = Prisma.ScheduledDeliveryGetPayload<{ include: { card: { include: { media: { select: { id: true; kind: true; width: true; height: true } } } }; recipient: { select: { id: true; name: true } }; reservation: { select: { status: true } } } }>;
const toDto = (r: Row, gate?: DeliveryGate): ScheduleDto => {
  const premium = r.card.tier === "PREMIUM";
  const derivedPause = r.status === "SCHEDULED" && gate && gate.gate !== "ELIGIBLE";
  const waiting = r.status === "SCHEDULED" || r.status === "PROCESSING" || r.status === "PAUSED" || r.status === "AWAITING_CONFIRMATION";
  return {
    id: r.id, status: r.status,
    display: derivedPause ? { status: "PAUSED", holdReason: gate.reason } : { status: r.status, holdReason: (r.holdReason as HoldReason | null) ?? null },
    hold: { originalDeliverAtUtc: r.originalDeliverAtUtc?.toISOString() ?? null, pausedAt: r.pausedAt?.toISOString() ?? null, resumedAt: r.resumedAt?.toISOString() ?? null, confirmedAt: r.confirmedAt?.toISOString() ?? null },
    channel: r.channel, deliverAtUtc: r.deliverAtUtc.toISOString(), timeZone: r.timeZone, localDate: r.localDate, localTime: r.localTime,
    utcOffsetMinutes: r.utcOffsetMinutes, version: r.version, createdAt: r.createdAt.toISOString(),
    card: { templateKey: r.card.templateKey, title: isAnyTemplateKey(r.card.templateKey) ? getTemplate(r.card.templateKey).title : "Card", premium, recipientName: r.card.recipientName, senderName: r.card.senderName, message: r.card.message, media: r.card.media?.kind === "IMAGE" && r.card.media.width && r.card.media.height ? { src: `/api/media/${r.card.media.id}`, width: r.card.media.width, height: r.card.media.height } : null },
    recipient: r.recipient ? { id: r.recipient.id, name: r.recipient.name } : null,
    creditsReserved: waiting ? (premium ? 2 : 1) : 0,
    link: r.status === "PUBLISHED" ? `${env.NEXT_PUBLIC_SITE_URL}/c/${r.card.slug}` : null,
    failureNote: r.status !== "FAILED" ? null
      : r.reservation.status === "RELEASED" ? "We couldn't publish this card, and nothing was sent to anyone. The credit held for it was released."
      : "We couldn't publish this card, and nothing was sent to anyone. We're reviewing it before releasing its credit.",
    creditOutcome: r.status !== "FAILED" ? null : r.reservation.status === "RELEASED" ? "returned" : "under_review",
  };
};
const include = { card: { include: { media: { select: { id: true, kind: true, width: true, height: true } } } }, recipient: { select: { id: true, name: true } }, reservation: { select: { status: true } } } as const;

const windowDetails = (w: Window, months: number) => ({ earliest: w.earliest.toISOString(), latest: w.latest.toISOString(), monthsAhead: months });

/** Resolves + validates the requested local time against the account's horizon. Throws ScheduleValidationError. */
function resolveAndCheck(when: { localDate: string; localTime: string; timeZone: string; ambiguity?: "earlier" | "later" }, now: Date, months: number) {
  const r = resolveLocal(when.localDate, when.localTime, when.timeZone, when.ambiguity);
  switch (r.kind) {
    case "invalid": {
      const m = { DATE: ["INVALID_DATE", "Choose a real calendar date."], TIME: ["INVALID_TIME", "Choose a valid time."], ZONE: ["INVALID_ZONE", "Choose a valid time zone."] }[r.reason];
      throw new ScheduleValidationError(m[0], m[1]);
    }
    case "nonexistent":
      throw new ScheduleValidationError("NONEXISTENT_LOCAL_TIME", `${when.localTime} doesn't exist on ${when.localDate} in ${when.timeZone}: the clocks skip forward that day. Please choose a valid time.`, { gapMinutes: r.gapMinutes, suggestion: r.suggestion });
    case "ambiguous":
      throw new ScheduleValidationError("AMBIGUOUS_LOCAL_TIME", `${when.localTime} happens twice on ${when.localDate} in ${when.timeZone}: the clocks go back that day. Choose which one you mean.`, { options: r.options.map((o) => ({ choice: o.choice, offsetMinutes: o.offsetMinutes, offset: offsetLabel(o.offsetMinutes), utc: o.instant.toISOString() })) });
  }
  const w = checkWindow(r.instant, now, months);
  if (!w.ok) {
    throw new ScheduleValidationError(w.code, w.code === "IN_THE_PAST" ? "Choose a time that's still in the future (at least 5 minutes from now)." : `You can schedule up to ${months} calendar month${months === 1 ? "" : "s"} ahead.`, windowDetails(w.window, months));
  }
  return r;
}

async function horizonMonths(tx: Tx, user: { id: string; email: string; emailVerified: boolean }, now: Date): Promise<{ months: number; account: { id: string; planKey: string; periodAnchor: Date } }> {
  const account = await ensureWallet(tx, user, now);
  await expireGrants(tx, account.id, now);
  const { entitlements } = await ensurePeriodGrants(tx, account, now);
  return { months: entitlements.scheduleMonthsAhead ?? 1, account };
}

export async function createSchedule(
  input: CreateScheduleInput,
  user: { id: string; email: string; emailVerified: boolean },
  opts: { idempotencyKey: string; now?: Date },
): Promise<{ schedule: ScheduleDto; replay: boolean; premiumRemaining?: number }> {
  if (input.channel !== "LINK") throw new ScheduleValidationError("CHANNEL_UNAVAILABLE", "Email delivery isn't available yet. Schedule a link card instead.");
  const now = opts.now ?? new Date();
  // Same availability rule as publishing (held / archived / out-of-season / rights-unverified video cards are refused).
  if (!templateAvailability(input.templateKey, availabilityContext(now)).ok) throw new ScheduleValidationError("TEMPLATE_UNAVAILABLE", "This card isn't available.");
  // HoloWish (HW4-B5) publishes immediately only: scheduled HoloWish delivery is not part of this phase, so it is refused in every environment.
  if (isHoloWishTemplateKey(input.templateKey)) throw new ScheduleValidationError("TEMPLATE_UNAVAILABLE", "HoloWish cards can't be scheduled yet. Publish it now instead.");
  const tier = templateTier(input.templateKey);
  // Video cards carry their own soundtrack: no separate background music.
  const musicTrackId = isVideoTemplateKey(input.templateKey) ? MUSIC_NONE : input.musicTrackId;
  const fingerprint = {
    templateKey: input.templateKey, recipientName: input.recipientName, senderName: input.senderName, message: input.message,
    musicTrackId,
    recipientId: input.recipientId ?? null, saveRecipient: input.saveRecipient, recipientEmail: input.recipientEmail ?? null, channel: input.channel,
    schedule: { localDate: input.schedule.localDate, localTime: input.schedule.localTime, timeZone: input.schedule.timeZone, ambiguity: input.schedule.ambiguity ?? null },
    ...(input.mediaId ? { mediaId: input.mediaId } : {}), // only when present: existing fingerprints are unchanged
  };
  const hash = requestHash(fingerprint);

  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const out = await db.$transaction(async (tx) => {
        // Replays never re-validate the time (it may legitimately have moved into the past since): they return what already exists.
        const existing = await tx.scheduledDelivery.findUnique({ where: { ownerId_idempotencyKey: { ownerId: user.id, idempotencyKey: opts.idempotencyKey } }, include });
        if (existing) {
          if (existing.requestHash !== hash) throw new IdempotencyKeyReuseError();
          await applySharePreview(tx, existing.cardId, input.sharePreview, now); // a retry keeps the sender's latest privacy choice
          return { schedule: toDto(existing), replay: true };
        }
        await assertNotSuspended(tx, user.id); // B12: a suspended account never schedules (operator moderation)
        // Phase 3E: a card scheduled while deliveries are paused is created paused. The subscription row is read FOR SHARE BEFORE the
        // allocator locks the wallet row (lock order everywhere: subscription → wallet → grants / schedules).
        const walletRef = await ensureWallet(tx, user, now);
        const gate = await scheduledDeliveryGate(tx, walletRef.id, now, { lock: true });
        const { months, account } = await horizonMonths(tx, user, now);
        const when = resolveAndCheck(input.schedule, now, months);

        if (input.recipientId && !(await tx.recipient.findFirst({ where: { id: input.recipientId, ownerId: user.id }, select: { id: true } }))) throw new ScheduleNotFoundError("recipient");

        const res = await reserveCredits(tx, account, { key: opts.idempotencyKey, request: fingerprint, premium: tier === "PREMIUM", deliverAt: when.instant, now, premiumPolicy: premiumEntitlementPolicy(input.templateKey) }); // HW7: defence in depth (HoloWish is refused above)
        if (res.replay) {
          // Same key + same request already reserved (a concurrent twin committed first): return its schedule.
          const row = await tx.scheduledDelivery.findUnique({ where: { reservationId: res.reservationId }, include });
          if (!row) throw new IdempotencyKeyReuseError(); // the key was used by a publish, not a schedule
          await applySharePreview(tx, row.cardId, input.sharePreview, now);
          return { schedule: toDto(row), replay: true };
        }

        let recipientId: string | null = input.recipientId ?? null;
        if (!recipientId && (input.saveRecipient || input.recipientEmail)) {
          recipientId = (await upsertRecipient(tx, user.id, { name: input.recipientName, timeZone: input.schedule.timeZone, email: input.recipientEmail, senderAttestsPermission: input.senderAttestsPermission }, now)).id;
        }

        const card = await tx.card.create({
          data: {
            slug: newSlug(),
            templateKey: input.templateKey,
            recipientName: input.recipientName,
            senderName: input.senderName,
            message: input.message,
            musicTrackId,
            ownerId: user.id,
            tier,
            status: "SCHEDULED",
          },
          select: { id: true },
        });
        if (input.mediaId) await attachMedia(tx, { mediaId: input.mediaId, ownerId: user.id, cardId: card.id, templateKey: input.templateKey, now }); // same transaction as the reservation: all or nothing
        await applySharePreview(tx, card.id, input.sharePreview, now);
        // Link the held reservation to its card (allowed while HELD) so the wallet can show it.
        await tx.$executeRaw`UPDATE "CreditReservation" SET "cardId" = ${card.id}::uuid WHERE id = ${res.reservationId}::uuid AND status = 'HELD'`;
        const row = await tx.scheduledDelivery.create({
          data: {
            ownerId: user.id, cardId: card.id, recipientId, channel: "LINK", status: "SCHEDULED", deliverAtUtc: when.instant, timeZone: input.schedule.timeZone,
            localDate: input.schedule.localDate, localTime: input.schedule.localTime, utcOffsetMinutes: when.offsetMinutes, reservationId: res.reservationId,
            idempotencyKey: opts.idempotencyKey, requestHash: hash, nextAttemptAt: when.instant, updatedAt: now,
          },
          include,
        });
        if (gate.gate !== "ELIGIBLE") {
          await pauseForGate(tx, account.id, gate, now);
          return { schedule: toDto(await tx.scheduledDelivery.findUniqueOrThrow({ where: { id: row.id }, include }), gate), replay: false };
        }
        return { schedule: toDto(row), replay: false };
      }, { timeout: 15000, maxWait: 15000 });
      if (!out.replay) await recordAudit("schedule.created", { userId: user.id, meta: { premium: tier === "PREMIUM" } });
      return out;
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
        // Either a slug collision or a concurrent twin with the same idempotency key; both are safe to retry (the whole transaction rolled back).
        continue;
      }
      throw e;
    }
  }
  throw new Error("Could not create the schedule");
}

type Owner = { id: string; email: string; emailVerified: boolean };

type LockedRow = { id: string; status: string; version: number; reservationId: string; cardId: string; accountId: string };
async function lockOwned(tx: Tx, ownerId: string, id: string, opts: { nowait?: boolean } = {}): Promise<LockedRow> {
  if (!UUID_RE.test(id)) throw new ScheduleNotFoundError("schedule");
  let rows: LockedRow[];
  try {
    rows = opts.nowait
      ? await tx.$queryRaw<LockedRow[]>`
          SELECT d.id::text, d.status::text AS status, d.version, d."reservationId"::text AS "reservationId", d."cardId"::text AS "cardId", r."accountId"::text AS "accountId"
            FROM "ScheduledDelivery" d JOIN "CreditReservation" r ON r.id = d."reservationId" JOIN "CreditAccount" a ON a.id = r."accountId"
           WHERE d.id = ${id}::uuid AND d."ownerId" = ${ownerId}::uuid AND a."userId" = ${ownerId}::uuid
             FOR UPDATE OF d NOWAIT`
      : await tx.$queryRaw<LockedRow[]>`
          SELECT d.id::text, d.status::text AS status, d.version, d."reservationId"::text AS "reservationId", d."cardId"::text AS "cardId", r."accountId"::text AS "accountId"
            FROM "ScheduledDelivery" d JOIN "CreditReservation" r ON r.id = d."reservationId" JOIN "CreditAccount" a ON a.id = r."accountId"
           WHERE d.id = ${id}::uuid AND d."ownerId" = ${ownerId}::uuid AND a."userId" = ${ownerId}::uuid
             FOR UPDATE OF d`;
  } catch (e) {
    // NOWAIT (Phase 3G): the caller already holds the wallet row; waiting here for the delivery worker (which locks this row, then the
    // wallet) could deadlock. The worker is processing this card right now: report it instead of waiting.
    if (opts.nowait && /55P03|could not obtain lock/i.test(String((e as Error).message ?? e))) throw new ScheduleConflictError("NOT_EDITABLE", "This card is being processed right now. Please try again in a moment.");
    throw e;
  }
  if (!rows[0]) throw new ScheduleNotFoundError("schedule"); // not yours and not existing look identical
  return rows[0];
}

/** Cancel a schedule that has not entered delivery processing. Idempotent: cancelling again returns the same result and changes nothing. */
export async function cancelSchedule(user: Owner, id: string, now = new Date()): Promise<{ schedule: ScheduleDto; changed: boolean }> {
  const out = await db.$transaction(async (tx) => {
    const l = await lockOwned(tx, user.id, id);
    let changed = false;
    if (l.status !== "CANCELLED") {
      // Phase 3E: a paused card and a card awaiting the customer can be cancelled too (the wallet's release rule applies unchanged).
      if (!HOLDABLE.includes(l.status)) throw new ScheduleConflictError("NOT_CANCELLABLE", "This card is already being delivered or has been delivered, so it can't be cancelled.", { status: l.status });
      const upd = await tx.$executeRaw`UPDATE "ScheduledDelivery" SET status = 'CANCELLED', "cancelledAt" = ${now}, "holdReason" = NULL, "updatedAt" = ${now}, version = version + 1 WHERE id = ${l.id}::uuid AND status::text = ANY(${HOLDABLE}::text[])`;
      if (upd !== 1) throw new ScheduleConflictError("NOT_CANCELLABLE", "This schedule just changed. Please refresh.");
      await settleReservation(tx, l.accountId, l.reservationId, "RELEASE", { now }); // the wallet's rule: restore only inside the original period
      await tx.$executeRaw`UPDATE "Card" SET status = 'CANCELLED' WHERE id = ${l.cardId}::uuid AND status = 'SCHEDULED'`;
      changed = true;
    }
    const row = await tx.scheduledDelivery.findUniqueOrThrow({ where: { id: l.id }, include });
    return { schedule: toDto(row), changed };
  }, { timeout: 15000, maxWait: 15000 });
  if (out.changed) await recordAudit("schedule.cancelled", { userId: user.id });
  return out;
}

/** Change the delivery time of a SCHEDULED card. The same reservation is kept: no second deduction. `version` guards against races. */
export async function rescheduleSchedule(user: Owner, id: string, input: RescheduleInput, now = new Date()): Promise<{ schedule: ScheduleDto; changed: boolean }> {
  const out = await db.$transaction(async (tx) => {
    const gate = await gateAndSync(tx, user.id, now); // subscription → wallet → schedule rows (same lock order as the lifecycle)
    const l = await lockOwned(tx, user.id, id, { nowait: true });
    if (!EDITABLE.includes(l.status)) throw new ScheduleConflictError("NOT_EDITABLE", l.status === "CANCELLED" ? "This schedule was cancelled." : "This card is already being delivered or has been delivered.", { status: l.status });
    if (l.version !== input.version) throw new ScheduleConflictError("STALE_VERSION", "This schedule changed in another tab or device. Please refresh and try again.", { currentVersion: l.version });
    const { months } = await horizonMonths(tx, user, now);
    const when = resolveAndCheck(input, now, months);
    const cur = await tx.scheduledDelivery.findUniqueOrThrow({ where: { id: l.id }, include });
    const same = cur.deliverAtUtc.getTime() === when.instant.getTime() && cur.timeZone === input.timeZone && cur.localDate === input.localDate && cur.localTime === input.localTime;
    if (same && l.status !== "AWAITING_CONFIRMATION") return { schedule: toDto(cur, gate), changed: false };
    // A card awaiting the customer (overdue / needs a credit) is confirmed by choosing a new time: deliveries must be allowed and its
    // entitlement valid NOW (an Unlimited usage record needs a real credit or pass once Unlimited has ended).
    if (l.status === "AWAITING_CONFIRMATION") await confirmable(tx, gate, l, now);
    const held = l.status !== "SCHEDULED";
    const upd = await tx.$executeRaw`
      UPDATE "ScheduledDelivery" SET "deliverAtUtc" = ${when.instant}, "nextAttemptAt" = ${when.instant}, "timeZone" = ${input.timeZone}, "localDate" = ${input.localDate}, "localTime" = ${input.localTime},
             "utcOffsetMinutes" = ${when.offsetMinutes}, version = version + 1, "updatedAt" = ${now},
             "attemptBase" = "attemptCount", -- a new time restarts the retry budget (lifetime cap still applies); see docs/delivery.md
             "originalDeliverAtUtc" = CASE WHEN ${held} THEN COALESCE("originalDeliverAtUtc", "deliverAtUtc") ELSE "originalDeliverAtUtc" END,
             status = CASE WHEN status = 'AWAITING_CONFIRMATION' THEN 'SCHEDULED' ELSE status END,
             "holdReason" = CASE WHEN status = 'AWAITING_CONFIRMATION' THEN NULL ELSE "holdReason" END,
             "confirmedAt" = CASE WHEN status = 'AWAITING_CONFIRMATION' THEN ${now} ELSE "confirmedAt" END
       WHERE id = ${l.id}::uuid AND status::text = ANY(${EDITABLE}::text[]) AND version = ${input.version}`;
    if (upd !== 1) throw new ScheduleConflictError("STALE_VERSION", "This schedule changed. Please refresh and try again.");
    await tx.$executeRaw`UPDATE "CreditReservation" SET "deliverAt" = ${when.instant} WHERE id = (SELECT "reservationId" FROM "ScheduledDelivery" WHERE id = ${l.id}::uuid) AND status = 'HELD'`;
    return { schedule: toDto(await tx.scheduledDelivery.findUniqueOrThrow({ where: { id: l.id }, include }), gate), changed: true };
  }, { timeout: 15000, maxWait: 15000 });
  if (out.changed) await recordAudit("schedule.rescheduled", { userId: user.id });
  return out;
}

/** The signed-in user's own schedules: cards needing action first, then waiting ones (soonest first), then finished ones. */
export async function listSchedules(ownerId: string, now = new Date()): Promise<ScheduleDto[]> {
  const rows = await db.scheduledDelivery.findMany({ where: { ownerId }, include, orderBy: [{ deliverAtUtc: "asc" }], take: 200 });
  const gate = await accountGate(ownerId, now);
  const action = rows.filter((r) => r.status === "AWAITING_CONFIRMATION");
  const live = rows.filter((r) => r.status === "SCHEDULED" || r.status === "PROCESSING" || r.status === "PAUSED");
  const past = rows.filter((r) => !(r.status === "SCHEDULED" || r.status === "PROCESSING" || r.status === "PAUSED" || r.status === "AWAITING_CONFIRMATION")).reverse();
  return [...action, ...live, ...past].map((r) => toDto(r, gate ?? undefined));
}

// ------------------------------------------------------------------ Phase 3E: holds, confirmation, overview

const HOLDABLE = ["SCHEDULED", "PAUSED", "AWAITING_CONFIRMATION"];
const EDITABLE = ["SCHEDULED", "PAUSED", "AWAITING_CONFIRMATION"];

async function accountGate(ownerId: string, now: Date): Promise<DeliveryGate | null> {
  const acc = await db.creditAccount.findUnique({ where: { userId: ownerId }, select: { id: true } });
  return acc ? db.$transaction((tx) => scheduledDeliveryGate(tx, acc.id, now)) : null;
}

/** Locks the account's subscription (FOR SHARE) and mirrors its gate onto the schedules first, so the row read next is current. */
async function gateAndSync(tx: Tx, ownerId: string, now: Date): Promise<DeliveryGate | undefined> {
  const acc = await tx.creditAccount.findUnique({ where: { userId: ownerId }, select: { id: true } });
  if (!acc) return undefined;
  // Lock order everywhere (Phase 3G, F6): subscription → wallet → schedule rows. The wallet is taken here, before any schedule row, so a
  // concurrent account deletion (wallet → schedules) can never deadlock with a confirmation; a closed wallet is refused outright.
  await scheduledDeliveryGate(tx, acc.id, now, { lock: true });
  try { await assertWalletOpen(tx, acc.id); } catch (e) {
    if (e instanceof AccountClosedError) throw new ScheduleNotFoundError("schedule");
    throw e;
  }
  return (await syncScheduleHolds(tx, acc.id, now, { lock: true })).gate;
}

async function confirmable(tx: Tx, gate: DeliveryGate | undefined, l: LockedRow, now: Date): Promise<void> {
  if (gate && gate.gate !== "ELIGIBLE") {
    throw new ScheduleConflictError("DELIVERIES_PAUSED", gate.gate === "HOLD_PENDING_RENEWAL" ? "We're confirming your membership renewal. Scheduled cards can't be sent until it's confirmed." : "Your scheduled deliveries are paused while your membership payment is resolved.");
  }
  const [r] = await tx.$queryRaw<{ premium: boolean; unlimited: boolean }[]>`SELECT premium, unlimited FROM "CreditReservation" WHERE id = ${l.reservationId}::uuid AND status = 'HELD'`;
  if (!r) throw new ScheduleConflictError("NOT_EDITABLE", "This card's reservation is no longer available. Please refresh.");
  const rv = await revalidateReservation(tx, { deliveryId: l.id, cardId: l.cardId, reservationId: l.reservationId, accountId: l.accountId, premium: r.premium, unlimited: r.unlimited }, now);
  if (!rv.ok) {
    await tx.$executeRaw`UPDATE "ScheduledDelivery" SET "holdReason" = 'NEEDS_ENTITLEMENT', "updatedAt" = ${now} WHERE id = ${l.id}::uuid AND status = 'AWAITING_CONFIRMATION' AND "holdReason" <> 'NEEDS_ENTITLEMENT'`;
    throw new ScheduleConflictError("NEEDS_ENTITLEMENT", `This card needs ${r.premium ? "a card credit and a premium credit" : "a card credit"} before it can be delivered. It's saved and waiting for you.`);
  }
}

/**
 * Explicit customer confirmation to SEND NOW a card that is awaiting confirmation (it missed its time while paused, or needs a new
 * entitlement). Ownership, the current membership gate and the entitlement are checked now. The card goes back to the ONE durable queue
 * (due immediately); the worker publishes it exactly once and re-checks everything again at dispatch. The original time is kept.
 */
export async function confirmHeldSchedule(user: Owner, id: string, input: { version: number }, now = new Date()): Promise<{ schedule: ScheduleDto; changed: boolean }> {
  const out = await db.$transaction(async (tx) => {
    const gate = await gateAndSync(tx, user.id, now);
    const l = await lockOwned(tx, user.id, id, { nowait: true });
    if (l.status === "SCHEDULED" || l.status === "PROCESSING" || l.status === "PUBLISHED") {
      return { schedule: toDto(await tx.scheduledDelivery.findUniqueOrThrow({ where: { id: l.id }, include }), gate), changed: false }; // already confirmed (idempotent)
    }
    if (l.status !== "AWAITING_CONFIRMATION") throw new ScheduleConflictError("NOT_AWAITING", l.status === "PAUSED" ? "Your scheduled deliveries are paused right now." : "This card can't be sent.", { status: l.status });
    if (l.version !== input.version) throw new ScheduleConflictError("STALE_VERSION", "This card changed in another tab or device. Please refresh and try again.", { currentVersion: l.version });
    await confirmable(tx, gate, l, now);
    const upd = await tx.$executeRaw`
      UPDATE "ScheduledDelivery" SET status = 'SCHEDULED', "holdReason" = NULL, "nextAttemptAt" = ${now}, "confirmedAt" = ${now}, "attemptBase" = "attemptCount",
             "updatedAt" = ${now}, version = version + 1
       WHERE id = ${l.id}::uuid AND status = 'AWAITING_CONFIRMATION' AND version = ${input.version}`;
    if (upd !== 1) throw new ScheduleConflictError("STALE_VERSION", "This card changed. Please refresh and try again.");
    return { schedule: toDto(await tx.scheduledDelivery.findUniqueOrThrow({ where: { id: l.id }, include }), gate), changed: true };
  }, { timeout: 15000, maxWait: 15000 });
  if (out.changed) await recordAudit("schedule.confirmed", { userId: user.id });
  return out;
}

export type DeliveryOverview = {
  /** ELIGIBLE, or why deliveries are paused right now. */
  gate: DeliveryGate["gate"];
  reason: DeliveryGate["reason"];
  counts: { paused: number; overdue: number; needsEntitlement: number };
  /** Reason of the latest release notification (RECOVERED / GRACE / MEMBERSHIP_ENDED), for accurate wording. */
  lastRelease: string | null;
  unreadNotifications: number;
};

/** Read-only summary for the account dashboard and the scheduled cards page. */
export async function deliveryOverview(ownerId: string, now = new Date()): Promise<DeliveryOverview> {
  const acc = await db.creditAccount.findUnique({ where: { userId: ownerId }, select: { id: true } });
  if (!acc) return { gate: "ELIGIBLE", reason: null, counts: { paused: 0, overdue: 0, needsEntitlement: 0 }, lastRelease: null, unreadNotifications: 0 };
  return db.$transaction(async (tx) => {
    const gate = await scheduledDeliveryGate(tx, acc.id, now);
    const [c] = await tx.$queryRaw<{ paused: bigint; overdue: bigint; needs: bigint; waiting: bigint }[]>`
      SELECT COUNT(*) FILTER (WHERE status = 'PAUSED') AS paused,
             COUNT(*) FILTER (WHERE status = 'AWAITING_CONFIRMATION' AND "holdReason" = 'OVERDUE') AS overdue,
             COUNT(*) FILTER (WHERE status = 'AWAITING_CONFIRMATION' AND "holdReason" = 'NEEDS_ENTITLEMENT') AS needs,
             COUNT(*) FILTER (WHERE status = 'SCHEDULED') AS waiting
        FROM "ScheduledDelivery" WHERE "ownerId" = ${ownerId}::uuid`;
    const [rel] = await tx.$queryRaw<{ reason: string | null }[]>`
      SELECT reason FROM "NotificationIntent" WHERE "accountId" = ${acc.id}::uuid AND kind::text IN ('OVERDUE_CARDS_NEED_CONFIRMATION','SCHEDULED_DELIVERIES_RESUMED')
       ORDER BY "createdAt" DESC, id LIMIT 1`;
    const unread = (await listInApp(tx, acc.id, { unacknowledgedOnly: true, limit: 100 })).length;
    const blocked = gate.gate !== "ELIGIBLE";
    return {
      gate: gate.gate, reason: gate.reason,
      counts: { paused: Number(c.paused) + (blocked ? Number(c.waiting) : 0), overdue: Number(c.overdue), needsEntitlement: Number(c.needs) },
      lastRelease: rel?.reason ?? null, unreadNotifications: unread,
    };
  });
}

// ------------------------------------------------------------------ recipients (minimal)
export type RecipientDto = { id: string; name: string; timeZone: string; hasEmail: boolean };
const rdto = (r: { id: string; name: string; timeZone: string; email: string | null }): RecipientDto => ({ id: r.id, name: r.name, timeZone: r.timeZone, hasEmail: !!r.email });

async function upsertRecipient(tx: Tx, ownerId: string, raw: CreateRecipientInput, now: Date) {
  // Normalise here too (the DB requires lowercase), so callers that bypass the zod schema cannot store a mixed-case address.
  const email = raw.email ? normalizeEmail(raw.email) : null;
  if (raw.email && !email) throw new ScheduleValidationError("INVALID_EMAIL", "Enter a valid email address.");
  const input = { ...raw, email: email ?? undefined };
  if (input.email) {
    const byMail = await tx.recipient.findUnique({ where: { ownerId_email: { ownerId, email: input.email } } });
    if (byMail) return byMail;
  } else {
    const same = await tx.recipient.findFirst({ where: { ownerId, email: null, name: { equals: input.name, mode: "insensitive" }, timeZone: input.timeZone } });
    if (same) return same;
  }
  return tx.recipient.create({ data: { ownerId, name: input.name, timeZone: input.timeZone, email: input.email ?? null, senderAttestedAt: input.email ? now : null } });
}

export async function createRecipient(ownerId: string, input: CreateRecipientInput, now = new Date()): Promise<RecipientDto> {
  const { isKnownTimeZone } = await import("./time");
  if (!isKnownTimeZone(input.timeZone)) throw new ScheduleValidationError("INVALID_ZONE", "Choose a valid time zone.");
  const count = await db.recipient.count({ where: { ownerId } });
  if (count >= 200) throw new ScheduleValidationError("TOO_MANY_RECIPIENTS", "You've reached the limit of 200 saved recipients.");
  return rdto(await db.$transaction((tx) => upsertRecipient(tx, ownerId, input, now)));
}

export async function listRecipients(ownerId: string): Promise<RecipientDto[]> {
  return (await db.recipient.findMany({ where: { ownerId }, orderBy: [{ name: "asc" }], take: 200 })).map(rdto);
}

/**
 * Phase 3F (account deletion): cancels every schedule of the owner that has not been delivered — waiting, paused, awaiting confirmation
 * or needing an entitlement — and releases each reservation under the existing wallet rules (passes always return; allowance credit
 * only inside its period). PROCESSING rows are left to the worker, which refuses a closed account at publish and releases the credit.
 * Cancelled rows are terminal, so no later recovery can restore them.
 */
export async function cancelAllForOwner(tx: Tx, ownerId: string, now: Date): Promise<number> {
  const rows = await tx.$queryRaw<{ id: string; reservationId: string; cardId: string; accountId: string }[]>`
    SELECT d.id::text, d."reservationId"::text AS "reservationId", d."cardId"::text AS "cardId", r."accountId"::text AS "accountId"
      FROM "ScheduledDelivery" d JOIN "CreditReservation" r ON r.id = d."reservationId"
     WHERE d."ownerId" = ${ownerId}::uuid AND d.status::text = ANY(${HOLDABLE}::text[]) ORDER BY d.id FOR UPDATE OF d`;
  for (const r of rows) {
    await tx.$executeRaw`UPDATE "ScheduledDelivery" SET status = 'CANCELLED', "cancelledAt" = ${now}, "holdReason" = NULL, "updatedAt" = ${now}, version = version + 1 WHERE id = ${r.id}::uuid`;
    await settleReservation(tx, r.accountId, r.reservationId, "RELEASE", { now });
    await tx.$executeRaw`UPDATE "Card" SET status = 'CANCELLED' WHERE id = ${r.cardId}::uuid AND status = 'SCHEDULED'`;
  }
  return rows.length;
}
