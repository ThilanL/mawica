-- PG2D: Stripe dispute lifecycle and lost-dispute entitlement recovery. Additive: enum values, nullable or defaulted columns, one new
-- append-only table, extended CHECK lists and an extended pass-transition guard. No existing row is rewritten.

-- Premium passes: an unspent pass is held while a dispute on its payment is open (1B §11.5), clawed back if the dispute is lost and
-- restored if it is won (including a later win on appeal, so DISPUTE_LOST is not terminal).
ALTER TYPE "PremiumPassStatus" ADD VALUE IF NOT EXISTS 'DISPUTE_HOLD';
ALTER TYPE "PremiumPassStatus" ADD VALUE IF NOT EXISTS 'DISPUTE_LOST';
ALTER TYPE "PremiumPassEventKind" ADD VALUE IF NOT EXISTS 'DISPUTE_HELD';
ALTER TYPE "PremiumPassEventKind" ADD VALUE IF NOT EXISTS 'DISPUTE_RELEASED';
ALTER TYPE "PremiumPassEventKind" ADD VALUE IF NOT EXISTS 'DISPUTE_CLAWED_BACK';
ALTER TYPE "PremiumPassEventKind" ADD VALUE IF NOT EXISTS 'DISPUTE_RESTORED';
ALTER TYPE "LedgerKind" ADD VALUE IF NOT EXISTS 'DISPUTE_HOLD';
ALTER TYPE "LedgerKind" ADD VALUE IF NOT EXISTS 'DISPUTE_RELEASE';

ALTER TABLE "LedgerEntry" DROP CONSTRAINT ledger_delta_by_kind;
ALTER TABLE "LedgerEntry" ADD CONSTRAINT ledger_delta_by_kind CHECK (
     (kind IN ('GRANT','REFUND') AND delta > 0)
  OR (kind IN ('RESERVE','EXPIRE') AND delta < 0)
  OR (kind = 'RELEASE' AND delta >= 0)
  OR (kind = 'COMMIT' AND delta = 0)
  OR  kind = 'ADJUST'
  OR (kind::text = 'REFUND_HOLD' AND delta < 0)
  OR (kind::text = 'REFUND_RELEASE' AND delta > 0)
  OR (kind::text = 'DISPUTE_HOLD' AND delta < 0)
  OR (kind::text = 'DISPUTE_RELEASE' AND delta > 0));

-- Dispute mirror: funds movements derived from the verified dispute's balance transactions, and the entitlement state this dispute
-- has applied (so a repeated or reordered event can never apply an adjustment twice).
ALTER TABLE "BillingDispute" ADD COLUMN "fundsWithdrawnMinor" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "BillingDispute" ADD COLUMN "fundsReinstatedMinor" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "BillingDispute" ADD COLUMN "entitlementState" VARCHAR(20) NOT NULL DEFAULT 'NONE';
ALTER TABLE "BillingDispute" ADD COLUMN "reviewRequired" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "BillingDispute" ADD COLUMN "reviewReason" VARCHAR(60);
ALTER TABLE "BillingDispute" ADD CONSTRAINT billing_dispute_entitlement_state CHECK ("entitlementState" IN ('NONE','HELD','RELEASED','CLAWED_BACK','RESTORED'));
ALTER TABLE "BillingDispute" ADD CONSTRAINT billing_dispute_funds CHECK ("fundsWithdrawnMinor" >= 0 AND "fundsReinstatedMinor" >= 0 AND amount > 0);

ALTER TABLE "PremiumPass" ADD COLUMN "disputeId" UUID;
ALTER TABLE "PremiumPass" ADD CONSTRAINT "PremiumPass_disputeId_fkey" FOREIGN KEY ("disputeId") REFERENCES "BillingDispute"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE INDEX "PremiumPass_disputeId_idx" ON "PremiumPass"("disputeId");
ALTER TABLE "PremiumPass" ADD CONSTRAINT premium_pass_dispute_link CHECK ((status::text IN ('DISPUTE_HOLD','DISPUTE_LOST')) = ("disputeId" IS NOT NULL));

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
       (OLD.status::text = 'AVAILABLE'      AND NEW.status::text IN ('HELD','REFUND_PENDING','FORFEITED','DISPUTE_HOLD','DISPUTE_LOST'))
    OR (OLD.status::text = 'HELD'           AND NEW.status::text IN ('AVAILABLE','REDEEMED'))
    OR (OLD.status::text = 'REDEEMED'       AND NEW.status::text = 'AVAILABLE')
    OR (OLD.status::text = 'REFUND_PENDING' AND NEW.status::text IN ('AVAILABLE','REFUNDED','FORFEITED'))
    OR (OLD.status::text = 'DISPUTE_HOLD'   AND NEW.status::text IN ('AVAILABLE','DISPUTE_LOST'))
    OR (OLD.status::text = 'DISPUTE_LOST'   AND NEW.status::text = 'AVAILABLE')) THEN
    RAISE EXCEPTION 'premium pass transition % -> % is not allowed', OLD.status, NEW.status USING ERRCODE = 'restrict_violation';
  END IF;
  -- A pass under a dispute belongs to exactly that dispute until it is released or restored.
  IF OLD."disputeId" IS NOT NULL AND NEW."disputeId" IS NOT NULL AND NEW."disputeId" <> OLD."disputeId" THEN
    RAISE EXCEPTION 'premium pass % is held by another dispute', OLD.id USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END $$;

-- Append-only dispute history: one row per verified change (status or funds), unique per provider fact, so a duplicate delivery of
-- the same event adds nothing. Holds identifiers, statuses and amounts only: no payment credentials, no provider payload, no PII.
CREATE TABLE "BillingDisputeEvent" (
    "id" BIGSERIAL NOT NULL,
    "disputeId" UUID NOT NULL,
    "factKey" VARCHAR(255) NOT NULL,
    "providerEventId" VARCHAR(255),
    "providerEventType" VARCHAR(60),
    "fromStatus" VARCHAR(40),
    "toStatus" VARCHAR(40) NOT NULL,
    "amount" INTEGER NOT NULL,
    "currency" CHAR(3) NOT NULL,
    "fundsWithdrawnMinor" INTEGER NOT NULL,
    "fundsReinstatedMinor" INTEGER NOT NULL,
    "entitlementAction" VARCHAR(30) NOT NULL,
    "outcome" VARCHAR(60) NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "BillingDisputeEvent_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "BillingDisputeEvent_disputeId_factKey_key" ON "BillingDisputeEvent"("disputeId", "factKey");
CREATE INDEX "BillingDisputeEvent_disputeId_id_idx" ON "BillingDisputeEvent"("disputeId", "id");
ALTER TABLE "BillingDisputeEvent" ADD CONSTRAINT "BillingDisputeEvent_disputeId_fkey" FOREIGN KEY ("disputeId") REFERENCES "BillingDispute"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "BillingDisputeEvent" ADD CONSTRAINT billing_dispute_event_amounts CHECK (amount > 0 AND currency = 'aud' AND "fundsWithdrawnMinor" >= 0 AND "fundsReinstatedMinor" >= 0);
CREATE FUNCTION billing_dispute_event_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'BillingDisputeEvent is append-only (% blocked)', TG_OP USING ERRCODE = 'restrict_violation';
END $$;
CREATE TRIGGER billing_dispute_event_no_mutation BEFORE UPDATE OR DELETE ON "BillingDisputeEvent" FOR EACH ROW EXECUTE FUNCTION billing_dispute_event_append_only();
CREATE TRIGGER billing_dispute_event_no_truncate BEFORE TRUNCATE ON "BillingDisputeEvent" FOR EACH STATEMENT EXECUTE FUNCTION billing_dispute_event_append_only();

-- Financial audit: dispute observations and the entitlement adjustments they cause (constraint DDL only; no audit row is touched).
ALTER TABLE "FinancialAuditEvent" DROP CONSTRAINT financial_audit_action_known;
ALTER TABLE "FinancialAuditEvent" ADD CONSTRAINT financial_audit_action_known CHECK (action IN (
  'refund.requested','refund.opened_exceptional','refund.approved','refund.rejected','refund.cancelled',
  'refund.submit.intent','refund.submit.resumed','refund.submit.sent','refund.submit.adopted','refund.submit.failed',
  'billing.mode.set_live',
  'dispute.recorded','dispute.status_changed','dispute.funds_withdrawn','dispute.funds_reinstated',
  'dispute.entitlement_held','dispute.entitlement_released','dispute.entitlement_clawed_back','dispute.entitlement_restored',
  'dispute.review_required'));
ALTER TABLE "FinancialAuditEvent" DROP CONSTRAINT financial_audit_subject_known;
ALTER TABLE "FinancialAuditEvent" ADD CONSTRAINT financial_audit_subject_known CHECK ("subjectType" IN ('REFUND','BILLING_ENVIRONMENT','DISPUTE'));
ALTER TABLE "FinancialAuditEvent" ADD CONSTRAINT financial_audit_dispute_amount CHECK ("subjectType" <> 'DISPUTE' OR ("amountMinor" IS NOT NULL AND currency = 'aud'));
