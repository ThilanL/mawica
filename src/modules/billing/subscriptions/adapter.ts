import "server-only";
import type Stripe from "stripe";
import type { Prisma } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { CATALOGUE } from "@/modules/billing/catalogue";
import { lockStripeObject } from "@/modules/billing/checkout/fulfil";
import { recordInvoicePaymentsTx } from "@/modules/billing/finance";
import { applyBillingFactTx, BillingFactRejectedError, type VerifiedBillingFact } from "@/modules/billing/lifecycle";
import { resolveOwnership } from "@/modules/billing/ownership";
import { stripeGateway } from "@/modules/billing/stripe-gateway";
import { claimSnapshot, snapshotToken, withFreshSnapshot } from "@/modules/billing/stripe-object-sync";
import { logWebhook } from "@/modules/billing/webhook/log";
import { billingLivemode, modeMatches, mismatchOutcome } from "@/modules/billing/mode";

/**
 * E2C: the AUTHORITATIVE Stripe → Mawica subscription adapter (master plan §5). It never trusts a webhook payload: it re-fetches the
 * subscription (and the invoice in question) and turns their CURRENT state into Phase 3C `VerifiedBillingFact`s, which
 * `applyBillingFactTx` applies (the only code that changes the subscription lifecycle, coverage and allowances). Webhooks for
 * subscriptions, invoices and Checkout, and the subscription sweep all call `syncSubscription`, so any order of delivery, a
 * duplicate or a missed event converges on the same state:
 *
 *   paid invoice (subscription_create / subscription_cycle) → PAYMENT_SUCCEEDED (coverage = the invoice line's period)
 *   attempted, still-open invoice                            → PAYMENT_FAILED (Phase 3C decides: initial failure, grace, or retry)
 *   cancel at period end set / cleared                       → CANCELLATION_SCHEDULED / CANCELLATION_REVOKED (only when it differs)
 *   status unpaid (Stripe stopped retrying)                  → ACCESS_SUSPENDED;  active again while suspended → ACCESS_RESTORED
 *   status canceled / incomplete_expired                     → SUBSCRIPTION_ENDED (INITIAL_PAYMENT_FAILED if never activated)
 *
 * Fact ids are derived from Stripe ids, so the same state seen twice is a DUPLICATE in Phase 3C (no double effect).
 * A subscription is Mawica's only when it came from one of our SubscriptionCheckout attempts (created only while the gate was open)
 * and its customer maps to the same wallet through Stripe's object graph (metadata is a cross-check only).
 * E2D: a subscription may also carry the target price of its OPEN change (Mawica sent it: provider.ts). A proration invoice
 * (subscription_update) for an IMMEDIATE change → CHANGE_SETTLED / CHANGE_PAYMENT_FAILED; a renewal at the target price of an
 * AT_RENEWAL change → PAYMENT_SUCCEEDED with that price (Phase 3D applies the change at the renewal). Any other price is refused.
 * Callers hold no lock: this takes the per-subscription advisory lock, then Phase 3C locks subscription → wallet.
 *
 * P2C (D5): Stripe is read BEFORE the transaction opens (`fetchSubscriptionSnapshot`), and the transaction only applies that snapshot
 * (`applySubscriptionSnapshot`). The snapshot carries the subscription's sync generation read before the first Stripe read; the apply
 * claims it (stripe-object-sync.ts), so a snapshot that another one overtook is refused and fetched again, never applied backwards.
 * P2C (D4): the sweep's snapshot also lists the subscription's paid invoices and retrieves those not yet recorded as payments, so a
 * missed invoice.paid for an older invoice still becomes exactly one BillingPayment (payment record only: no entitlement fact).
 */

type Tx = Prisma.TransactionClient;

export type SubscriptionSyncOutcome =
  | "SYNCED" | "NO_CHANGE" | "NOT_MAWICA_SUBSCRIPTION" | "LIVE_MODE" | "TEST_MODE" | "OWNERSHIP_MISMATCH" | "PRICE_MISMATCH" | "INVOICE_MISMATCH"
  | "SECOND_LIVE_SUBSCRIPTION" | "CHECKOUT_EXPIRED" | "AWAITING_PAYMENT" | "FACT_REJECTED";

export type SubscriptionSyncResult = { status: "PROCESSED" | "IGNORED"; outcome: SubscriptionSyncOutcome; applied: string[] };

type LocalRow = { id: string; accountId: string; state: string; stripePriceId: string; catalogueCode: string; cancelAtPeriodEnd: boolean; paidThrough: Date | null; graceInvoiceId: string | null };
type AttemptRow = { id: string; accountId: string; customerId: string; catalogueCode: string; stripePriceId: string; amountTotal: number; status: string; stripeSubscriptionId: string | null };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const sec = (t: number | null | undefined) => (typeof t === "number" ? new Date(t * 1000) : null);
const idOf = (v: unknown): string | null => (typeof v === "string" ? v : v && typeof v === "object" && typeof (v as { id?: unknown }).id === "string" ? (v as { id: string }).id : null);

/** The subscription an invoice belongs to (API 2026: invoice.parent.subscription_details). */
export function subscriptionOfInvoice(invoice: Stripe.Invoice): string | null {
  const details = invoice.parent?.subscription_details;
  return details ? idOf(details.subscription) : null;
}

/** The single line of `invoice` billed for `priceId`, if there is exactly one. */
function lineFor(invoice: Stripe.Invoice, priceId: string): Stripe.InvoiceLineItem | null {
  const lines = (invoice.lines?.data ?? []).filter((l) => idOf(l.pricing?.price_details?.price) === priceId);
  return lines.length === 1 ? lines[0] : null;
}

export type OpenChangePrice = { id: string; effectiveMode: "IMMEDIATE" | "AT_RENEWAL"; priceId: string; amount: number };

/** Pure: the facts one invoice proves for one local subscription (exported for tests). `change`: its open IMMEDIATE change, if any. */
export function invoiceFacts(invoice: Stripe.Invoice, local: { accountId: string; subscriptionRef: string; priceId: string; amount: number }, failedAt: Date, change?: OpenChangePrice): VerifiedBillingFact[] | "MISMATCH" | "SKIP" {
  if (!modeMatches(invoice.livemode) || subscriptionOfInvoice(invoice) !== local.subscriptionRef) return "MISMATCH";
  if (invoice.billing_reason === "subscription_update") {
    if (!change || change.effectiveMode !== "IMMEDIATE") return "SKIP"; // not a Mawica-requested change: never treated as settlement
    const line = lineFor(invoice, change.priceId);
    if (!line || invoice.currency !== "aud" || line.amount !== change.amount) return "MISMATCH";
    const cbase = { subscriptionRef: local.subscriptionRef, accountId: local.accountId, changeRef: change.id, invoiceRef: invoice.id! };
    if (invoice.status === "paid") {
      const paidAt = sec(invoice.status_transitions?.paid_at);
      if (!paidAt) return "MISMATCH";
      return [{ ...cbase, kind: "CHANGE_SETTLED", factId: `inv_change:${invoice.id}`, amountMinor: invoice.total, currency: "aud", coveredFrom: new Date(line.period.start * 1000), coveredTo: new Date(line.period.end * 1000), priceRef: change.priceId, occurredAt: paidAt }];
    }
    if (invoice.status === "open" && invoice.attempted && invoice.attempt_count > 0) {
      return [{ ...cbase, kind: "CHANGE_PAYMENT_FAILED", factId: `inv_change_failed:${invoice.id}:${invoice.attempt_count}`, occurredAt: failedAt }];
    }
    return "SKIP";
  }
  const reason = invoice.billing_reason === "subscription_create" ? "CREATE" : invoice.billing_reason === "subscription_cycle" ? "CYCLE" : null;
  if (!reason) return "SKIP"; // manual / other invoices: no fact
  const line = lineFor(invoice, local.priceId);
  if (!line || invoice.currency !== "aud" || line.amount !== local.amount) return "MISMATCH";
  const base = { subscriptionRef: local.subscriptionRef, accountId: local.accountId };
  if (invoice.status === "paid") {
    const paidAt = sec(invoice.status_transitions?.paid_at);
    if (!paidAt || invoice.amount_paid !== local.amount) return "MISMATCH";
    return [{ ...base, kind: "PAYMENT_SUCCEEDED", factId: `inv_paid:${invoice.id}`, invoiceRef: invoice.id!, billingReason: reason, coveredFrom: new Date(line.period.start * 1000), coveredTo: new Date(line.period.end * 1000), priceRef: local.priceId, occurredAt: paidAt }];
  }
  if (invoice.status === "open" && invoice.attempted && invoice.attempt_count > 0) {
    return [{ ...base, kind: "PAYMENT_FAILED", factId: `inv_failed:${invoice.id}:${invoice.attempt_count}`, invoiceRef: invoice.id!, billingReason: reason, periodStart: new Date(line.period.start * 1000), occurredAt: failedAt }];
  }
  return "SKIP"; // draft, not yet attempted, void, uncollectible: no fact
}

/** Pure: status facts that bring the local row in line with the subscription (only what DIFFERS; exported for tests). */
export function statusFacts(sub: Stripe.Subscription, local: Pick<LocalRow, "accountId" | "state" | "cancelAtPeriodEnd" | "paidThrough" | "graceInvoiceId">, eventAt: Date): VerifiedBillingFact[] {
  const base = { subscriptionRef: sub.id, accountId: local.accountId };
  if (local.state === "ENDED") return [];
  if (sub.status === "canceled" || sub.status === "incomplete_expired") {
    const reason = local.state === "PENDING" ? "INITIAL_PAYMENT_FAILED" as const : "BILLING_ENDED" as const;
    return [{ ...base, kind: "SUBSCRIPTION_ENDED", factId: `sub_ended:${sub.id}`, reason, occurredAt: sec(sub.ended_at) ?? sec(sub.canceled_at) ?? eventAt }];
  }
  const facts: VerifiedBillingFact[] = [];
  const scheduled = sub.cancel_at_period_end || sub.cancel_at !== null;
  if (local.state !== "PENDING" && scheduled !== local.cancelAtPeriodEnd) {
    facts.push(scheduled
      ? { ...base, kind: "CANCELLATION_SCHEDULED", factId: `sub_cancel:${sub.id}:${sub.canceled_at ?? sub.cancel_at}`, occurredAt: sec(sub.canceled_at) ?? eventAt }
      : { ...base, kind: "CANCELLATION_REVOKED", factId: `sub_uncancel:${sub.id}:${Math.floor(eventAt.getTime() / 1000)}`, occurredAt: eventAt });
  }
  if (sub.status === "unpaid" && (local.state === "ACTIVE" || local.state === "GRACE")) {
    facts.push({ ...base, kind: "ACCESS_SUSPENDED", factId: `sub_unpaid:${sub.id}:${local.graceInvoiceId ?? idOf(sub.latest_invoice) ?? "none"}`, occurredAt: eventAt });
  }
  if (sub.status === "active" && local.state === "SUSPENDED") {
    facts.push({ ...base, kind: "ACCESS_RESTORED", factId: `sub_active:${sub.id}:${local.paidThrough?.toISOString() ?? "none"}`, occurredAt: eventAt });
  }
  return facts;
}

async function localRow(tx: Tx, ref: string): Promise<LocalRow | null> {
  const [r] = await tx.$queryRaw<LocalRow[]>`
    SELECT id::text, "accountId"::text AS "accountId", "entitlementState"::text AS state, "stripePriceId", "catalogueCode", "cancelAtPeriodEnd", "paidThrough", "graceInvoiceId"
      FROM "BillingSubscription" WHERE "stripeSubscriptionId" = ${ref}`;
  return r ?? null;
}

async function attemptFor(tx: Tx, sub: Stripe.Subscription): Promise<AttemptRow | null> {
  const claimed = sub.metadata?.mawica_subscription_checkout_id;
  const rows = await tx.$queryRaw<AttemptRow[]>`
    SELECT id::text, "accountId"::text AS "accountId", "customerId"::text AS "customerId", "catalogueCode", "stripePriceId", "amountTotal", status::text AS status, "stripeSubscriptionId"
      FROM "SubscriptionCheckout"
     WHERE "stripeSubscriptionId" = ${sub.id} OR (${typeof claimed === "string" && UUID_RE.test(claimed) ? claimed : null}::uuid IS NOT NULL AND id = ${typeof claimed === "string" && UUID_RE.test(claimed) ? claimed : null}::uuid)`;
  // No row lock here: the per-subscription advisory lock serialises adapter runs, and the attempt row is only written at the end,
  // after Phase 3C has locked subscription → wallet (checkout creation locks wallet → attempt; this order can never deadlock with it).
  if (rows.length !== 1) return null; // none, or the metadata and the recorded subscription point at different attempts
  return rows[0];
}

/** The open change's target price (only once Mawica resolved it), with the catalogue amount every invoice line must show for it. */
async function openChangePrice(tx: Tx, subscriptionId: string): Promise<OpenChangePrice | undefined> {
  const [c] = await tx.$queryRaw<{ id: string; effectiveMode: "IMMEDIATE" | "AT_RENEWAL"; priceId: string; toPlan: string; toInterval: string }[]>`
    SELECT id::text, "effectiveMode", "targetPriceId" AS "priceId", "toPlan", "toInterval"::text AS "toInterval" FROM "SubscriptionChange"
     WHERE "subscriptionId" = ${subscriptionId}::uuid AND status IN ('AWAITING_SETTLEMENT','SCHEDULED') AND "targetPriceId" IS NOT NULL`;
  if (!c) return undefined;
  const entry = CATALOGUE.find((e) => e.code === `${c.toPlan}_${c.toInterval === "YEAR" ? "year" : "month"}`);
  return entry ? { id: c.id, effectiveMode: c.effectiveMode, priceId: c.priceId, amount: entry.amountCents } : undefined;
}

function ignored(outcome: SubscriptionSyncOutcome): SubscriptionSyncResult {
  logWebhook("warn", "subscription not applied", { outcome, code: "E2C_SUBSCRIPTION" }); // allow-listed fields only
  return { status: "IGNORED", outcome, applied: [] };
}

/** Everything one sync needs from Stripe, read with no transaction open. `token`: the generation read before the first Stripe read. */
export type SubscriptionSnapshot = { ref: string; token: number; sub: Stripe.Subscription; invoices: Stripe.Invoice[]; history: Stripe.Invoice[] };

/** How far back the D4 history scan starts, before the local subscription row was created (Stripe and our clocks differ slightly). */
const HISTORY_SLACK_S = 2 * 86_400;
/** At most this many pages of 100 paid invoices per subscription and run (about 8 years of monthly invoices per page). */
const HISTORY_MAX_PAGES = 3;

/**
 * Reads subscription `ref` (and `invoice`, when the caller already re-fetched it, plus the subscription's latest invoice) from Stripe.
 * `token` must have been read BEFORE any Stripe read in this operation (callers that re-fetch an invoice first pass it in).
 * `history`: also list paid invoices since the local row's creation and retrieve those without a recorded payment (D4, sweep only).
 */
export async function fetchSubscriptionSnapshot(ref: string, opts: { invoice?: Stripe.Invoice; token?: number; history?: boolean } = {}): Promise<SubscriptionSnapshot> {
  const token = opts.token ?? await snapshotToken(ref);
  const gw = stripeGateway();
  const sub = await gw.retrieveSubscription(ref);
  const invoices: Stripe.Invoice[] = [];
  if (opts.invoice?.id) invoices.push(opts.invoice);
  const latest = idOf(sub.latest_invoice);
  if (latest && latest !== opts.invoice?.id) invoices.push(await gw.retrieveInvoice(latest));
  const history: Stripe.Invoice[] = [];
  if (opts.history && modeMatches(sub.livemode) && sub.id === ref) {
    const [row] = await db.$queryRaw<{ createdAt: Date }[]>`SELECT "createdAt" FROM "BillingSubscription" WHERE "stripeSubscriptionId" = ${ref}`;
    if (row) {
      const known = new Set(invoices.map((i) => i.id));
      const missing: string[] = [];
      let after: string | undefined;
      for (let page = 0; page < HISTORY_MAX_PAGES; page++) {
        const res = await gw.listPaidSubscriptionInvoices(ref, { createdGte: Math.floor(row.createdAt.getTime() / 1000) - HISTORY_SLACK_S, startingAfter: after });
        const ids = res.data.map((i) => i.id).filter((id): id is string => typeof id === "string" && !known.has(id));
        if (ids.length) {
          const recorded = await db.$queryRaw<{ id: string }[]>`SELECT DISTINCT "stripeInvoiceId" AS id FROM "BillingPayment" WHERE "stripeInvoiceId" = ANY(${ids}::text[])`;
          const have = new Set(recorded.map((r) => r.id));
          missing.push(...ids.filter((id) => !have.has(id)));
        }
        if (!res.hasMore || res.data.length === 0) break;
        after = res.data[res.data.length - 1].id;
      }
      for (const id of missing) history.push(await gw.retrieveInvoice(id));
    }
  }
  return { ref, token, sub, invoices, history };
}

/**
 * Applies a snapshot inside the caller's transaction (the webhook claim, or the sweep's own). No Stripe call. Throws
 * StaleSnapshotError when another snapshot of the subscription was applied since this one was fetched (the caller fetches again).
 * `eventAt` is Stripe's time for the triggering event (the failure time for a payment_failed event; the sweep passes its clock).
 */
export async function applySubscriptionSnapshot(tx: Tx, snap: SubscriptionSnapshot, opts: { eventAt: Date; now: Date }): Promise<SubscriptionSyncResult> {
  const ref = snap.ref;
  await lockStripeObject(tx, ref);
  await claimSnapshot(tx, ref, snap.token);
  const sub = snap.sub;
  if (!modeMatches(sub.livemode)) return ignored(mismatchOutcome(sub.livemode));
  if (sub.id !== ref) return ignored("NOT_MAWICA_SUBSCRIPTION");
  let local = await localRow(tx, ref);
  const attempt = await attemptFor(tx, sub);
  if (!local && !attempt) return { status: "IGNORED", outcome: "NOT_MAWICA_SUBSCRIPTION", applied: [] };
  const owner = await resolveOwnership(tx, sub as unknown as Record<string, unknown>, billingLivemode());
  const accountId = local?.accountId ?? attempt!.accountId;
  if (owner.kind !== "owned" || owner.accountId !== accountId || (attempt && (attempt.accountId !== accountId || attempt.customerId !== owner.billingCustomerId))) return ignored("OWNERSHIP_MISMATCH");

  const items = sub.items?.data ?? [];
  const priceId = local?.stripePriceId ?? attempt!.stripePriceId;
  const change = local ? await openChangePrice(tx, local.id) : undefined;
  const itemPrice = items.length === 1 ? idOf(items[0].price) : null;
  if (items.length !== 1 || items[0].quantity !== 1 || (itemPrice !== priceId && itemPrice !== change?.priceId)) return ignored("PRICE_MISMATCH");
  const entry = CATALOGUE.find((e) => e.code === (attempt?.catalogueCode ?? ""));

  if (!local) {
    if (!entry || entry.kind !== "subscription" || !entry.plan) return ignored("PRICE_MISMATCH");
    const [other] = await tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM "BillingSubscription" WHERE "accountId" = ${accountId}::uuid AND "entitlementState" <> 'ENDED'`;
    if (other.n > 0) {
      // Paid twice is never silently absorbed: the attempt records the subscription, and reconciliation reports it
      // (SUBSCRIPTION_CHECKOUT_UNLINKED) for a refund and cancellation decision. No second membership is created.
      await tx.$executeRaw`
        UPDATE "SubscriptionCheckout" SET status = 'COMPLETED', "statusReason" = 'SECOND_LIVE_SUBSCRIPTION', "stripeSubscriptionId" = ${sub.id}, "completedAt" = ${opts.now}, "updatedAt" = now()
         WHERE id = ${attempt!.id}::uuid AND status IN ('OPEN','EXPIRED')`;
      return ignored("SECOND_LIVE_SUBSCRIPTION");
    }
    await tx.$executeRaw`
      INSERT INTO "BillingSubscription" ("accountId","customerId","stripeSubscriptionId","stripePriceId","catalogueCode","planKey","interval","stripeStatus","entitlementState",livemode,"updatedAt")
      VALUES (${accountId}::uuid, ${attempt!.customerId}::uuid, ${sub.id}, ${priceId}, ${entry.code}, ${entry.plan}, ${entry.interval === "year" ? "YEAR" : "MONTH"}::"BillingInterval", ${sub.status.slice(0, 32)}, 'PENDING', ${billingLivemode()}, now())`;
    local = (await localRow(tx, ref))!;
  }
  // The amount every create/cycle invoice must show for the CURRENT plan: the attempt's server-resolved amount while the plan is the one
  // it bought, else the catalogue's (after an applied E2D change).
  const amount = attempt && attempt.catalogueCode === local.catalogueCode ? attempt.amountTotal : CATALOGUE.find((e) => e.code === local!.catalogueCode)?.amountCents ?? 0;

  const applied: string[] = [];
  let rejected = false;
  const apply = async (f: VerifiedBillingFact) => {
    try {
      const r = await applyBillingFactTx(tx, f, opts.now);
      if (r.outcome === "APPLIED") applied.push(r.kinds.join("+") || f.kind); // DUPLICATE / STALE: already reflected, nothing changed
    } catch (e) {
      if (e instanceof BillingFactRejectedError) { rejected = true; return; } // e.g. a live-mode row: refused by Phase 3C, nothing changed
      throw e;
    }
  };

  // Invoices first (activation, renewal, failure), then status (cancellation, suspension, end), so an end never precedes a payment.
  let mismatch = false;
  for (const inv of snap.invoices) {
    let facts = invoiceFacts(inv, { accountId, subscriptionRef: sub.id, priceId, amount }, opts.eventAt, change);
    if (facts === "MISMATCH" && change?.effectiveMode === "AT_RENEWAL") {
      facts = invoiceFacts(inv, { accountId, subscriptionRef: sub.id, priceId: change.priceId, amount: change.amount }, opts.eventAt);
    }
    if (facts === "MISMATCH") { mismatch = true; continue; }
    if (facts === "SKIP") continue;
    for (const f of facts) await apply(f);
    // E2E: a verified paid invoice is also a payment record (refunds and reconciliation); idempotent on the charge.
    if (inv.status === "paid") await recordInvoicePaymentsTx(tx, inv, { accountId, subscriptionId: local!.id });
  }
  // D4: older paid invoices whose webhook was missed become payment records (idempotent on the charge). Payment records only: their
  // periods are already covered or superseded, and Phase 3C never moves coverage backwards.
  let historical = 0;
  for (const inv of snap.history) {
    if (!modeMatches(inv.livemode) || inv.status !== "paid" || subscriptionOfInvoice(inv) !== sub.id) continue;
    historical += await recordInvoicePaymentsTx(tx, inv, { accountId, subscriptionId: local.id });
  }
  if (historical > 0) {
    applied.push("HISTORICAL_PAYMENT");
    logWebhook("info", "missed subscription payments recorded", { code: "D4_HISTORICAL_PAYMENT", outcome: String(historical) });
  }
  local = (await localRow(tx, ref))!;
  for (const f of statusFacts(sub, local, opts.eventAt)) await apply(f);
  await tx.$executeRaw`UPDATE "BillingSubscription" SET "stripeStatus" = ${sub.status.slice(0, 32)}, "updatedAt" = now() WHERE id = ${local.id}::uuid AND "stripeStatus" <> ${sub.status.slice(0, 32)}`;
  if (attempt && attempt.status !== "COMPLETED") {
    await tx.$executeRaw`
      UPDATE "SubscriptionCheckout" SET status = 'COMPLETED', "statusReason" = NULL, "stripeSubscriptionId" = ${sub.id}, "completedAt" = ${opts.now}, "updatedAt" = now()
       WHERE id = ${attempt.id}::uuid AND status IN ('OPEN','EXPIRED')`;
  }

  if (mismatch && applied.length === 0) return ignored("INVOICE_MISMATCH");
  if (rejected && applied.length === 0) return ignored("FACT_REJECTED");
  if (applied.length === 0) return { status: "PROCESSED", outcome: local.state === "PENDING" ? "AWAITING_PAYMENT" : "NO_CHANGE", applied };
  return { status: "PROCESSED", outcome: "SYNCED", applied };
}

/** Fetch (no transaction) → apply (own transaction), again while a newer snapshot overtakes this one. For the sweep and tooling. */
export async function syncSubscription(ref: string, opts: { eventAt: Date; now: Date; history?: boolean }): Promise<SubscriptionSyncResult> {
  return withFreshSnapshot(async () => {
    const snap = await fetchSubscriptionSnapshot(ref, { history: opts.history });
    return db.$transaction((tx) => applySubscriptionSnapshot(tx, snap, opts), { timeout: 30_000, maxWait: 15_000 });
  });
}

/** Whether a SubscriptionCheckout attempt owns this Checkout Session (cheap pre-check: foreign sessions never cost a Stripe call). */
export async function hasSubscriptionCheckout(tx: Pick<Tx, "$queryRaw">, sessionId: string): Promise<boolean> {
  const [r] = await tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM "SubscriptionCheckout" WHERE "stripeCheckoutSessionId" = ${sessionId}`;
  return r.n > 0;
}

/** The subscription a re-fetched Checkout Session created, once it is complete (null otherwise). */
export function subscriptionOfCompletedSession(session: Stripe.Checkout.Session): string | null {
  return session.status === "complete" ? idOf(session.subscription) : null;
}

/**
 * A re-fetched subscription-mode Checkout Session: expired → the attempt closes (nothing was created); complete → its subscription
 * is synced from `snap` (which also records the attempt as completed); open → nothing yet. `snap` must be the snapshot of
 * `subscriptionOfCompletedSession(session)`, fetched before the transaction (D5); it is not used otherwise.
 */
export async function applySubscriptionCheckoutSession(tx: Tx, session: Stripe.Checkout.Session, snap: SubscriptionSnapshot | null, opts: { eventAt: Date; now: Date }): Promise<SubscriptionSyncResult> {
  if (!modeMatches(session.livemode)) return ignored(mismatchOutcome(session.livemode));
  await lockStripeObject(tx, session.id);
  const [attempt] = await tx.$queryRaw<{ id: string; accountId: string; status: string }[]>`
    SELECT id::text, "accountId"::text AS "accountId", status::text AS status FROM "SubscriptionCheckout" WHERE "stripeCheckoutSessionId" = ${session.id}`;
  if (!attempt) return { status: "IGNORED", outcome: "NOT_MAWICA_SUBSCRIPTION", applied: [] };
  if (session.mode !== "subscription" || session.client_reference_id !== attempt.id || session.metadata?.mawica_subscription_checkout_id !== attempt.id) return ignored("OWNERSHIP_MISMATCH");
  if (session.status === "expired") {
    await tx.$executeRaw`UPDATE "SubscriptionCheckout" SET status = 'EXPIRED', "statusReason" = 'SESSION_EXPIRED', "updatedAt" = now() WHERE id = ${attempt.id}::uuid AND status = 'OPEN'`;
    return { status: "PROCESSED", outcome: "CHECKOUT_EXPIRED", applied: [] };
  }
  const subRef = subscriptionOfCompletedSession(session);
  if (!subRef) return { status: "PROCESSED", outcome: "AWAITING_PAYMENT", applied: [] };
  if (!snap || snap.ref !== subRef) throw new Error("subscription snapshot missing for a completed checkout session");
  return applySubscriptionSnapshot(tx, snap, opts);
}

/** Sweep path: the session (already re-fetched) and, when complete, its subscription snapshot are applied in one short transaction. */
export async function syncSubscriptionCheckoutSession(session: Stripe.Checkout.Session, opts: { eventAt: Date; now: Date }): Promise<SubscriptionSyncResult> {
  const subRef = !modeMatches(session.livemode) ? null : subscriptionOfCompletedSession(session);
  return withFreshSnapshot(async () => {
    const snap = subRef ? await fetchSubscriptionSnapshot(subRef) : null;
    return db.$transaction((tx) => applySubscriptionCheckoutSession(tx, session, snap, opts), { timeout: 30_000, maxWait: 15_000 });
  });
}
