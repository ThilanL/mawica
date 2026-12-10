// C-3 / C-5 (staging readiness): entry point of the scheduled Container Apps jobs (infra/staging/jobs.json) and of manual runs.
//   npm run billing:job -- reconcile          the E2F reconciliation (same work as npm run billing:reconcile)
//   npm run billing:job -- finance-report     read-only Stripe vs Mawica comparison of recorded payments
//   npm run billing:job -- deletion-resume    resumes unfinished account deletions (retries and waiting billing confirmations)
//   add --manual to record the run as manual instead of scheduled.
// Every run takes the job's database lease (an overlapping run is recorded as SKIPPED and exits 0), is recorded in BillingJobRun and
// prints one JSON line (event "billing_job"): counts and status codes only, never ids, amounts, customer data or secrets.
// Exit 0 succeeded or skipped, 1 failed (the platform records a failed execution and the alert fires), 2 refused or bad usage.
// Allowed locally (not a production build; Stripe jobs need the restricted sandbox key) and in staging under the staging conditions
// with the verified authoritative sandbox account (src/modules/billing/job-commands.ts). Refused everywhere else.
try { process.loadEnvFile(".env.local"); } catch { /* real environment */ }
// P2D connection budget: this process's pool ceiling and session limits (src/lib/db-pool.ts). Set before the database module loads.
process.env.MAWICA_PROCESS_KIND ??= "job";
const { isBillingJob } = await import("../src/modules/billing/jobs");
const job = process.argv[2] ?? "";
const extra = process.argv.slice(3).filter((a) => a !== "--manual");
if (!isBillingJob(job) || extra.length) { console.error("usage: billing-job.mts <reconcile|finance-report|deletion-resume> [--manual]"); process.exit(2); }
const { runBillingJob } = await import("../src/modules/billing/job-commands");
const { db } = await import("../src/lib/db");
try {
  process.exitCode = (await runBillingJob(job, process.argv.includes("--manual") ? "manual" : "scheduled")).exitCode;
} finally {
  await db.$disconnect();
}
