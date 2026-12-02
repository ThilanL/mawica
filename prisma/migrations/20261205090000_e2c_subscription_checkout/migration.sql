-- Stripe E2C: subscription hosted Checkout attempts. Additive only (one new enum, one new table); nothing existing is altered.
-- An attempt is the durable identity of one "subscribe" request before Stripe has created the subscription: it carries the
-- Idempotency-Key, the server-resolved price and the Checkout Session, and later the Stripe subscription it produced. A
-- BillingSubscription row is created only from a verified, re-fetched subscription that belongs to one of these attempts.

CREATE TYPE "SubscriptionCheckoutStatus" AS ENUM ('OPEN', 'COMPLETED', 'EXPIRED');

CREATE TABLE "SubscriptionCheckout" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "accountId" UUID NOT NULL,
    "customerId" UUID NOT NULL,
    "catalogueCode" VARCHAR(40) NOT NULL,
    "stripePriceId" VARCHAR(255) NOT NULL,
    "amountTotal" INTEGER NOT NULL,
    "currency" CHAR(3) NOT NULL DEFAULT 'aud',
    "idempotencyKey" VARCHAR(64) NOT NULL,
    "requestHash" VARCHAR(64) NOT NULL,
    "status" "SubscriptionCheckoutStatus" NOT NULL DEFAULT 'OPEN',
    "statusReason" VARCHAR(40),
    "stripeCheckoutSessionId" VARCHAR(255),
    "checkoutExpiresAt" TIMESTAMPTZ(3),
    "stripeSubscriptionId" VARCHAR(255),
    "completedAt" TIMESTAMPTZ(3),
    "livemode" BOOLEAN NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,
    CONSTRAINT "SubscriptionCheckout_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "SubscriptionCheckout_accountId_idempotencyKey_key" ON "SubscriptionCheckout"("accountId", "idempotencyKey");
CREATE UNIQUE INDEX "SubscriptionCheckout_stripeCheckoutSessionId_key" ON "SubscriptionCheckout"("stripeCheckoutSessionId");
CREATE UNIQUE INDEX "SubscriptionCheckout_stripeSubscriptionId_key" ON "SubscriptionCheckout"("stripeSubscriptionId");
CREATE INDEX "SubscriptionCheckout_accountId_status_idx" ON "SubscriptionCheckout"("accountId", "status");
-- At most one open subscription checkout per wallet: a second "subscribe" resumes or replaces it, never runs beside it.
CREATE UNIQUE INDEX "SubscriptionCheckout_one_open_per_account" ON "SubscriptionCheckout"("accountId") WHERE "status" = 'OPEN';

ALTER TABLE "SubscriptionCheckout" ADD CONSTRAINT "SubscriptionCheckout_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "CreditAccount"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "SubscriptionCheckout" ADD CONSTRAINT "SubscriptionCheckout_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "BillingCustomer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "SubscriptionCheckout" ADD CONSTRAINT subscription_checkout_sandbox_only CHECK (livemode = false);
ALTER TABLE "SubscriptionCheckout" ADD CONSTRAINT subscription_checkout_code CHECK ("catalogueCode" IN ('plus_month','plus_year','corporate_month','corporate_year','unlimited_month','unlimited_year'));
ALTER TABLE "SubscriptionCheckout" ADD CONSTRAINT subscription_checkout_amount_positive CHECK ("amountTotal" > 0);
ALTER TABLE "SubscriptionCheckout" ADD CONSTRAINT subscription_checkout_ids CHECK (
  ("stripeCheckoutSessionId" IS NULL OR "stripeCheckoutSessionId" LIKE 'cs\_%') AND ("stripeSubscriptionId" IS NULL OR "stripeSubscriptionId" LIKE 'sub\_%'));
ALTER TABLE "SubscriptionCheckout" ADD CONSTRAINT subscription_checkout_completed CHECK (
  "status" <> 'COMPLETED' OR ("stripeSubscriptionId" IS NOT NULL AND "completedAt" IS NOT NULL AND "stripeCheckoutSessionId" IS NOT NULL));

-- Identity and money are immutable; the session and subscription ids are write-once; status only moves forward.
CREATE FUNCTION subscription_checkout_guard() RETURNS trigger AS $$
BEGIN
  IF NEW."accountId" <> OLD."accountId" OR NEW."customerId" <> OLD."customerId" OR NEW."catalogueCode" <> OLD."catalogueCode"
     OR NEW."stripePriceId" <> OLD."stripePriceId" OR NEW."amountTotal" <> OLD."amountTotal" OR NEW."currency" <> OLD."currency"
     OR NEW."idempotencyKey" <> OLD."idempotencyKey" OR NEW."requestHash" <> OLD."requestHash" OR NEW."livemode" <> OLD."livemode" THEN
    RAISE EXCEPTION 'subscription checkout identity fields are immutable' USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD."stripeCheckoutSessionId" IS NOT NULL AND NEW."stripeCheckoutSessionId" IS DISTINCT FROM OLD."stripeCheckoutSessionId" THEN
    RAISE EXCEPTION 'a subscription checkout session cannot change once set' USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD."stripeSubscriptionId" IS NOT NULL AND NEW."stripeSubscriptionId" IS DISTINCT FROM OLD."stripeSubscriptionId" THEN
    RAISE EXCEPTION 'a subscription checkout subscription cannot change once set' USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD."status" <> NEW."status" AND NOT (OLD."status" = 'OPEN' OR (OLD."status" = 'EXPIRED' AND NEW."status" = 'COMPLETED')) THEN
    RAISE EXCEPTION 'subscription checkout transition % -> % is not allowed', OLD."status", NEW."status" USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER subscription_checkout_guard BEFORE UPDATE ON "SubscriptionCheckout" FOR EACH ROW EXECUTE FUNCTION subscription_checkout_guard();
