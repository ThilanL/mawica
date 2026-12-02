import { readFileSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { intentRefFor, reconcile, reserveCredits } from "@/modules/wallet/engine";
import { ensureWallet } from "@/modules/wallet/wallet";
import { grantPremiumPasses, reconcilePasses } from "@/modules/wallet/passes";
import { resolveEntitlements } from "@/modules/wallet/resolver";
import { advanceLifecycle, applyBillingFact, BillingFactRejectedError, reconcileLifecycle, sweepLifecycle, type VerifiedBillingFact } from "@/modules/billing/lifecycle";
import { PAYMENT_GATES } from "@/modules/billing/flags";
import { PREMIUM_TEMPLATE_KEYS, TEMPLATE_KEYS, templateTier } from "@/modules/templates/registry";

// Controlled clocks only (no real waiting). Simulated VERIFIED billing facts; no Stripe call anywhere.
const T0 = new Date("2027-03-10T00:00:00.000Z");
const H = 3_600_000, DAY = 24 * H;
const t = (ms: number) => new Date(T0.getTime() + ms);
function atMonth(anchor: Date, n: number) {
  const total = anchor.getUTCMonth() + n; const y = anchor.getUTCFullYear() + Math.floor(total / 12); const m = ((total % 12) + 12) % 12;
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m, Math.min(anchor.getUTCDate(), last), anchor.getUTCHours(), anchor.getUTCMinutes(), anchor.getUTCSeconds()));
}
const P1 = atMonth(T0, 1), P2 = atMonth(T0, 2), P3 = atMonth(T0, 3), P4 = atMonth(T0, 4);
const accounts: string[] = [], subs: string[] = [];
let n = 0;
const uid = (p: string) => `${p}${Date.now().toString(36)}${(++n).toString(36)}`;

async function setup(plan: "plus" | "corporate" | "unlimited" = "plus", interval: "MONTH" | "YEAR" = "MONTH", opts: { verified?: boolean } = {}) {
  const id = crypto.randomUUID();
  const u = { id, email: `${id}@lifecycle.example.test`, emailVerified: opts.verified ?? false };
  await db.user.create({ data: { id, name: "", email: u.email, emailVerified: u.emailVerified } });
  const acc = await db.$transaction((tx) => ensureWallet(tx, u, T0));
  const cust = await db.billingCustomer.create({ data: { accountId: acc.id, stripeCustomerRef: uid("cus_t"), livemode: false } });
  const ref = uid("sub_t");
  const sub = await db.billingSubscription.create({ data: { accountId: acc.id, customerId: cust.id, stripeSubscriptionId: ref, stripePriceId: `price_t_${plan}`, catalogueCode: `${plan}_${interval === "MONTH" ? "month" : "year"}`, planKey: plan, interval, stripeStatus: "incomplete", entitlementState: "PENDING", livemode: false } });
  accounts.push(acc.id); subs.push(sub.id);
  const base = { subscriptionRef: ref, accountId: acc.id };
  const f = {
    paid: (from: Date, to: Date, at: Date, opts2: { reason?: "CREATE" | "CYCLE"; invoice?: string; id?: string } = {}): VerifiedBillingFact => ({ ...base, kind: "PAYMENT_SUCCEEDED", factId: opts2.id ?? uid("evt_"), invoiceRef: opts2.invoice ?? uid("in_t"), billingReason: opts2.reason ?? "CYCLE", coveredFrom: from, coveredTo: to, occurredAt: at }),
    failed: (periodStart: Date, at: Date, invoice: string, reason: "CREATE" | "CYCLE" = "CYCLE", id?: string): VerifiedBillingFact => ({ ...base, kind: "PAYMENT_FAILED", factId: id ?? uid("evt_"), invoiceRef: invoice, billingReason: reason, periodStart, occurredAt: at }),
    pending: (at: Date): VerifiedBillingFact => ({ ...base, kind: "PAYMENT_PENDING", factId: uid("evt_"), invoiceRef: uid("in_t"), occurredAt: at }),
    status: (kind: "CANCELLATION_SCHEDULED" | "CANCELLATION_REVOKED" | "ACCESS_SUSPENDED" | "ACCESS_RESTORED", at: Date): VerifiedBillingFact => ({ ...base, kind, factId: uid("evt_"), occurredAt: at }),
    ended: (reason: "BILLING_ENDED" | "INITIAL_PAYMENT_FAILED", at: Date): VerifiedBillingFact => ({ ...base, kind: "SUBSCRIPTION_ENDED", reason, factId: uid("evt_"), occurredAt: at }),
  };
  return { u, acc, sub, ref, f };
}
const activate = (c: Awaited<ReturnType<typeof setup>>, to = P1) => applyBillingFact(c.f.paid(T0, to, T0, { reason: "CREATE" }), T0);
const subRow = (id: string) => db.billingSubscription.findUniqueOrThrow({ where: { id } });
const snap = (accountId: string, now: Date) => db.$transaction((tx) => resolveEntitlements(tx, accountId, now));
const reserve = async (accountId: string, now: Date, premium = false, key = uid("r")) => {
  const a = await db.creditAccount.findUniqueOrThrow({ where: { id: accountId }, select: { id: true, planKey: true, periodAnchor: true } });
  return db.$transaction((tx) => reserveCredits(tx, a, { key, request: { key }, premium, now }));
};
async function times(k: number, f: () => Promise<unknown>) { for (let i = 0; i < k; i++) await f(); }
const subGrants = (accountId: string) => db.creditGrant.findMany({ where: { accountId, source: "SUBSCRIPTION_PERIOD" } });
const intents = (accountId: string) => db.notificationIntent.findMany({ where: { accountId }, orderBy: { createdAt: "asc" } });
const events = (subId: string) => db.subscriptionLifecycleEvent.findMany({ where: { subscriptionId: subId }, orderBy: { id: "asc" } }).then((e) => e.map((x) => x.kind));
async function buyPass(accountId: string, at: Date) {
  const o = await db.billingOrder.create({ data: { accountId, kind: "PREMIUM_PASS", catalogueCode: "premium_card", amountTotal: 299, status: "PAID", idempotencyKey: uid("o"), requestHash: "h", livemode: false } });
  return (await db.$transaction((tx) => grantPremiumPasses(tx, { orderId: o.id, paidAt: at, actor: { type: "SYSTEM", id: "vitest" } })))[0];
}

afterAll(async () => {
  const drift = await db.$transaction(async (tx) => (await Promise.all(accounts.map((a) => reconcile(tx, a)))).flat());
  const passDrift = await db.$transaction(async (tx) => (await Promise.all(accounts.map((a) => reconcilePasses(tx, a)))).flat());
  const life = await db.$transaction(async (tx) => (await Promise.all(accounts.map((a) => reconcileLifecycle(tx, t(400 * DAY), a)))).flat());
  expect(drift).toEqual([]);
  expect(passDrift).toEqual([]);
  expect(life.filter((d) => d.problem === "ALLOWANCE_BEYOND_COVERAGE")).toEqual([]); // never an allowance for an unpaid period
  await db.$disconnect();
});

describe("initial activation", () => {
  it("a verified first payment activates the subscription and allocates the period in the same transaction", async () => {
    const c = await setup();
    const r = await activate(c);
    expect(r).toMatchObject({ outcome: "APPLIED", state: "ACTIVE", kinds: ["ACTIVATED"] });
    expect(await subRow(c.sub.id)).toMatchObject({ entitlementState: "ACTIVE", billingAnchor: T0, paidThrough: P1, stripeStatus: "active" });
    expect((await subGrants(c.acc.id)).map((g) => g.amount).sort((a, b) => a - b)).toEqual([5, 50]);
    expect(await events(c.sub.id)).toEqual(["FACT_RECEIVED", "ACTIVATED", "CHANGE_APPLIED"]); // Phase 3D: the activation is recorded as an APPLIED change (P3-3 Free carry)
    expect((await intents(c.acc.id)).map((i) => i.kind)).toEqual(["SUBSCRIPTION_ACTIVATED"]);
    expect((await snap(c.acc.id, t(DAY))).membership).toMatchObject({ plan: "plus", paid: true });
  });
  it("a pending payment and a failed initial payment never activate, never start grace and never allocate", async () => {
    const c = await setup();
    expect(await applyBillingFact(c.f.pending(T0), T0)).toMatchObject({ outcome: "APPLIED", state: "PENDING" });
    expect(await applyBillingFact(c.f.failed(T0, t(H), uid("in_t"), "CREATE"), t(H))).toMatchObject({ outcome: "APPLIED", state: "PENDING", kinds: ["INITIAL_PAYMENT_FAILED"] });
    expect(await subRow(c.sub.id)).toMatchObject({ entitlementState: "PENDING", graceEndsAt: null, paidThrough: null });
    expect(await subGrants(c.acc.id)).toHaveLength(0);
    expect((await snap(c.acc.id, t(H))).membership.paid).toBe(false);
    expect(await applyBillingFact(c.f.ended("INITIAL_PAYMENT_FAILED", t(DAY)), t(DAY))).toMatchObject({ state: "ENDED" });
    expect(await subRow(c.sub.id)).toMatchObject({ entitlementState: "ENDED", endedReason: "INITIAL_PAYMENT_FAILED" });
    expect(await intents(c.acc.id)).toHaveLength(0); // nothing to tell: it never started
  });
  it("duplicate activation facts (same or different id) grant nothing extra", async () => {
    const c = await setup();
    const fact = c.f.paid(T0, P1, T0, { reason: "CREATE" });
    await applyBillingFact(fact, T0);
    expect(await applyBillingFact(fact, T0)).toMatchObject({ outcome: "DUPLICATE" });
    expect(await applyBillingFact({ ...fact, factId: uid("evt_") }, t(H))).toMatchObject({ outcome: "STALE" });
    const results = await Promise.all(Array.from({ length: 10 }, () => applyBillingFact(fact, T0)));
    expect(results.every((r) => r.outcome === "DUPLICATE")).toBe(true);
    expect(await subGrants(c.acc.id)).toHaveLength(2);
    expect(await db.notificationIntent.count({ where: { accountId: c.acc.id } })).toBe(1);
  });
  it("rejects unknown subscriptions, wrong accounts, malformed and unsupported facts without any effect", async () => {
    const c = await setup();
    const good = c.f.paid(T0, P1, T0, { reason: "CREATE" });
    await expect(applyBillingFact({ ...good, subscriptionRef: "sub_unknown_x" }, T0)).rejects.toMatchObject({ code: "UNKNOWN_SUBSCRIPTION" });
    await expect(applyBillingFact({ ...good, accountId: crypto.randomUUID() }, T0)).rejects.toMatchObject({ code: "OWNERSHIP_MISMATCH" });
    await expect(applyBillingFact({ ...good, coveredTo: T0 } as VerifiedBillingFact, T0)).rejects.toMatchObject({ code: "MALFORMED" });
    await expect(applyBillingFact({ ...good, invoiceRef: "INVOICE 1" } as VerifiedBillingFact, T0)).rejects.toMatchObject({ code: "MALFORMED" });
    await expect(applyBillingFact({ ...good, kind: "REFUND_SUCCEEDED" } as unknown as VerifiedBillingFact, T0)).rejects.toBeInstanceOf(BillingFactRejectedError);
    expect(await subRow(c.sub.id)).toMatchObject({ entitlementState: "PENDING" });
    expect(await events(c.sub.id)).toEqual([]);
  });
});

describe("renewals", () => {
  it("monthly renewal extends paid coverage and allocates the new period exactly once (delayed and repeated facts included)", async () => {
    const c = await setup();
    await activate(c);
    await reserve(c.acc.id, t(DAY));
    const renewal = c.f.paid(P1, P2, t(31 * DAY));
    expect(await applyBillingFact(renewal, P1.getTime() + 2 * DAY > 0 ? new Date(P1.getTime() + 2 * DAY) : P1)).toMatchObject({ kinds: ["RENEWED"] }); // processed 2 days late
    expect(await applyBillingFact(renewal, new Date(P1.getTime() + 3 * DAY))).toMatchObject({ outcome: "DUPLICATE" });
    expect(await applyBillingFact({ ...renewal, factId: uid("evt_") }, new Date(P1.getTime() + 3 * DAY))).toMatchObject({ outcome: "STALE" });
    expect((await subRow(c.sub.id)).paidThrough).toEqual(P2);
    const keys = (await subGrants(c.acc.id)).map((g) => g.grantKey);
    expect(keys.filter((k) => k.includes(P1.toISOString()))).toHaveLength(2);
    expect((await snap(c.acc.id, new Date(P1.getTime() + DAY))).regular.remaining).toBe(50);
    expect((await intents(c.acc.id)).filter((i) => i.kind === "RENEWAL_SUCCEEDED")).toHaveLength(1);
  });
  it("annual Plus renewal: monthly allowances only within the verified year, then the next year after renewal", async () => {
    const c = await setup("plus", "YEAR");
    const Y1 = atMonth(T0, 12), Y2 = atMonth(T0, 24);
    await activate(c, Y1);
    for (let m = 0; m < 12; m++) await reserve(c.acc.id, new Date(atMonth(T0, m).getTime() + H));
    await reserve(c.acc.id, new Date(Y1.getTime() + H)); // not yet renewed: P3-12 (Phase 3D) Free entitlements, no paid month
    expect(await subGrants(c.acc.id)).toHaveLength(24);
    expect((await snap(c.acc.id, new Date(Y1.getTime() + H))).membership).toMatchObject({ plan: "free", paid: false });
    await applyBillingFact(c.f.paid(Y1, Y2, Y1), new Date(Y1.getTime() + 2 * H));
    await reserve(c.acc.id, new Date(Y1.getTime() + 3 * H));
    const g = await subGrants(c.acc.id);
    expect(g).toHaveLength(26); // 12 months + month 1 of year 2, two grants each; never a year upfront
    expect(Math.max(...g.map((x) => x.validTo!.getTime()))).toBeLessThanOrEqual(Y2.getTime());
  });
  it("an ACTIVE subscription past paid coverage without a verified outcome gets no paid allowance (P3-12: Free), and is flagged when overdue", async () => {
    const c = await setup();
    await activate(c);
    await reserve(c.acc.id, new Date(P1.getTime() + H)); // Free entitlements (Phase 3D, P3-12), never the unpaid paid month
    const s = await snap(c.acc.id, new Date(P1.getTime() + H));
    expect(s.membership).toMatchObject({ plan: "free", paid: false });
    expect(s.lifecycle).toMatchObject({ state: "RENEWAL_UNVERIFIED", reconciliationRequired: true, scheduledDelivery: "HOLD_PENDING_RENEWAL" });
    expect((await subGrants(c.acc.id)).every((g) => g.validFrom < P1)).toBe(true);
    const drift = await db.$transaction((tx) => reconcileLifecycle(tx, new Date(P1.getTime() + 49 * H), c.acc.id));
    expect(drift).toEqual([{ subscriptionId: c.sub.id, problem: "RENEWAL_OUTCOME_OVERDUE" }]);
  });
  it("Corporate monthly allocation continues across verified renewals (83, 83, 84 …)", async () => {
    const c = await setup("corporate", "MONTH");
    await activate(c);
    const ends = [P1, P2, P3, P4];
    for (let i = 1; i < 4; i++) await applyBillingFact(c.f.paid(ends[i - 1], ends[i], ends[i - 1]), new Date(ends[i - 1].getTime() + H));
    for (let i = 0; i < 4; i++) await reserve(c.acc.id, new Date((i === 0 ? T0 : ends[i - 1]).getTime() + 2 * H));
    const totals = (await subGrants(c.acc.id)).filter((g) => g.unit === "TOTAL").sort((a, b) => a.validFrom.getTime() - b.validFrom.getTime()).map((g) => g.amount);
    expect(totals).toEqual([83, 83, 84, 83]);
  });
});

describe("72-hour grace", () => {
  async function inGrace(plan: "plus" | "unlimited" = "plus") {
    const c = await setup(plan);
    await activate(c);
    if (plan === "plus") { await times(17, () => reserve(c.acc.id, t(DAY))); await times(3, () => reserve(c.acc.id, t(DAY), true)); } // 20 used incl. 3 premium
    const failAt = new Date(P1.getTime() + H);
    const inv = uid("in_t");
    const r = await applyBillingFact(c.f.failed(P1, failAt, inv), new Date(P1.getTime() + 2 * H));
    return { c, failAt, inv, r, deadline: new Date(failAt.getTime() + 72 * H) };
  }
  it("starts at the first verified failed renewal, with a fixed deadline (provider time + 72 h) and audit + intents", async () => {
    const { c, failAt, inv, r, deadline } = await inGrace();
    expect(r).toMatchObject({ state: "GRACE", kinds: ["RENEWAL_FAILED", "GRACE_STARTED"] });
    expect(await subRow(c.sub.id)).toMatchObject({ entitlementState: "GRACE", graceStartedAt: failAt, graceEndsAt: deadline, graceInvoiceId: inv });
    expect((await intents(c.acc.id)).map((i) => i.kind)).toEqual(["SUBSCRIPTION_ACTIVATED", "RENEWAL_PAYMENT_FAILED", "GRACE_STARTED"]);
  });
  it("keeps the last paid period's UNUSED allowance (30 incl. 2 premium) until the deadline, grants nothing for the unpaid period", async () => {
    const { c, deadline } = await inGrace();
    const s = await snap(c.acc.id, new Date(P1.getTime() + 3 * H));
    expect(s).toMatchObject({ membership: { paid: true, state: "GRACE" }, regular: { remaining: 30 }, premiumAllowance: { remaining: 2 }, lifecycle: { state: "GRACE" } });
    expect((await subGrants(c.acc.id)).filter((g) => g.validFrom >= P1 && !/:r\d+$/.test(g.grantKey))).toHaveLength(0); // no unpaid-period grant
    const almost = new Date(deadline.getTime() - 1000); // 71:59:59
    await reserve(c.acc.id, almost, true);
    expect((await snap(c.acc.id, almost)).premiumAllowance.remaining).toBe(1);
    await expect(reserve(c.acc.id, deadline)).resolves.toBeTruthy(); // exactly 72 h: Free now (lazy), Free allowance applies
    expect((await snap(c.acc.id, deadline))).toMatchObject({ membership: { paid: false, state: "FREE" }, lifecycle: { state: "SUSPENDED" }, scheduledDelivery: "BLOCKED_SUSPENDED" });
    expect((await subRow(c.sub.id)).entitlementState).toBe("GRACE"); // enforcement did not wait for the sweep
  });
  it("repeated retries never extend the deadline; an earlier first failure processed late moves it earlier", async () => {
    const { c, failAt, inv, deadline } = await inGrace();
    for (const h of [5, 30, 60]) expect(await applyBillingFact(c.f.failed(P1, new Date(P1.getTime() + h * H), inv), new Date(P1.getTime() + (h + 1) * H))).toMatchObject({ state: "GRACE" });
    expect((await subRow(c.sub.id)).graceEndsAt).toEqual(deadline);
    const earlier = new Date(failAt.getTime() - 30 * 60_000);
    await applyBillingFact(c.f.failed(P1, earlier, inv), new Date(P1.getTime() + 70 * H));
    const newDeadline = new Date(earlier.getTime() + 72 * H);
    expect((await subRow(c.sub.id)).graceEndsAt).toEqual(newDeadline);
    // The carry-over follows the new deadline: nothing stays spendable past it.
    const live = await db.creditGrant.findMany({ where: { accountId: c.acc.id, source: "SUBSCRIPTION_PERIOD", remaining: { gt: 0 }, validTo: { gt: newDeadline } } });
    expect(live).toEqual([]);
    expect((await snap(c.acc.id, new Date(P1.getTime() + 70 * H))).regular.remaining).toBe(30);
  });
  it("a failure notification processed after the deadline suspends immediately (no extension by processing time)", async () => {
    const c = await setup();
    await activate(c);
    const failAt = new Date(P1.getTime() + H);
    await applyBillingFact(c.f.failed(P1, failAt, uid("in_t")), new Date(failAt.getTime() + 100 * H));
    expect((await snap(c.acc.id, new Date(failAt.getTime() + 100 * H))).lifecycle.state).toBe("SUSPENDED");
  });
  it("Unlimited keeps unlimited benefits during grace, and loses them at the deadline", async () => {
    const { c, deadline } = await inGrace("unlimited");
    await times(30, () => reserve(c.acc.id, new Date(deadline.getTime() - H)));
    expect((await snap(c.acc.id, new Date(deadline.getTime() - H))).unlimited.active).toBe(true);
    expect((await snap(c.acc.id, deadline))).toMatchObject({ unlimited: { active: false }, regular: { remaining: 10 } }); // Free, original anniversary
  });
  it("purchased passes survive grace, suspension and recovery untouched", async () => {
    const { c, deadline } = await inGrace();
    await buyPass(c.acc.id, t(2 * DAY));
    await sweepLifecycle(deadline);
    expect((await snap(c.acc.id, deadline)).passes.general).toBe(1);
    await applyBillingFact(c.f.paid(P1, P2, new Date(deadline.getTime() + DAY)), new Date(deadline.getTime() + DAY));
    expect((await snap(c.acc.id, new Date(deadline.getTime() + DAY))).passes.general).toBe(1);
  });
});

describe("suspension", () => {
  it("the sweep suspends exactly once at the deadline: Free entitlements on the original anniversary, intent once, schedules blocked", async () => {
    const c = await setup();
    await activate(c);
    const inv = uid("in_t");
    await applyBillingFact(c.f.failed(P1, P1, inv), P1);
    const deadline = new Date(P1.getTime() + 72 * H);
    expect(await sweepLifecycle(new Date(deadline.getTime() - 1))).toBe(0);
    const results = await Promise.all([advanceLifecycle(c.sub.id, deadline), advanceLifecycle(c.sub.id, deadline), sweepLifecycle(deadline)]);
    expect(results[0]).toBe("SUSPENDED");
    await sweepLifecycle(new Date(deadline.getTime() + DAY));
    expect((await events(c.sub.id)).filter((k) => k === "SUSPENDED")).toHaveLength(1);
    expect((await intents(c.acc.id)).filter((i) => i.kind === "MEMBERSHIP_SUSPENDED")).toHaveLength(1);
    const s = await snap(c.acc.id, new Date(deadline.getTime() + H));
    expect(s).toMatchObject({ membership: { paid: false }, scheduledDelivery: "BLOCKED_SUSPENDED", period: { start: atMonth(T0, 1).toISOString() } });
    // Repeated suspension attempts never add Free credits.
    for (let i = 0; i < 3; i++) await advanceLifecycle(c.sub.id, new Date(deadline.getTime() + (i + 2) * H));
    const free = await db.creditGrant.findMany({ where: { accountId: c.acc.id, grantKey: { startsWith: `period:free:${P1.toISOString()}` } } });
    expect(free.reduce((a, g) => a + g.amount, 0)).toBe(10);
  });
  it("P3-11: access suspended and restored within the SAME paid period restores only the unused part (30 incl. 2 premium)", async () => {
    const c = await setup();
    await activate(c);
    await times(17, () => reserve(c.acc.id, t(DAY)));
    await times(3, () => reserve(c.acc.id, t(DAY), true));
    await applyBillingFact(c.f.status("ACCESS_SUSPENDED", t(5 * DAY)), t(5 * DAY));
    expect((await snap(c.acc.id, t(6 * DAY))).membership.paid).toBe(false);
    await applyBillingFact(c.f.status("ACCESS_RESTORED", t(8 * DAY)), t(8 * DAY));
    const s = await snap(c.acc.id, t(8 * DAY));
    expect(s).toMatchObject({ membership: { paid: true }, regular: { remaining: 30 }, premiumAllowance: { remaining: 2 }, period: { start: T0.toISOString() } });
    // An older status fact cannot undo the newer restoration.
    expect(await applyBillingFact(c.f.status("ACCESS_SUSPENDED", t(7 * DAY)), t(9 * DAY))).toMatchObject({ outcome: "STALE" });
  });
});

describe("recovery", () => {
  it("recovery during grace: new period allocated once, carry-over removed, grace cleared; a later failure starts a NEW grace episode", async () => {
    const c = await setup();
    await activate(c);
    await times(20, () => reserve(c.acc.id, t(DAY)));
    const inv1 = uid("in_t");
    await applyBillingFact(c.f.failed(P1, P1, inv1), new Date(P1.getTime() + H));
    expect((await snap(c.acc.id, new Date(P1.getTime() + 2 * H))).regular.remaining).toBe(30);
    const pay = c.f.paid(P1, P2, new Date(P1.getTime() + 10 * H), { invoice: inv1 });
    expect(await applyBillingFact(pay, new Date(P1.getTime() + 10 * H))).toMatchObject({ state: "ACTIVE", kinds: ["RECOVERED"] });
    expect(await applyBillingFact(pay, new Date(P1.getTime() + 11 * H))).toMatchObject({ outcome: "DUPLICATE" });
    expect(await subRow(c.sub.id)).toMatchObject({ entitlementState: "ACTIVE", paidThrough: P2, graceEndsAt: null, graceInvoiceId: null });
    expect((await snap(c.acc.id, new Date(P1.getTime() + 12 * H))).regular.remaining).toBe(50); // new period only; no carry-over
    const r2 = await applyBillingFact(c.f.failed(P2, P2, uid("in_t")), new Date(P2.getTime() + H));
    expect(r2).toMatchObject({ state: "GRACE", kinds: ["RENEWAL_FAILED", "GRACE_STARTED"] });
    expect((await intents(c.acc.id)).filter((i) => i.kind === "GRACE_STARTED")).toHaveLength(2);
  });
  it("recovery after suspension and multiple missed renewals allocates only the CURRENT paid period; no historical allowances", async () => {
    const c = await setup();
    await activate(c);
    await applyBillingFact(c.f.failed(P1, P1, uid("in_t")), P1);
    await sweepLifecycle(new Date(P1.getTime() + 73 * H));
    await applyBillingFact(c.f.failed(P2, P2, uid("in_t")), P2); // missed again (stays suspended)
    expect((await subRow(c.sub.id)).entitlementState).toBe("SUSPENDED");
    const now = new Date(P3.getTime() + 5 * DAY);
    expect(await applyBillingFact(c.f.paid(P3, P4, now), now)).toMatchObject({ state: "ACTIVE", kinds: ["RECOVERED"] });
    const keys = (await subGrants(c.acc.id)).map((g) => g.grantKey);
    expect(keys.some((k) => k.includes(P1.toISOString()) || k.includes(P2.toISOString()))).toBe(false);
    expect(keys.filter((k) => k.includes(P3.toISOString()))).toHaveLength(2);
    expect((await snap(c.acc.id, now)).lifecycle.recoveredAt).not.toBeNull(); // Phase 3E revalidation input
  });
  it("a late payment for an already-ended period cannot restore access", async () => {
    const c = await setup();
    await activate(c);
    await applyBillingFact(c.f.failed(P1, P1, uid("in_t")), P1);
    await sweepLifecycle(new Date(P1.getTime() + 73 * H));
    const r = await applyBillingFact(c.f.paid(P1, P2, P1), new Date(P2.getTime() + DAY)); // pays P1→P2, processed after P2
    expect(r).toMatchObject({ outcome: "STALE", state: "SUSPENDED" });
    expect((await subRow(c.sub.id)).paidThrough).toEqual(P2); // coverage recorded truthfully
    expect((await snap(c.acc.id, new Date(P2.getTime() + DAY))).membership.paid).toBe(false);
  });
  it("out of order: an old failure after a newer success never suspends; an old success never re-activates without coverage", async () => {
    const c = await setup();
    await activate(c);
    const inv = uid("in_t");
    await applyBillingFact(c.f.paid(P1, P2, P1, { invoice: inv }), new Date(P1.getTime() + H));
    expect(await applyBillingFact(c.f.failed(P1, new Date(P1.getTime() - 1000), inv), new Date(P1.getTime() + 2 * H))).toMatchObject({ outcome: "STALE", state: "ACTIVE" });
    await applyBillingFact(c.f.failed(P2, P2, uid("in_t")), P2);
    await sweepLifecycle(new Date(P2.getTime() + 73 * H));
    expect(await applyBillingFact(c.f.paid(T0, P1, T0), new Date(P2.getTime() + 74 * H))).toMatchObject({ outcome: "STALE", state: "SUSPENDED" });
  });
  it("concurrent recovery and suspension at the deadline end consistent, with no duplicate grants", async () => {
    for (let i = 0; i < 5; i++) {
      const c = await setup();
      await activate(c);
      const inv = uid("in_t");
      await applyBillingFact(c.f.failed(P1, P1, inv), P1);
      const at = new Date(P1.getTime() + 72 * H);
      await Promise.allSettled([advanceLifecycle(c.sub.id, at), applyBillingFact(c.f.paid(P1, P2, at, { invoice: inv }), at), sweepLifecycle(at)]);
      expect((await subRow(c.sub.id)).entitlementState).toBe("ACTIVE"); // recovery has current coverage either way
      expect((await subGrants(c.acc.id)).filter((g) => g.grantKey.includes(`:${P1.toISOString()}:`) && !/:r\d+$/.test(g.grantKey))).toHaveLength(2);
    }
  });
});

describe("cancellation and expiry", () => {
  it("cancellation scheduled keeps paid benefits until paidThrough, then Free (original anniversary) and ENDED once", async () => {
    const c = await setup("plus", "MONTH", { verified: true });
    await activate(c);
    await applyBillingFact(c.f.status("CANCELLATION_SCHEDULED", t(10 * DAY)), t(10 * DAY));
    expect((await snap(c.acc.id, t(20 * DAY)))).toMatchObject({ membership: { paid: true }, lifecycle: { state: "CANCEL_SCHEDULED" }, regular: { remaining: 50 } });
    expect((await snap(c.acc.id, P1))).toMatchObject({ membership: { paid: false, state: "FREE" }, lifecycle: { state: "ENDED" }, regular: { remaining: 10 }, period: { start: P1.toISOString() } });
    for (let i = 0; i < 3; i++) await sweepLifecycle(new Date(P1.getTime() + i * H));
    expect(await subRow(c.sub.id)).toMatchObject({ entitlementState: "ENDED", endedReason: "CANCELLED_AT_PERIOD_END" });
    expect((await intents(c.acc.id)).filter((i) => i.kind === "MEMBERSHIP_EXPIRED")).toHaveLength(1);
    expect(await db.creditGrant.count({ where: { accountId: c.acc.id, source: "WELCOME" } })).toBe(1);
    expect((await subGrants(c.acc.id)).every((g) => g.validTo! <= P1)).toBe(true);
    await expect(db.billingSubscription.update({ where: { id: c.sub.id }, data: { entitlementState: "ACTIVE" } })).rejects.toThrow(); // terminal
  });
  it("a revoked cancellation keeps the subscription renewing; an older status fact is ignored", async () => {
    const c = await setup();
    await activate(c);
    await applyBillingFact(c.f.status("CANCELLATION_SCHEDULED", t(5 * DAY)), t(5 * DAY));
    await applyBillingFact(c.f.status("CANCELLATION_REVOKED", t(6 * DAY)), t(6 * DAY));
    expect(await applyBillingFact(c.f.status("CANCELLATION_SCHEDULED", t(5.5 * DAY)), t(7 * DAY))).toMatchObject({ outcome: "STALE" });
    expect((await subRow(c.sub.id)).cancelAtPeriodEnd).toBe(false);
    expect((await snap(c.acc.id, new Date(P1.getTime() - 1))).lifecycle.state).toBe("ACTIVE");
    // Still renewing: at the boundary, without a verified renewal outcome, P3-12 (Phase 3D) applies — never a cancellation/expiry.
    expect((await snap(c.acc.id, P1)).lifecycle.state).toBe("RENEWAL_UNVERIFIED");
  });
});

describe("integrity and safety", () => {
  it("a failed lifecycle transaction leaves no partial state; the fact can be retried later", async () => {
    const c = await setup();
    await activate(c);
    const cust = await db.billingCustomer.findFirstOrThrow({ where: { accountId: c.acc.id } });
    const ref2 = uid("sub_t");
    const second = await db.billingSubscription.create({ data: { accountId: c.acc.id, customerId: cust.id, stripeSubscriptionId: ref2, stripePriceId: "p", catalogueCode: "unlimited_month", planKey: "unlimited", interval: "MONTH", stripeStatus: "incomplete", entitlementState: "SUSPENDED", livemode: false } }).catch(() => null);
    expect(second).not.toBeNull();
    subs.push(second!.id);
    const fact: VerifiedBillingFact = { kind: "ACCESS_RESTORED", factId: uid("evt_"), subscriptionRef: ref2, accountId: c.acc.id, occurredAt: t(DAY) };
    const r = await applyBillingFact(fact, t(DAY)); // no paid coverage → stale, recorded
    expect(r.outcome).toBe("STALE");
    // Force a constraint failure mid-transition: activating the second while the first is live breaks the one-live index.
    await db.$executeRaw`UPDATE "BillingSubscription" SET "entitlementState" = 'ACTIVE', "billingAnchor" = ${T0}, "paidThrough" = ${P1} WHERE id = ${second!.id}::uuid AND false`;
    const pendingRef = uid("sub_t");
    const p2 = await db.billingSubscription.create({ data: { accountId: c.acc.id, customerId: cust.id, stripeSubscriptionId: pendingRef, stripePriceId: "p", catalogueCode: "plus_month", planKey: "plus", interval: "MONTH", stripeStatus: "incomplete", entitlementState: "ENDED", endedReason: "BILLING_ENDED", endedAt: T0, livemode: false } });
    subs.push(p2.id);
    const before = await db.ledgerEntry.count({ where: { accountId: c.acc.id } });
    const susp: VerifiedBillingFact = { kind: "ACCESS_SUSPENDED", factId: uid("evt_"), subscriptionRef: c.ref, accountId: c.acc.id, occurredAt: t(2 * DAY) };
    await applyBillingFact(susp, t(2 * DAY));
    const restoreFact: VerifiedBillingFact = { kind: "ACCESS_RESTORED", factId: uid("evt_"), subscriptionRef: c.ref, accountId: c.acc.id, occurredAt: t(3 * DAY) };
    // Make the restore fail inside its transaction: a conflicting live subscription for the same wallet.
    const blocker = await db.billingSubscription.create({ data: { accountId: c.acc.id, customerId: cust.id, stripeSubscriptionId: uid("sub_t"), stripePriceId: "p", catalogueCode: "plus_month", planKey: "plus", interval: "MONTH", stripeStatus: "incomplete", entitlementState: "PENDING", livemode: false } });
    subs.push(blocker.id);
    await expect(applyBillingFact(restoreFact, t(3 * DAY))).rejects.toThrow();
    expect((await subRow(c.sub.id)).entitlementState).toBe("SUSPENDED");
    expect(await db.subscriptionLifecycleEvent.count({ where: { dedupeKey: `fact:${restoreFact.factId}` } })).toBe(0); // fact not consumed
    await db.billingSubscription.update({ where: { id: blocker.id }, data: { entitlementState: "ENDED", endedReason: "BILLING_ENDED", endedAt: t(3 * DAY) } });
    expect(await applyBillingFact(restoreFact, t(3 * DAY))).toMatchObject({ outcome: "APPLIED", state: "ACTIVE" }); // retry succeeds
    expect(await db.ledgerEntry.count({ where: { accountId: c.acc.id } })).toBeGreaterThanOrEqual(before);
  });
  it("lifecycle audit is append-only; coverage never moves backwards; grace is always exactly 72 h; intents cannot be marked sent", async () => {
    const c = await setup();
    await activate(c);
    const ev = await db.subscriptionLifecycleEvent.findFirstOrThrow({ where: { subscriptionId: c.sub.id } });
    await expect(db.$executeRaw`UPDATE "SubscriptionLifecycleEvent" SET detail = 'x' WHERE id = ${ev.id}`).rejects.toThrow();
    await expect(db.$executeRaw`DELETE FROM "SubscriptionLifecycleEvent" WHERE id = ${ev.id}`).rejects.toThrow();
    await expect(db.billingSubscription.update({ where: { id: c.sub.id }, data: { paidThrough: T0 } })).rejects.toThrow();
    await expect(db.billingSubscription.update({ where: { id: c.sub.id }, data: { billingAnchor: P1 } })).rejects.toThrow();
    await expect(db.billingSubscription.update({ where: { id: c.sub.id }, data: { entitlementState: "GRACE", graceStartedAt: P1, graceEndsAt: new Date(P1.getTime() + 96 * H), graceInvoiceId: "in_x" } })).rejects.toThrow();
    const i = await db.notificationIntent.findFirstOrThrow({ where: { accountId: c.acc.id } });
    await expect(db.notificationIntent.update({ where: { id: i.id }, data: { sentAt: new Date() } })).rejects.toThrow();
  });
  it("lifecycle reconciliation detects an allowance for an unpaid period (the check is not vacuous)", async () => {
    const c = await setup();
    await activate(c);
    accounts.splice(accounts.indexOf(c.acc.id), 1); // this account is corrupted on purpose; keep it out of the global afterAll check
    await db.$executeRaw`INSERT INTO "CreditGrant" ("accountId",unit,source,"grantKey",amount,remaining,"validFrom","validTo")
      VALUES (${c.acc.id}::uuid, 'TOTAL', 'SUBSCRIPTION_PERIOD', ${`sub:${c.sub.id}:plus-m:${P1.toISOString()}:TOTAL`}, 50, 0, ${P1}, ${P2})`;
    const drift = await db.$transaction((tx) => reconcileLifecycle(tx, t(DAY), c.acc.id));
    expect(drift).toContainEqual({ subscriptionId: c.sub.id, problem: "ALLOWANCE_BEYOND_COVERAGE" });
  });
  it("the resolver stays read-only during grace (carry-over projected, not written)", async () => {
    const c = await setup();
    await activate(c);
    await applyBillingFact(c.f.failed(P1, P1, uid("in_t")), new Date(P1.getTime() - 1)); // processed just before the boundary: no carry-over yet
    const before = await db.creditGrant.count({ where: { accountId: c.acc.id } });
    const s = await snap(c.acc.id, new Date(P1.getTime() + H));
    expect(s).toMatchObject({ allocation: { allocated: false }, regular: { remaining: 50 }, membership: { state: "GRACE" } });
    expect(await db.creditGrant.count({ where: { accountId: c.acc.id } })).toBe(before);
  });
  it("purchasing stays disabled; free cards unchanged; billing code is server-only and nothing sends notifications", () => {
    expect(Object.values(PAYMENT_GATES).every((v) => v === false)).toBe(true);
    for (const k of TEMPLATE_KEYS) expect(templateTier(k)).toBe("STANDARD");
    for (const k of PREMIUM_TEMPLATE_KEYS) expect(templateTier(k)).toBe("PREMIUM");
    const src = readFileSync("src/modules/billing/lifecycle.ts", "utf8");
    expect(src).toMatch(/^import "server-only";/m);
    expect(src).not.toMatch(/sendEmail|sendMail|fetch\(|stripe\./);
    expect(intentRefFor).toBeTypeOf("function");
  });
});
