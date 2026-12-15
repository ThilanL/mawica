import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { balances, reconcile, reserveCredits, type Tx } from "@/modules/wallet/engine";
import { ensureWallet } from "@/modules/wallet/wallet";
import { grantPremiumPasses, reconcilePasses } from "@/modules/wallet/passes";
import { resolveEntitlements } from "@/modules/wallet/resolver";
import { advanceLifecycle, applyBillingFact, type VerifiedBillingFact } from "@/modules/billing/lifecycle";
import { requestSubscriptionChange } from "@/modules/billing/switching";
import { applyRefundOutcome, approveRefund, openExceptionalRefund, reconcileRefunds, requestPassRefund, submitRefund, type RefundActor } from "@/modules/billing/refunds";
import { advanceDeletion, reapplyDeletionsFromRegistry, requestAccountDeletion, resumeDeletions, BILLING_ESCALATE_AFTER_MS, BILLING_PROCEED_AFTER_MS, ESCALATE_AFTER_ATTEMPTS, RETRY_BASE_MS } from "@/modules/account/deletion";
import { fileDeletionRegistry, RegistryUnavailableError, type DeletionRegistry } from "@/modules/account/registry";
import { readResolutionContact, ContactAccessDeniedError } from "@/modules/account/resolutions";
import { executeRetentionCleanup, planRetentionCleanup } from "@/modules/retention/cleanup";
import { createSchedule, confirmHeldSchedule, rescheduleSchedule } from "@/modules/scheduling/service";
import { DEFAULT_POLICY } from "@/modules/delivery/config";
import { claimDue, processClaim, runOnce } from "@/modules/delivery/queue";
import { readJson } from "@/modules/scheduling/http";
import { getRequestUser } from "@/modules/auth/session";
import { postgresMediaStore, type MediaStore } from "@/modules/media/store";
import { simulatedCancellationAdapter } from "@/modules/billing/provider-adapters";

// PG2C (D-A): money leaves only on an OWNER's submission; the library now requires the submitting actor.
const OWNER_SUBMIT = { type: "STAFF" as const, id: "owner-vitest", role: "OWNER" as const };

// Stripe Phase 3G cross-phase journeys (A–K) and regression tests for the security review findings (F1–F11).
// Controlled clocks, simulated verified facts, mocked media store, local file deletion registry. No Stripe, no external calls.
const T0 = new Date("2028-03-01T00:00:00.000Z");
const H = 3_600_000, DAY = 24 * H, MIN = 60_000;
const t = (ms: number) => new Date(T0.getTime() + ms);
const P1 = new Date("2028-04-01T00:00:00.000Z"), P2 = new Date("2028-05-01T00:00:00.000Z");
const at = (ms: number) => new Date(P1.getTime() + ms);
const run = <T,>(fn: (tx: Tx) => Promise<T>) => db.$transaction(fn, { timeout: 30000, maxWait: 30000 });
let n = 0;
const uid = (p: string) => `${p}${Date.now().toString(36)}${(++n).toString(36)}`;
const key = () => uid("key_").padEnd(16, "x");
const accounts: string[] = [], users: string[] = [];
const STAFF: RefundActor = { type: "STAFF", id: "staff-finance-9", role: "FINANCE" };
// PG2C (D-A): no automatic (SYSTEM) approvals; voluntary refunds are approved by finance or owner staff.
const FIN_APPROVER: RefundActor = { type: "STAFF", id: "staff-finance-approver", role: "FINANCE" };
const regDir = mkdtempSync(path.join(tmpdir(), "mawica-p3g-registry-"));
const registry = (name = "main"): DeletionRegistry => fileDeletionRegistry(path.join(regDir, `${name}.jsonl`));
const media: MediaStore = postgresMediaStore;

async function person(o: { verified?: boolean; at?: Date } = {}) {
  const id = crypto.randomUUID();
  const u = { id, email: `${id}@p3g.example.test`, emailVerified: o.verified ?? false };
  await db.user.create({ data: { id, name: "", email: u.email, emailVerified: u.emailVerified } });
  users.push(id);
  const acc = await run((tx) => ensureWallet(tx, u, o.at ?? T0));
  accounts.push(acc.id);
  const cust = await db.billingCustomer.create({ data: { accountId: acc.id, userId: id, stripeCustomerRef: uid("cus_t"), livemode: false } });
  return { u, acc, cust };
}
type P = Awaited<ReturnType<typeof person>>;
async function subscription(p: P, plan: "plus" | "unlimited" = "plus", interval: "MONTH" | "YEAR" = "MONTH") {
  const ref = uid("sub_t");
  const sub = await db.billingSubscription.create({ data: { accountId: p.acc.id, customerId: p.cust.id, stripeSubscriptionId: ref, stripePriceId: `price_t_${plan}`, catalogueCode: `${plan}_${interval === "MONTH" ? "month" : "year"}`, planKey: plan, interval, stripeStatus: "incomplete", entitlementState: "PENDING", livemode: false } });
  const base = { subscriptionRef: ref, accountId: p.acc.id };
  const f = {
    paid: (from: Date, to: Date, when: Date, reason: "CREATE" | "CYCLE" = "CYCLE", invoice = uid("in_t"), id = uid("evt_")): VerifiedBillingFact => ({ ...base, kind: "PAYMENT_SUCCEEDED", factId: id, invoiceRef: invoice, billingReason: reason, coveredFrom: from, coveredTo: to, occurredAt: when }),
    failed: (periodStart: Date, when: Date): VerifiedBillingFact => ({ ...base, kind: "PAYMENT_FAILED", factId: uid("evt_"), invoiceRef: uid("in_t"), billingReason: "CYCLE", periodStart, occurredAt: when }),
    status: (kind: "CANCELLATION_SCHEDULED" | "ACCESS_SUSPENDED" | "ACCESS_RESTORED", when: Date): VerifiedBillingFact => ({ ...base, kind, factId: uid("evt_"), occurredAt: when }),
    ended: (when: Date): VerifiedBillingFact => ({ ...base, kind: "SUBSCRIPTION_ENDED", reason: "BILLING_ENDED", factId: uid("evt_"), occurredAt: when }),
    settled: (changeRef: string, amountMinor: number, from: Date, to: Date, when: Date, id = uid("evt_")): VerifiedBillingFact => ({ ...base, kind: "CHANGE_SETTLED", factId: id, changeRef, invoiceRef: uid("in_t"), amountMinor, currency: "aud", coveredFrom: from, coveredTo: to, occurredAt: when }),
  };
  return { sub, f };
}
async function buyPass(p: P, when: Date) {
  const o = await db.billingOrder.create({ data: { accountId: p.acc.id, customerId: p.cust.id, kind: "PREMIUM_PASS", catalogueCode: "premium_card", amountTotal: 299, status: "PAID", idempotencyKey: uid("o"), requestHash: "h", livemode: false } });
  const [g] = await run((tx) => grantPremiumPasses(tx, { orderId: o.id, paidAt: when, actor: { type: "SYSTEM", id: "vitest" } }));
  return { passId: g.passId, orderId: o.id };
}
const reserve = async (p: P, now: Date, premium = false) => {
  const a = await db.creditAccount.findUniqueOrThrow({ where: { id: p.acc.id }, select: { id: true, planKey: true, periodAnchor: true } });
  return run((tx) => reserveCredits(tx, a, { key: key(), request: { n: ++n }, premium, now }));
};
const snap = (p: P, now: Date) => run((tx) => resolveEntitlements(tx, p.acc.id, now));
const card = { recipientName: "P3G", senderName: "Sam", musicTrackId: "snowlight-on-the-sleigh-path" as const, saveRecipient: false, channel: "LINK" as const };
async function sched(p: P, due: Date, o: { key?: string; now?: Date } = {}) {
  const iso = due.toISOString();
  return (await createSchedule({ ...card, templateKey: o.key ?? "snow-globe", message: `m${++n}`, schedule: { localDate: iso.slice(0, 10), localTime: iso.slice(11, 16), timeZone: "UTC" } } as never, p.u, { idempotencyKey: key(), now: o.now ?? t(DAY) })).schedule.id;
}
async function dispatch(now: Date, only?: string[]) {
  const claims = (await claimDue(uid("w-"), now, { limit: 200, leaseMs: 60_000 }));
  const mine = only ? claims.filter((c) => only.includes(c.deliveryId)) : claims;
  const out = await Promise.all(mine.map((c) => processClaim(c, { policy: { ...DEFAULT_POLICY, jitter: 0 }, clock: () => now })));
  for (const c of claims.filter((c) => !mine.includes(c))) await processClaim(c, { policy: { ...DEFAULT_POLICY, jitter: 0 }, clock: () => now }).catch(() => null);
  return out;
}
const row = (id: string) => db.scheduledDelivery.findUniqueOrThrow({ where: { id }, include: { reservation: true, card: true } });
const settle = (refundId: string, ref: string, amount: number, outcome: "SUCCEEDED" | "FAILED" = "SUCCEEDED", factId = uid("rf_"), when = t(20 * DAY)) =>
  applyRefundOutcome({ factId, refundId, providerRefundRef: ref, outcome, amountMinor: amount, currency: "aud", occurredAt: when }, when);
const del = (p: P, when: Date, deps: Parameters<typeof requestAccountDeletion>[1] = {}) =>
  requestAccountDeletion({ user: p.u, authenticatedAt: new Date(when.getTime() - MIN), requestKey: key(), confirmation: "DELETE", acknowledgeForfeiture: true, now: when }, { cancellation: simulatedCancellationAdapter, media, registry: registry(), ...deps });

afterAll(async () => {
  const drift = await run(async (tx) => (await Promise.all(accounts.map((a) => reconcile(tx, a)))).flat());
  const passDrift = await run(async (tx) => (await Promise.all(accounts.map((a) => reconcilePasses(tx, a)))).flat());
  expect(drift).toEqual([]);
  expect(passDrift).toEqual([]);
  expect((await run((tx) => reconcileRefunds(tx, t(40 * DAY)))).filter((d) => d.problem !== "STALE_AWAITING_PROVIDER")).toEqual([]);
  await db.scheduledDelivery.deleteMany({ where: { ownerId: { in: users } } }); // the delivery queue is global: leave nothing behind
  delete process.env.MAWICA_RESTORE_LOCK;
  await db.$disconnect();
});

describe("cross-phase journeys", () => {
  it("A: Free → Plus → renewal → cancellation (welcome once, Free usage deducted once, Free anniversary kept)", async () => {
    const p = await person({ verified: true, at: t(-5 * DAY) });
    for (let i = 0; i < 6; i++) await reserve(p, t(-DAY + i));
    expect((await db.creditGrant.count({ where: { accountId: p.acc.id, source: "WELCOME" } }))).toBe(1);
    const { sub, f } = await subscription(p);
    await applyBillingFact(f.paid(T0, P1, T0, "CREATE"), T0);
    expect(await snap(p, t(H))).toMatchObject({ membership: { plan: "plus", paid: true }, regular: { remaining: 44 }, premiumAllowance: { remaining: 5 }, welcome: { available: 1 } });
    for (let i = 0; i < 3; i++) await reserve(p, t(2 * DAY), true);
    await applyBillingFact(f.paid(P1, P2, P1), at(MIN));
    expect((await snap(p, at(H))).regular.remaining).toBe(50); // fresh period, deducted once only
    await applyBillingFact(f.status("CANCELLATION_SCHEDULED", at(2 * DAY)), at(2 * DAY));
    expect((await snap(p, at(3 * DAY))).membership.plan).toBe("plus"); // benefits until paid coverage ends
    await advanceLifecycle(sub.id, new Date(P2.getTime() + MIN));
    const s = await snap(p, new Date(P2.getTime() + H));
    expect(s.membership).toMatchObject({ plan: "free", paid: false });
    expect(s.period.anchor).toBe(t(-5 * DAY).toISOString()); // original Free anniversary (wallet opened 5 days before T0)
    expect(await db.creditGrant.count({ where: { accountId: p.acc.id, source: "WELCOME" } })).toBe(1); // never regranted
  });
  it("B: purchased pass held by a scheduled card survives pause and recovery and is redeemed exactly once", async () => {
    const p = await person();
    const { f } = await subscription(p);
    await applyBillingFact(f.paid(T0, P1, T0, "CREATE"), T0);
    for (let i = 0; i < 5; i++) await reserve(p, t(DAY), true); // premium allowance used up
    const { passId } = await buyPass(p, t(DAY));
    const id = await sched(p, t(10 * DAY), { key: "lumis-wish" });
    expect((await db.premiumPass.findUniqueOrThrow({ where: { id: passId } })).status).toBe("HELD");
    await applyBillingFact(f.status("ACCESS_SUSPENDED", t(5 * DAY)), t(5 * DAY));
    expect(await dispatch(t(10 * DAY), [id])).toEqual([]);
    expect((await row(id)).status).toBe("PAUSED");
    await applyBillingFact(f.status("ACCESS_RESTORED", t(9 * DAY)), t(9 * DAY));
    expect(await dispatch(t(10 * DAY), [id])).toEqual(["PUBLISHED"]);
    expect(await dispatch(t(10 * DAY + MIN), [id])).toEqual([]);
    expect((await db.premiumPass.findUniqueOrThrow({ where: { id: passId } })).status).toBe("REDEEMED");
    expect(await db.premiumPassEvent.count({ where: { passId, kind: "REDEEMED" } })).toBe(1);
  });
  it("C: renewal failure → grace → exactly 72 h → Free with schedules paused (no sweep) → verified recovery", async () => {
    const p = await person();
    const { f } = await subscription(p);
    await applyBillingFact(f.paid(T0, P1, T0, "CREATE"), T0);
    for (let i = 0; i < 3; i++) await reserve(p, t(DAY));
    const later = await sched(p, at(100 * H), { now: t(DAY) });
    await applyBillingFact(f.failed(P1, P1), P1);
    expect((await snap(p, at(72 * H - 1))).membership.paid).toBe(true);
    expect((await snap(p, at(72 * H))).membership).toMatchObject({ paid: false, plan: "free" });
    await applyBillingFact(f.paid(P1, P2, at(80 * H)), at(80 * H)); // verified current coverage
    expect((await snap(p, at(81 * H))).membership.paid).toBe(true);
    expect(await dispatch(at(100 * H), [later])).toEqual(["PUBLISHED"]);
  });
  it("D: missing renewal outcome → Free access, paid benefits off, schedules paused → delayed renewal reconciles", async () => {
    const p = await person();
    const { f } = await subscription(p);
    await applyBillingFact(f.paid(T0, P1, T0, "CREATE"), T0);
    const id = await sched(p, at(2 * H), { now: t(2 * DAY) });
    const s = await snap(p, at(H));
    expect(s).toMatchObject({ membership: { paid: false }, regular: { remaining: 10 }, lifecycle: { state: "RENEWAL_UNVERIFIED" } });
    expect(await dispatch(at(2 * H), [id])).toEqual(["PAUSED"]);
    await applyBillingFact(f.paid(P1, P2, P1), at(90 * MIN)); // delayed verified renewal: card time still ahead → resumes
    expect((await row(id)).status).toBe("SCHEDULED");
    expect(await dispatch(at(2 * H), [id])).toEqual(["PUBLISHED"]);
  });
  it("E: monthly → annual (usage kept, anchor reset audited, duplicate settlement ignored) → annual → monthly scheduled", async () => {
    const p = await person();
    const { sub, f } = await subscription(p);
    await applyBillingFact(f.paid(T0, P1, T0, "CREATE"), T0);
    for (let i = 0; i < 4; i++) await reserve(p, t(DAY));
    const start = t(10 * DAY), end = new Date("2029-03-11T00:00:00.000Z");
    const ch = await requestSubscriptionChange({ accountId: p.acc.id, subscriptionId: sub.id, target: { plan: "plus", interval: "YEAR" }, requestKey: uid("req_"), now: start });
    const fact = f.settled(ch.id, 5000, start, end, start);
    expect((await applyBillingFact(fact, start)).outcome).toBe("APPLIED");
    expect((await applyBillingFact(fact, start)).outcome).toBe("DUPLICATE");
    expect((await applyBillingFact(f.settled(ch.id, 5000, start, end, start), start)).outcome).toBe("STALE"); // a second, different settlement
    expect((await snap(p, new Date(start.getTime() + H))).regular.remaining).toBe(46);
    expect((await db.billingSubscription.findUniqueOrThrow({ where: { id: sub.id } })).billingAnchor).toEqual(start);
    const back = await requestSubscriptionChange({ accountId: p.acc.id, subscriptionId: sub.id, target: { plan: "plus", interval: "MONTH" }, requestKey: uid("req_"), now: t(20 * DAY) });
    expect(back).toMatchObject({ status: "SCHEDULED", effectiveAt: end.toISOString() });
  });
  it("F: Unlimited usage is auditable without credits; a scheduled card is revalidated after the downgrade", async () => {
    const p = await person();
    const { sub, f } = await subscription(p, "unlimited");
    await applyBillingFact(f.paid(T0, P1, T0, "CREATE"), T0);
    const before = await db.ledgerEntry.count({ where: { accountId: p.acc.id } });
    await reserve(p, t(DAY)); await reserve(p, t(DAY), true);
    expect(await db.ledgerEntry.count({ where: { accountId: p.acc.id } })).toBe(before); // no wallet quota consumed
    expect(await db.creditReservation.count({ where: { accountId: p.acc.id, unlimited: true } })).toBe(2);
    const id = await sched(p, at(2 * H), { now: t(10 * DAY) });
    await requestSubscriptionChange({ accountId: p.acc.id, subscriptionId: sub.id, target: { plan: "plus" }, requestKey: uid("req_"), now: t(11 * DAY) });
    await applyBillingFact(f.paid(P1, P2, P1), at(MIN));
    expect(await dispatch(at(2 * H), [id])).toEqual(["PUBLISHED"]);
    expect(await row(id)).toMatchObject({ reservation: { unlimited: false, status: "COMMITTED" } });
  });
  it("G: partial and cumulative refunds never exceed the payment, including concurrently; statutory and duplicate settlement", async () => {
    const p = await person();
    const pay = await db.billingPayment.create({ data: { accountId: p.acc.id, stripeChargeId: uid("ch_t"), amount: 1000, currency: "aud", paidAt: T0, livemode: false } });
    const open = (amount: number) => openExceptionalRefund({ accountId: p.acc.id, requestKey: key(), now: t(DAY), actor: STAFF, basis: "DEFECTIVE_SERVICE", amountMinor: amount, reason: "partial", target: { kind: "PAYMENT", paymentId: pay.id } });
    await open(300); await open(300);
    const rs = await Promise.allSettled([open(300), open(300), open(300)]); // only 400 left: exactly one of these fits
    expect(rs.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    await expect(open(101)).rejects.toThrow();
    await open(100);
    const refunds = await db.refundRequest.findMany({ where: { paymentId: pay.id } });
    expect(refunds.reduce((a, r) => a + r.amountMinor, 0)).toBe(1000);
    const one = refunds[0];
    await approveRefund({ refundId: one.id, actor: STAFF, now: t(DAY), reason: "partial", evidenceRef: "case-1" });
    const s = await submitRefund({ actor: OWNER_SUBMIT, refundId: one.id, now: t(DAY) });
    const fact = uid("rf_");
    const out = await Promise.all(Array.from({ length: 6 }, () => settle(one.id, s.providerRefundRef!, one.amountMinor, "SUCCEEDED", fact)));
    expect(out.filter((o) => o.outcome === "APPLIED")).toHaveLength(1);
    expect((await db.billingPayment.findUniqueOrThrow({ where: { id: pay.id } })).amountRefunded).toBe(one.amountMinor);
  });
  it("H: deletion with subscription, passes, held reservation, schedule and an unresolved refund", async () => {
    const p = await person();
    const { sub, f } = await subscription(p);
    await applyBillingFact(f.paid(T0, P1, T0, "CREATE"), T0);
    for (let i = 0; i < 5; i++) await reserve(p, t(DAY), true);
    const held = await buyPass(p, t(DAY)); const refunding = await buyPass(p, t(DAY));
    const id = await sched(p, t(20 * DAY), { key: "lumis-wish" }); // holds one of the two passes
    const st = async (x: string) => (await db.premiumPass.findUniqueOrThrow({ where: { id: x } })).status;
    if ((await st(held.passId)) !== "HELD") [held.passId, refunding.passId] = [refunding.passId, held.passId];
    expect(await st(held.passId)).toBe("HELD");
    const r = await requestPassRefund({ accountId: p.acc.id, passId: refunding.passId, requestKey: key(), now: t(2 * DAY), actor: { type: "CUSTOMER", id: p.u.id } });
    const ledgerBefore = await db.ledgerEntry.count({ where: { accountId: p.acc.id } });
    const d = await del(p, t(3 * DAY));
    expect(d.status).toBe("BILLING_CANCELLATION_PENDING");
    expect((await row(id)).status).toBe("CANCELLED");
    expect((await db.premiumPass.findUniqueOrThrow({ where: { id: held.passId } })).status).toBe("FORFEITED"); // released, then given up
    expect((await db.premiumPass.findUniqueOrThrow({ where: { id: refunding.passId } })).status).toBe("AVAILABLE"); // open refund continues
    await applyBillingFact(f.status("CANCELLATION_SCHEDULED", t(4 * DAY)), t(4 * DAY));
    await resumeDeletions(t(4 * DAY), { cancellation: simulatedCancellationAdapter, media, registry: registry() });
    expect(await db.user.findUnique({ where: { id: p.u.id } })).toBeNull();
    expect(await db.ledgerEntry.count({ where: { accountId: p.acc.id } })).toBeGreaterThan(ledgerBefore);
    expect(await db.billingSubscription.findUnique({ where: { id: sub.id } })).not.toBeNull();
    expect(await db.financialResolution.findFirstOrThrow({ where: { refundId: r.id } })).toMatchObject({ kind: "REFUND_OPEN_AT_CLOSURE", status: "OPEN" });
    expect((await db.accountDeletion.findFirstOrThrow({ where: { accountId: p.acc.id } })).registeredAt).not.toBeNull();
  });
  it("I: delayed payment, renewal, recovery, change and refund facts after deletion never reactivate anything", async () => {
    const p = await person();
    const { sub, f } = await subscription(p);
    await applyBillingFact(f.paid(T0, P1, T0, "CREATE"), T0);
    const { passId } = await buyPass(p, t(DAY));
    const r = await requestPassRefund({ accountId: p.acc.id, passId, requestKey: key(), now: t(DAY), actor: { type: "CUSTOMER", id: p.u.id } });
    await approveRefund({ refundId: r.id, actor: FIN_APPROVER, now: t(DAY) });
    const s = await submitRefund({ actor: OWNER_SUBMIT, refundId: r.id, now: t(DAY) });
    await del(p, t(2 * DAY));
    await applyBillingFact(f.ended(t(2 * DAY + H)), t(2 * DAY + H));
    await resumeDeletions(t(2 * DAY + H), { cancellation: simulatedCancellationAdapter, media, registry: registry() });
    const grantsBefore = await db.creditGrant.count({ where: { accountId: p.acc.id } });
    expect((await applyBillingFact(f.paid(P1, P2, P1), P1)).outcome).toBe("STALE");
    expect((await applyBillingFact(f.status("ACCESS_RESTORED", P1), P1)).outcome).toBe("STALE");
    await settle(r.id, s.providerRefundRef!, 299, "FAILED");
    expect(await db.creditGrant.count({ where: { accountId: p.acc.id } })).toBe(grantsBefore);
    expect((await db.premiumPass.findUniqueOrThrow({ where: { id: passId } })).status).toBe("FORFEITED");
    expect(await db.billingSubscription.findUniqueOrThrow({ where: { id: sub.id } })).toMatchObject({ entitlementState: "ENDED" });
    expect((await db.creditAccount.findUniqueOrThrow({ where: { id: p.acc.id } })).closedAt).not.toBeNull();
    await expect(reserve(p, P1)).rejects.toThrow();
    expect(await db.financialResolution.count({ where: { accountId: p.acc.id, status: "OPEN" } })).toBeGreaterThanOrEqual(1);
  });
  it("J: restore of a snapshot taken before a deletion — independent registry, lock, fail-safe, reapply, reconcile", async () => {
    const p = await person();
    const { sub, f } = await subscription(p);
    await applyBillingFact(f.paid(T0, P1, T0, "CREATE"), T0);
    const id = await sched(p, t(5 * DAY));
    await db.session.create({ data: { userId: p.u.id, token: uid("tok_"), expiresAt: t(30 * DAY) } });
    // The "restored" database holds this account as it was BEFORE its deletion: only the external registry knows it was deleted.
    const reg = registry(`restore-${uid("r")}`);
    const reference = `MWC-${crypto.randomUUID().replace(/[^0-9a-f]/g, "").slice(0, 4).toUpperCase()}-${crypto.randomUUID().replace(/[^0-9a-f]/g, "").slice(0, 4).toUpperCase()}`;
    await reg.record({ userId: p.u.id, accountId: p.acc.id, reference, stage: "COMPLETED", at: t(4 * DAY).toISOString() });
    process.env.MAWICA_RESTORE_LOCK = "1";
    try {
      expect(await getRequestUser(new Request("http://t/x", { headers: { cookie: "mawica.session_token=any" } }))).toBeNull(); // restored sessions invalid
      expect(await claimDue("w-restore", t(5 * DAY), { limit: 50, leaseMs: 60_000 })).toEqual([]); // nothing dispatched
      expect((await runOnce({ policy: DEFAULT_POLICY, clock: () => t(5 * DAY), workerId: "w-restore" })).claimed).toBe(0);
      const broken = path.join(regDir, `broken-${n}.jsonl`);
      writeFileSync(broken, "{not json\n");
      await expect(reapplyDeletionsFromRegistry(fileDeletionRegistry(broken), t(6 * DAY), { cancellation: simulatedCancellationAdapter, media })).rejects.toBeInstanceOf(RegistryUnavailableError);
      expect(await db.user.findUnique({ where: { id: p.u.id } })).not.toBeNull(); // fail-safe: nothing changed
      const out = await reapplyDeletionsFromRegistry(reg, t(6 * DAY), { cancellation: simulatedCancellationAdapter, media });
      expect(out.reapplied).toBe(1);
      expect(out.subscriptionsToReconcile).toContain(sub.id); // provider state to reconcile before billing resumes
    } finally { delete process.env.MAWICA_RESTORE_LOCK; }
    expect(await db.user.findUnique({ where: { id: p.u.id } })).toBeNull();
    expect(await db.session.count({ where: { userId: p.u.id } })).toBe(0);
    expect((await db.creditAccount.findUniqueOrThrow({ where: { id: p.acc.id } })).closedAt).not.toBeNull();
    expect(await db.accountDeletion.findFirstOrThrow({ where: { accountId: p.acc.id } })).toMatchObject({ status: "COMPLETED", reference });
    expect(await db.scheduledDelivery.findUnique({ where: { id } })).toBeNull(); // cancelled then removed with the user row
    expect(await db.billingSubscription.findUnique({ where: { id: sub.id } })).not.toBeNull(); // financial records kept
    expect((await reapplyDeletionsFromRegistry(reg, t(7 * DAY), { cancellation: simulatedCancellationAdapter, media })).reapplied).toBe(0); // idempotent
  });
  it("K: refunds, redemptions, switching, delivery, recovery and deletion racing on one account stay consistent", async () => {
    for (let round = 0; round < 3; round++) {
      const p = await person();
      const { sub, f } = await subscription(p);
      await applyBillingFact(f.paid(T0, P1, T0, "CREATE"), T0);
      for (let i = 0; i < 5; i++) await reserve(p, t(DAY), true);
      const { passId } = await buyPass(p, t(DAY));
      const r = await requestPassRefund({ accountId: p.acc.id, passId, requestKey: key(), now: t(DAY), actor: { type: "CUSTOMER", id: p.u.id } });
      const id = await sched(p, t(3 * DAY));
      await applyBillingFact(f.status("ACCESS_SUSPENDED", t(2 * DAY)), t(2 * DAY));
      await Promise.allSettled([
        approveRefund({ refundId: r.id, actor: FIN_APPROVER, now: t(3 * DAY) }),
        reserve(p, t(3 * DAY), true),
        requestSubscriptionChange({ accountId: p.acc.id, subscriptionId: sub.id, target: { plan: "unlimited" }, requestKey: uid("req_"), now: t(3 * DAY) }),
        applyBillingFact(f.status("ACCESS_RESTORED", t(3 * DAY)), t(3 * DAY)),
        dispatch(t(3 * DAY), [id]),
        round === 2 ? del(p, t(3 * DAY)) : Promise.resolve(null),
      ]);
      expect(await run((tx) => reconcile(tx, p.acc.id))).toEqual([]);
      expect(await run((tx) => reconcilePasses(tx, p.acc.id))).toEqual([]);
      expect((await run((tx) => reconcileRefunds(tx, t(3 * DAY), p.acc.id)))).toEqual([]);
      const pass = await db.premiumPass.findUniqueOrThrow({ where: { id: passId } });
      expect(["AVAILABLE", "HELD", "REFUND_PENDING", "REDEEMED", "FORFEITED"]).toContain(pass.status);
    }
  });
});

describe("security review regressions (F1–F11)", () => {
  it("F1: a pass refund plus a payment refund on the same order cannot exceed what was paid", async () => {
    const p = await person();
    const { passId, orderId } = await buyPass(p, T0);
    const pay = await db.billingPayment.create({ data: { accountId: p.acc.id, orderId, stripeChargeId: uid("ch_t"), amount: 299, currency: "aud", paidAt: T0, livemode: false } });
    const r = await requestPassRefund({ accountId: p.acc.id, passId, requestKey: key(), now: t(DAY), actor: { type: "CUSTOMER", id: p.u.id } });
    await expect(openExceptionalRefund({ accountId: p.acc.id, requestKey: key(), now: t(DAY), actor: STAFF, basis: "DUPLICATE_PAYMENT", amountMinor: 299, reason: "dup", target: { kind: "PAYMENT", paymentId: pay.id } })).rejects.toThrow();
    await approveRefund({ refundId: r.id, actor: FIN_APPROVER, now: t(DAY) });
    const s = await submitRefund({ actor: OWNER_SUBMIT, refundId: r.id, now: t(DAY) });
    await settle(r.id, s.providerRefundRef!, 299);
    expect((await db.billingPayment.findUniqueOrThrow({ where: { id: pay.id } })).amountRefunded).toBe(299); // mirrored onto the payment
  });
  it("F2: a used pass cannot be statutorily refunded twice", async () => {
    const p = await person();
    const { passId } = await buyPass(p, T0);
    const used = await reserve(p, t(DAY), true); // uses the pass (no premium allowance on Free unverified)
    const { settleReservation } = await import("@/modules/wallet/engine");
    await run((tx) => settleReservation(tx, p.acc.id, used.reservationId, "COMMIT", { now: t(DAY) }));
    expect((await db.premiumPass.findUniqueOrThrow({ where: { id: passId } })).status).toBe("REDEEMED");
    const one = await openExceptionalRefund({ accountId: p.acc.id, requestKey: key(), now: t(DAY), actor: STAFF, basis: "STATUTORY", amountMinor: 299, reason: "x", target: { kind: "PASS", passId } });
    await approveRefund({ refundId: one.id, actor: STAFF, now: t(DAY), reason: "ACL", evidenceRef: "c1" });
    const s = await submitRefund({ actor: OWNER_SUBMIT, refundId: one.id, now: t(DAY) });
    await settle(one.id, s.providerRefundRef!, 299);
    await expect(openExceptionalRefund({ accountId: p.acc.id, requestKey: key(), now: t(2 * DAY), actor: STAFF, basis: "STATUTORY", amountMinor: 299, reason: "again", target: { kind: "PASS", passId } })).rejects.toThrow();
  });
  it("F3: refunding an older payment cannot end newer coverage; ending coverage requests cancellation; later money is recorded", async () => {
    const p = await person();
    const old = uid("in_old");
    const { sub, f } = await subscription(p);
    await applyBillingFact(f.paid(T0, P1, T0, "CREATE", old), T0);
    const oldPay = await db.billingPayment.create({ data: { accountId: p.acc.id, subscriptionId: sub.id, stripeChargeId: uid("ch_t"), stripeInvoiceId: old, amount: 1000, currency: "aud", paidAt: T0, livemode: false } });
    const cur = uid("in_cur");
    await applyBillingFact(f.paid(P1, P2, P1, "CYCLE", cur), at(MIN));
    const curPay = await db.billingPayment.create({ data: { accountId: p.acc.id, subscriptionId: sub.id, stripeChargeId: uid("ch_t"), stripeInvoiceId: cur, amount: 1000, currency: "aud", paidAt: P1, livemode: false } });
    const r1 = await openExceptionalRefund({ accountId: p.acc.id, requestKey: key(), now: at(DAY), actor: STAFF, basis: "STATUTORY", amountMinor: 1000, reason: "x", target: { kind: "SUBSCRIPTION_PAYMENT", paymentId: oldPay.id } });
    await expect(approveRefund({ refundId: r1.id, actor: STAFF, now: at(DAY), reason: "ACL", evidenceRef: "c", entitlementDecision: "END_COVERAGE_NOW" })).rejects.toBeInstanceOf(Error);
    const calls: string[] = [];
    const r2 = await openExceptionalRefund({ accountId: p.acc.id, requestKey: key(), now: at(DAY), actor: STAFF, basis: "STATUTORY", amountMinor: 1000, reason: "x", target: { kind: "SUBSCRIPTION_PAYMENT", paymentId: curPay.id } });
    await approveRefund({ refundId: r2.id, actor: STAFF, now: at(DAY), reason: "ACL", evidenceRef: "c", entitlementDecision: "END_COVERAGE_NOW" });
    const s2 = await submitRefund({ actor: OWNER_SUBMIT, refundId: r2.id, now: at(DAY) });
    await settle(r2.id, s2.providerRefundRef!, 1000, "SUCCEEDED", uid("rf_"), at(2 * DAY));
    expect(await db.billingSubscription.findUniqueOrThrow({ where: { id: sub.id } })).toMatchObject({ entitlementState: "ENDED", endedReason: "REFUNDED" });
    expect(await db.auditLog.count({ where: { action: "billing.cancellation_requested", meta: { path: ["subscriptionId"], equals: sub.id } } })).toBe(1);
    expect((await applyBillingFact(f.paid(P2, new Date("2028-06-01T00:00:00Z"), P2), P2)).outcome).toBe("STALE");
    expect(await db.financialResolution.count({ where: { accountId: p.acc.id, kind: "PAYMENT_AFTER_SUBSCRIPTION_END", status: "OPEN" } })).toBe(1);
    expect(calls).toEqual([]);
  });
  it("F4/F5: the contact deadline is enforceable; execution is bound to the stored dry run", async () => {
    const p = await person();
    const { f } = await subscription(p);
    await applyBillingFact(f.paid(T0, P1, T0, "CREATE"), T0);
    await applyBillingFact(f.failed(P1, P1), at(H)); // arrears → contact kept while open
    await del(p, at(2 * H));
    await applyBillingFact(f.ended(at(3 * H)), at(3 * H));
    await resumeDeletions(at(3 * H), { cancellation: simulatedCancellationAdapter, media, registry: registry() });
    const r = await db.financialResolution.findFirstOrThrow({ where: { accountId: p.acc.id, kind: "ARREARS_AT_CLOSURE" } });
    expect(r.contactEmail).toBe(p.u.email);
    const later = new Date(r.contactRetainUntil!.getTime() + MIN);
    const actor = { type: "SYSTEM" as const, id: "retention" };
    const plan = await planRetentionCleanup("RESOLUTION_CONTACT", later, actor);
    expect(plan.candidateIds).toContain(r.id);
    const forged = { ...plan, cutoff: new Date(later.getTime() + 365 * DAY) };
    expect((await executeRetentionCleanup({ plan: forged, confirmPlanHash: plan.planHash, actor, now: later })).outcome).toBe("DELETED"); // cutoff comes from the stored run, not the caller
    expect((await executeRetentionCleanup({ plan: { ...plan, runId: crypto.randomUUID() }, confirmPlanHash: plan.planHash, actor, now: later })).outcome).toBe("REFUSED_PLAN_MISMATCH");
    expect((await executeRetentionCleanup({ plan, confirmPlanHash: plan.planHash, actor, now: new Date(later.getTime() + 2 * DAY) })).outcome).toBe("REFUSED_PLAN_MISMATCH"); // stale plan
    expect(await db.financialResolution.findUniqueOrThrow({ where: { id: r.id } })).toMatchObject({ status: "OPEN", contactEmail: null }); // matter stays, contact gone
  });
  it("F6: a customer confirming a held card while the account is being deleted cannot deadlock", async () => {
    for (let i = 0; i < 3; i++) {
      const p = await person();
      const { f } = await subscription(p);
      await applyBillingFact(f.paid(T0, P1, T0, "CREATE"), T0);
      const id = await sched(p, t(10 * DAY));
      await applyBillingFact(f.status("ACCESS_SUSPENDED", t(5 * DAY)), t(5 * DAY));
      await applyBillingFact(f.status("ACCESS_RESTORED", t(12 * DAY)), t(12 * DAY));
      const v = (await row(id)).version;
      const out = await Promise.allSettled([confirmHeldSchedule(p.u, id, { version: v }, t(13 * DAY)), del(p, t(13 * DAY))]);
      expect(out.map((o) => (o.status === "rejected" ? String((o.reason as Error).message) : "ok")).join("|")).not.toMatch(/deadlock/i);
      expect((await db.creditAccount.findUniqueOrThrow({ where: { id: p.acc.id } })).closedAt).not.toBeNull();
    }
  });
  it("F7: confirmation revokes sessions and closes the wallet atomically, even if the registry is unavailable; retries back off and escalate", async () => {
    const p = await person();
    await db.session.create({ data: { userId: p.u.id, token: uid("tok_"), expiresAt: t(30 * DAY) } });
    const d = await requestAccountDeletion({ user: p.u, authenticatedAt: t(DAY), requestKey: key(), confirmation: "DELETE", acknowledgeForfeiture: true, now: t(DAY) }, { cancellation: simulatedCancellationAdapter, media, registry: null });
    expect(d.status).toBe("RETRY_REQUIRED");
    expect(await db.session.count({ where: { userId: p.u.id } })).toBe(0);
    expect((await db.creditAccount.findUniqueOrThrow({ where: { id: p.acc.id } })).closedAt).not.toBeNull();
    const row1 = await db.accountDeletion.findFirstOrThrow({ where: { accountId: p.acc.id } });
    expect(row1).toMatchObject({ resumeAt: "IDENTITY_CONFIRMED", attempts: 1, escalationReason: "DELETION_REGISTRY_UNAVAILABLE" });
    expect(row1.nextAttemptAt).toEqual(new Date(t(DAY).getTime() + RETRY_BASE_MS));
    await resumeDeletions(new Date(t(DAY).getTime() + RETRY_BASE_MS - 1), { cancellation: simulatedCancellationAdapter, media, registry: null });
    expect(await db.accountDeletion.findUniqueOrThrow({ where: { id: row1.id } })).toMatchObject({ status: "RETRY_REQUIRED", attempts: 1 }); // backoff respected: not retried early
    expect(await advanceDeletion(row1.id, t(2 * DAY), { cancellation: simulatedCancellationAdapter, media, registry: registry() })).toBe("COMPLETED");
    expect(ESCALATE_AFTER_ATTEMPTS).toBeGreaterThan(1);
  });
  it("F7 (billing): an unconfirmed provider cancellation escalates, then data is removed while the matter stays open and is never marked confirmed", async () => {
    const p = await person();
    const { sub, f } = await subscription(p);
    await applyBillingFact(f.paid(T0, P1, T0, "CREATE"), T0);
    const d = await del(p, t(DAY));
    expect(d.status).toBe("BILLING_CANCELLATION_PENDING");
    const id = (await db.accountDeletion.findFirstOrThrow({ where: { accountId: p.acc.id } })).id;
    await advanceDeletion(id, new Date(t(DAY).getTime() + BILLING_ESCALATE_AFTER_MS + MIN), { cancellation: simulatedCancellationAdapter, media, registry: registry() });
    expect(await db.accountDeletion.findUniqueOrThrow({ where: { id } })).toMatchObject({ status: "BILLING_CANCELLATION_PENDING", escalationReason: "BILLING_CANCELLATION_UNCONFIRMED" });
    expect(await db.user.findUnique({ where: { id: p.u.id } })).not.toBeNull();
    expect(await advanceDeletion(id, new Date(t(DAY).getTime() + BILLING_PROCEED_AFTER_MS + MIN), { cancellation: simulatedCancellationAdapter, media, registry: registry() })).toBe("COMPLETED");
    const done = await db.accountDeletion.findUniqueOrThrow({ where: { id } });
    expect(done.billingConfirmedAt).toBeNull();
    expect(done.billingUnconfirmedAt).not.toBeNull();
    expect(await db.user.findUnique({ where: { id: p.u.id } })).toBeNull();
    const open = await db.financialResolution.findFirstOrThrow({ where: { subscriptionId: sub.id, kind: "CANCELLATION_UNCONFIRMED" } });
    expect(open).toMatchObject({ status: "OPEN", contactEmail: p.u.email });
    await applyBillingFact(f.status("CANCELLATION_SCHEDULED", t(40 * DAY)), t(40 * DAY)); // finally confirmed
    expect(await db.financialResolution.findUniqueOrThrow({ where: { id: open.id } })).toMatchObject({ status: "RESOLVED", contactEmail: null });
    await expect(readResolutionContact(db, { resolutionId: open.id, actor: { type: "CUSTOMER", id: "x" }, purpose: "x" })).rejects.toBeInstanceOf(ContactAccessDeniedError);
    expect((await readResolutionContact(db, { resolutionId: open.id, actor: { type: "STAFF", id: "fin-1", role: "FINANCE" }, purpose: "refund follow-up" })).email).toBeNull();
    expect(await db.auditLog.count({ where: { action: "finance.resolution_contact_read" } })).toBeGreaterThanOrEqual(1);
  });
  it("F8: the forfeiture acknowledgement is checked against the passes at confirmation time", async () => {
    const p = await person();
    const { passId } = await buyPass(p, T0);
    const r = await requestPassRefund({ accountId: p.acc.id, passId, requestKey: key(), now: t(DAY), actor: { type: "CUSTOMER", id: p.u.id } });
    // The customer saw "no passes to give up" (refund in progress), then the refund was withdrawn before confirming.
    const { cancelRefund } = await import("@/modules/billing/refunds");
    await cancelRefund({ refundId: r.id, actor: { type: "CUSTOMER", id: p.u.id }, accountId: p.acc.id, now: t(DAY) });
    await expect(requestAccountDeletion({ user: p.u, authenticatedAt: t(DAY), requestKey: key(), confirmation: "DELETE", acknowledgeForfeiture: false, now: t(DAY) }, { cancellation: simulatedCancellationAdapter, media, registry: registry() })).rejects.toMatchObject({ code: "FORFEITURE_NOT_ACKNOWLEDGED" });
    expect((await db.premiumPass.findUniqueOrThrow({ where: { id: passId } })).status).toBe("AVAILABLE");
    expect((await db.creditAccount.findUniqueOrThrow({ where: { id: p.acc.id } })).closedAt).toBeNull();
  });
  it("F9: a reused staff request key for a different refund is refused", async () => {
    const p = await person();
    const pay = await db.billingPayment.create({ data: { accountId: p.acc.id, stripeChargeId: uid("ch_t"), amount: 1000, currency: "aud", paidAt: T0, livemode: false } });
    const k = key();
    await openExceptionalRefund({ accountId: p.acc.id, requestKey: k, now: t(DAY), actor: STAFF, basis: "DEFECTIVE_SERVICE", amountMinor: 100, reason: "a", target: { kind: "PAYMENT", paymentId: pay.id } });
    await expect(openExceptionalRefund({ accountId: p.acc.id, requestKey: k, now: t(DAY), actor: STAFF, basis: "DEFECTIVE_SERVICE", amountMinor: 200, reason: "b", target: { kind: "PAYMENT", paymentId: pay.id } })).rejects.toMatchObject({ code: "KEY_REUSED" });
  });
  it("F10: deleting one account never removes another person's sign-in code", async () => {
    const p = await person();
    const longer = `x${p.u.email}`;
    await db.verification.create({ data: { identifier: `sign-in-otp-${longer}`, value: "h:0", expiresAt: t(DAY) } });
    await db.verification.create({ data: { identifier: `sign-in-otp-${p.u.email}`, value: "h:0", expiresAt: t(DAY) } });
    await del(p, t(DAY));
    expect(await db.verification.count({ where: { identifier: `sign-in-otp-${longer}` } })).toBe(1);
    expect(await db.verification.count({ where: { identifier: `sign-in-otp-${p.u.email}` } })).toBe(0);
    await db.verification.deleteMany({ where: { identifier: `sign-in-otp-${longer}` } });
  });
  it("F11: request bodies are capped while streaming (no full read first)", async () => {
    const big = "x".repeat(2000);
    const stream = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(`{"a":"${big}"}`)); c.close(); } });
    const r = await readJson(new Request("http://t/x", { method: "POST", headers: { "content-type": "application/json" }, body: stream, duplex: "half" } as RequestInit), 512);
    expect("response" in r && r.response.status).toBe(413);
    const ok = await readJson(new Request("http://t/x", { method: "POST", headers: { "content-type": "application/json" }, body: '{"a":1}' }), 512);
    expect("body" in ok && ok.body).toEqual({ a: 1 });
  });
  it("deletion resolves every outstanding hold: no credit or pass stays reserved on a closed wallet", async () => {
    const p = await person();
    const { passId } = await buyPass(p, T0);
    await reserve(p, t(DAY)); // a held credit with no schedule or card
    await reserve(p, t(DAY), true); // holds the pass (Free unverified: no premium allowance)
    expect((await db.premiumPass.findUniqueOrThrow({ where: { id: passId } })).status).toBe("HELD");
    await del(p, t(2 * DAY));
    expect(await db.creditReservation.count({ where: { accountId: p.acc.id, status: "HELD" } })).toBe(0);
    expect((await db.premiumPass.findUniqueOrThrow({ where: { id: passId } })).status).toBe("FORFEITED"); // released, then given up (informed)
  });
  it("identifiers are never reused: re-registering with the same email starts a new wallet with no link to the old records", async () => {
    const p = await person({ verified: true });
    const { passId } = await buyPass(p, T0);
    await del(p, t(DAY));
    const again = { id: crypto.randomUUID(), email: p.u.email, emailVerified: true };
    await db.user.create({ data: { id: again.id, name: "", email: again.email, emailVerified: true } });
    users.push(again.id);
    const acc2 = await run((tx) => ensureWallet(tx, again, t(2 * DAY)));
    accounts.push(acc2.id);
    expect(acc2.id).not.toBe(p.acc.id);
    expect(await db.creditGrant.count({ where: { accountId: acc2.id, source: "WELCOME" } })).toBe(0); // welcome gift never again
    expect((await db.premiumPass.findUniqueOrThrow({ where: { id: passId } })).accountId).toBe(p.acc.id);
    expect((await db.creditAccount.findUniqueOrThrow({ where: { id: p.acc.id } })).userId).toBeNull();
    expect((await balances(db as unknown as Tx, acc2.id, t(2 * DAY))).premium).toBe(0);
  });
});

describe("restore lock and reschedule", () => {
  it("reschedule racing with the worker on the same card reports a conflict instead of deadlocking", async () => {
    const p = await person();
    const { f } = await subscription(p);
    await applyBillingFact(f.paid(T0, P1, T0, "CREATE"), T0);
    const ids = [await sched(p, t(3 * DAY)), await sched(p, t(3 * DAY))];
    const out = await Promise.allSettled([...ids.map((id) => rescheduleSchedule(p.u, id, { localDate: "2028-03-20", localTime: "10:00", timeZone: "UTC", version: 0 }, t(3 * DAY))), dispatch(t(3 * DAY), ids)]);
    expect(out.map((o) => (o.status === "rejected" ? String((o.reason as Error).message) : "ok")).join("|")).not.toMatch(/deadlock/i);
    for (const id of ids) expect(["PUBLISHED", "SCHEDULED"]).toContain((await row(id)).status);
  });
});
