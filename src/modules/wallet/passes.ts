import "server-only";
import { grantCredit, type Tx } from "./engine";
import { modeMatches } from "@/modules/billing/mode";

/**
 * Purchased premium passes (Stripe Phase 3A). A pass is one CreditGrant (unit PREMIUM_PASS, amount 1, source PURCHASE, never
 * expires) in the append-only wallet ledger, plus a PremiumPass lifecycle row and an append-only PremiumPassEvent audit trail.
 *
 * Every operation here:
 *  - runs inside the CALLER's transaction (so it can commit atomically with the business event that caused it);
 *  - locks the pass's ledger grant first, then the pass row (the same order the spend path uses), so a refund and a redemption
 *    of the same pass serialise and exactly one of them wins;
 *  - changes balances only through new ledger entries (compensating entries, never rewrites);
 *  - checks that the pass belongs to the given account;
 *  - records who did it and why.
 *
 * Redemption itself (reserve / commit / release) lives in engine.ts, because publishing, scheduling and the delivery worker all go
 * through reserveCredits / settleReservation.
 *
 * NOT wired to any route or webhook in Phase 3A: no customer can buy, and no payment can create, a pass yet (all payment gates are
 * off; E2 is not authorised). The future verified-payment handler is the only intended caller of grantPremiumPasses.
 */

export const PASS_EARMARK_DAYS = 7;
export const VOLUNTARY_REFUND_DAYS = 14;
const DAY_MS = 86_400_000;

export type Actor = { type: "SYSTEM" | "CUSTOMER" | "STAFF"; id: string };

export class PassNotFoundError extends Error {}
export class PassStateError extends Error {
  constructor(public readonly status: string, message: string) { super(message); }
}
export class PassRefundIneligibleError extends Error {
  constructor(public readonly reason: RefundIneligibleReason) { super(`Premium pass is not refundable: ${reason}`); }
}
export class UnauthorisedPassOperationError extends Error {}

type PassRow = {
  id: string; accountId: string; grantId: string; orderId: string; status: "AVAILABLE" | "HELD" | "REDEEMED" | "REFUND_PENDING" | "REFUNDED" | "FORFEITED" | "DISPUTE_HOLD" | "DISPUTE_LOST";
  intentRef: string | null; intentExpiresAt: Date | null; reservationId: string | null; purchasedAt: Date; remaining: number; disputeId: string | null;
};

/** Locks the pass's grant then the pass row (spend-path order) and checks ownership. */
async function lockPass(tx: Tx, accountId: string, passId: string): Promise<PassRow> {
  const rows = await tx.$queryRaw<PassRow[]>`
    SELECT p.id::text AS id, p."accountId"::text AS "accountId", p."grantId"::text AS "grantId", p."orderId"::text AS "orderId",
           p.status::text AS status, p."intentRef", p."intentExpiresAt", p."reservationId"::text AS "reservationId", p."purchasedAt", g.remaining,
           p."disputeId"::text AS "disputeId"
      FROM "PremiumPass" p JOIN "CreditGrant" g ON g.id = p."grantId"
     WHERE p.id = ${passId}::uuid
     FOR UPDATE OF g, p`;
  const pass = rows[0];
  if (!pass || pass.accountId !== accountId) throw new PassNotFoundError("No such premium pass for this account");
  return pass;
}

async function ledger(tx: Tx, accountId: string, grantId: string, kind: "GRANT" | "REFUND" | "ADJUST" | "REFUND_HOLD" | "REFUND_RELEASE" | "DISPUTE_HOLD" | "DISPUTE_RELEASE", delta: number, reason: string): Promise<bigint> {
  const [row] = await tx.$queryRaw<{ id: bigint }[]>`
    INSERT INTO "LedgerEntry" ("accountId","grantId",kind,delta,reason) VALUES (${accountId}::uuid, ${grantId}::uuid, ${kind}::"LedgerKind", ${delta}, ${reason.slice(0, 80)})
    RETURNING id`;
  return row.id;
}

async function event(tx: Tx, passId: string, kind: string, actor: Actor, extra: { reason?: string; evidenceRef?: string; ledgerEntryId?: bigint; reservationId?: string | null } = {}): Promise<void> {
  await tx.$executeRaw`
    INSERT INTO "PremiumPassEvent" ("passId", kind, "actorType", "actorId", reason, "evidenceRef", "ledgerEntryId", "reservationId")
    VALUES (${passId}::uuid, ${kind}::"PremiumPassEventKind", ${actor.type}::"AuditActorType", ${actor.id.slice(0, 80)}, ${extra.reason?.slice(0, 120) ?? null},
            ${extra.evidenceRef?.slice(0, 120) ?? null}, ${extra.ledgerEntryId ?? null}, ${extra.reservationId ?? null}::uuid)`;
}

async function setGrantRemaining(tx: Tx, grantId: string, from: number, to: number): Promise<void> {
  const n = await tx.$executeRaw`UPDATE "CreditGrant" SET remaining = ${to} WHERE id = ${grantId}::uuid AND remaining = ${from}`;
  if (n !== 1) throw new PassStateError("INCONSISTENT", "Premium pass balance does not match its status (run reconcilePasses)");
}

// ------------------------------------------------------------------ purchase grant

export type GrantedPass = { passId: string; ordinal: number; earmarked: boolean; created: boolean };

/**
 * Grants the passes of a VERIFIED, PAID premium-pass order (E1 BillingOrder). Idempotent: grantKey "purchase:<order>:<n>" is unique
 * per account, so a repeated webhook, retry or concurrent call creates nothing new. A card-specific order (BillingOrder.intentRef)
 * earmarks its first pass for that card for 7 days from purchase.
 */
export async function grantPremiumPasses(tx: Tx, opts: { orderId: string; paidAt: Date; actor: Actor }): Promise<GrantedPass[]> {
  const [order] = await tx.$queryRaw<{ id: string; accountId: string; kind: string; status: string; quantity: number; intentRef: string | null; livemode: boolean }[]>`
    SELECT id::text, "accountId"::text AS "accountId", kind::text AS kind, status::text AS status, quantity, "intentRef", livemode
      FROM "BillingOrder" WHERE id = ${opts.orderId}::uuid FOR UPDATE`;
  if (!order) throw new PassNotFoundError("No such order");
  if (order.kind !== "PREMIUM_PASS") throw new PassStateError(order.kind, "Order is not a premium pass order");
  if (order.status !== "PAID") throw new PassStateError(order.status, "Only a verified PAID order can grant premium passes");
  if (!modeMatches(order.livemode)) throw new PassStateError("LIVE", "Orders from another billing mode are refused (P2B)");
  const out: GrantedPass[] = [];
  for (let n = 1; n <= order.quantity; n++) {
    const earmark = n === 1 && order.intentRef ? { ref: order.intentRef, expires: new Date(opts.paidAt.getTime() + PASS_EARMARK_DAYS * DAY_MS) } : null;
    const grantId = await grantCredit(tx, {
      accountId: order.accountId, unit: "PREMIUM_PASS", source: "PURCHASE", grantKey: `purchase:${order.id}:${n}`,
      amount: 1, validFrom: opts.paidAt, validTo: null, reason: `premium pass purchase ${n}/${order.quantity}`,
    });
    if (!grantId) {
      const [existing] = await tx.$queryRaw<{ id: string }[]>`SELECT id::text FROM "PremiumPass" WHERE "orderId" = ${order.id}::uuid AND ordinal = ${n}`;
      out.push({ passId: existing.id, ordinal: n, earmarked: !!earmark, created: false });
      continue;
    }
    const [pass] = await tx.$queryRaw<{ id: string }[]>`
      INSERT INTO "PremiumPass" ("accountId","grantId","orderId",ordinal,"intentRef","intentExpiresAt","purchasedAt","updatedAt")
      VALUES (${order.accountId}::uuid, ${grantId}::uuid, ${order.id}::uuid, ${n}, ${earmark?.ref ?? null}, ${earmark?.expires ?? null}, ${opts.paidAt}, now())
      RETURNING id::text`;
    const [ledgerRow] = await tx.$queryRaw<{ id: bigint }[]>`SELECT id FROM "LedgerEntry" WHERE "grantId" = ${grantId}::uuid AND kind = 'GRANT'`;
    await event(tx, pass.id, "PURCHASED", opts.actor, { reason: earmark ? "card-specific purchase (earmarked 7 days)" : "general purchase", evidenceRef: `order:${order.id}`, ledgerEntryId: ledgerRow.id });
    out.push({ passId: pass.id, ordinal: n, earmarked: !!earmark, created: true });
  }
  await tx.$executeRaw`UPDATE "BillingOrder" SET "fulfilledAt" = COALESCE("fulfilledAt", ${opts.paidAt}), "updatedAt" = now() WHERE id = ${order.id}::uuid`;
  return out;
}

// ------------------------------------------------------------------ earmark (card-specific reservation)

/** Ends a card-specific reservation early: the pass becomes a general pass. Expiry after 7 days needs no write (checked at spend time). */
export async function releaseEarmark(tx: Tx, opts: { accountId: string; passId: string; actor: Actor; reason?: string }): Promise<boolean> {
  const pass = await lockPass(tx, opts.accountId, opts.passId);
  if (!pass.intentRef) return false;
  await tx.$executeRaw`UPDATE "PremiumPass" SET "intentRef" = NULL, "intentExpiresAt" = NULL, "updatedAt" = now() WHERE id = ${pass.id}::uuid`;
  await event(tx, pass.id, "EARMARK_RELEASED", opts.actor, { reason: opts.reason ?? "earmark released" });
  return true;
}

// ------------------------------------------------------------------ refunds

export type RefundIneligibleReason = "NOT_AVAILABLE" | "USED_PASS_REQUIRES_STATUTORY_REVIEW" | "VOLUNTARY_WINDOW_EXPIRED" | "STATUTORY_NOT_AUTHORISED";
export type RefundBasis = "VOLUNTARY_14_DAY" | "STATUTORY";
export type StatutoryAuthorisation = { authorisedBy: string; reference: string };
export type RefundEligibility = { eligible: true; basis: RefundBasis } | { eligible: false; reason: RefundIneligibleReason };

/**
 * Voluntary policy: an UNUSED pass is refundable within 14 days of purchase. Statutory remedies (Australian Consumer Law) are never
 * limited by that window: with a staff authorisation and reference, an unused pass is refundable at any time. A USED pass
 * (held or redeemed) is never auto-refunded here: it needs the statutory review workflow (Phase 3F).
 */
export function passRefundEligibility(pass: { status: string; purchasedAt: Date }, now: Date, statutory?: StatutoryAuthorisation): RefundEligibility {
  if (pass.status === "HELD" || pass.status === "REDEEMED") return { eligible: false, reason: "USED_PASS_REQUIRES_STATUTORY_REVIEW" };
  if (pass.status !== "AVAILABLE") return { eligible: false, reason: "NOT_AVAILABLE" };
  if (statutory) {
    if (!statutory.authorisedBy.trim() || !statutory.reference.trim()) return { eligible: false, reason: "STATUTORY_NOT_AUTHORISED" };
    return { eligible: true, basis: "STATUTORY" };
  }
  if (now.getTime() - pass.purchasedAt.getTime() < VOLUNTARY_REFUND_DAYS * DAY_MS) return { eligible: true, basis: "VOLUNTARY_14_DAY" };
  return { eligible: false, reason: "VOLUNTARY_WINDOW_EXPIRED" };
}

/**
 * Refund approved and about to be submitted: the pass is held out of the spendable balance (REFUND_HOLD −1) and moves to
 * REFUND_PENDING, so it cannot be redeemed while the refund is resolved. A mere refund REQUEST does not call this (no entitlement
 * is revoked for asking). Fails if the pass was redeemed or reserved first: refund and redemption can never both succeed.
 */
export async function beginPassRefund(tx: Tx, opts: { accountId: string; passId: string; now: Date; actor: Actor; refundRef: string; statutory?: StatutoryAuthorisation }): Promise<{ basis: RefundBasis }> {
  if (opts.statutory && opts.actor.type !== "STAFF") throw new UnauthorisedPassOperationError("Statutory refunds must be authorised by staff");
  const pass = await lockPass(tx, opts.accountId, opts.passId);
  const eligibility = passRefundEligibility(pass, opts.now, opts.statutory);
  if (!eligibility.eligible) throw new PassRefundIneligibleError(eligibility.reason);
  await setGrantRemaining(tx, pass.grantId, 1, 0);
  const entry = await ledger(tx, opts.accountId, pass.grantId, "REFUND_HOLD", -1, `refund hold ${opts.refundRef}`);
  await tx.$executeRaw`UPDATE "PremiumPass" SET status = 'REFUND_PENDING', "refundPendingAt" = ${opts.now}, "updatedAt" = now() WHERE id = ${pass.id}::uuid AND status = 'AVAILABLE'`;
  await event(tx, pass.id, "REFUND_PENDING", opts.actor, { reason: eligibility.basis === "STATUTORY" ? `statutory: ${opts.statutory!.reference}` : "voluntary 14-day refund", evidenceRef: opts.refundRef, ledgerEntryId: entry });
  return { basis: eligibility.basis };
}

/** The refund succeeded: REFUND_PENDING → REFUNDED (terminal). No balance change (already held). Updates the order's refund status. */
export async function completePassRefund(tx: Tx, opts: { accountId: string; passId: string; now: Date; actor: Actor; refundRef: string }): Promise<void> {
  const pass = await lockPass(tx, opts.accountId, opts.passId);
  if (pass.status === "REFUNDED") return; // idempotent: a repeated confirmation is a no-op
  if (pass.status !== "REFUND_PENDING") throw new PassStateError(pass.status, "Only a refund-pending pass can complete a refund");
  await tx.$executeRaw`UPDATE "PremiumPass" SET status = 'REFUNDED', "refundedAt" = ${opts.now}, "updatedAt" = now() WHERE id = ${pass.id}::uuid AND status = 'REFUND_PENDING'`;
  await event(tx, pass.id, "REFUNDED", opts.actor, { reason: "refund completed", evidenceRef: opts.refundRef });
  await tx.$executeRaw`
    UPDATE "BillingOrder" o SET status = (CASE WHEN NOT EXISTS (SELECT 1 FROM "PremiumPass" p WHERE p."orderId" = o.id AND p.status <> 'REFUNDED')
                                               THEN 'REFUNDED' ELSE 'PARTIALLY_REFUNDED' END)::"BillingOrderStatus", "updatedAt" = now()
     WHERE o.id = ${pass.orderId}::uuid`;
}

/** The refund failed or was withdrawn: the customer keeps the pass (REFUND_RELEASE +1), REFUND_PENDING → AVAILABLE. Idempotent. */
export async function failPassRefund(tx: Tx, opts: { accountId: string; passId: string; now: Date; actor: Actor; refundRef: string; reason: string }): Promise<void> {
  const pass = await lockPass(tx, opts.accountId, opts.passId);
  if (pass.status === "AVAILABLE") return; // already restored
  if (pass.status !== "REFUND_PENDING") throw new PassStateError(pass.status, "Only a refund-pending pass can fail a refund");
  await setGrantRemaining(tx, pass.grantId, 0, 1);
  const entry = await ledger(tx, opts.accountId, pass.grantId, "REFUND_RELEASE", 1, `refund failed ${opts.refundRef}`);
  await tx.$executeRaw`UPDATE "PremiumPass" SET status = 'AVAILABLE', "refundPendingAt" = NULL, "updatedAt" = now() WHERE id = ${pass.id}::uuid AND status = 'REFUND_PENDING'`;
  await event(tx, pass.id, "REFUND_FAILED", opts.actor, { reason: opts.reason, evidenceRef: opts.refundRef, ledgerEntryId: entry });
}

// ------------------------------------------------------------------ redemption reversal and corrections

/**
 * Restores a REDEEMED pass after an eligible delivery failure that happened after the redemption was committed (failures before
 * commit are already released by the delivery engine). Compensating ledger entry REFUND +1 (the wallet's "credit restored" kind).
 * Only SYSTEM (delivery engine) or STAFF, always with evidence.
 */
export async function reverseRedemption(tx: Tx, opts: { accountId: string; passId: string; actor: Actor; reason: string; evidenceRef: string }): Promise<void> {
  if (opts.actor.type === "CUSTOMER") throw new UnauthorisedPassOperationError("Customers cannot reverse a redemption");
  if (!opts.evidenceRef.trim() || !opts.reason.trim()) throw new UnauthorisedPassOperationError("A reason and evidence are required");
  const pass = await lockPass(tx, opts.accountId, opts.passId);
  if (pass.status !== "REDEEMED") throw new PassStateError(pass.status, "Only a redeemed pass can be reversed");
  await setGrantRemaining(tx, pass.grantId, 0, 1);
  const entry = await ledger(tx, opts.accountId, pass.grantId, "REFUND", 1, `redemption reversal ${opts.evidenceRef}`);
  await tx.$executeRaw`UPDATE "PremiumPass" SET status = 'AVAILABLE', "reservationId" = NULL, "redeemedAt" = NULL, "updatedAt" = now() WHERE id = ${pass.id}::uuid AND status = 'REDEEMED'`;
  await event(tx, pass.id, "REDEMPTION_REVERSED", opts.actor, { reason: opts.reason, evidenceRef: opts.evidenceRef, ledgerEntryId: entry, reservationId: pass.reservationId });
}

/**
 * Administrative correction (STAFF only, with reason and evidence): repairs a pass whose ledger balance disagrees with its status
 * (expected remaining = 1 when AVAILABLE, otherwise 0) using a compensating ADJUST entry. Never changes the status. Returns the delta.
 * Revoking a pass granted in error is a refund (begin → complete), not a correction.
 */
export async function correctPassBalance(tx: Tx, opts: { accountId: string; passId: string; actor: Actor; reason: string; evidenceRef: string }): Promise<number> {
  if (opts.actor.type !== "STAFF" || !opts.actor.id.trim()) throw new UnauthorisedPassOperationError("Only identified staff can correct a pass");
  if (!opts.reason.trim() || !opts.evidenceRef.trim()) throw new UnauthorisedPassOperationError("A reason and evidence are required");
  const pass = await lockPass(tx, opts.accountId, opts.passId);
  const expected = pass.status === "AVAILABLE" ? 1 : 0;
  const delta = expected - pass.remaining;
  if (delta === 0) return 0;
  await setGrantRemaining(tx, pass.grantId, pass.remaining, expected);
  const entry = await ledger(tx, opts.accountId, pass.grantId, "ADJUST", delta, `correction ${opts.evidenceRef}`);
  await event(tx, pass.id, "ADJUSTED", opts.actor, { reason: opts.reason, evidenceRef: opts.evidenceRef, ledgerEntryId: entry });
  return delta;
}

// ------------------------------------------------------------------ PG2D: card disputes (1B §11.5)

/**
 * Card disputes on a pass order's payment (approved policy, 1B §11.5): an UNSPENT pass is held while the dispute is open, clawed back
 * if it is lost, and given back if it is won. Used passes are never clawed back (the card stays live, no negative balance) and a pass
 * reserved for a scheduled card is not touched (the caller records it for a staff decision). Every step:
 *  - is called by the dispute processor inside the verified webhook's transaction, under the dispute's lock, and is idempotent per
 *    pass state, so a repeated or concurrent event changes nothing twice;
 *  - changes the balance only by a compensating ledger entry (DISPUTE_HOLD −1 / DISPUTE_RELEASE +1); a claw-back of a held pass
 *    needs no entry (already held out), exactly like a completed refund;
 *  - records a PremiumPassEvent with the dispute as evidence and returns the ledger entry id (the adjustment reference).
 */
export type DisputePassResult = { passId: string; ledgerEntryId: string | null; changed: boolean };

export async function holdPassForDispute(tx: Tx, opts: { accountId: string; passId: string; disputeId: string; disputeRef: string }): Promise<DisputePassResult> {
  const pass = await lockPass(tx, opts.accountId, opts.passId);
  if (pass.status === "DISPUTE_HOLD" && pass.disputeId === opts.disputeId) return { passId: pass.id, ledgerEntryId: null, changed: false };
  if (pass.status !== "AVAILABLE") throw new PassStateError(pass.status, "Only an available pass can be held for a dispute");
  await setGrantRemaining(tx, pass.grantId, 1, 0);
  const entry = await ledger(tx, opts.accountId, pass.grantId, "DISPUTE_HOLD", -1, `dispute hold ${opts.disputeRef}`);
  await tx.$executeRaw`UPDATE "PremiumPass" SET status = 'DISPUTE_HOLD', "disputeId" = ${opts.disputeId}::uuid, "updatedAt" = now() WHERE id = ${pass.id}::uuid AND status = 'AVAILABLE'`;
  await event(tx, pass.id, "DISPUTE_HELD", DISPUTE_ACTOR, { reason: "card dispute opened: unspent pass held", evidenceRef: opts.disputeRef, ledgerEntryId: entry });
  return { passId: pass.id, ledgerEntryId: String(entry), changed: true };
}

/** Dispute won or closed in Mawica's favour: a held pass is given back (DISPUTE_RELEASE +1). Idempotent. */
export async function releaseDisputedPass(tx: Tx, opts: { accountId: string; passId: string; disputeId: string; disputeRef: string; reason: string }): Promise<DisputePassResult> {
  const pass = await lockPass(tx, opts.accountId, opts.passId);
  if (pass.status !== "DISPUTE_HOLD" || pass.disputeId !== opts.disputeId) return { passId: pass.id, ledgerEntryId: null, changed: false };
  await setGrantRemaining(tx, pass.grantId, 0, 1);
  const entry = await ledger(tx, opts.accountId, pass.grantId, "DISPUTE_RELEASE", 1, `dispute release ${opts.disputeRef}`);
  await tx.$executeRaw`UPDATE "PremiumPass" SET status = 'AVAILABLE', "disputeId" = NULL, "updatedAt" = now() WHERE id = ${pass.id}::uuid AND status = 'DISPUTE_HOLD'`;
  await event(tx, pass.id, "DISPUTE_RELEASED", DISPUTE_ACTOR, { reason: opts.reason, evidenceRef: opts.disputeRef, ledgerEntryId: entry });
  return { passId: pass.id, ledgerEntryId: String(entry), changed: true };
}

/**
 * Dispute lost: the pass is clawed back. A held pass needs no ledger entry (already held out); an available pass that escaped the hold
 * (released from a scheduled card while the dispute was open) is held out now (DISPUTE_HOLD −1). Never touches HELD or REDEEMED
 * passes and never goes below zero. Idempotent.
 */
export async function clawBackDisputedPass(tx: Tx, opts: { accountId: string; passId: string; disputeId: string; disputeRef: string }): Promise<DisputePassResult> {
  const pass = await lockPass(tx, opts.accountId, opts.passId);
  if (pass.status === "DISPUTE_LOST" && pass.disputeId === opts.disputeId) return { passId: pass.id, ledgerEntryId: null, changed: false };
  let entry: bigint | null = null;
  if (pass.status === "AVAILABLE") {
    await setGrantRemaining(tx, pass.grantId, 1, 0);
    entry = await ledger(tx, opts.accountId, pass.grantId, "DISPUTE_HOLD", -1, `dispute lost ${opts.disputeRef}`);
  } else if (!(pass.status === "DISPUTE_HOLD" && pass.disputeId === opts.disputeId)) {
    throw new PassStateError(pass.status, "Only an available pass, or one held by this dispute, can be clawed back");
  }
  await tx.$executeRaw`UPDATE "PremiumPass" SET status = 'DISPUTE_LOST', "disputeId" = ${opts.disputeId}::uuid, "updatedAt" = now()
                        WHERE id = ${pass.id}::uuid AND status::text IN ('AVAILABLE','DISPUTE_HOLD')`;
  await event(tx, pass.id, "DISPUTE_CLAWED_BACK", DISPUTE_ACTOR, { reason: "card dispute lost: unspent pass clawed back", evidenceRef: opts.disputeRef, ledgerEntryId: entry ?? undefined });
  return { passId: pass.id, ledgerEntryId: entry === null ? null : String(entry), changed: true };
}

/** A lost dispute later won (for example on appeal): the clawed-back pass is given back (DISPUTE_RELEASE +1). Idempotent. */
export async function restoreDisputedPass(tx: Tx, opts: { accountId: string; passId: string; disputeId: string; disputeRef: string }): Promise<DisputePassResult> {
  const pass = await lockPass(tx, opts.accountId, opts.passId);
  if (pass.status !== "DISPUTE_LOST" || pass.disputeId !== opts.disputeId) return { passId: pass.id, ledgerEntryId: null, changed: false };
  await setGrantRemaining(tx, pass.grantId, 0, 1);
  const entry = await ledger(tx, opts.accountId, pass.grantId, "DISPUTE_RELEASE", 1, `dispute restored ${opts.disputeRef}`);
  await tx.$executeRaw`UPDATE "PremiumPass" SET status = 'AVAILABLE', "disputeId" = NULL, "updatedAt" = now() WHERE id = ${pass.id}::uuid AND status = 'DISPUTE_LOST'`;
  await event(tx, pass.id, "DISPUTE_RESTORED", DISPUTE_ACTOR, { reason: "card dispute won after it was lost: pass restored", evidenceRef: opts.disputeRef, ledgerEntryId: entry });
  return { passId: pass.id, ledgerEntryId: String(entry), changed: true };
}

const DISPUTE_ACTOR: Actor = { type: "SYSTEM", id: "stripe-dispute" };

// ------------------------------------------------------------------ reconciliation

// ------------------------------------------------------------------ Phase 3F: forfeiture and statutory refunds of used passes

/**
 * Account deletion (P3-2): the customer confirmed, with full information, that a pass they still own is given up. AVAILABLE → FORFEITED
 * with a compensating ADJUST −1; a pass whose refund is pending at closure and later fails → FORFEITED with no balance change (it was
 * already held out). Never deletes or rewrites history; the money side is recorded separately (FinancialResolution) when owed.
 */
export async function forfeitPass(tx: Tx, opts: { accountId: string; passId: string; actor: Actor; reason: string; evidenceRef: string }): Promise<"FORFEITED" | "ALREADY"> {
  const pass = await lockPass(tx, opts.accountId, opts.passId);
  if (pass.status === "FORFEITED") return "ALREADY";
  if (pass.status !== "AVAILABLE" && pass.status !== "REFUND_PENDING") throw new PassStateError(pass.status, "Only an available or refund-pending pass can be forfeited");
  let entry: bigint | undefined;
  if (pass.status === "AVAILABLE") {
    entry = await ledger(tx, opts.accountId, pass.grantId, "ADJUST", -1, `forfeited ${opts.evidenceRef}`);
    await setGrantRemaining(tx, pass.grantId, 1, 0);
  }
  await tx.$executeRaw`UPDATE "PremiumPass" SET status = 'FORFEITED', "intentRef" = NULL, "intentExpiresAt" = NULL, "updatedAt" = now() WHERE id = ${pass.id}::uuid AND status::text IN ('AVAILABLE','REFUND_PENDING')`;
  await event(tx, pass.id, "FORFEITED", opts.actor, { reason: opts.reason, evidenceRef: opts.evidenceRef, ledgerEntryId: entry });
  return "FORFEITED";
}

/**
 * A staff-authorised statutory refund of an already-USED pass completed: money only. The pass stays REDEEMED (the card stays
 * delivered), no new pass is created and no balance changes, so the wallet can never go negative because money was returned.
 */
export async function recordUsedPassStatutoryRefund(tx: Tx, opts: { accountId: string; passId: string; actor: Actor; refundRef: string; reason: string }): Promise<void> {
  const pass = await lockPass(tx, opts.accountId, opts.passId);
  if (pass.status !== "REDEEMED") throw new PassStateError(pass.status, "Only a redeemed pass takes a used-pass statutory refund");
  await event(tx, pass.id, "STATUTORY_REFUNDED", opts.actor, { reason: opts.reason, evidenceRef: opts.refundRef });
}

export type PassDrift = { passId: string | null; grantId: string; problem: "BALANCE_MISMATCH" | "MISSING_PASS_ROW" | "RESERVATION_MISMATCH" };

/**
 * Invariants (expected: no rows): AVAILABLE ⇔ grant.remaining = 1, every other status ⇔ 0; every PREMIUM_PASS grant has a pass row;
 * HELD ⇔ its reservation is HELD, REDEEMED ⇔ its reservation is COMMITTED. The ledger's own remaining = Σ delta check is reconcile().
 */
export async function reconcilePasses(tx: Tx, accountId?: string): Promise<PassDrift[]> {
  const acc = accountId ?? null;
  const balance = await tx.$queryRaw<{ passId: string; grantId: string }[]>`
    SELECT p.id::text AS "passId", g.id::text AS "grantId" FROM "PremiumPass" p JOIN "CreditGrant" g ON g.id = p."grantId"
     WHERE (${acc}::uuid IS NULL OR p."accountId" = ${acc}::uuid) AND g.remaining <> (CASE WHEN p.status = 'AVAILABLE' THEN 1 ELSE 0 END)`;
  const missing = await tx.$queryRaw<{ grantId: string }[]>`
    SELECT g.id::text AS "grantId" FROM "CreditGrant" g LEFT JOIN "PremiumPass" p ON p."grantId" = g.id
     WHERE g.unit = 'PREMIUM_PASS' AND p.id IS NULL AND (${acc}::uuid IS NULL OR g."accountId" = ${acc}::uuid)`;
  const reservation = await tx.$queryRaw<{ passId: string; grantId: string }[]>`
    SELECT p.id::text AS "passId", p."grantId"::text AS "grantId" FROM "PremiumPass" p JOIN "CreditReservation" r ON r.id = p."reservationId"
     WHERE (${acc}::uuid IS NULL OR p."accountId" = ${acc}::uuid)
       AND NOT ((p.status = 'HELD' AND r.status = 'HELD') OR (p.status = 'REDEEMED' AND r.status = 'COMMITTED'))`;
  return [
    ...balance.map((r) => ({ passId: r.passId, grantId: r.grantId, problem: "BALANCE_MISMATCH" as const })),
    ...missing.map((r) => ({ passId: null, grantId: r.grantId, problem: "MISSING_PASS_ROW" as const })),
    ...reservation.map((r) => ({ passId: r.passId, grantId: r.grantId, problem: "RESERVATION_MISMATCH" as const })),
  ];
}
