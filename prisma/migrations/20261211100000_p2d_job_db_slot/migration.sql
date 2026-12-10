-- P2D (WP-J, connection budget): one shared "db-slot" lease so at most ONE scheduled or manual billing job holds database connections
-- at a time (src/modules/billing/jobs.ts). Additive and backward compatible: the job-name CHECK is widened by one value; older
-- application versions never write it. No table, column or index change, so `prisma migrate diff` stays clean.
ALTER TABLE "BillingJobLease" DROP CONSTRAINT billing_job_lease_job;
ALTER TABLE "BillingJobLease" ADD CONSTRAINT billing_job_lease_job CHECK (job IN ('reconcile', 'finance-report', 'deletion-resume', 'db-slot'));
