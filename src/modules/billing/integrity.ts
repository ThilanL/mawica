import "server-only";
import type { Prisma } from "@/generated/prisma/client";
import { reconcile as reconcileLedger } from "@/modules/wallet/engine";
import { reconcilePasses } from "@/modules/wallet/passes";
import { loadEntitlements } from "@/modules/wallet/entitlements";
import { reconcileNotifications } from "@/modules/notifications/inapp";
import { PLAN_ENTITLEMENTS } from "./catalogue";
import { staleJobProblems } from "./jobs";
import { reconcileLifecycle } from "./lifecycle";
import { reconcileRefunds } from "./refunds";

/**
 * Cross-phase financial reconciliation (Stripe Phase 3G). ONE read-only report over every Phase 3 invariant, built on the existing
 * per-module reconcilers plus the cross-cutting checks below. Expected on a healthy database: no problems. Each check is proven by a test
 * that injects the matching inconsistency (inside a rolled-back transaction) and asserts it is detected; inconsistencies the database
 * makes impossible (CHECK / trigger / unique index) are proven by asserting the injection is refused.
 */
type Tx = Prisma.TransactionClient;
export type IntegrityProblem = { check: string; ref: string };

const CHECKS: Record<string, string> = {
  // wallet / passes
  DUPLICATE_WELCOME_GIFT: `SELECT "accountId"::text AS ref FROM "CreditGrant" WHERE source = 'WELCOME' GROUP BY "accountId" HAVING COUNT(*) > 1`,
  DUPLICATE_PURCHASE_GRANT: `SELECT o.id::text AS ref FROM "BillingOrder" o JOIN "PremiumPass" p ON p."orderId" = o.id GROUP BY o.id, o.quantity HAVING COUNT(*) > o.quantity`,
  LOST_PURCHASED_PASS: `SELECT o.id::text AS ref FROM "BillingOrder" o WHERE o.kind = 'PREMIUM_PASS' AND o.status::text IN ('PAID','PARTIALLY_REFUNDED','REFUNDED')
                          AND o."fulfilledAt" IS NOT NULL AND (SELECT COUNT(*) FROM "PremiumPass" p WHERE p."orderId" = o.id) < o.quantity`,
  UNINTENDED_FORFEITURE: `SELECT p.id::text AS ref FROM "PremiumPass" p JOIN "CreditAccount" a ON a.id = p."accountId" WHERE p.status::text = 'FORFEITED' AND a."closedAt" IS NULL`,
  DUPLICATE_REDEMPTION: `SELECT "passId"::text AS ref FROM "PremiumPassEvent" GROUP BY "passId" HAVING COUNT(*) FILTER (WHERE kind = 'REDEEMED') > COUNT(*) FILTER (WHERE kind = 'REDEMPTION_REVERSED') + 1`,
  DUPLICATE_REFUND_EFFECT: `SELECT "passId"::text AS ref FROM "PremiumPassEvent" GROUP BY "passId" HAVING COUNT(*) FILTER (WHERE kind = 'REFUNDED') > 1
                            OR COUNT(*) FILTER (WHERE kind = 'STATUTORY_REFUNDED') > (SELECT COUNT(*) FROM "RefundRequest" r WHERE r."passId" = "PremiumPassEvent"."passId" AND r.status = 'REFUNDED')`,
  LEDGER_ACCOUNT_MISMATCH: `SELECT l.id::text AS ref FROM "LedgerEntry" l JOIN "CreditGrant" g ON g.id = l."grantId" WHERE g."accountId" <> l."accountId"`,
  RESERVATION_ACCOUNT_MISMATCH: `SELECT r.id::text AS ref FROM "CreditReservation" r JOIN "LedgerEntry" l ON l."reservationId" = r.id WHERE l."accountId" <> r."accountId"`,
  // membership
  UNAUTHORISED_UNLIMITED_USAGE: `SELECT r.id::text AS ref FROM "CreditReservation" r WHERE r.unlimited
                                   AND NOT EXISTS (SELECT 1 FROM "BillingSubscription" s WHERE s."accountId" = r."accountId" AND s."catalogueCode" LIKE 'unlimited\_%' AND s."billingAnchor" IS NOT NULL)
                                   AND NOT EXISTS (SELECT 1 FROM "SubscriptionChange" c WHERE c."accountId" = r."accountId" AND c."fromPlan" = 'unlimited' AND c.status = 'APPLIED')`, // had Unlimited, later changed
  INVALID_SUBSCRIPTION_STATE: `SELECT id::text AS ref FROM "BillingSubscription" WHERE ("entitlementState" IN ('ACTIVE','GRACE') AND ("paidThrough" IS NULL OR "billingAnchor" IS NULL))
                                 OR ("entitlementState" = 'ENDED' AND "endedAt" IS NULL) OR ("cancelAtPeriodEnd" AND "entitlementState" = 'PENDING')`,
  // reservations / delivery
  HELD_ON_CLOSED_WALLET: `SELECT r.id::text AS ref FROM "CreditReservation" r JOIN "CreditAccount" a ON a.id = r."accountId" WHERE a."closedAt" IS NOT NULL AND r.status = 'HELD'
                            AND NOT EXISTS (SELECT 1 FROM "ScheduledDelivery" d WHERE d."reservationId" = r.id AND d.status = 'PROCESSING')`,
  ORPHAN_HELD_RESERVATION: `SELECT r.id::text AS ref FROM "CreditReservation" r WHERE r.status = 'HELD' AND r."createdAt" < now() - interval '1 day'
                              AND NOT EXISTS (SELECT 1 FROM "ScheduledDelivery" d WHERE d."reservationId" = r.id) AND r."cardId" IS NULL
                              AND NOT EXISTS (SELECT 1 FROM "ScheduledDelivery" d WHERE d."supersededReservationId" = r.id)`,
  // deletion / privacy
  DELETED_USER_PRESENT: `SELECT d.id::text AS ref FROM "AccountDeletion" d JOIN "user" u ON u.id = d."userId" WHERE d.status = 'COMPLETED'`,
  DELETION_WALLET_OPEN: `SELECT d.id::text AS ref FROM "AccountDeletion" d JOIN "CreditAccount" a ON a.id = d."accountId" WHERE d."restrictedAt" IS NOT NULL AND a."closedAt" IS NULL`,
  DELETION_NOT_REGISTERED: `SELECT id::text AS ref FROM "AccountDeletion" WHERE status = 'COMPLETED' AND "registeredAt" IS NULL`,
  FINANCIAL_RECORD_LOSS: `SELECT d.id::text AS ref FROM "AccountDeletion" d WHERE d.status = 'COMPLETED' AND summary ? 'passes'
                            AND (SELECT COUNT(*) FROM "PremiumPass" p WHERE p."accountId" = d."accountId")
                              < COALESCE((d.summary->'passes'->>'available')::int, 0) + COALESCE((d.summary->'passes'->>'reserved')::int, 0) + COALESCE((d.summary->'passes'->>'refundPending')::int, 0)`,
  // E2B Checkout orders (stripePriceId set). Every paid one has its payment record and its pass (or, on a closed wallet, an open
  // finance matter); no unpaid one has either; the payment record agrees with the order.
  CHECKOUT_PAID_NOT_FULFILLED: `SELECT o.id::text AS ref FROM "BillingOrder" o JOIN "CreditAccount" a ON a.id = o."accountId"
                                  WHERE o."stripePriceId" IS NOT NULL AND o.status::text IN ('PAID','PARTIALLY_REFUNDED','REFUNDED','DISPUTED')
                                    AND (SELECT COUNT(*) FROM "PremiumPass" p WHERE p."orderId" = o.id) < o.quantity
                                    AND NOT (a."closedAt" IS NOT NULL AND EXISTS (SELECT 1 FROM "FinancialResolution" f WHERE f."dedupeKey" = 'after_closure:order:' || o.id::text))`,
  CHECKOUT_PAYMENT_MISMATCH: `SELECT o.id::text AS ref FROM "BillingOrder" o WHERE o."stripePriceId" IS NOT NULL AND o.status::text IN ('PAID','PARTIALLY_REFUNDED','REFUNDED','DISPUTED')
                                AND NOT EXISTS (SELECT 1 FROM "BillingPayment" b WHERE b."orderId" = o.id AND b."accountId" = o."accountId"
                                                 AND b."stripePaymentIntentId" = o."stripePaymentIntentId" AND b.amount = o."amountTotal" AND b.currency = o.currency)`,
  CHECKOUT_UNPAID_WITH_EFFECTS: `SELECT o.id::text AS ref FROM "BillingOrder" o WHERE o."stripePriceId" IS NOT NULL AND o.status::text IN ('PENDING','EXPIRED','FAILED')
                                   AND (EXISTS (SELECT 1 FROM "PremiumPass" p WHERE p."orderId" = o.id) OR EXISTS (SELECT 1 FROM "BillingPayment" b WHERE b."orderId" = o.id))`,
  // E2C: a completed subscription checkout must have produced exactly the subscription it names (a second, paid subscription for a
  // wallet that already had one is recorded here for a refund and cancellation decision; never absorbed silently).
  SUBSCRIPTION_CHECKOUT_UNLINKED: `SELECT c.id::text AS ref FROM "SubscriptionCheckout" c WHERE c.status = 'COMPLETED'
                                     AND NOT EXISTS (SELECT 1 FROM "BillingSubscription" s WHERE s."stripeSubscriptionId" = c."stripeSubscriptionId" AND s."accountId" = c."accountId")`,
  // E2C: a subscription mirrored from Stripe must belong to the wallet of the checkout attempt that created it.
  SUBSCRIPTION_CHECKOUT_OWNER_MISMATCH: `SELECT s.id::text AS ref FROM "BillingSubscription" s JOIN "SubscriptionCheckout" c ON c."stripeSubscriptionId" = s."stripeSubscriptionId"
                                           WHERE c."accountId" <> s."accountId" OR c."customerId" <> s."customerId"
                                              OR (c."stripePriceId" <> s."stripePriceId" AND NOT EXISTS (SELECT 1 FROM "SubscriptionChange" x
                                                    WHERE x."subscriptionId" = s.id AND x.status = 'APPLIED' AND x."targetPriceId" = s."stripePriceId"))`, // E2D: an applied change moves the price
  // E2E: a card dispute Stripe has not closed (a finance matter; nothing automatic).
  DISPUTE_OPEN: `SELECT id::text AS ref FROM "BillingDispute" WHERE "closedAt" IS NULL`,
  // PG2D: a dispute whose entitlement effect the approved policy does not define (lost membership payment, a pass reserved for a
  // scheduled card, a refund overlap, "prevented", an unknown status): a staff decision is required; nothing automatic happened.
  DISPUTE_REVIEW_REQUIRED: `SELECT id::text AS ref FROM "BillingDispute" WHERE "reviewRequired"`,
  // PG2D: pass ↔ dispute consistency: a held pass belongs to an OPEN (or prevented / unknown) dispute; a clawed-back pass to a lost one.
  DISPUTE_PASS_MISMATCH: `SELECT p.id::text AS ref FROM "PremiumPass" p JOIN "BillingDispute" d ON d.id = p."disputeId"
                            WHERE (p.status::text = 'DISPUTE_HOLD' AND d.status IN ('won','warning_closed','lost'))
                               OR (p.status::text = 'DISPUTE_LOST' AND d.status NOT IN ('lost','appeal_needs_response','appeal_under_review'))`,
  OPEN_MATTER_WITHOUT_CONTACT_PURPOSE: `SELECT id::text AS ref FROM "FinancialResolution" WHERE status = 'OPEN' AND "contactEmail" IS NOT NULL AND ("contactPurpose" IS NULL OR "contactRetainUntil" IS NULL)`,
};

/**
 * `delivery` is the scheduled-delivery reconciler (delivery/reconcile.findAnomalies), passed in by the caller: only the delivery module
 * itself may import its queue / reconciliation code (existing guard).
 */
export async function reconcileAll(tx: Tx, now: Date, delivery?: (now: Date, tx: Tx) => Promise<{ anomalies: { kind: string; deliveryId?: string; detail?: string }[] }>): Promise<IntegrityProblem[]> {
  const out: IntegrityProblem[] = [];
  for (const d of await reconcileLedger(tx)) out.push({ check: "LEDGER_DRIFT", ref: d.grantId });
  for (const d of await reconcilePasses(tx)) out.push({ check: `PASS_${d.problem}`, ref: d.passId ?? d.grantId });
  for (const d of await reconcileRefunds(tx, now)) out.push({ check: `REFUND_${d.problem}`, ref: d.refundId });
  for (const d of await reconcileLifecycle(tx, now)) {
    if (d.problem === "ALLOWANCE_BEYOND_COVERAGE" || d.problem === "PAID_GRANT_WHILE_NOT_PAID" || d.problem === "CHANGE_PLAN_MISMATCH" || d.problem === "SETTLED_CHANGE_NOT_APPLIED") out.push({ check: `LIFECYCLE_${d.problem}`, ref: d.subscriptionId });
  }
  if (delivery) for (const a of (await delivery(now, tx)).anomalies.filter((x) => x.kind !== "LEDGER_DRIFT")) out.push({ check: `DELIVERY_${a.kind}`, ref: a.deliveryId ?? a.detail ?? "" });
  const n = await reconcileNotifications(tx);
  if (n.sent > 0) out.push({ check: "NOTIFICATION_SENT_EXTERNALLY", ref: String(n.sent) });
  for (const [check, sql] of Object.entries(CHECKS)) for (const r of await tx.$queryRawUnsafe<{ ref: string }[]>(sql)) out.push({ check, ref: r.ref });
  out.push(...(await planCatalogueDrift(tx)).map((ref) => ({ check: "PLAN_CATALOGUE_MISMATCH", ref })));
  out.push(...(await staleJobProblems(tx, now))); // C-7: scheduled jobs that stopped succeeding (only once scheduled runs exist)
  return out;
}

/**
 * Entitlement quantities exist in the database seed (PlanEntitlement: Free and the legacy Plus account plan) and in the code catalogue
 * (subscriptions). They must agree; this reports every difference.
 */
export async function planCatalogueDrift(tx: Tx): Promise<string[]> {
  const free = await loadEntitlements(tx, "free"), plus = await loadEntitlements(tx, "plus");
  const out: string[] = [];
  if (free.sendsTotal !== PLAN_ENTITLEMENTS.free.sendsTotal) out.push("free.sends.total");
  if (free.welcomePremium !== PLAN_ENTITLEMENTS.free.welcomePremium) out.push("free.welcome.premium");
  if (plus.sendsTotal !== PLAN_ENTITLEMENTS.plus.sendsTotal) out.push("plus.sends.total");
  if (plus.sendsPremium !== PLAN_ENTITLEMENTS.plus.sendsPremium) out.push("plus.sends.premium");
  return out;
}
