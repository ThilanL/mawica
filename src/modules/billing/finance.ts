import "server-only";
import type Stripe from "stripe";
import { db } from "@/lib/db";
import type { Prisma } from "@/generated/prisma/client";
import { lockStripeObject } from "@/modules/billing/checkout/fulfil";
import { SWEEP_BATCH, SWEEP_MIN_AGE_MS, type SweepOptions, type SweepSummary } from "@/modules/billing/checkout/sweep";
import { adoptProviderRefundTx, applyRefundOutcomeTx, refundExpectation, RefundRejectedError, submitRefund, type RefundActor, type RefundProviderAdapter, type RefundView } from "@/modules/billing/refunds";
import type { AuditContext } from "@/modules/billing/financial-audit";
import { stripeGateway } from "@/modules/billing/stripe-gateway";
import { logWebhook } from "@/modules/billing/webhook/log";
import { billingLivemode } from "@/modules/billing/mode";
import { modeMatches, mismatchOutcome } from "@/modules/billing/mode";

/**
 * Stripe E2E: money after the sale. Refunds, subscription payment records, disputes and a read-only Stripe ↔ Mawica comparison.
 *
 *  - Refunds stay staff-approved (Phase 3F: FINANCE / OWNER, reason, evidence, coverage decision). `submitApprovedRefundToStripe` is the
 *    only way money is returned: one Stripe refund on the recorded charge, for the approved amount, idempotent per refund. Completion
 *    is fact-driven: the re-fetched Stripe refund (webhook or sweep) → `applyRefundOutcomeTx`. There is no automatic refund anywhere.
 *  - A paid subscription invoice is recorded as a BillingPayment (charge, PaymentIntent, invoice), so subscription payments can be
 *    refunded and reconciled like Premium Pass orders.
 *  - Disputes are mirrored (BillingDispute) and mark their payment as disputed. Nothing else changes: a dispute is a finance matter.
 *  - Refunds made outside Mawica (e.g. in the Dashboard) are never applied to entitlements; the financial report shows them.
 */

type Tx = Prisma.TransactionClient;
export type FinanceResult = { status: "PROCESSED" | "IGNORED"; outcome: string };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CLOSED_DISPUTE = new Set(["won", "lost", "prevented", "warning_closed"]);
const idOf = (v: unknown): string | null => (typeof v === "string" ? v : v && typeof v === "object" && typeof (v as { id?: unknown }).id === "string" ? (v as { id: string }).id : null);
const ignored = (outcome: string, code: string): FinanceResult => { logWebhook("warn", "finance object not applied", { outcome, code }); return { status: "IGNORED", outcome }; };

// ------------------------------------------------------------------ refunds

/** Restricted-key refund adapter: one refund on the recorded charge for the approved amount (idempotency key = the refund id). */
export const stripeRefundAdapter: RefundProviderAdapter = {
  async submit(r) {
    if (!r.chargeRef) throw new RefundRejectedError("STATE", "No recorded payment to refund");
    const refund = await stripeGateway().createRefund({ charge: r.chargeRef, amount: r.amountMinor, metadata: { mawica_refund_id: r.refundId } }, `mawica-refund-${r.refundId}`);
    if (refund.amount !== r.amountMinor || refund.currency !== "aud" || idOf(refund.charge) !== r.chargeRef || refund.metadata?.mawica_refund_id !== r.refundId) {
      throw new RefundRejectedError("AMOUNT", "The provider refund does not match the approved refund");
    }
    return { providerRefundRef: refund.id };
  },
  /**
   * PG2C (F-4): the refund an earlier attempt already created on the charge (metadata mawica_refund_id), read before a resumed
   * submission. Fails closed: an incomplete refund list or more than one match stops the submission for manual review; a match whose
   * amount, currency or charge differs from the approval is refused like a mismatched create.
   */
  async findExisting(r) {
    if (!r.chargeRef) throw new RefundRejectedError("STATE", "No recorded payment to refund");
    const charge = await stripeGateway().retrieveCharge(r.chargeRef);
    const list = charge.refunds;
    if (!list || list.has_more) throw new RefundRejectedError("STATE", "The charge's refund list is incomplete; review the charge's refunds before resuming");
    const mine = list.data.filter((x) => x.metadata?.mawica_refund_id === r.refundId);
    if (mine.length > 1) throw new RefundRejectedError("STATE", "More than one provider refund exists for this refund; manual review required");
    if (mine.length === 0) return null;
    const [x] = mine;
    if (x.amount !== r.amountMinor || x.currency !== "aud" || idOf(x.charge) !== r.chargeRef) throw new RefundRejectedError("AMOUNT", "The provider refund does not match the approved refund");
    return { providerRefundRef: x.id };
  },
};

/** Sends an APPROVED refund to Stripe (staff tooling / future admin console only; never called automatically). PG2C: an OWNER actor is required. */
export async function submitApprovedRefundToStripe(refundId: string, actor: RefundActor, now = new Date(), context?: AuditContext): Promise<RefundView> {
  return submitRefund({ refundId, now, actor, adapter: stripeRefundAdapter, context });
}

/** Pure: the Phase 3F outcome a Stripe refund status proves. */
export function refundOutcomeOf(status: string | null): "SUCCEEDED" | "FAILED" | "PENDING" {
  if (status === "succeeded") return "SUCCEEDED";
  if (status === "failed" || status === "canceled") return "FAILED";
  return "PENDING"; // pending, requires_action
}

/**
 * Applies one re-fetched Stripe refund. Only refunds Mawica requested (metadata names an existing RefundRequest) and that match its
 * recorded charge and approved amount are applied; anything else on our charges is reported, never applied.
 */
export async function applyStripeRefundTx(tx: Tx, refund: Stripe.Refund, eventAt: Date, now: Date, source: "webhook" | "sweep" = "webhook"): Promise<FinanceResult> {
  // A Refund carries no livemode flag: it is read with this deployment's key (whose mode config.ts checks) and must match a charge
  // recorded in this database, whose billing mode the BillingEnvironment trigger enforces (P2B).
  await lockStripeObject(tx, refund.id);
  const claimed = refund.metadata?.mawica_refund_id;
  const chargeRef = idOf(refund.charge);
  if (typeof claimed !== "string" || !UUID_RE.test(claimed)) {
    const [p] = chargeRef ? await tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM "BillingPayment" WHERE "stripeChargeId" = ${chargeRef}` : [{ n: 0 }];
    return p.n > 0 ? ignored("UNTRACKED_REFUND", "E2E_REFUND") : { status: "IGNORED", outcome: "NOT_MAWICA_REFUND" };
  }
  const exp = await refundExpectation(tx, claimed);
  if (!exp) return ignored("NOT_MAWICA_REFUND", "E2E_REFUND");
  if (!exp.chargeRef || exp.chargeRef !== chargeRef || refund.currency !== "aud" || refund.amount !== exp.amountMinor) return ignored("REFUND_MISMATCH", "E2E_REFUND");
  if (exp.providerRefundRef && exp.providerRefundRef !== refund.id) return ignored("REFUND_MISMATCH", "E2E_REFUND");
  if (exp.status === "APPROVED" || (exp.status === "AWAITING_PROVIDER" && !exp.providerRefundRef)) await adoptProviderRefundTx(tx, claimed, refund.id, now, source);
  const outcome = refundOutcomeOf(refund.status);
  try {
    const r = await applyRefundOutcomeTx(tx, {
      factId: `re:${refund.id}:${refund.status}`, refundId: claimed, providerRefundRef: refund.id, outcome,
      amountMinor: refund.amount, currency: refund.currency, failureReason: refund.failure_reason ?? undefined, occurredAt: eventAt,
    }, now);
    return { status: "PROCESSED", outcome: `REFUND_${r.outcome}` };
  } catch (e) {
    if (e instanceof RefundRejectedError) return ignored(`REFUND_${e.code}`, "E2E_REFUND");
    throw e;
  }
}

// ------------------------------------------------------------------ payments and disputes

/** Records the paid payments of a verified subscription invoice as BillingPayments (idempotent on the charge). */
export async function recordInvoicePaymentsTx(tx: Tx, invoice: Stripe.Invoice, owner: { accountId: string; subscriptionId: string }): Promise<number> {
  if (!modeMatches(invoice.livemode) || invoice.status !== "paid" || invoice.currency !== "aud") return 0;
  let recorded = 0;
  for (const ip of invoice.payments?.data ?? []) {
    if (ip.status !== "paid" || !(typeof ip.amount_paid === "number" && ip.amount_paid > 0)) continue;
    const pi = ip.payment?.payment_intent && typeof ip.payment.payment_intent === "object" ? ip.payment.payment_intent : null;
    const charge = idOf(ip.payment?.charge) ?? idOf(pi?.latest_charge);
    if (!charge || !/^(ch|py)_/.test(charge)) continue;
    const paidAt = ip.status_transitions?.paid_at ?? invoice.status_transitions?.paid_at ?? null;
    await tx.$executeRaw`
      INSERT INTO "BillingPayment" ("accountId","subscriptionId","stripeChargeId","stripePaymentIntentId","stripeInvoiceId",amount,currency,"paidAt",livemode,"updatedAt")
      VALUES (${owner.accountId}::uuid, ${owner.subscriptionId}::uuid, ${charge}, ${idOf(ip.payment?.payment_intent)}, ${invoice.id}, ${ip.amount_paid}, 'aud', ${paidAt ? new Date(paidAt * 1000) : null}, ${billingLivemode()}, now())
      ON CONFLICT ("stripeChargeId") DO NOTHING`;
    const [p] = await tx.$queryRaw<{ accountId: string; subscriptionId: string | null }[]>`
      SELECT "accountId"::text AS "accountId", "subscriptionId"::text AS "subscriptionId" FROM "BillingPayment" WHERE "stripeChargeId" = ${charge}`;
    if (p.accountId !== owner.accountId || p.subscriptionId !== owner.subscriptionId) { logWebhook("warn", "charge recorded for another owner", { code: "E2E_PAYMENT" }); continue; }
    recorded++;
  }
  return recorded;
}

/** Mirrors one re-fetched dispute on one of our payments. A finance matter only: no entitlement, pass or refund changes. */
export async function applyStripeDisputeTx(tx: Tx, dispute: Stripe.Dispute, now: Date): Promise<FinanceResult> {
  if (!modeMatches(dispute.livemode)) return ignored(mismatchOutcome(dispute.livemode), "E2E_DISPUTE");
  await lockStripeObject(tx, dispute.id);
  const chargeRef = idOf(dispute.charge);
  const [p] = chargeRef ? await tx.$queryRaw<{ id: string; accountId: string }[]>`SELECT id::text, "accountId"::text AS "accountId" FROM "BillingPayment" WHERE "stripeChargeId" = ${chargeRef}` : [];
  if (!p) return { status: "IGNORED", outcome: "NOT_MAWICA_PAYMENT" };
  if (dispute.currency !== "aud" || !(dispute.amount > 0)) return ignored("DISPUTE_MISMATCH", "E2E_DISPUTE");
  const closedAt = CLOSED_DISPUTE.has(dispute.status) ? now : null;
  await tx.$executeRaw`
    INSERT INTO "BillingDispute" ("accountId","paymentId","stripeDisputeId",status,reason,amount,currency,livemode,"openedAt","closedAt","updatedAt")
    VALUES (${p.accountId}::uuid, ${p.id}::uuid, ${dispute.id}, ${dispute.status.slice(0, 40)}, ${dispute.reason?.slice(0, 60) ?? null}, ${dispute.amount}, 'aud', ${billingLivemode()}, ${new Date(dispute.created * 1000)}, ${closedAt}, now())
    ON CONFLICT ("stripeDisputeId") DO UPDATE SET status = EXCLUDED.status, reason = EXCLUDED.reason, amount = EXCLUDED.amount,
      "closedAt" = CASE WHEN EXCLUDED."closedAt" IS NULL THEN NULL ELSE COALESCE("BillingDispute"."closedAt", EXCLUDED."closedAt") END, "updatedAt" = now()`;
  await tx.$executeRaw`UPDATE "BillingPayment" SET disputed = true, "updatedAt" = now() WHERE id = ${p.id}::uuid AND NOT disputed`;
  await tx.auditLog.create({ data: { action: "billing.dispute_recorded", meta: { status: dispute.status.slice(0, 40) } } });
  return { status: "PROCESSED", outcome: closedAt ? "DISPUTE_CLOSED" : "DISPUTE_OPEN" };
}

/** Cheap pre-check (no Stripe call): a charge Mawica recorded. */
export async function isOurCharge(tx: Pick<Tx, "$queryRaw">, chargeRef: unknown): Promise<boolean> {
  if (typeof chargeRef !== "string") return false;
  const [r] = await tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM "BillingPayment" WHERE "stripeChargeId" = ${chargeRef}`;
  return r.n > 0;
}

// ------------------------------------------------------------------ recovery and reporting

/** Missed-webhook recovery: refunds AWAITING_PROVIDER at Stripe for five minutes or more are re-fetched and applied. */
export async function sweepRefunds(opts: SweepOptions = {}): Promise<SweepSummary> {
  const now = opts.now ?? new Date();
  const summary: SweepSummary = { checked: 0, outcomes: {}, errors: 0 };
  const scope = opts.accountId ?? null;
  const rows = await db.$queryRaw<{ ref: string }[]>`
    SELECT "providerRefundRef" AS ref FROM "RefundRequest"
     WHERE status = 'AWAITING_PROVIDER' AND "providerRefundRef" LIKE 're\\_%' AND "providerRefundRef" NOT LIKE 're\\_sim\\_%' AND "updatedAt" < ${new Date(now.getTime() - SWEEP_MIN_AGE_MS)}
       AND (${scope}::uuid IS NULL OR "accountId" = ${scope}::uuid)
     ORDER BY "updatedAt" LIMIT ${opts.limit ?? SWEEP_BATCH}`;
  for (const { ref } of rows) {
    summary.checked++;
    try {
      const refund = await stripeGateway().retrieveRefund(ref);
      const r = await db.$transaction((tx) => applyStripeRefundTx(tx, refund, now, now, "sweep"), { timeout: 30_000, maxWait: 15_000 });
      summary.outcomes[r.outcome] = (summary.outcomes[r.outcome] ?? 0) + 1;
    } catch {
      summary.errors++;
    }
  }
  return summary;
}

export type FinancialFinding = "AMOUNT_MISMATCH" | "REFUNDED_AMOUNT_MISMATCH" | "UNTRACKED_REFUND" | "DISPUTE_NOT_RECORDED" | "LIVE_MODE" | "UNREADABLE";

/**
 * Read-only Stripe ↔ Mawica comparison of recorded payments (newest first, bounded): amount, refunded amount, refunds Mawica did not
 * request, and disputes not mirrored. Returns counts and payment ids only (no Stripe ids, amounts or customer data in the summary).
 */
export async function stripeFinancialReport(opts: { accountId?: string; limit?: number } = {}): Promise<{ checked: number; findings: { paymentId: string; finding: FinancialFinding }[] }> {
  const scope = opts.accountId ?? null;
  const rows = await db.$queryRaw<{ id: string; charge: string; amount: number; amountRefunded: number; disputed: boolean }[]>`
    SELECT id::text, "stripeChargeId" AS charge, amount, "amountRefunded", disputed FROM "BillingPayment"
     WHERE livemode = ${billingLivemode()} AND (${scope}::uuid IS NULL OR "accountId" = ${scope}::uuid) ORDER BY "createdAt" DESC LIMIT ${opts.limit ?? 200}`;
  const findings: { paymentId: string; finding: FinancialFinding }[] = [];
  for (const p of rows) {
    let ch: Stripe.Charge;
    try { ch = await stripeGateway().retrieveCharge(p.charge); } catch { findings.push({ paymentId: p.id, finding: "UNREADABLE" }); continue; }
    if (!modeMatches(ch.livemode)) { findings.push({ paymentId: p.id, finding: "LIVE_MODE" }); continue; }
    if (ch.amount !== p.amount) findings.push({ paymentId: p.id, finding: "AMOUNT_MISMATCH" });
    if (ch.amount_refunded !== p.amountRefunded) findings.push({ paymentId: p.id, finding: "REFUNDED_AMOUNT_MISMATCH" });
    if ((ch.refunds?.data ?? []).some((r) => !r.metadata?.mawica_refund_id)) findings.push({ paymentId: p.id, finding: "UNTRACKED_REFUND" });
    if (ch.disputed && !p.disputed) findings.push({ paymentId: p.id, finding: "DISPUTE_NOT_RECORDED" });
  }
  return { checked: rows.length, findings };
}
