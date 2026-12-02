-- Stripe Phase 3F: refunds, account deletion and financial record retention. Additive: five enums, six tables, one column, enum values,
-- constraints and guard triggers. No existing row changes. Every new financial table references the wallet with RESTRICT.

-- CreateEnum
CREATE TYPE "RefundSubject" AS ENUM ('PREMIUM_PASS', 'SUBSCRIPTION_PAYMENT', 'PAYMENT');
-- CreateEnum
CREATE TYPE "RefundBasis" AS ENUM ('VOLUNTARY_14_DAY', 'STATUTORY', 'DUPLICATE_PAYMENT', 'DEFECTIVE_SERVICE');
-- CreateEnum
CREATE TYPE "RefundStatus" AS ENUM ('REQUESTED', 'UNDER_REVIEW', 'APPROVED', 'REJECTED', 'AWAITING_PROVIDER', 'REFUNDED', 'FAILED', 'CANCELLED');
-- CreateEnum
CREATE TYPE "AccountDeletionStatus" AS ENUM ('REQUESTED', 'IDENTITY_CONFIRMED', 'ACCOUNT_RESTRICTED', 'BILLING_CANCELLATION_PENDING', 'FINANCIAL_RESOLUTION_PENDING', 'DATA_REMOVAL_PENDING', 'COMPLETED', 'RETRY_REQUIRED');
-- CreateEnum
CREATE TYPE "FinancialResolutionKind" AS ENUM ('REFUND_OPEN_AT_CLOSURE', 'REFUND_FAILED_AFTER_CLOSURE', 'PAYMENT_AFTER_CLOSURE', 'ARREARS_AT_CLOSURE');
-- AlterEnum
ALTER TYPE "PremiumPassStatus" ADD VALUE IF NOT EXISTS 'FORFEITED';
-- AlterEnum
ALTER TYPE "PremiumPassEventKind" ADD VALUE IF NOT EXISTS 'FORFEITED';
ALTER TYPE "PremiumPassEventKind" ADD VALUE IF NOT EXISTS 'STATUTORY_REFUNDED';
-- AlterTable
ALTER TABLE "CreditAccount" ADD COLUMN     "closedAt" TIMESTAMPTZ(3);
-- CreateTable
CREATE TABLE "RefundRequest" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "accountId" UUID NOT NULL,
    "subject" "RefundSubject" NOT NULL,
    "basis" "RefundBasis" NOT NULL,
    "status" "RefundStatus" NOT NULL DEFAULT 'REQUESTED',
    "requestKey" VARCHAR(80) NOT NULL,
    "passId" UUID,
    "orderId" UUID,
    "paymentId" UUID,
    "subscriptionId" UUID,
    "amountMinor" INTEGER NOT NULL,
    "currency" CHAR(3) NOT NULL DEFAULT 'aud',
    "purchasedAt" TIMESTAMPTZ(3) NOT NULL,
    "coverageFrom" TIMESTAMPTZ(3),
    "coverageTo" TIMESTAMPTZ(3),
    "requestedByType" "AuditActorType" NOT NULL,
    "requestedById" VARCHAR(80) NOT NULL,
    "requestReason" VARCHAR(300),
    "decidedByType" "AuditActorType",
    "decidedById" VARCHAR(80),
    "decidedByRole" VARCHAR(20),
    "decisionReason" VARCHAR(300),
    "evidenceRef" VARCHAR(200),
    "entitlementDecision" VARCHAR(20),
    "providerRefundRef" VARCHAR(255),
    "failureReason" VARCHAR(120),
    "requestedAt" TIMESTAMPTZ(3) NOT NULL,
    "decidedAt" TIMESTAMPTZ(3),
    "settledAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "RefundRequest_pkey" PRIMARY KEY ("id")
);
-- CreateTable
CREATE TABLE "RefundEvent" (
    "id" BIGSERIAL NOT NULL,
    "refundId" UUID NOT NULL,
    "fromStatus" VARCHAR(20),
    "toStatus" VARCHAR(20) NOT NULL,
    "actorType" "AuditActorType" NOT NULL,
    "actorId" VARCHAR(80) NOT NULL,
    "actorRole" VARCHAR(20),
    "reason" VARCHAR(300),
    "evidenceRef" VARCHAR(200),
    "factId" VARCHAR(150),
    "amountMinor" INTEGER,
    "occurredAt" TIMESTAMPTZ(3) NOT NULL,
    "recordedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "RefundEvent_pkey" PRIMARY KEY ("id")
);
-- CreateTable
CREATE TABLE "AccountDeletion" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "accountId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "reference" VARCHAR(20) NOT NULL,
    "status" "AccountDeletionStatus" NOT NULL DEFAULT 'REQUESTED',
    "resumeAt" "AccountDeletionStatus",
    "requestKey" VARCHAR(80) NOT NULL,
    "forfeitureAcknowledged" BOOLEAN NOT NULL DEFAULT false,
    "summary" JSONB NOT NULL,
    "requestedAt" TIMESTAMPTZ(3) NOT NULL,
    "identityConfirmedAt" TIMESTAMPTZ(3),
    "restrictedAt" TIMESTAMPTZ(3),
    "billingConfirmedAt" TIMESTAMPTZ(3),
    "financialRecordedAt" TIMESTAMPTZ(3),
    "dataRemovedAt" TIMESTAMPTZ(3),
    "completedAt" TIMESTAMPTZ(3),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lastError" VARCHAR(200),
    "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "AccountDeletion_pkey" PRIMARY KEY ("id")
);
-- CreateTable
CREATE TABLE "FinancialResolution" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "reference" VARCHAR(20) NOT NULL,
    "accountId" UUID NOT NULL,
    "deletionId" UUID,
    "kind" "FinancialResolutionKind" NOT NULL,
    "status" VARCHAR(10) NOT NULL DEFAULT 'OPEN',
    "dedupeKey" VARCHAR(200) NOT NULL,
    "refundId" UUID,
    "invoiceRef" VARCHAR(255),
    "subscriptionId" UUID,
    "amountMinor" INTEGER,
    "currency" CHAR(3) NOT NULL DEFAULT 'aud',
    "contactEmail" VARCHAR(254),
    "contactPurpose" VARCHAR(120),
    "contactRetainUntil" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolvedAt" TIMESTAMPTZ(3),
    "resolutionNote" VARCHAR(300),
    CONSTRAINT "FinancialResolution_pkey" PRIMARY KEY ("id")
);
-- CreateTable
CREATE TABLE "LegalHold" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "scope" VARCHAR(10) NOT NULL,
    "accountId" UUID,
    "refundId" UUID,
    "reason" VARCHAR(300) NOT NULL,
    "placedBy" VARCHAR(80) NOT NULL,
    "placedAt" TIMESTAMPTZ(3) NOT NULL,
    "releasedBy" VARCHAR(80),
    "releasedAt" TIMESTAMPTZ(3),
    CONSTRAINT "LegalHold_pkey" PRIMARY KEY ("id")
);
-- CreateTable
CREATE TABLE "RetentionRun" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "mode" VARCHAR(10) NOT NULL,
    "category" VARCHAR(40) NOT NULL,
    "cutoff" TIMESTAMPTZ(3) NOT NULL,
    "candidates" INTEGER NOT NULL,
    "deleted" INTEGER NOT NULL DEFAULT 0,
    "excluded" INTEGER NOT NULL DEFAULT 0,
    "planHash" VARCHAR(64) NOT NULL,
    "actorType" "AuditActorType" NOT NULL,
    "actorId" VARCHAR(80) NOT NULL,
    "outcome" VARCHAR(40) NOT NULL,
    "detail" VARCHAR(300),
    "startedAt" TIMESTAMPTZ(3) NOT NULL,
    "finishedAt" TIMESTAMPTZ(3),
    CONSTRAINT "RetentionRun_pkey" PRIMARY KEY ("id")
);
-- CreateIndex
CREATE INDEX "RefundRequest_accountId_createdAt_idx" ON "RefundRequest"("accountId", "createdAt");
-- CreateIndex
CREATE INDEX "RefundRequest_status_updatedAt_idx" ON "RefundRequest"("status", "updatedAt");
-- CreateIndex
CREATE UNIQUE INDEX "RefundRequest_accountId_requestKey_key" ON "RefundRequest"("accountId", "requestKey");
-- CreateIndex
CREATE INDEX "RefundEvent_refundId_id_idx" ON "RefundEvent"("refundId", "id");
-- CreateIndex
CREATE UNIQUE INDEX "RefundEvent_refundId_factId_key" ON "RefundEvent"("refundId", "factId");
-- CreateIndex
CREATE UNIQUE INDEX "AccountDeletion_reference_key" ON "AccountDeletion"("reference");
-- CreateIndex
CREATE INDEX "AccountDeletion_userId_idx" ON "AccountDeletion"("userId");
-- CreateIndex
CREATE INDEX "AccountDeletion_status_updatedAt_idx" ON "AccountDeletion"("status", "updatedAt");
-- CreateIndex
CREATE UNIQUE INDEX "AccountDeletion_accountId_requestKey_key" ON "AccountDeletion"("accountId", "requestKey");
-- CreateIndex
CREATE UNIQUE INDEX "FinancialResolution_dedupeKey_key" ON "FinancialResolution"("dedupeKey");
-- CreateIndex
CREATE INDEX "FinancialResolution_accountId_status_idx" ON "FinancialResolution"("accountId", "status");
-- CreateIndex
CREATE INDEX "FinancialResolution_reference_idx" ON "FinancialResolution"("reference");
-- CreateIndex
CREATE INDEX "LegalHold_accountId_idx" ON "LegalHold"("accountId");
-- CreateIndex
CREATE INDEX "LegalHold_refundId_idx" ON "LegalHold"("refundId");
-- CreateIndex
CREATE INDEX "RetentionRun_category_startedAt_idx" ON "RetentionRun"("category", "startedAt");
-- AddForeignKey
ALTER TABLE "RefundRequest" ADD CONSTRAINT "RefundRequest_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "CreditAccount"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
-- AddForeignKey
ALTER TABLE "RefundRequest" ADD CONSTRAINT "RefundRequest_passId_fkey" FOREIGN KEY ("passId") REFERENCES "PremiumPass"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
-- AddForeignKey
ALTER TABLE "RefundRequest" ADD CONSTRAINT "RefundRequest_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "BillingOrder"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
-- AddForeignKey
ALTER TABLE "RefundRequest" ADD CONSTRAINT "RefundRequest_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "BillingPayment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
-- AddForeignKey
ALTER TABLE "RefundRequest" ADD CONSTRAINT "RefundRequest_subscriptionId_fkey" FOREIGN KEY ("subscriptionId") REFERENCES "BillingSubscription"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
-- AddForeignKey
ALTER TABLE "RefundEvent" ADD CONSTRAINT "RefundEvent_refundId_fkey" FOREIGN KEY ("refundId") REFERENCES "RefundRequest"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
-- AddForeignKey
ALTER TABLE "AccountDeletion" ADD CONSTRAINT "AccountDeletion_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "CreditAccount"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
-- AddForeignKey
ALTER TABLE "FinancialResolution" ADD CONSTRAINT "FinancialResolution_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "CreditAccount"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
-- AddForeignKey
ALTER TABLE "FinancialResolution" ADD CONSTRAINT "FinancialResolution_deletionId_fkey" FOREIGN KEY ("deletionId") REFERENCES "AccountDeletion"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
-- AddForeignKey
ALTER TABLE "FinancialResolution" ADD CONSTRAINT "FinancialResolution_refundId_fkey" FOREIGN KEY ("refundId") REFERENCES "RefundRequest"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
-- AddForeignKey
ALTER TABLE "LegalHold" ADD CONSTRAINT "LegalHold_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "CreditAccount"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
-- AddForeignKey
ALTER TABLE "LegalHold" ADD CONSTRAINT "LegalHold_refundId_fkey" FOREIGN KEY ("refundId") REFERENCES "RefundRequest"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ===================== Hand-written guarantees (Prisma cannot express these) =====================

-- ---------- Refunds: one authoritative record, integer AUD minor units, never above the original payment ----------
ALTER TABLE "RefundRequest" ADD CONSTRAINT refund_currency_aud CHECK (currency = 'aud');
ALTER TABLE "RefundRequest" ADD CONSTRAINT refund_amount_positive CHECK ("amountMinor" > 0);
ALTER TABLE "RefundRequest" ADD CONSTRAINT refund_subject_shape CHECK (
      (subject = 'PREMIUM_PASS' AND "passId" IS NOT NULL AND "orderId" IS NOT NULL AND "paymentId" IS NULL AND "subscriptionId" IS NULL)
   OR (subject = 'SUBSCRIPTION_PAYMENT' AND "paymentId" IS NOT NULL AND "subscriptionId" IS NOT NULL AND "passId" IS NULL)
   OR (subject = 'PAYMENT' AND "paymentId" IS NOT NULL AND "passId" IS NULL AND "subscriptionId" IS NULL));
ALTER TABLE "RefundRequest" ADD CONSTRAINT refund_voluntary_only_unused_pass CHECK (basis <> 'VOLUNTARY_14_DAY' OR subject = 'PREMIUM_PASS');
ALTER TABLE "RefundRequest" ADD CONSTRAINT refund_entitlement_decision CHECK (
      "entitlementDecision" IS NULL OR "entitlementDecision" IN ('KEEP_COVERAGE','END_COVERAGE_NOW','PASS_WITHDRAWN','NO_CHANGE'));
ALTER TABLE "RefundRequest" ADD CONSTRAINT refund_subscription_decision CHECK (
      subject <> 'SUBSCRIPTION_PAYMENT' OR "entitlementDecision" IS NULL OR "entitlementDecision" IN ('KEEP_COVERAGE','END_COVERAGE_NOW'));
-- A decided refund records who decided, when, and what happens to entitlements.
ALTER TABLE "RefundRequest" ADD CONSTRAINT refund_decided_fields CHECK (
      status NOT IN ('APPROVED','AWAITING_PROVIDER','REFUNDED','FAILED','REJECTED')
   OR ("decidedByType" IS NOT NULL AND "decidedById" IS NOT NULL AND "decidedAt" IS NOT NULL AND (status = 'REJECTED' OR "entitlementDecision" IS NOT NULL)));
-- Every exceptional refund (statutory, duplicate payment, defective service) is approved by staff with a reason and an evidence reference.
ALTER TABLE "RefundRequest" ADD CONSTRAINT refund_exceptional_authorised CHECK (
      basis = 'VOLUNTARY_14_DAY' OR status NOT IN ('APPROVED','AWAITING_PROVIDER','REFUNDED','FAILED')
   OR ("decidedByType" = 'STAFF' AND "decisionReason" IS NOT NULL AND btrim("decisionReason") <> '' AND "evidenceRef" IS NOT NULL AND btrim("evidenceRef") <> ''));
-- At most one open refund per pass.
CREATE UNIQUE INDEX "RefundRequest_one_open_per_pass" ON "RefundRequest"("passId") WHERE status IN ('REQUESTED','UNDER_REVIEW','APPROVED','AWAITING_PROVIDER');

-- Lifecycle, identity and amount caps. The order / payment row is locked so concurrent refunds are capped together.
CREATE FUNCTION refund_request_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE cap integer; qty integer; used bigint;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'RefundRequest rows are kept' USING ERRCODE = 'restrict_violation';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF NEW."accountId" <> OLD."accountId" OR NEW.subject <> OLD.subject OR NEW.basis <> OLD.basis OR NEW."requestKey" <> OLD."requestKey"
       OR NEW."passId" IS DISTINCT FROM OLD."passId" OR NEW."orderId" IS DISTINCT FROM OLD."orderId" OR NEW."paymentId" IS DISTINCT FROM OLD."paymentId"
       OR NEW."subscriptionId" IS DISTINCT FROM OLD."subscriptionId" OR NEW."purchasedAt" <> OLD."purchasedAt" OR NEW."requestedAt" <> OLD."requestedAt"
       OR NEW."requestedByType" <> OLD."requestedByType" OR NEW."requestedById" <> OLD."requestedById" OR NEW.currency <> OLD.currency THEN
      RAISE EXCEPTION 'refund identity fields are immutable' USING ERRCODE = 'restrict_violation';
    END IF;
    IF OLD.status::text IN ('REJECTED','REFUNDED','FAILED','CANCELLED') THEN
      RAISE EXCEPTION 'refund % is % (terminal)', OLD.id, OLD.status USING ERRCODE = 'restrict_violation';
    END IF;
    IF OLD.status::text IN ('APPROVED','AWAITING_PROVIDER') AND NEW."amountMinor" <> OLD."amountMinor" THEN
      RAISE EXCEPTION 'an approved refund amount is fixed' USING ERRCODE = 'restrict_violation';
    END IF;
    IF NEW.status <> OLD.status AND NOT (
         (OLD.status::text = 'REQUESTED'         AND NEW.status::text IN ('UNDER_REVIEW','APPROVED','REJECTED','CANCELLED'))
      OR (OLD.status::text = 'UNDER_REVIEW'      AND NEW.status::text IN ('APPROVED','REJECTED','CANCELLED'))
      OR (OLD.status::text = 'APPROVED'          AND NEW.status::text IN ('AWAITING_PROVIDER','CANCELLED'))
      OR (OLD.status::text = 'AWAITING_PROVIDER' AND NEW.status::text IN ('REFUNDED','FAILED'))) THEN
      RAISE EXCEPTION 'refund transition % -> % is not allowed', OLD.status, NEW.status USING ERRCODE = 'restrict_violation';
    END IF;
  END IF;
  IF NEW.status::text NOT IN ('REJECTED','CANCELLED','FAILED') THEN
    IF NEW."orderId" IS NOT NULL THEN
      SELECT "amountTotal", quantity INTO cap, qty FROM "BillingOrder" WHERE id = NEW."orderId" FOR UPDATE;
      IF cap IS NULL THEN RAISE EXCEPTION 'refund order not found' USING ERRCODE = 'foreign_key_violation'; END IF;
      IF NEW.subject = 'PREMIUM_PASS' AND NEW."amountMinor"::bigint * qty > cap THEN
        RAISE EXCEPTION 'refund exceeds the pass price' USING ERRCODE = 'check_violation';
      END IF;
      SELECT COALESCE(SUM("amountMinor"), 0) INTO used FROM "RefundRequest"
       WHERE "orderId" = NEW."orderId" AND id <> NEW.id AND status::text NOT IN ('REJECTED','CANCELLED','FAILED');
      IF used + NEW."amountMinor" > cap THEN RAISE EXCEPTION 'refunds exceed the original payment' USING ERRCODE = 'check_violation'; END IF;
    END IF;
    IF NEW."paymentId" IS NOT NULL THEN
      SELECT amount INTO cap FROM "BillingPayment" WHERE id = NEW."paymentId" FOR UPDATE;
      IF cap IS NULL THEN RAISE EXCEPTION 'refund payment not found' USING ERRCODE = 'foreign_key_violation'; END IF;
      SELECT COALESCE(SUM("amountMinor"), 0) INTO used FROM "RefundRequest"
       WHERE "paymentId" = NEW."paymentId" AND id <> NEW.id AND status::text NOT IN ('REJECTED','CANCELLED','FAILED');
      IF used + NEW."amountMinor" > cap THEN RAISE EXCEPTION 'refunds exceed the original payment' USING ERRCODE = 'check_violation'; END IF;
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER refund_request_lifecycle BEFORE INSERT OR UPDATE OR DELETE ON "RefundRequest" FOR EACH ROW EXECUTE FUNCTION refund_request_guard();

-- Refund history is append-only (no purge opt-in: financial audit, 7-year retention).
CREATE FUNCTION refund_event_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'RefundEvent is append-only (% blocked)', TG_OP USING ERRCODE = 'restrict_violation';
END $$;
CREATE TRIGGER refund_event_no_mutation BEFORE UPDATE OR DELETE ON "RefundEvent" FOR EACH ROW EXECUTE FUNCTION refund_event_append_only();
CREATE TRIGGER refund_event_no_truncate BEFORE TRUNCATE ON "RefundEvent" FOR EACH STATEMENT EXECUTE FUNCTION refund_event_append_only();

-- The mirrored refunded amount of a payment is never negative and never above the payment.
ALTER TABLE "BillingPayment" ADD CONSTRAINT billing_payment_refunded_range CHECK ("amountRefunded" >= 0 AND "amountRefunded" <= amount);

-- A subscription can also end because staff approved a refund that ends coverage (owner decision, 3F).
ALTER TABLE "BillingSubscription" DROP CONSTRAINT billing_subscription_ended_reason;
ALTER TABLE "BillingSubscription" ADD CONSTRAINT billing_subscription_ended_reason CHECK ("endedReason" IS NULL OR "endedReason" IN ('CANCELLED_AT_PERIOD_END','INITIAL_PAYMENT_FAILED','BILLING_ENDED','ACCOUNT_DELETED','REFUNDED'));

-- ---------- Premium passes: forfeiture at account deletion (replaces the Phase 3A function: same rules + FORFEITED) ----------
CREATE OR REPLACE FUNCTION premium_pass_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF current_setting('mawica.ledger_purge', true) = 'on' THEN RETURN OLD; END IF;
    RAISE EXCEPTION 'PremiumPass rows are never deleted' USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW."accountId" <> OLD."accountId" OR NEW."grantId" <> OLD."grantId" OR NEW."orderId" <> OLD."orderId" OR NEW.ordinal <> OLD.ordinal OR NEW."purchasedAt" <> OLD."purchasedAt" THEN
    RAISE EXCEPTION 'premium pass purchase identity is immutable' USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.status::text IN ('REFUNDED','FORFEITED') THEN
    RAISE EXCEPTION 'premium pass % is % (terminal)', OLD.id, OLD.status USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW."intentRef" IS NOT NULL AND NEW."intentRef" IS DISTINCT FROM OLD."intentRef" THEN
    RAISE EXCEPTION 'a premium pass earmark can only be released' USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW.status <> OLD.status AND NOT (
       (OLD.status::text = 'AVAILABLE'      AND NEW.status::text IN ('HELD','REFUND_PENDING','FORFEITED'))
    OR (OLD.status::text = 'HELD'           AND NEW.status::text IN ('AVAILABLE','REDEEMED'))
    OR (OLD.status::text = 'REDEEMED'       AND NEW.status::text = 'AVAILABLE')
    OR (OLD.status::text = 'REFUND_PENDING' AND NEW.status::text IN ('AVAILABLE','REFUNDED','FORFEITED'))) THEN
    RAISE EXCEPTION 'premium pass transition % -> % is not allowed', OLD.status, NEW.status USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END $$;

-- ---------- Wallet closure: once closed, never reopened ----------
CREATE FUNCTION credit_account_closure_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD."closedAt" IS NOT NULL AND NEW."closedAt" IS DISTINCT FROM OLD."closedAt" THEN
    RAISE EXCEPTION 'a closed wallet cannot be reopened' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER credit_account_closure BEFORE UPDATE OF "closedAt" ON "CreditAccount" FOR EACH ROW EXECUTE FUNCTION credit_account_closure_guard();

-- ---------- Account deletion lifecycle ----------
CREATE UNIQUE INDEX "AccountDeletion_one_open_per_account" ON "AccountDeletion"("accountId") WHERE status <> 'COMPLETED';
ALTER TABLE "AccountDeletion" ADD CONSTRAINT account_deletion_reference CHECK (reference ~ '^MWC-[0-9A-Z]{4}-[0-9A-Z]{4}$');
ALTER TABLE "AccountDeletion" ADD CONSTRAINT account_deletion_retry CHECK ((status = 'RETRY_REQUIRED') = ("resumeAt" IS NOT NULL));
ALTER TABLE "AccountDeletion" ADD CONSTRAINT account_deletion_completed CHECK ((status = 'COMPLETED') = ("completedAt" IS NOT NULL));
CREATE FUNCTION account_deletion_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE nxt text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'AccountDeletion rows are kept' USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW."accountId" <> OLD."accountId" OR NEW."userId" <> OLD."userId" OR NEW.reference <> OLD.reference
     OR NEW."requestKey" <> OLD."requestKey" OR NEW."requestedAt" <> OLD."requestedAt" THEN
    RAISE EXCEPTION 'account deletion identity fields are immutable' USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.status = 'COMPLETED' THEN
    RAISE EXCEPTION 'account deletion % is completed (terminal)', OLD.id USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW.status <> OLD.status THEN
    nxt := CASE OLD.status::text
      WHEN 'REQUESTED' THEN 'IDENTITY_CONFIRMED'
      WHEN 'IDENTITY_CONFIRMED' THEN 'ACCOUNT_RESTRICTED'
      WHEN 'ACCOUNT_RESTRICTED' THEN 'BILLING_CANCELLATION_PENDING'
      WHEN 'BILLING_CANCELLATION_PENDING' THEN 'FINANCIAL_RESOLUTION_PENDING'
      WHEN 'FINANCIAL_RESOLUTION_PENDING' THEN 'DATA_REMOVAL_PENDING'
      WHEN 'DATA_REMOVAL_PENDING' THEN 'COMPLETED'
      WHEN 'RETRY_REQUIRED' THEN OLD."resumeAt"::text
    END;
    IF NOT (NEW.status::text = nxt OR (NEW.status = 'RETRY_REQUIRED' AND OLD.status::text NOT IN ('REQUESTED','RETRY_REQUIRED'))) THEN
      RAISE EXCEPTION 'account deletion transition % -> % is not allowed', OLD.status, NEW.status USING ERRCODE = 'restrict_violation';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER account_deletion_lifecycle BEFORE UPDATE OR DELETE ON "AccountDeletion" FOR EACH ROW EXECUTE FUNCTION account_deletion_guard();

-- ---------- Financial resolution records (account-independent) ----------
ALTER TABLE "FinancialResolution" ADD CONSTRAINT financial_resolution_status CHECK (status IN ('OPEN','RESOLVED'));
ALTER TABLE "FinancialResolution" ADD CONSTRAINT financial_resolution_currency CHECK (currency = 'aud' AND ("amountMinor" IS NULL OR "amountMinor" >= 0));
ALTER TABLE "FinancialResolution" ADD CONSTRAINT financial_resolution_reference CHECK (reference ~ '^MWC-[0-9A-Z]{4}-[0-9A-Z]{4}$');
-- Contact details exist only for an OPEN matter, always with a purpose and a deadline; resolving erases them.
ALTER TABLE "FinancialResolution" ADD CONSTRAINT financial_resolution_contact CHECK (
      ("contactEmail" IS NULL OR ("contactPurpose" IS NOT NULL AND "contactRetainUntil" IS NOT NULL AND status = 'OPEN'))
  AND (status = 'OPEN' OR "resolvedAt" IS NOT NULL));
CREATE FUNCTION financial_resolution_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'FinancialResolution rows are kept' USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW."accountId" <> OLD."accountId" OR NEW.kind <> OLD.kind OR NEW."dedupeKey" <> OLD."dedupeKey" OR NEW.reference <> OLD.reference
     OR NEW."refundId" IS DISTINCT FROM OLD."refundId" OR NEW."deletionId" IS DISTINCT FROM OLD."deletionId" THEN
    RAISE EXCEPTION 'financial resolution identity fields are immutable' USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.status = 'RESOLVED' AND (NEW.status <> OLD.status OR NEW."contactEmail" IS NOT NULL) THEN
    RAISE EXCEPTION 'a resolved financial matter is terminal' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER financial_resolution_lifecycle BEFORE UPDATE OR DELETE ON "FinancialResolution" FOR EACH ROW EXECUTE FUNCTION financial_resolution_guard();

-- ---------- Legal holds ----------
ALTER TABLE "LegalHold" ADD CONSTRAINT legal_hold_scope CHECK (
      (scope = 'ACCOUNT' AND "accountId" IS NOT NULL AND "refundId" IS NULL) OR (scope = 'REFUND' AND "refundId" IS NOT NULL));
ALTER TABLE "LegalHold" ADD CONSTRAINT legal_hold_reason CHECK (btrim(reason) <> '' AND btrim("placedBy") <> '' AND (("releasedAt" IS NULL) = ("releasedBy" IS NULL)));
CREATE FUNCTION legal_hold_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'LegalHold rows are kept' USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW.scope <> OLD.scope OR NEW."accountId" IS DISTINCT FROM OLD."accountId" OR NEW."refundId" IS DISTINCT FROM OLD."refundId"
     OR NEW.reason <> OLD.reason OR NEW."placedBy" <> OLD."placedBy" OR NEW."placedAt" <> OLD."placedAt"
     OR (OLD."releasedAt" IS NOT NULL AND (NEW."releasedAt" IS DISTINCT FROM OLD."releasedAt" OR NEW."releasedBy" IS DISTINCT FROM OLD."releasedBy")) THEN
    RAISE EXCEPTION 'a legal hold can only be released, once' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER legal_hold_lifecycle BEFORE UPDATE OR DELETE ON "LegalHold" FOR EACH ROW EXECUTE FUNCTION legal_hold_guard();

-- ---------- Retention runs (audit of every cleanup decision) ----------
ALTER TABLE "RetentionRun" ADD CONSTRAINT retention_run_mode CHECK (mode IN ('DRY_RUN','EXECUTE') AND candidates >= 0 AND deleted >= 0 AND excluded >= 0 AND (mode = 'EXECUTE' OR deleted = 0));
CREATE FUNCTION retention_run_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' OR OLD."finishedAt" IS NOT NULL OR NEW.mode <> OLD.mode OR NEW.category <> OLD.category OR NEW.cutoff <> OLD.cutoff
     OR NEW."planHash" <> OLD."planHash" OR NEW."actorId" <> OLD."actorId" OR NEW."startedAt" <> OLD."startedAt" THEN
    RAISE EXCEPTION 'RetentionRun is append-only once finished' USING ERRCODE = 'restrict_violation';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER retention_run_lifecycle BEFORE UPDATE OR DELETE ON "RetentionRun" FOR EACH ROW EXECUTE FUNCTION retention_run_guard();

-- ---------- Notifications: retention cleanup may delete old in-app notifications (explicit, transaction-local opt-in) ----------
-- Replaces the Phase 3E function: same rules, plus deletes allowed under mawica.retention_cleanup = 'on' (set only by the retention
-- service for non-financial categories), in addition to the existing purge opt-in.
CREATE OR REPLACE FUNCTION notification_intent_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF current_setting('mawica.ledger_purge', true) = 'on' OR current_setting('mawica.retention_cleanup', true) = 'on' THEN RETURN OLD; END IF;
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
