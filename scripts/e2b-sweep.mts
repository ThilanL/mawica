// E2B Premium Pass Checkout sweep (STRIPE-E2B-IMPLEMENTATION-PLAN.md §11, §16). Sandbox only; never runs automatically.
//   npm run billing:sweep                      re-check PENDING Checkout orders older than 5 minutes (read-only Stripe calls; applies state)
//   npm run billing:sweep -- expire-open       rollback: expire every still-open session of a PENDING order (Stripe write)
//   npm run billing:sweep -- subscriptions     E2C/E2D: re-sync subscriptions; re-send unconfirmed changes; release orphaned Mawica schedules
//   npm run billing:sweep -- refunds           E2E: re-fetch refunds awaiting Stripe for 5+ minutes and apply their verified outcome
//   npm run billing:sweep -- finance-report    E2E: read-only Stripe vs Mawica comparison of recorded payments (counts only)
// Uses the server's STRIPE_SECRET_KEY from .env.local, which must be a restricted sandbox key (the app refuses anything else).
// Prints counts only: no ids, amounts, customer data or secrets.
try { process.loadEnvFile(".env.local"); } catch { /* real environment */ }
// P2D connection budget: this process's pool ceiling and session limits (src/lib/db-pool.ts). Set before the database module loads.
process.env.MAWICA_PROCESS_KIND ??= "job";
const mode = process.argv[2] ?? "pending";
if (!["pending", "expire-open", "subscriptions", "refunds", "finance-report"].includes(mode)) { console.error("usage: e2b-sweep.mts [pending|expire-open|subscriptions|refunds|finance-report]"); process.exit(2); }
if (process.env.NODE_ENV === "production" || (process.env.MAWICA_DEPLOY_ENV ?? "local") !== "local") { console.error("Refusing: E2B sweep runs only locally (D-1)."); process.exit(2); }

const { purchaseRuntimeAllowed } = await import("../src/modules/billing/purchase-gate");
if (!purchaseRuntimeAllowed()) { console.error("Refusing: STRIPE_SECRET_KEY is not a restricted sandbox key, or live payments are on."); process.exit(2); }
const { reconcilePendingCheckoutOrders, expireOpenCheckoutSessions } = await import("../src/modules/billing/checkout/sweep");
const { reconcileSubscriptions } = await import("../src/modules/billing/subscriptions/sweep");
const { sweepRefunds, stripeFinancialReport } = await import("../src/modules/billing/finance");
const { db } = await import("../src/lib/db");
try {
  if (mode === "finance-report") {
    const r = await stripeFinancialReport();
    const counts: Record<string, number> = {};
    for (const f of r.findings) counts[f.finding] = (counts[f.finding] ?? 0) + 1;
    console.log(JSON.stringify({ mode, checked: r.checked, findings: counts }));
    process.exitCode = r.findings.length ? 1 : 0;
  } else {
    const s = mode === "expire-open" ? await expireOpenCheckoutSessions() : mode === "subscriptions" ? await reconcileSubscriptions() : mode === "refunds" ? await sweepRefunds() : await reconcilePendingCheckoutOrders();
    console.log(JSON.stringify({ mode, ...s }));
    process.exitCode = s.errors ? 1 : 0;
  }
} finally {
  await db.$disconnect();
}
