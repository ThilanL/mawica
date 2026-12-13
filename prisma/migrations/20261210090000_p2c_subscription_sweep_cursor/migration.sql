-- P2C (D1, 10 December 2026): round-robin cursor for the subscription reconciliation sweep.
-- Additive and backward compatible: one nullable column and one index. Existing rows start NULL (swept first). Older application
-- versions ignore the column. No data is rewritten and no constraint or trigger changes.
ALTER TABLE "BillingSubscription" ADD COLUMN "lastSweptAt" TIMESTAMPTZ(3);

CREATE INDEX "BillingSubscription_lastSweptAt_idx" ON "BillingSubscription"("lastSweptAt");
