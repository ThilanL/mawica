// E2B B5: TEXT-ONLY state report for one sandbox test user (orders, payments, passes, credits, ledger, Stripe events, finance matters,
// reconciliation). Read-only: never writes, never calls Stripe. Runs only against the dedicated B5 database.
//   source scripts/e2b-b5-env.sh && npx tsx --conditions=react-server scripts/e2b-b5-status.mts --email mawica-b5-buyer@example.test
//   ... --email <deleted user's email> --account <wallet id>      (after S12: the user row is gone, the closed wallet remains)
// Prints no secrets and no card data. The Checkout Session id is printed in full (a test-mode identifier, needed for the S6 expire); other Stripe ids as a suffix only.
try { process.loadEnvFile(".env.local"); } catch { /* exported environment */ }
const B5_DB = "mawica_e2b5_sandbox_20261202";
const arg = (n: string) => { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : undefined; };
const email = arg("email")?.trim().toLowerCase();
if (!email && !arg("account")) { console.error("usage: e2b-b5-status.mts --email <test user email>"); process.exit(2); }
if (new URL(process.env.DATABASE_URL ?? "postgres://x/none").pathname.slice(1) !== B5_DB) { console.error(`Refusing: DATABASE_URL is not the B5 database (${B5_DB}). Run: source scripts/e2b-b5-env.sh`); process.exit(2); }

const { db } = await import("../src/lib/db");
const { reconcileAll } = await import("../src/modules/billing/integrity");
const tail = (v: string | null | undefined) => (v ? `…${v.slice(-6)}` : "-");
const t = (d: Date | null | undefined) => (d ? d.toISOString().replace(".000Z", "Z") : "-");
try {
  const user = await db.user.findFirst({ where: { email }, select: { id: true } });
  // A deleted user has no user row; pass --account <wallet id> (printed by an earlier report) to inspect the closed wallet.
  const [acc] = user ? await db.$queryRaw<{ id: string }[]>`SELECT id::text FROM "CreditAccount" WHERE "userId" = ${user.id}::uuid` : [];
  const accountId = acc?.id ?? arg("account");
  if (!accountId) { console.log(`user: ${user ? "found" : "NOT FOUND (deleted users: pass --account <wallet id> from an earlier report)"}`); process.exit(user ? 1 : 0); }
  const [wallet] = await db.$queryRaw<{ closedAt: Date | null; planKey: string }[]>`SELECT "closedAt", "planKey"::text AS "planKey" FROM "CreditAccount" WHERE id = ${accountId}::uuid`;
  console.log(`user: ${user ? "present" : "deleted"} | wallet ${accountId} | plan ${wallet?.planKey ?? "-"} | closed ${wallet?.closedAt ? t(wallet.closedAt) : "no"}`);

  const credits = await db.$queryRaw<{ unit: string; remaining: number }[]>`
    SELECT unit::text AS unit, COALESCE(SUM(remaining), 0)::int AS remaining FROM "CreditGrant"
     WHERE "accountId" = ${accountId}::uuid AND "validFrom" <= now() AND ("validTo" IS NULL OR "validTo" > now()) GROUP BY unit ORDER BY unit`;
  console.log(`credits now: ${credits.map((c) => `${c.unit}=${c.remaining}`).join(" ") || "none"}`);

  const passes = await db.$queryRaw<{ id: string; status: string; orderId: string | null; earmarked: boolean; intentExpiresAt: Date | null; purchasedAt: Date }[]>`
    SELECT id::text, status::text AS status, "orderId"::text AS "orderId", ("intentRef" IS NOT NULL AND "intentExpiresAt" > now()) AS earmarked, "intentExpiresAt", "purchasedAt"
      FROM "PremiumPass" WHERE "accountId" = ${accountId}::uuid ORDER BY "purchasedAt"`;
  console.log(`premium passes: ${passes.length}`);
  for (const p of passes) console.log(`  pass ${p.id.slice(0, 8)} ${p.status} order ${p.orderId?.slice(0, 8) ?? "-"} ${p.earmarked ? `earmarked until ${t(p.intentExpiresAt)}` : "general"}`);

  const orders = await db.$queryRaw<{ id: string; status: string; purpose: string | null; statusReason: string | null; createdAt: Date; paidAt: Date | null; session: string | null; pi: string | null; fulfilledAt: Date | null }[]>`
    SELECT id::text, status::text AS status, purpose, "statusReason", "createdAt", "paidAt", "stripeCheckoutSessionId" AS session, "stripePaymentIntentId" AS pi, "fulfilledAt"
      FROM "BillingOrder" WHERE "accountId" = ${accountId}::uuid ORDER BY "createdAt"`;
  console.log(`orders: ${orders.length}`);
  for (const o of orders) {
    const [pay] = await db.$queryRaw<{ n: number; amount: number | null; currency: string | null }[]>`
      SELECT count(*)::int AS n, MAX(amount) AS amount, MAX(currency) AS currency FROM "BillingPayment" WHERE "orderId" = ${o.id}::uuid`;
    const ev = o.session ? await db.$queryRaw<{ type: string; status: string; outcome: string | null; attempts: number }[]>`
      SELECT type, status::text AS status, outcome, attempts FROM "StripeEvent" WHERE "objectId" = ${o.session} ORDER BY "stripeCreatedAt", "receivedAt"` : [];
    console.log(`  order ${o.id} ${o.status}${o.statusReason ? ` (${o.statusReason})` : ""} purpose ${o.purpose ?? "-"} created ${t(o.createdAt)} paid ${t(o.paidAt)} fulfilled ${t(o.fulfilledAt)} session ${o.session ?? "-"} pi ${tail(o.pi)}`);
    console.log(`    payments ${pay.n}${pay.n ? ` (${pay.amount} ${pay.currency})` : ""} | passes ${passes.filter((p) => p.orderId === o.id).length} | events ${ev.map((e) => `${e.type.replace("checkout.session.", "")}:${e.status}/${e.outcome ?? "-"}${e.attempts > 1 ? `x${e.attempts}` : ""}`).join(", ") || "none"}`);
  }

  const ledger = await db.$queryRaw<{ kind: string; n: number; delta: number }[]>`
    SELECT kind::text AS kind, count(*)::int AS n, COALESCE(SUM(delta), 0)::int AS delta FROM "LedgerEntry" WHERE "accountId" = ${accountId}::uuid GROUP BY kind ORDER BY kind`;
  console.log(`ledger: ${ledger.map((l) => `${l.kind} ${l.n} (net ${l.delta >= 0 ? "+" : ""}${l.delta})`).join(" | ") || "none"}`);

  const matters = await db.$queryRaw<{ kind: string; status: string; amountMinor: number | null }[]>`
    SELECT kind::text AS kind, status::text AS status, "amountMinor" FROM "FinancialResolution" WHERE "accountId" = ${accountId}::uuid`;
  console.log(`finance matters: ${matters.map((m) => `${m.kind} ${m.status} ${m.amountMinor ?? "-"}`).join(" | ") || "none"}`);

  const refs = new Set([accountId, ...orders.map((o) => o.id), ...passes.map((p) => p.id)]);
  const problems = (await db.$transaction((tx) => reconcileAll(tx, new Date()))).filter((p) => refs.has(p.ref));
  console.log(`reconciliation for this wallet: ${problems.length ? problems.map((p) => p.check).join(", ") : "0 problems"}`);
} finally {
  await db.$disconnect();
}
