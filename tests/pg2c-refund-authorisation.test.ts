// PG2C: refund authorisation in the library (PS-1, owner decision D-A), durable atomic financial audit (PS-2, F-2/F-3, D-C, D-D) and
// safe resumption after the provider's idempotency window (F-4). Isolated local test database, simulated or fake providers only: no
// Stripe call, no real refund, no staging access.
import { createHash } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import type Stripe from "stripe";
import { db } from "@/lib/db";
import type { Tx } from "@/modules/wallet/engine";
import { ensureWallet } from "@/modules/wallet/wallet";
import { grantPremiumPasses } from "@/modules/wallet/passes";
import { PAYMENT_GATES } from "@/modules/billing/flags";
import { REFUND_POLICY, refundPolicy, SEPARATION_OF_DUTIES, type PolicyActor, type RefundAction } from "@/modules/billing/refund-policy";
import { FINANCIAL_AUDIT_ACTIONS, recordFinancialAudit } from "@/modules/billing/financial-audit";
import {
  applyRefundOutcome, approveRefund, cancelRefund, openExceptionalRefund, rejectRefund, requestPassRefund, submitRefund, type RefundActor, type RefundProviderAdapter,
} from "@/modules/billing/refunds";
import { stripeRefundAdapter, submitApprovedRefundToStripe } from "@/modules/billing/finance";
import { __setStripeGatewayForTests, type StripeGateway } from "@/modules/billing/stripe-gateway";
import { planRetentionCleanup } from "@/modules/retention/cleanup";
import { RETENTION_POLICY } from "@/modules/retention/policy";

const T0 = new Date("2027-09-01T00:00:00.000Z");
const DAY = 86_400_000;
const t = (ms: number) => new Date(T0.getTime() + ms);
const run = <T,>(fn: (tx: Tx) => Promise<T>) => db.$transaction(fn, { timeout: 30000, maxWait: 30000 });
let n = 0;
const uid = (p: string) => `${p}${Date.now().toString(36)}${(++n).toString(36)}`;
const key = () => uid("pg2c_").padEnd(16, "x");

const FINANCE: RefundActor = { type: "STAFF", id: "staff-finance-pg2c", role: "FINANCE" };
const OWNER: RefundActor = { type: "STAFF", id: "staff-owner-pg2c", role: "OWNER" };
const SYSTEM: RefundActor = { type: "SYSTEM", id: "refund-policy" };
const ROLELESS: RefundActor = { type: "STAFF", id: "staff-roleless-pg2c" };
const SUPPORT = { type: "STAFF", id: "staff-support-pg2c", role: "SUPPORT" } as unknown as RefundActor;
const CONTEXT = { operator: { oid: "11111111-2222-3333-4444-555555555555", evidence: "entra-token", tokenId: "fake-token-id-pg2c" }, correlationId: "corr-pg2c-1" };

async function person() {
  const id = crypto.randomUUID();
  const u = { id, email: `${id}@pg2c.example.test`, emailVerified: true };
  await db.user.create({ data: { id, name: "", email: u.email, emailVerified: true } });
  await db.profile.create({ data: { userId: id, displayName: "Fixture", termsAcceptedAt: T0 } });
  const acc = await run((tx) => ensureWallet(tx, u, T0));
  const cust = await db.billingCustomer.create({ data: { accountId: acc.id, userId: id, stripeCustomerRef: uid("cus_t"), livemode: false } });
  return { u, acc, cust };
}
type P = Awaited<ReturnType<typeof person>>;
const customer = (p: P): RefundActor => ({ type: "CUSTOMER", id: p.u.id });
async function buyPass(p: P, at = T0, price = 299) {
  const o = await db.billingOrder.create({ data: { accountId: p.acc.id, customerId: p.cust.id, kind: "PREMIUM_PASS", catalogueCode: "premium_card", amountTotal: price, status: "PAID", idempotencyKey: uid("o"), requestHash: "h", livemode: false } });
  await db.billingPayment.create({ data: { accountId: p.acc.id, orderId: o.id, stripeChargeId: uid("ch_t"), amount: price, currency: "aud", paidAt: at, livemode: false } });
  const [g] = await run((tx) => grantPremiumPasses(tx, { orderId: o.id, paidAt: at, actor: { type: "SYSTEM", id: "vitest" } }));
  return { passId: g.passId, orderId: o.id };
}
async function requested(p?: P) {
  const who = p ?? (await person());
  const { passId } = await buyPass(who);
  const r = await requestPassRefund({ accountId: who.acc.id, passId, requestKey: key(), now: t(DAY), actor: customer(who) });
  return { p: who, passId, refundId: r.id };
}
async function approved() {
  const x = await requested();
  await approveRefund({ refundId: x.refundId, actor: FINANCE, now: t(DAY) });
  return x;
}
const code = async (pr: Promise<unknown>) => { const e = await pr.then(() => null, (x) => x); return (e as { code?: string })?.code ?? (e ? (e as Error).message : null); };
const rows = (refundId: string) => db.financialAuditEvent.findMany({ where: { subjectType: "REFUND", subjectId: refundId }, orderBy: { id: "asc" } });
const actions = async (refundId: string) => (await rows(refundId)).map((r) => r.action);
const status = async (refundId: string) => (await db.refundRequest.findUniqueOrThrow({ where: { id: refundId } })).status;
/** A provider adapter that counts calls (and can fail or report an existing refund). */
function countingAdapter(o: { fail?: boolean; existing?: string | null | "THROW" } = {}) {
  const calls = { submit: 0, find: 0 };
  const adapter: RefundProviderAdapter = {
    async submit(r) { calls.submit++; if (o.fail) throw new Error("provider unavailable"); return { providerRefundRef: `re_pg2c_${r.refundId.replace(/-/g, "").slice(0, 20)}` }; },
    ...(o.existing !== undefined ? { async findExisting() { calls.find++; if (o.existing === "THROW") throw new Error("ambiguous"); return o.existing ? { providerRefundRef: o.existing } : null; } } : {}),
  };
  return { adapter, calls };
}

afterAll(async () => {
  __setStripeGatewayForTests(null);
  // Leave no refund drift for the suites that run after this one (they reconcile every refund in the shared test database): finish
  // every refund of this file's fixture users through the normal flow (resume if needed, then a simulated verified success fact).
  const open = await db.$queryRaw<{ id: string; ref: string | null; amountMinor: number }[]>`
    SELECT r.id::text, r."providerRefundRef" AS ref, r."amountMinor" FROM "RefundRequest" r JOIN "CreditAccount" a ON a.id = r."accountId" JOIN "user" u ON u.id = a."userId"
     WHERE u.email LIKE '%@pg2c.example.test' AND r.status = 'AWAITING_PROVIDER'`;
  for (const r of open) {
    const ref = r.ref ?? (await submitRefund({ refundId: r.id, now: t(5 * DAY), actor: OWNER, adapter: countingAdapter({ existing: null }).adapter })).providerRefundRef!;
    await applyRefundOutcome({ factId: uid("rf_pg2c_"), refundId: r.id, providerRefundRef: ref, outcome: "SUCCEEDED", amountMinor: r.amountMinor, currency: "aud", occurredAt: t(6 * DAY) }, t(6 * DAY));
  }
  await db.$disconnect();
});

// --------------------------------------------------------------------------------------------------------------- 1. the policy table
describe("PG2C D-A: the refund authorisation table", () => {
  const ACTORS: [string, PolicyActor, boolean][] = [
    ["customer (owner)", { type: "CUSTOMER", id: "u" }, true],
    ["customer (not owner)", { type: "CUSTOMER", id: "u" }, false],
    ["staff FINANCE", { type: "STAFF", id: "s", role: "FINANCE" }, false],
    ["staff OWNER", { type: "STAFF", id: "s", role: "OWNER" }, false],
    ["staff without a role", { type: "STAFF", id: "s" }, false],
    ["staff SUPPORT", { type: "STAFF", id: "s", role: "SUPPORT" } as unknown as PolicyActor, false],
    ["system", { type: "SYSTEM", id: "refund-policy" }, false],
    ["staff OWNER without an id", { type: "STAFF", id: " ", role: "OWNER" }, false],
  ];
  const EXPECTED: Record<RefundAction, string[]> = {
    request: ["customer (owner)", "staff FINANCE", "staff OWNER"],
    open_exceptional: ["staff FINANCE", "staff OWNER"],
    approve: ["staff FINANCE", "staff OWNER"],
    reject: ["staff FINANCE", "staff OWNER"],
    cancel: ["customer (owner)", "staff FINANCE", "staff OWNER"],
    submit: ["staff OWNER"],
  };

  it.each(Object.keys(EXPECTED) as RefundAction[])("%s: exactly the approved actors are allowed", (action) => {
    const allowed = ACTORS.filter(([, a, owns]) => refundPolicy(action, a, owns).allowed).map(([l]) => l);
    expect(allowed).toEqual(EXPECTED[action]);
  });

  it("the table covers exactly the six actions; no system actor and no approver-submitter rule at launch (D-B)", () => {
    expect(Object.keys(REFUND_POLICY).sort()).toEqual(["approve", "cancel", "open_exceptional", "reject", "request", "submit"]);
    expect(REFUND_POLICY.submit.staffRoles).toEqual(["OWNER"]);
    expect(SEPARATION_OF_DUTIES).toBe(false);
  });

  it("an unknown action is refused", () => {
    expect(refundPolicy("delete" as RefundAction, { type: "STAFF", id: "s", role: "OWNER" }).allowed).toBe(false);
  });
});

// ------------------------------------------------------------------------------------------------ 2. enforcement inside the library
describe("PG2C F-1: every refund function enforces the table itself, before anything changes", () => {
  it.each([["system", SYSTEM], ["staff without a role", ROLELESS], ["staff SUPPORT", SUPPORT]] as const)("approve refuses %s; the refund and the pass are untouched", async (_l, actor) => {
    const { refundId, passId } = await requested();
    expect(await code(approveRefund({ refundId, actor, now: t(DAY) }))).toBe("NOT_AUTHORISED");
    expect(await status(refundId)).toBe("REQUESTED");
    expect((await db.premiumPass.findUniqueOrThrow({ where: { id: passId } })).status).toBe("AVAILABLE");
    expect(await actions(refundId)).toEqual(["refund.requested"]);
  });

  it("approve refuses the customer, even the owner", async () => {
    const { refundId, p } = await requested();
    expect(await code(approveRefund({ refundId, actor: customer(p), now: t(DAY) }))).toBe("NOT_AUTHORISED");
    expect(await status(refundId)).toBe("REQUESTED");
  });

  it("reject refuses system, roleless staff and the customer", async () => {
    const { refundId, p } = await requested();
    for (const actor of [SYSTEM, ROLELESS, customer(p)]) expect(await code(rejectRefund({ refundId, actor, now: t(DAY), reason: "x" }))).toBe("NOT_AUTHORISED");
    expect(await status(refundId)).toBe("REQUESTED");
    expect((await rejectRefund({ refundId, actor: FINANCE, now: t(DAY), reason: "outside policy" })).status).toBe("REJECTED");
  });

  it("cancel: the owning customer may; another customer sees NOT_FOUND (ownership read from the database, not the caller); system is refused", async () => {
    const { refundId, p } = await requested();
    const other = await person();
    expect(await code(cancelRefund({ refundId, actor: customer(other), now: t(DAY) }))).toBe("NOT_FOUND");
    expect(await code(cancelRefund({ refundId, actor: customer(other), accountId: p.acc.id, now: t(DAY) }))).toBe("NOT_FOUND"); // claiming the right wallet does not help
    expect(await code(cancelRefund({ refundId, actor: SYSTEM, now: t(DAY) }))).toBe("NOT_AUTHORISED");
    expect(await status(refundId)).toBe("REQUESTED");
    expect((await cancelRefund({ refundId, actor: customer(p), now: t(DAY) })).status).toBe("CANCELLED");
  });

  it("request: only the wallet's owner (or finance/owner staff); another customer and system are refused", async () => {
    const p = await person();
    const { passId } = await buyPass(p);
    const other = await person();
    expect(await code(requestPassRefund({ accountId: p.acc.id, passId, requestKey: key(), now: t(DAY), actor: customer(other) }))).toBe("NOT_FOUND");
    expect(await code(requestPassRefund({ accountId: p.acc.id, passId, requestKey: key(), now: t(DAY), actor: SYSTEM }))).toBe("NOT_AUTHORISED");
    expect(await db.refundRequest.count({ where: { passId } })).toBe(0);
    expect((await requestPassRefund({ accountId: p.acc.id, passId, requestKey: key(), now: t(DAY), actor: FINANCE })).status).toBe("REQUESTED");
  });

  it("open exceptional refunds: system and customers are refused", async () => {
    const p = await person();
    const { passId } = await buyPass(p);
    for (const actor of [SYSTEM, customer(p), ROLELESS]) {
      expect(await code(openExceptionalRefund({ accountId: p.acc.id, requestKey: key(), now: t(DAY), actor, basis: "STATUTORY", amountMinor: 299, reason: "x", target: { kind: "PASS", passId } }))).toBe("NOT_AUTHORISED");
    }
    expect(await db.refundRequest.count({ where: { passId } })).toBe(0);
  });

  it.each([["FINANCE staff", FINANCE], ["system", SYSTEM], ["roleless staff", ROLELESS]] as const)("submit refuses %s before the provider is called", async (_l, actor) => {
    const { refundId } = await approved();
    const { adapter, calls } = countingAdapter();
    expect(await code(submitRefund({ refundId, now: t(2 * DAY), actor, adapter }))).toBe("NOT_AUTHORISED");
    expect(calls.submit).toBe(0);
    expect(await status(refundId)).toBe("APPROVED");
    expect(await actions(refundId)).toEqual(["refund.requested", "refund.approved"]);
  });

  it("submit refuses the owning customer", async () => {
    const { refundId } = await approved();
    const r = await db.refundRequest.findUniqueOrThrow({ where: { id: refundId }, include: { account: true } });
    const { adapter, calls } = countingAdapter();
    expect(await code(submitRefund({ refundId, now: t(2 * DAY), actor: { type: "CUSTOMER", id: r.account.userId! }, adapter }))).toBe("NOT_AUTHORISED");
    expect(calls.submit).toBe(0);
  });

  it("submitApprovedRefundToStripe needs an OWNER: FINANCE is refused before any Stripe client is built", async () => {
    const { refundId } = await approved();
    let touched = 0;
    __setStripeGatewayForTests(new Proxy({}, { get() { touched++; throw new Error("no Stripe call expected"); } }) as unknown as StripeGateway);
    expect(await code(submitApprovedRefundToStripe(refundId, FINANCE, t(2 * DAY)))).toBe("NOT_AUTHORISED");
    expect(touched).toBe(0);
    expect(await status(refundId)).toBe("APPROVED");
    __setStripeGatewayForTests(null);
  });

  it("an OWNER submission goes through and records who sent the money", async () => {
    const { refundId } = await approved();
    const { adapter, calls } = countingAdapter();
    const v = await submitRefund({ refundId, now: t(2 * DAY), actor: OWNER, adapter, context: CONTEXT });
    expect(v).toMatchObject({ status: "AWAITING_PROVIDER" });
    expect(calls.submit).toBe(1);
    const r = await rows(refundId);
    expect(r.map((x) => x.action)).toEqual(["refund.requested", "refund.approved", "refund.submit.intent", "refund.submit.sent"]);
    expect(r.slice(2).every((x) => x.actorType === "STAFF" && x.actorId === OWNER.id && x.actorRole === "OWNER")).toBe(true);
  });
});

// ----------------------------------------------------------------------------------------------- 3. the durable financial audit
describe("PG2C F-2/F-3: FinancialAuditEvent is atomic with the decision, durable and append-only", () => {
  it("records each decision once, with operator identity and amounts, and never the raw token id", async () => {
    const { refundId } = await requested();
    await approveRefund({ refundId, actor: FINANCE, now: t(DAY), context: CONTEXT });
    await approveRefund({ refundId, actor: FINANCE, now: t(DAY), context: CONTEXT }); // retry: already approved, no second row
    const r = (await rows(refundId)).find((x) => x.action === "refund.approved")!;
    expect((await rows(refundId)).filter((x) => x.action === "refund.approved")).toHaveLength(1);
    expect(r).toMatchObject({ actorType: "STAFF", actorId: FINANCE.id, actorRole: "FINANCE", amountMinor: 299, currency: "aud", operatorOid: CONTEXT.operator.oid, evidenceMode: "entra-token", correlationId: "corr-pg2c-1" });
    expect(r.tokenIdHash).toBe(createHash("sha256").update(CONTEXT.operator.tokenId).digest("hex"));
    expect(JSON.stringify({ ...r, id: String(r.id) })).not.toContain(CONTEXT.operator.tokenId);
    expect(r.detail).toMatchObject({ basis: "VOLUNTARY_14_DAY", entitlementDecision: "PASS_WITHDRAWN" });
  });

  it("if the audit row cannot be written, the decision does not happen (one transaction)", async () => {
    const { refundId, passId } = await requested();
    const boom: RefundActor = { type: "STAFF", id: "staff-audit-boom", role: "FINANCE" };
    await db.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION pg2c_test_boom() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'audit store unavailable'; END $$`);
    await db.$executeRawUnsafe(`CREATE TRIGGER pg2c_test_boom BEFORE INSERT ON "FinancialAuditEvent" FOR EACH ROW WHEN (NEW."actorId" = 'staff-audit-boom') EXECUTE FUNCTION pg2c_test_boom()`);
    try {
      await expect(approveRefund({ refundId, actor: boom, now: t(DAY) })).rejects.toThrow(/audit store unavailable/);
    } finally {
      await db.$executeRawUnsafe(`DROP TRIGGER pg2c_test_boom ON "FinancialAuditEvent"`);
      await db.$executeRawUnsafe(`DROP FUNCTION pg2c_test_boom()`);
    }
    expect(await status(refundId)).toBe("REQUESTED");
    expect((await db.premiumPass.findUniqueOrThrow({ where: { id: passId } })).status).toBe("AVAILABLE");
    expect(await db.refundEvent.count({ where: { refundId, toStatus: "APPROVED" } })).toBe(0);
    expect(await actions(refundId)).toEqual(["refund.requested"]);
  });

  it("if the decision fails, no audit row is written", async () => {
    const { refundId } = await requested();
    await rejectRefund({ refundId, actor: FINANCE, now: t(DAY), reason: "no" });
    expect(await code(approveRefund({ refundId, actor: FINANCE, now: t(DAY) }))).toBe("STATE");
    expect(await actions(refundId)).toEqual(["refund.requested", "refund.rejected"]);
  });

  it("a provider failure leaves intent + failed (resumable); an OWNER resume records resumed + sent", async () => {
    const { refundId } = await approved();
    await expect(submitRefund({ refundId, now: t(2 * DAY), actor: OWNER, adapter: countingAdapter({ fail: true }).adapter })).rejects.toThrow("provider unavailable");
    expect(await db.refundRequest.findUniqueOrThrow({ where: { id: refundId } })).toMatchObject({ status: "AWAITING_PROVIDER", providerRefundRef: null });
    expect(await actions(refundId)).toEqual(["refund.requested", "refund.approved", "refund.submit.intent", "refund.submit.failed"]);
    const ok = countingAdapter({ existing: null });
    await submitRefund({ refundId, now: t(3 * DAY), actor: OWNER, adapter: ok.adapter });
    expect(ok.calls).toEqual({ submit: 1, find: 1 });
    expect(await actions(refundId)).toEqual(["refund.requested", "refund.approved", "refund.submit.intent", "refund.submit.failed", "refund.submit.resumed", "refund.submit.sent"]);
  });

  it("is append-only: UPDATE, DELETE and TRUNCATE are refused", async () => {
    const { refundId } = await requested();
    const [row] = await rows(refundId);
    await expect(db.$executeRawUnsafe(`UPDATE "FinancialAuditEvent" SET reason = 'x' WHERE id = $1`, row.id)).rejects.toThrow(/append-only/);
    await expect(db.$executeRawUnsafe(`DELETE FROM "FinancialAuditEvent" WHERE id = $1`, row.id)).rejects.toThrow(/append-only/);
    await expect(db.$executeRawUnsafe(`TRUNCATE "FinancialAuditEvent"`)).rejects.toThrow(/append-only/);
    expect(await rows(refundId)).toHaveLength(1);
  });

  it("refuses unknown actions, refund rows without an AUD amount, and a malformed token hash", async () => {
    const base = { subjectType: "REFUND" as const, subjectId: crypto.randomUUID(), occurredAt: T0, actor: FINANCE, amountMinor: 1, currency: "aud" };
    await expect(run((tx) => recordFinancialAudit(tx, { ...base, action: "refund.deleted" as never }))).rejects.toThrow(/financial_audit_action_known/);
    await expect(run((tx) => recordFinancialAudit(tx, { ...base, action: "refund.approved", amountMinor: null }))).rejects.toThrow(/financial_audit_refund_amount/);
    await expect(db.$executeRawUnsafe(`INSERT INTO "FinancialAuditEvent" ("occurredAt",action,"subjectType","subjectId","actorType","actorId","tokenIdHash","idempotencyKey") VALUES (now(),'billing.mode.set_live','BILLING_ENVIRONMENT','x','STAFF','s','raw-token','k-${crypto.randomUUID()}')`)).rejects.toThrow(/financial_audit_token_hash/);
    expect([...FINANCIAL_AUDIT_ACTIONS]).toContain("billing.mode.set_live"); // D-D
  });

  it("retention: billing.* AuditLog rows and FinancialAuditEvent are financial audit (7 years, never purged automatically)", async () => {
    const old = new Date(Date.now() - 400 * DAY);
    const billing = await db.auditLog.create({ data: { action: "billing.refund.approved", meta: { marker: "pg2c" }, createdAt: old } });
    const other = await db.auditLog.create({ data: { action: "delivery.published", meta: { marker: "pg2c" }, createdAt: old } });
    const plan = await planRetentionCleanup("APPLICATION_LOG", new Date(), { type: "SYSTEM", id: "vitest" });
    expect(plan.candidateIds).toContain(String(other.id));
    expect(plan.candidateIds).not.toContain(String(billing.id));
    expect(RETENTION_POLICY.FINANCIAL_AUDIT).toMatchObject({ period: { years: 7 }, financial: true, executable: "NEVER_AUTOMATIC" });
    expect(RETENTION_POLICY.FINANCIAL_AUDIT.records).toContain("FinancialAuditEvent");
    expect(RETENTION_POLICY.APPLICATION_LOG.records).toContain("billing.*");
  });
});

// ----------------------------------------------------------------------------------------- 4. resume after the idempotency window
describe("PG2C F-4: a resumed submission adopts the provider refund that already exists", () => {
  async function interrupted() {
    const x = await approved();
    await expect(submitRefund({ refundId: x.refundId, now: t(2 * DAY), actor: OWNER, adapter: countingAdapter({ fail: true }).adapter })).rejects.toThrow();
    return x;
  }

  it("found: adopted with no second create call", async () => {
    const { refundId } = await interrupted();
    const { adapter, calls } = countingAdapter({ existing: "re_pg2c_existing_1" });
    expect(await submitRefund({ refundId, now: t(4 * DAY), actor: OWNER, adapter })).toMatchObject({ providerRefundRef: "re_pg2c_existing_1" });
    expect(calls).toEqual({ submit: 0, find: 1 });
    expect((await actions(refundId)).slice(-2)).toEqual(["refund.submit.resumed", "refund.submit.adopted"]);
  });

  it("ambiguous provider state: stops, stays resumable, nothing created", async () => {
    const { refundId } = await interrupted();
    const { adapter, calls } = countingAdapter({ existing: "THROW" });
    await expect(submitRefund({ refundId, now: t(4 * DAY), actor: OWNER, adapter })).rejects.toThrow("ambiguous");
    expect(calls.submit).toBe(0);
    expect(await db.refundRequest.findUniqueOrThrow({ where: { id: refundId } })).toMatchObject({ status: "AWAITING_PROVIDER", providerRefundRef: null });
  });

  it("a first submission never looks up (nothing can exist yet)", async () => {
    const { refundId } = await approved();
    const { adapter, calls } = countingAdapter({ existing: "re_should_not_be_used" });
    await submitRefund({ refundId, now: t(2 * DAY), actor: OWNER, adapter });
    expect(calls).toEqual({ submit: 1, find: 0 });
  });

  describe("stripeRefundAdapter.findExisting against a fake charge (no Stripe call)", () => {
    const req = (refundId: string) => ({ refundId, amountMinor: 299, currency: "aud" as const, chargeRef: "ch_pg2c_1" });
    const refund = (id: string, refundId: string, o: Partial<Stripe.Refund> = {}) => ({ id, amount: 299, currency: "aud", charge: "ch_pg2c_1", metadata: { mawica_refund_id: refundId }, ...o }) as Stripe.Refund;
    const withCharge = (data: Stripe.Refund[], hasMore = false) =>
      __setStripeGatewayForTests({ retrieveCharge: async () => ({ id: "ch_pg2c_1", refunds: { data, has_more: hasMore } }) } as unknown as StripeGateway);
    const ID = "0b1c2d3e-0000-4000-8000-000000000001";

    it("one match: adopted; none: null; other refunds on the charge are ignored", async () => {
      withCharge([refund("re_a", ID), refund("re_other", crypto.randomUUID())]);
      expect(await stripeRefundAdapter.findExisting!(req(ID))).toEqual({ providerRefundRef: "re_a" });
      withCharge([refund("re_other", crypto.randomUUID())]);
      expect(await stripeRefundAdapter.findExisting!(req(ID))).toBeNull();
    });

    it("fails closed: two matches, an incomplete list, or a mismatched amount", async () => {
      withCharge([refund("re_a", ID), refund("re_b", ID)]);
      expect(await code(stripeRefundAdapter.findExisting!(req(ID)))).toBe("STATE");
      withCharge([], true);
      expect(await code(stripeRefundAdapter.findExisting!(req(ID)))).toBe("STATE");
      withCharge([refund("re_a", ID, { amount: 100 })]);
      expect(await code(stripeRefundAdapter.findExisting!(req(ID)))).toBe("AMOUNT");
    });
  });
});

describe("PG2C: live-payment safety gates unchanged", () => {
  it("every committed payment gate is still off", () => {
    expect(Object.values(PAYMENT_GATES).every((g) => g === false)).toBe(true);
  });
});
