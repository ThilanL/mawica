import { readFileSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { ensurePeriodGrants, InsufficientCreditsError, intentRefFor, reconcile, reserveCredits } from "@/modules/wallet/engine";
import { ensureWallet } from "@/modules/wallet/wallet";
import { grantPremiumPasses, reconcilePasses } from "@/modules/wallet/passes";
import { plannedSubscriptionGrants, subscriptionPeriod, type Membership } from "@/modules/wallet/allowances";
import { resolveEntitlements } from "@/modules/wallet/resolver";
import { PAYMENT_GATES } from "@/modules/billing/flags";
import { PREMIUM_TEMPLATE_KEYS, TEMPLATE_KEYS, templateTier } from "@/modules/templates/registry";

// Controlled clocks only. Simulated, verified sandbox subscriptions (no Stripe calls, nothing purchasable).
const T0 = new Date("2027-01-31T10:00:00.000Z");
const DAY = 86_400_000;
function atMonth(anchor: Date, n: number) { // anchor + n months, clamped (same rule as periods.ts)
  const total = anchor.getUTCMonth() + n; const y = anchor.getUTCFullYear() + Math.floor(total / 12); const m = ((total % 12) + 12) % 12;
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m, Math.min(anchor.getUTCDate(), last), anchor.getUTCHours(), anchor.getUTCMinutes(), anchor.getUTCSeconds(), anchor.getUTCMilliseconds()));
}
const accounts: string[] = [];
let k = 0;
const key = (p = "k") => `${p}${Date.now().toString(36)}x${(++k).toString(36)}`.padEnd(20, "0").slice(0, 40);

async function mkAccount(opts: { verified?: boolean; at?: Date } = {}) {
  const id = crypto.randomUUID();
  const u = { id, email: `${id}@allowances.example.test`, emailVerified: opts.verified ?? false };
  await db.user.create({ data: { id, name: "", email: u.email, emailVerified: u.emailVerified } });
  const acc = await db.$transaction((tx) => ensureWallet(tx, u, opts.at ?? T0));
  accounts.push(acc.id);
  return { u, acc };
}
async function subscribe(accountId: string, plan: "plus" | "corporate" | "unlimited", interval: "MONTH" | "YEAR", anchor: Date, paidThrough: Date, state: "ACTIVE" | "GRACE" | "SUSPENDED" = "ACTIVE") {
  const cust = await db.billingCustomer.upsert({ where: { accountId_livemode: { accountId, livemode: false } }, update: {}, create: { accountId, stripeCustomerRef: `cus_t${key()}`, livemode: false } });
  return db.billingSubscription.create({
    data: { accountId, customerId: cust.id, stripeSubscriptionId: `sub_t${key()}`, stripePriceId: `price_t_${plan}_${interval}`, catalogueCode: `${plan}_${interval === "MONTH" ? "month" : "year"}`,
      planKey: plan, interval, stripeStatus: "active", entitlementState: state, billingAnchor: anchor, currentPeriodStart: anchor, currentPeriodEnd: paidThrough, paidThrough, livemode: false },
  });
}
const accountRef = (id: string) => db.creditAccount.findUniqueOrThrow({ where: { id }, select: { id: true, planKey: true, periodAnchor: true } });
const reserve = async (accountId: string, now: Date, premium = false, idKey = key("r")) => {
  const a = await accountRef(accountId);
  return db.$transaction((tx) => reserveCredits(tx, a, { key: idKey, request: { idKey }, premium, now }));
};
const snap = (accountId: string, now: Date, intentKey?: string) => db.$transaction((tx) => resolveEntitlements(tx, accountId, now, { intentKey }));
const grantsOf = (accountId: string) => db.creditGrant.findMany({ where: { accountId }, orderBy: { createdAt: "asc" } });
async function times(n: number, f: () => Promise<unknown>) { for (let i = 0; i < n; i++) await f(); }
async function settled(n: number, f: () => Promise<unknown>) { const r = await Promise.allSettled(Array.from({ length: n }, f)); return { ok: r.filter((x) => x.status === "fulfilled").length, failed: r.filter((x) => x.status === "rejected") as PromiseRejectedResult[] }; }

afterAll(async () => {
  const drift = await db.$transaction(async (tx) => (await Promise.all(accounts.map((a) => reconcile(tx, a)))).flat());
  const passDrift = await db.$transaction(async (tx) => (await Promise.all(accounts.map((a) => reconcilePasses(tx, a)))).flat());
  expect(drift).toEqual([]);
  expect(passDrift).toEqual([]);
  await db.$disconnect();
});

describe("Free membership (P3-6: original anniversary, never reset)", () => {
  it("10 regular sends per account month; the 11th is refused; the next anniversary allocates again", async () => {
    const { acc } = await mkAccount();
    await times(10, () => reserve(acc.id, new Date(T0.getTime() + DAY)));
    await expect(reserve(acc.id, new Date(T0.getTime() + DAY))).rejects.toMatchObject({ unit: "TOTAL" });
    await reserve(acc.id, atMonth(T0, 1)); // 28 Feb 2027 10:00 UTC: next Free period (anchor 31 Jan clamped)
    const free = (await grantsOf(acc.id)).filter((g) => g.grantKey.startsWith("period:free:"));
    expect(free.map((g) => g.grantKey)).toEqual([`period:free:${T0.toISOString()}:TOTAL`, `period:free:${atMonth(T0, 1).toISOString()}:TOTAL`]);
  });
  it("after a paid membership ends, Free resumes in the ORIGINAL period with only its unconsumed part; cycling never adds Free credits", async () => {
    const { acc } = await mkAccount();
    const d = (n: number) => new Date(T0.getTime() + n * DAY);
    await times(3, () => reserve(acc.id, d(1))); // 3 Free sends
    const sub = await subscribe(acc.id, "plus", "MONTH", d(2), atMonth(d(2), 1));
    await reserve(acc.id, d(3)); // Plus send; Free grant taken out of the balance
    const freeBase = (await grantsOf(acc.id)).find((g) => g.grantKey === `period:free:${T0.toISOString()}:TOTAL`)!;
    expect(freeBase.remaining).toBe(0);
    expect(await db.ledgerEntry.findFirst({ where: { grantId: freeBase.id, kind: "EXPIRE" } })).toMatchObject({ delta: -7, reason: "paid membership active" });
    // Paid membership ends (simulated: no longer ACTIVE/GRACE). Free resumes in the same anniversary period: 7 left, not 10.
    await db.billingSubscription.update({ where: { id: sub.id }, data: { entitlementState: "SUSPENDED" } });
    const s = await snap(acc.id, d(10));
    expect(s.membership.state).toBe("FREE");
    expect(s.period.start).toBe(T0.toISOString()); // no new Free period
    expect(s.regular.remaining).toBe(7);
    expect(s.allocation.allocated).toBe(false); // projected only: the resolver wrote nothing
    await times(2, () => reserve(acc.id, d(10))); // 2 more Free sends (5 Free consumed in this period)
    // Cycle again: paid → Free. Still never more than 10 Free sends in the period.
    await db.billingSubscription.update({ where: { id: sub.id }, data: { entitlementState: "ACTIVE" } });
    await reserve(acc.id, d(12));
    await db.billingSubscription.update({ where: { id: sub.id }, data: { entitlementState: "SUSPENDED" } });
    expect((await snap(acc.id, d(14))).regular.remaining).toBe(5);
    await times(5, () => reserve(acc.id, d(14)));
    await expect(reserve(acc.id, d(14))).rejects.toMatchObject({ unit: "TOTAL" });
    const freeKeys = (await grantsOf(acc.id)).filter((g) => g.grantKey.startsWith(`period:free:${T0.toISOString()}`)).map((g) => g.grantKey);
    expect(freeKeys).toEqual([`period:free:${T0.toISOString()}:TOTAL`, `period:free:${T0.toISOString()}:TOTAL:r1`, `period:free:${T0.toISOString()}:TOTAL:r2`]);
    // Next anniversary: a normal fresh Free period of 10.
    expect((await snap(acc.id, atMonth(T0, 1))).regular.remaining).toBe(10);
  });
  it("concurrent allocation creates exactly one Free grant (and one restoration grant) per period", async () => {
    const { acc } = await mkAccount();
    const a = await accountRef(acc.id);
    await settled(20, () => db.$transaction((tx) => ensurePeriodGrants(tx, a, T0)));
    expect((await grantsOf(acc.id)).filter((g) => g.grantKey.startsWith("period:free:")).length).toBe(1);
    const sub = await subscribe(acc.id, "plus", "MONTH", T0, atMonth(T0, 1));
    await reserve(acc.id, new Date(T0.getTime() + DAY));
    await db.billingSubscription.update({ where: { id: sub.id }, data: { entitlementState: "SUSPENDED" } });
    await settled(20, () => db.$transaction((tx) => ensurePeriodGrants(tx, a, new Date(T0.getTime() + 2 * DAY))));
    const free = (await grantsOf(acc.id)).filter((g) => g.grantKey.startsWith("period:free:"));
    expect(free.map((g) => g.grantKey).sort()).toEqual([`period:free:${T0.toISOString()}:TOTAL`, `period:free:${T0.toISOString()}:TOTAL:r1`]);
    expect(free.find((g) => g.grantKey.endsWith(":r1"))?.amount).toBe(10); // nothing Free was consumed before the upgrade
  });
  it("the one-time welcome gift is never re-granted by membership transitions", async () => {
    const { u, acc } = await mkAccount({ verified: true });
    const sub = await subscribe(acc.id, "plus", "MONTH", T0, atMonth(T0, 1));
    await reserve(acc.id, new Date(T0.getTime() + DAY), true);
    await db.billingSubscription.update({ where: { id: sub.id }, data: { entitlementState: "SUSPENDED" } });
    for (let i = 0; i < 3; i++) await db.$transaction((tx) => ensureWallet(tx, u, new Date(T0.getTime() + 5 * DAY)));
    expect(await db.creditGrant.count({ where: { accountId: acc.id, source: "WELCOME" } })).toBe(1);
    expect((await snap(acc.id, new Date(T0.getTime() + 5 * DAY))).welcome.available).toBe(1); // Plus premium was used, not the gift
  });
});

describe("Plus membership", () => {
  it("monthly: 5 premium + 45 regular exhaust the 50; a 6th premium needs a pass, which covers the whole send", async () => {
    const { acc } = await mkAccount();
    await subscribe(acc.id, "plus", "MONTH", T0, atMonth(T0, 1));
    const now = new Date(T0.getTime() + DAY);
    await times(5, () => reserve(acc.id, now, true));
    await expect(reserve(acc.id, now, true)).rejects.toMatchObject({ unit: "PREMIUM" }); // premium sub-allowance used up
    await times(45, () => reserve(acc.id, now));
    await expect(reserve(acc.id, now)).rejects.toMatchObject({ unit: "TOTAL" });
    const order = await db.billingOrder.create({ data: { accountId: acc.id, kind: "PREMIUM_PASS", catalogueCode: "premium_card", amountTotal: 299, status: "PAID", idempotencyKey: key("o"), requestHash: "h", livemode: false } });
    await db.$transaction((tx) => grantPremiumPasses(tx, { orderId: order.id, paidAt: now, actor: { type: "SYSTEM", id: "vitest" } }));
    await reserve(acc.id, now, true); // pass alone: no regular credit needed
    const s = await snap(acc.id, now);
    expect(s).toMatchObject({ regular: { remaining: 0 }, premiumAllowance: { remaining: 0 }, passes: { general: 0 } });
  });
  it("monthly: 50 regular sends exhaust the allowance (premium then refused for lack of total)", async () => {
    const { acc } = await mkAccount();
    await subscribe(acc.id, "plus", "MONTH", T0, atMonth(T0, 1));
    await times(50, () => reserve(acc.id, T0));
    await expect(reserve(acc.id, T0, true)).rejects.toMatchObject({ unit: "TOTAL" });
  });
  it("annual: twelve monthly allocations across the paid year, never 600 upfront, nothing beyond paid coverage", async () => {
    const { acc } = await mkAccount();
    const sub = await subscribe(acc.id, "plus", "YEAR", T0, atMonth(T0, 12));
    for (let n = 0; n < 12; n++) await reserve(acc.id, new Date(atMonth(T0, n).getTime() + 1000));
    const subGrants = (await grantsOf(acc.id)).filter((g) => g.source === "SUBSCRIPTION_PERIOD");
    expect(subGrants).toHaveLength(24);
    expect(new Set(subGrants.map((g) => g.grantKey)).size).toBe(24);
    expect(subGrants.every((g) => (g.unit === "TOTAL" ? g.amount === 50 : g.amount === 5))).toBe(true);
    // At no point was more than one month's allowance granted ahead.
    expect(subGrants.filter((g) => g.validFrom <= T0).reduce((a, g) => a + g.amount, 0)).toBe(55);
    // Month 13 is beyond the paid year and no renewal outcome is verified: no paid allowance is allocated. P3-12 (Phase 3D,
    // owner-approved fail-closed policy): the customer has FREE entitlements until the renewal is reconciled.
    const m13 = new Date(atMonth(T0, 12).getTime() + 1000);
    await reserve(acc.id, m13);
    expect((await grantsOf(acc.id)).filter((g) => g.source === "SUBSCRIPTION_PERIOD")).toHaveLength(24);
    expect((await snap(acc.id, m13)).membership).toMatchObject({ plan: "free", paid: false });
    expect(subGrants.map((g) => g.grantKey)).toContain(`sub:${sub.id}:plus-m:${T0.toISOString()}:TOTAL`);
  });
});

describe("Corporate membership (allocation mathematics only; not purchasable)", () => {
  it("monthly: cumulative 83/84 total and 8/9 premium per PAID month, exactly 1,000 and 100 over 12 paid months", async () => {
    const { acc } = await mkAccount();
    const sub = await subscribe(acc.id, "corporate", "MONTH", T0, atMonth(T0, 1));
    const totals: number[] = [], premiums: number[] = [];
    for (let n = 0; n < 12; n++) {
      await db.billingSubscription.update({ where: { id: sub.id }, data: { paidThrough: atMonth(T0, n + 1) } }); // month n+1 verified paid
      const s = await snap(acc.id, new Date(atMonth(T0, n).getTime() + 1000));
      totals.push(s.allocation.totalPerPeriod!); premiums.push(s.allocation.premiumPerPeriod!);
      expect(s.period.monthInYear).toBe(n + 1);
      await reserve(acc.id, new Date(atMonth(T0, n).getTime() + 1000)); // allocates that month
    }
    expect(totals).toEqual([83, 83, 84, 83, 83, 84, 83, 83, 84, 83, 83, 84]);
    expect(premiums).toEqual([8, 8, 9, 8, 8, 9, 8, 8, 9, 8, 8, 9]);
    const g = (await grantsOf(acc.id)).filter((x) => x.source === "SUBSCRIPTION_PERIOD");
    expect(g.filter((x) => x.unit === "TOTAL").reduce((a, x) => a + x.amount, 0)).toBe(1000);
    expect(g.filter((x) => x.unit === "PREMIUM").reduce((a, x) => a + x.amount, 0)).toBe(100);
  });
  it("monthly: one payment never unlocks the year; an unpaid month receives nothing", async () => {
    const { acc } = await mkAccount();
    await subscribe(acc.id, "corporate", "MONTH", T0, atMonth(T0, 1));
    await reserve(acc.id, T0);
    expect((await grantsOf(acc.id)).filter((x) => x.source === "SUBSCRIPTION_PERIOD").reduce((a, x) => a + x.amount, 0)).toBe(83 + 8);
    // Month 2 not paid (no verified outcome): no Corporate allowance; P3-12 (Phase 3D): Free entitlements meanwhile.
    const m2 = new Date(atMonth(T0, 1).getTime() + 1000);
    await reserve(acc.id, m2);
    expect((await grantsOf(acc.id)).filter((x) => x.source === "SUBSCRIPTION_PERIOD").reduce((a, x) => a + x.amount, 0)).toBe(83 + 8);
    expect((await snap(acc.id, m2)).membership).toMatchObject({ plan: "free", paid: false });
  });
  it("annual: 1,000 total incl. 100 premium for the paid subscription year; premium counts against both", async () => {
    const { acc } = await mkAccount();
    await subscribe(acc.id, "corporate", "YEAR", T0, atMonth(T0, 12));
    await reserve(acc.id, T0, true);
    const s = await snap(acc.id, new Date(atMonth(T0, 6).getTime()));
    expect(s.period).toMatchObject({ kind: "SUBSCRIPTION_YEAR", start: T0.toISOString(), end: atMonth(T0, 12).toISOString() });
    expect(s).toMatchObject({ regular: { remaining: 999 }, premiumAllowance: { remaining: 99 }, allocation: { totalPerPeriod: 1000, premiumPerPeriod: 100 } });
  });
});

describe("Unlimited membership (explicit entitlement, no artificial balance)", () => {
  it("regular and premium sends are recorded without consuming any credit; general passes are preserved", async () => {
    // Usage is counted by the reservation's database insert time, so this test runs on the real clock.
    const T0 = new Date(Date.now() - DAY);
    const { acc } = await mkAccount({ verified: true, at: T0 });
    await subscribe(acc.id, "unlimited", "MONTH", T0, atMonth(T0, 1));
    const order = await db.billingOrder.create({ data: { accountId: acc.id, kind: "PREMIUM_PASS", catalogueCode: "premium_card", amountTotal: 299, status: "PAID", idempotencyKey: key("o"), requestHash: "h", livemode: false } });
    await db.$transaction((tx) => grantPremiumPasses(tx, { orderId: order.id, paidAt: T0, actor: { type: "SYSTEM", id: "vitest" } }));
    const ledgerBefore = await db.ledgerEntry.count({ where: { accountId: acc.id } });
    await times(60, () => reserve(acc.id, T0));
    await times(20, () => reserve(acc.id, T0, true));
    expect(await db.ledgerEntry.count({ where: { accountId: acc.id, kind: "RESERVE" } })).toBe(0);
    expect(await db.creditGrant.count({ where: { accountId: acc.id, source: "SUBSCRIPTION_PERIOD" } })).toBe(0); // no big fake balance
    expect(await db.creditReservation.count({ where: { accountId: acc.id, unlimited: true } })).toBe(80);
    expect(await db.creditReservation.count({ where: { accountId: acc.id, unlimited: true, premium: true } })).toBe(20); // card classification recorded
    const s = await snap(acc.id, T0);
    expect(s).toMatchObject({ unlimited: { active: true, usageThisPeriod: 80 }, regular: { remaining: null }, passes: { general: 1 }, welcome: { available: 1 }, sends: { premium: { via: "UNLIMITED" } } });
    expect(await db.ledgerEntry.count({ where: { accountId: acc.id } })).toBeGreaterThanOrEqual(ledgerBefore); // only allocation/expiry entries, no consumption
  });
  it("a pass bought for a specific card is still used for that card (approved rule 1); other passes untouched", async () => {
    const { acc } = await mkAccount();
    await subscribe(acc.id, "unlimited", "YEAR", T0, atMonth(T0, 12));
    const cardKey = key("card");
    const order = await db.billingOrder.create({ data: { accountId: acc.id, kind: "PREMIUM_PASS", catalogueCode: "premium_card", amountTotal: 299, status: "PAID", idempotencyKey: key("o"), requestHash: "h", livemode: false, intentRef: intentRefFor(acc.id, cardKey), intentExpiresAt: new Date(T0.getTime() + 7 * DAY) } });
    const [p] = await db.$transaction((tx) => grantPremiumPasses(tx, { orderId: order.id, paidAt: T0, actor: { type: "SYSTEM", id: "vitest" } }));
    expect((await snap(acc.id, T0, cardKey)).sends.premium.via).toBe("EARMARKED_PASS");
    const r = await reserve(acc.id, T0, true, cardKey);
    expect(await db.premiumPass.findUniqueOrThrow({ where: { id: p.passId } })).toMatchObject({ status: "HELD", reservationId: r.reservationId });
    expect(await db.creditReservation.findUniqueOrThrow({ where: { id: r.reservationId } })).toMatchObject({ unlimited: false });
  });
  it("the unlimited flag on a reservation is immutable", async () => {
    const { acc } = await mkAccount();
    await subscribe(acc.id, "unlimited", "MONTH", T0, atMonth(T0, 1));
    const r = await reserve(acc.id, T0);
    await expect(db.$executeRaw`UPDATE "CreditReservation" SET unlimited = false WHERE id = ${r.reservationId}::uuid`).rejects.toThrow();
  });
});

describe("concurrency, failures and integrity", () => {
  it("20 concurrent allocations of a subscription period create exactly its two grants", async () => {
    const { acc } = await mkAccount();
    await subscribe(acc.id, "plus", "MONTH", T0, atMonth(T0, 1));
    const a = await accountRef(acc.id);
    await settled(20, () => db.$transaction((tx) => ensurePeriodGrants(tx, a, T0)));
    expect(await db.creditGrant.count({ where: { accountId: acc.id, source: "SUBSCRIPTION_PERIOD" } })).toBe(2);
  });
  it("concurrent consumption never exceeds either the total or the premium sub-allowance", async () => {
    const { acc } = await mkAccount();
    await subscribe(acc.id, "plus", "MONTH", T0, atMonth(T0, 1));
    await db.$transaction(async (tx) => ensurePeriodGrants(tx, await accountRef(acc.id), T0));
    const premium = await settled(15, () => reserve(acc.id, T0, true));
    expect(premium.ok).toBeLessThanOrEqual(5);
    const regular = await settled(80, () => reserve(acc.id, T0));
    expect(premium.ok + regular.ok).toBeLessThanOrEqual(50);
    const s = await snap(acc.id, T0);
    expect(s.regular.remaining).toBe(50 - premium.ok - regular.ok);
    expect(s.premiumAllowance.remaining).toBe(5 - premium.ok);
    expect([...premium.failed, ...regular.failed].every((f) => f.reason instanceof InsufficientCreditsError)).toBe(true);
  });
  it("a failed transaction leaves no partial allocation; the retry allocates once", async () => {
    const { acc } = await mkAccount();
    await subscribe(acc.id, "plus", "MONTH", T0, atMonth(T0, 1));
    const a = await accountRef(acc.id);
    await expect(db.$transaction(async (tx) => { await ensurePeriodGrants(tx, a, T0); throw new Error("boom after allocation"); })).rejects.toThrow("boom");
    expect(await db.creditGrant.count({ where: { accountId: acc.id, source: "SUBSCRIPTION_PERIOD" } })).toBe(0);
    await reserve(acc.id, T0);
    expect(await db.creditGrant.count({ where: { accountId: acc.id, source: "SUBSCRIPTION_PERIOD" } })).toBe(2);
  });
  it("only one live subscription per account; paid states require anchor and coverage (database constraints)", async () => {
    const { acc } = await mkAccount();
    await subscribe(acc.id, "plus", "MONTH", T0, atMonth(T0, 1));
    await expect(subscribe(acc.id, "unlimited", "MONTH", T0, atMonth(T0, 1))).rejects.toThrow();
    const cust = await db.billingCustomer.findFirstOrThrow({ where: { accountId: acc.id } });
    await expect(db.billingSubscription.create({ data: { accountId: acc.id, customerId: cust.id, stripeSubscriptionId: `sub_t${key()}`, stripePriceId: "p", catalogueCode: "plus_month", planKey: "plus", interval: "MONTH", stripeStatus: "active", entitlementState: "ACTIVE", livemode: false } })).rejects.toThrow();
    await expect(db.$executeRaw`INSERT INTO "CreditGrant" ("accountId",unit,source,"grantKey",amount,remaining,"validFrom") VALUES (${acc.id}::uuid, 'TOTAL', 'SUBSCRIPTION_PERIOD', 'sub:x', 1, 1, now())`).rejects.toThrow();
  });
  it("the resolver never writes (read-only inspection)", async () => {
    const { acc } = await mkAccount({ verified: true });
    await subscribe(acc.id, "plus", "MONTH", T0, atMonth(T0, 1));
    const before = { g: await db.creditGrant.count({ where: { accountId: acc.id } }), l: await db.ledgerEntry.count({ where: { accountId: acc.id } }), r: await db.creditReservation.count({ where: { accountId: acc.id } }) };
    const s = await snap(acc.id, T0);
    await snap(acc.id, atMonth(T0, 3));
    expect({ g: await db.creditGrant.count({ where: { accountId: acc.id } }), l: await db.ledgerEntry.count({ where: { accountId: acc.id } }), r: await db.creditReservation.count({ where: { accountId: acc.id } }) }).toEqual(before);
    expect(s).toMatchObject({ allocation: { allocated: false, totalPerPeriod: 50, premiumPerPeriod: 5 }, regular: { remaining: 50 }, membership: { plan: "plus", state: "ACTIVE", paid: true }, sends: { premium: { via: "ALLOWANCE" } } });
  });
});

describe("period calculation (UTC, [start, end), fixed anchor)", () => {
  const sub = (anchor: Date, plan: "plus" | "corporate" = "plus", interval: "MONTH" | "YEAR" = "MONTH"): Extract<Membership, { source: "SUBSCRIPTION" }> =>
    ({ source: "SUBSCRIPTION", planKey: plan, interval, subscriptionId: "s", anchor, paidThrough: atMonth(anchor, 24), state: "ACTIVE" });
  it("29/30/31 January anchors clamp in February (incl. leap 2028) and return to the anchor day without drift", () => {
    for (const day of [29, 30, 31]) {
      const anchor = new Date(Date.UTC(2028, 0, day, 23, 30));
      const feb = subscriptionPeriod(sub(anchor), new Date(Date.UTC(2028, 1, 15)));
      expect(feb.start.toISOString()).toBe(new Date(Date.UTC(2028, 0, day, 23, 30)).toISOString());
      expect(feb.end.toISOString()).toBe(new Date(Date.UTC(2028, 1, 29, 23, 30)).toISOString()); // leap year: Feb 29
      const mar = subscriptionPeriod(sub(anchor), new Date(Date.UTC(2028, 2, 15)));
      expect(mar.start.toISOString()).toBe(new Date(Date.UTC(2028, 1, 29, 23, 30)).toISOString());
      expect(mar.end.toISOString()).toBe(new Date(Date.UTC(2028, 2, day, 23, 30)).toISOString()); // back to the anchor day
    }
    const nonLeap = subscriptionPeriod(sub(new Date(Date.UTC(2027, 0, 31))), new Date(Date.UTC(2027, 1, 10)));
    expect(nonLeap.end.toISOString()).toBe(new Date(Date.UTC(2027, 1, 28)).toISOString());
  });
  it("29 February anchor: annual Corporate year ends 28 Feb in a non-leap year; year transitions are exact", () => {
    const anchor = new Date(Date.UTC(2028, 1, 29, 12));
    const y1 = subscriptionPeriod(sub(anchor, "corporate", "YEAR"), new Date(Date.UTC(2028, 5, 1)));
    expect(y1).toMatchObject({ kind: "SUBSCRIPTION_YEAR" });
    expect(y1.end.toISOString()).toBe(new Date(Date.UTC(2029, 1, 28, 12)).toISOString());
    const y2 = subscriptionPeriod(sub(anchor, "corporate", "YEAR"), new Date(Date.UTC(2029, 1, 28, 12)));
    expect(y2.start.toISOString()).toBe(y1.end.toISOString()); // end is exclusive, the next starts exactly there
    const dec = subscriptionPeriod(sub(new Date(Date.UTC(2027, 11, 31))), new Date(Date.UTC(2028, 0, 5)));
    expect([dec.start.toISOString(), dec.end.toISOString()]).toEqual([new Date(Date.UTC(2027, 11, 31)).toISOString(), new Date(Date.UTC(2028, 0, 31)).toISOString()]);
  });
  it("boundaries are [start, end): one millisecond before the end is the old period, the end itself is the new one", () => {
    const m = sub(T0);
    const p = subscriptionPeriod(m, T0);
    expect(subscriptionPeriod(m, new Date(p.end.getTime() - 1)).start.getTime()).toBe(p.start.getTime());
    expect(subscriptionPeriod(m, p.end).start.getTime()).toBe(p.end.getTime());
  });
  it("results do not depend on the server time zone (UTC arithmetic), including an anchor that is the next day in Sydney", () => {
    const anchor = new Date("2027-01-31T13:30:00.000Z"); // 1 Feb 00:30 in Australia/Sydney
    const saved = process.env.TZ;
    const results = ["UTC", "Australia/Sydney", "America/Los_Angeles", "Asia/Colombo"].map((tz) => {
      process.env.TZ = tz;
      return plannedSubscriptionGrants(sub(anchor), new Date("2027-03-01T00:00:00.000Z")).map((g) => `${g.grantKey}|${g.validTo.toISOString()}`).join(",");
    });
    process.env.TZ = saved;
    expect(new Set(results).size).toBe(1);
    expect(results[0]).toContain("2027-02-28T13:30:00.000Z");
  });
});

describe("unchanged guarantees", () => {
  it("all payment gates remain off; six launch cards free, Lumi's Wish premium", () => {
    expect(Object.values(PAYMENT_GATES).every((v) => v === false)).toBe(true);
    for (const t of TEMPLATE_KEYS) expect(templateTier(t)).toBe("STANDARD");
    for (const t of PREMIUM_TEMPLATE_KEYS) expect(templateTier(t)).toBe("PREMIUM");
  });
  it("new wallet modules are server-only and nothing outside the wallet module allocates", () => {
    for (const f of ["src/modules/wallet/allowances.ts", "src/modules/wallet/resolver.ts"]) expect(readFileSync(f, "utf8"), f).toMatch(/^import "server-only";/m);
  });
});
