-- P2B (WP-L, owner directive 10 December 2026): replace the eight sandbox-only CHECK constraints with ONE configurable rule:
-- every billing record must carry this database's billing mode. The mode is a single row, false (sandbox) by default, so this
-- migration keeps today's guarantee everywhere it is applied: local, staging and production databases still refuse any live row.
-- Only the audited operator command `billing mode set-live` (owner-approved, production, P4) may switch it, only while every billing
-- table is empty, and once locked the row can never change again. A sandbox row can therefore never land in a live database and a
-- live row never in a sandbox one. Additive first (table, function, triggers), then the CHECKs are dropped in the same transaction.

CREATE TABLE "BillingEnvironment" (
  id          SMALLINT     PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  livemode    BOOLEAN      NOT NULL DEFAULT false,
  "lockedAt"  TIMESTAMPTZ(3),
  "changedBy" TEXT,
  reason      TEXT,
  "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now()
);
INSERT INTO "BillingEnvironment" (id, livemode) VALUES (1, false);

-- The row is never deleted, and once locked never changed. Before locking, it may change only from false to true (set-live).
CREATE FUNCTION billing_environment_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'BillingEnvironment cannot be deleted' USING ERRCODE = 'check_violation'; END IF;
  IF OLD."lockedAt" IS NOT NULL THEN RAISE EXCEPTION 'BillingEnvironment is locked' USING ERRCODE = 'check_violation'; END IF;
  IF NEW.livemode IS DISTINCT FROM OLD.livemode AND NOT (OLD.livemode = false AND NEW.livemode = true) THEN
    RAISE EXCEPTION 'BillingEnvironment may only move from sandbox to live' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER billing_environment_guard BEFORE UPDATE OR DELETE ON "BillingEnvironment" FOR EACH ROW EXECUTE FUNCTION billing_environment_guard();
CREATE TRIGGER billing_environment_no_truncate BEFORE TRUNCATE ON "BillingEnvironment" FOR EACH STATEMENT EXECUTE FUNCTION billing_environment_guard();

-- Every billing row must carry the database's mode (inserts, and any update that touches livemode).
CREATE FUNCTION billing_mode_matches() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE db_mode BOOLEAN;
BEGIN
  SELECT livemode INTO db_mode FROM "BillingEnvironment" WHERE id = 1;
  IF db_mode IS NULL OR NEW.livemode IS DISTINCT FROM db_mode THEN
    RAISE EXCEPTION 'billing mode mismatch on %: row livemode=% but this database is livemode=%', TG_TABLE_NAME, NEW.livemode, db_mode
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER billing_mode_matches BEFORE INSERT OR UPDATE OF livemode ON "BillingCustomer"      FOR EACH ROW EXECUTE FUNCTION billing_mode_matches();
CREATE TRIGGER billing_mode_matches BEFORE INSERT OR UPDATE OF livemode ON "BillingSubscription"  FOR EACH ROW EXECUTE FUNCTION billing_mode_matches();
CREATE TRIGGER billing_mode_matches BEFORE INSERT OR UPDATE OF livemode ON "BillingOrder"         FOR EACH ROW EXECUTE FUNCTION billing_mode_matches();
CREATE TRIGGER billing_mode_matches BEFORE INSERT OR UPDATE OF livemode ON "BillingPayment"       FOR EACH ROW EXECUTE FUNCTION billing_mode_matches();
CREATE TRIGGER billing_mode_matches BEFORE INSERT OR UPDATE OF livemode ON "BillingDispute"       FOR EACH ROW EXECUTE FUNCTION billing_mode_matches();
CREATE TRIGGER billing_mode_matches BEFORE INSERT OR UPDATE OF livemode ON "StripeEvent"          FOR EACH ROW EXECUTE FUNCTION billing_mode_matches();
CREATE TRIGGER billing_mode_matches BEFORE INSERT OR UPDATE OF livemode ON "SubscriptionCheckout" FOR EACH ROW EXECUTE FUNCTION billing_mode_matches();

-- The triggers now enforce what the eight CHECKs enforced (with the default row), configurably per database.
ALTER TABLE "BillingCustomer"      DROP CONSTRAINT billing_customer_e1_sandbox_only;
ALTER TABLE "BillingSubscription"  DROP CONSTRAINT billing_subscription_e1_sandbox_only;
ALTER TABLE "BillingOrder"         DROP CONSTRAINT billing_order_e1_sandbox_only;
ALTER TABLE "BillingOrder"         DROP CONSTRAINT billing_order_checkout_sandbox;
ALTER TABLE "BillingPayment"       DROP CONSTRAINT billing_payment_e1_sandbox_only;
ALTER TABLE "StripeEvent"          DROP CONSTRAINT stripe_event_e1_sandbox_only;
ALTER TABLE "SubscriptionCheckout" DROP CONSTRAINT subscription_checkout_sandbox_only;
ALTER TABLE "BillingDispute"       DROP CONSTRAINT billing_dispute_sandbox_only;
