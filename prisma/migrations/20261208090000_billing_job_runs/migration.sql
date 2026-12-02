-- Staging readiness C-6 / C-7: scheduled billing job history and its database-backed lock. Additive only (one enum, two new tables);
-- nothing existing is altered. Rows hold counts and status codes only: no ids of customers, amounts, emails or secrets.

-- CreateEnum
CREATE TYPE "BillingJobStatus" AS ENUM ('RUNNING', 'SUCCEEDED', 'FAILED', 'ABANDONED', 'SKIPPED');

-- CreateTable
CREATE TABLE "BillingJobRun" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "job" VARCHAR(40) NOT NULL,
    "trigger" VARCHAR(20) NOT NULL,
    "status" "BillingJobStatus" NOT NULL,
    "startedAt" TIMESTAMPTZ(3) NOT NULL,
    "heartbeatAt" TIMESTAMPTZ(3) NOT NULL,
    "finishedAt" TIMESTAMPTZ(3),
    "durationMs" INTEGER,
    "errorCode" VARCHAR(60),
    "summary" JSONB,

    CONSTRAINT "BillingJobRun_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BillingJobLease" (
    "job" VARCHAR(40) NOT NULL,
    "runId" UUID NOT NULL,
    "acquiredAt" TIMESTAMPTZ(3) NOT NULL,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "BillingJobLease_pkey" PRIMARY KEY ("job")
);

-- CreateIndex
CREATE INDEX "BillingJobRun_job_startedAt_idx" ON "BillingJobRun"("job", "startedAt");

-- CreateIndex
CREATE INDEX "BillingJobRun_status_heartbeatAt_idx" ON "BillingJobRun"("status", "heartbeatAt");

-- ===================== Hand-written guarantees =====================
ALTER TABLE "BillingJobRun" ADD CONSTRAINT billing_job_run_job CHECK (job IN ('reconcile', 'finance-report', 'deletion-resume'));
ALTER TABLE "BillingJobRun" ADD CONSTRAINT billing_job_run_trigger CHECK ("trigger" IN ('scheduled', 'manual'));
ALTER TABLE "BillingJobRun" ADD CONSTRAINT billing_job_run_finished CHECK (("finishedAt" IS NULL) = (status = 'RUNNING'));
ALTER TABLE "BillingJobRun" ADD CONSTRAINT billing_job_run_duration CHECK ("durationMs" IS NULL OR "durationMs" >= 0);
ALTER TABLE "BillingJobLease" ADD CONSTRAINT billing_job_lease_job CHECK (job IN ('reconcile', 'finance-report', 'deletion-resume'));
ALTER TABLE "BillingJobLease" ADD CONSTRAINT billing_job_lease_window CHECK ("expiresAt" > "acquiredAt");
