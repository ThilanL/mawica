import { readFileSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { reconcile, reserveCredits } from "@/modules/wallet/engine";
import { ensureWallet } from "@/modules/wallet/wallet";
import { grantPremiumPasses, reconcilePasses } from "@/modules/wallet/passes";
import { resolveEntitlements } from "@/modules/wallet/resolver";
import { advanceLifecycle, applyBillingFact, BillingFactRejectedError, reconcileLifecycle, type VerifiedBillingFact } from "@/modules/billing/lifecycle";
import { cancelSubscriptionChange, requestSubscriptionChange, SwitchRejectedError, type SwitchTarget } from "@/modules/billing/switching";
import { PAYMENT_GATES } from "@/modules/billing/flags";

// Stripe Phase 3D. Controlled clocks only; simulated VERIFIED billing facts; no Stripe call anywhere.
const T0 = new Date("2027-05-10T00:00:00.000Z");
const H = 3_600_000, DAY = 24 * H;
const t = (ms: number) => new Date(T0.getTime() + ms);
function atMonth(anchor: Date, n: number) {
  const total = anchor.getUTCMonth() + n; const y = anchor.getUTCFullYear() + Math.floor(total / 12); const m = ((total % 12) + 12) % 12;
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m, Math.min(anchor.getUTCDate(), last), anchor.getUTCHours(), anchor.getUTCMinutes(), anchor.getUTCSeconds()));
}
const P1 = atMonth(T0, 1), P2 = atMonth(T0, 2), Y1 = atMonth(T0, 12);
const accounts: string[] = [];
let n = 0;
const uid = (p: string) => `${p}${Date.now().toString(36)}${(++n).toString(36)}`;
const rk = () => uid("req_").replace(/[^A-Za-z0-9_-]/g, "");

type Plan = "plus" | "unlimited" | "corporate";
async function setup(plan: Plan = "plus", interval: "MONTH" | "YEAR" = "MONTH", walletAt = T0, verified = false) {
  const id = crypto.randomUUID();
  const u = { id, email: `${id}@switching.example.test`, emailVerified: verified }; // the welcome gift needs a verified email
  await db.user.create({ data: { id, name: "", email: u.email, emailVerified: verified } });
  const acc = await db.$transaction((tx) => ensureWallet(tx, u, walletAt));
  const cust = await db.billingCustomer.create({ data: { accountId: acc.id, stripeCustomerRef: uid("cus_t"), livemode: false } });
  const ref = uid("sub_t");
  const sub = await db.billingSubscription.create({ data: { accountId: acc.id, customerId: cust.id, stripeSubscriptionId: ref, stripePriceId: `price_t_${plan}`, catalogueCode: `${plan}_${interval === "MONTH" ? "month" : "year"}`, planKey: plan, interval, stripeStatus: "incomplete", entitlementState: "PENDING", livemode: false } });
  accounts.push(acc.id);
  const base = { subscriptionRef: ref, accountId: acc.id };
  const f = {
    paid: (from: Date, to: Date, at: Date, reason: "CREATE" | "CYCLE" = "CYCLE"): VerifiedBillingFact => ({ ...base, kind: "PAYMENT_SUCCEEDED", factId: uid("evt_"), invoiceRef: uid("in_t"), billingReason: reason, coveredFrom: from, coveredTo: to, occurredAt: at }),
    failed: (periodStart: Date, at: Date, invoice = uid("in_t")): VerifiedBillingFact => ({ ...base, kind: "PAYMENT_FAILED", factId: uid("evt_"), invoiceRef: invoice, billingReason: "CYCLE", periodStart, occurredAt: at }),
    status: (kind: "CANCELLATION_SCHEDULED" | "CANCELLATION_REVOKED" | "ACCESS_SUSPENDED" | "ACCESS_RESTORED", at: Date): VerifiedBillingFact => ({ ...base, kind, factId: uid("evt_"), occurredAt: at }),
    settled: (changeRef: string, amountMinor: number, from: Date, to: Date, at: Date, extra: { id?: string; currency?: string } = {}): VerifiedBillingFact => ({ ...base, kind: "CHANGE_SETTLED", factId: extra.id ?? uid("evt_"), changeRef, invoiceRef: uid("in_t"), amountMinor, currency: extra.currency ?? "aud", coveredFrom: from, coveredTo: to, occurredAt: at }),
    changeFailed: (changeRef: string, at: Date): VerifiedBillingFact => ({ ...base, kind: "CHANGE_PAYMENT_FAILED", factId: uid("evt_"), changeRef, invoiceRef: uid("in_t"), occurredAt: at }),
    changePending: (changeRef: string, at: Date): VerifiedBillingFact => ({ ...base, kind: "CHANGE_PAYMENT_PENDING", factId: uid("evt_"), changeRef, invoiceRef: uid("in_t"), occurredAt: at }),
  };
  return { acc, sub, ref, f };
}
type Ctx = Awaited<ReturnType<typeof setup>>;
const activate = (c: Ctx, to = P1, from = T0) => applyBillingFact(c.f.paid(from, to, from, "CREATE"), from);
const request = (c: Ctx, target: SwitchTarget, now: Date, key = rk()) => requestSubscriptionChange({ accountId: c.acc.id, subscriptionId: c.sub.id, target, requestKey: key, now });
const subRow = (id: string) => db.billingSubscription.findUniqueOrThrow({ where: { id } });
const change = (id: string) => db.subscriptionChange.findUniqueOrThrow({ where: { id } });
const changes = (subId: string) => db.subscriptionChange.findMany({ where: { subscriptionId: subId }, orderBy: { createdAt: "asc" } });
const snap = (accountId: string, now: Date) => db.$transaction((tx) => resolveEntitlements(tx, accountId, now));
const reserve = async (accountId: string, now: Date, premium = false, key = uid("r")) => {
  const a = await db.creditAccount.findUniqueOrThrow({ where: { id: accountId }, select: { id: true, planKey: true, periodAnchor: true } });
  return db.$transaction((tx) => reserveCredits(tx, a, { key, request: { key }, premium, now }));
};
async function times(k: number, fn: () => Promise<unknown>) { for (let i = 0; i < k; i++) await fn(); }
const liveSubGrants = (accountId: string, now: Date) => db.creditGrant.findMany({ where: { accountId, source: "SUBSCRIPTION_PERIOD", remaining: { gt: 0 }, validFrom: { lte: now }, validTo: { gt: now } } });
async function buyPass(accountId: string, at: Date) {
  const o = await db.billingOrder.create({ data: { accountId, kind: "PREMIUM_PASS", catalogueCode: "premium_card", amountTotal: 299, status: "PAID", idempotencyKey: uid("o"), requestHash: "h", livemode: false } });
  return (await db.$transaction((tx) => grantPremiumPasses(tx, { orderId: o.id, paidAt: at, actor: { type: "SYSTEM", id: "vitest" } })))[0];
}
const rejects = async (p: Promise<unknown>, code: string) => { const e = await p.then(() => null, (x) => x); expect(e).toBeInstanceOf(SwitchRejectedError); expect((e as SwitchRejectedError).code).toBe(code); };

afterAll(async () => {
  const drift = await db.$transaction(async (tx) => (await Promise.all(accounts.map((a) => reconcile(tx, a)))).flat());
  const passDrift = await db.$transaction(async (tx) => (await Promise.all(accounts.map((a) => reconcilePasses(tx, a)))).flat());
  const life = await db.$transaction(async (tx) => (await Promise.all(accounts.map((a) => reconcileLifecycle(tx, t(400 * DAY), a)))).flat());
  expect(drift).toEqual([]);
  expect(passDrift).toEqual([]);
  expect(life.filter((d) => d.problem === "ALLOWANCE_BEYOND_COVERAGE" || d.problem === "CHANGE_PLAN_MISMATCH")).toEqual([]);
  await db.$disconnect();
});

describe("P3-3 Free → paid activation", () => {
  it("Free sends used in the current Free period are deducted once from the first paid period (6 used → 44); premium and welcome untouched", async () => {
    const c = await setup("plus", "MONTH", t(-5 * DAY), true);
    await times(6, () => reserve(c.acc.id, t(-4 * DAY)));
    await activate(c);
    const s = await snap(c.acc.id, t(H));
    expect(s.membership).toMatchObject({ plan: "plus", paid: true });
    expect(s).toMatchObject({ regular: { remaining: 44 }, premiumAllowance: { remaining: 5 }, welcome: { available: 1 } });
    const [a] = await changes(c.sub.id);
    expect(a).toMatchObject({ kind: "ACTIVATION", status: "APPLIED", fromPlan: "free", toPlan: "plus", carryTotal: 6, carryPremium: 0 });
    expect(a.carryPeriodStart).toEqual(T0);
    // exactly once: the next paid period is the full allowance
    await applyBillingFact(c.f.paid(P1, P2, P1), t(31 * DAY + H));
    expect((await snap(c.acc.id, new Date(P1.getTime() + 2 * H))).regular.remaining).toBe(50);
    // duplicate activation fact never records a second activation change
    await applyBillingFact(c.f.paid(T0, P1, T0, "CREATE"), t(2 * H));
    expect((await changes(c.sub.id)).filter((x) => x.kind === "ACTIVATION")).toHaveLength(1);
  });
  it("no Free usage → the full paid allowance; no duplicate Free allowance after activation", async () => {
    const c = await setup();
    await activate(c);
    expect((await snap(c.acc.id, t(H))).regular.remaining).toBe(50);
    await reserve(c.acc.id, t(H));
    expect(await db.creditGrant.count({ where: { accountId: c.acc.id, source: "PLAN_PERIOD", remaining: { gt: 0 }, validTo: { gt: t(H) } } })).toBe(0);
  });
});

describe("Plus → Unlimited upgrade (applies only after verified settlement)", () => {
  it("a request changes nothing; a verified CHARGE settles it with the anchor kept and Plus grants taken out", async () => {
    const c = await setup();
    await activate(c);
    await times(3, () => reserve(c.acc.id, t(2 * DAY)));
    const ch = await request(c, { plan: "unlimited" }, t(3 * DAY));
    expect(ch).toMatchObject({ kind: "UPGRADE", status: "AWAITING_SETTLEMENT", effectiveMode: "IMMEDIATE" });
    const before = await snap(c.acc.id, t(3 * DAY));
    expect(before.membership.plan).toBe("plus");
    expect(before.unlimited.active).toBe(false);
    expect(before.pendingChange).toMatchObject({ id: ch.id, status: "AWAITING_SETTLEMENT" });
    expect((await subRow(c.sub.id)).planKey).toBe("plus");

    const r = await applyBillingFact(c.f.settled(ch.id, 1350, t(3 * DAY), P1, t(3 * DAY + H)), t(3 * DAY + H));
    expect(r).toMatchObject({ outcome: "APPLIED", kinds: ["CHANGE_APPLIED"] });
    const row = await change(ch.id);
    expect(row).toMatchObject({ status: "APPLIED", settlementKind: "CHARGE", settlementAmountMinor: 1350, settlementCurrency: "aud", carryTotal: 3 });
    expect(row.anchorBefore).toEqual(T0);
    expect(row.anchorAfter).toEqual(T0);
    const sub = await subRow(c.sub.id);
    expect(sub).toMatchObject({ planKey: "unlimited", catalogueCode: "unlimited_month", interval: "MONTH" });
    expect(sub.billingAnchor).toEqual(T0);
    expect(sub.paidThrough).toEqual(P1);
    await reserve(c.acc.id, t(4 * DAY)); // triggers allocation
    const s = await snap(c.acc.id, t(4 * DAY));
    expect(s.unlimited.active).toBe(true);
    expect(s.pendingChange).toBeNull();
    expect(await liveSubGrants(c.acc.id, t(4 * DAY))).toHaveLength(0); // Plus allowance no longer spendable alongside Unlimited
  });
  it("a failed upgrade payment never activates Unlimited and leaves Plus untouched; a pending payment keeps waiting", async () => {
    const c = await setup();
    await activate(c);
    await reserve(c.acc.id, t(DAY));
    const ch = await request(c, { plan: "unlimited" }, t(2 * DAY));
    expect(await applyBillingFact(c.f.changePending(ch.id, t(2 * DAY + H)), t(2 * DAY + H))).toMatchObject({ outcome: "APPLIED", kinds: ["CHANGE_PAYMENT_PENDING"] });
    expect((await change(ch.id)).status).toBe("AWAITING_SETTLEMENT");
    expect(await applyBillingFact(c.f.changeFailed(ch.id, t(2 * DAY + 2 * H)), t(2 * DAY + 2 * H))).toMatchObject({ outcome: "APPLIED", kinds: ["CHANGE_FAILED"] });
    expect(await change(ch.id)).toMatchObject({ status: "FAILED", failureReason: "PAYMENT_FAILED" });
    const s = await snap(c.acc.id, t(3 * DAY));
    expect(s).toMatchObject({ membership: { plan: "plus" }, unlimited: { active: false }, regular: { remaining: 49 } });
    // out of order: a settlement after the failure is stale, never activates
    expect(await applyBillingFact(c.f.settled(ch.id, 1000, t(2 * DAY), P1, t(2 * DAY + 3 * H)), t(2 * DAY + 3 * H))).toMatchObject({ outcome: "STALE" });
    expect((await subRow(c.sub.id)).planKey).toBe("plus");
  });
  it("zero-amount and credit settlements are recorded by sign; a failure after settlement is stale", async () => {
    const c = await setup();
    await activate(c);
    const ch = await request(c, { plan: "unlimited" }, t(DAY));
    await applyBillingFact(c.f.settled(ch.id, 0, t(DAY), P1, t(DAY + H)), t(DAY + H));
    expect(await change(ch.id)).toMatchObject({ status: "APPLIED", settlementKind: "ZERO", settlementAmountMinor: 0 });
    expect(await applyBillingFact(c.f.changeFailed(ch.id, t(DAY + 2 * H)), t(DAY + 2 * H))).toMatchObject({ outcome: "STALE" });
    expect((await subRow(c.sub.id)).planKey).toBe("unlimited");
    // the database enforces the sign convention and AUD
    await expect(db.$executeRaw`UPDATE "SubscriptionChange" SET "settlementKind" = 'CHARGE', "settlementAmountMinor" = -5 WHERE id = ${ch.id}::uuid`).rejects.toThrow();
    await expect(db.$executeRaw`UPDATE "SubscriptionChange" SET "settlementCurrency" = 'usd' WHERE id = ${ch.id}::uuid`).rejects.toThrow();
  });
  it("duplicate and concurrent settlement facts apply exactly once", async () => {
    const c = await setup();
    await activate(c);
    const ch = await request(c, { plan: "unlimited" }, t(DAY));
    const fact = c.f.settled(ch.id, 1500, t(DAY), P1, t(DAY + H));
    const rs = await Promise.allSettled(Array.from({ length: 8 }, () => applyBillingFact(fact, t(DAY + H))));
    const ok = rs.filter((r) => r.status === "fulfilled").map((r) => (r as PromiseFulfilledResult<{ outcome: string }>).value.outcome);
    expect(ok.filter((o) => o === "APPLIED")).toHaveLength(1);
    const applied = await db.subscriptionLifecycleEvent.count({ where: { subscriptionId: c.sub.id, kind: "CHANGE_APPLIED", dedupeKey: { startsWith: `change:${ch.id}` } } });
    expect(applied).toBe(1);
  });
  it("purchased premium passes survive upgrade and downgrade unchanged", async () => {
    const c = await setup();
    await activate(c);
    const pass = await buyPass(c.acc.id, t(DAY));
    const up = await request(c, { plan: "unlimited" }, t(2 * DAY));
    await applyBillingFact(c.f.settled(up.id, 2000, t(2 * DAY), P1, t(2 * DAY + H)), t(2 * DAY + H));
    const down = await request(c, { plan: "plus" }, t(3 * DAY));
    await applyBillingFact(c.f.paid(P1, P2, P1), new Date(P1.getTime() + H));
    expect((await change(down.id)).status).toBe("APPLIED");
    expect(await db.premiumPass.findUniqueOrThrow({ where: { id: pass.passId } })).toMatchObject({ status: "AVAILABLE" });
    expect((await snap(c.acc.id, new Date(P1.getTime() + 2 * H))).passes.general).toBe(1);
  });
});

describe("Unlimited → Plus downgrade (at renewal)", () => {
  it("is scheduled for the end of the paid period; Unlimited continues until then; the renewal applies a fresh Plus period", async () => {
    const c = await setup("unlimited");
    await activate(c);
    const ch = await request(c, { plan: "plus" }, t(10 * DAY));
    expect(ch).toMatchObject({ kind: "DOWNGRADE", status: "SCHEDULED", effectiveMode: "AT_RENEWAL", effectiveAt: P1.toISOString() });
    expect((await snap(c.acc.id, t(20 * DAY))).unlimited.active).toBe(true);
    const r = await applyBillingFact(c.f.paid(P1, P2, P1), new Date(P1.getTime() + H));
    expect(r.kinds).toEqual(["RENEWED", "CHANGE_APPLIED"]);
    const sub = await subRow(c.sub.id);
    expect(sub).toMatchObject({ planKey: "plus", catalogueCode: "plus_month" });
    expect(sub.billingAnchor).toEqual(T0); // same interval: anchor kept
    const s = await snap(c.acc.id, new Date(P1.getTime() + 2 * H));
    expect(s).toMatchObject({ membership: { plan: "plus" }, unlimited: { active: false }, regular: { remaining: 50 }, premiumAllowance: { remaining: 5 } });
  });
  it("a pending downgrade can be cancelled (Unlimited renews) and replaced (the older request is superseded)", async () => {
    const c = await setup("unlimited");
    await activate(c);
    const a = await request(c, { plan: "plus" }, t(DAY));
    expect(await cancelSubscriptionChange({ accountId: c.acc.id, changeId: a.id, now: t(2 * DAY) })).toMatchObject({ status: "CANCELLED" });
    expect(await cancelSubscriptionChange({ accountId: c.acc.id, changeId: a.id, now: t(2 * DAY) })).toMatchObject({ status: "CANCELLED" }); // idempotent
    const b = await request(c, { plan: "plus" }, t(3 * DAY));
    const d = await request(c, { plan: "unlimited", interval: "YEAR" }, t(4 * DAY));
    expect((await change(b.id)).status).toBe("SUPERSEDED");
    expect(d).toMatchObject({ kind: "INTERVAL_CHANGE", status: "AWAITING_SETTLEMENT" });
    await cancelSubscriptionChange({ accountId: c.acc.id, changeId: d.id, now: t(5 * DAY) });
    await applyBillingFact(c.f.paid(P1, P2, P1), new Date(P1.getTime() + H));
    expect((await subRow(c.sub.id)).planKey).toBe("unlimited");
    // the database allows only one open change per subscription
    await expect(db.$executeRaw`INSERT INTO "SubscriptionChange" ("subscriptionId","accountId",kind,status,"requestKey","fromPlan","fromInterval","toPlan","toInterval","effectiveMode","effectiveAt","updatedAt")
      VALUES (${c.sub.id}::uuid, ${c.acc.id}::uuid, 'DOWNGRADE', 'SCHEDULED', 'x1', 'unlimited', 'MONTH', 'plus', 'MONTH', 'AT_RENEWAL', ${P2}, now()),
             (${c.sub.id}::uuid, ${c.acc.id}::uuid, 'DOWNGRADE', 'SCHEDULED', 'x2', 'unlimited', 'MONTH', 'plus', 'MONTH', 'AT_RENEWAL', ${P2}, now())`).rejects.toThrow();
  });
  it("a renewal before the boundary never applies the downgrade early", async () => {
    const c = await setup("unlimited");
    await activate(c);
    const ch = await request(c, { plan: "plus" }, t(DAY));
    // A late duplicate of the activation coverage is stale; nothing is applied.
    await applyBillingFact(c.f.paid(T0, P1, t(2 * DAY)), t(2 * DAY));
    expect((await change(ch.id)).status).toBe("SCHEDULED");
    expect((await subRow(c.sub.id)).planKey).toBe("unlimited");
  });
});

describe("P3-4 billing interval changes", () => {
  it("monthly → annual: applied after verified settlement, anchor reset to the verified start (audited), replaced-period usage deducted once", async () => {
    const c = await setup();
    await activate(c);
    await times(7, () => reserve(c.acc.id, t(5 * DAY)));
    const start = t(10 * DAY), end = atMonth(start, 12);
    const ch = await request(c, { plan: "plus", interval: "YEAR" }, start);
    expect(ch).toMatchObject({ kind: "INTERVAL_CHANGE", status: "AWAITING_SETTLEMENT", effectiveMode: "IMMEDIATE" });
    expect((await subRow(c.sub.id)).billingAnchor).toEqual(T0); // nothing changes before settlement
    await applyBillingFact(c.f.settled(ch.id, 4700, start, end, new Date(start.getTime() + H)), new Date(start.getTime() + H));
    const sub = await subRow(c.sub.id);
    expect(sub).toMatchObject({ interval: "YEAR", catalogueCode: "plus_year", planKey: "plus" });
    expect(sub.billingAnchor).toEqual(start);
    expect(sub.paidThrough).toEqual(end);
    const row = await change(ch.id);
    expect(row).toMatchObject({ status: "APPLIED", carryTotal: 7, settlementKind: "CHARGE" });
    expect(row.anchorBefore).toEqual(T0);
    expect(row.anchorAfter).toEqual(start);
    const ev = await db.subscriptionLifecycleEvent.findFirstOrThrow({ where: { subscriptionId: c.sub.id, kind: "CHANGE_APPLIED", dedupeKey: `change:${ch.id}:APPLIED` } });
    expect(ev.detail).toContain(T0.toISOString());
    expect(ev.detail).toContain(start.toISOString());
    const s = await snap(c.acc.id, new Date(start.getTime() + 2 * H));
    expect(s).toMatchObject({ membership: { interval: "YEAR" }, regular: { remaining: 43 }, period: { start: start.toISOString() } });
    await reserve(c.acc.id, new Date(start.getTime() + 2 * H));
    expect(await liveSubGrants(c.acc.id, new Date(start.getTime() + 2 * H)).then((g) => g.every((x) => x.validFrom.getTime() >= start.getTime()))).toBe(true); // replaced month taken out
    const m2 = atMonth(start, 1);
    expect((await snap(c.acc.id, new Date(m2.getTime() + H))).regular.remaining).toBe(50); // deducted once only
  });
  it("annual → monthly: scheduled for the end of the paid year; the renewal switches the interval and resets the anchor", async () => {
    const c = await setup("plus", "YEAR");
    await activate(c, Y1);
    const ch = await request(c, { plan: "plus", interval: "MONTH" }, t(100 * DAY));
    expect(ch).toMatchObject({ kind: "INTERVAL_CHANGE", status: "SCHEDULED", effectiveAt: Y1.toISOString() });
    expect((await subRow(c.sub.id)).interval).toBe("YEAR");
    const next = atMonth(Y1, 1);
    await applyBillingFact(c.f.paid(Y1, next, Y1), new Date(Y1.getTime() + H));
    const sub = await subRow(c.sub.id);
    expect(sub).toMatchObject({ interval: "MONTH", catalogueCode: "plus_month" });
    expect(sub.billingAnchor).toEqual(Y1);
    expect((await change(ch.id)).anchorAfter).toEqual(Y1);
  });
  it("the billing anchor cannot be changed outside a declared, verified interval change", async () => {
    const c = await setup();
    await activate(c);
    await expect(db.billingSubscription.update({ where: { id: c.sub.id }, data: { billingAnchor: t(DAY) } })).rejects.toThrow();
    const ch = await request(c, { plan: "plus", interval: "YEAR" }, t(DAY));
    // a declared change id with the wrong anchor / without the interval change is refused by the database
    const attempt = (anchor: Date, interval: "MONTH" | "YEAR", id: string) => db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('mawica.anchor_change', ${id}, true)`;
      await tx.billingSubscription.update({ where: { id: c.sub.id }, data: { billingAnchor: anchor, interval } });
    });
    await expect(attempt(t(DAY), "YEAR", ch.id)).rejects.toThrow(); // anchorAfter not recorded on the change
    await expect(attempt(t(DAY), "MONTH", ch.id)).rejects.toThrow(); // no interval change
    await expect(attempt(t(DAY), "YEAR", crypto.randomUUID())).rejects.toThrow(); // unknown change
    expect((await subRow(c.sub.id)).billingAnchor).toEqual(T0);
  });
});

describe("paid → Free", () => {
  it("waits for the verified cancellation, applies at the end of the paid term, and Free keeps its original anniversary", async () => {
    const c = await setup();
    await activate(c);
    const ch = await request(c, { plan: "free" }, t(5 * DAY));
    expect(ch).toMatchObject({ kind: "TO_FREE", status: "AWAITING_SETTLEMENT" });
    await applyBillingFact(c.f.status("CANCELLATION_SCHEDULED", t(5 * DAY + H)), t(5 * DAY + H));
    expect((await change(ch.id)).status).toBe("SCHEDULED");
    await rejects(cancelSubscriptionChange({ accountId: c.acc.id, changeId: ch.id, now: t(6 * DAY) }), "NOT_ALLOWED_IN_STATE");
    expect((await snap(c.acc.id, t(20 * DAY))).membership.plan).toBe("plus"); // paid term continues
    await advanceLifecycle(c.sub.id, new Date(P1.getTime() + H));
    expect((await change(ch.id)).status).toBe("APPLIED");
    const s = await snap(c.acc.id, new Date(P1.getTime() + H));
    expect(s.membership).toMatchObject({ plan: "free", paid: false });
    expect(s.period).toMatchObject({ anchor: T0.toISOString(), start: P1.toISOString() });
    expect(s.regular.remaining).toBe(10);
  });
  it("a revoked cancellation cancels the pending move to Free", async () => {
    const c = await setup();
    await activate(c);
    const ch = await request(c, { plan: "free" }, t(DAY));
    await applyBillingFact(c.f.status("CANCELLATION_SCHEDULED", t(DAY + H)), t(DAY + H));
    await applyBillingFact(c.f.status("CANCELLATION_REVOKED", t(2 * DAY)), t(2 * DAY));
    expect((await change(ch.id)).status).toBe("CANCELLED");
  });
  it("a cancellation supersedes a pending downgrade", async () => {
    const c = await setup("unlimited");
    await activate(c);
    const ch = await request(c, { plan: "plus" }, t(DAY));
    await applyBillingFact(c.f.status("CANCELLATION_SCHEDULED", t(2 * DAY)), t(2 * DAY));
    expect((await change(ch.id)).status).toBe("SUPERSEDED");
  });
});

describe("requests: validation, ownership, states, idempotency, concurrency", () => {
  it("is idempotent per request key; a reused key for another target is refused", async () => {
    const c = await setup();
    await activate(c);
    const key = rk();
    const a = await request(c, { plan: "unlimited" }, t(DAY), key);
    const b = await request(c, { plan: "unlimited" }, t(DAY), key);
    expect(b.id).toBe(a.id);
    await rejects(request(c, { plan: "free" }, t(DAY), key), "KEY_REUSED");
    await rejects(request(c, { plan: "unlimited" }, t(DAY), "bad key!"), "MALFORMED");
  });
  it("concurrent requests leave exactly one open change", async () => {
    const c = await setup("unlimited");
    await activate(c);
    const rs = await Promise.allSettled(Array.from({ length: 10 }, (_, i) => request(c, i % 2 ? { plan: "plus" } : { plan: "unlimited", interval: "YEAR" }, t(DAY))));
    expect(rs.some((r) => r.status === "fulfilled")).toBe(true);
    const open = (await changes(c.sub.id)).filter((x) => ["REQUESTED", "AWAITING_SETTLEMENT", "SCHEDULED"].includes(x.status));
    expect(open).toHaveLength(1);
  });
  it("refuses another account, Corporate (P3-5), no-op and combined tier+interval changes", async () => {
    const c = await setup(), other = await setup();
    await activate(c);
    await rejects(requestSubscriptionChange({ accountId: other.acc.id, subscriptionId: c.sub.id, target: { plan: "unlimited" }, requestKey: rk(), now: t(DAY) }), "OWNERSHIP");
    await rejects(request(c, { plan: "plus" }, t(DAY)), "NO_CHANGE");
    await rejects(request(c, { plan: "unlimited", interval: "YEAR" }, t(DAY)), "UNSUPPORTED");
    await rejects(request(c, { plan: "corporate" as "plus" }, t(DAY)), "UNSUPPORTED");
    const corp = await setup("corporate");
    await activate(corp);
    await rejects(request(corp, { plan: "unlimited" }, t(DAY)), "UNSUPPORTED");
    await expect(db.$executeRaw`INSERT INTO "SubscriptionChange" ("subscriptionId","accountId",kind,status,"requestKey","fromPlan","fromInterval","toPlan","toInterval","effectiveMode","updatedAt")
      VALUES (${corp.sub.id}::uuid, ${corp.acc.id}::uuid, 'UPGRADE', 'REQUESTED', 'corp1', 'corporate', 'MONTH', 'unlimited', 'MONTH', 'IMMEDIATE', now())`).rejects.toThrow();
  });
  it("refuses switching while pending, in grace, suspended, awaiting a renewal outcome or cancel-scheduled; cancelling a pending downgrade stays allowed", async () => {
    const pending = await setup();
    await rejects(request(pending, { plan: "unlimited" }, t(DAY)), "NOT_ALLOWED_IN_STATE");

    const c = await setup("unlimited");
    await activate(c);
    const down = await request(c, { plan: "plus" }, t(DAY));
    await applyBillingFact(c.f.failed(P1, new Date(P1.getTime() + H)), new Date(P1.getTime() + H));
    await rejects(request(c, { plan: "unlimited", interval: "YEAR" }, new Date(P1.getTime() + 2 * H)), "NOT_ALLOWED_IN_STATE"); // grace
    expect(await cancelSubscriptionChange({ accountId: c.acc.id, changeId: down.id, now: new Date(P1.getTime() + 2 * H) })).toMatchObject({ status: "CANCELLED" });
    await rejects(request(c, { plan: "plus" }, new Date(P1.getTime() + 80 * H)), "NOT_ALLOWED_IN_STATE"); // suspended (after 72 h)

    const u = await setup();
    await activate(u);
    await rejects(request(u, { plan: "unlimited" }, new Date(P1.getTime() + H)), "NOT_ALLOWED_IN_STATE"); // renewal outcome missing (P3-12)

    const k = await setup();
    await activate(k);
    await applyBillingFact(k.f.status("CANCELLATION_SCHEDULED", t(DAY)), t(DAY));
    await rejects(request(k, { plan: "unlimited" }, t(2 * DAY)), "NOT_ALLOWED_IN_STATE");
  });
  it("verified money for a subscription that is no longer active is recorded, never activates the target, and is flagged", async () => {
    const c = await setup();
    await activate(c);
    const ch = await request(c, { plan: "unlimited" }, t(DAY));
    await applyBillingFact(c.f.status("ACCESS_SUSPENDED", t(2 * DAY)), t(2 * DAY));
    await applyBillingFact(c.f.settled(ch.id, 2000, t(DAY), P1, t(3 * DAY)), t(3 * DAY));
    expect(await change(ch.id)).toMatchObject({ status: "FAILED", failureReason: "SUBSCRIPTION_NOT_ACTIVE", settlementKind: "CHARGE" });
    expect((await subRow(c.sub.id)).planKey).toBe("plus");
    const drift = await db.$transaction((tx) => reconcileLifecycle(tx, t(4 * DAY), c.acc.id));
    expect(drift).toContainEqual({ subscriptionId: c.sub.id, problem: "SETTLED_CHANGE_NOT_APPLIED" });
  });
  it("rejects malformed settlement facts and rolls back a fact that does not belong to the subscription", async () => {
    const c = await setup(), other = await setup();
    await activate(c); await activate(other);
    const ch = await request(c, { plan: "unlimited" }, t(DAY));
    await expect(applyBillingFact(c.f.settled(ch.id, 2000, t(DAY), P1, t(DAY + H), { currency: "usd" }), t(DAY + H))).rejects.toBeInstanceOf(BillingFactRejectedError);
    await expect(applyBillingFact(c.f.settled(ch.id, 20.5, t(DAY), P1, t(DAY + H)), t(DAY + H))).rejects.toBeInstanceOf(BillingFactRejectedError);
    await expect(applyBillingFact(c.f.settled("not-a-uuid", 2000, t(DAY), P1, t(DAY + H)), t(DAY + H))).rejects.toBeInstanceOf(BillingFactRejectedError);
    const factId = uid("evt_");
    await expect(applyBillingFact(other.f.settled(ch.id, 2000, t(DAY), P1, t(DAY + H), { id: factId }), t(DAY + H))).rejects.toBeInstanceOf(SwitchRejectedError);
    expect(await db.subscriptionLifecycleEvent.count({ where: { dedupeKey: `fact:${factId}` } })).toBe(0); // whole transaction rolled back
    expect((await change(ch.id)).status).toBe("AWAITING_SETTLEMENT");
  });
  it("change rows are durable: no deletes, terminal statuses stay terminal", async () => {
    const c = await setup();
    await activate(c);
    const ch = await request(c, { plan: "unlimited" }, t(DAY));
    await cancelSubscriptionChange({ accountId: c.acc.id, changeId: ch.id, now: t(DAY) });
    await expect(db.$executeRaw`UPDATE "SubscriptionChange" SET status = 'AWAITING_SETTLEMENT' WHERE id = ${ch.id}::uuid`).rejects.toThrow();
    await expect(db.$executeRaw`DELETE FROM "SubscriptionChange" WHERE id = ${ch.id}::uuid`).rejects.toThrow();
    await expect(db.$executeRaw`UPDATE "SubscriptionChange" SET "toPlan" = 'plus' WHERE id = ${ch.id}::uuid`).rejects.toThrow();
  });
});

describe("P3-12 missing renewal outcome (fail closed to Free)", () => {
  it("Free entitlements on the original anniversary until reconciled; no paid allowance; delayed success restores the paid period", async () => {
    const c = await setup();
    await activate(c);
    const at = new Date(P1.getTime() + H);
    const s = await snap(c.acc.id, at);
    expect(s.membership).toMatchObject({ plan: "free", paid: false });
    expect(s.period.anchor).toBe(T0.toISOString());
    expect(s.regular.remaining).toBe(10);
    expect(s.lifecycle).toMatchObject({ state: "RENEWAL_UNVERIFIED", reconciliationRequired: true, scheduledDelivery: "HOLD_PENDING_RENEWAL" });
    await reserve(c.acc.id, at);
    expect(await liveSubGrants(c.acc.id, at)).toHaveLength(0);
    await applyBillingFact(c.f.paid(P1, P2, P1), new Date(P1.getTime() + 30 * H)); // delayed verified success
    const after = await snap(c.acc.id, new Date(P1.getTime() + 31 * H));
    expect(after.membership).toMatchObject({ plan: "plus", paid: true });
    expect(after.lifecycle.reconciliationRequired).toBe(false);
    expect(await db.creditGrant.count({ where: { accountId: c.acc.id, source: "PLAN_PERIOD", grantKey: { startsWith: `period:free:${P1.toISOString()}` } } })).toBe(1); // never a duplicate Free grant
  });
  it("Unlimited is not available after paid coverage without a verified renewal", async () => {
    const c = await setup("unlimited");
    await activate(c);
    expect((await snap(c.acc.id, t(DAY))).unlimited.active).toBe(true);
    const s = await snap(c.acc.id, new Date(P1.getTime() + H));
    expect(s.unlimited.active).toBe(false);
    expect(s.sends.regular.available).toBe(10);
  });
  it("a delayed failure starts grace from the provider failure time (original 72 h deadline), not processing time", async () => {
    const c = await setup();
    await activate(c);
    const failedAt = new Date(P1.getTime() + H);
    await applyBillingFact(c.f.failed(P1, failedAt), new Date(P1.getTime() + 30 * H));
    const sub = await subRow(c.sub.id);
    expect(sub.entitlementState).toBe("GRACE");
    expect(sub.graceEndsAt).toEqual(new Date(failedAt.getTime() + 72 * H));
  });
});

describe("gates and isolation", () => {
  it("purchasing stays disabled and the switching service never calls Stripe", () => {
    expect(Object.values(PAYMENT_GATES).every((v) => v === false)).toBe(true);
    const src = readFileSync("src/modules/billing/switching.ts", "utf8");
    expect(src).not.toMatch(/@\/lib\/stripe|from "stripe"|subscriptions\.(update|cancel)|invoices\.|checkout/);
  });
});
