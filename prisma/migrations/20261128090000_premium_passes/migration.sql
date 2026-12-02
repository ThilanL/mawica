-- Stripe Phase 3A: purchased premium passes in the existing append-only wallet ledger. Additive: two enum values, two new ledger
-- kinds (with the delta rule extended for them only), two new tables. No existing row is changed.

-- CreateEnum
CREATE TYPE "PremiumPassStatus" AS ENUM ('AVAILABLE', 'HELD', 'REDEEMED', 'REFUND_PENDING', 'REFUNDED');

-- CreateEnum
CREATE TYPE "PremiumPassEventKind" AS ENUM ('PURCHASED', 'EARMARK_RELEASED', 'HELD', 'RELEASED', 'REDEEMED', 'REDEMPTION_REVERSED', 'REFUND_PENDING', 'REFUND_FAILED', 'REFUNDED', 'ADJUSTED');

-- CreateEnum
CREATE TYPE "AuditActorType" AS ENUM ('SYSTEM', 'CUSTOMER', 'STAFF');

-- AlterEnum
ALTER TYPE "GrantUnit" ADD VALUE IF NOT EXISTS 'PREMIUM_PASS';

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "LedgerKind" ADD VALUE IF NOT EXISTS 'REFUND_HOLD';
ALTER TYPE "LedgerKind" ADD VALUE IF NOT EXISTS 'REFUND_RELEASE';

-- CreateTable
CREATE TABLE "PremiumPass" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "accountId" UUID NOT NULL,
    "grantId" UUID NOT NULL,
    "orderId" UUID NOT NULL,
    "ordinal" INTEGER NOT NULL,
    "status" "PremiumPassStatus" NOT NULL DEFAULT 'AVAILABLE',
    "intentRef" VARCHAR(64),
    "intentExpiresAt" TIMESTAMPTZ(3),
    "reservationId" UUID,
    "purchasedAt" TIMESTAMPTZ(3) NOT NULL,
    "redeemedAt" TIMESTAMPTZ(3),
    "refundPendingAt" TIMESTAMPTZ(3),
    "refundedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "PremiumPass_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PremiumPassEvent" (
    "id" BIGSERIAL NOT NULL,
    "passId" UUID NOT NULL,
    "kind" "PremiumPassEventKind" NOT NULL,
    "actorType" "AuditActorType" NOT NULL,
    "actorId" VARCHAR(80),
    "reason" VARCHAR(120),
    "evidenceRef" VARCHAR(120),
    "ledgerEntryId" BIGINT,
    "reservationId" UUID,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PremiumPassEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "PremiumPass_grantId_key" ON "PremiumPass"("grantId");

-- CreateIndex
CREATE INDEX "PremiumPass_accountId_status_idx" ON "PremiumPass"("accountId", "status");

-- CreateIndex
CREATE INDEX "PremiumPass_accountId_intentRef_idx" ON "PremiumPass"("accountId", "intentRef");

-- CreateIndex
CREATE UNIQUE INDEX "PremiumPass_orderId_ordinal_key" ON "PremiumPass"("orderId", "ordinal");

-- CreateIndex
CREATE INDEX "PremiumPassEvent_passId_createdAt_idx" ON "PremiumPassEvent"("passId", "createdAt");

-- AddForeignKey
ALTER TABLE "PremiumPass" ADD CONSTRAINT "PremiumPass_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "CreditAccount"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PremiumPass" ADD CONSTRAINT "PremiumPass_grantId_fkey" FOREIGN KEY ("grantId") REFERENCES "CreditGrant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PremiumPass" ADD CONSTRAINT "PremiumPass_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "BillingOrder"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PremiumPass" ADD CONSTRAINT "PremiumPass_reservationId_fkey" FOREIGN KEY ("reservationId") REFERENCES "CreditReservation"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PremiumPassEvent" ADD CONSTRAINT "PremiumPassEvent_passId_fkey" FOREIGN KEY ("passId") REFERENCES "PremiumPass"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- ===================== Hand-written guarantees (Prisma cannot express these) =====================

-- Ledger delta sign by kind: identical rules for every existing kind, plus the two new pass-refund kinds.
-- (New enum values are compared as text: PostgreSQL does not allow using a value added in the same transaction as an enum literal.)
ALTER TABLE "LedgerEntry" DROP CONSTRAINT ledger_delta_by_kind;
ALTER TABLE "LedgerEntry" ADD CONSTRAINT ledger_delta_by_kind CHECK (
     (kind IN ('GRANT','REFUND') AND delta > 0)
  OR (kind IN ('RESERVE','EXPIRE') AND delta < 0)
  OR (kind = 'RELEASE' AND delta >= 0)
  OR (kind = 'COMMIT' AND delta = 0)
  OR  kind = 'ADJUST'
  OR (kind::text = 'REFUND_HOLD' AND delta < 0)
  OR (kind::text = 'REFUND_RELEASE' AND delta > 0));

-- A pass grant is exactly one purchased, never-expiring credit.
ALTER TABLE "CreditGrant" ADD CONSTRAINT credit_grant_premium_pass_shape CHECK (unit::text <> 'PREMIUM_PASS' OR (source = 'PURCHASE' AND amount = 1 AND "validTo" IS NULL));

-- Pass row consistency.
ALTER TABLE "PremiumPass" ADD CONSTRAINT premium_pass_ordinal_pos CHECK (ordinal >= 1);
ALTER TABLE "PremiumPass" ADD CONSTRAINT premium_pass_intent_pair CHECK (("intentRef" IS NULL) = ("intentExpiresAt" IS NULL));
ALTER TABLE "PremiumPass" ADD CONSTRAINT premium_pass_reservation_by_status CHECK ((status IN ('HELD','REDEEMED')) = ("reservationId" IS NOT NULL));
ALTER TABLE "PremiumPass" ADD CONSTRAINT premium_pass_redeemed_at CHECK (status <> 'REDEEMED' OR "redeemedAt" IS NOT NULL);
ALTER TABLE "PremiumPass" ADD CONSTRAINT premium_pass_refund_pending_at CHECK (status NOT IN ('REFUND_PENDING','REFUNDED') OR "refundPendingAt" IS NOT NULL);
ALTER TABLE "PremiumPass" ADD CONSTRAINT premium_pass_refunded_at CHECK ((status = 'REFUNDED') = ("refundedAt" IS NOT NULL));

-- Lifecycle: only approved transitions; purchase identity is immutable; an earmark can only be released (never added or moved);
-- REFUNDED is terminal; pass rows are never deleted (a retention purge must opt in like the ledger: SET LOCAL mawica.ledger_purge = 'on').
CREATE FUNCTION premium_pass_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF current_setting('mawica.ledger_purge', true) = 'on' THEN RETURN OLD; END IF;
    RAISE EXCEPTION 'PremiumPass rows are never deleted' USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW."accountId" <> OLD."accountId" OR NEW."grantId" <> OLD."grantId" OR NEW."orderId" <> OLD."orderId" OR NEW.ordinal <> OLD.ordinal OR NEW."purchasedAt" <> OLD."purchasedAt" THEN
    RAISE EXCEPTION 'premium pass purchase identity is immutable' USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.status = 'REFUNDED' THEN
    RAISE EXCEPTION 'premium pass % is refunded (terminal)', OLD.id USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW."intentRef" IS NOT NULL AND NEW."intentRef" IS DISTINCT FROM OLD."intentRef" THEN
    RAISE EXCEPTION 'a premium pass earmark can only be released' USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW.status <> OLD.status AND NOT (
       (OLD.status = 'AVAILABLE'      AND NEW.status IN ('HELD','REFUND_PENDING'))
    OR (OLD.status = 'HELD'           AND NEW.status IN ('AVAILABLE','REDEEMED'))
    OR (OLD.status = 'REDEEMED'       AND NEW.status = 'AVAILABLE')
    OR (OLD.status = 'REFUND_PENDING' AND NEW.status IN ('AVAILABLE','REFUNDED'))) THEN
    RAISE EXCEPTION 'premium pass transition % -> % is not allowed', OLD.status, NEW.status USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER premium_pass_transition BEFORE UPDATE OR DELETE ON "PremiumPass" FOR EACH ROW EXECUTE FUNCTION premium_pass_guard();

-- Append-only audit trail (same purge opt-in as the ledger).
CREATE FUNCTION premium_pass_event_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('mawica.ledger_purge', true) = 'on' THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NULL;
  END IF;
  RAISE EXCEPTION 'PremiumPassEvent is append-only (% blocked)', TG_OP USING ERRCODE = 'restrict_violation';
END $$;
CREATE TRIGGER premium_pass_event_no_mutation BEFORE UPDATE OR DELETE ON "PremiumPassEvent" FOR EACH ROW EXECUTE FUNCTION premium_pass_event_append_only();
CREATE TRIGGER premium_pass_event_no_truncate BEFORE TRUNCATE ON "PremiumPassEvent" FOR EACH STATEMENT EXECUTE FUNCTION premium_pass_event_append_only();
