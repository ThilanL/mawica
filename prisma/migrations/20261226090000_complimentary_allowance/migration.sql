-- Complimentary monthly allowance for ONE named account, granted and revoked by the operator CLI only. Additive: two enum values, one new
-- table and one CHECK on rows of the new unit. No existing row is touched and nobody receives an allowance here. Application versions that
-- do not know the new unit never select it (they pick grants by unit) and ignore the table.
ALTER TYPE "GrantUnit" ADD VALUE IF NOT EXISTS 'COMPLIMENTARY';
ALTER TYPE "GrantSource" ADD VALUE IF NOT EXISTS 'COMPLIMENTARY';

CREATE TABLE "ComplimentaryAllowance" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "userId" UUID NOT NULL,
    "monthlyCards" INTEGER NOT NULL,
    "includesHoloWish" BOOLEAN NOT NULL,
    "reason" VARCHAR(120) NOT NULL,
    "grantedBy" VARCHAR(80) NOT NULL,
    "grantedAt" TIMESTAMPTZ(3) NOT NULL,
    "revokedAt" TIMESTAMPTZ(3),
    "revokedBy" VARCHAR(80),
    "revokedReason" VARCHAR(120),

    CONSTRAINT "ComplimentaryAllowance_pkey" PRIMARY KEY ("id"),
    CONSTRAINT complimentary_allowance_cards CHECK ("monthlyCards" BETWEEN 1 AND 100),
    CONSTRAINT complimentary_allowance_revocation CHECK (("revokedAt" IS NULL) = ("revokedBy" IS NULL) AND ("revokedAt" IS NULL) = ("revokedReason" IS NULL))
);

CREATE INDEX "ComplimentaryAllowance_userId_idx" ON "ComplimentaryAllowance"("userId");
-- At most one active allowance per account.
CREATE UNIQUE INDEX complimentary_allowance_one_active ON "ComplimentaryAllowance"("userId") WHERE "revokedAt" IS NULL;
ALTER TABLE "ComplimentaryAllowance" ADD CONSTRAINT "ComplimentaryAllowance_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- The record is its own history: terms never change and a revocation is final. A different allowance is a new row.
CREATE FUNCTION complimentary_allowance_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD."revokedAt" IS NOT NULL OR NEW."revokedAt" IS NULL
     OR (NEW.id, NEW."userId", NEW."monthlyCards", NEW."includesHoloWish", NEW.reason, NEW."grantedBy", NEW."grantedAt")
        IS DISTINCT FROM (OLD.id, OLD."userId", OLD."monthlyCards", OLD."includesHoloWish", OLD.reason, OLD."grantedBy", OLD."grantedAt") THEN
    RAISE EXCEPTION 'ComplimentaryAllowance can only be revoked, once' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER complimentary_allowance_guard BEFORE UPDATE ON "ComplimentaryAllowance" FOR EACH ROW EXECUTE FUNCTION complimentary_allowance_guard();

-- Complimentary credit is always its own unit and source, always expires with its month, and never looks like a purchase.
ALTER TABLE "CreditGrant" ADD CONSTRAINT credit_grant_complimentary_shape CHECK (
  (unit::text = 'COMPLIMENTARY') = (source::text = 'COMPLIMENTARY')
  AND (unit::text <> 'COMPLIMENTARY' OR ("validTo" IS NOT NULL AND amount <= 100 AND "grantKey" LIKE 'comp:%')));
