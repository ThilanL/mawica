import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { reserveCredits, settleReservation, type Tx } from "@/modules/wallet/engine";
import { ensureWallet } from "@/modules/wallet/wallet";
import { grantPremiumPasses, PASS_EARMARK_DAYS } from "@/modules/wallet/passes";
import { applyBillingFact, type VerifiedBillingFact } from "@/modules/billing/lifecycle";
import { applyRefundOutcome, approveRefund, openExceptionalRefund, requestPassRefund, submitRefund } from "@/modules/billing/refunds";
import { planCatalogueDrift, reconcileAll, type IntegrityProblem } from "@/modules/billing/integrity";
import { allPurchasingDisabled, isPaymentGateOpen, PAYMENT_GATES, type PaymentGate } from "@/modules/billing/flags";
import { CATALOGUE, EVENT_PACKAGE, PLAN_ENTITLEMENTS, PREMIUM_CARD_PRICE_CENTS } from "@/modules/billing/catalogue";
import { corporateMonthlyAllocation } from "@/modules/billing/allocation";
import { ACCOUNT_GATES } from "@/modules/account/flags";
import { FINANCIAL_PURGE_ENABLED } from "@/modules/retention/policy";
import { CHANNELS } from "@/modules/notifications/channels";
import { findAnomalies } from "@/modules/delivery/reconcile";
import { createSchedule } from "@/modules/scheduling/service";
// PG2C (D-A): no automatic (SYSTEM) approvals; voluntary refunds are approved by finance or owner staff.
const FIN_APPROVER = { type: "STAFF" as const, id: "staff-finance-approver", role: "FINANCE" as const };

// PG2C (D-A): money leaves only on an OWNER's submission; the library now requires the submitting actor.
const OWNER_SUBMIT = { type: "STAFF" as const, id: "owner-vitest", role: "OWNER" as const };

// Stripe Phase 3G: reconciliation must DETECT injected inconsistencies (each injection runs inside a transaction that is always rolled
// back, so the shared test database is never left corrupted), or the database must REFUSE them. Plus the release-gate inventory
// (server-side) and the approved commercial policy values.
const T0 = new Date("2028-07-01T00:00:00.000Z");
const H = 3_600_000, DAY = 24 * H;
const t = (ms: number) => new Date(T0.getTime() + ms);
const P1 = new Date("2028-08-01T00:00:00.000Z");
const NOW = t(DAY);
const run = <T,>(fn: (tx: Tx) => Promise<T>) => db.$transaction(fn, { timeout: 60000, maxWait: 60000 });
let n = 0;
const uid = (p: string) => `${p}${Date.now().toString(36)}${(++n).toString(36)}`;
const key = () => uid("key_").padEnd(16, "x");
const users: string[] = [];

async function person() {
  const id = crypto.randomUUID();
  const u = { id, email: `${id}@p3g-rec.example.test`, emailVerified: false };
  await db.user.create({ data: { id, name: "", email: u.email, emailVerified: false } });
  users.push(id);
  const acc = await run((tx) => ensureWallet(tx, u, T0));
  const cust = await db.billingCustomer.create({ data: { accountId: acc.id, userId: id, stripeCustomerRef: uid("cus_t"), livemode: false } });
  return { u, acc, cust };
}
type P = Awaited<ReturnType<typeof person>>;
async function buyPass(p: P) {
  const o = await db.billingOrder.create({ data: { accountId: p.acc.id, customerId: p.cust.id, kind: "PREMIUM_PASS", catalogueCode: "premium_card", amountTotal: 299, status: "PAID", idempotencyKey: uid("o"), requestHash: "h", livemode: false } });
  const [g] = await run((tx) => grantPremiumPasses(tx, { orderId: o.id, paidAt: T0, actor: { type: "SYSTEM", id: "vitest" } }));
  const pass = await db.premiumPass.findUniqueOrThrow({ where: { id: g.passId } });
  return { passId: g.passId, orderId: o.id, grantId: pass.grantId };
}
async function plus(p: P) {
  const ref = uid("sub_t");
  const sub = await db.billingSubscription.create({ data: { accountId: p.acc.id, customerId: p.cust.id, stripeSubscriptionId: ref, stripePriceId: "price_t_plus", catalogueCode: "plus_month", planKey: "plus", interval: "MONTH", stripeStatus: "incomplete", entitlementState: "PENDING", livemode: false } });
  const fact: VerifiedBillingFact = { subscriptionRef: ref, accountId: p.acc.id, kind: "PAYMENT_SUCCEEDED", factId: uid("evt_"), invoiceRef: uid("in_t"), billingReason: "CREATE", coveredFrom: T0, coveredTo: P1, occurredAt: T0 };
  await applyBillingFact(fact, T0);
  return sub;
}
const reserve = async (p: P, premium = false) => {
  const a = await db.creditAccount.findUniqueOrThrow({ where: { id: p.acc.id }, select: { id: true, planKey: true, periodAnchor: true } });
  return run((tx) => reserveCredits(tx, a, { key: key(), request: { n: ++n }, premium, now: NOW }));
};

class Rollback extends Error {}
/** Runs the injection inside a transaction that is ALWAYS rolled back; returns the problems that appeared because of it. */
async function inject(fn: (tx: Tx) => Promise<unknown>): Promise<IntegrityProblem[]> {
  let found: IntegrityProblem[] = [];
  await run(async (tx) => {
    const before = await reconcileAll(tx, NOW, findAnomalies);
    await fn(tx);
    const after = await reconcileAll(tx, NOW, findAnomalies);
    found = after.filter((a) => !before.some((b) => b.check === a.check && b.ref === a.ref));
    throw new Rollback();
  }).catch((e) => { if (!(e instanceof Rollback)) throw e; });
  return found;
}
const checks = (ps: IntegrityProblem[]) => [...new Set(ps.map((p) => p.check))].sort();
const refused = (fn: (tx: Tx) => Promise<unknown>) => expect(run(fn)).rejects.toThrow();

afterAll(async () => {
  await db.scheduledDelivery.deleteMany({ where: { ownerId: { in: users } } });
  await db.$disconnect();
});

describe("reconciliation detects injected inconsistencies", () => {
  it("ledger drift, balance mismatch and lost or duplicated purchased passes", async () => {
    const p = await person();
    const { grantId, orderId } = await buyPass(p);
    expect(checks(await inject((tx) => tx.$executeRaw`UPDATE "CreditGrant" SET remaining = 0 WHERE id = ${grantId}::uuid`))).toEqual(["LEDGER_DRIFT", "PASS_BALANCE_MISMATCH"]);
    expect(checks(await inject((tx) => tx.$executeRaw`UPDATE "BillingOrder" SET quantity = 2, "amountTotal" = 598 WHERE id = ${orderId}::uuid`))).toContain("LOST_PURCHASED_PASS");
    const dup = await inject(async (tx) => {
      const [g] = await tx.$queryRaw<{ id: string }[]>`INSERT INTO "CreditGrant" ("accountId", unit, source, "grantKey", amount, remaining, "validFrom") VALUES (${p.acc.id}::uuid, 'PREMIUM_PASS', 'PURCHASE', ${uid("dup:")}, 1, 1, ${T0}) RETURNING id::text`;
      await tx.$executeRaw`INSERT INTO "PremiumPass" ("accountId","grantId","orderId",ordinal,"purchasedAt","updatedAt") VALUES (${p.acc.id}::uuid, ${g.id}::uuid, ${orderId}::uuid, 2, ${T0}, now())`;
    });
    expect(checks(dup)).toEqual(expect.arrayContaining(["DUPLICATE_PURCHASE_GRANT", "LEDGER_DRIFT"]));
  });
  it("negative balances, deleting financial records and external notification sends are refused by the database", async () => {
    const p = await person();
    const { grantId, passId } = await buyPass(p);
    await refused((tx) => tx.$executeRaw`UPDATE "CreditGrant" SET remaining = -1 WHERE id = ${grantId}::uuid`);
    await refused((tx) => tx.$executeRaw`DELETE FROM "PremiumPass" WHERE id = ${passId}::uuid`);
    await refused((tx) => tx.$executeRaw`DELETE FROM "LedgerEntry" WHERE "grantId" = ${grantId}::uuid`);
    await refused((tx) => tx.$executeRaw`DELETE FROM "CreditAccount" WHERE id = ${p.acc.id}::uuid`);
    await refused((tx) => tx.$executeRaw`INSERT INTO "NotificationIntent" ("accountId", kind, "dedupeKey", "sentAt") VALUES (${p.acc.id}::uuid, 'PAYMENT_RECOVERED', ${uid("n:")}, now())`);
  });
  it("duplicate welcome gift, unauthorised Unlimited usage and orphaned ledger entries", async () => {
    const p = await person(), q = await person();
    expect(checks(await inject(async (tx) => {
      for (let i = 0; i < 2; i++) await tx.$executeRaw`INSERT INTO "CreditGrant" ("accountId", unit, source, "grantKey", amount, remaining, "validFrom") VALUES (${p.acc.id}::uuid, 'PREMIUM', 'WELCOME', ${uid("welcome-")}, 1, 1, ${T0})`;
    })))
      .toEqual(expect.arrayContaining(["DUPLICATE_WELCOME_GIFT"]));
    expect(checks(await inject((tx) => tx.$executeRaw`INSERT INTO "CreditReservation" ("accountId","idempotencyKey","requestHash",premium,unlimited) VALUES (${p.acc.id}::uuid, ${key()}, 'h', false, true)`)))
      .toEqual(["UNAUTHORISED_UNLIMITED_USAGE"]);
    const { grantId } = await buyPass(q);
    expect(checks(await inject((tx) => tx.$executeRaw`INSERT INTO "LedgerEntry" ("accountId","grantId",kind,delta,reason) VALUES (${p.acc.id}::uuid, ${grantId}::uuid, 'ADJUST', 1, 'injected')`)))
      .toEqual(expect.arrayContaining(["LEDGER_ACCOUNT_MISMATCH", "LEDGER_DRIFT"]));
  });
  it("allowances for unpaid periods, paid benefits after suspension, invalid subscription states", async () => {
    const p = await person();
    const sub = await plus(p);
    await reserve(p); // allocates the paid period
    expect(checks(await inject((tx) => tx.$executeRaw`INSERT INTO "CreditGrant" ("accountId", unit, source, "grantKey", amount, remaining, "validFrom", "validTo") VALUES (${p.acc.id}::uuid, 'TOTAL', 'SUBSCRIPTION_PERIOD', ${`sub:${sub.id}:plus-m:${P1.toISOString()}:TOTAL`}, 50, 0, ${P1}, ${new Date("2028-09-01T00:00:00Z")})`)))
      .toEqual(expect.arrayContaining(["LIFECYCLE_ALLOWANCE_BEYOND_COVERAGE"]));
    expect(checks(await inject((tx) => tx.$executeRaw`UPDATE "BillingSubscription" SET "entitlementState" = 'SUSPENDED' WHERE id = ${sub.id}::uuid`)))
      .toEqual(expect.arrayContaining(["LIFECYCLE_PAID_GRANT_WHILE_NOT_PAID"]));
    const q = await person();
    const pending = await db.billingSubscription.create({ data: { accountId: q.acc.id, customerId: q.cust.id, stripeSubscriptionId: uid("sub_t"), stripePriceId: "price_t_plus", catalogueCode: "plus_month", planKey: "plus", interval: "MONTH", stripeStatus: "incomplete", entitlementState: "PENDING", livemode: false } });
    expect(checks(await inject((tx) => tx.$executeRaw`UPDATE "BillingSubscription" SET "cancelAtPeriodEnd" = true WHERE id = ${pending.id}::uuid`))).toEqual(["INVALID_SUBSCRIPTION_STATE"]);
    await refused((tx) => tx.$executeRaw`UPDATE "BillingSubscription" SET "graceStartedAt" = ${T0}, "graceEndsAt" = ${t(5 * DAY)} WHERE id = ${sub.id}::uuid`); // grace is exactly 72 h
    await refused((tx) => tx.$executeRaw`INSERT INTO "BillingSubscription" ("accountId","customerId","stripeSubscriptionId","stripePriceId","catalogueCode","planKey",interval,"stripeStatus","entitlementState",livemode,"billingAnchor","paidThrough","updatedAt")
      VALUES (${p.acc.id}::uuid, ${p.cust.id}::uuid, ${uid("sub_t")}, 'price_t_plus', 'plus_month', 'plus', 'MONTH', 'active', 'ACTIVE', false, ${T0}, ${P1}, now())`); // one live subscription per account
  });
  it("duplicate redemption, duplicate refund effects, over-refunds and refund mirror mismatches", async () => {
    const p = await person();
    const a = await buyPass(p);
    const used = await reserve(p, true);
    await run((tx) => settleReservation(tx, p.acc.id, used.reservationId, "COMMIT", { now: NOW }));
    expect(checks(await inject((tx) => tx.$executeRaw`INSERT INTO "PremiumPassEvent" ("passId", kind, "actorType", "actorId") VALUES (${a.passId}::uuid, 'REDEEMED', 'SYSTEM', 'injected')`))).toEqual(["DUPLICATE_REDEMPTION"]);
    const b = await buyPass(p);
    const r = await requestPassRefund({ accountId: p.acc.id, passId: b.passId, requestKey: key(), now: NOW, actor: { type: "CUSTOMER", id: p.u.id } });
    await approveRefund({ refundId: r.id, actor: FIN_APPROVER, now: NOW });
    const s = await submitRefund({ actor: OWNER_SUBMIT, refundId: r.id, now: NOW });
    await applyRefundOutcome({ factId: uid("rf_"), refundId: r.id, providerRefundRef: s.providerRefundRef!, outcome: "SUCCEEDED", amountMinor: 299, currency: "aud", occurredAt: NOW }, NOW);
    expect(checks(await inject((tx) => tx.$executeRaw`INSERT INTO "PremiumPassEvent" ("passId", kind, "actorType", "actorId") VALUES (${b.passId}::uuid, 'REFUNDED', 'SYSTEM', 'injected')`))).toEqual(["DUPLICATE_REFUND_EFFECT"]);
    await refused((tx) => tx.$executeRaw`INSERT INTO "RefundRequest" ("accountId",subject,basis,status,"requestKey","passId","orderId","amountMinor","purchasedAt","requestedByType","requestedById","requestedAt") VALUES (${p.acc.id}::uuid,'PREMIUM_PASS','STATUTORY','REQUESTED',${key()},${b.passId}::uuid,${b.orderId}::uuid,1,${T0},'STAFF','x',${NOW})`); // pass already fully refunded
    const pay = await db.billingPayment.create({ data: { accountId: p.acc.id, stripeChargeId: uid("ch_t"), amount: 500, currency: "aud", paidAt: T0, livemode: false } });
    const pr = await openExceptionalRefund({ accountId: p.acc.id, requestKey: key(), now: NOW, actor: { type: "STAFF", id: "f", role: "FINANCE" }, basis: "DUPLICATE_PAYMENT", amountMinor: 500, reason: "dup", target: { kind: "PAYMENT", paymentId: pay.id } });
    await approveRefund({ refundId: pr.id, actor: { type: "STAFF", id: "f", role: "FINANCE" }, now: NOW, reason: "dup", evidenceRef: "e" });
    const ps = await submitRefund({ actor: OWNER_SUBMIT, refundId: pr.id, now: NOW });
    await applyRefundOutcome({ factId: uid("rf_"), refundId: pr.id, providerRefundRef: ps.providerRefundRef!, outcome: "SUCCEEDED", amountMinor: 500, currency: "aud", occurredAt: NOW }, NOW);
    expect(checks(await inject((tx) => tx.$executeRaw`UPDATE "BillingPayment" SET "amountRefunded" = 0 WHERE id = ${pay.id}::uuid`))).toEqual(["REFUND_PAYMENT_REFUNDED_MISMATCH"]);
  });
  it("unintended forfeiture, reservations on closed wallets, delivery inconsistencies and financial record loss after deletion", async () => {
    const p = await person();
    const { passId } = await buyPass(p);
    expect(checks(await inject((tx) => tx.$executeRaw`UPDATE "PremiumPass" SET status = 'FORFEITED' WHERE id = ${passId}::uuid`))).toEqual(["PASS_BALANCE_MISMATCH", "UNINTENDED_FORFEITURE"]);
    const q = await person();
    const s = await createSchedule({ templateKey: "snow-globe", recipientName: "R", senderName: "S", message: "m", musicTrackId: "snowlight-on-the-sleigh-path", saveRecipient: false, channel: "LINK", schedule: { localDate: "2028-07-20", localTime: "09:00", timeZone: "UTC" } } as never, q.u, { idempotencyKey: key(), now: NOW });
    expect(checks(await inject((tx) => tx.$executeRaw`UPDATE "CreditAccount" SET "closedAt" = ${NOW} WHERE id = ${q.acc.id}::uuid`))).toEqual(["HELD_ON_CLOSED_WALLET"]);
    const cardId = (await db.scheduledDelivery.findUniqueOrThrow({ where: { id: s.schedule.id } })).cardId;
    expect(checks(await inject((tx) => tx.$executeRaw`UPDATE "Card" SET status = 'PUBLISHED' WHERE id = ${cardId}::uuid`))).toEqual(expect.arrayContaining(["DELIVERY_CARD_LIVE_WITHOUT_PUBLISHED_DELIVERY", "DELIVERY_WAITING_NOT_PRIVATE_OR_HELD"]));
    const r = await person();
    await buyPass(r);
    const { requestAccountDeletion } = await import("@/modules/account/deletion");
    const { fileDeletionRegistry } = await import("@/modules/account/registry");
    const { tmpdir } = await import("node:os");
    await requestAccountDeletion({ user: r.u, authenticatedAt: NOW, requestKey: key(), confirmation: "DELETE", acknowledgeForfeiture: true, now: NOW }, { registry: fileDeletionRegistry(path.join(tmpdir(), "mawica-p3g-rec-registry.jsonl")) });
    const d = await db.accountDeletion.findFirstOrThrow({ where: { accountId: r.acc.id } });
    expect(d.status).toBe("COMPLETED");
    // Financial record loss after deletion cannot even be injected: the completed deletion record and every pass row are immutable.
    await refused((tx) => tx.$executeRaw`UPDATE "AccountDeletion" SET summary = jsonb_set(summary, '{passes,available}', '5') WHERE id = ${d.id}::uuid`);
    await refused((tx) => tx.$executeRaw`DELETE FROM "PremiumPass" WHERE "accountId" = ${r.acc.id}::uuid`);
    expect((await run((tx) => reconcileAll(tx, NOW))).filter((x) => x.check === "FINANCIAL_RECORD_LOSS" && x.ref === d.id)).toEqual([]);
    expect(checks(await inject((tx) => tx.$executeRaw`INSERT INTO "user" (id, name, email, "emailVerified", "updatedAt") VALUES (${r.u.id}::uuid, '', ${r.u.email}, false, now())`))).toEqual(["DELETED_USER_PRESENT"]);
    await refused((tx) => tx.$executeRaw`UPDATE "CreditAccount" SET "closedAt" = NULL WHERE id = ${r.acc.id}::uuid`);
  });
  it("the plan catalogue and the database plan seed agree, and a divergence is detected", async () => {
    expect(await run((tx) => planCatalogueDrift(tx))).toEqual([]);
    expect(checks(await inject((tx) => tx.$executeRaw`UPDATE "PlanEntitlement" SET value = 49 WHERE "planKey" = 'plus' AND key = 'sends.total'`))).toEqual(["PLAN_CATALOGUE_MISMATCH"]);
  });
});

describe("release gate inventory (server-side enforcement)", () => {
  const walk = (dir: string): string[] => readdirSync(dir).flatMap((x) => { const f = path.join(dir, x); return statSync(f).isDirectory() ? walk(f) : [f]; });
  it("all seven purchasing gates, online deletion, online refunds, financial purging, email and push stay disabled", () => {
    expect(Object.keys(PAYMENT_GATES)).toHaveLength(7);
    for (const g of Object.keys(PAYMENT_GATES) as PaymentGate[]) expect(isPaymentGateOpen(g)).toBe(false);
    expect(allPurchasingDisabled()).toBe(true);
    expect(ACCOUNT_GATES).toEqual({ selfServiceDeletion: false, customerRefundRequests: false });
    expect(FINANCIAL_PURGE_ENABLED).toBe(false);
    expect([CHANNELS.EMAIL.enabled, CHANNELS.PUSH.enabled]).toEqual([false, false]);
    expect(CATALOGUE.every((e) => e.purchasable === false)).toBe(true);
  });
  it("only the gated billing routes exist (no refund route); no route or page can reach billing facts, refunds, retention or simulated adapters", () => {
    const api = walk("src/app/api").map((f) => f.replaceAll("\\", "/"));
    // E2B B2 adds exactly two gated routes (Premium Pass Checkout creation and own-order status); nothing else, and no refund or portal route.
    // E2C adds the subscription Checkout and own-membership status routes (gated). E2D adds plan change, change withdrawal, keep
    // membership and the Customer Portal session (gated by subscriptionCheckoutOpen). Still no refund route.
    const e2bRoutes = ["src/app/api/billing/checkout/premium-pass/route.ts", "src/app/api/billing/checkout/subscription/route.ts", "src/app/api/billing/orders/[id]/route.ts",
      "src/app/api/billing/portal/route.ts", "src/app/api/billing/subscription/change/[id]/route.ts", "src/app/api/billing/subscription/change/route.ts",
      "src/app/api/billing/subscription/keep/route.ts", "src/app/api/billing/subscription/route.ts"];
    expect(api.filter((f) => /checkout|portal|purchase|refund|billing|retention|legal|cleanup/i.test(f))).toEqual(e2bRoutes);
    for (const f of e2bRoutes) expect(readFileSync(f, "utf8")).toMatch(/await authorizeBilling\(request/);
    const app = walk("src/app").concat(walk("src/components")).filter((f) => /\.(ts|tsx)$/.test(f) && !f.includes(`${path.sep}stripe${path.sep}`));
    const forbidden = /@\/modules\/billing\/(lifecycle|switching|refunds|integrity|provider-adapters)|@\/modules\/retention\/cleanup|@\/modules\/wallet\/passes|applyBillingFact|grantPremiumPasses|approveRefund|applyRefundOutcome|executeRetentionCleanup|placeLegalHold|reapplyDeletionsFromRegistry/;
    expect(app.filter((f) => forbidden.test(readFileSync(f, "utf8")))).toEqual([]);
  });
  // E2B B3: the four checkout.session.* handlers fulfil verified Premium Pass orders through checkout/fulfil.ts (proven in
  // tests/e2b-b3.test.ts); the processor and handler registry themselves still contain no grant code, and every other type stays deferred.
  it("the webhook processor and handler registry grant nothing directly; no refund route exists", () => {
    const h = readFileSync("src/modules/billing/webhook/handlers.ts", "utf8") + readFileSync("src/modules/billing/webhook/process.ts", "utf8");
    expect(h).not.toMatch(/applyBillingFact|grantPremiumPasses|reserveCredits|ensureAllowances|creditGrant\.create|INSERT INTO "CreditGrant"|approveRefund|applyRefundOutcome/);
    expect(existsSync("src/app/api/refunds")).toBe(false);
  });
});

describe("approved commercial policy values", () => {
  it("prices (AUD cents), allowances and packages match the decision register", () => {
    const price = (c: string) => CATALOGUE.find((e) => e.code === c)!.amountCents;
    expect([price("premium_card"), price("plus_month"), price("plus_year"), price("corporate_month"), price("corporate_year"), price("unlimited_month"), price("unlimited_year"), price("event")]).toEqual([299, 1000, 6000, 2000, 12000, 3000, 18000, 6000]);
    expect(PREMIUM_CARD_PRICE_CENTS).toBe(299);
    expect(CATALOGUE.every((e) => e.currency === "aud")).toBe(true);
    expect(EVENT_PACKAGE.maxInvitations).toBe(500);
    expect(PLAN_ENTITLEMENTS.free).toMatchObject({ sendsTotal: 10, sendsPremium: 0, welcomePremium: 1 });
    expect(PLAN_ENTITLEMENTS.plus).toMatchObject({ sendsTotal: 50, sendsPremium: 5, period: "month" });
    expect(PLAN_ENTITLEMENTS.corporate).toMatchObject({ sendsTotal: 1000, sendsPremium: 100, period: "year" });
    expect(PLAN_ENTITLEMENTS.unlimited).toMatchObject({ sendsTotal: null, sendsPremium: null });
    const months = Array.from({ length: 12 }, (_, i) => corporateMonthlyAllocation(i + 1));
    expect(months.reduce((a, m) => a + m.total, 0)).toBe(1000);
    expect(months.reduce((a, m) => a + m.premium, 0)).toBe(100);
    expect(PASS_EARMARK_DAYS).toBe(7);
  });
  it("a purchased pass never expires and using it needs no regular send", async () => {
    const p = await person(); // Free, unverified: no premium allowance, so the pass is used
    const { grantId } = await buyPass(p);
    expect((await db.creditGrant.findUniqueOrThrow({ where: { id: grantId } })).validTo).toBeNull();
    const before = await db.ledgerEntry.findMany({ where: { accountId: p.acc.id, kind: "RESERVE" } });
    const r = await reserve(p, true);
    const spent = (await db.ledgerEntry.findMany({ where: { accountId: p.acc.id, kind: "RESERVE", reservationId: r.reservationId } })).map((l) => l.grantId);
    expect(before).toHaveLength(0);
    expect(spent).toEqual([grantId]); // only the pass, no TOTAL credit
  });
});
