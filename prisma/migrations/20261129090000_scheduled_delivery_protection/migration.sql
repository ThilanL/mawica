-- Stripe Phase 3E: scheduled-delivery protection. Additive: two schedule statuses, hold/history columns, in-app notification fields,
-- constraints, and replacements of two guard functions (same rules plus the declared exceptions below). No existing row changes.

-- AlterEnum (IF NOT EXISTS: safe to re-apply; the new values are only compared as text below, never used in this transaction)
ALTER TYPE "ScheduleStatus" ADD VALUE IF NOT EXISTS 'PAUSED';
ALTER TYPE "ScheduleStatus" ADD VALUE IF NOT EXISTS 'AWAITING_CONFIRMATION';

-- AlterEnum
ALTER TYPE "NotificationIntentKind" ADD VALUE IF NOT EXISTS 'SCHEDULED_DELIVERIES_PAUSED';
ALTER TYPE "NotificationIntentKind" ADD VALUE IF NOT EXISTS 'SCHEDULED_DELIVERIES_RESUMED';
ALTER TYPE "NotificationIntentKind" ADD VALUE IF NOT EXISTS 'OVERDUE_CARDS_NEED_CONFIRMATION';
ALTER TYPE "NotificationIntentKind" ADD VALUE IF NOT EXISTS 'CARD_NEEDS_ENTITLEMENT';

-- AlterTable
ALTER TABLE "ScheduledDelivery" ADD COLUMN     "confirmedAt" TIMESTAMPTZ(3),
ADD COLUMN     "holdReason" VARCHAR(30),
ADD COLUMN     "holdRef" VARCHAR(200),
ADD COLUMN     "lastPauseReason" VARCHAR(30),
ADD COLUMN     "originalDeliverAtUtc" TIMESTAMPTZ(3),
ADD COLUMN     "pausedAt" TIMESTAMPTZ(3),
ADD COLUMN     "resumedAt" TIMESTAMPTZ(3),
ADD COLUMN     "supersededReservationId" UUID;

-- AlterTable
ALTER TABLE "NotificationIntent" ADD COLUMN     "acknowledgedAt" TIMESTAMPTZ(3),
ADD COLUMN     "reason" VARCHAR(30);


-- ===================== Hand-written guarantees (Prisma cannot express these) =====================

-- A hold always says why, and only held schedules have a hold reason.
-- (COALESCE: a NULL reason must make the check FALSE, never unknown.)
ALTER TABLE "ScheduledDelivery" ADD CONSTRAINT scheduled_delivery_hold_reason CHECK (COALESCE(
     (status::text = 'PAUSED' AND "holdReason" IS NOT NULL AND "holdReason" IN ('SUSPENDED','RENEWAL_UNVERIFIED') AND "pausedAt" IS NOT NULL AND "holdRef" IS NOT NULL)
  OR (status::text = 'AWAITING_CONFIRMATION' AND "holdReason" IS NOT NULL AND "holdReason" IN ('OVERDUE','NEEDS_ENTITLEMENT'))
  OR (status::text NOT IN ('PAUSED','AWAITING_CONFIRMATION') AND "holdReason" IS NULL), false));
ALTER TABLE "ScheduledDelivery" ADD CONSTRAINT scheduled_delivery_last_pause_reason CHECK ("lastPauseReason" IS NULL OR "lastPauseReason" IN ('SUSPENDED','RENEWAL_UNVERIFIED'));

-- State machine (replaces the delivery-engine function: same rules, plus the Phase 3E moves). Legal moves:
--   SCHEDULED  -> PROCESSING | CANCELLED | PAUSED
--   PROCESSING -> PUBLISHED | FAILED | SCHEDULED | PAUSED | AWAITING_CONFIRMATION   (the dispatch gate)
--   PAUSED     -> SCHEDULED | AWAITING_CONFIRMATION | CANCELLED                     (release / customer cancel)
--   AWAITING_CONFIRMATION -> SCHEDULED | CANCELLED                                  (explicit customer confirmation / cancel)
-- PUBLISHED, FAILED and CANCELLED stay terminal. Time fields may change only while SCHEDULED or PAUSED, or together with a status change.
-- The reservation link is immutable EXCEPT the declared Unlimited re-check: inside the transaction mawica.entitlement_swap names the
-- old reservation, which must be the account's HELD Unlimited usage record; the new one must be a HELD credit/pass reservation of the
-- same account for this card, and the old id is recorded in supersededReservationId.
CREATE OR REPLACE FUNCTION scheduled_delivery_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE ok boolean;
BEGIN
  IF NEW."ownerId" <> OLD."ownerId" OR NEW."cardId" <> OLD."cardId"
     OR NEW."idempotencyKey" <> OLD."idempotencyKey" OR NEW."requestHash" <> OLD."requestHash" OR NEW.channel <> OLD.channel THEN
    RAISE EXCEPTION 'scheduled delivery identity fields are immutable' USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW."reservationId" <> OLD."reservationId" THEN
    SELECT (current_setting('mawica.entitlement_swap', true) = OLD."reservationId"::text)
       AND NEW."supersededReservationId" = OLD."reservationId"
       AND EXISTS (SELECT 1 FROM "CreditReservation" o WHERE o.id = OLD."reservationId" AND o.unlimited AND o."cardId" IS NULL)
       AND EXISTS (SELECT 1 FROM "CreditReservation" n JOIN "CreditReservation" o ON o.id = OLD."reservationId"
                    WHERE n.id = NEW."reservationId" AND NOT n.unlimited AND n.status = 'HELD' AND n."accountId" = o."accountId" AND n."cardId" = NEW."cardId")
      INTO ok;
    IF NOT coalesce(ok, false) THEN
      RAISE EXCEPTION 'scheduled delivery identity fields are immutable' USING ERRCODE = 'restrict_violation';
    END IF;
  END IF;
  IF NEW.status <> OLD.status AND NOT (
       (OLD.status::text = 'SCHEDULED'  AND NEW.status::text IN ('PROCESSING', 'CANCELLED', 'PAUSED'))
    OR (OLD.status::text = 'PROCESSING' AND NEW.status::text IN ('PUBLISHED', 'FAILED', 'SCHEDULED', 'PAUSED', 'AWAITING_CONFIRMATION'))
    OR (OLD.status::text = 'PAUSED'     AND NEW.status::text IN ('SCHEDULED', 'AWAITING_CONFIRMATION', 'CANCELLED'))
    OR (OLD.status::text = 'AWAITING_CONFIRMATION' AND NEW.status::text IN ('SCHEDULED', 'CANCELLED'))) THEN
    RAISE EXCEPTION 'illegal schedule transition % -> %', OLD.status, NEW.status USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.status = 'SCHEDULED' AND NEW.status = 'PROCESSING' AND NEW."attemptCount" <= OLD."attemptCount" THEN
    RAISE EXCEPTION 'a claim must start a new attempt' USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.status = 'PROCESSING' AND NEW.status = 'PROCESSING' AND NEW."leaseToken" IS DISTINCT FROM OLD."leaseToken" THEN
    RAISE EXCEPTION 'the fencing token cannot change while a claim is held' USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.status::text NOT IN ('SCHEDULED', 'PAUSED') AND NEW.status = OLD.status AND
     (NEW."deliverAtUtc" <> OLD."deliverAtUtc" OR NEW."timeZone" <> OLD."timeZone" OR NEW."localDate" <> OLD."localDate"
      OR NEW."localTime" <> OLD."localTime" OR NEW."utcOffsetMinutes" <> OLD."utcOffsetMinutes") THEN
    RAISE EXCEPTION 'a % schedule cannot be changed', OLD.status USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD."originalDeliverAtUtc" IS NOT NULL AND NEW."originalDeliverAtUtc" IS DISTINCT FROM OLD."originalDeliverAtUtc" THEN
    RAISE EXCEPTION 'the original delivery time is kept once recorded' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END $$;

-- Reservations (replaces the Phase 3B function: same rules) plus ONE declared exception: the Unlimited usage record named by
-- mawica.entitlement_swap may be detached from its card (while still HELD) so a credit/pass reservation can take its place.
CREATE OR REPLACE FUNCTION credit_reservation_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status <> 'HELD' THEN
    RAISE EXCEPTION 'reservation % is already %', OLD.id, OLD.status USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW."accountId" <> OLD."accountId" OR NEW."idempotencyKey" <> OLD."idempotencyKey" OR NEW."requestHash" <> OLD."requestHash" OR NEW.premium <> OLD.premium OR NEW.unlimited <> OLD.unlimited THEN
    RAISE EXCEPTION 'reservation identity fields are immutable' USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD."cardId" IS NOT NULL AND NEW."cardId" IS DISTINCT FROM OLD."cardId"
     AND NOT (NEW."cardId" IS NULL AND OLD.unlimited AND current_setting('mawica.entitlement_swap', true) = OLD.id::text) THEN
    RAISE EXCEPTION 'reservation card is immutable' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END $$;

-- In-app notifications: still never sent externally (the Phase 3C CHECK on sentAt stays). The reason is a closed set; identity fields of
-- an intent are immutable; only acknowledgedAt may be set (once).
ALTER TABLE "NotificationIntent" ADD CONSTRAINT notification_intent_reason CHECK ("reason" IS NULL OR "reason" IN ('SUSPENDED','RENEWAL_UNVERIFIED','RECOVERED','GRACE','MEMBERSHIP_ENDED','UNLIMITED_ENDED'));
CREATE FUNCTION notification_intent_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF current_setting('mawica.ledger_purge', true) = 'on' THEN RETURN OLD; END IF;
    RAISE EXCEPTION 'NotificationIntent rows are kept' USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW."accountId" <> OLD."accountId" OR NEW.kind <> OLD.kind OR NEW."dedupeKey" <> OLD."dedupeKey" OR NEW."subjectRef" IS DISTINCT FROM OLD."subjectRef"
     OR NEW."createdAt" <> OLD."createdAt" OR NEW.reason IS DISTINCT FROM OLD.reason THEN
    RAISE EXCEPTION 'notification identity fields are immutable' USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD."acknowledgedAt" IS NOT NULL AND NEW."acknowledgedAt" IS DISTINCT FROM OLD."acknowledgedAt" THEN
    RAISE EXCEPTION 'a notification is acknowledged once' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER notification_intent_no_mutation BEFORE UPDATE OR DELETE ON "NotificationIntent" FOR EACH ROW EXECUTE FUNCTION notification_intent_guard();
