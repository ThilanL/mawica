// E2F: one operational reconciliation pass (src/modules/billing/operations.ts). Sandbox/local only; never runs automatically.
//   npm run billing:reconcile                 all steps (Stripe reads; writes only what verified state requires, e.g. a refund-ended cancel)
//   npm run billing:reconcile -- --local      lifecycle clock and integrity checks only (no Stripe call)
//   npm run billing:reconcile -- --local --now 2027-01-02T00:05:00Z
//                                             the same, evaluated at a supplied time (P-4, consolidated sandbox window): grace deadlines
//                                             and period ends. Only with --local and only on the sandbox database (scripts/sandbox-db.mts).
//   npm run billing:reconcile -- --scheduled  C-3 (staging readiness): the scheduled form. Runs all steps under the database lease with
//                                             a BillingJobRun history row (src/modules/billing/jobs.ts). Allowed locally (sandbox key)
//                                             and in staging (MAWICA_DEPLOY_ENV=staging, staging conditions and the verified authoritative
//                                             sandbox account; src/modules/billing/job-commands.ts). Not with --local or --now.
// Prints counts only (steps and problems by check): no ids, amounts, customer data or secrets. Exit 1 when any step failed or any
// integrity problem exists, so a scheduler can alert; 2 when refused.
try { process.loadEnvFile(".env.local"); } catch { /* real environment */ }
// P2D connection budget: this process's pool ceiling and session limits (src/lib/db-pool.ts). Set before the database module loads.
process.env.MAWICA_PROCESS_KIND ??= "job";
const local = process.argv.includes("--local");
if (process.argv.includes("--scheduled")) {
  if (local || process.argv.includes("--now")) { console.error("Refusing: --scheduled runs every step at the real time; it cannot be combined with --local or --now."); process.exit(2); }
  const { runBillingJob } = await import("../src/modules/billing/job-commands");
  const { db } = await import("../src/lib/db");
  try {
    process.exitCode = (await runBillingJob("reconcile", "scheduled")).exitCode;
  } finally {
    await db.$disconnect();
  }
  process.exit();
}
const nowAt = process.argv.indexOf("--now");
let now: Date | undefined;
if (nowAt >= 0) {
  const { isSandboxDatabase } = await import("./sandbox-db.mts");
  const raw = process.argv[nowAt + 1] ?? "";
  now = new Date(raw);
  if (!local) { console.error("Refusing: --now is allowed only with --local (no Stripe step runs at a supplied time)."); process.exit(2); }
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/.test(raw) || Number.isNaN(now.getTime())) { console.error("Refusing: --now needs an ISO time with a zone, e.g. 2027-01-02T00:05:00Z."); process.exit(2); }
  if (!isSandboxDatabase(process.env.DATABASE_URL)) { console.error("Refusing: --now runs only on the sandbox database. Run: source scripts/e2b-b5-env.sh"); process.exit(2); }
}
if (process.env.NODE_ENV === "production" || (process.env.MAWICA_DEPLOY_ENV ?? "local") !== "local") { console.error("Refusing: billing reconciliation runs only locally until scheduled jobs are approved."); process.exit(2); }
const { purchaseRuntimeAllowed } = await import("../src/modules/billing/purchase-gate");
if (!local && !purchaseRuntimeAllowed()) { console.error("Refusing: STRIPE_SECRET_KEY is not a restricted sandbox key, or live payments are on. Use --local for the local checks."); process.exit(2); }
const { runBillingReconciliation } = await import("../src/modules/billing/operations");
const { db } = await import("../src/lib/db");
try {
  const r = await runBillingReconciliation({ stripe: !local, now });
  const failed = Object.values(r.steps).some((s) => "failed" in s || ("errors" in s && s.errors > 0));
  console.log(JSON.stringify({ at: r.at, steps: r.steps, problems: r.problemCounts }));
  process.exitCode = failed || r.problems.length ? 1 : 0;
} finally {
  await db.$disconnect();
}
