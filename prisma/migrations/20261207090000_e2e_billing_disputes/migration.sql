-- Stripe E2E: card disputes (chargebacks) recorded as finance matters. Additive only (one new table); nothing existing is altered.
-- A dispute never changes an entitlement, a pass or a refund automatically: it is mirrored from the re-fetched Stripe dispute,
-- marks its payment as disputed, and stays visible to reconciliation until Stripe closes it.

CREATE TABLE "BillingDispute" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "accountId" UUID NOT NULL,
    "paymentId" UUID NOT NULL,
    "stripeDisputeId" VARCHAR(255) NOT NULL,
    "status" VARCHAR(40) NOT NULL,
    "reason" VARCHAR(60),
    "amount" INTEGER NOT NULL,
    "currency" CHAR(3) NOT NULL DEFAULT 'aud',
    "livemode" BOOLEAN NOT NULL,
    "openedAt" TIMESTAMPTZ(3) NOT NULL,
    "closedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,
    CONSTRAINT "BillingDispute_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "BillingDispute_stripeDisputeId_key" ON "BillingDispute"("stripeDisputeId");
CREATE INDEX "BillingDispute_accountId_createdAt_idx" ON "BillingDispute"("accountId", "createdAt");
CREATE INDEX "BillingDispute_paymentId_idx" ON "BillingDispute"("paymentId");

ALTER TABLE "BillingDispute" ADD CONSTRAINT "BillingDispute_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "CreditAccount"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "BillingDispute" ADD CONSTRAINT "BillingDispute_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "BillingPayment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ===================== Hand-written guarantees =====================
ALTER TABLE "BillingDispute" ADD CONSTRAINT billing_dispute_sandbox_only CHECK (livemode = false);
ALTER TABLE "BillingDispute" ADD CONSTRAINT billing_dispute_currency_aud CHECK (currency = 'aud');
ALTER TABLE "BillingDispute" ADD CONSTRAINT billing_dispute_amount CHECK (amount > 0);
ALTER TABLE "BillingDispute" ADD CONSTRAINT billing_dispute_id_prefix CHECK ("stripeDisputeId" LIKE 'dp\_%' OR "stripeDisputeId" LIKE 'du\_%');
ALTER TABLE "BillingDispute" ADD CONSTRAINT billing_dispute_closed CHECK (("closedAt" IS NOT NULL) = (status IN ('won','lost','prevented','warning_closed')));

-- Identity is immutable; rows are never deleted (finance records).
CREATE FUNCTION billing_dispute_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'BillingDispute rows are never deleted' USING ERRCODE = 'restrict_violation'; END IF;
  IF NEW."accountId" <> OLD."accountId" OR NEW."paymentId" <> OLD."paymentId" OR NEW."stripeDisputeId" <> OLD."stripeDisputeId" OR NEW.livemode <> OLD.livemode THEN
    RAISE EXCEPTION 'billing dispute identity is immutable' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER billing_dispute_identity BEFORE UPDATE OR DELETE ON "BillingDispute" FOR EACH ROW EXECUTE FUNCTION billing_dispute_guard();
