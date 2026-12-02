-- Stripe Phase 3D: subscription switching. Additive: one table, three enums, six audit enum values (idempotent), constraints, a status
-- trigger, and a NARROW exception to the fixed-billing-anchor rule for verified interval changes only. No existing row changes.

-- CreateEnum
CREATE TYPE "SubscriptionChangeKind" AS ENUM ('ACTIVATION', 'UPGRADE', 'DOWNGRADE', 'INTERVAL_CHANGE', 'TO_FREE');

-- CreateEnum
CREATE TYPE "SubscriptionChangeStatus" AS ENUM ('REQUESTED', 'AWAITING_SETTLEMENT', 'SCHEDULED', 'APPLIED', 'FAILED', 'CANCELLED', 'SUPERSEDED');

-- CreateEnum
CREATE TYPE "SettlementKind" AS ENUM ('CHARGE', 'CREDIT', 'ZERO');

-- AlterEnum


ALTER TYPE "SubscriptionLifecycleKind" ADD VALUE IF NOT EXISTS 'CHANGE_REQUESTED';
ALTER TYPE "SubscriptionLifecycleKind" ADD VALUE IF NOT EXISTS 'CHANGE_SCHEDULED';
ALTER TYPE "SubscriptionLifecycleKind" ADD VALUE IF NOT EXISTS 'CHANGE_APPLIED';
ALTER TYPE "SubscriptionLifecycleKind" ADD VALUE IF NOT EXISTS 'CHANGE_FAILED';
ALTER TYPE "SubscriptionLifecycleKind" ADD VALUE IF NOT EXISTS 'CHANGE_CANCELLED';
ALTER TYPE "SubscriptionLifecycleKind" ADD VALUE IF NOT EXISTS 'CHANGE_SUPERSEDED';

-- CreateTable
CREATE TABLE "SubscriptionChange" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "subscriptionId" UUID NOT NULL,
    "accountId" UUID NOT NULL,
    "kind" "SubscriptionChangeKind" NOT NULL,
    "status" "SubscriptionChangeStatus" NOT NULL DEFAULT 'REQUESTED',
    "requestKey" VARCHAR(80) NOT NULL,
    "fromPlan" VARCHAR(40) NOT NULL,
    "fromInterval" "BillingInterval" NOT NULL,
    "toPlan" VARCHAR(40) NOT NULL,
    "toInterval" "BillingInterval" NOT NULL,
    "effectiveMode" VARCHAR(12) NOT NULL,
    "effectiveAt" TIMESTAMPTZ(3),
    "settlementFactId" VARCHAR(150),
    "settlementInvoiceRef" VARCHAR(255),
    "settlementKind" "SettlementKind",
    "settlementAmountMinor" INTEGER,
    "settlementCurrency" CHAR(3),
    "anchorBefore" TIMESTAMPTZ(3),
    "anchorAfter" TIMESTAMPTZ(3),
    "carryTotal" INTEGER NOT NULL DEFAULT 0,
    "carryPremium" INTEGER NOT NULL DEFAULT 0,
    "carryPeriodStart" TIMESTAMPTZ(3),
    "failureReason" VARCHAR(60),
    "appliedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "SubscriptionChange_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "SubscriptionChange_accountId_createdAt_idx" ON "SubscriptionChange"("accountId", "createdAt");

-- CreateIndex
CREATE INDEX "SubscriptionChange_subscriptionId_status_idx" ON "SubscriptionChange"("subscriptionId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "SubscriptionChange_subscriptionId_requestKey_key" ON "SubscriptionChange"("subscriptionId", "requestKey");

-- AddForeignKey
ALTER TABLE "SubscriptionChange" ADD CONSTRAINT "SubscriptionChange_subscriptionId_fkey" FOREIGN KEY ("subscriptionId") REFERENCES "BillingSubscription"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- ===================== Hand-written guarantees (Prisma cannot express these) =====================

-- At most one open change per subscription: no conflicting upgrades/downgrades; a replacement supersedes the old one first.
CREATE UNIQUE INDEX "SubscriptionChange_one_open_per_subscription" ON "SubscriptionChange"("subscriptionId") WHERE status IN ('REQUESTED','AWAITING_SETTLEMENT','SCHEDULED');

-- Settlement: AUD integer minor units; the kind matches the sign; a settled change always has its verified fact.
ALTER TABLE "SubscriptionChange" ADD CONSTRAINT subscription_change_currency_aud CHECK ("settlementCurrency" IS NULL OR "settlementCurrency" = 'aud');
ALTER TABLE "SubscriptionChange" ADD CONSTRAINT subscription_change_settlement_sign CHECK ("settlementKind" IS NULL OR ("settlementAmountMinor" IS NOT NULL AND (("settlementKind" = 'CHARGE' AND "settlementAmountMinor" > 0) OR ("settlementKind" = 'CREDIT' AND "settlementAmountMinor" < 0) OR ("settlementKind" = 'ZERO' AND "settlementAmountMinor" = 0))));
ALTER TABLE "SubscriptionChange" ADD CONSTRAINT subscription_change_settlement_fact CHECK ("settlementKind" IS NULL OR "settlementFactId" IS NOT NULL);
ALTER TABLE "SubscriptionChange" ADD CONSTRAINT subscription_change_carry_nonneg CHECK ("carryTotal" >= 0 AND "carryPremium" >= 0 AND "carryPremium" <= "carryTotal"); -- every premium send also uses a regular send
ALTER TABLE "SubscriptionChange" ADD CONSTRAINT subscription_change_mode CHECK ("effectiveMode" IN ('IMMEDIATE','AT_RENEWAL') AND ("effectiveMode" <> 'AT_RENEWAL' OR "effectiveAt" IS NOT NULL));
ALTER TABLE "SubscriptionChange" ADD CONSTRAINT subscription_change_applied_at CHECK ((status = 'APPLIED') = ("appliedAt" IS NOT NULL));
ALTER TABLE "SubscriptionChange" ADD CONSTRAINT subscription_change_corporate_deferred CHECK ("fromPlan" <> 'corporate' AND "toPlan" <> 'corporate'); -- P3-5: Phase 5

-- Change lifecycle: only these transitions; identity, plans and an applied carry are immutable; terminal states stay terminal.
CREATE FUNCTION subscription_change_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'SubscriptionChange rows are never deleted' USING ERRCODE = 'restrict_violation'; END IF;
  IF NEW."subscriptionId" <> OLD."subscriptionId" OR NEW."accountId" <> OLD."accountId" OR NEW.kind <> OLD.kind OR NEW."requestKey" <> OLD."requestKey"
     OR NEW."fromPlan" <> OLD."fromPlan" OR NEW."fromInterval" <> OLD."fromInterval" OR NEW."toPlan" <> OLD."toPlan" OR NEW."toInterval" <> OLD."toInterval" THEN
    RAISE EXCEPTION 'subscription change identity is immutable' USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.status IN ('APPLIED','FAILED','CANCELLED','SUPERSEDED') THEN
    RAISE EXCEPTION 'subscription change % is % (terminal)', OLD.id, OLD.status USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW.status <> OLD.status AND NOT (
       (OLD.status = 'REQUESTED'           AND NEW.status IN ('AWAITING_SETTLEMENT','SCHEDULED','CANCELLED','SUPERSEDED','FAILED'))
    OR (OLD.status = 'AWAITING_SETTLEMENT' AND NEW.status IN ('SCHEDULED','APPLIED','FAILED','CANCELLED','SUPERSEDED'))
    OR (OLD.status = 'SCHEDULED'           AND NEW.status IN ('APPLIED','FAILED','CANCELLED','SUPERSEDED'))) THEN
    RAISE EXCEPTION 'subscription change transition % -> % is not allowed', OLD.status, NEW.status USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER subscription_change_transition BEFORE UPDATE OR DELETE ON "SubscriptionChange" FOR EACH ROW EXECUTE FUNCTION subscription_change_guard();

-- Subscription lifecycle guard: unchanged rules, except ONE narrow exception to "the billing anchor is fixed once set" (P3-4):
-- the anchor may change only inside a transaction that declared a specific open INTERVAL_CHANGE (SET LOCAL
-- mawica.anchor_change = '<change id>'), for that subscription, together with an actual interval change, to exactly the verified
-- new anchor recorded on that change. Any other anchor update is still refused.
CREATE OR REPLACE FUNCTION billing_subscription_lifecycle_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE change_ref text := current_setting('mawica.anchor_change', true);
BEGIN
  IF OLD."entitlementState" = 'ENDED' AND (NEW."entitlementState" <> 'ENDED' OR NEW."paidThrough" IS DISTINCT FROM OLD."paidThrough") THEN
    RAISE EXCEPTION 'subscription % has ended (terminal)', OLD.id USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW."entitlementState" <> OLD."entitlementState" AND NOT (
       (OLD."entitlementState" = 'PENDING'   AND NEW."entitlementState" IN ('ACTIVE','ENDED'))
    OR (OLD."entitlementState" = 'ACTIVE'    AND NEW."entitlementState" IN ('GRACE','SUSPENDED','ENDED'))
    OR (OLD."entitlementState" = 'GRACE'     AND NEW."entitlementState" IN ('ACTIVE','SUSPENDED','ENDED'))
    OR (OLD."entitlementState" = 'SUSPENDED' AND NEW."entitlementState" IN ('ACTIVE','ENDED'))) THEN
    RAISE EXCEPTION 'subscription transition % -> % is not allowed', OLD."entitlementState", NEW."entitlementState" USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD."paidThrough" IS NOT NULL AND (NEW."paidThrough" IS NULL OR NEW."paidThrough" < OLD."paidThrough") THEN
    RAISE EXCEPTION 'paid coverage cannot move backwards' USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD."billingAnchor" IS NOT NULL AND NEW."billingAnchor" IS DISTINCT FROM OLD."billingAnchor" THEN
    IF change_ref IS NULL OR change_ref = '' OR NEW.interval = OLD.interval OR NEW."billingAnchor" IS NULL OR NOT EXISTS (
         SELECT 1 FROM "SubscriptionChange" c
          WHERE c.id::text = change_ref AND c."subscriptionId" = NEW.id AND c.kind = 'INTERVAL_CHANGE'
            AND c.status IN ('AWAITING_SETTLEMENT','SCHEDULED') AND c."toInterval" = NEW.interval AND c."anchorAfter" = NEW."billingAnchor") THEN
      RAISE EXCEPTION 'the billing anchor is fixed once set (only a verified interval change may reset it)' USING ERRCODE = 'restrict_violation';
    END IF;
  END IF;
  RETURN NEW;
END $$;
