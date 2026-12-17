import "server-only";
import type Stripe from "stripe";
import type { Prisma } from "@/generated/prisma/client";
import { lockStripeObject } from "@/modules/billing/checkout/fulfil";
import { recordFinancialAudit, type FinancialAuditAction } from "@/modules/billing/financial-audit";
import { billingLivemode, mismatchOutcome, modeMatches } from "@/modules/billing/mode";
import { logWebhook } from "@/modules/billing/webhook/log";
import { clawBackDisputedPass, forfeitPass, holdPassForDispute, releaseDisputedPass, restoreDisputedPass, type DisputePassResult } from "@/modules/wallet/passes";
import type { FinanceResult } from "@/modules/billing/finance";

/**
 * PG2D: the Stripe card-dispute lifecycle (API 2026-11-18.endive) and its entitlement effects.
 *
 * Input is always a VERIFIED dispute: the webhook handler re-fetches it from Stripe (never trusting the event payload) under a
 * per-object generation token, so an older snapshot that arrives late is refused before it gets here (out-of-order delivery).
 * Everything below runs in the webhook's one transaction, under the dispute's advisory lock and the mirror row's lock:
 *
 *  1. Mirror: BillingDispute (status, amount, funds withdrawn / reinstated from the dispute's balance transactions), payment marked
 *     disputed. A dispute must match a payment Mawica recorded (charge), in AUD, for no more than that payment, in this environment's
 *     mode; otherwise it is ignored and logged (never applied to another payment or account).
 *  2. History: one append-only BillingDisputeEvent per verified change, unique per provider fact. A duplicate delivery of an event
 *     that was already applied, or a snapshot that changes nothing, adds no row and causes no effect.
 *  3. Entitlements (approved policy, 1B §11.5): unspent premium passes of the disputed order are HELD while the dispute is open,
 *     CLAWED BACK if it is lost and given back if it is won (RELEASED; RESTORED after a win that follows a loss, e.g. on appeal).
 *     The dispute's entitlementState makes every step happen once. Proportionate for partial disputes: at most ceil(amount / unit
 *     price) passes are held and floor(amount / unit price) clawed back, so a customer is never penalised beyond the disputed amount.
 *     Never: a negative balance, a used pass taken back, a scheduled card cancelled, a subscription ended, a refund issued.
 *     Where the approved policy defines nothing (subscription coverage and allowances, a pass reserved for a scheduled card, a
 *     refund that overlaps the dispute, a status Stripe added later, "prevented"), the dispute is marked reviewRequired with a
 *     reason and nothing else happens (owner decisions PG2D-D1..D5).
 *  4. Financial audit: one append-only FinancialAuditEvent per observation (recorded / status / funds) and per adjustment, keyed by
 *     the history row, with the provider event id as correlation id. Identifiers and amounts only: no payload, no card data, no PII.
 */

type Tx = Prisma.TransactionClient;

export const DISPUTE_PHASE: Record<string, "OPEN" | "APPEAL" | "WON" | "LOST" | "PREVENTED"> = {
  warning_needs_response: "OPEN", warning_under_review: "OPEN", needs_response: "OPEN", under_review: "OPEN",
  appeal_needs_response: "APPEAL", appeal_under_review: "APPEAL",
  won: "WON", warning_closed: "WON",
  lost: "LOST",
  prevented: "PREVENTED",
};
export const CLOSED_DISPUTE_STATUSES = new Set(["won", "lost", "prevented", "warning_closed"]);
export type DisputeFact = { eventId?: string; eventType?: string };
type EntitlementState = "NONE" | "HELD" | "RELEASED" | "CLAWED_BACK" | "RESTORED";
type EntitlementAction = "NONE" | "HELD" | "RELEASED" | "CLAWED_BACK" | "RESTORED" | "REVIEW";

const idOf = (v: unknown): string | null => (typeof v === "string" ? v : v && typeof v === "object" && typeof (v as { id?: unknown }).id === "string" ? (v as { id: string }).id : null);
const ignored = (outcome: string): FinanceResult => { logWebhook("warn", "dispute not applied", { outcome, code: "PG2D_DISPUTE" }); return { status: "IGNORED", outcome }; };

/** Funds Stripe withdrew for the dispute and reinstated after it, from the dispute's own balance transactions (gross, minor units). */
export function disputeFunds(d: Pick<Stripe.Dispute, "balance_transactions">): { withdrawn: number; reinstated: number } {
  let withdrawn = 0, reinstated = 0;
  for (const bt of d.balance_transactions ?? []) {
    if (!bt || typeof bt.amount !== "number") continue;
    if (bt.amount < 0) withdrawn += -bt.amount;
    else if (bt.amount > 0) reinstated += bt.amount;
  }
  return { withdrawn, reinstated };
}

type PaymentRow = { id: string; accountId: string; amount: number; amountRefunded: number; currency: string; orderId: string | null; subscriptionId: string | null; unit: number | null; quantity: number | null };
type MirrorRow = { id: string; paymentId: string; status: string; fundsWithdrawnMinor: number; fundsReinstatedMinor: number; entitlementState: EntitlementState; reviewRequired: boolean };

export async function applyStripeDisputeTx(tx: Tx, dispute: Stripe.Dispute, now: Date, fact: DisputeFact = {}): Promise<FinanceResult> {
  if (!modeMatches(dispute.livemode)) return ignored(mismatchOutcome(dispute.livemode));
  if (typeof dispute.id !== "string" || !/^(dp|du)_[A-Za-z0-9_]{1,76}$/.test(dispute.id)) return ignored("DISPUTE_MISMATCH");
  await lockStripeObject(tx, dispute.id);
  const chargeRef = idOf(dispute.charge);
  const [p] = chargeRef ? await tx.$queryRaw<PaymentRow[]>`
    SELECT b.id::text, b."accountId"::text AS "accountId", b.amount, b."amountRefunded", b.currency, b."orderId"::text AS "orderId", b."subscriptionId"::text AS "subscriptionId",
           (o."amountTotal" / NULLIF(o.quantity, 0)) AS unit, o.quantity
      FROM "BillingPayment" b LEFT JOIN "BillingOrder" o ON o.id = b."orderId"
     WHERE b."stripeChargeId" = ${chargeRef} FOR UPDATE OF b` : [];
  if (!p) return { status: "IGNORED", outcome: "NOT_MAWICA_PAYMENT" };
  if (dispute.currency !== "aud" || p.currency !== "aud" || !Number.isSafeInteger(dispute.amount) || !(dispute.amount > 0) || dispute.amount > p.amount) return ignored("DISPUTE_MISMATCH");
  const status = String(dispute.status).slice(0, 40);
  const funds = disputeFunds(dispute);
  const [prev] = await tx.$queryRaw<MirrorRow[]>`
    SELECT id::text, "paymentId"::text AS "paymentId", status, "fundsWithdrawnMinor", "fundsReinstatedMinor", "entitlementState", "reviewRequired"
      FROM "BillingDispute" WHERE "stripeDisputeId" = ${dispute.id} FOR UPDATE`;
  if (prev && prev.paymentId !== p.id) return ignored("DISPUTE_MISMATCH"); // a dispute never moves to another payment
  const factKey = (fact.eventId ?? `snapshot:${status}:${funds.withdrawn}:${funds.reinstated}`).slice(0, 255);
  if (prev) {
    // A provider fact already applied changes nothing, not even the mirror (checked before any write, so a replayed event can never
    // move the recorded status away from the entitlement state it produced).
    const [seen] = await tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM "BillingDisputeEvent" WHERE "disputeId" = ${prev.id}::uuid AND "factKey" = ${factKey}`;
    if (seen.n > 0) return { status: "PROCESSED", outcome: CLOSED_DISPUTE_STATUSES.has(prev.status) ? "DISPUTE_CLOSED" : "DISPUTE_OPEN" };
  }

  const closedAt = CLOSED_DISPUTE_STATUSES.has(status) ? now : null;
  const [mirror] = await tx.$queryRaw<{ id: string }[]>`
    INSERT INTO "BillingDispute" ("accountId","paymentId","stripeDisputeId",status,reason,amount,currency,livemode,"openedAt","closedAt","fundsWithdrawnMinor","fundsReinstatedMinor","updatedAt")
    VALUES (${p.accountId}::uuid, ${p.id}::uuid, ${dispute.id}, ${status}, ${dispute.reason?.slice(0, 60) ?? null}, ${dispute.amount}, 'aud', ${billingLivemode()},
            ${new Date(dispute.created * 1000)}, ${closedAt}, ${funds.withdrawn}, ${funds.reinstated}, now())
    ON CONFLICT ("stripeDisputeId") DO UPDATE SET status = EXCLUDED.status, reason = EXCLUDED.reason, amount = EXCLUDED.amount,
      "fundsWithdrawnMinor" = EXCLUDED."fundsWithdrawnMinor", "fundsReinstatedMinor" = EXCLUDED."fundsReinstatedMinor",
      "closedAt" = CASE WHEN EXCLUDED."closedAt" IS NULL THEN NULL ELSE COALESCE("BillingDispute"."closedAt", EXCLUDED."closedAt") END, "updatedAt" = now()
    RETURNING id::text`;
  await tx.$executeRaw`UPDATE "BillingPayment" SET disputed = true, "updatedAt" = now() WHERE id = ${p.id}::uuid AND NOT disputed`;
  await tx.auditLog.create({ data: { action: "billing.dispute_recorded", meta: { status } } });
  const outcome = closedAt ? "DISPUTE_CLOSED" : "DISPUTE_OPEN";

  const statusChanged = !prev || prev.status !== status;
  const fundsChanged = !!prev && (prev.fundsWithdrawnMinor !== funds.withdrawn || prev.fundsReinstatedMinor !== funds.reinstated);
  if (!statusChanged && !fundsChanged) return { status: "PROCESSED", outcome }; // nothing new (duplicate or repeated snapshot)

  const effect = await applyEntitlementEffect(tx, { mirrorId: mirror.id, disputeRef: dispute.id, status, amount: dispute.amount, payment: p, state: prev?.entitlementState ?? "NONE" });
  const [history] = await tx.$queryRaw<{ id: bigint }[]>`
    INSERT INTO "BillingDisputeEvent" ("disputeId","factKey","providerEventId","providerEventType","fromStatus","toStatus",amount,currency,"fundsWithdrawnMinor","fundsReinstatedMinor","entitlementAction",outcome)
    VALUES (${mirror.id}::uuid, ${factKey}, ${fact.eventId?.slice(0, 255) ?? null}, ${fact.eventType?.slice(0, 60) ?? null}, ${prev?.status ?? null}, ${status}, ${dispute.amount}, 'aud',
            ${funds.withdrawn}, ${funds.reinstated}, ${effect.action}, ${outcome})
    RETURNING id`;
  if (effect.state !== (prev?.entitlementState ?? "NONE") || effect.review) {
    await tx.$executeRaw`UPDATE "BillingDispute" SET "entitlementState" = ${effect.state}, "reviewRequired" = "reviewRequired" OR ${!!effect.review},
                           "reviewReason" = COALESCE(${effect.review ?? null}, "reviewReason"), "updatedAt" = now() WHERE id = ${mirror.id}::uuid`;
  }

  // Financial audit (same transaction): the observations, then the adjustment. Keyed by the history row: once per provider fact.
  const historyId = String(history.id);
  const audit = (action: FinancialAuditAction, reason: string, extra: Record<string, string | number | boolean | null> = {}) => recordFinancialAudit(tx, {
    action, subjectType: "DISPUTE", subjectId: dispute.id, occurredAt: now, actor: { type: "SYSTEM", id: "stripe-dispute" },
    amountMinor: dispute.amount, currency: "aud", reason, idempotencyKey: `${action}:${dispute.id}:${historyId}`,
    context: { correlationId: fact.eventId ?? `dispute-history:${historyId}` },
    detail: {
      disputeRef: dispute.id, paymentId: p.id, chargeRef, fromStatus: prev?.status ?? null, toStatus: status, providerEventId: fact.eventId ?? null,
      providerEventType: fact.eventType ?? null, financialOperationRef: `dispute-history:${historyId}`, fundsWithdrawnMinor: funds.withdrawn,
      fundsReinstatedMinor: funds.reinstated, outcome, ...extra,
    },
  });
  if (!prev) await audit("dispute.recorded", `dispute recorded (${status})`);
  else if (statusChanged) await audit("dispute.status_changed", `dispute ${prev.status} -> ${status}`);
  if (funds.withdrawn > (prev?.fundsWithdrawnMinor ?? 0)) await audit("dispute.funds_withdrawn", "disputed funds withdrawn by Stripe");
  if (funds.reinstated > (prev?.fundsReinstatedMinor ?? 0)) await audit("dispute.funds_reinstated", "disputed funds reinstated by Stripe");
  const adj = { entitlementAdjustmentRef: effect.passes.length ? `dispute-history:${historyId}` : null, passIds: effect.passes.map((x) => x.passId).join(",").slice(0, 1000) || null,
    ledgerEntryIds: effect.passes.map((x) => x.ledgerEntryId).filter(Boolean).join(",").slice(0, 1000) || null, passCount: effect.passes.length, ...effect.detail };
  const adjAction: Partial<Record<EntitlementAction, FinancialAuditAction>> = { HELD: "dispute.entitlement_held", RELEASED: "dispute.entitlement_released", CLAWED_BACK: "dispute.entitlement_clawed_back", RESTORED: "dispute.entitlement_restored" };
  if (adjAction[effect.action] && effect.passes.length) await audit(adjAction[effect.action]!, effect.reason, adj);
  if (effect.review) await audit("dispute.review_required", `staff decision required: ${effect.review}`, { ...adj, reviewReason: effect.review });
  return { status: "PROCESSED", outcome };
}

type Effect = { state: EntitlementState; action: EntitlementAction; passes: DisputePassResult[]; reason: string; review?: string; detail: Record<string, number | string> };

async function applyEntitlementEffect(tx: Tx, a: { mirrorId: string; disputeRef: string; status: string; amount: number; payment: PaymentRow; state: EntitlementState }): Promise<Effect> {
  const phase = DISPUTE_PHASE[a.status];
  const none = (review?: string, detail: Record<string, number | string> = {}): Effect => ({ state: a.state, action: review ? "REVIEW" : "NONE", passes: [], reason: "no entitlement change", review, detail });
  if (!phase) return none("UNKNOWN_STATUS");
  if (phase === "PREVENTED") return none("PREVENTED_POLICY_UNDEFINED"); // passes stay as they are (held, if held) until staff decide
  if (phase === "APPEAL") return none();

  // Membership payments: the approved policy defines no dispute effect on coverage or allowances (PG2D-D1). Lost → staff decision.
  if (!a.payment.orderId) return phase === "LOST" && a.state !== "CLAWED_BACK" ? none(a.payment.subscriptionId ? "LOST_SUBSCRIPTION_POLICY_UNDEFINED" : "LOST_UNLINKED_PAYMENT") : none();

  const unit = Number(a.payment.unit ?? 0);
  if (!(unit > 0)) return none("ORDER_UNIT_PRICE_UNKNOWN");
  const passes = (where: "held" | "lost" | "available") => tx.$queryRaw<{ id: string; ordinal: number }[]>`
    SELECT id::text, ordinal FROM "PremiumPass" WHERE "orderId" = ${a.payment.orderId}::uuid AND
      CASE ${where} WHEN 'held' THEN status::text = 'DISPUTE_HOLD' AND "disputeId" = ${a.mirrorId}::uuid
                    WHEN 'lost' THEN status::text = 'DISPUTE_LOST' AND "disputeId" = ${a.mirrorId}::uuid
                    ELSE status::text = 'AVAILABLE' END
     ORDER BY ordinal DESC`;
  const base = { accountId: a.payment.accountId, disputeId: a.mirrorId, disputeRef: a.disputeRef };

  if (phase === "OPEN") {
    if (a.state === "HELD" || a.state === "CLAWED_BACK") return none();
    const want = Math.min(Math.ceil(a.amount / unit), Number(a.payment.quantity ?? 0));
    const out: DisputePassResult[] = [];
    for (const x of (await passes("available")).slice(0, want)) out.push(await holdPassForDispute(tx, { ...base, passId: x.id }));
    return { state: "HELD", action: "HELD", passes: out, reason: "dispute open: unspent passes held", detail: { holdTarget: want } };
  }

  if (phase === "WON") {
    if (a.state === "HELD") {
      const out: DisputePassResult[] = [];
      for (const x of await passes("held")) out.push(await releaseOrForfeit(tx, { ...base, passId: x.id }, "card dispute won: pass released"));
      return { state: "RELEASED", action: "RELEASED", passes: out, reason: "dispute won: held passes released", detail: {} };
    }
    if (a.state === "CLAWED_BACK") {
      const out: DisputePassResult[] = [];
      for (const x of await passes("lost")) out.push(await restoreOrForfeit(tx, { ...base, passId: x.id }));
      return { state: "RESTORED", action: "RESTORED", passes: out, reason: "dispute won after it was lost: clawed-back passes restored", detail: {} };
    }
    return none();
  }

  // LOST
  if (a.state === "CLAWED_BACK") return none();
  const target = Math.min(Math.floor(a.amount / unit), Number(a.payment.quantity ?? 0));
  const out: DisputePassResult[] = [];
  const held = await passes("held");
  for (const x of held.slice(0, target)) out.push(await clawBackDisputedPass(tx, { ...base, passId: x.id }));
  if (out.length < target) for (const x of (await passes("available")).slice(0, target - out.length)) out.push(await clawBackDisputedPass(tx, { ...base, passId: x.id }));
  const released: DisputePassResult[] = [];
  for (const x of held.slice(target)) released.push(await releaseOrForfeit(tx, { ...base, passId: x.id }, "card dispute lost for part of the order: pass beyond the disputed amount released"));
  const shortfall = target - out.length;
  const [c] = await tx.$queryRaw<{ scheduled: number; used: number }[]>`
    SELECT count(*) FILTER (WHERE status = 'HELD')::int AS scheduled, count(*) FILTER (WHERE status = 'REDEEMED')::int AS used FROM "PremiumPass" WHERE "orderId" = ${a.payment.orderId}::uuid`;
  const [lostTotal] = await tx.$queryRaw<{ s: number }[]>`SELECT COALESCE(SUM(amount), 0)::int AS s FROM "BillingDispute" WHERE "paymentId" = ${a.payment.id}::uuid AND status = 'lost'`;
  // Order matters: the first applicable reason is recorded (all counts are in the audit detail).
  const review = shortfall > 0 && c.scheduled > 0 ? "LOST_SCHEDULED_PASS_DECISION"
    : a.payment.amountRefunded + lostTotal.s > a.payment.amount ? "REFUND_AND_DISPUTE_OVERLAP"
    : undefined;
  return {
    state: "CLAWED_BACK", action: "CLAWED_BACK", passes: [...out, ...released], review,
    reason: "dispute lost: unspent passes clawed back (used passes are never taken back)",
    detail: { clawBackTarget: target, clawedBack: out.length, releasedBeyondAmount: released.length, usedNotRecovered: Math.min(shortfall, c.used), scheduledPasses: c.scheduled, shortfall },
  };
}

async function walletClosed(tx: Tx, accountId: string): Promise<boolean> {
  const [w] = await tx.$queryRaw<{ closed: boolean }[]>`SELECT ("closedAt" IS NOT NULL) AS closed FROM "CreditAccount" WHERE id = ${accountId}::uuid`;
  return !!w?.closed;
}

/** A pass given back to a wallet that was closed (account deleted) meanwhile is forfeited at once, as at deletion (Phase 3F). */
async function releaseOrForfeit(tx: Tx, o: { accountId: string; passId: string; disputeId: string; disputeRef: string }, reason: string): Promise<DisputePassResult> {
  const r = await releaseDisputedPass(tx, { ...o, reason });
  if (r.changed && (await walletClosed(tx, o.accountId))) await forfeitPass(tx, { accountId: o.accountId, passId: o.passId, actor: { type: "SYSTEM", id: "account-deletion" }, reason: "returned after a dispute to a closed account", evidenceRef: o.disputeRef });
  return r;
}
async function restoreOrForfeit(tx: Tx, o: { accountId: string; passId: string; disputeId: string; disputeRef: string }): Promise<DisputePassResult> {
  const r = await restoreDisputedPass(tx, o);
  if (r.changed && (await walletClosed(tx, o.accountId))) await forfeitPass(tx, { accountId: o.accountId, passId: o.passId, actor: { type: "SYSTEM", id: "account-deletion" }, reason: "returned after a dispute to a closed account", evidenceRef: o.disputeRef });
  return r;
}
