// E2B B5 scenario S12 only: closes (deletes) a SANDBOX TEST account through the real Phase 3F deletion service, because the customer
// deletion route is still gated off (ACCOUNT_GATES.selfServiceDeletion = false, unchanged). Local B5 database only; never Stripe.
//   source scripts/e2b-b5-env.sh && npx tsx --conditions=react-server scripts/e2b-b5-close-account.mts --email mawica-b5-closure@example.test --confirm CLOSE-B5-TEST-ACCOUNT
// Refuses anything but an @example.test user on the B5 database, a production NODE_ENV, or a missing confirmation phrase.
try { process.loadEnvFile(".env.local"); } catch { /* exported environment */ }
const B5_DB = "mawica_e2b5_sandbox_20261202";
const arg = (n: string) => { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : undefined; };
const email = arg("email")?.trim().toLowerCase() ?? "";
if (arg("confirm") !== "CLOSE-B5-TEST-ACCOUNT" || !/^[a-z0-9.+-]+@example\.test$/.test(email)) { console.error("usage: e2b-b5-close-account.mts --email <...@example.test> --confirm CLOSE-B5-TEST-ACCOUNT"); process.exit(2); }
if (process.env.NODE_ENV === "production") { console.error("Refusing: production NODE_ENV"); process.exit(2); }
if (new URL(process.env.DATABASE_URL ?? "postgres://x/none").pathname.slice(1) !== B5_DB) { console.error(`Refusing: DATABASE_URL is not the B5 database (${B5_DB}). Run: source scripts/e2b-b5-env.sh`); process.exit(2); }

const { db } = await import("../src/lib/db");
const { DELETION_CONFIRMATION, requestAccountDeletion } = await import("../src/modules/account/deletion");
try {
  const user = await db.user.findFirst({ where: { email }, select: { id: true, email: true } });
  if (!user) { console.error("No such test user (sign in once in the browser first)."); process.exit(1); }
  const acc = await db.creditAccount.findUniqueOrThrow({ where: { userId: user.id }, select: { id: true } });
  const now = new Date();
  const view = await requestAccountDeletion({ user, authenticatedAt: now, requestKey: `b5-${crypto.randomUUID()}`, confirmation: DELETION_CONFIRMATION, acknowledgeForfeiture: true, now });
  const [w] = await db.$queryRaw<{ closedAt: Date | null }[]>`SELECT "closedAt" FROM "CreditAccount" WHERE id = ${acc.id}::uuid`;
  console.log(JSON.stringify({ wallet: acc.id, deletionStatus: view.status, walletClosed: !!w?.closedAt }));
} finally {
  await db.$disconnect();
}
