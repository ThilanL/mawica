// E2F: one operational reconciliation pass (src/modules/billing/operations.ts). Sandbox/local only; never runs automatically.
//   npm run billing:reconcile                 all steps (Stripe reads; writes only what verified state requires, e.g. a refund-ended cancel)
//   npm run billing:reconcile -- --local      lifecycle clock and integrity checks only (no Stripe call)
// Prints counts only (steps and problems by check): no ids, amounts, customer data or secrets. Exit 1 when any step failed or any
// integrity problem exists, so a scheduler can alert.
try { process.loadEnvFile(".env.local"); } catch { /* real environment */ }
const local = process.argv.includes("--local");
if (process.env.NODE_ENV === "production" || (process.env.MAWICA_DEPLOY_ENV ?? "local") !== "local") { console.error("Refusing: billing reconciliation runs only locally until scheduled jobs are approved."); process.exit(2); }
const { purchaseRuntimeAllowed } = await import("../src/modules/billing/purchase-gate");
if (!local && !purchaseRuntimeAllowed()) { console.error("Refusing: STRIPE_SECRET_KEY is not a restricted sandbox key, or live payments are on. Use --local for the local checks."); process.exit(2); }
const { runBillingReconciliation } = await import("../src/modules/billing/operations");
const { db } = await import("../src/lib/db");
try {
  const r = await runBillingReconciliation({ stripe: !local });
  const failed = Object.values(r.steps).some((s) => "failed" in s || ("errors" in s && s.errors > 0));
  console.log(JSON.stringify({ at: r.at, steps: r.steps, problems: r.problemCounts }));
  process.exitCode = failed || r.problems.length ? 1 : 0;
} finally {
  await db.$disconnect();
}
