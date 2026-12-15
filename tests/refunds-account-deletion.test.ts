import { existsSync, readFileSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { AccountClosedError, balances, reconcile, reserveCredits, type Tx } from "@/modules/wallet/engine";
import { ensureWallet } from "@/modules/wallet/wallet";
import { publishOwnedCard } from "@/modules/wallet/publish";
import { grantPremiumPasses, reconcilePasses } from "@/modules/wallet/passes";
import { applyBillingFact, type VerifiedBillingFact } from "@/modules/billing/lifecycle";
import { requestSubscriptionChange, SwitchRejectedError } from "@/modules/billing/switching";
import { PAYMENT_GATES } from "@/modules/billing/flags";
import { applyRefundOutcome, approveRefund, cancelRefund, openExceptionalRefund, reconcileRefunds, RefundRejectedError, rejectRefund, requestPassRefund, submitRefund, type RefundActor } from "@/modules/billing/refunds";
import { advanceDeletion, deletionSummary, DeletionRejectedError, isDeletedUser, reapplyDeletionsAfterRestore, requestAccountDeletion, resumeDeletions, RECENT_AUTH_MS } from "@/modules/account/deletion";
import { ACCOUNT_GATES } from "@/modules/account/flags";
import { executeRetentionCleanup, placeLegalHold, planRetentionCleanup, releaseLegalHold } from "@/modules/retention/cleanup";
import { cutoffFor, FINANCIAL_PURGE_ENABLED, retentionDeadline } from "@/modules/retention/policy";
import { postgresMediaStore, type MediaStore } from "@/modules/media/store";
import { createSchedule } from "@/modules/scheduling/service";
import { DEFAULT_POLICY } from "@/modules/delivery/config";
import { claimDue, processClaim } from "@/modules/delivery/queue";
import { simulatedCancellationAdapter } from "@/modules/billing/provider-adapters";

// PG2C (D-A): money leaves only on an OWNER's submission; the library now requires the submitting actor.
const OWNER_SUBMIT = { type: "STAFF" as const, id: "owner-vitest", role: "OWNER" as const };

// Stripe Phase 3F. Controlled clocks, simulated (verified) provider facts, a mocked media store. No Stripe call, no real refund, no
// external notification, no real account.
const T0 = new Date("2027-09-01T00:00:00.000Z");
const H = 3_600_000, DAY = 24 * H;
const t = (ms: number) => new Date(T0.getTime() + ms);
const P1 = new Date("2027-10-01T00:00:00.000Z");
const run = <T,>(fn: (tx: Tx) => Promise<T>) => db.$transaction(fn, { timeout: 30000, maxWait: 30000 });
let n = 0;
const uid = (p: string) => `${p}${Date.now().toString(36)}${(++n).toString(36)}`;
const key = () => uid("key_").padEnd(16, "x");
const accounts: string[] = [], users: string[] = [];
const STAFF: RefundActor = { type: "STAFF", id: "staff-finance-1", role: "FINANCE" };
const SUPPORT = { type: "STAFF", id: "staff-support-1", role: "SUPPORT" } as unknown as RefundActor; // PG2C: not a registry role (type removed); still refused at runtime
// PG2C (D-A): no automatic (SYSTEM) approvals; voluntary refunds are approved by finance or owner staff.
const FIN_APPROVER: RefundActor = { type: "STAFF", id: "staff-finance-approver", role: "FINANCE" };

async function person(o: { verified?: boolean } = {}) {
  const id = crypto.randomUUID();
  const u = { id, email: `${id}@p3f.example.test`, emailVerified: o.verified ?? false };
  await db.user.create({ data: { id, name: "", email: u.email, emailVerified: u.emailVerified } });
  users.push(id);
  await db.profile.create({ data: { userId: id, displayName: "Fixture", termsAcceptedAt: T0 } });
  const acc = await run((tx) => ensureWallet(tx, u, T0));
  accounts.push(acc.id);
  const cust = await db.billingCustomer.create({ data: { accountId: acc.id, userId: id, stripeCustomerRef: uid("cus_t"), livemode: false } });
  return { u, acc, cust };
}
type P = Awaited<ReturnType<typeof person>>;
const customer = (p: P): RefundActor => ({ type: "CUSTOMER", id: p.u.id });
async function buyPass(p: P, at: Date, price = 299) {
  const o = await db.billingOrder.create({ data: { accountId: p.acc.id, customerId: p.cust.id, kind: "PREMIUM_PASS", catalogueCode: "premium_card", amountTotal: price, status: "PAID", idempotencyKey: uid("o"), requestHash: "h", livemode: false } });
  const [g] = await run((tx) => grantPremiumPasses(tx, { orderId: o.id, paidAt: at, actor: { type: "SYSTEM", id: "vitest" } }));
  return { passId: g.passId, orderId: o.id };
}
async function subscribe(p: P, plan: "plus" | "unlimited" = "plus", invoice = uid("in_t")) {
  const ref = uid("sub_t");
  const sub = await db.billingSubscription.create({ data: { accountId: p.acc.id, customerId: p.cust.id, stripeSubscriptionId: ref, stripePriceId: `price_t_${plan}`, catalogueCode: `${plan}_month`, planKey: plan, interval: "MONTH", stripeStatus: "incomplete", entitlementState: "PENDING", livemode: false } });
  const base = { subscriptionRef: ref, accountId: p.acc.id };
  const f = {
    paid: (from: Date, to: Date, at: Date, reason: "CREATE" | "CYCLE" = "CYCLE", inv = uid("in_t")): VerifiedBillingFact => ({ ...base, kind: "PAYMENT_SUCCEEDED", factId: uid("evt_"), invoiceRef: inv, billingReason: reason, coveredFrom: from, coveredTo: to, occurredAt: at }),
    failed: (periodStart: Date, at: Date): VerifiedBillingFact => ({ ...base, kind: "PAYMENT_FAILED", factId: uid("evt_"), invoiceRef: uid("in_t"), billingReason: "CYCLE", periodStart, occurredAt: at }),
    status: (kind: "CANCELLATION_SCHEDULED" | "ACCESS_RESTORED", at: Date): VerifiedBillingFact => ({ ...base, kind, factId: uid("evt_"), occurredAt: at }),
    ended: (at: Date): VerifiedBillingFact => ({ ...base, kind: "SUBSCRIPTION_ENDED", reason: "BILLING_ENDED", factId: uid("evt_"), occurredAt: at }),
  };
  await applyBillingFact(f.paid(T0, P1, T0, "CREATE", invoice), T0);
  const payment = await db.billingPayment.create({ data: { accountId: p.acc.id, subscriptionId: sub.id, stripeChargeId: uid("ch_t"), stripeInvoiceId: invoice, amount: 1000, currency: "aud", paidAt: T0, livemode: false } });
  return { sub, f, payment };
}
const settle = (refundId: string, providerRefundRef: string, amountMinor: number, outcome: "SUCCEEDED" | "FAILED" = "SUCCEEDED", factId = uid("rf_")) =>
  applyRefundOutcome({ factId, refundId, providerRefundRef, outcome, amountMinor, currency: "aud", occurredAt: t(20 * DAY), failureReason: outcome === "FAILED" ? "card closed" : undefined }, t(20 * DAY));
const passRow = (id: string) => db.premiumPass.findUniqueOrThrow({ where: { id } });
const bal = async (p: P, now = t(DAY)) => { const b = await run((tx) => balances(tx, p.acc.id, now)); return b; };
const code = async (pr: Promise<unknown>) => { const e = await pr.then(() => null, (x) => x); return (e as { code?: string })?.code ?? (e ? (e as Error).constructor.name : null); };
async function fullRefund(refundId: string, now = t(2 * DAY), approver: RefundActor = FIN_APPROVER, extra: Parameters<typeof approveRefund>[0] extends infer A ? Partial<A> : never = {}) {
  await approveRefund({ refundId, actor: approver, now, ...extra });
  return submitRefund({ actor: OWNER_SUBMIT, refundId, now });
}
const mediaMock = (o: { failOnce?: boolean } = {}) => {
  const deleted: string[] = [];
  let fail = !!o.failOnce;
  const store: MediaStore = { ...postgresMediaStore, async delete(tx, id) { if (fail) { fail = false; throw new Error("storage unavailable"); } deleted.push(id); await postgresMediaStore.delete(tx, id); } };
  return { store, deleted };
};
async function photo(p: P, cardId: string | null = null) {
  const m = await db.cardMedia.create({ data: { ownerId: p.u.id, cardId, contentType: "image/webp", width: 64, height: 64, byteSize: 3, sha256: "0".repeat(64) } });
  await db.cardMediaBlob.create({ data: { mediaId: m.id, data: new Uint8Array([1, 2, 3]) } });
  return m.id;
}
const del = (p: P, at: Date, o: { ack?: boolean; deps?: { media?: MediaStore } } = {}) =>
  requestAccountDeletion({ user: p.u, authenticatedAt: new Date(at.getTime() - 60_000), requestKey: key(), confirmation: "DELETE", acknowledgeForfeiture: o.ack ?? true, now: at }, { cancellation: simulatedCancellationAdapter, media: o.deps?.media ?? mediaMock().store });

afterAll(async () => {
  const drift = await run(async (tx) => (await Promise.all(accounts.map((a) => reconcile(tx, a)))).flat());
  const passDrift = await run(async (tx) => (await Promise.all(accounts.map((a) => reconcilePasses(tx, a)))).flat());
  const refundDrift = await run((tx) => reconcileRefunds(tx, t(20 * DAY)));
  expect(drift).toEqual([]);
  expect(passDrift).toEqual([]);
  expect(refundDrift).toEqual([]);
  await db.scheduledDelivery.deleteMany({ where: { ownerId: { in: users } } }); // the delivery queue is global: leave none behind
  await db.$disconnect();
});

describe("P3-1 voluntary refunds of unused passes", () => {
  it("within 14 days: a request changes nothing; approval holds the pass; only a verified fact completes it, exactly once", async () => {
    const p = await person();
    const { passId, orderId } = await buyPass(p, T0);
    const r = await requestPassRefund({ accountId: p.acc.id, passId, requestKey: key(), now: t(3 * DAY), actor: customer(p) });
    expect(r).toMatchObject({ status: "REQUESTED", basis: "VOLUNTARY_14_DAY", amountMinor: 299, currency: "aud" });
    expect((await passRow(passId)).status).toBe("AVAILABLE"); // a request never deducts the pass
    expect((await db.creditGrant.findFirstOrThrow({ where: { id: (await passRow(passId)).grantId } })).remaining).toBe(1);
    const sub = await fullRefund(r.id, t(4 * DAY));
    expect(sub).toMatchObject({ status: "AWAITING_PROVIDER", providerRefundRef: `re_sim_${r.id.replace(/-/g, "")}` });
    expect((await passRow(passId)).status).toBe("REFUND_PENDING");
    const fact = uid("rf_");
    expect(await settle(r.id, sub.providerRefundRef!, 299, "SUCCEEDED", fact)).toMatchObject({ outcome: "APPLIED", status: "REFUNDED" });
    expect(await settle(r.id, sub.providerRefundRef!, 299, "SUCCEEDED", fact)).toMatchObject({ outcome: "DUPLICATE" });
    expect(await settle(r.id, sub.providerRefundRef!, 299, "FAILED")).toMatchObject({ outcome: "STALE", status: "REFUNDED" }); // out of order
    expect((await passRow(passId)).status).toBe("REFUNDED");
    expect((await db.billingOrder.findUniqueOrThrow({ where: { id: orderId } })).status).toBe("REFUNDED");
    expect(await db.refundEvent.count({ where: { refundId: r.id } })).toBeGreaterThanOrEqual(5);
  });
  it("exact window boundary: 14 days minus 1 ms is eligible, exactly 14 days is not (statutory rights are named)", async () => {
    const p = await person();
    const a = await buyPass(p, T0), b = await buyPass(p, T0);
    expect((await requestPassRefund({ accountId: p.acc.id, passId: a.passId, requestKey: key(), now: new Date(T0.getTime() + 14 * DAY - 1), actor: customer(p) })).status).toBe("REQUESTED");
    const e = await requestPassRefund({ accountId: p.acc.id, passId: b.passId, requestKey: key(), now: new Date(T0.getTime() + 14 * DAY), actor: customer(p) }).then(() => null, (x) => x);
    expect(e).toBeInstanceOf(RefundRejectedError);
    expect((e as RefundRejectedError).code).toBe("INELIGIBLE");
    expect((e as Error).message).toMatch(/Australian Consumer Law/);
  });
  it("approval later than 14 days honours a request made inside the window", async () => {
    const p = await person();
    const { passId } = await buyPass(p, T0);
    const r = await requestPassRefund({ accountId: p.acc.id, passId, requestKey: key(), now: t(13 * DAY), actor: customer(p) });
    expect((await approveRefund({ refundId: r.id, actor: FIN_APPROVER, now: t(30 * DAY) })).status).toBe("APPROVED");
  });
  it("a redeemed pass is not voluntarily refundable; customers cannot approve or open exceptional refunds", async () => {
    const p = await person();
    const { passId } = await buyPass(p, T0);
    await publishOwnedCard({ templateKey: "lumis-wish", recipientName: "R", senderName: "S", message: "m", musicTrackId: "snowlight-on-the-sleigh-path" }, p.u, { idempotencyKey: key(), now: t(DAY) });
    expect((await passRow(passId)).status).toBe("REDEEMED");
    expect(await code(requestPassRefund({ accountId: p.acc.id, passId, requestKey: key(), now: t(2 * DAY), actor: customer(p) }))).toBe("INELIGIBLE");
    expect(await code(openExceptionalRefund({ accountId: p.acc.id, requestKey: key(), now: t(2 * DAY), actor: customer(p), basis: "STATUTORY", amountMinor: 299, reason: "x", target: { kind: "PASS", passId } }))).toBe("NOT_AUTHORISED");
  });
});

describe("P3-1 exceptional refunds (staff, statutory, duplicate, defective)", () => {
  it("statutory refund of a USED pass returns money only: no new pass, no new credit, never a negative balance", async () => {
    const p = await person();
    const { passId } = await buyPass(p, T0);
    await publishOwnedCard({ templateKey: "lumis-wish", recipientName: "R", senderName: "S", message: "m", musicTrackId: "snowlight-on-the-sleigh-path" }, p.u, { idempotencyKey: key(), now: t(DAY) });
    const before = { ledger: await db.ledgerEntry.count({ where: { accountId: p.acc.id } }), grants: await db.creditGrant.count({ where: { accountId: p.acc.id } }), passes: await db.premiumPass.count({ where: { accountId: p.acc.id } }) };
    const r = await openExceptionalRefund({ accountId: p.acc.id, requestKey: key(), now: t(40 * DAY), actor: STAFF, basis: "STATUTORY", amountMinor: 299, reason: "card did not render (ACL major failure)", target: { kind: "PASS", passId } });
    expect(r.status).toBe("UNDER_REVIEW");
    expect(await code(approveRefund({ refundId: r.id, actor: STAFF, now: t(40 * DAY), reason: "ACL" }))).toBe("NOT_AUTHORISED"); // no evidence
    expect(await code(approveRefund({ refundId: r.id, actor: SUPPORT, now: t(40 * DAY), reason: "ACL", evidenceRef: "case-77" }))).toBe("NOT_AUTHORISED"); // role
    const s = await fullRefund(r.id, t(40 * DAY), STAFF, { reason: "ACL major failure", evidenceRef: "case-77" });
    expect((await db.refundRequest.findUniqueOrThrow({ where: { id: r.id } })).entitlementDecision).toBe("NO_CHANGE");
    await settle(r.id, s.providerRefundRef!, 299);
    expect((await passRow(passId)).status).toBe("REDEEMED");
    expect(await db.premiumPassEvent.count({ where: { passId, kind: "STATUTORY_REFUNDED" } })).toBe(1);
    expect({ ledger: await db.ledgerEntry.count({ where: { accountId: p.acc.id } }), grants: await db.creditGrant.count({ where: { accountId: p.acc.id } }), passes: await db.premiumPass.count({ where: { accountId: p.acc.id } }) }).toEqual(before);
    expect(await db.creditGrant.count({ where: { accountId: p.acc.id, remaining: { lt: 0 } } })).toBe(0);
  });
  it("statutory refund of an unused pass outside the window, with authorisation recorded", async () => {
    const p = await person();
    const { passId } = await buyPass(p, T0);
    const r = await openExceptionalRefund({ accountId: p.acc.id, requestKey: key(), now: t(60 * DAY), actor: STAFF, basis: "STATUTORY", amountMinor: 299, reason: "not as described", target: { kind: "PASS", passId } });
    const s = await fullRefund(r.id, t(60 * DAY), STAFF, { reason: "not as described", evidenceRef: "case-81" });
    expect((await passRow(passId)).status).toBe("REFUND_PENDING");
    await settle(r.id, s.providerRefundRef!, 299);
    const row = await db.refundRequest.findUniqueOrThrow({ where: { id: r.id } });
    expect(row).toMatchObject({ status: "REFUNDED", decidedByType: "STAFF", decidedById: "staff-finance-1", decidedByRole: "FINANCE", evidenceRef: "case-81" });
  });
  it("duplicate payment: refunded once, never above the original payment", async () => {
    const p = await person();
    const pay = await db.billingPayment.create({ data: { accountId: p.acc.id, stripeChargeId: uid("ch_t"), amount: 1000, currency: "aud", paidAt: T0, livemode: false } });
    await expect(openExceptionalRefund({ accountId: p.acc.id, requestKey: key(), now: t(DAY), actor: STAFF, basis: "DUPLICATE_PAYMENT", amountMinor: 1001, reason: "dup", target: { kind: "PAYMENT", paymentId: pay.id } })).rejects.toThrow();
    const r = await openExceptionalRefund({ accountId: p.acc.id, requestKey: key(), now: t(DAY), actor: STAFF, basis: "DUPLICATE_PAYMENT", amountMinor: 1000, reason: "charged twice", target: { kind: "PAYMENT", paymentId: pay.id } });
    await expect(openExceptionalRefund({ accountId: p.acc.id, requestKey: key(), now: t(DAY), actor: STAFF, basis: "DUPLICATE_PAYMENT", amountMinor: 1, reason: "again", target: { kind: "PAYMENT", paymentId: pay.id } })).rejects.toThrow(); // cap across refunds
    const s = await fullRefund(r.id, t(DAY), STAFF, { reason: "charged twice", evidenceRef: "bank-stmt-1" });
    await settle(r.id, s.providerRefundRef!, 1000);
    expect((await db.billingPayment.findUniqueOrThrow({ where: { id: pay.id } })).amountRefunded).toBe(1000);
    await expect(settle(r.id, s.providerRefundRef!, 999, "SUCCEEDED")).resolves.toMatchObject({ outcome: "STALE" });
  });
  it("a pass refund above the pass price is rejected by the database", async () => {
    const p = await person();
    const { passId } = await buyPass(p, T0);
    await expect(openExceptionalRefund({ accountId: p.acc.id, requestKey: key(), now: t(DAY), actor: STAFF, basis: "DEFECTIVE_SERVICE", amountMinor: 300, reason: "x", target: { kind: "PASS", passId } })).rejects.toThrow();
  });
  it("subscription refunds: staff decide KEEP_COVERAGE (default) or END_COVERAGE_NOW; passes are never touched; nothing automatic", async () => {
    const p = await person();
    const { passId } = await buyPass(p, T0);
    const { sub, payment } = await subscribe(p);
    const keep = await openExceptionalRefund({ accountId: p.acc.id, requestKey: key(), now: t(5 * DAY), actor: STAFF, basis: "DEFECTIVE_SERVICE", amountMinor: 300, reason: "outage goodwill", target: { kind: "SUBSCRIPTION_PAYMENT", paymentId: payment.id } });
    const row = await db.refundRequest.findUniqueOrThrow({ where: { id: keep.id } });
    expect(row.coverageFrom).toEqual(T0); expect(row.coverageTo).toEqual(P1); // applicable billing coverage recorded
    const s1 = await fullRefund(keep.id, t(5 * DAY), STAFF, { reason: "outage", evidenceRef: "inc-12" });
    await settle(keep.id, s1.providerRefundRef!, 300);
    expect((await db.billingSubscription.findUniqueOrThrow({ where: { id: sub.id } })).entitlementState).toBe("ACTIVE");
    const end = await openExceptionalRefund({ accountId: p.acc.id, requestKey: key(), now: t(6 * DAY), actor: STAFF, basis: "STATUTORY", amountMinor: 700, reason: "service not supplied", target: { kind: "SUBSCRIPTION_PAYMENT", paymentId: payment.id } });
    const s2 = await fullRefund(end.id, t(6 * DAY), STAFF, { reason: "ACL", evidenceRef: "case-90", entitlementDecision: "END_COVERAGE_NOW" });
    expect((await db.billingSubscription.findUniqueOrThrow({ where: { id: sub.id } })).entitlementState).toBe("ACTIVE"); // not until verified
    await settle(end.id, s2.providerRefundRef!, 700);
    expect(await db.billingSubscription.findUniqueOrThrow({ where: { id: sub.id } })).toMatchObject({ entitlementState: "ENDED", endedReason: "REFUNDED" });
    expect((await db.billingPayment.findUniqueOrThrow({ where: { id: payment.id } })).amountRefunded).toBe(1000);
    expect((await passRow(passId)).status).toBe("AVAILABLE");
  });
});

describe("refund concurrency and recovery", () => {
  it("approval versus redemption: exactly one wins and the pass stays consistent", async () => {
    for (let i = 0; i < 4; i++) {
      const p = await person(); // unverified: no welcome gift, so a premium send must use the pass
      const { passId } = await buyPass(p, T0);
      const r = await requestPassRefund({ accountId: p.acc.id, passId, requestKey: key(), now: t(DAY), actor: customer(p) });
      const [a, b] = await Promise.allSettled([
        approveRefund({ refundId: r.id, actor: FIN_APPROVER, now: t(DAY) }),
        run((tx) => reserveCredits(tx, { id: p.acc.id, planKey: "free", periodAnchor: T0 }, { key: key(), request: { i }, premium: true, now: t(DAY) })),
      ]);
      const st = (await passRow(passId)).status;
      if (a.status === "fulfilled") { expect(st).toBe("REFUND_PENDING"); expect(b.status).toBe("rejected"); }
      else { expect(st).toBe("HELD"); expect(b.status).toBe("fulfilled"); expect((a.reason as RefundRejectedError).code).toBe("PASS_RESERVED"); }
      expect(await run((tx) => reconcilePasses(tx, p.acc.id))).toEqual([]);
    }
  });
  it("a pass reserved by a scheduled card: request refused, schedule NOT auto-cancelled; after the customer cancels it, the request works", async () => {
    const p = await person();
    const { passId } = await buyPass(p, T0);
    const s = await createSchedule({ templateKey: "lumis-wish", recipientName: "R", senderName: "S", message: "m", musicTrackId: "snowlight-on-the-sleigh-path", saveRecipient: false, channel: "LINK", schedule: { localDate: "2027-09-10", localTime: "09:00", timeZone: "UTC" } } as never, p.u, { idempotencyKey: key(), now: t(DAY) });
    expect((await passRow(passId)).status).toBe("HELD");
    expect(await code(requestPassRefund({ accountId: p.acc.id, passId, requestKey: key(), now: t(2 * DAY), actor: customer(p) }))).toBe("PASS_RESERVED");
    expect((await db.scheduledDelivery.findUniqueOrThrow({ where: { id: s.schedule.id } })).status).toBe("SCHEDULED");
    const { cancelSchedule } = await import("@/modules/scheduling/service");
    await cancelSchedule(p.u, s.schedule.id, t(2 * DAY));
    expect((await requestPassRefund({ accountId: p.acc.id, passId, requestKey: key(), now: t(2 * DAY), actor: customer(p) })).status).toBe("REQUESTED");
  });
  it("8 concurrent duplicate settlement facts complete the refund once", async () => {
    const p = await person();
    const { passId } = await buyPass(p, T0);
    const r = await requestPassRefund({ accountId: p.acc.id, passId, requestKey: key(), now: t(DAY), actor: customer(p) });
    const s = await fullRefund(r.id);
    const fact = uid("rf_");
    const out = await Promise.all(Array.from({ length: 8 }, () => settle(r.id, s.providerRefundRef!, 299, "SUCCEEDED", fact)));
    expect(out.filter((o) => o.outcome === "APPLIED")).toHaveLength(1);
    expect(await db.premiumPassEvent.count({ where: { passId, kind: "REFUNDED" } })).toBe(1);
  });
  it("a failed refund restores the pass to the customer; withdrawal before submission releases the hold", async () => {
    const p = await person();
    const { passId } = await buyPass(p, T0);
    const r = await requestPassRefund({ accountId: p.acc.id, passId, requestKey: key(), now: t(DAY), actor: customer(p) });
    const s = await fullRefund(r.id);
    await settle(r.id, s.providerRefundRef!, 299, "FAILED");
    expect((await db.refundRequest.findUniqueOrThrow({ where: { id: r.id } })).status).toBe("FAILED");
    expect((await passRow(passId)).status).toBe("AVAILABLE");
    const r2 = await requestPassRefund({ accountId: p.acc.id, passId, requestKey: key(), now: t(2 * DAY), actor: customer(p) });
    await approveRefund({ refundId: r2.id, actor: FIN_APPROVER, now: t(2 * DAY) });
    await cancelRefund({ refundId: r2.id, actor: customer(p), accountId: p.acc.id, now: t(2 * DAY) });
    expect((await passRow(passId)).status).toBe("AVAILABLE");
    const r3 = await requestPassRefund({ accountId: p.acc.id, passId, requestKey: key(), now: t(3 * DAY), actor: customer(p) });
    expect((await rejectRefund({ refundId: r3.id, actor: STAFF, now: t(3 * DAY), reason: "duplicate request" })).status).toBe("REJECTED");
    await expect(db.$executeRaw`UPDATE "RefundEvent" SET reason = 'x' WHERE "refundId" = ${r.id}::uuid`).rejects.toThrow();
    await expect(db.$executeRaw`DELETE FROM "RefundRequest" WHERE id = ${r.id}::uuid`).rejects.toThrow();
  });
});

describe("P3-2 account deletion", () => {
  it("summary before confirmation: passes, refund eligibility, membership, scheduled cards; confirmation needs a recent sign-in, the phrase and informed forfeiture", async () => {
    const p = await person();
    const inWindow = await buyPass(p, t(10 * DAY)), old = await buyPass(p, T0);
    await createSchedule({ templateKey: "lumis-wish", recipientName: "R", senderName: "S", message: "m", musicTrackId: "snowlight-on-the-sleigh-path", saveRecipient: false, channel: "LINK", schedule: { localDate: "2027-09-25", localTime: "09:00", timeZone: "UTC" } } as never, p.u, { idempotencyKey: key(), now: t(11 * DAY) });
    await subscribe(p);
    const s = await deletionSummary(p.u.id, t(15 * DAY));
    expect(s.passes).toMatchObject({ available: 1, reserved: 1, originalValueMinor: 598, forfeitable: 2 });
    expect(s.passes.items.find((x) => x.id === inWindow.passId)?.voluntarilyRefundable || s.passes.items.find((x) => x.id === old.passId)?.voluntarilyRefundable).toBe(true);
    expect(s.membership).toMatchObject({ plan: "plus", renews: true, arrears: false });
    expect(s.scheduledCards.waiting).toBe(1);
    const base = { user: p.u, requestKey: key(), confirmation: "DELETE", acknowledgeForfeiture: true, now: t(15 * DAY) };
    expect(await code(requestAccountDeletion({ ...base, authenticatedAt: new Date(t(15 * DAY).getTime() - RECENT_AUTH_MS - 1) }))).toBe("RECENT_AUTH_REQUIRED");
    expect(await code(requestAccountDeletion({ ...base, authenticatedAt: t(15 * DAY), confirmation: "delete" }))).toBe("CONFIRMATION_REQUIRED");
    expect(await code(requestAccountDeletion({ ...base, authenticatedAt: t(15 * DAY), acknowledgeForfeiture: false }))).toBe("FORFEITURE_NOT_ACKNOWLEDGED");
    expect(await db.accountDeletion.count({ where: { accountId: p.acc.id } })).toBe(0);
  });
  it("Free account, end to end: sessions revoked, schedules cancelled, links revoked, media/recipients/profile removed, passes forfeited, financial records kept", async () => {
    const p = await person();
    const other = await person();
    const pass = await buyPass(p, T0);
    const card = await publishOwnedCard({ templateKey: "snow-globe", recipientName: "Grandma", senderName: "Sam", message: "Love you", musicTrackId: "snowlight-on-the-sleigh-path" }, p.u, { idempotencyKey: key(), now: t(DAY) });
    const s = await createSchedule({ templateKey: "snow-globe", recipientName: "Leo", senderName: "Sam", message: "Soon", musicTrackId: "snowlight-on-the-sleigh-path", saveRecipient: true, channel: "LINK", schedule: { localDate: "2027-09-20", localTime: "09:00", timeZone: "UTC" } } as never, p.u, { idempotencyKey: key(), now: t(DAY) });
    const cardRow = await db.card.findUniqueOrThrow({ where: { slug: card.slug } });
    const mine = await photo(p, cardRow.id), theirs = await photo(other);
    await db.session.create({ data: { userId: p.u.id, token: uid("tok_"), expiresAt: t(30 * DAY) } });
    const financial = { ledger: await db.ledgerEntry.count({ where: { accountId: p.acc.id } }), orders: await db.billingOrder.count({ where: { accountId: p.acc.id } }) };
    const media = mediaMock();
    const d = await del(p, t(2 * DAY), { deps: { media: media.store } });
    expect(d.status).toBe("COMPLETED");
    expect(d.reference).toMatch(/^MWC-[0-9A-Z]{4}-[0-9A-Z]{4}$/);
    expect(await db.session.count({ where: { userId: p.u.id } })).toBe(0);
    expect(await db.user.findUnique({ where: { id: p.u.id } })).toBeNull();
    expect(await db.profile.findUnique({ where: { userId: p.u.id } })).toBeNull();
    expect(await db.recipient.count({ where: { ownerId: p.u.id } })).toBe(0);
    expect(media.deleted).toEqual([mine]); // only this person's media; another customer's is untouched
    expect(await db.cardMediaBlob.findUnique({ where: { mediaId: theirs } })).not.toBeNull();
    expect(existsSync("public")).toBe(true); // shared catalogue assets are static files, never owned rows
    expect(await db.card.findUniqueOrThrow({ where: { slug: card.slug } })).toMatchObject({ status: "REMOVED", removedReason: "owner account deleted", recipientName: "", senderName: "", message: "" });
    const sc = await db.card.findMany({ where: { ownerId: null, id: { in: [cardRow.id] } } });
    expect(sc).toHaveLength(1);
    expect(await db.scheduledDelivery.findUnique({ where: { id: s.schedule.id } })).toBeNull(); // cancelled, then removed with the user row
    expect(await db.creditReservation.count({ where: { accountId: p.acc.id, status: "HELD" } })).toBe(0);
    expect((await passRow(pass.passId)).status).toBe("FORFEITED");
    expect(await db.ledgerEntry.count({ where: { accountId: p.acc.id, kind: "ADJUST", delta: -1 } })).toBe(1);
    expect(await db.ledgerEntry.count({ where: { accountId: p.acc.id } })).toBeGreaterThanOrEqual(financial.ledger);
    expect(await db.billingOrder.count({ where: { accountId: p.acc.id } })).toBe(financial.orders);
    expect((await db.creditAccount.findUniqueOrThrow({ where: { id: p.acc.id } })).closedAt).not.toBeNull();
    const delRow = await db.accountDeletion.findFirstOrThrow({ where: { accountId: p.acc.id } });
    expect(JSON.stringify(delRow)).not.toMatch(/@|Grandma|Leo|Love you/); // counts only, no personal data
    await expect(run((tx) => reserveCredits(tx, { id: p.acc.id, planKey: "free", periodAnchor: T0 }, { key: key(), request: {}, premium: false, now: t(3 * DAY) }))).rejects.toBeInstanceOf(AccountClosedError);
    await expect(db.$executeRaw`UPDATE "CreditAccount" SET "closedAt" = NULL WHERE id = ${p.acc.id}::uuid`).rejects.toThrow(); // never reopened
    await expect(db.$executeRaw`DELETE FROM "LedgerEntry" WHERE "accountId" = ${p.acc.id}::uuid`).rejects.toThrow();
  });
  it("active subscription: renewals cancelled through the simulated adapter; completion waits for the VERIFIED cancellation; a delayed renewal never recreates entitlements", async () => {
    const p = await person();
    const { sub, f } = await subscribe(p);
    const calls: string[] = [];
    const d = await requestAccountDeletion({ user: p.u, authenticatedAt: t(5 * DAY), requestKey: key(), confirmation: "DELETE", acknowledgeForfeiture: true, now: t(5 * DAY) }, { cancellation: { async requestCancellation(s) { calls.push(s.subscriptionId); return { requested: true }; } }, media: mediaMock().store });
    expect(d.status).toBe("BILLING_CANCELLATION_PENDING");
    expect(calls).toEqual([sub.id]);
    expect(await db.user.findUnique({ where: { id: p.u.id } })).not.toBeNull(); // personal data waits for the verified cancellation
    expect(await code(requestSubscriptionChange({ accountId: p.acc.id, subscriptionId: sub.id, target: { plan: "unlimited" }, requestKey: key(), now: t(6 * DAY) }))).toBe("NOT_ALLOWED_IN_STATE");
    const renewal = await applyBillingFact(f.paid(P1, new Date("2027-11-01T00:00:00Z"), P1), P1);
    expect(renewal.outcome).toBe("STALE");
    expect((await db.billingSubscription.findUniqueOrThrow({ where: { id: sub.id } })).paidThrough).toEqual(P1);
    expect(await db.financialResolution.count({ where: { accountId: p.acc.id, kind: "PAYMENT_AFTER_CLOSURE" } })).toBe(1);
    await applyBillingFact(f.status("CANCELLATION_SCHEDULED", t(6 * DAY)), t(6 * DAY));
    await resumeDeletions(t(6 * DAY), { cancellation: simulatedCancellationAdapter, media: mediaMock().store });
    expect((await db.accountDeletion.findFirstOrThrow({ where: { accountId: p.acc.id } })).status).toBe("COMPLETED");
    expect(await db.creditGrant.count({ where: { accountId: p.acc.id, createdAt: { gt: new Date(Date.now() - 60_000) }, source: "SUBSCRIPTION_PERIOD", validFrom: { gte: P1 } } })).toBe(0);
  });
  it("arrears never block deletion and are kept as an account-independent matter with contact only while open", async () => {
    const p = await person();
    const { f } = await subscribe(p);
    await applyBillingFact(f.failed(P1, P1), new Date(P1.getTime() + H)); // grace: renewal unpaid
    const d = await del(p, new Date(P1.getTime() + 2 * H));
    expect(d.status).toBe("BILLING_CANCELLATION_PENDING");
    await applyBillingFact(f.ended(new Date(P1.getTime() + 3 * H)), new Date(P1.getTime() + 3 * H));
    await resumeDeletions(new Date(P1.getTime() + 3 * H), { cancellation: simulatedCancellationAdapter, media: mediaMock().store });
    const r = await db.financialResolution.findFirstOrThrow({ where: { accountId: p.acc.id, kind: "ARREARS_AT_CLOSURE" } });
    expect(r).toMatchObject({ status: "OPEN", contactEmail: p.u.email, reference: d.reference });
    expect(r.contactPurpose).toBeTruthy(); expect(r.contactRetainUntil).not.toBeNull();
    await expect(db.$executeRaw`UPDATE "FinancialResolution" SET status = 'RESOLVED', "resolvedAt" = now() WHERE id = ${r.id}::uuid`).rejects.toThrow(); // contact must go first
  });
  it("an unresolved refund survives deletion; completion after deletion resolves it and erases the contact", async () => {
    const p = await person();
    const { passId } = await buyPass(p, T0);
    const r = await requestPassRefund({ accountId: p.acc.id, passId, requestKey: key(), now: t(DAY), actor: customer(p) });
    const s = await fullRefund(r.id);
    const d = await del(p, t(3 * DAY));
    expect(d.status).toBe("COMPLETED");
    expect((await passRow(passId)).status).toBe("REFUND_PENDING"); // not forfeited
    const open = await db.financialResolution.findFirstOrThrow({ where: { refundId: r.id } });
    expect(open).toMatchObject({ kind: "REFUND_OPEN_AT_CLOSURE", status: "OPEN", contactEmail: p.u.email, amountMinor: 299 });
    await settle(r.id, s.providerRefundRef!, 299); // delayed completion after deletion
    expect(await db.financialResolution.findFirstOrThrow({ where: { id: open.id } })).toMatchObject({ status: "RESOLVED", contactEmail: null, contactPurpose: null });
    expect((await passRow(passId)).status).toBe("REFUNDED");
  });
  it("a refund failing after deletion never credits the closed wallet: the pass is forfeited and the money owed is recorded", async () => {
    const p = await person();
    const { passId } = await buyPass(p, T0);
    const r = await requestPassRefund({ accountId: p.acc.id, passId, requestKey: key(), now: t(DAY), actor: customer(p) });
    const s = await fullRefund(r.id);
    await del(p, t(3 * DAY));
    await settle(r.id, s.providerRefundRef!, 299, "FAILED");
    expect((await passRow(passId)).status).toBe("FORFEITED");
    expect((await bal(p, t(4 * DAY))).premium).toBe(0);
    const owed = await db.financialResolution.findFirstOrThrow({ where: { refundId: r.id, kind: "REFUND_FAILED_AFTER_CLOSURE" } });
    expect(owed).toMatchObject({ status: "OPEN", amountMinor: 299, contactEmail: p.u.email });
    expect((await db.financialResolution.findFirstOrThrow({ where: { refundId: r.id, kind: "REFUND_OPEN_AT_CLOSURE" } })).contactEmail).toBeNull();
  });
  it("duplicate and concurrent deletion requests create one deletion; another user's request never touches this account", async () => {
    const p = await person(), other = await person();
    const out = await Promise.allSettled(Array.from({ length: 4 }, () => del(p, t(DAY))));
    expect(out.some((o) => o.status === "fulfilled")).toBe(true);
    expect(await db.accountDeletion.count({ where: { accountId: p.acc.id } })).toBe(1);
    expect((await db.creditAccount.findUniqueOrThrow({ where: { id: other.acc.id } })).closedAt).toBeNull();
    expect(await db.user.findUnique({ where: { id: other.u.id } })).not.toBeNull();
  });
  it("interrupted deletion: a storage failure rolls the step back (nothing half-removed) and the resumed deletion completes", async () => {
    const p = await person();
    const card = await publishOwnedCard({ templateKey: "snow-globe", recipientName: "Kim", senderName: "Sam", message: "Hi", musicTrackId: "snowlight-on-the-sleigh-path" }, p.u, { idempotencyKey: key(), now: t(DAY) });
    const cardRow = await db.card.findUniqueOrThrow({ where: { slug: card.slug } });
    const m = await photo(p, cardRow.id);
    const flaky = mediaMock({ failOnce: true });
    const d = await del(p, t(2 * DAY), { deps: { media: flaky.store } });
    expect(d.status).toBe("RETRY_REQUIRED");
    const row = await db.accountDeletion.findFirstOrThrow({ where: { accountId: p.acc.id } });
    expect(row).toMatchObject({ resumeAt: "DATA_REMOVAL_PENDING", attempts: 1 });
    expect(await db.card.findUniqueOrThrow({ where: { slug: card.slug } })).toMatchObject({ status: "PUBLISHED", message: "Hi" }); // rolled back
    expect(await db.cardMedia.findUnique({ where: { id: m } })).not.toBeNull();
    expect(await db.session.count({ where: { userId: p.u.id } })).toBe(0); // restriction already committed
    expect(await advanceDeletion(row.id, t(2 * DAY + H), { cancellation: simulatedCancellationAdapter, media: flaky.store })).toBe("COMPLETED");
    expect(await db.cardMedia.findUnique({ where: { id: m } })).toBeNull();
  });
  it("deletion versus manual send and versus scheduled dispatch: nothing stays live, no credit is lost", async () => {
    const p = await person();
    const s = await createSchedule({ templateKey: "snow-globe", recipientName: "R", senderName: "S", message: "m", musicTrackId: "snowlight-on-the-sleigh-path", saveRecipient: false, channel: "LINK", schedule: { localDate: "2027-09-05", localTime: "09:00", timeZone: "UTC" } } as never, p.u, { idempotencyKey: key(), now: t(DAY) });
    const due = new Date("2027-09-05T09:00:00Z");
    const claims = await claimDue("w-del", due, { limit: 100, leaseMs: 60_000 });
    const mineClaims = claims.filter((c) => c.deliveryId === s.schedule.id);
    await Promise.allSettled([
      del(p, due),
      ...mineClaims.map((c) => processClaim(c, { policy: { ...DEFAULT_POLICY, jitter: 0 }, clock: () => due })),
      publishOwnedCard({ templateKey: "snow-globe", recipientName: "R2", senderName: "S", message: "m2", musicTrackId: "snowlight-on-the-sleigh-path" }, p.u, { idempotencyKey: key(), now: due }),
    ]);
    for (const c of claims.filter((x) => x.deliveryId !== s.schedule.id)) await processClaim(c, { policy: { ...DEFAULT_POLICY, jitter: 0 }, clock: () => due }).catch(() => null);
    expect(await db.card.count({ where: { ownerId: p.u.id } })).toBe(0); // owner gone
    const live = await db.$queryRaw<{ n: bigint }[]>`SELECT COUNT(*) AS n FROM "Card" c JOIN "CreditReservation" r ON r."cardId" = c.id WHERE r."accountId" = ${p.acc.id}::uuid AND c.status = 'PUBLISHED'`;
    expect(Number(live[0].n)).toBe(0);
    expect(await db.creditReservation.count({ where: { accountId: p.acc.id, status: "HELD" } })).toBe(0);
  });
  it("restore safeguard: a restored user row can never sign in, and re-applying deletions removes it again", async () => {
    const p = await person();
    await del(p, t(DAY));
    expect(await isDeletedUser(p.u.id)).toBe(true);
    // simulate restoring an older backup: the user row and a session come back
    await db.user.create({ data: { id: p.u.id, name: "", email: p.u.email, emailVerified: false } });
    await db.session.create({ data: { userId: p.u.id, token: uid("tok_"), expiresAt: t(30 * DAY) } });
    expect(await reapplyDeletionsAfterRestore(t(2 * DAY), { cancellation: simulatedCancellationAdapter, media: mediaMock().store })).toBeGreaterThanOrEqual(1);
    expect(await db.user.findUnique({ where: { id: p.u.id } })).toBeNull();
    // Phase 3G: the hook also refuses every sign-in while the restore lock is on (it still refuses deleted user ids).
    expect(readFileSync("src/lib/auth.ts", "utf8")).toMatch(/before: async \(session\) => \(restoreLockActive\(\) \|\| \(await isDeletedUser\(session\.userId\)\) \|\| \(await isSuspendedUser\(session\.userId\)\)\) \? false : undefined/); // B12 adds suspension
    const fresh = await person();
    expect(await isDeletedUser(fresh.u.id)).toBe(false); // a new account (even same person) is not blocked
  });
});

describe("P3-7 retention", () => {
  it("deadlines are calculated from the record's own date (7 years, leap days clamped; 90 days for logs)", () => {
    expect(retentionDeadline("FINANCIAL_TRANSACTION", new Date("2024-02-29T10:00:00Z"))).toEqual(new Date("2031-02-28T10:00:00Z"));
    expect(retentionDeadline("FINANCIAL_LEDGER", new Date("2027-09-01T00:00:00Z"))).toEqual(new Date("2034-09-01T00:00:00Z"));
    expect(retentionDeadline("APPLICATION_LOG", new Date("2027-09-01T00:00:00Z"))).toEqual(new Date("2027-11-30T00:00:00Z"));
    expect(retentionDeadline("PROFILE_AND_RECIPIENTS", T0)).toBeNull();
    expect(cutoffFor("FINANCIAL_TRANSACTION", new Date("2034-09-01T00:00:00Z"))).toEqual(new Date("2027-09-01T00:00:00Z"));
    expect(FINANCIAL_PURGE_ENABLED).toBe(false);
  });
  it("dry run deletes nothing; execution needs the plan hash, respects the row cap, re-checks legal holds, and is idempotent", async () => {
    const a = await person(), b = await person();
    const old = new Date("2020-01-01T00:00:00Z");
    for (const p of [a, b]) for (let i = 0; i < 2; i++) await db.notificationIntent.create({ data: { accountId: p.acc.id, kind: "SCHEDULED_DELIVERIES_PAUSED", dedupeKey: uid("ret:"), createdAt: old } });
    const now = new Date();
    const actor = { type: "STAFF" as const, id: "staff-ops-1" };
    const plan = await planRetentionCleanup("NOTIFICATION", now, actor);
    expect(plan.candidateIds.length).toBeGreaterThanOrEqual(4);
    expect(await db.notificationIntent.count({ where: { createdAt: old, accountId: { in: [a.acc.id, b.acc.id] } } })).toBe(4); // dry run
    expect((await executeRetentionCleanup({ plan, confirmPlanHash: "0".repeat(64), actor, now })).outcome).toBe("REFUSED_PLAN_MISMATCH");
    expect((await executeRetentionCleanup({ plan, confirmPlanHash: plan.planHash, actor, now, maxRows: 1 })).outcome).toBe("REFUSED_TOO_MANY");
    const hold = await placeLegalHold({ target: { accountId: a.acc.id }, reason: "dispute pending", actor: { type: "STAFF", id: "staff-legal-1" }, now });
    const res = await executeRetentionCleanup({ plan, confirmPlanHash: plan.planHash, actor, now });
    expect(res.outcome).toBe("DELETED");
    expect(await db.notificationIntent.count({ where: { createdAt: old, accountId: a.acc.id } })).toBe(2); // hold placed AFTER planning still wins
    expect(await db.notificationIntent.count({ where: { createdAt: old, accountId: b.acc.id } })).toBe(0);
    expect((await executeRetentionCleanup({ plan, confirmPlanHash: plan.planHash, actor, now })).deleted).toBe(0); // idempotent
    const held = await planRetentionCleanup("NOTIFICATION", now, actor);
    expect(held.excluded).toBeGreaterThanOrEqual(2);
    expect(await releaseLegalHold({ holdId: hold, actor: { type: "STAFF", id: "staff-legal-1" }, now })).toBe(true);
    expect(await releaseLegalHold({ holdId: hold, actor: { type: "STAFF", id: "staff-legal-1" }, now })).toBe(false);
    const aIds = (await db.notificationIntent.findMany({ where: { createdAt: old, accountId: a.acc.id }, select: { id: true } })).map((x) => x.id);
    expect((await planRetentionCleanup("NOTIFICATION", now, actor)).candidateIds).toEqual(expect.arrayContaining(aIds)); // released: eligible again
    expect(await db.retentionRun.count({ where: { mode: "DRY_RUN", category: "NOTIFICATION" } })).toBeGreaterThanOrEqual(3);
  });
  it("financial records are planned (holds, disputes and open refunds excluded) but never purged automatically", async () => {
    const p = await person(), q = await person();
    const old = new Date("2018-06-01T00:00:00Z");
    const ok = await db.billingPayment.create({ data: { accountId: p.acc.id, stripeChargeId: uid("ch_t"), amount: 500, currency: "aud", paidAt: old, livemode: false } });
    const disputed = await db.billingPayment.create({ data: { accountId: p.acc.id, stripeChargeId: uid("ch_t"), amount: 500, currency: "aud", paidAt: old, livemode: false, disputed: true } });
    const held = await db.billingPayment.create({ data: { accountId: q.acc.id, stripeChargeId: uid("ch_t"), amount: 500, currency: "aud", paidAt: old, livemode: false } });
    await placeLegalHold({ target: { accountId: q.acc.id }, reason: "litigation", actor: { type: "STAFF", id: "staff-legal-1" }, now: new Date() });
    const plan = await planRetentionCleanup("FINANCIAL_TRANSACTION", new Date(), { type: "SYSTEM", id: "retention" });
    expect(plan.candidateIds).toContain(ok.id);
    expect(plan.candidateIds).not.toContain(disputed.id);
    expect(plan.candidateIds).not.toContain(held.id);
    const res = await executeRetentionCleanup({ plan, confirmPlanHash: plan.planHash, actor: { type: "SYSTEM", id: "retention" }, now: new Date() });
    expect(res.outcome).toBe("REFUSED_FINANCIAL_PURGE_DISABLED");
    expect(await db.billingPayment.findUnique({ where: { id: ok.id } })).not.toBeNull();
  });
});

describe("gates and isolation", () => {
  it("purchasing gates and the account gates stay off; no refund, deletion or retention code calls Stripe or an email sender", () => {
    expect(Object.values(PAYMENT_GATES).every((v) => v === false)).toBe(true);
    expect(Object.values(ACCOUNT_GATES).every((v) => v === false)).toBe(true);
    for (const f of ["src/modules/billing/refunds.ts", "src/modules/account/deletion.ts", "src/modules/account/resolutions.ts", "src/modules/retention/cleanup.ts"]) {
      expect(readFileSync(f, "utf8"), f).not.toMatch(/@\/lib\/stripe|from "stripe"|refunds\.create|subscriptions\.(cancel|update)|delivery\/email|resend|sendEmail/);
    }
  });
  it("deletion errors are typed", () => { expect(new DeletionRejectedError("NOT_FOUND", "x")).toBeInstanceOf(Error); expect(SwitchRejectedError).toBeTruthy(); });
});
