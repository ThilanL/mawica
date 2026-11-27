-- Stripe Phase 3B: membership allowance engine. Additive: one enum value, one column with a default, constraints and one index.
-- No existing row changes (existing reservations get unlimited = false, which is what they are).

-- AlterEnum (IF NOT EXISTS: idempotent; it can only skip a value with this exact name)
ALTER TYPE "GrantSource" ADD VALUE IF NOT EXISTS 'SUBSCRIPTION_PERIOD';

-- AlterTable
ALTER TABLE "CreditReservation" ADD COLUMN     "unlimited" BOOLEAN NOT NULL DEFAULT false;

-- ===================== Hand-written guarantees (Prisma cannot express these) =====================

-- Reservation lifecycle guard: unchanged rules, plus `unlimited` joins the immutable identity fields.
CREATE OR REPLACE FUNCTION credit_reservation_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status <> 'HELD' THEN
    RAISE EXCEPTION 'reservation % is already %', OLD.id, OLD.status USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW."accountId" <> OLD."accountId" OR NEW."idempotencyKey" <> OLD."idempotencyKey" OR NEW."requestHash" <> OLD."requestHash" OR NEW.premium <> OLD.premium OR NEW.unlimited <> OLD.unlimited THEN
    RAISE EXCEPTION 'reservation identity fields are immutable' USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD."cardId" IS NOT NULL AND NEW."cardId" IS DISTINCT FROM OLD."cardId" THEN
    RAISE EXCEPTION 'reservation card is immutable' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END $$;

-- Subscription allowance grants always have a period end and a reproducible "sub:" key.
ALTER TABLE "CreditGrant" ADD CONSTRAINT credit_grant_subscription_period_shape CHECK (source::text <> 'SUBSCRIPTION_PERIOD' OR ("validTo" IS NOT NULL AND "grantKey" LIKE 'sub:%'));

-- A paid entitlement state needs its billing anchor and verified paid coverage.
ALTER TABLE "BillingSubscription" ADD CONSTRAINT billing_subscription_paid_state_fields CHECK ("entitlementState" NOT IN ('ACTIVE','GRACE') OR ("billingAnchor" IS NOT NULL AND "paidThrough" IS NOT NULL));

-- At most one live (pending, active or grace) subscription per wallet: one effective paid membership, never two.
CREATE UNIQUE INDEX "BillingSubscription_one_live_per_account" ON "BillingSubscription"("accountId") WHERE "entitlementState" IN ('PENDING','ACTIVE','GRACE');
