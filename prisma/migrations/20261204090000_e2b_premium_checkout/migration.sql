-- Stripe E2B (phase B1): Premium Pass hosted Checkout orders. Additive (expand-only): five nullable columns, CHECKs that only
-- constrain Checkout orders (stripePriceId set), one index and a guard trigger. No existing row changes.

-- AlterTable
ALTER TABLE "BillingOrder" ADD COLUMN     "stripePriceId" VARCHAR(255),
ADD COLUMN     "purpose" VARCHAR(10),
ADD COLUMN     "checkoutExpiresAt" TIMESTAMPTZ(3),
ADD COLUMN     "paidAt" TIMESTAMPTZ(3),
ADD COLUMN     "statusReason" VARCHAR(40);

-- CreateIndex (pending-order cap and the stale-order sweep)
CREATE INDEX "BillingOrder_accountId_status_createdAt_idx" ON "BillingOrder"("accountId", "status", "createdAt");

-- An order always costs something.
ALTER TABLE "BillingOrder" ADD CONSTRAINT billing_order_amount_positive CHECK ("amountTotal" > 0);
-- Purpose is general or card; a card purchase always carries its earmark reference and a general one never does.
ALTER TABLE "BillingOrder" ADD CONSTRAINT billing_order_purpose CHECK (
  "purpose" IS NULL OR ("purpose" IN ('general','card') AND (("purpose" = 'card') = ("intentRef" IS NOT NULL))));
-- A Checkout order (stripePriceId set) is sandbox-only until release gate E4.
ALTER TABLE "BillingOrder" ADD CONSTRAINT billing_order_checkout_sandbox CHECK ("stripePriceId" IS NULL OR "livemode" = false);
-- A Checkout order that was ever paid always records the PaymentIntent and the payment time.
ALTER TABLE "BillingOrder" ADD CONSTRAINT billing_order_checkout_paid CHECK (
  "stripePriceId" IS NULL OR "status"::text NOT IN ('PAID','PARTIALLY_REFUNDED','REFUNDED','DISPUTED')
  OR ("stripePaymentIntentId" IS NOT NULL AND "paidAt" IS NOT NULL));

-- Guard: forward-only status transitions for every order; a Checkout order's commercial identity is fixed once created.
--   PENDING -> PAID | EXPIRED | FAILED; EXPIRED | FAILED -> PAID (money actually received is never ignored);
--   PAID -> PARTIALLY_REFUNDED | REFUNDED | DISPUTED; PARTIALLY_REFUNDED -> REFUNDED | DISPUTED;
--   DISPUTED -> PAID | PARTIALLY_REFUNDED | REFUNDED (dispute outcome). A paid order never returns to PENDING, EXPIRED or FAILED.
CREATE OR REPLACE FUNCTION billing_order_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."accountId" <> OLD."accountId" OR NEW.kind <> OLD.kind OR NEW.livemode <> OLD.livemode THEN
    RAISE EXCEPTION 'order identity fields are immutable' USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD."stripePriceId" IS NOT NULL AND (
       NEW."amountTotal" <> OLD."amountTotal" OR NEW.currency <> OLD.currency OR NEW."catalogueCode" <> OLD."catalogueCode"
    OR NEW.quantity <> OLD.quantity OR NEW."stripePriceId" IS DISTINCT FROM OLD."stripePriceId"
    OR NEW.purpose IS DISTINCT FROM OLD.purpose OR NEW."intentRef" IS DISTINCT FROM OLD."intentRef"
    OR NEW."idempotencyKey" <> OLD."idempotencyKey" OR NEW."requestHash" <> OLD."requestHash") THEN
    RAISE EXCEPTION 'a checkout order''s price, amount and purpose are immutable' USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD."stripeCheckoutSessionId" IS NOT NULL AND NEW."stripeCheckoutSessionId" IS DISTINCT FROM OLD."stripeCheckoutSessionId" THEN
    RAISE EXCEPTION 'an order''s checkout session cannot change once set' USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD."stripePaymentIntentId" IS NOT NULL AND NEW."stripePaymentIntentId" IS DISTINCT FROM OLD."stripePaymentIntentId" THEN
    RAISE EXCEPTION 'an order''s payment intent cannot change once set' USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW.status <> OLD.status AND NOT (
       (OLD.status::text = 'PENDING'            AND NEW.status::text IN ('PAID','EXPIRED','FAILED'))
    OR (OLD.status::text IN ('EXPIRED','FAILED') AND NEW.status::text = 'PAID')
    OR (OLD.status::text = 'PAID'               AND NEW.status::text IN ('PARTIALLY_REFUNDED','REFUNDED','DISPUTED'))
    OR (OLD.status::text = 'PARTIALLY_REFUNDED' AND NEW.status::text IN ('REFUNDED','DISPUTED'))
    OR (OLD.status::text = 'DISPUTED'           AND NEW.status::text IN ('PAID','PARTIALLY_REFUNDED','REFUNDED'))) THEN
    RAISE EXCEPTION 'order transition % -> % is not allowed', OLD.status, NEW.status USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER billing_order_guard BEFORE UPDATE ON "BillingOrder" FOR EACH ROW EXECUTE FUNCTION billing_order_guard();
