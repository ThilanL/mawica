-- Stripe E2D: provider submission of subscription changes. Additive only (three nullable columns, checks, one new trigger); nothing
-- existing is altered or dropped. A change is still only APPLIED by a verified provider fact (Phase 3D); these columns record what
-- Mawica asked Stripe to do, so a retry or the sweep can confirm it against Stripe's state instead of guessing.
--   targetPriceId        the server-resolved Stripe price of the target plan (null for a move to Free);
--   providerSubmittedAt  when Stripe confirmed the request (subscription update, schedule or cancel-at-period-end);
--   providerRef          the subscription schedule created for an at-renewal interval change.

ALTER TABLE "SubscriptionChange" ADD COLUMN "targetPriceId" VARCHAR(255);
ALTER TABLE "SubscriptionChange" ADD COLUMN "providerSubmittedAt" TIMESTAMPTZ(3);
ALTER TABLE "SubscriptionChange" ADD COLUMN "providerRef" VARCHAR(255);

ALTER TABLE "SubscriptionChange" ADD CONSTRAINT subscription_change_target_price CHECK ("targetPriceId" IS NULL OR "targetPriceId" LIKE 'price\_%');
ALTER TABLE "SubscriptionChange" ADD CONSTRAINT subscription_change_provider_ref CHECK ("providerRef" IS NULL OR "providerRef" LIKE 'sub\_sched\_%');
ALTER TABLE "SubscriptionChange" ADD CONSTRAINT subscription_change_free_no_price CHECK ("toPlan" <> 'free' OR "targetPriceId" IS NULL);

-- The target price and the schedule are write-once; a submission time is never cleared.
CREATE FUNCTION subscription_change_provider_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (OLD."targetPriceId" IS NOT NULL AND NEW."targetPriceId" IS DISTINCT FROM OLD."targetPriceId")
     OR (OLD."providerRef" IS NOT NULL AND NEW."providerRef" IS DISTINCT FROM OLD."providerRef")
     OR (OLD."providerSubmittedAt" IS NOT NULL AND NEW."providerSubmittedAt" IS NULL) THEN
    RAISE EXCEPTION 'subscription change provider fields are write-once' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER subscription_change_provider_fields BEFORE UPDATE ON "SubscriptionChange" FOR EACH ROW EXECUTE FUNCTION subscription_change_provider_guard();
