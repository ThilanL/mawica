import { readFileSync } from "node:fs";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { balances, reconcile, reserveCredits, type Tx } from "@/modules/wallet/engine";
import { ensureWallet } from "@/modules/wallet/wallet";
import { publishOwnedCard } from "@/modules/wallet/publish";
import { grantPremiumPasses, reconcilePasses } from "@/modules/wallet/passes";
import { advanceLifecycle, applyBillingFact, type VerifiedBillingFact } from "@/modules/billing/lifecycle";
import { requestSubscriptionChange } from "@/modules/billing/switching";
import { PAYMENT_GATES } from "@/modules/billing/flags";
import { cancelSchedule, confirmHeldSchedule, createSchedule, deliveryOverview, listSchedules, rescheduleSchedule, ScheduleConflictError, ScheduleNotFoundError } from "@/modules/scheduling/service";
import { DEFAULT_POLICY, type DeliveryPolicy } from "@/modules/delivery/config";
import { claimDue, processClaim, runOnce, type Ctx } from "@/modules/delivery/queue";
import { findAnomalies } from "@/modules/delivery/reconcile";
import { syncDueHolds, syncScheduleHolds } from "@/modules/delivery/holds";
import { deliveryNoticeFor, RENEWAL_PENDING_NOTICE, SUSPENDED_NOTICE } from "@/modules/delivery/notices";
import { acknowledgeInApp, listInApp, messageFor, NotificationNotFoundError, reconcileNotifications } from "@/modules/notifications/inapp";
import { ChannelDisabledError, CHANNELS } from "@/modules/notifications/channels";
import { ALL_TEMPLATE_KEYS, PREMIUM_TEMPLATE_KEYS } from "@/modules/templates/registry";

// Stripe Phase 3E. Controlled clocks only; the LINK worker is driven directly (no external provider exists, nothing leaves the database);
// simulated VERIFIED billing facts; no Stripe call anywhere.
const T0 = new Date("2027-07-01T00:00:00.000Z");
const H = 3_600_000, DAY = 24 * H, MIN = 60_000;
const t = (ms: number) => new Date(T0.getTime() + ms);
const P1 = new Date("2027-08-01T00:00:00.000Z"), P2 = new Date("2027-09-01T00:00:00.000Z");
const at = (ms: number) => new Date(P1.getTime() + ms);
const run = <T,>(fn: (tx: Tx) => Promise<T>) => db.$transaction(fn, { timeout: 30000, maxWait: 30000 });
const policy = (over: Partial<DeliveryPolicy> = {}): DeliveryPolicy => ({ ...DEFAULT_POLICY, batchSize: 100, concurrency: 8, leaseMs: 60_000, maxAttempts: 3, backoffBaseMs: 1_000, backoffCapMs: 10_000, jitter: 0, ...over });
const ctx = (now: Date): Ctx => ({ policy: policy(), clock: () => now });
let n = 0;
const uid = (p: string) => `${p}${Date.now().toString(36)}${(++n).toString(36)}`;
const accounts: string[] = [];

type Plan = "plus" | "unlimited";
async function setup(o: { plan?: Plan | null; verified?: boolean; to?: Date } = {}) {
  const id = crypto.randomUUID();
  const u = { id, email: `${id}@protect.example.test`, emailVerified: o.verified ?? false };
  await db.user.create({ data: { id, name: "", email: u.email, emailVerified: u.emailVerified } });
  const acc = await run((tx) => ensureWallet(tx, u, T0));
  accounts.push(acc.id);
  if (o.plan === null) return { u, acc, sub: null, f: null };
  const plan = o.plan ?? "plus";
  const cust = await db.billingCustomer.create({ data: { accountId: acc.id, stripeCustomerRef: uid("cus_t"), livemode: false } });
  const ref = uid("sub_t");
  const sub = await db.billingSubscription.create({ data: { accountId: acc.id, customerId: cust.id, stripeSubscriptionId: ref, stripePriceId: `price_t_${plan}`, catalogueCode: `${plan}_month`, planKey: plan, interval: "MONTH", stripeStatus: "incomplete", entitlementState: "PENDING", livemode: false } });
  const base = { subscriptionRef: ref, accountId: acc.id };
  const f = {
    paid: (from: Date, to: Date, when: Date, reason: "CREATE" | "CYCLE" = "CYCLE"): VerifiedBillingFact => ({ ...base, kind: "PAYMENT_SUCCEEDED", factId: uid("evt_"), invoiceRef: uid("in_t"), billingReason: reason, coveredFrom: from, coveredTo: to, occurredAt: when }),
    failed: (periodStart: Date, when: Date): VerifiedBillingFact => ({ ...base, kind: "PAYMENT_FAILED", factId: uid("evt_"), invoiceRef: uid("in_t"), billingReason: "CYCLE", periodStart, occurredAt: when }),
    status: (kind: "CANCELLATION_SCHEDULED" | "ACCESS_SUSPENDED" | "ACCESS_RESTORED", when: Date, id = uid("evt_")): VerifiedBillingFact => ({ ...base, kind, factId: id, occurredAt: when }),
  };
  await applyBillingFact(f.paid(T0, o.to ?? P1, T0, "CREATE"), T0);
  return { u, acc, sub, f };
}
type C = Awaited<ReturnType<typeof setup>>;

const card = { recipientName: "ProtectTest", senderName: "Sam", musicTrackId: "snowlight-on-the-sleigh-path" as const, saveRecipient: false, channel: "LINK" as const };
async function sched(c: C, due: Date, o: { key?: string; now?: Date; zone?: string; local?: { date: string; time: string } } = {}) {
  const when = o.local ? { localDate: o.local.date, localTime: o.local.time, timeZone: o.zone ?? "UTC" } : { localDate: due.toISOString().slice(0, 10), localTime: due.toISOString().slice(11, 16), timeZone: "UTC" };
  const r = await createSchedule({ ...card, templateKey: o.key ?? "snow-globe", message: `m ${++n}`, schedule: when } as never, c.u, { idempotencyKey: uid("sched_key_").padEnd(16, "x"), now: o.now ?? t(DAY) });
  return r.schedule.id;
}
const row = (id: string) => db.scheduledDelivery.findUniqueOrThrow({ where: { id }, include: { reservation: true, card: true, attempts: { orderBy: { attemptNo: "asc" } } } });
/** One worker pass WITHOUT the hold sweep: proves the publish gate alone protects delivery. */
async function dispatch(now: Date) {
  const claims = await claimDue(uid("w-"), now, { limit: 100, leaseMs: 60_000 });
  return Promise.all(claims.map((c) => processClaim(c, ctx(now))));
}
const ledgerCount = (accountId: string) => db.ledgerEntry.count({ where: { accountId } });
const bal = async (accountId: string, now: Date) => { const b = await run((tx) => balances(tx, accountId, now)); return { total: b.total, premium: b.premium }; };
const intents = (accountId: string, kind?: string) => db.notificationIntent.findMany({ where: { accountId, ...(kind ? { kind: kind as never } : {}) }, orderBy: { createdAt: "asc" } });
async function buyPass(accountId: string, when: Date) {
  const o = await db.billingOrder.create({ data: { accountId, kind: "PREMIUM_PASS", catalogueCode: "premium_card", amountTotal: 299, status: "PAID", idempotencyKey: uid("o"), requestHash: "h", livemode: false } });
  return (await run((tx) => grantPremiumPasses(tx, { orderId: o.id, paidAt: when, actor: { type: "SYSTEM", id: "vitest" } })))[0];
}
const conflict = async (p: Promise<unknown>, code: string) => { const e = await p.then(() => null, (x) => x); expect(e).toBeInstanceOf(ScheduleConflictError); expect((e as ScheduleConflictError).code).toBe(code); };

// The delivery queue is global: start and end every test with an empty one (same approach as tests/delivery.test.ts), after checking
// the delivery reconciliation is clean.
beforeAll(async () => { await db.scheduledDelivery.deleteMany(); });
afterEach(async () => {
  try { expect((await findAnomalies(t(400 * DAY))).anomalies).toEqual([]); } finally { await db.scheduledDelivery.deleteMany(); }
});
afterAll(async () => {
  const drift = await run(async (tx) => (await Promise.all(accounts.map((a) => reconcile(tx, a)))).flat());
  const passDrift = await run(async (tx) => (await Promise.all(accounts.map((a) => reconcilePasses(tx, a)))).flat());
  expect(drift).toEqual([]);
  expect(passDrift).toEqual([]);
  expect(await run((tx) => reconcileNotifications(tx))).toMatchObject({ sent: 0 });
  await db.$disconnect();
});

describe("eligible memberships deliver normally", () => {
  it("active membership: regular and premium cards publish once at their time, using their reserved credits", async () => {
    const c = await setup();
    const a = await sched(c, t(10 * DAY)), b = await sched(c, t(10 * DAY), { key: "lumis-wish" });
    const before = await ledgerCount(c.acc.id);
    expect(await dispatch(t(10 * DAY + MIN))).toEqual(["PUBLISHED", "PUBLISHED"]);
    for (const id of [a, b]) expect(await row(id)).toMatchObject({ status: "PUBLISHED", reservation: { status: "COMMITTED" }, card: { status: "PUBLISHED" } });
    expect(await ledgerCount(c.acc.id)).toBe(before + 3); // COMMIT entries only (1 + 2), nothing reserved again
    expect(await dispatch(t(10 * DAY + 2 * MIN))).toEqual([]);
  });
  it("grace: deliveries continue until the fixed 72 h deadline, which is enforced at the exact instant without any sweep", async () => {
    const c = await setup();
    const early = await sched(c, at(24 * H)), last = await sched(c, at(72 * H - MIN)), late = await sched(c, at(72 * H));
    await applyBillingFact(c.f!.failed(P1, P1), P1); // grace from the provider failure time: deadline P1 + 72 h
    expect(await dispatch(at(24 * H))).toEqual(["PUBLISHED"]);
    expect(await dispatch(at(72 * H - 1))).toEqual(["PUBLISHED"]); // last millisecond of grace
    expect((await db.billingSubscription.findUniqueOrThrow({ where: { id: c.sub!.id } })).entitlementState).toBe("GRACE"); // no sweep ran
    expect(await dispatch(at(72 * H))).toEqual(["PAUSED"]);
    expect(await row(late)).toMatchObject({ status: "PAUSED", holdReason: "SUSPENDED", lastErrorCategory: "MEMBERSHIP_SUSPENDED", reservation: { status: "HELD" }, card: { status: "SCHEDULED" } });
    expect((await row(late)).attempts.at(-1)).toMatchObject({ status: "FAILED", errorCategory: "MEMBERSHIP_SUSPENDED", retryable: false });
    expect([(await row(early)).status, (await row(last)).status]).toEqual(["PUBLISHED", "PUBLISHED"]);
  });
  it("Free accounts (no subscription) are unaffected", async () => {
    const c = await setup({ plan: null });
    const id = await sched(c, t(5 * DAY));
    expect(await dispatch(t(5 * DAY))).toEqual(["PUBLISHED"]);
    expect((await row(id)).status).toBe("PUBLISHED");
  });
});

describe("paused deliveries: suspension and unverified renewal", () => {
  it("a missing renewal outcome pauses delivery at paidThrough, without fabricating a payment failure", async () => {
    const c = await setup();
    const id = await sched(c, at(H));
    expect(await dispatch(at(H))).toEqual(["PAUSED"]);
    expect(await row(id)).toMatchObject({ status: "PAUSED", holdReason: "RENEWAL_UNVERIFIED", lastPauseReason: "RENEWAL_UNVERIFIED" });
    const sub = await db.billingSubscription.findUniqueOrThrow({ where: { id: c.sub!.id } });
    expect(sub).toMatchObject({ entitlementState: "ACTIVE", graceStartedAt: null });
    expect(await db.subscriptionLifecycleEvent.count({ where: { subscriptionId: c.sub!.id, kind: { in: ["RENEWAL_FAILED", "GRACE_STARTED"] } } })).toBe(0);
    const [note] = await intents(c.acc.id, "SCHEDULED_DELIVERIES_PAUSED");
    expect(note.reason).toBe("RENEWAL_UNVERIFIED");
    const msg = messageFor("SCHEDULED_DELIVERIES_PAUSED", note.reason);
    expect(msg.body).toBe(RENEWAL_PENDING_NOTICE);
    expect(`${msg.title} ${msg.body}`).not.toMatch(/fail|declin|unpaid|overdue payment/i);
  });
  it("every card classification (standard, premium, cinematic 3D, AR-capable templates) is paused; passes and Free allowances cannot bypass it", async () => {
    const c = await setup({ verified: true });
    for (let i = 0; i < 5; i++) await run((tx) => reserveCredits(tx, { id: c.acc.id, planKey: "free", periodAnchor: T0 }, { key: uid("burn-premium-").padEnd(16, "x"), request: { i }, premium: true, now: t(DAY) })); // use up the Plus premium allowance
    await buyPass(c.acc.id, t(DAY));
    const ids = [];
    for (const k of ALL_TEMPLATE_KEYS) ids.push(await sched(c, t(20 * DAY), { key: k }));
    const pass = await db.premiumPass.findFirstOrThrow({ where: { accountId: c.acc.id } });
    expect(pass.status).toBe("HELD"); // the premium card scheduled last holds the purchased pass
    await applyBillingFact(c.f!.status("ACCESS_SUSPENDED", t(10 * DAY)), t(10 * DAY));
    const late = await sched(c, t(20 * DAY), { now: t(11 * DAY) }); // created while suspended: reserved from the Free allowance
    expect((await row(late)).status).toBe("PAUSED");
    const balBefore = await bal(c.acc.id, t(20 * DAY)), ledgerBefore = await ledgerCount(c.acc.id);
    expect(await dispatch(t(20 * DAY))).toEqual([]); // nothing is even claimable
    for (let i = 0; i < 3; i++) await runOnce({ ...ctx(t(20 * DAY + i * H)), workerId: `w${i}` });
    for (const id of [...ids, late]) expect(await row(id)).toMatchObject({ status: "PAUSED", holdReason: "SUSPENDED", reservation: { status: "HELD" }, card: { status: "SCHEDULED" } });
    expect(await bal(c.acc.id, t(20 * DAY))).toEqual(balBefore); // no new entitlement consumption while paused
    expect(await ledgerCount(c.acc.id)).toBe(ledgerBefore);
    expect((await db.premiumPass.findUniqueOrThrow({ where: { id: pass.id } })).status).toBe("HELD"); // held pass preserved
    expect(await intents(c.acc.id, "SCHEDULED_DELIVERIES_PAUSED")).toHaveLength(1); // one consolidated notification per episode
    expect(PREMIUM_TEMPLATE_KEYS.every((k) => ALL_TEMPLATE_KEYS.includes(k))).toBe(true);
  });
  it("valid manual sends stay available while scheduled deliveries are paused (Free allowance; purchased pass)", async () => {
    const c = await setup();
    await applyBillingFact(c.f!.status("ACCESS_SUSPENDED", t(2 * DAY)), t(2 * DAY));
    const r = await publishOwnedCard({ ...card, templateKey: "snow-globe", message: "manual" }, c.u, { idempotencyKey: uid("manual-key-").padEnd(16, "x"), now: t(3 * DAY) });
    expect(r.slug).toBeTruthy();
    await expect(publishOwnedCard({ ...card, templateKey: "lumis-wish", message: "manual p" }, c.u, { idempotencyKey: uid("manual-p-").padEnd(16, "x"), now: t(3 * DAY) })).rejects.toThrow(); // no paid premium allowance while suspended
    await buyPass(c.acc.id, t(3 * DAY));
    expect((await publishOwnedCard({ ...card, templateKey: "lumis-wish", message: "manual p2" }, c.u, { idempotencyKey: uid("manual-q-").padEnd(16, "x"), now: t(3 * DAY) })).slug).toBeTruthy();
  });
  it("concurrent suspension and dispatch: every card ends either published (before) or paused (after), never both, never lost", async () => {
    const c = await setup();
    const ids = [];
    for (let i = 0; i < 6; i++) ids.push(await sched(c, t(9 * DAY)));
    await Promise.all([
      applyBillingFact(c.f!.status("ACCESS_SUSPENDED", t(9 * DAY)), t(9 * DAY)),
      runOnce({ ...ctx(t(9 * DAY)), workerId: "wa" }), runOnce({ ...ctx(t(9 * DAY)), workerId: "wb" }),
    ]);
    await runOnce({ ...ctx(t(9 * DAY + MIN)), workerId: "wc" });
    const st = await Promise.all(ids.map(async (id) => (await row(id)).status));
    expect(st.every((s) => s === "PUBLISHED" || s === "PAUSED")).toBe(true);
    const pub = await db.scheduledDelivery.findMany({ where: { id: { in: ids }, status: "PUBLISHED" }, include: { reservation: true } });
    expect(pub.every((p) => p.reservation.status === "COMMITTED")).toBe(true);
  });
});

describe("reservations (approved policy: keep credit; recheck Unlimited)", () => {
  it("customer cancellation of a paused card releases its reservation under the wallet rules (pass returned)", async () => {
    const c = await setup();
    for (let i = 0; i < 5; i++) await run((tx) => reserveCredits(tx, { id: c.acc.id, planKey: "free", periodAnchor: T0 }, { key: uid("burn-").padEnd(16, "x"), request: { i }, premium: true, now: t(DAY) }));
    const pass = await buyPass(c.acc.id, t(DAY));
    const id = await sched(c, t(20 * DAY), { key: "lumis-wish" });
    await applyBillingFact(c.f!.status("ACCESS_SUSPENDED", t(5 * DAY)), t(5 * DAY));
    expect((await cancelSchedule(c.u, id, t(6 * DAY))).schedule.status).toBe("CANCELLED");
    expect(await row(id)).toMatchObject({ status: "CANCELLED", holdReason: null, reservation: { status: "RELEASED" } });
    expect((await db.premiumPass.findUniqueOrThrow({ where: { id: pass.passId } })).status).toBe("AVAILABLE");
  });
  it("existing reservations are honoured after a normal cancellation to Free (no second charge)", async () => {
    const c = await setup();
    const id = await sched(c, at(2 * DAY));
    const resId = (await row(id)).reservationId;
    await applyBillingFact(c.f!.status("CANCELLATION_SCHEDULED", t(3 * DAY)), t(3 * DAY));
    await advanceLifecycle(c.sub!.id, at(H)); // ENDED: the customer is on Free now (not a suspension)
    expect((await deliveryOverview(c.u.id, at(H))).gate).toBe("ELIGIBLE");
    const free = await bal(c.acc.id, at(2 * DAY));
    expect(await dispatch(at(2 * DAY))).toEqual(["PUBLISHED"]);
    expect(await row(id)).toMatchObject({ status: "PUBLISHED", reservationId: resId, reservation: { status: "COMMITTED" } });
    expect(await bal(c.acc.id, at(2 * DAY))).toEqual(free); // the Free allowance was not touched
  });
  it("Unlimited reservations are revalidated at delivery after a downgrade: a Plus credit replaces the usage record", async () => {
    const c = await setup({ plan: "unlimited" });
    const id = await sched(c, at(2 * H), { now: t(10 * DAY) });
    const old = (await row(id)).reservation;
    expect(old.unlimited).toBe(true);
    await requestSubscriptionChange({ accountId: c.acc.id, subscriptionId: c.sub!.id, target: { plan: "plus" }, requestKey: uid("req_"), now: t(11 * DAY) });
    await applyBillingFact(c.f!.paid(P1, P2, P1), at(MIN)); // renewal applies the downgrade
    expect((await db.billingSubscription.findUniqueOrThrow({ where: { id: c.sub!.id } })).planKey).toBe("plus");
    expect(await dispatch(at(2 * H))).toEqual(["PUBLISHED"]);
    const r = await row(id);
    expect(r).toMatchObject({ status: "PUBLISHED", supersededReservationId: old.id, reservation: { status: "COMMITTED", unlimited: false } });
    expect(await db.creditReservation.findUniqueOrThrow({ where: { id: old.id } })).toMatchObject({ status: "RELEASED", cardId: null });
    expect((await bal(c.acc.id, at(2 * H))).total).toBe(49); // one Plus credit used, once
  });
  it("after Unlimited ends with no entitlement the card waits (needs a credit); a pass then lets the customer send it", async () => {
    const c = await setup({ plan: "unlimited" }); // unverified: no welcome gift, so Free has no premium entitlement
    const prem = await sched(c, at(3 * H), { key: "lumis-wish", now: t(10 * DAY) });
    const reg = await sched(c, at(3 * H), { now: t(10 * DAY) });
    await applyBillingFact(c.f!.status("CANCELLATION_SCHEDULED", t(12 * DAY)), t(12 * DAY));
    await advanceLifecycle(c.sub!.id, at(H));
    const out = await dispatch(at(3 * H));
    expect(out.sort()).toEqual(["NEEDS_ENTITLEMENT", "PUBLISHED"]);
    expect((await row(reg)).status).toBe("PUBLISHED"); // a Free credit replaced its usage record
    expect(await row(prem)).toMatchObject({ status: "AWAITING_CONFIRMATION", holdReason: "NEEDS_ENTITLEMENT", reservation: { status: "HELD", unlimited: true } });
    expect(await db.creditReservation.count({ where: { accountId: c.acc.id, idempotencyKey: { startsWith: "swap_" } } })).toBe(1); // the refused swap left nothing behind
    expect(await intents(c.acc.id, "CARD_NEEDS_ENTITLEMENT")).toHaveLength(1);
    const p = await row(prem);
    await conflict(confirmHeldSchedule(c.u, prem, { version: p.version }, at(4 * H)), "NEEDS_ENTITLEMENT");
    expect(await db.creditReservation.count({ where: { accountId: c.acc.id, idempotencyKey: { startsWith: "swap_" } } })).toBe(1); // rolled back again
    const pass = await buyPass(c.acc.id, at(5 * H));
    const ok = await confirmHeldSchedule(c.u, prem, { version: (await row(prem)).version }, at(5 * H));
    expect(ok.schedule.status).toBe("SCHEDULED");
    expect(await dispatch(at(5 * H))).toEqual(["PUBLISHED"]);
    expect((await db.premiumPass.findUniqueOrThrow({ where: { id: pass.passId } })).status).toBe("REDEEMED");
  });
});

describe("recovery and overdue cards", () => {
  async function suspendedWithCards() {
    const c = await setup();
    const overdue = await sched(c, t(10 * DAY)), future = await sched(c, t(20 * DAY)), cancelled = await sched(c, t(20 * DAY));
    await applyBillingFact(c.f!.status("ACCESS_SUSPENDED", t(5 * DAY)), t(5 * DAY));
    await cancelSchedule(c.u, cancelled, t(6 * DAY)); // the customer cancels while paused
    return { c, overdue, future, cancelled };
  }
  it("recovery resumes future cards, holds overdue ones for explicit confirmation, keeps cancellations, and is idempotent", async () => {
    const { c, overdue, future, cancelled } = await suspendedWithCards();
    expect((await row(future)).status).toBe("PAUSED");
    const restore = c.f!.status("ACCESS_RESTORED", t(12 * DAY), "evt_restore_once");
    await applyBillingFact(restore, t(12 * DAY));
    await applyBillingFact(restore, t(12 * DAY + MIN)); // duplicate fact
    await run((tx) => syncScheduleHolds(tx, c.acc.id, t(12 * DAY + 2 * MIN))); // duplicate sync
    expect(await row(future)).toMatchObject({ status: "SCHEDULED", holdReason: null, lastPauseReason: "SUSPENDED" });
    expect((await row(future)).resumedAt).toEqual(t(12 * DAY));
    expect(await row(overdue)).toMatchObject({ status: "AWAITING_CONFIRMATION", holdReason: "OVERDUE" });
    expect((await row(overdue)).deliverAtUtc).toEqual(t(10 * DAY)); // original date preserved
    expect((await row(cancelled)).status).toBe("CANCELLED");
    expect(await intents(c.acc.id, "SCHEDULED_DELIVERIES_RESUMED")).toHaveLength(1);
    expect(await intents(c.acc.id, "OVERDUE_CARDS_NEED_CONFIRMATION")).toHaveLength(1);
    expect((await intents(c.acc.id, "OVERDUE_CARDS_NEED_CONFIRMATION"))[0].reason).toBe("RECOVERED");
    expect(await dispatch(t(13 * DAY))).toEqual([]); // the overdue card never sends automatically
    expect(await dispatch(t(20 * DAY))).toEqual(["PUBLISHED"]); // the future card at its own time
    const o = await deliveryOverview(c.u.id, t(20 * DAY));
    expect(o).toMatchObject({ gate: "ELIGIBLE", counts: { overdue: 1 }, lastRelease: "RECOVERED" });
    expect(deliveryNoticeFor(o)!.body).toBe("Your membership is active again. Review any cards that missed their scheduled delivery time.");
  });
  it("send now: explicit, owner-only, idempotent under concurrency, publishes exactly once keeping the original time", async () => {
    const { c, overdue } = await suspendedWithCards();
    await applyBillingFact(c.f!.status("ACCESS_RESTORED", t(12 * DAY)), t(12 * DAY));
    const other = await setup();
    const v = (await row(overdue)).version;
    await expect(confirmHeldSchedule(other.u, overdue, { version: v }, t(13 * DAY))).rejects.toBeInstanceOf(ScheduleNotFoundError);
    await conflict(confirmHeldSchedule(c.u, overdue, { version: v + 7 }, t(13 * DAY)), "STALE_VERSION");
    const rs = await Promise.allSettled(Array.from({ length: 5 }, () => confirmHeldSchedule(c.u, overdue, { version: v }, t(13 * DAY))));
    expect(rs.filter((r) => r.status === "fulfilled" && r.value.changed)).toHaveLength(1);
    expect(await row(overdue)).toMatchObject({ status: "SCHEDULED", holdReason: null });
    expect((await row(overdue)).confirmedAt).toEqual(t(13 * DAY));
    expect((await row(overdue)).deliverAtUtc).toEqual(t(10 * DAY));
    const out = await Promise.all([dispatch(t(13 * DAY)), dispatch(t(13 * DAY))]);
    expect(out.flat()).toEqual(["PUBLISHED"]);
  });
  it("choose a new time: the original time is kept once; cancelling an overdue card releases its credit", async () => {
    const { c, overdue, future } = await suspendedWithCards();
    await applyBillingFact(c.f!.status("ACCESS_RESTORED", t(12 * DAY)), t(12 * DAY));
    const r1 = await rescheduleSchedule(c.u, overdue, { localDate: "2027-07-25", localTime: "08:30", timeZone: "UTC", version: (await row(overdue)).version }, t(13 * DAY));
    expect(r1.schedule).toMatchObject({ status: "SCHEDULED", hold: { originalDeliverAtUtc: t(10 * DAY).toISOString(), confirmedAt: t(13 * DAY).toISOString() } });
    const r2 = await rescheduleSchedule(c.u, overdue, { localDate: "2027-07-26", localTime: "08:30", timeZone: "UTC", version: r1.schedule.version }, t(13 * DAY));
    expect(r2.schedule.hold.originalDeliverAtUtc).toBe(t(10 * DAY).toISOString());
    await expect(db.scheduledDelivery.update({ where: { id: overdue }, data: { originalDeliverAtUtc: t(DAY) } })).rejects.toThrow(); // kept once recorded
    // a second overdue card (the future one, after another suspension) is cancelled
    await applyBillingFact(c.f!.status("ACCESS_SUSPENDED", t(14 * DAY)), t(14 * DAY));
    await applyBillingFact(c.f!.status("ACCESS_RESTORED", t(21 * DAY)), t(21 * DAY));
    expect((await row(future)).status).toBe("AWAITING_CONFIRMATION");
    await cancelSchedule(c.u, future, t(22 * DAY));
    expect(await row(future)).toMatchObject({ status: "CANCELLED", reservation: { status: "RELEASED" } });
  });
  it("concurrent recovery and dispatch never publish an overdue card and never duplicate a resumed one", async () => {
    const c = await setup();
    const due = await sched(c, t(12 * DAY)), later = await sched(c, t(12 * DAY + H));
    await applyBillingFact(c.f!.status("ACCESS_SUSPENDED", t(5 * DAY)), t(5 * DAY));
    await Promise.all([
      applyBillingFact(c.f!.status("ACCESS_RESTORED", t(12 * DAY)), t(12 * DAY)),
      runOnce({ ...ctx(t(12 * DAY)), workerId: "r1" }), runOnce({ ...ctx(t(12 * DAY)), workerId: "r2" }),
    ]);
    expect(await row(due)).toMatchObject({ status: "AWAITING_CONFIRMATION", holdReason: "OVERDUE" });
    const out = await Promise.all([runOnce({ ...ctx(t(12 * DAY + H)), workerId: "r3" }), runOnce({ ...ctx(t(12 * DAY + H)), workerId: "r4" })]);
    expect(out.reduce((a, s) => a + s.published, 0)).toBe(1);
    expect((await row(later)).status).toBe("PUBLISHED");
    expect((await row(due)).status).toBe("AWAITING_CONFIRMATION");
  });
  it("time-zone boundaries: the gate uses the instant, and a card due exactly at the recovery instant counts as overdue", async () => {
    const c = await setup();
    // Sydney is UTC+10 in August: 09:59 local = 23:59 UTC the day before paidThrough; 10:00 local = paidThrough exactly.
    const before = await sched(c, P1, { zone: "Australia/Sydney", local: { date: "2027-08-01", time: "09:59" }, now: t(20 * DAY) });
    const atBoundary = await sched(c, P1, { zone: "Australia/Sydney", local: { date: "2027-08-01", time: "10:00" }, now: t(20 * DAY) });
    expect((await row(before)).deliverAtUtc).toEqual(new Date(P1.getTime() - MIN));
    expect((await row(atBoundary)).deliverAtUtc).toEqual(P1);
    expect(await dispatch(new Date(P1.getTime() - MIN))).toEqual(["PUBLISHED"]);
    expect(await dispatch(P1)).toEqual(["PAUSED"]);
    await applyBillingFact(c.f!.paid(P1, P2, P1), P1); // the verified renewal arrives at the same instant
    expect(await row(atBoundary)).toMatchObject({ status: "AWAITING_CONFIRMATION", holdReason: "OVERDUE", localTime: "10:00", timeZone: "Australia/Sydney" });
  });
});

describe("in-app notifications", () => {
  it("are deduplicated, account-scoped, acknowledgeable without touching state, and never sent externally", async () => {
    const c = await setup(), other = await setup();
    const id = await sched(c, t(20 * DAY));
    await applyBillingFact(c.f!.status("ACCESS_SUSPENDED", t(5 * DAY)), t(5 * DAY));
    for (let i = 0; i < 3; i++) { await syncDueHolds(t(6 * DAY + i)); await runOnce({ ...ctx(t(6 * DAY + i * H)), workerId: `n${i}` }); }
    const mine = await run((tx) => listInApp(tx, c.acc.id));
    expect(mine.filter((x) => x.kind === "SCHEDULED_DELIVERIES_PAUSED")).toHaveLength(1);
    expect(mine[0].body).toBe(SUSPENDED_NOTICE);
    expect(await run((tx) => listInApp(tx, other.acc.id))).toEqual([]);
    await expect(run((tx) => acknowledgeInApp(tx, other.acc.id, mine[0].id, t(7 * DAY)))).rejects.toBeInstanceOf(NotificationNotFoundError);
    const before = await row(id);
    const a1 = await run((tx) => acknowledgeInApp(tx, c.acc.id, mine[0].id, t(7 * DAY)));
    const a2 = await run((tx) => acknowledgeInApp(tx, c.acc.id, mine[0].id, t(8 * DAY)));
    expect(a2).toEqual(a1);
    expect((await row(id)).version).toBe(before.version); // acknowledgement never changes the schedule
    expect((await db.billingSubscription.findUniqueOrThrow({ where: { id: c.sub!.id } })).entitlementState).toBe("SUSPENDED");
    expect((await run((tx) => listInApp(tx, c.acc.id, { unacknowledgedOnly: true })))).toHaveLength(0);
    await expect(db.notificationIntent.update({ where: { id: mine[0].id }, data: { sentAt: new Date() } })).rejects.toThrow();
    await expect(db.notificationIntent.update({ where: { id: mine[0].id }, data: { reason: "RECOVERED" } })).rejects.toThrow();
    await expect(db.notificationIntent.delete({ where: { id: mine[0].id } })).rejects.toThrow();
    expect((await intents(c.acc.id)).every((x) => x.sentAt === null)).toBe(true);
    expect(CHANNELS.IN_APP.enabled && !CHANNELS.EMAIL.enabled && !CHANNELS.PUSH.enabled).toBe(true);
    await expect(CHANNELS.EMAIL.deliver({ id: mine[0].id, accountId: c.acc.id, kind: "x", reason: null })).rejects.toBeInstanceOf(ChannelDisabledError);
    await expect(CHANNELS.PUSH.deliver({ id: mine[0].id, accountId: c.acc.id, kind: "x", reason: null })).rejects.toBeInstanceOf(ChannelDisabledError);
  });
  it("wording is accurate per state and never claims a failed payment for an unconfirmed renewal", () => {
    expect(deliveryNoticeFor({ gate: "HOLD_PENDING_RENEWAL", counts: { paused: 2, overdue: 0, needsEntitlement: 0 }, lastRelease: null })!.body).toBe("We're confirming your membership renewal. Your scheduled cards are temporarily paused.");
    expect(deliveryNoticeFor({ gate: "BLOCKED_SUSPENDED", counts: { paused: 2, overdue: 0, needsEntitlement: 0 }, lastRelease: null })!.body).toBe("Your scheduled deliveries are paused. Your cards are safe and will remain saved while your membership payment is resolved.");
    expect(deliveryNoticeFor({ gate: "ELIGIBLE", counts: { paused: 0, overdue: 0, needsEntitlement: 0 }, lastRelease: "RECOVERED" })).toBeNull();
    for (const k of ["SCHEDULED_DELIVERIES_PAUSED", "SCHEDULED_DELIVERIES_RESUMED", "OVERDUE_CARDS_NEED_CONFIRMATION"] as const) {
      expect(messageFor(k, "RENEWAL_UNVERIFIED").body).not.toMatch(/fail|declin/i);
    }
    const all = [deliveryNoticeFor({ gate: "BLOCKED_SUSPENDED", counts: { paused: 1, overdue: 0, needsEntitlement: 0 }, lastRelease: null })!, deliveryNoticeFor({ gate: "ELIGIBLE", counts: { paused: 0, overdue: 1, needsEntitlement: 1 }, lastRelease: null })!];
    expect(all.flatMap((x) => x.actions.map((a) => a.href)).every((h) => h === "/account/scheduled" || h === "/account/wallet")).toBe(true); // no payment or portal links
  });
});

describe("integrity", () => {
  it("the database refuses illegal hold transitions, holds without a reason, and undeclared reservation swaps", async () => {
    const c = await setup();
    const id = await sched(c, t(20 * DAY)), second = await sched(c, t(21 * DAY));
    await applyBillingFact(c.f!.status("ACCESS_SUSPENDED", t(5 * DAY)), t(5 * DAY));
    expect((await row(id)).status).toBe("PAUSED");
    await expect(db.$executeRaw`UPDATE "ScheduledDelivery" SET status = 'PUBLISHED', "publishedAt" = now() WHERE id = ${id}::uuid`).rejects.toThrow();
    await expect(db.$executeRaw`UPDATE "ScheduledDelivery" SET "holdReason" = NULL WHERE id = ${id}::uuid`).rejects.toThrow();
    await expect(db.$executeRaw`UPDATE "ScheduledDelivery" SET "holdReason" = 'OVERDUE' WHERE id = ${id}::uuid`).rejects.toThrow(); // OVERDUE is not a pause reason
    const otherRes = (await row(second)).reservationId;
    await expect(db.$executeRaw`UPDATE "ScheduledDelivery" SET "reservationId" = ${otherRes}::uuid WHERE id = ${id}::uuid`).rejects.toThrow();
    await expect(db.$executeRaw`UPDATE "CreditReservation" SET "cardId" = NULL WHERE id = ${(await row(id)).reservationId}::uuid`).rejects.toThrow();
  });
  it("a failure inside a lifecycle transaction rolls the schedule holds back too", async () => {
    const c = await setup();
    const id = await sched(c, t(20 * DAY));
    await expect(run(async (tx) => {
      await syncScheduleHolds(tx, c.acc.id, at(H)); // renewal unverified at this instant: pauses
      expect((await tx.scheduledDelivery.findUniqueOrThrow({ where: { id } })).status).toBe("PAUSED");
      throw new Error("boom");
    })).rejects.toThrow("boom");
    expect(await row(id)).toMatchObject({ status: "SCHEDULED", holdReason: null, pausedAt: null });
    expect(await intents(c.acc.id, "SCHEDULED_DELIVERIES_PAUSED")).toHaveLength(0);
  });
  it("the list shows a SCHEDULED card as paused the moment deliveries are blocked, before any sync", async () => {
    const c = await setup();
    await sched(c, at(5 * DAY));
    const [s] = await listSchedules(c.u.id, at(H));
    expect(s).toMatchObject({ status: "SCHEDULED", display: { status: "PAUSED", holdReason: "RENEWAL_UNVERIFIED" } });
  });
  it("purchasing gates stay disabled; no delivery or notification code imports Stripe or an email sender", () => {
    expect(Object.values(PAYMENT_GATES).every((v) => v === false)).toBe(true);
    for (const f of ["src/modules/delivery/holds.ts", "src/modules/delivery/entitlement.ts", "src/modules/delivery/queue.ts", "src/modules/notifications/inapp.ts", "src/modules/notifications/channels.ts"]) {
      expect(readFileSync(f, "utf8"), f).not.toMatch(/@\/lib\/stripe|from "stripe"|delivery\/email|resend|nodemailer|sendEmail/);
    }
  });
});
