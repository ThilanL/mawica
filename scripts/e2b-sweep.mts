// E2B Premium Pass Checkout sweep (STRIPE-E2B-IMPLEMENTATION-PLAN.md §11, §16). Sandbox only; never runs automatically.
//   npm run billing:sweep                      re-check PENDING Checkout orders older than 5 minutes (read-only Stripe calls; applies state)
//   npm run billing:sweep -- expire-open       rollback: expire every still-open session of a PENDING order (Stripe write)
//   npm run billing:sweep -- subscriptions     E2C: re-sync open subscription checkouts and every subscription not ENDED (read-only Stripe calls)
// Uses the server's STRIPE_SECRET_KEY from .env.local, which must be a restricted sandbox key (the app refuses anything else).
// Prints counts only: no ids, amounts, customer data or secrets.
try { process.loadEnvFile(".env.local"); } catch { /* real environment */ }
const mode = process.argv[2] ?? "pending";
if (!["pending", "expire-open", "subscriptions"].includes(mode)) { console.error("usage: e2b-sweep.mts [pending|expire-open|subscriptions]"); process.exit(2); }
if (process.env.NODE_ENV === "production" || (process.env.MAWICA_DEPLOY_ENV ?? "local") !== "local") { console.error("Refusing: E2B sweep runs only locally (D-1)."); process.exit(2); }

const { purchaseRuntimeAllowed } = await import("../src/modules/billing/purchase-gate");
if (!purchaseRuntimeAllowed()) { console.error("Refusing: STRIPE_SECRET_KEY is not a restricted sandbox key, or live payments are on."); process.exit(2); }
const { reconcilePendingCheckoutOrders, expireOpenCheckoutSessions } = await import("../src/modules/billing/checkout/sweep");
const { reconcileSubscriptions } = await import("../src/modules/billing/subscriptions/sweep");
const { db } = await import("../src/lib/db");
try {
  const s = mode === "expire-open" ? await expireOpenCheckoutSessions() : mode === "subscriptions" ? await reconcileSubscriptions() : await reconcilePendingCheckoutOrders();
  console.log(JSON.stringify({ mode, ...s }));
  process.exitCode = s.errors ? 1 : 0;
} finally {
  await db.$disconnect();
}
