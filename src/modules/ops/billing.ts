import "server-only";
import { randomUUID } from "node:crypto";
import { db } from "@/lib/db";
import type { AuditContext } from "@/modules/billing/financial-audit";
import { executePaymentRecovery, planPaymentRecovery, type RecoveryItem, type RecoveryPlan } from "@/modules/billing/checkout/recovery";
import { stripeFinancialReport, stripeRefundAdapter } from "@/modules/billing/finance";
import { approveRefund, cancelRefund, openExceptionalRefund, rejectRefund, requestPassRefund, submitRefund, RefundRejectedError, type RefundActor, type RefundBasis, type RefundView } from "@/modules/billing/refunds";
import { actorRef, digest, hasRole, type AuthenticatedOperator } from "./operator-auth";

/**
 * P2D (WP-R, owner decision O-8): the database side of the operator billing commands (src/modules/ops/billing-cli.ts). Every money
 * movement reuses the Phase 3F / E2E services (one RefundRequest per refund, append-only RefundEvent history, database caps and
 * triggers); nothing here writes billing tables directly except through those services and the fulfilment path.
 *
 *  - Every mutation needs an AuthenticatedOperator (operator-auth.ts) with the right role, an exact typed confirmation of AMOUNT and
 *    TARGET (`<amount in cents>@<kind>:<first 8 of the id>`, printed by the dry run), and writes one AuditLog row (`billing.*`) with the
 *    operator handle, Entra object id, evidence kind and token id. Never an email, card data or a Stripe secret.
 *  - Request and approval: FINANCE or OWNER. Submission to Stripe (money leaves): OWNER only.
 *  - Request keys are derived from the target, basis and amount, so re-running an executed command returns the same refund.
 *  - None of this reads the purchase kill switch: refunds and recovery must work while new purchases are closed (owner decision O-5).
 */

export class BillingOpsError extends Error {
  constructor(public readonly code: "NOT_FOUND" | "BLOCKED" | "CONFIRM_MISMATCH" | "NOT_AUTHORISED" | "MALFORMED", message: string) { super(message); }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const short = (id: string) => id.replace(/-/g, "").slice(0, 8);
const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
export const confirmFor = (amountMinor: number, kind: string, id: string) => `${amountMinor}@${kind}:${short(id)}`;
const aud = (minor: number) => `AUD ${(minor / 100).toFixed(2)}`;

function staffActor(op: AuthenticatedOperator): RefundActor {
  return { type: "STAFF", id: actorRef(op), role: op.roles.includes("OWNER") ? "OWNER" : "FINANCE" };
}
/** PG2C: the operator identity and one correlation id per command, recorded in every FinancialAuditEvent the command writes. */
function auditContext(op: AuthenticatedOperator): AuditContext {
  return { operator: { oid: op.oid, evidence: String(op.evidence), tokenId: op.tokenId ?? null }, correlationId: randomUUID() };
}
function requireRole(op: AuthenticatedOperator, ...roles: ("OWNER" | "FINANCE")[]) {
  if (!hasRole(op, ...roles)) throw new BillingOpsError("NOT_AUTHORISED", `this command needs the ${roles.join(" or ")} role`);
}
function checkConfirm(given: string, expected: string) {
  if (given !== expected) throw new BillingOpsError("CONFIRM_MISMATCH", `Confirmation mismatch: type exactly the amount and target printed by the dry run (${expected}).`);
}
async function audit(tx: typeof db, action: string, op: AuthenticatedOperator, meta: Record<string, unknown>) {
  await tx.auditLog.create({ data: { action, meta: { operator: op.handle, operatorOid: op.oid, evidence: op.evidence, tokenId: op.tokenId, ...meta } as object } });
}

// ------------------------------------------------------------------ refund request

export const REFUND_BASES = ["VOLUNTARY_14_DAY", "STATUTORY", "DUPLICATE_PAYMENT", "DEFECTIVE_SERVICE"] as const satisfies readonly RefundBasis[];
export type RefundTargetInput = { kind: "order"; id: string } | { kind: "payment"; id: string };
export type RefundRequestInput = { target: RefundTargetInput; basis: RefundBasis; amountMinor?: number; reason: string };
export type RefundRequestPreview = {
  target: string; accountId: string; basis: RefundBasis; amountMinor: number; amount: string; subject: "PREMIUM_PASS" | "SUBSCRIPTION_PAYMENT" | "PAYMENT";
  passId: string | null; passStatus: string | null; paymentId: string | null; refundable: number; purchasedAt: string | null;
  openRefunds: { id: string; status: string; amountMinor: number }[]; requestKey: string; confirm: string;
};

export async function previewRefundRequest(input: RefundRequestInput): Promise<RefundRequestPreview> {
  if (!UUID.test(input.target.id)) throw new BillingOpsError("MALFORMED", `--${input.target.kind} must be an id`);
  if (input.amountMinor !== undefined && (!Number.isSafeInteger(input.amountMinor) || input.amountMinor <= 0)) throw new BillingOpsError("MALFORMED", "--amount is a positive whole number of cents");
  if (input.target.kind === "order") {
    const [o] = await db.$queryRaw<{ accountId: string; kind: string; status: string; quantity: number; amountTotal: number; checkout: boolean }[]>`
      SELECT "accountId"::text AS "accountId", kind::text AS kind, status::text AS status, quantity, "amountTotal", ("stripePriceId" IS NOT NULL) AS checkout
        FROM "BillingOrder" WHERE id = ${input.target.id}::uuid`;
    if (!o || o.kind !== "PREMIUM_PASS") throw new BillingOpsError("NOT_FOUND", "No Premium Pass order with that id");
    const passes = await db.$queryRaw<{ id: string; status: string; purchasedAt: Date }[]>`
      SELECT id::text, status::text AS status, "purchasedAt" FROM "PremiumPass" WHERE "orderId" = ${input.target.id}::uuid ORDER BY ordinal`;
    if (passes.length !== 1 || o.quantity !== 1) throw new BillingOpsError("BLOCKED", passes.length === 0 ? "The order has no pass (unsettled? run: billing payments recover)" : "Multi-pass orders need engineering review");
    const unit = Math.floor(o.amountTotal / o.quantity);
    const amountMinor = input.amountMinor ?? unit;
    if (input.basis === "VOLUNTARY_14_DAY" && amountMinor !== unit) throw new BillingOpsError("MALFORMED", `A voluntary pass refund is always the full pass price (${unit})`);
    if (amountMinor > unit) throw new BillingOpsError("BLOCKED", `The amount is above the pass price (${unit})`);
    const open = await db.$queryRaw<{ id: string; status: string; amountMinor: number }[]>`
      SELECT id::text, status::text AS status, "amountMinor" FROM "RefundRequest" WHERE "passId" = ${passes[0].id}::uuid ORDER BY "requestedAt"`;
    const requestKey = `ops-${digest("refund", "order", input.target.id, input.basis, amountMinor).slice(0, 40)}`;
    return {
      target: `order:${input.target.id}`, accountId: o.accountId, basis: input.basis, amountMinor, amount: aud(amountMinor), subject: "PREMIUM_PASS",
      passId: passes[0].id, passStatus: passes[0].status, paymentId: null, refundable: unit, purchasedAt: iso(passes[0].purchasedAt),
      openRefunds: open, requestKey, confirm: confirmFor(amountMinor, "order", input.target.id),
    };
  }
  if (input.basis === "VOLUNTARY_14_DAY") throw new BillingOpsError("MALFORMED", "VOLUNTARY_14_DAY applies to unused passes: use --order");
  if (input.amountMinor === undefined) throw new BillingOpsError("MALFORMED", "--amount <cents> is required for a payment refund");
  const [p] = await db.$queryRaw<{ accountId: string; subscriptionId: string | null; orderId: string | null; amount: number; amountRefunded: number; paidAt: Date | null; currency: string }[]>`
    SELECT "accountId"::text AS "accountId", "subscriptionId"::text AS "subscriptionId", "orderId"::text AS "orderId", amount, "amountRefunded", "paidAt", currency
      FROM "BillingPayment" WHERE id = ${input.target.id}::uuid`;
  if (!p) throw new BillingOpsError("NOT_FOUND", "No payment with that id");
  if (p.orderId) throw new BillingOpsError("BLOCKED", "This payment belongs to a Premium Pass order: refund it with --order");
  const pending = await db.$queryRaw<{ id: string; status: string; amountMinor: number }[]>`
    SELECT id::text, status::text AS status, "amountMinor" FROM "RefundRequest" WHERE "paymentId" = ${input.target.id}::uuid ORDER BY "requestedAt"`;
  const committed = pending.filter((r) => !["REJECTED", "CANCELLED", "FAILED", "REFUNDED"].includes(r.status)).reduce((a, r) => a + r.amountMinor, 0);
  const refundable = p.amount - p.amountRefunded - committed;
  if (input.amountMinor > refundable) throw new BillingOpsError("BLOCKED", `The amount is above what is still refundable on this payment (${refundable})`);
  const requestKey = `ops-${digest("refund", "payment", input.target.id, input.basis, input.amountMinor).slice(0, 40)}`;
  return {
    target: `payment:${input.target.id}`, accountId: p.accountId, basis: input.basis, amountMinor: input.amountMinor, amount: aud(input.amountMinor),
    subject: p.subscriptionId ? "SUBSCRIPTION_PAYMENT" : "PAYMENT", passId: null, passStatus: null, paymentId: input.target.id, refundable, purchasedAt: iso(p.paidAt),
    openRefunds: pending, requestKey, confirm: confirmFor(input.amountMinor, "payment", input.target.id),
  };
}

export async function executeRefundRequest(input: RefundRequestInput & { op: AuthenticatedOperator; confirm: string; now: Date }): Promise<RefundView> {
  requireRole(input.op, "FINANCE", "OWNER");
  const p = await previewRefundRequest(input);
  checkConfirm(input.confirm, p.confirm);
  const actor = staffActor(input.op);
  const context = auditContext(input.op);
  const view = p.subject === "PREMIUM_PASS" && input.basis === "VOLUNTARY_14_DAY"
    ? await requestPassRefund({ accountId: p.accountId, passId: p.passId!, requestKey: p.requestKey, now: input.now, actor, reason: input.reason, context })
    : await openExceptionalRefund({
      accountId: p.accountId, requestKey: p.requestKey, now: input.now, actor, basis: input.basis as Exclude<RefundBasis, "VOLUNTARY_14_DAY">, amountMinor: p.amountMinor, reason: input.reason, context,
      target: p.passId ? { kind: "PASS", passId: p.passId } : p.subject === "SUBSCRIPTION_PAYMENT" ? { kind: "SUBSCRIPTION_PAYMENT", paymentId: p.paymentId! } : { kind: "PAYMENT", paymentId: p.paymentId! },
    });
  await audit(db, "billing.refund.requested", input.op, { refundId: view.id, target: p.target, basis: input.basis, amountMinor: view.amountMinor, status: view.status });
  return view;
}

// ------------------------------------------------------------------ refund decisions and submission

export type RefundDetail = RefundView & {
  accountId: string; orderId: string | null; paymentId: string | null; subscriptionId: string | null; requestReason: string | null; decisionReason: string | null; evidenceRef: string | null;
  decidedBy: string | null; failureReason: string | null; settledAt: string | null; chargeRef: string | null;
  events: { at: string; from: string | null; to: string; actorType: string; actor: string; role: string | null; reason: string | null }[];
};

export async function refundDetail(refundId: string): Promise<RefundDetail | null> {
  if (!UUID.test(refundId)) throw new BillingOpsError("MALFORMED", "--refund must be an id");
  const [r] = await db.$queryRaw<{ id: string; accountId: string; subject: RefundView["subject"]; basis: RefundBasis; status: RefundView["status"]; amountMinor: number; passId: string | null; orderId: string | null;
    paymentId: string | null; subscriptionId: string | null; requestedAt: Date; entitlementDecision: string | null; providerRefundRef: string | null; requestReason: string | null; decisionReason: string | null;
    evidenceRef: string | null; decidedById: string | null; failureReason: string | null; settledAt: Date | null }[]>`
    SELECT id::text, "accountId"::text AS "accountId", subject::text AS subject, basis::text AS basis, status::text AS status, "amountMinor", "passId"::text AS "passId", "orderId"::text AS "orderId",
           "paymentId"::text AS "paymentId", "subscriptionId"::text AS "subscriptionId", "requestedAt", "entitlementDecision", "providerRefundRef", "requestReason", "decisionReason",
           "evidenceRef", "decidedById", "failureReason", "settledAt"
      FROM "RefundRequest" WHERE id = ${refundId}::uuid`;
  if (!r) return null;
  const [c] = await db.$queryRaw<{ ref: string }[]>`
    SELECT "stripeChargeId" AS ref FROM "BillingPayment"
     WHERE (${r.paymentId}::uuid IS NOT NULL AND id = ${r.paymentId}::uuid) OR (${r.paymentId}::uuid IS NULL AND ${r.orderId}::uuid IS NOT NULL AND "orderId" = ${r.orderId}::uuid)
     ORDER BY "createdAt", id LIMIT 1`;
  const events = await db.$queryRaw<{ occurredAt: Date; fromStatus: string | null; toStatus: string; actorType: string; actorId: string; actorRole: string | null; reason: string | null }[]>`
    SELECT "occurredAt", "fromStatus", "toStatus", "actorType"::text AS "actorType", "actorId", "actorRole", reason FROM "RefundEvent" WHERE "refundId" = ${refundId}::uuid ORDER BY "occurredAt", id`;
  return {
    id: r.id, subject: r.subject, basis: r.basis, status: r.status, amountMinor: r.amountMinor, currency: "aud", passId: r.passId, requestedAt: r.requestedAt.toISOString(),
    entitlementDecision: r.entitlementDecision, providerRefundRef: r.providerRefundRef, accountId: r.accountId, orderId: r.orderId, paymentId: r.paymentId, subscriptionId: r.subscriptionId,
    requestReason: r.requestReason, decisionReason: r.decisionReason, evidenceRef: r.evidenceRef, decidedBy: r.decidedById, failureReason: r.failureReason, settledAt: iso(r.settledAt),
    chargeRef: c?.ref ? `${c.ref.slice(0, 3)}…${c.ref.slice(-4)}` : null,
    events: events.map((e) => ({ at: e.occurredAt.toISOString(), from: e.fromStatus, to: e.toStatus, actorType: e.actorType, actor: e.actorId, role: e.actorRole, reason: e.reason })),
  };
}

async function mustDetail(refundId: string): Promise<RefundDetail> {
  const d = await refundDetail(refundId);
  if (!d) throw new BillingOpsError("NOT_FOUND", "No such refund");
  return d;
}

export type Decision = "approve" | "reject" | "cancel" | "submit";
/** The confirmation each decision needs: amount and refund id (reject/cancel name the action instead of an amount). */
export function decisionConfirm(d: Decision, r: { id: string; amountMinor: number }): string {
  return d === "approve" || d === "submit" ? confirmFor(r.amountMinor, "refund", r.id) : `${d}@refund:${short(r.id)}`;
}

export async function previewDecision(d: Decision, refundId: string): Promise<{ refund: RefundDetail; allowed: boolean; why: string | null; confirm: string }> {
  const r = await mustDetail(refundId);
  const from: Record<Decision, string[]> = { approve: ["REQUESTED", "UNDER_REVIEW"], reject: ["REQUESTED", "UNDER_REVIEW"], cancel: ["REQUESTED", "UNDER_REVIEW", "APPROVED"], submit: ["APPROVED"] };
  // submit also resumes an interrupted submission (AWAITING_PROVIDER without a provider ref; same idempotency key, no second refund).
  const allowed = from[d].includes(r.status) || (d === "submit" && r.status === "AWAITING_PROVIDER" && !r.providerRefundRef);
  let why: string | null = allowed ? null : `the refund is ${r.status}`;
  if (allowed && d === "submit" && !r.chargeRef) why = "no recorded payment to refund";
  return { refund: r, allowed: allowed && !why, why, confirm: decisionConfirm(d, r) };
}

export async function executeDecision(input: {
  decision: Decision; refundId: string; op: AuthenticatedOperator; confirm: string; now: Date; reason?: string; evidenceRef?: string; coverage?: "KEEP_COVERAGE" | "END_COVERAGE_NOW";
}): Promise<RefundView> {
  requireRole(input.op, ...(input.decision === "submit" ? (["OWNER"] as const) : (["FINANCE", "OWNER"] as const)));
  const p = await previewDecision(input.decision, input.refundId);
  checkConfirm(input.confirm, p.confirm);
  const actor = staffActor(input.op);
  const context = auditContext(input.op); // PG2C: the durable record is written by the library, in the decision's own transaction
  let v: RefundView;
  if (input.decision === "approve") v = await approveRefund({ refundId: input.refundId, actor, now: input.now, reason: input.reason, evidenceRef: input.evidenceRef, entitlementDecision: input.coverage, context });
  else if (input.decision === "reject") v = await rejectRefund({ refundId: input.refundId, actor, now: input.now, reason: input.reason ?? "rejected", context });
  else if (input.decision === "cancel") v = await cancelRefund({ refundId: input.refundId, actor, now: input.now, reason: input.reason, context });
  else {
    // Money leaves here: one Stripe refund on the recorded charge, idempotency key mawica-refund-<id>. Completion is fact-driven
    // (the refund webhook, or the reconcile job's refund sweep), never assumed. submitRefund records the intent first and calls
    // Stripe with no transaction open (P2D D5 resolved), so no pooled connection waits on Stripe.
    v = await submitRefund({ refundId: input.refundId, now: input.now, actor, adapter: stripeRefundAdapter, context });
  }
  // Operator activity log (AuditLog, kept 7 years for billing.* since PG2C). The durable, atomic financial record is FinancialAuditEvent.
  await audit(db, `billing.refund.${input.decision === "approve" ? "approved" : input.decision === "reject" ? "rejected" : input.decision === "cancel" ? "cancelled" : "submitted"}`, input.op, {
    refundId: v.id, amountMinor: v.amountMinor, status: v.status, ...(input.coverage ? { coverage: input.coverage } : {}), ...(input.evidenceRef ? { evidenceRef: input.evidenceRef.slice(0, 200) } : {}),
  });
  return v;
}

export async function listRefundsForOps(filter: "open" | "all" | string, limit = 50): Promise<{ id: string; status: string; basis: string; subject: string; amountMinor: number; requestedAt: string; ageHours: number }[]> {
  const open = ["REQUESTED", "UNDER_REVIEW", "APPROVED", "AWAITING_PROVIDER"];
  const statuses = filter === "open" ? open : filter === "all" ? null : [filter];
  const rows = await db.$queryRaw<{ id: string; status: string; basis: string; subject: string; amountMinor: number; requestedAt: Date }[]>`
    SELECT id::text, status::text AS status, basis::text AS basis, subject::text AS subject, "amountMinor", "requestedAt" FROM "RefundRequest"
     WHERE (${statuses}::text[] IS NULL OR status::text = ANY(${statuses}::text[])) ORDER BY "requestedAt" DESC, id LIMIT ${Math.min(Math.max(limit, 1), 200)}`;
  const now = Date.now();
  return rows.map((r) => ({ ...r, requestedAt: r.requestedAt.toISOString(), ageHours: Math.floor((now - r.requestedAt.getTime()) / 3_600_000) }));
}

// ------------------------------------------------------------------ disputes and the finance report (read-only)

export async function listDisputes(opts: { openOnly: boolean; limit?: number }): Promise<{ id: string; status: string; reason: string | null; amountMinor: number; currency: string; openedAt: string; closedAt: string | null; paymentId: string; orderId: string | null; subscriptionId: string | null }[]> {
  const rows = await db.$queryRaw<{ id: string; status: string; reason: string | null; amount: number; currency: string; openedAt: Date; closedAt: Date | null; paymentId: string; orderId: string | null; subscriptionId: string | null }[]>`
    SELECT d.id::text, d.status, d.reason, d.amount, d.currency, d."openedAt", d."closedAt", d."paymentId"::text AS "paymentId", p."orderId"::text AS "orderId", p."subscriptionId"::text AS "subscriptionId"
      FROM "BillingDispute" d JOIN "BillingPayment" p ON p.id = d."paymentId"
     WHERE (${!opts.openOnly} OR d."closedAt" IS NULL) ORDER BY d."openedAt" DESC, d.id LIMIT ${Math.min(Math.max(opts.limit ?? 50, 1), 200)}`;
  return rows.map((r) => ({ id: r.id, status: r.status, reason: r.reason, amountMinor: r.amount, currency: r.currency, openedAt: r.openedAt.toISOString(), closedAt: iso(r.closedAt), paymentId: r.paymentId, orderId: r.orderId, subscriptionId: r.subscriptionId }));
}

export type FinanceReport = {
  since: string; until: string;
  orders: Record<string, { count: number; amountMinor: number }>;
  payments: { count: number; amountMinor: number; refundedMinor: number; disputed: number; premiumPass: number; subscription: number };
  refunds: Record<string, { count: number; amountMinor: number }>;
  disputes: { open: number; openAmountMinor: number; closed: number };
  paidOrdersWithoutPass: number;
  stripe?: { checked: number; findings: Record<string, number> } | { unavailable: string };
};

/** Counts and sums only (no customer data). Orders and payments by creation time within [since, until). */
export async function financeReport(opts: { since: Date; until: Date; stripe?: boolean }): Promise<FinanceReport> {
  const { since, until } = opts;
  const orders = await db.$queryRaw<{ status: string; n: number; s: bigint | null }[]>`
    SELECT status::text AS status, count(*)::int AS n, SUM("amountTotal") AS s FROM "BillingOrder" WHERE "stripePriceId" IS NOT NULL AND "createdAt" >= ${since} AND "createdAt" < ${until} GROUP BY 1`;
  const [pay] = await db.$queryRaw<{ n: number; s: bigint | null; r: bigint | null; d: number; pp: number; sub: number }[]>`
    SELECT count(*)::int AS n, SUM(amount) AS s, SUM("amountRefunded") AS r, count(*) FILTER (WHERE disputed)::int AS d,
           count(*) FILTER (WHERE "orderId" IS NOT NULL)::int AS pp, count(*) FILTER (WHERE "subscriptionId" IS NOT NULL)::int AS sub
      FROM "BillingPayment" WHERE COALESCE("paidAt", "createdAt") >= ${since} AND COALESCE("paidAt", "createdAt") < ${until}`;
  const refunds = await db.$queryRaw<{ status: string; n: number; s: bigint | null }[]>`
    SELECT status::text AS status, count(*)::int AS n, SUM("amountMinor") AS s FROM "RefundRequest" WHERE "requestedAt" >= ${since} AND "requestedAt" < ${until} GROUP BY 1`;
  const [disp] = await db.$queryRaw<{ open: number; openAmount: bigint | null; closed: number }[]>`
    SELECT count(*) FILTER (WHERE "closedAt" IS NULL)::int AS open, SUM(amount) FILTER (WHERE "closedAt" IS NULL) AS "openAmount", count(*) FILTER (WHERE "closedAt" IS NOT NULL)::int AS closed FROM "BillingDispute"`;
  const [gap] = await db.$queryRaw<{ n: number }[]>`
    SELECT count(*)::int AS n FROM "BillingOrder" o JOIN "CreditAccount" a ON a.id = o."accountId"
     WHERE o.kind = 'PREMIUM_PASS' AND o."stripePriceId" IS NOT NULL AND o.status = 'PAID' AND a."closedAt" IS NULL AND NOT EXISTS (SELECT 1 FROM "PremiumPass" p WHERE p."orderId" = o.id)`;
  const num = (v: bigint | null) => Number(v ?? 0);
  const out: FinanceReport = {
    since: since.toISOString(), until: until.toISOString(),
    orders: Object.fromEntries(orders.map((o) => [o.status, { count: o.n, amountMinor: num(o.s) }])),
    payments: { count: pay.n, amountMinor: num(pay.s), refundedMinor: num(pay.r), disputed: pay.d, premiumPass: pay.pp, subscription: pay.sub },
    refunds: Object.fromEntries(refunds.map((r) => [r.status, { count: r.n, amountMinor: num(r.s) }])),
    disputes: { open: disp.open, openAmountMinor: num(disp.openAmount), closed: disp.closed },
    paidOrdersWithoutPass: gap.n,
  };
  if (opts.stripe) {
    try {
      const r = await stripeFinancialReport();
      const findings: Record<string, number> = {};
      for (const f of r.findings) findings[f.finding] = (findings[f.finding] ?? 0) + 1;
      out.stripe = { checked: r.checked, findings };
    } catch { out.stripe = { unavailable: "STRIPE_UNREADABLE" }; }
  }
  return out;
}

// ------------------------------------------------------------------ missing-webhook recovery

export type RecoveryPreview = { plan: RecoveryPlan; actionable: number; totalMinor: number; problems: number; confirm: string };

/** The typed confirmation names how many orders will be settled and their total, plus a digest of exactly which. */
export function recoveryConfirm(items: RecoveryItem[]): string {
  const act = items.filter((i) => i.action && i.orderId).sort((a, b) => a.sessionId.localeCompare(b.sessionId));
  const total = act.reduce((a, i) => a + i.amountMinor, 0);
  return `${act.length}x${total}@recover:${digest(act.map((i) => [i.sessionId, i.orderId, i.action])).slice(0, 8)}`;
}

export async function previewRecovery(opts: { since: Date; now: Date; accountId?: string }): Promise<RecoveryPreview> {
  const plan = await planPaymentRecovery({ since: opts.since, now: opts.now, accountId: opts.accountId });
  const act = plan.items.filter((i) => i.action && i.orderId);
  return { plan, actionable: act.length, totalMinor: act.reduce((a, i) => a + i.amountMinor, 0), problems: plan.items.filter((i) => i.problem).length, confirm: recoveryConfirm(plan.items) };
}

export async function executeRecovery(opts: { since: Date; now: Date; accountId?: string; op: AuthenticatedOperator; confirm: string }) {
  requireRole(opts.op, "FINANCE", "OWNER");
  const p = await previewRecovery(opts);
  checkConfirm(opts.confirm, p.confirm);
  const r = await executePaymentRecovery(p.plan.items, {
    onSettled: (orderId, outcome) => audit(db, "billing.payment_recovered", opts.op, { orderId, outcome }),
  });
  await audit(db, "billing.payment_recovery_run", opts.op, { since: opts.since.toISOString(), scoped: !!opts.accountId, settled: r.settled.length, errors: r.errors, outcomes: r.outcomes });
  return { ...r, problems: p.plan.items.filter((i) => i.problem) };
}

export { RefundRejectedError };

// ------------------------------------------------------------------ billing mode (P2B mode-admin, wired with operator attribution)

/**
 * `billing mode show` / `billing mode set-live`: P2B's mode-admin rules (production only, every shared production condition, every
 * billing table empty, then locked) plus P2D's operator rules: OWNER only, Stripe's authenticated confirmation of the configured live
 * account, a typed confirmation naming that account (`live@<account id>`), a reason, and an AuditLog row with the operator evidence
 * next to P2B's own billing.mode_set_live row (whose operator field is the authenticated `op:<handle>:<oid>`).
 */
export type ModeAdmin = {
  plan: (env: Record<string, string | undefined>) => Promise<import("@/modules/billing/mode-admin").SetLivePlan>;
  setLive: (o: { operator: string; reason: string; env: Record<string, string | undefined>; context?: AuditContext }) => Promise<import("@/modules/billing/mode-admin").SetLivePlan>;
  verifyAccount: (env: Record<string, string | undefined>) => Promise<boolean>;
  account: (env: Record<string, string | undefined>) => string | null;
};
export async function defaultModeAdmin(): Promise<ModeAdmin> {
  const { planSetLive, setBillingModeLive } = await import("@/modules/billing/mode-admin");
  const { productionEnvironmentCheck, verifyProductionAccount } = await import("@/modules/billing/readiness");
  return {
    plan: (env) => planSetLive(env),
    setLive: (o) => setBillingModeLive(o),
    verifyAccount: (env) => verifyProductionAccount(env),
    account: (env) => { const p = productionEnvironmentCheck(env); return p.ok ? p.account : null; },
  };
}

export type ModePreview = {
  database: { livemode: boolean; locked: boolean }; expected: "test" | "live" | null;
  plan: import("@/modules/billing/mode-admin").SetLivePlan; accountVerified: boolean | null; allowed: boolean; why: string | null; confirm: string | null;
};

export async function previewSetLive(env: Record<string, string | undefined>, admin: ModeAdmin): Promise<ModePreview> {
  const { expectedBillingMode } = await import("@/modules/billing/mode");
  const row = await db.billingEnvironment.findUniqueOrThrow({ where: { id: 1 } });
  const plan = await admin.plan(env);
  const base = { database: { livemode: row.livemode === true, locked: !!row.lockedAt }, expected: expectedBillingMode(env), plan };
  if (!plan.ok) return { ...base, accountVerified: null, allowed: false, why: plan.code + (plan.detail ? ` (${plan.detail})` : ""), confirm: null };
  if (plan.alreadyLive) return { ...base, accountVerified: null, allowed: false, why: "ALREADY_LIVE", confirm: null };
  const account = admin.account(env);
  const verified = account ? await admin.verifyAccount(env) : false;
  if (!account || !verified) return { ...base, accountVerified: verified, allowed: false, why: "ACCOUNT_UNVERIFIED", confirm: null };
  return { ...base, accountVerified: true, allowed: true, why: null, confirm: `live@${account}` };
}

export async function executeSetLive(input: { op: AuthenticatedOperator; confirm: string; reason: string; env: Record<string, string | undefined>; admin: ModeAdmin }): Promise<import("@/modules/billing/mode-admin").SetLivePlan> {
  requireRole(input.op, "OWNER");
  const p = await previewSetLive(input.env, input.admin);
  if (!p.allowed || !p.confirm) throw new BillingOpsError("BLOCKED", `set-live is not possible here: ${p.why}`);
  checkConfirm(input.confirm, p.confirm);
  const r = await input.admin.setLive({ operator: actorRef(input.op), reason: input.reason, env: input.env, context: auditContext(input.op) });
  await audit(db, r.ok && !r.alreadyLive ? "billing.mode_set_live_operator" : "billing.mode_set_live_refused", input.op, { result: r.ok ? "LIVE" : r.code });
  if (!r.ok) throw new BillingOpsError("BLOCKED", `set-live refused: ${r.code}`);
  return r;
}
