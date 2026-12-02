-- Stripe Phase 3C: subscription lifecycle and 72-hour grace. Additive: three nullable columns, two enums, two append-only/outbox tables,
-- constraints and a transition trigger. No existing row changes.

-- CreateEnum
CREATE TYPE "SubscriptionLifecycleKind" AS ENUM ('FACT_RECEIVED', 'ACTIVATED', 'PAYMENT_PENDING', 'INITIAL_PAYMENT_FAILED', 'RENEWED', 'RENEWAL_FAILED', 'GRACE_STARTED', 'SUSPENDED', 'RECOVERED', 'CANCELLATION_SCHEDULED', 'CANCELLATION_REVOKED', 'EXPIRED', 'ENDED', 'STALE_IGNORED');

-- CreateEnum
CREATE TYPE "NotificationIntentKind" AS ENUM ('SUBSCRIPTION_ACTIVATED', 'RENEWAL_SUCCEEDED', 'RENEWAL_PAYMENT_FAILED', 'GRACE_STARTED', 'MEMBERSHIP_SUSPENDED', 'PAYMENT_RECOVERED', 'CANCELLATION_SCHEDULED', 'MEMBERSHIP_EXPIRED');

-- AlterTable
ALTER TABLE "BillingSubscription" ADD COLUMN     "endedAt" TIMESTAMPTZ(3),
ADD COLUMN     "endedReason" VARCHAR(40),
ADD COLUMN     "graceStartedAt" TIMESTAMPTZ(3);

-- CreateTable
CREATE TABLE "SubscriptionLifecycleEvent" (
    "id" BIGSERIAL NOT NULL,
    "subscriptionId" UUID NOT NULL,
    "accountId" UUID NOT NULL,
    "kind" "SubscriptionLifecycleKind" NOT NULL,
    "dedupeKey" VARCHAR(200) NOT NULL,
    "fromState" VARCHAR(20),
    "toState" VARCHAR(20),
    "invoiceRef" VARCHAR(255),
    "coveredFrom" TIMESTAMPTZ(3),
    "coveredTo" TIMESTAMPTZ(3),
    "occurredAt" TIMESTAMPTZ(3) NOT NULL,
    "recordedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "detail" VARCHAR(120),

    CONSTRAINT "SubscriptionLifecycleEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "NotificationIntent" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "accountId" UUID NOT NULL,
    "kind" "NotificationIntentKind" NOT NULL,
    "dedupeKey" VARCHAR(200) NOT NULL,
    "subjectRef" VARCHAR(255),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sentAt" TIMESTAMPTZ(3),

    CONSTRAINT "NotificationIntent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "SubscriptionLifecycleEvent_accountId_occurredAt_idx" ON "SubscriptionLifecycleEvent"("accountId", "occurredAt");

-- CreateIndex
CREATE UNIQUE INDEX "SubscriptionLifecycleEvent_subscriptionId_dedupeKey_kind_key" ON "SubscriptionLifecycleEvent"("subscriptionId", "dedupeKey", "kind");

-- CreateIndex
CREATE UNIQUE INDEX "NotificationIntent_dedupeKey_key" ON "NotificationIntent"("dedupeKey");

-- CreateIndex
CREATE INDEX "NotificationIntent_accountId_createdAt_idx" ON "NotificationIntent"("accountId", "createdAt");

-- AddForeignKey
ALTER TABLE "SubscriptionLifecycleEvent" ADD CONSTRAINT "SubscriptionLifecycleEvent_subscriptionId_fkey" FOREIGN KEY ("subscriptionId") REFERENCES "BillingSubscription"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- ===================== Hand-written guarantees (Prisma cannot express these) =====================

-- Deterministic backfill so the new constraints hold for rows written before this migration (none exist outside test databases in
-- E1): an ended subscription records a generic end reason at its last update; an existing grace deadline implies its start.
UPDATE "BillingSubscription" SET "endedReason" = 'BILLING_ENDED', "endedAt" = COALESCE("canceledAt", "updatedAt") WHERE "entitlementState" = 'ENDED' AND "endedReason" IS NULL;
UPDATE "BillingSubscription" SET "graceStartedAt" = "graceEndsAt" - interval '72 hours' WHERE "graceEndsAt" IS NOT NULL AND "graceStartedAt" IS NULL;

-- Grace is fixed at exactly 72 hours from the first verified failed renewal, and a GRACE row always knows its episode.
ALTER TABLE "BillingSubscription" ADD CONSTRAINT billing_subscription_grace_fixed_72h CHECK ("graceEndsAt" IS NULL OR ("graceStartedAt" IS NOT NULL AND "graceEndsAt" = "graceStartedAt" + interval '72 hours'));
ALTER TABLE "BillingSubscription" ADD CONSTRAINT billing_subscription_grace_fields CHECK ("entitlementState" <> 'GRACE' OR ("graceStartedAt" IS NOT NULL AND "graceEndsAt" IS NOT NULL AND "graceInvoiceId" IS NOT NULL));
ALTER TABLE "BillingSubscription" ADD CONSTRAINT billing_subscription_ended_fields CHECK (("entitlementState" = 'ENDED') = ("endedReason" IS NOT NULL AND "endedAt" IS NOT NULL));
ALTER TABLE "BillingSubscription" ADD CONSTRAINT billing_subscription_ended_reason CHECK ("endedReason" IS NULL OR "endedReason" IN ('CANCELLED_AT_PERIOD_END','INITIAL_PAYMENT_FAILED','BILLING_ENDED','ACCOUNT_DELETED'));

-- Lifecycle transitions: ENDED is terminal; paid coverage never moves backwards; the billing anchor is fixed once set.
CREATE FUNCTION billing_subscription_lifecycle_guard() RETURNS trigger LANGUAGE plpgsql AS $$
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
    RAISE EXCEPTION 'the billing anchor is fixed once set' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER billing_subscription_lifecycle BEFORE UPDATE ON "BillingSubscription" FOR EACH ROW EXECUTE FUNCTION billing_subscription_lifecycle_guard();

-- Lifecycle audit is append-only (same purge opt-in as the ledger).
CREATE FUNCTION subscription_lifecycle_event_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('mawica.ledger_purge', true) = 'on' THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NULL;
  END IF;
  RAISE EXCEPTION 'SubscriptionLifecycleEvent is append-only (% blocked)', TG_OP USING ERRCODE = 'restrict_violation';
END $$;
CREATE TRIGGER subscription_lifecycle_event_no_mutation BEFORE UPDATE OR DELETE ON "SubscriptionLifecycleEvent" FOR EACH ROW EXECUTE FUNCTION subscription_lifecycle_event_append_only();
CREATE TRIGGER subscription_lifecycle_event_no_truncate BEFORE TRUNCATE ON "SubscriptionLifecycleEvent" FOR EACH STATEMENT EXECUTE FUNCTION subscription_lifecycle_event_append_only();

-- Phase 3C sends nothing: an intent can never be marked sent until a reviewed migration enables a channel.
ALTER TABLE "NotificationIntent" ADD CONSTRAINT notification_intent_not_sent_phase3c CHECK ("sentAt" IS NULL);
