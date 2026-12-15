// Consolidated sandbox window, prepared change P-5 (owner-approved 3 December 2026): the staff refund steps of the refund scenarios
// (test plan §4.4), because no staff console exists yet. Local only, and only on the sandbox database (scripts/sandbox-db.mts).
// Every step goes through the same services the product uses (refunds.ts, finance.ts): eligibility, caps, approval rules and the
// verified-outcome path are unchanged. The staff actor is "owner-sandbox" with the FINANCE role.
//   source scripts/e2b-b5-env.sh, then:
//   npx tsx --conditions=react-server scripts/sandbox-refund.mts list --email <user>
//   ... pass --email <user> --pass <passId> [--key <requestKey>]                         customer's voluntary request for an unused pass
//   ... exceptional --email <user> (--payment <id> | --pass <id>) --basis STATUTORY|DUPLICATE_PAYMENT|DEFECTIVE_SERVICE --amount <minor>
//                    --reason "<text>" [--key <requestKey>]                                staff-recorded refund (opens under review)
//   ... approve --refund <id> [--reason "<text>" --evidence <ref>] [--decision KEEP_COVERAGE|END_COVERAGE_NOW]
//   ... reject --refund <id> --reason "<text>"
//   ... submit --refund <id>                                                               the ONLY Stripe write here: refunds.create
// Prints statuses, amounts in minor units and internal ids only; Stripe refund ids as a 6-character suffix. No secret is read or shown.
import { randomUUID } from "node:crypto";
import { isSandboxDatabase } from "./sandbox-db.mts";

try { process.loadEnvFile(".env.local"); } catch { /* real environment */ }
const [cmd] = process.argv.slice(2);
const arg = (n: string) => { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : undefined; };
const fail = (m: string): never => { console.error(m); process.exit(2); };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const need = (n: string, re?: RegExp) => { const v = arg(n); if (!v || (re && !re.test(v))) fail(`Missing or malformed --${n}`); return v as string; };

if (process.env.NODE_ENV === "production" || (process.env.MAWICA_DEPLOY_ENV ?? "local") !== "local") fail("Refusing: local sandbox window only.");
if (!isSandboxDatabase(process.env.DATABASE_URL)) fail("Refusing: DATABASE_URL is not the sandbox database. Run: source scripts/e2b-b5-env.sh");
if (!["list", "pass", "exceptional", "approve", "reject", "submit"].includes(cmd ?? "")) fail("usage: sandbox-refund.mts list|pass|exceptional|approve|reject|submit ... (see the header)");

const { db } = await import("../src/lib/db");
const refunds = await import("../src/modules/billing/refunds");
const STAFF = { type: "STAFF", id: "owner-sandbox", role: "FINANCE" } as const;
const SUBMITTER = { type: "STAFF", id: "owner-sandbox", role: "OWNER" } as const; // PG2C (D-A): submission is OWNER only
const show = (r: { id: string; subject: string; basis: string; status: string; amountMinor: number; entitlementDecision: string | null; providerRefundRef: string | null }) =>
  console.log(`refund ${r.id} ${r.subject} ${r.basis} ${r.status} amount=${r.amountMinor} decision=${r.entitlementDecision ?? "-"} stripe=${r.providerRefundRef ? `…${r.providerRefundRef.slice(-6)}` : "-"}`);

async function account(email: string) {
  const [a] = await db.$queryRaw<{ id: string; userId: string }[]>`
    SELECT a.id::text, a."userId"::text AS "userId" FROM "CreditAccount" a JOIN "user" u ON u.id = a."userId" WHERE u.email = ${email}`;
  return a ?? fail(`No wallet for ${email}`);
}

try {
  if (cmd === "list") {
    const a = await account(need("email"));
    const passes = await db.$queryRaw<{ id: string; status: string; ordinal: number; purchasedAt: Date | null }[]>`
      SELECT id::text, status::text AS status, ordinal, "purchasedAt" FROM "PremiumPass" WHERE "accountId" = ${a.id}::uuid ORDER BY "createdAt"`;
    const pays = await db.$queryRaw<{ id: string; amount: number; amountRefunded: number; disputed: boolean; kind: string }[]>`
      SELECT id::text, amount, "amountRefunded", disputed, CASE WHEN "subscriptionId" IS NOT NULL THEN 'subscription' ELSE 'order' END AS kind
        FROM "BillingPayment" WHERE "accountId" = ${a.id}::uuid ORDER BY "createdAt"`;
    const rows = await db.$queryRaw<{ id: string; subject: string; basis: string; status: string; amountMinor: number; entitlementDecision: string | null; providerRefundRef: string | null }[]>`
      SELECT id::text, subject::text AS subject, basis::text AS basis, status::text AS status, "amountMinor", "entitlementDecision"::text AS "entitlementDecision", "providerRefundRef"
        FROM "RefundRequest" WHERE "accountId" = ${a.id}::uuid ORDER BY "createdAt"`;
    for (const p of passes) console.log(`pass ${p.id} #${p.ordinal} ${p.status}${p.purchasedAt ? " purchased" : ""}`);
    for (const p of pays) console.log(`payment ${p.id} ${p.kind} amount=${p.amount} refunded=${p.amountRefunded}${p.disputed ? " DISPUTED" : ""}`);
    for (const r of rows) show(r);
  } else if (cmd === "pass") {
    const a = await account(need("email"));
    show(await refunds.requestPassRefund({ accountId: a.id, passId: need("pass", UUID), requestKey: arg("key") ?? `sbx-${randomUUID()}`, now: new Date(), actor: { type: "CUSTOMER", id: a.userId }, reason: "sandbox window" }));
  } else if (cmd === "exceptional") {
    const a = await account(need("email"));
    const basis = need("basis", /^(STATUTORY|DUPLICATE_PAYMENT|DEFECTIVE_SERVICE)$/) as "STATUTORY" | "DUPLICATE_PAYMENT" | "DEFECTIVE_SERVICE";
    const amount = Number(need("amount", /^[1-9]\d{0,6}$/));
    const target = arg("payment")
      ? await db.$queryRaw<{ sub: boolean }[]>`SELECT "subscriptionId" IS NOT NULL AS sub FROM "BillingPayment" WHERE id = ${need("payment", UUID)}::uuid AND "accountId" = ${a.id}::uuid`
        .then(([p]) => p ?? fail("No such payment on this wallet"))
        .then((p) => ({ kind: p.sub ? "SUBSCRIPTION_PAYMENT" : "PAYMENT", paymentId: arg("payment")! }) as const)
      : { kind: "PASS", passId: need("pass", UUID) } as const;
    show(await refunds.openExceptionalRefund({ accountId: a.id, requestKey: arg("key") ?? `sbx-${randomUUID()}`, now: new Date(), actor: STAFF, basis, amountMinor: amount, reason: need("reason"), target }));
  } else if (cmd === "approve") {
    const decision = arg("decision");
    if (decision && !/^(KEEP_COVERAGE|END_COVERAGE_NOW)$/.test(decision)) fail("--decision is KEEP_COVERAGE or END_COVERAGE_NOW");
    show(await refunds.approveRefund({ refundId: need("refund", UUID), actor: STAFF, now: new Date(), reason: arg("reason"), evidenceRef: arg("evidence"), entitlementDecision: decision as "KEEP_COVERAGE" | "END_COVERAGE_NOW" | undefined }));
  } else if (cmd === "reject") {
    show(await refunds.rejectRefund({ refundId: need("refund", UUID), actor: STAFF, now: new Date(), reason: need("reason") }));
  } else if (cmd === "submit") {
    const { purchaseRuntimeAllowed } = await import("../src/modules/billing/purchase-gate");
    if (!purchaseRuntimeAllowed()) fail("Refusing: STRIPE_SECRET_KEY is not a restricted sandbox key, or live payments are on.");
    const { submitApprovedRefundToStripe } = await import("../src/modules/billing/finance");
    show(await submitApprovedRefundToStripe(need("refund", UUID), SUBMITTER)); // PG2C: money leaves only on an OWNER submission
  }
} catch (e) {
  const code = e instanceof refunds.RefundRejectedError ? e.code : e instanceof Error ? e.name : "error";
  console.error(`refused: ${code}${e instanceof Error ? ` (${e.message})` : ""}`);
  process.exitCode = 1;
} finally {
  await db.$disconnect();
}
