// Sandbox windows (E2B B5 and the consolidated window, P-2): TEXT-ONLY state report for one sandbox test user (orders, payments,
// passes, credits, ledger, Stripe events, finance matters, reconciliation; and since P-2 subscription checkouts, subscriptions, plan
// changes, all payments, refunds and disputes). Read-only: never writes, never calls Stripe. Runs only against the sandbox database.
//   source scripts/e2b-b5-env.sh && npx tsx --conditions=react-server scripts/e2b-b5-status.mts --email mawica-b5-buyer@example.test
//   ... --email <deleted user's email> --account <wallet id>      (after S12: the user row is gone, the closed wallet remains)
// Prints no secrets and no card data. The Checkout Session id is printed in full (a test-mode identifier, needed for the S6 expire); other Stripe ids as a suffix only.
try { process.loadEnvFile(".env.local"); } catch { /* exported environment */ }
const { SANDBOX_DB: B5_DB, isSandboxDatabase } = await import("./sandbox-db.mts");
const arg = (n: string) => { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : undefined; };
const email = arg("email")?.trim().toLowerCase();
if (!email && !arg("account")) { console.error("usage: e2b-b5-status.mts --email <test user email>"); process.exit(2); }
if (!isSandboxDatabase(process.env.DATABASE_URL)) { console.error(`Refusing: DATABASE_URL is not the B5 database (${B5_DB}). Run: source scripts/e2b-b5-env.sh`); process.exit(2); }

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

  // P-2: memberships (E2C/E2D), all payments, refunds and disputes (E2E).
  const checkouts = await db.$queryRaw<{ id: string; status: string; statusReason: string | null; code: string; amount: number; createdAt: Date; session: string | null }[]>`
    SELECT id::text, status::text AS status, "statusReason", "catalogueCode" AS code, "amountTotal" AS amount, "createdAt", "stripeCheckoutSessionId" AS session
      FROM "SubscriptionCheckout" WHERE "accountId" = ${accountId}::uuid ORDER BY "createdAt"`;
  console.log(`subscription checkouts: ${checkouts.length}`);
  for (const c of checkouts) console.log(`  checkout ${c.id} ${c.status}${c.statusReason ? ` (${c.statusReason})` : ""} ${c.code} ${c.amount} created ${t(c.createdAt)} session ${c.session ?? "-"}`);
  const subs = await db.$queryRaw<{ id: string; ref: string; code: string; interval: string; stripeStatus: string | null; state: string; paidThrough: Date | null; cancelAtPeriodEnd: boolean; graceEndsAt: Date | null; endedReason: string | null; lastEvent: Date | null }[]>`
    SELECT id::text, "stripeSubscriptionId" AS ref, "catalogueCode" AS code, interval::text AS interval, "stripeStatus", "entitlementState"::text AS state, "paidThrough",
           "cancelAtPeriodEnd", "graceEndsAt", "endedReason"::text AS "endedReason", "lastStripeEventAt" AS "lastEvent"
      FROM "BillingSubscription" WHERE "accountId" = ${accountId}::uuid ORDER BY "createdAt"`;
  console.log(`subscriptions: ${subs.length}`);
  for (const x of subs) console.log(`  subscription ${x.id.slice(0, 8)} ${tail(x.ref)} ${x.code} ${x.interval} stripe ${x.stripeStatus ?? "-"} state ${x.state} paidThrough ${t(x.paidThrough)}${x.cancelAtPeriodEnd ? " CANCEL_AT_PERIOD_END" : ""}${x.graceEndsAt ? ` graceEnds ${t(x.graceEndsAt)}` : ""}${x.endedReason ? ` ended ${x.endedReason}` : ""} lastEvent ${t(x.lastEvent)}`);
  const changes = await db.$queryRaw<{ id: string; kind: string; status: string; toInterval: string | null; mode: string; submitted: boolean; settlementKind: string | null; amount: number | null; failureReason: string | null; createdAt: Date }[]>`
    SELECT id::text, kind::text AS kind, status::text AS status, "toInterval"::text AS "toInterval", "effectiveMode"::text AS mode, "providerSubmittedAt" IS NOT NULL AS submitted,
           "settlementKind"::text AS "settlementKind", "settlementAmountMinor" AS amount, "failureReason", "createdAt"
      FROM "SubscriptionChange" WHERE "accountId" = ${accountId}::uuid ORDER BY "createdAt"`;
  console.log(`plan changes: ${changes.length}`);
  for (const c of changes) console.log(`  change ${c.id.slice(0, 8)} ${c.kind} ${c.status} to ${c.toInterval ?? "-"} ${c.mode}${c.submitted ? " submitted" : " NOT submitted"} settlement ${c.settlementKind ?? "-"} ${c.amount ?? "-"}${c.failureReason ? ` failed: ${c.failureReason}` : ""} created ${t(c.createdAt)}`);
  const payments = await db.$queryRaw<{ id: string; kind: string; amount: number; refunded: number; currency: string; disputed: boolean; paidAt: Date | null; invoice: string | null }[]>`
    SELECT id::text, CASE WHEN "subscriptionId" IS NOT NULL THEN 'subscription' ELSE 'order' END AS kind, amount, "amountRefunded" AS refunded, currency, disputed, "paidAt", "stripeInvoiceId" AS invoice
      FROM "BillingPayment" WHERE "accountId" = ${accountId}::uuid ORDER BY "createdAt"`;
  console.log(`payments: ${payments.length}`);
  for (const x of payments) console.log(`  payment ${x.id.slice(0, 8)} ${x.kind} ${x.amount} ${x.currency} refunded ${x.refunded}${x.disputed ? " DISPUTED" : ""} paid ${t(x.paidAt)} invoice ${tail(x.invoice)}`);
  const refundRows = await db.$queryRaw<{ id: string; subject: string; basis: string; status: string; amount: number; decision: string | null; ref: string | null; failureReason: string | null }[]>`
    SELECT id::text, subject::text AS subject, basis::text AS basis, status::text AS status, "amountMinor" AS amount, "entitlementDecision"::text AS decision, "providerRefundRef" AS ref, "failureReason"
      FROM "RefundRequest" WHERE "accountId" = ${accountId}::uuid ORDER BY "createdAt"`;
  console.log(`refunds: ${refundRows.length}`);
  for (const r of refundRows) console.log(`  refund ${r.id} ${r.subject} ${r.basis} ${r.status} ${r.amount} decision ${r.decision ?? "-"} stripe ${tail(r.ref)}${r.failureReason ? ` failed: ${r.failureReason}` : ""}`);
  const disputes = await db.$queryRaw<{ id: string; status: string; amount: number; openedAt: Date; closedAt: Date | null }[]>`
    SELECT id::text, status, amount, "openedAt", "closedAt" FROM "BillingDispute" WHERE "accountId" = ${accountId}::uuid ORDER BY "openedAt"`;
  console.log(`disputes: ${disputes.length}`);
  for (const d of disputes) console.log(`  dispute ${d.id.slice(0, 8)} ${d.status} ${d.amount} opened ${t(d.openedAt)} closed ${t(d.closedAt)}`);

  const ledger = await db.$queryRaw<{ kind: string; n: number; delta: number }[]>`
    SELECT kind::text AS kind, count(*)::int AS n, COALESCE(SUM(delta), 0)::int AS delta FROM "LedgerEntry" WHERE "accountId" = ${accountId}::uuid GROUP BY kind ORDER BY kind`;
  console.log(`ledger: ${ledger.map((l) => `${l.kind} ${l.n} (net ${l.delta >= 0 ? "+" : ""}${l.delta})`).join(" | ") || "none"}`);

  const matters = await db.$queryRaw<{ kind: string; status: string; amountMinor: number | null }[]>`
    SELECT kind::text AS kind, status::text AS status, "amountMinor" FROM "FinancialResolution" WHERE "accountId" = ${accountId}::uuid`;
  console.log(`finance matters: ${matters.map((m) => `${m.kind} ${m.status} ${m.amountMinor ?? "-"}`).join(" | ") || "none"}`);

  const refs = new Set([accountId, ...orders.map((o) => o.id), ...passes.map((p) => p.id), ...subs.map((x) => x.id), ...changes.map((c) => c.id),
    ...payments.map((x) => x.id), ...refundRows.map((r) => r.id), ...disputes.map((d) => d.id), ...checkouts.map((c) => c.id)]);
  const problems = (await db.$transaction((tx) => reconcileAll(tx, new Date()))).filter((p) => refs.has(p.ref));
  console.log(`reconciliation for this wallet: ${problems.length ? problems.map((p) => p.check).join(", ") : "0 problems"}`);
} finally {
  await db.$disconnect();
}
