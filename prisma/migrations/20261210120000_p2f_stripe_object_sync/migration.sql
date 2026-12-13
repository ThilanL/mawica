-- P2C stream F (D5, 10 December 2026): per-Stripe-object snapshot generation.
-- Stripe objects are now re-fetched BEFORE the database transaction that applies them opens, so no network call holds a pooled
-- connection or lock. A snapshot may then be applied after a newer one; this counter detects that. Each apply transaction claims the
-- generation it read before fetching (compare-and-set under the per-object advisory lock); a mismatch means another snapshot of the
-- same object was applied meanwhile, and the caller fetches again.
-- Additive and backward compatible: one new table, no change to existing tables, constraints or triggers. Older application versions
-- ignore it. No data is written by the migration.
CREATE TABLE "StripeObjectSync" (
    "objectId" VARCHAR(255) NOT NULL,
    "generation" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "StripeObjectSync_pkey" PRIMARY KEY ("objectId"),
    CONSTRAINT "stripe_object_sync_generation_positive" CHECK ("generation" >= 0)
);
