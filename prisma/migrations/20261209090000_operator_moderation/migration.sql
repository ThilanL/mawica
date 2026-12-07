-- B12 production operator path: report resolution and account suspension. Additive and backward compatible only: three NULLABLE
-- columns on "Report" (existing rows stay open), one index, and one NEW table. Nothing existing is altered or rewritten, so the
-- previous application image keeps working against the migrated schema (expand-only). Applied in production only by the owner-approved
-- `infra/production/prod.sh migrate <tag>` (which re-applies the role grants afterwards).

-- AlterTable
ALTER TABLE "Report" ADD COLUMN "resolvedAt" TIMESTAMPTZ(3),
ADD COLUMN "resolution" VARCHAR(40),
ADD COLUMN "resolvedBy" VARCHAR(80);

-- CreateIndex
CREATE INDEX "Report_resolvedAt_idx" ON "Report"("resolvedAt");

-- CreateTable
CREATE TABLE "AccountSuspension" (
    "userId" UUID NOT NULL,
    "suspendedAt" TIMESTAMPTZ(3) NOT NULL,
    "reason" VARCHAR(200) NOT NULL,
    "suspendedBy" VARCHAR(80) NOT NULL,

    CONSTRAINT "AccountSuspension_pkey" PRIMARY KEY ("userId")
);

-- AddForeignKey
ALTER TABLE "AccountSuspension" ADD CONSTRAINT "AccountSuspension_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;
