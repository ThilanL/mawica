// PG2D container validation (owner-approved 17 Dec 2026): run INSIDE the shipped jobs image (mounted at test time, never in an image)
// to prove the minimised dependency tree loads and runs the billing code the scheduled jobs and the operator CLI use:
//   docker run --rm --network host -e DATABASE_URL=... -v "$PWD/tests/container:/app/tests-container:ro" mawica-jobs \
//     node_modules/.bin/tsx --conditions=react-server tests-container/jobs-smoke.mts
// Isolated CI database only. No Stripe call: refunds and disputes are processed from FAKE Stripe objects, inside a transaction that is
// always rolled back. Prints one sanitised JSON line per check; exits 1 on any failure.
import { db } from "@/lib/db";
import { PAYMENT_GATES } from "@/modules/billing/flags";
import { getStripe } from "@/lib/stripe";
import { jobEnvironmentCheck } from "@/modules/billing/job-commands";
import { reconcileAll } from "@/modules/billing/integrity";
import { recordFinancialAudit } from "@/modules/billing/financial-audit";
import { applyStripeDisputeTx } from "@/modules/billing/disputes";
import { applyStripeRefundTx } from "@/modules/billing/finance";
import type Stripe from "stripe";

const results: { check: string; ok: boolean; detail?: unknown }[] = [];
async function check(name: string, fn: () => Promise<unknown> | unknown) {
  try {
    const detail = await fn();
    results.push({ check: name, ok: true, detail });
  } catch (e) {
    results.push({ check: name, ok: false, detail: e instanceof Error ? e.name : "error" });
  }
}
const ROLLBACK = Symbol("rollback");
/** Runs fn in a transaction that is always rolled back, returning fn's result. */
async function rolledBack<T>(fn: (tx: Parameters<Parameters<typeof db.$transaction>[0]>[0]) => Promise<T>): Promise<T> {
  let out!: T;
  await db.$transaction(async (tx) => { out = await fn(tx); throw ROLLBACK; }).catch((e) => { if (e !== ROLLBACK) throw e; });
  return out;
}
const assert = (c: unknown, msg: string) => { if (!c) throw new Error(msg); };

await check("prisma client initialises and queries", async () => {
  const [r] = await db.$queryRaw<{ one: number }[]>`SELECT 1::int AS one`;
  assert(r.one === 1, "SELECT 1");
  const [m] = await db.$queryRaw<{ n: number; latest: string }[]>`SELECT count(*)::int AS n, max(migration_name) AS latest FROM "_prisma_migrations" WHERE finished_at IS NOT NULL`;
  return m;
});
await check("payment activation gates are all off", () => {
  assert(Object.values(PAYMENT_GATES).every((v) => v === false), "a payment gate is on");
  return PAYMENT_GATES;
});
await check("Stripe client is unavailable without a key (fail closed, no network)", () => { assert(getStripe() === null, "client without key"); return null; });
await check("environment isolation: misconfigured staging and production refuse, local needs a sandbox key", () => {
  const codes = [
    jobEnvironmentCheck("reconcile", { MAWICA_DEPLOY_ENV: "staging", NEXT_PUBLIC_SITE_URL: "https://elsewhere.example" }),
    jobEnvironmentCheck("reconcile", { MAWICA_DEPLOY_ENV: "production" }),
    jobEnvironmentCheck("reconcile", { MAWICA_DEPLOY_ENV: "elsewhere" }),
    jobEnvironmentCheck("reconcile", {}),
  ].map((c) => (c.ok ? "OK" : c.code));
  assert(codes.every((c) => c !== "OK"), `an environment was accepted: ${codes.join(",")}`);
  return codes;
});
await check("integrity reconciliation runs (all checks, read-only)", async () => {
  const problems = await rolledBack((tx) => reconcileAll(tx, new Date()));
  return { problems: problems.length };
});
await check("financial audit records an event (rolled back)", async () => {
  const id = `container-smoke-${Date.now()}`;
  const seen = await rolledBack(async (tx) => {
    const wrote = await recordFinancialAudit(tx, { action: "refund.submit.adopted", subjectType: "REFUND", subjectId: id, occurredAt: new Date(), amountMinor: 1000, currency: "aud", actor: { type: "SYSTEM", id: "container-smoke" } });
    const [r] = await tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM "FinancialAuditEvent" WHERE "subjectId" = ${id}`;
    return { wrote, rows: r.n };
  });
  assert(seen.wrote && seen.rows === 1, "audit row not written");
  return seen;
});
await check("dispute processing with a fake Stripe dispute (rolled back)", async () => {
  const dispute = { id: "dp_containersmoke000001", object: "dispute", livemode: false, charge: "ch_containersmoke000001", amount: 1000, currency: "aud", status: "needs_response", reason: "fraudulent", balance_transactions: [], created: Math.floor(Date.now() / 1000) } as unknown as Stripe.Dispute;
  const r = await rolledBack((tx) => applyStripeDisputeTx(tx, dispute, new Date()));
  assert(r.status === "PROCESSED" || r.status === "IGNORED", "no result");
  return r;
});
await check("refund processing with a fake Stripe refund (rolled back)", async () => {
  const refund = { id: "re_containersmoke000001", object: "refund", amount: 1000, currency: "aud", status: "succeeded", charge: "ch_containersmoke000001", payment_intent: null, created: Math.floor(Date.now() / 1000), metadata: {} } as unknown as Stripe.Refund;
  const r = await rolledBack((tx) => applyStripeRefundTx(tx, refund, new Date(), new Date()));
  assert(r.status === "PROCESSED" || r.status === "IGNORED", "no result");
  return r;
});

for (const r of results) console.log(JSON.stringify({ event: "container_smoke", ...r }));
await db.$disconnect();
const failed = results.filter((r) => !r.ok).length;
console.log(JSON.stringify({ event: "container_smoke_summary", checks: results.length, failed }));
process.exit(failed ? 1 : 0);
