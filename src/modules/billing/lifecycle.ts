import "server-only";
import { db } from "@/lib/db";
import { audit, endGraceCarryOver, intent, isDate, lifecycleStateOf, lockSubscription, reallocate, setState, type LifecycleState, type SubRow, type Tx } from "./lifecycle-core";
import { syncScheduleHolds } from "@/modules/delivery/holds";
import { openResolution, resolveCancellationUnconfirmed } from "@/modules/account/resolutions";
import { simulatedCancellationAdapter, type CancellationAdapter } from "./provider-adapters";
import { applyScheduledAtRenewal, failChange, onCancellationRevoked, onCancellationScheduled, onSubscriptionEnded, reconcileChanges, recordActivation, settleChange } from "./switching";
import { billingLivemode } from "@/modules/billing/mode";
import { modeMatches } from "@/modules/billing/mode";

export { lifecycleStateOf, type LifecycleState } from "./lifecycle-core";

/**
 * Subscription lifecycle (Stripe Phase 3C). Applies VERIFIED billing facts to the ONE subscription record (E1 BillingSubscription)
 * and keeps the wallet consistent in the same transaction. No Stripe call is made from here, and no Stripe webhook calls this yet:
 * a future authoritative adapter (E2+) will turn re-fetched Stripe objects into these facts. Tests use controlled fixtures.
 *
 * Separate concerns (never one field doing two jobs):
 *   Stripe billing status          → BillingSubscription.stripeStatus (mirror only)
 *   Mawica subscription lifecycle  → entitlementState (+ cancelAtPeriodEnd, grace*, ended*) — this module
 *   Effective customer membership  → allowances.resolveMembership (paid vs Free, time rules applied at read time)
 *   Entitlement eligibility        → allowances / resolver
 *   Scheduled-delivery eligibility → lifecycleSnapshot().scheduledDelivery (enforced by the worker in Phase 3E)
 *
 * Authority and ordering (never event.created alone):
 *   - paid COVERAGE is authoritative: paidThrough only moves forward (database trigger); a success whose coverage is already
 *     included is stale; a failure for a period that is already covered is stale;
 *   - a renewal failure starts grace only for the next UNPAID period (periodStart >= paidThrough);
 *   - the grace deadline is firstFailure.occurredAt + 72 h (provider time, not processing time); a later retry never extends it,
 *     an earlier-occurring failure processed late can only make it earlier;
 *   - restoring access after a suspension needs CURRENT paid coverage (coveredTo > now);
 *   - status facts (access suspended/restored, cancellation changes) are ordered by provider occurredAt against the last applied
 *     status fact; equal times are applied idempotently (the adapter supplies the re-fetched current state).
 *   Every fact is stored once (dedupe "fact:<id>"), so duplicates have no effect.
 */

export const GRACE_HOURS = 72;
const GRACE_MS = GRACE_HOURS * 3_600_000;

type Base = { factId: string; subscriptionRef: string; accountId: string; occurredAt: Date };
export type VerifiedBillingFact = Base & (
  | { kind: "PAYMENT_SUCCEEDED"; invoiceRef: string; billingReason: "CREATE" | "CYCLE"; coveredFrom: Date; coveredTo: Date; priceRef?: string }
  | { kind: "PAYMENT_PENDING"; invoiceRef: string }
  | { kind: "PAYMENT_FAILED"; invoiceRef: string; billingReason: "CREATE" | "CYCLE"; periodStart: Date }
  | { kind: "CANCELLATION_SCHEDULED" }
  | { kind: "CANCELLATION_REVOKED" }
  | { kind: "ACCESS_SUSPENDED" }
  | { kind: "ACCESS_RESTORED" }
  | { kind: "SUBSCRIPTION_ENDED"; reason: "BILLING_ENDED" | "INITIAL_PAYMENT_FAILED" }
  // Phase 3D: the verified outcome of an IMMEDIATE plan/interval change (proration invoice). Integer minor units, AUD only;
  // positive = charge, negative = credit, 0 = no money moved. Never estimated locally.
  | { kind: "CHANGE_SETTLED"; changeRef: string; invoiceRef: string; amountMinor: number; currency: string; coveredFrom: Date; coveredTo: Date; priceRef?: string }
  | { kind: "CHANGE_PAYMENT_PENDING"; changeRef: string; invoiceRef: string }
  | { kind: "CHANGE_PAYMENT_FAILED"; changeRef: string; invoiceRef: string }
);

export type FactOutcome = { outcome: "APPLIED" | "DUPLICATE" | "STALE"; state: LifecycleState; kinds: string[] };

export class BillingFactRejectedError extends Error {
  constructor(public readonly code: "MALFORMED" | "UNKNOWN_SUBSCRIPTION" | "OWNERSHIP_MISMATCH" | "LIVE_MODE" | "UNSUPPORTED", message: string) { super(message); }
}

function validate(f: VerifiedBillingFact): void {
  const known = ["PAYMENT_SUCCEEDED", "PAYMENT_PENDING", "PAYMENT_FAILED", "CANCELLATION_SCHEDULED", "CANCELLATION_REVOKED", "ACCESS_SUSPENDED", "ACCESS_RESTORED", "SUBSCRIPTION_ENDED", "CHANGE_SETTLED", "CHANGE_PAYMENT_PENDING", "CHANGE_PAYMENT_FAILED"];
  if (!known.includes((f as { kind: string }).kind)) throw new BillingFactRejectedError("UNSUPPORTED", "Unsupported billing fact");
  if (!f.factId || f.factId.length > 150 || !/^sub_[A-Za-z0-9_]+$/.test(f.subscriptionRef) || !isDate(f.occurredAt)) throw new BillingFactRejectedError("MALFORMED", "Malformed billing fact");
  if ("invoiceRef" in f && !/^in_[A-Za-z0-9_]+$/.test(f.invoiceRef)) throw new BillingFactRejectedError("MALFORMED", "Malformed invoice reference");
  if (f.kind === "PAYMENT_SUCCEEDED" && (!isDate(f.coveredFrom) || !isDate(f.coveredTo) || f.coveredTo <= f.coveredFrom)) throw new BillingFactRejectedError("MALFORMED", "Invalid coverage");
  if (f.kind === "PAYMENT_FAILED" && !isDate(f.periodStart)) throw new BillingFactRejectedError("MALFORMED", "Invalid period");
  if ("priceRef" in f && f.priceRef !== undefined && !/^price_[A-Za-z0-9_]+$/.test(f.priceRef)) throw new BillingFactRejectedError("MALFORMED", "Malformed price reference");
  if ("changeRef" in f && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(f.changeRef)) throw new BillingFactRejectedError("MALFORMED", "Malformed change reference");
  if (f.kind === "CHANGE_SETTLED") {
    if (!Number.isSafeInteger(f.amountMinor) || Math.abs(f.amountMinor) > 10_000_000) throw new BillingFactRejectedError("MALFORMED", "Settlement amount must be integer minor units");
    if (f.currency !== "aud") throw new BillingFactRejectedError("MALFORMED", "Settlement currency must be AUD");
    if (!isDate(f.coveredFrom) || !isDate(f.coveredTo) || f.coveredTo <= f.coveredFrom) throw new BillingFactRejectedError("MALFORMED", "Invalid coverage");
  }
}

/**
 * Applies one verified billing fact in ONE transaction (lock the subscription row → dedupe the fact → transition → reallocate the
 * wallet). A failure rolls everything back; the same fact can be retried safely. `now` is the processing clock.
 */
export async function applyBillingFact(fact: VerifiedBillingFact, now: Date): Promise<FactOutcome> {
  validate(fact);
  return db.$transaction((tx) => applyValidatedFact(tx, fact, now), { timeout: 15_000, maxWait: 15_000 });
}

/**
 * The same, inside the CALLER's transaction (E2C: the Stripe webhook and the subscription sweep, which already hold the per-object
 * advisory lock). Identical rules; a failure rolls back the caller's whole transaction.
 */
export async function applyBillingFactTx(tx: Tx, fact: VerifiedBillingFact, now: Date): Promise<FactOutcome> {
  validate(fact);
  return applyValidatedFact(tx, fact, now);
}

async function applyValidatedFact(tx: Tx, fact: VerifiedBillingFact, now: Date): Promise<FactOutcome> {
  {
    const s = await lockSubscription(tx, { ref: fact.subscriptionRef });
    if (!s) throw new BillingFactRejectedError("UNKNOWN_SUBSCRIPTION", "Unknown subscription");
    if (s.accountId !== fact.accountId) throw new BillingFactRejectedError("OWNERSHIP_MISMATCH", "Fact does not belong to this account");
    if (!modeMatches(s.livemode)) throw new BillingFactRejectedError("LIVE_MODE", "Subscriptions from another billing mode are refused (P2B)");
    const fresh = await audit(tx, s, { kind: "FACT_RECEIVED", dedupeKey: `fact:${fact.factId}`, invoiceRef: "invoiceRef" in fact ? fact.invoiceRef : null, occurredAt: fact.occurredAt, detail: fact.kind });
    if (!fresh) return { outcome: "DUPLICATE", state: lifecycleStateOf(s, now), kinds: [] };
    // Phase 3F: the owner deleted the account. Only facts that END or SUSPEND billing still apply; a delayed payment, recovery or change
    // settlement never recreates paid entitlements: it is recorded for financial reconciliation (money to return) instead.
    const [w] = await tx.$queryRaw<{ closedAt: Date | null }[]>`SELECT "closedAt" FROM "CreditAccount" WHERE id = ${s.accountId}::uuid FOR NO KEY UPDATE`; // subscription → wallet
    if (w?.closedAt && !["CANCELLATION_SCHEDULED", "SUBSCRIPTION_ENDED", "ACCESS_SUSPENDED"].includes(fact.kind)) {
      if (fact.kind === "PAYMENT_SUCCEEDED" || fact.kind === "CHANGE_SETTLED" || fact.kind === "ACCESS_RESTORED") {
        await openResolution(tx, { accountId: s.accountId, kind: "PAYMENT_AFTER_CLOSURE", dedupeKey: `after_closure:${fact.factId}`, subscriptionId: s.id, invoiceRef: "invoiceRef" in fact ? fact.invoiceRef : null, amountMinor: fact.kind === "CHANGE_SETTLED" ? Math.max(0, fact.amountMinor) : null, now });
      }
      await audit(tx, s, { kind: "STALE_IGNORED", dedupeKey: `fact:${fact.factId}`, from: s.state, to: s.state, occurredAt: fact.occurredAt, detail: "account closed: no entitlement change" });
      return { outcome: "STALE", state: lifecycleStateOf(s, now), kinds: ["STALE_IGNORED"] };
    }
    const from = s.state;
    const kinds: string[] = [];
    const stale = async (detail: string) => { await audit(tx, s, { kind: "STALE_IGNORED", dedupeKey: `fact:${fact.factId}`, from, to: from, occurredAt: fact.occurredAt, detail }); return { outcome: "STALE" as const, state: lifecycleStateOf(s, now), kinds: ["STALE_IGNORED"] }; };
    const isOlderStatusFact = () => s.lastStripeEventAt !== null && fact.occurredAt < s.lastStripeEventAt;

    switch (fact.kind) {
      case "PAYMENT_SUCCEEDED": {
        if (s.state === "ENDED") {
          // Phase 3G (F3): money for a subscription that already ended (e.g. coverage ended by a refund before the provider stopped
          // billing) never restores benefits; it is recorded for refund review instead of being silently dropped.
          await openResolution(tx, { accountId: s.accountId, kind: "PAYMENT_AFTER_SUBSCRIPTION_END", dedupeKey: `after_end:${fact.factId}`, subscriptionId: s.id, invoiceRef: fact.invoiceRef, now });
          return stale("subscription has ended: payment recorded for review");
        }
        const alreadyCovered = s.paidThrough !== null && fact.coveredTo <= s.paidThrough;
        if (s.state === "PENDING") {
          if (fact.coveredTo <= now) return stale("activation coverage already over");
          await setState(tx, s, { state: "ACTIVE", billingAnchor: s.billingAnchor ?? fact.coveredFrom, paidThrough: fact.coveredTo, currentPeriodStart: fact.coveredFrom, currentPeriodEnd: fact.coveredTo, stripeStatus: "active" });
          kinds.push("ACTIVATED");
          await audit(tx, s, { kind: "ACTIVATED", dedupeKey: `fact:${fact.factId}`, from, to: "ACTIVE", invoiceRef: fact.invoiceRef, coveredFrom: fact.coveredFrom, coveredTo: fact.coveredTo, occurredAt: fact.occurredAt });
          await intent(tx, s.accountId, "SUBSCRIPTION_ACTIVATED", `activated:${s.id}`, s.id);
          await recordActivation(tx, s, fact.coveredFrom, fact.occurredAt, now); // P3-3: Free usage carried into the first paid period
          break;
        }
        if (alreadyCovered) return stale("coverage already recorded");
        const recovering = s.state === "GRACE" || s.state === "SUSPENDED";
        if (recovering && fact.coveredTo <= now) {
          // Late payment for a period that is already over: record the coverage, but it cannot restore access.
          await setState(tx, s, { paidThrough: fact.coveredTo });
          return stale("late payment: coverage ended before processing");
        }
        if (recovering) {
          const graceBefore = { ...s };
          await setState(tx, s, { state: "ACTIVE", paidThrough: fact.coveredTo, graceStartedAt: null, graceEndsAt: null, graceInvoiceId: null, currentPeriodStart: fact.coveredFrom, currentPeriodEnd: fact.coveredTo, stripeStatus: "active" });
          await endGraceCarryOver(tx, graceBefore, now, "grace ended: payment recovered");
          kinds.push("RECOVERED");
          await audit(tx, s, { kind: "RECOVERED", dedupeKey: `fact:${fact.factId}`, from, to: "ACTIVE", invoiceRef: fact.invoiceRef, coveredFrom: fact.coveredFrom, coveredTo: fact.coveredTo, occurredAt: fact.occurredAt });
          await intent(tx, s.accountId, "PAYMENT_RECOVERED", `recovered:${fact.invoiceRef}`, s.id);
          kinds.push(...await applyScheduledAtRenewal(tx, s, fact.coveredFrom, fact.occurredAt, fact.priceRef));
        } else {
          await setState(tx, s, { paidThrough: fact.coveredTo, currentPeriodStart: fact.coveredFrom, currentPeriodEnd: fact.coveredTo, stripeStatus: "active" });
          kinds.push("RENEWED");
          await audit(tx, s, { kind: "RENEWED", dedupeKey: `fact:${fact.factId}`, from, to: s.state, invoiceRef: fact.invoiceRef, coveredFrom: fact.coveredFrom, coveredTo: fact.coveredTo, occurredAt: fact.occurredAt });
          await intent(tx, s.accountId, "RENEWAL_SUCCEEDED", `renewed:${fact.invoiceRef}`, s.id);
          kinds.push(...await applyScheduledAtRenewal(tx, s, fact.coveredFrom, fact.occurredAt, fact.priceRef));
        }
        break;
      }
      case "PAYMENT_PENDING": {
        if (s.state !== "PENDING") return stale("pending payment for a non-pending subscription");
        kinds.push("PAYMENT_PENDING");
        await audit(tx, s, { kind: "PAYMENT_PENDING", dedupeKey: `fact:${fact.factId}`, from, to: from, invoiceRef: fact.invoiceRef, occurredAt: fact.occurredAt });
        break;
      }
      case "PAYMENT_FAILED": {
        if (fact.billingReason === "CREATE" || s.state === "PENDING") {
          if (s.state !== "PENDING") return stale("initial-payment failure for an activated subscription");
          kinds.push("INITIAL_PAYMENT_FAILED"); // no grace, no allowance: never activated
          await audit(tx, s, { kind: "INITIAL_PAYMENT_FAILED", dedupeKey: `fact:${fact.factId}`, from, to: from, invoiceRef: fact.invoiceRef, occurredAt: fact.occurredAt });
          break;
        }
        if (s.paidThrough && fact.periodStart < s.paidThrough) return stale("failure for a period that is already paid");
        if (s.state === "ACTIVE") {
          if (s.cancelAtPeriodEnd) return stale("renewal failure after cancellation was scheduled");
          const ends = new Date(fact.occurredAt.getTime() + GRACE_MS);
          await setState(tx, s, { state: "GRACE", graceStartedAt: fact.occurredAt, graceEndsAt: ends, graceInvoiceId: fact.invoiceRef, stripeStatus: "past_due" });
          kinds.push("RENEWAL_FAILED", "GRACE_STARTED");
          await audit(tx, s, { kind: "RENEWAL_FAILED", dedupeKey: `fact:${fact.factId}`, from, to: "GRACE", invoiceRef: fact.invoiceRef, occurredAt: fact.occurredAt });
          await audit(tx, s, { kind: "GRACE_STARTED", dedupeKey: `grace:${fact.invoiceRef}`, from, to: "GRACE", invoiceRef: fact.invoiceRef, occurredAt: fact.occurredAt, detail: `deadline ${ends.toISOString()}` });
          await intent(tx, s.accountId, "RENEWAL_PAYMENT_FAILED", `renewal_failed:${fact.invoiceRef}`, s.id);
          await intent(tx, s.accountId, "GRACE_STARTED", `grace:${fact.invoiceRef}`, s.id);
          break;
        }
        if (s.state === "GRACE" && fact.invoiceRef === s.graceInvoiceId && s.graceStartedAt && fact.occurredAt < s.graceStartedAt) {
          // An EARLIER attempt processed late: the grace started at the first failure, so the deadline can only move earlier.
          // The carry-over grant (valid until the old deadline) is expired and re-created by the allocator with the new deadline.
          const before = { ...s };
          await setState(tx, s, { graceStartedAt: fact.occurredAt, graceEndsAt: new Date(fact.occurredAt.getTime() + GRACE_MS) });
          await endGraceCarryOver(tx, before, now, "grace deadline moved earlier");
          kinds.push("RENEWAL_FAILED");
          await audit(tx, s, { kind: "RENEWAL_FAILED", dedupeKey: `fact:${fact.factId}`, from, to: from, invoiceRef: fact.invoiceRef, occurredAt: fact.occurredAt, detail: "earlier first failure: deadline moved earlier" });
          break;
        }
        kinds.push("RENEWAL_FAILED"); // retry while in grace or suspended: never extends anything
        await audit(tx, s, { kind: "RENEWAL_FAILED", dedupeKey: `fact:${fact.factId}`, from, to: from, invoiceRef: fact.invoiceRef, occurredAt: fact.occurredAt, detail: "retry: no change" });
        break;
      }
      case "CANCELLATION_SCHEDULED":
      case "CANCELLATION_REVOKED": {
        if (s.state === "ENDED" || isOlderStatusFact()) return stale("older or terminal status fact");
        const scheduled = fact.kind === "CANCELLATION_SCHEDULED";
        await setState(tx, s, { cancelAtPeriodEnd: scheduled, lastStripeEventAt: fact.occurredAt });
        kinds.push(fact.kind);
        await audit(tx, s, { kind: fact.kind, dedupeKey: `fact:${fact.factId}`, from, to: from, occurredAt: fact.occurredAt });
        if (scheduled) await intent(tx, s.accountId, "CANCELLATION_SCHEDULED", `cancel_scheduled:${s.id}:${s.paidThrough?.toISOString() ?? "pending"}`, s.id);
        if (scheduled) await resolveCancellationUnconfirmed(tx, s.id, now); // Phase 3G: a verified cancellation resolves the open matter
        if (scheduled) await onCancellationScheduled(tx, s, fact.occurredAt);
        else await onCancellationRevoked(tx, s, fact.occurredAt);
        break;
      }
      case "ACCESS_SUSPENDED": {
        if (s.state === "ENDED" || s.state === "PENDING" || s.state === "SUSPENDED" || isOlderStatusFact()) return stale("cannot suspend from this state, or older status fact");
        await setState(tx, s, { state: "SUSPENDED", lastStripeEventAt: fact.occurredAt, stripeStatus: "unpaid" });
        kinds.push("SUSPENDED");
        await audit(tx, s, { kind: "SUSPENDED", dedupeKey: `fact:${fact.factId}`, from, to: "SUSPENDED", occurredAt: fact.occurredAt, detail: "billing provider suspended access" });
        await intent(tx, s.accountId, "MEMBERSHIP_SUSPENDED", `suspended:${s.id}:${fact.factId}`, s.id);
        break;
      }
      case "ACCESS_RESTORED": {
        if (s.state !== "SUSPENDED" || isOlderStatusFact()) return stale("not suspended, or older status fact");
        if (!s.paidThrough || s.paidThrough <= now) return stale("no current paid coverage");
        await setState(tx, s, { state: "ACTIVE", lastStripeEventAt: fact.occurredAt, stripeStatus: "active" });
        kinds.push("RECOVERED");
        await audit(tx, s, { kind: "RECOVERED", dedupeKey: `fact:${fact.factId}`, from, to: "ACTIVE", occurredAt: fact.occurredAt, detail: "same paid period restored (P3-11)" });
        await intent(tx, s.accountId, "PAYMENT_RECOVERED", `recovered:${s.id}:${fact.factId}`, s.id);
        break;
      }
      case "SUBSCRIPTION_ENDED": {
        if (s.state === "ENDED") return stale("already ended");
        await setState(tx, s, { state: "ENDED", endedReason: fact.reason, endedAt: fact.occurredAt, stripeStatus: "canceled" });
        kinds.push("ENDED");
        await audit(tx, s, { kind: "ENDED", dedupeKey: `fact:${fact.factId}`, from, to: "ENDED", occurredAt: fact.occurredAt, detail: fact.reason });
        if (from !== "PENDING") await intent(tx, s.accountId, "MEMBERSHIP_EXPIRED", `expired:${s.id}`, s.id);
        await onSubscriptionEnded(tx, s, fact.occurredAt, fact.reason);
        await resolveCancellationUnconfirmed(tx, s.id, now);
        break;
      }
      case "CHANGE_SETTLED": {
        if (s.state === "ENDED") return stale("subscription has ended");
        const r = await settleChange(tx, s, { factId: fact.factId, changeRef: fact.changeRef, invoiceRef: fact.invoiceRef, amountMinor: fact.amountMinor, currency: fact.currency, coveredFrom: fact.coveredFrom, coveredTo: fact.coveredTo, priceRef: fact.priceRef, occurredAt: fact.occurredAt }, now);
        if (r.outcome === "STALE") return stale(`settlement for a change that is not awaiting settlement (${r.detail ?? ""})`.slice(0, 120));
        kinds.push(...r.kinds);
        break;
      }
      case "CHANGE_PAYMENT_PENDING": {
        // Money not settled yet: the change keeps waiting; nothing is granted.
        kinds.push("CHANGE_PAYMENT_PENDING");
        await audit(tx, s, { kind: "PAYMENT_PENDING", dedupeKey: `fact:${fact.factId}`, from, to: from, invoiceRef: fact.invoiceRef, occurredAt: fact.occurredAt, detail: `change ${fact.changeRef} payment pending` });
        break;
      }
      case "CHANGE_PAYMENT_FAILED": {
        const r = await failChange(tx, s, fact.changeRef, fact.occurredAt);
        if (r.outcome === "STALE") return stale("failure for a change that is not awaiting settlement");
        kinds.push(...r.kinds);
        break;
      }
    }
    if (!w?.closedAt) {
      await reallocate(tx, s.accountId, now);
      await syncScheduleHolds(tx, s.accountId, now); // Phase 3E: pause / release scheduled deliveries in the same transaction
    }
    return { outcome: "APPLIED", state: lifecycleStateOf(s, now), kinds };
  }
}

/**
 * Time-based transitions, idempotent, safe for several concurrent workers (row lock + dedupe keys):
 *  - GRACE past its fixed deadline → SUSPENDED (Free entitlements; scheduled deliveries blocked);
 *  - ACTIVE with cancellation scheduled past paidThrough → ENDED (CANCELLED_AT_PERIOD_END), back to Free.
 * Entitlements never wait for this: resolveMembership applies the same rules at read time.
 */
export async function advanceLifecycle(subscriptionId: string, now: Date): Promise<LifecycleState | null> {
  return db.$transaction(async (tx) => {
    const s = await lockSubscription(tx, { id: subscriptionId });
    if (!s) return null;
    const from = s.state;
    if (s.state === "GRACE" && s.graceEndsAt && now >= s.graceEndsAt) {
      const key = `suspend:${s.graceInvoiceId}`;
      await setState(tx, s, { state: "SUSPENDED", stripeStatus: "past_due" });
      await audit(tx, s, { kind: "SUSPENDED", dedupeKey: key, from, to: "SUSPENDED", invoiceRef: s.graceInvoiceId, occurredAt: s.graceEndsAt, detail: "grace deadline reached" });
      await intent(tx, s.accountId, "MEMBERSHIP_SUSPENDED", key, s.id);
      await reallocate(tx, s.accountId, now);
      await syncScheduleHolds(tx, s.accountId, now);
    } else if (s.state === "ACTIVE" && s.cancelAtPeriodEnd && s.paidThrough && now >= s.paidThrough) {
      await setState(tx, s, { state: "ENDED", endedReason: "CANCELLED_AT_PERIOD_END", endedAt: s.paidThrough, stripeStatus: "canceled" });
      await audit(tx, s, { kind: "EXPIRED", dedupeKey: `expire:${s.id}`, from, to: "ENDED", occurredAt: s.paidThrough, detail: "cancelled at period end" });
      await intent(tx, s.accountId, "MEMBERSHIP_EXPIRED", `expired:${s.id}`, s.id);
      await onSubscriptionEnded(tx, s, s.paidThrough, "CANCELLED_AT_PERIOD_END");
      await reallocate(tx, s.accountId, now);
      await syncScheduleHolds(tx, s.accountId, now);
    }
    return lifecycleStateOf(s, now);
  }, { timeout: 15_000, maxWait: 15_000 });
}

/** Sweep: every subscription with a due time-based transition. Each runs in its own transaction. */
export async function sweepLifecycle(now: Date): Promise<number> {
  const due = await db.$queryRaw<{ id: string }[]>`
    SELECT id::text FROM "BillingSubscription"
     WHERE livemode = ${billingLivemode()} AND (("entitlementState" = 'GRACE' AND "graceEndsAt" <= ${now})
        OR ("entitlementState" = 'ACTIVE' AND "cancelAtPeriodEnd" AND "paidThrough" <= ${now}))`;
  for (const d of due) await advanceLifecycle(d.id, now);
  return due.length;
}

export type LifecycleSnapshot = {
  subscriptionId: string | null;
  state: LifecycleState | "NONE";
  stripeStatus: string | null;
  paidThrough: string | null;
  grace: { startedAt: string; endsAt: string; invoiceRef: string | null } | null;
  /**
   * Phase 3E input: ALL scheduled deliveries pause while a paid membership is suspended; while a renewal outcome is missing (P3-12)
   * paid-only deliveries are held until the renewal is reconciled. Not enforced by the worker yet.
   */
  scheduledDelivery: "ELIGIBLE" | "BLOCKED_SUSPENDED" | "HOLD_PENDING_RENEWAL";
  /** P3-12: paid coverage ended without a verified renewal outcome; the customer has Free entitlements until it is reconciled. */
  reconciliationRequired: boolean;
  /** Phase 3E input: set after a recovery so future schedules are revalidated and overdue ones need confirmation. */
  recoveredAt: string | null;
};

/** Read-only lifecycle view for one account (latest non-ended subscription, time rules applied at `now`). Never writes. */
export async function lifecycleSnapshot(tx: Tx, accountId: string, now: Date): Promise<LifecycleSnapshot> {
  const [s] = await tx.$queryRaw<(SubRow & { stripeStatus: string })[]>`
    SELECT id::text, "accountId"::text AS "accountId", "entitlementState"::text AS state, livemode, "billingAnchor", "paidThrough",
           "graceStartedAt", "graceEndsAt", "graceInvoiceId", "cancelAtPeriodEnd", "lastStripeEventAt", "stripeStatus"
      FROM "BillingSubscription" WHERE "accountId" = ${accountId}::uuid AND livemode = ${billingLivemode()} AND "entitlementState" <> 'ENDED'
     ORDER BY ("entitlementState" IN ('PENDING','ACTIVE','GRACE')) DESC, "updatedAt" DESC LIMIT 1`;
  if (!s) return { subscriptionId: null, state: "NONE", stripeStatus: null, paidThrough: null, grace: null, scheduledDelivery: "ELIGIBLE", recoveredAt: null, reconciliationRequired: false };
  const state = lifecycleStateOf(s, now);
  const [rec] = await tx.$queryRaw<{ at: Date }[]>`SELECT MAX("occurredAt") AS at FROM "SubscriptionLifecycleEvent" WHERE "subscriptionId" = ${s.id}::uuid AND kind = 'RECOVERED'`;
  return {
    subscriptionId: s.id, state, stripeStatus: s.stripeStatus, paidThrough: s.paidThrough?.toISOString() ?? null,
    grace: s.graceStartedAt && s.graceEndsAt ? { startedAt: s.graceStartedAt.toISOString(), endsAt: s.graceEndsAt.toISOString(), invoiceRef: s.graceInvoiceId } : null,
    scheduledDelivery: state === "SUSPENDED" ? "BLOCKED_SUSPENDED" : state === "RENEWAL_UNVERIFIED" ? "HOLD_PENDING_RENEWAL" : "ELIGIBLE",
    recoveredAt: rec?.at ? rec.at.toISOString() : null,
    reconciliationRequired: state === "RENEWAL_UNVERIFIED",
  };
}

export type LifecycleDrift = { subscriptionId: string; problem: "SUSPENSION_DUE" | "EXPIRY_DUE" | "RENEWAL_OUTCOME_OVERDUE" | "ALLOWANCE_BEYOND_COVERAGE" | "PAID_GRANT_WHILE_NOT_PAID" | "SCHEDULED_CHANGE_OVERDUE" | "SETTLED_CHANGE_NOT_APPLIED" | "CHANGE_PLAN_MISMATCH" };

/**
 * Lifecycle reconciliation (expected: no rows except due transitions the sweep has not run yet):
 *  - due transitions not applied yet (SUSPENSION_DUE / EXPIRY_DUE) — entitlements already enforce them at read time;
 *  - ACTIVE without a verified renewal outcome more than 48 h after paidThrough;
 *  - an allowance whose PERIOD (encoded in its grantKey) starts at/after paid coverage (never allowed; grace carry-overs belong to
 *    the last paid period, so they pass);
 *  - a still-spendable subscription grant while that subscription is not paid at `now` (fixed lazily at the next allocation);
 *  - Phase 3D: a scheduled change more than 48 h past its boundary; verified money for a change that was not applied (refund /
 *    review); the plan or interval of the subscription differs from its latest applied change.
 */
export async function reconcileLifecycle(tx: Tx, now: Date, accountId?: string): Promise<LifecycleDrift[]> {
  const acc = accountId ?? null;
  const subs = await tx.$queryRaw<(SubRow & { stripeStatus: string })[]>`
    SELECT id::text, "accountId"::text AS "accountId", "entitlementState"::text AS state, livemode, "billingAnchor", "paidThrough",
           "graceStartedAt", "graceEndsAt", "graceInvoiceId", "cancelAtPeriodEnd", "lastStripeEventAt", "stripeStatus"
      FROM "BillingSubscription" WHERE (${acc}::uuid IS NULL OR "accountId" = ${acc}::uuid)`;
  const out: LifecycleDrift[] = [];
  for (const s of subs) {
    if (s.state === "GRACE" && s.graceEndsAt && now >= s.graceEndsAt) out.push({ subscriptionId: s.id, problem: "SUSPENSION_DUE" });
    if (s.state === "ACTIVE" && s.cancelAtPeriodEnd && s.paidThrough && now >= s.paidThrough) out.push({ subscriptionId: s.id, problem: "EXPIRY_DUE" });
    if (s.state === "ACTIVE" && !s.cancelAtPeriodEnd && s.paidThrough && now.getTime() - s.paidThrough.getTime() > 48 * 3_600_000) out.push({ subscriptionId: s.id, problem: "RENEWAL_OUTCOME_OVERDUE" });
    if (s.paidThrough) {
      const [beyond] = await tx.$queryRaw<{ n: bigint }[]>`
        SELECT COUNT(*) AS n FROM "CreditGrant" WHERE "accountId" = ${s.accountId}::uuid AND source = 'SUBSCRIPTION_PERIOD' AND "grantKey" LIKE ${`sub:${s.id}:%`}
           AND substring("grantKey" from ':([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+Z):')::timestamptz >= ${s.paidThrough}`;
      if (Number(beyond.n) > 0) out.push({ subscriptionId: s.id, problem: "ALLOWANCE_BEYOND_COVERAGE" });
    }
    const st = lifecycleStateOf(s, now);
    if (!(st === "ACTIVE" || st === "CANCEL_SCHEDULED" || st === "GRACE")) {
      const [live] = await tx.$queryRaw<{ n: bigint }[]>`
        SELECT COUNT(*) AS n FROM "CreditGrant" WHERE "accountId" = ${s.accountId}::uuid AND "grantKey" LIKE ${`sub:${s.id}:%`} AND remaining > 0 AND "validTo" > ${now} AND "validFrom" <= ${now}`;
      if (Number(live.n) > 0) out.push({ subscriptionId: s.id, problem: "PAID_GRANT_WHILE_NOT_PAID" });
    }
    for (const problem of await reconcileChanges(tx, s.id, now)) out.push({ subscriptionId: s.id, problem });
  }
  return out;
}

/**
 * Phase 3F: a staff-approved subscription refund with the explicit decision END_COVERAGE_NOW has been VERIFIED as refunded. Paid coverage
 * ends now (endedReason REFUNDED): the customer is on Free from this instant. Allowance already used is never clawed back; purchased
 * passes are never touched. Runs inside the refund-settlement transaction. Idempotent (an ended subscription is left as it is).
 */
export async function endSubscriptionForRefund(tx: Tx, subscriptionId: string, refundId: string, occurredAt: Date, now: Date, cancellation: CancellationAdapter = simulatedCancellationAdapter): Promise<void> {
  const s = await lockSubscription(tx, { id: subscriptionId });
  if (!s || s.state === "ENDED") return;
  // Phase 3G (F3): ending coverage also stops future billing at the provider (simulated adapter; a request, never a confirmation).
  const [ref] = await tx.$queryRaw<{ ref: string }[]>`SELECT "stripeSubscriptionId" AS ref FROM "BillingSubscription" WHERE id = ${subscriptionId}::uuid`;
  await cancellation.requestCancellation({ subscriptionId, stripeSubscriptionId: ref.ref, reason: "REFUND_ENDED_COVERAGE" });
  await tx.auditLog.create({ data: { action: "billing.cancellation_requested", meta: { subscriptionId, reason: "refund ended coverage" } } });
  const from = s.state;
  await setState(tx, s, { state: "ENDED", endedReason: "REFUNDED", endedAt: occurredAt, stripeStatus: "canceled", graceStartedAt: null, graceEndsAt: null, graceInvoiceId: null });
  await audit(tx, s, { kind: "ENDED", dedupeKey: `refund:${refundId}`, from, to: "ENDED", occurredAt, detail: "refund approved with END_COVERAGE_NOW" });
  await onSubscriptionEnded(tx, s, occurredAt, "REFUNDED");
  await reallocate(tx, s.accountId, now);
  await syncScheduleHolds(tx, s.accountId, now);
}
