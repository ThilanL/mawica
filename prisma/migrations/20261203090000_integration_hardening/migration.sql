-- Stripe Phase 3G: integration hardening. Additive: two resolution kinds and deletion retry / escalation / registry fields.
-- No existing row changes.

-- AlterEnum (IF NOT EXISTS: safe to re-apply)
ALTER TYPE "FinancialResolutionKind" ADD VALUE IF NOT EXISTS 'PAYMENT_AFTER_SUBSCRIPTION_END';
ALTER TYPE "FinancialResolutionKind" ADD VALUE IF NOT EXISTS 'CANCELLATION_UNCONFIRMED';

-- AlterTable
ALTER TABLE "AccountDeletion" ADD COLUMN     "billingUnconfirmedAt" TIMESTAMPTZ(3),
ADD COLUMN     "escalatedAt" TIMESTAMPTZ(3),
ADD COLUMN     "escalationReason" VARCHAR(60),
ADD COLUMN     "nextAttemptAt" TIMESTAMPTZ(3),
ADD COLUMN     "registeredAt" TIMESTAMPTZ(3);

-- A deletion that proceeded without a confirmed cancellation never claims the cancellation was confirmed.
ALTER TABLE "AccountDeletion" ADD CONSTRAINT account_deletion_billing_outcome CHECK ("billingUnconfirmedAt" IS NULL OR "billingConfirmedAt" IS NULL);
ALTER TABLE "AccountDeletion" ADD CONSTRAINT account_deletion_escalation CHECK (("escalatedAt" IS NULL) = ("escalationReason" IS NULL));

-- Refund caps (replaces the Phase 3F function: same lifecycle and identity rules; stronger caps — Phase 3G security review F1/F2).
--   * ORDER: every active refund on the order, whether recorded against the order (passes) or against one of its payments, together
--     never exceeds what was actually paid for the order (sum of its payments; the order total if no payment row exists yet).
--   * PASS: every active refund of one pass together never exceeds that pass's unit price (a used pass cannot be refunded twice).
--   * PAYMENT: every active refund on one payment never exceeds that payment.
-- Rows are locked (order, then payment) so concurrent refunds are capped together.
CREATE OR REPLACE FUNCTION refund_request_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v_order uuid; v_total integer; v_qty integer; v_paid bigint; v_cap bigint; v_used bigint; v_pay integer;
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
  IF NEW.status::text IN ('REJECTED','CANCELLED','FAILED') THEN RETURN NEW; END IF;

  v_order := NEW."orderId";
  IF v_order IS NULL AND NEW."paymentId" IS NOT NULL THEN
    SELECT "orderId" INTO v_order FROM "BillingPayment" WHERE id = NEW."paymentId";
  END IF;
  IF v_order IS NOT NULL THEN
    SELECT "amountTotal", quantity INTO v_total, v_qty FROM "BillingOrder" WHERE id = v_order FOR UPDATE;
    IF v_total IS NULL THEN RAISE EXCEPTION 'refund order not found' USING ERRCODE = 'foreign_key_violation'; END IF;
    SELECT SUM(amount) INTO v_paid FROM "BillingPayment" WHERE "orderId" = v_order;
    v_cap := COALESCE(v_paid, v_total);
    SELECT COALESCE(SUM("amountMinor"), 0) INTO v_used FROM "RefundRequest"
     WHERE id <> NEW.id AND status::text NOT IN ('REJECTED','CANCELLED','FAILED')
       AND ("orderId" = v_order OR "paymentId" IN (SELECT id FROM "BillingPayment" WHERE "orderId" = v_order));
    IF v_used + NEW."amountMinor" > v_cap THEN RAISE EXCEPTION 'refunds exceed what was paid for the order' USING ERRCODE = 'check_violation'; END IF;
    IF NEW."passId" IS NOT NULL THEN
      SELECT COALESCE(SUM("amountMinor"), 0) INTO v_used FROM "RefundRequest"
       WHERE id <> NEW.id AND "passId" = NEW."passId" AND status::text NOT IN ('REJECTED','CANCELLED','FAILED');
      IF (v_used + NEW."amountMinor") * v_qty > v_total THEN RAISE EXCEPTION 'refunds exceed the pass price' USING ERRCODE = 'check_violation'; END IF;
    END IF;
  END IF;
  IF NEW."paymentId" IS NOT NULL THEN
    SELECT amount INTO v_pay FROM "BillingPayment" WHERE id = NEW."paymentId" FOR UPDATE;
    IF v_pay IS NULL THEN RAISE EXCEPTION 'refund payment not found' USING ERRCODE = 'foreign_key_violation'; END IF;
    SELECT COALESCE(SUM("amountMinor"), 0) INTO v_used FROM "RefundRequest"
     WHERE "paymentId" = NEW."paymentId" AND id <> NEW.id AND status::text NOT IN ('REJECTED','CANCELLED','FAILED');
    IF v_used + NEW."amountMinor" > v_pay THEN RAISE EXCEPTION 'refunds exceed the original payment' USING ERRCODE = 'check_violation'; END IF;
  END IF;
  RETURN NEW;
END $$;
