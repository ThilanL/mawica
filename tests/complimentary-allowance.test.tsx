// Complimentary monthly allowance of one named account (src/modules/wallet/complimentary.ts), through the real publish, scheduling, delivery
// and operator-CLI code on the test database, with a controlled clock. HoloWish cases: holowish-entitlement.test.ts, holowish-pilot.test.ts.
import { afterAll, describe, expect, it } from "vitest";
import { execSync } from "node:child_process";
import { renderToStaticMarkup } from "react-dom/server";
import { db } from "@/lib/db";
import { premiumPublishSource } from "@/components/billing/premium-source";
import { StandardPublish } from "@/components/create/CreateWizard";
import { ComplimentaryCards } from "@/components/wallet/WalletView";
import { AccountSuspendedError } from "@/modules/account/suspension";
import { claimDue, processClaim } from "@/modules/delivery/queue";
import { DEFAULT_POLICY } from "@/modules/delivery/config";
import { runOps } from "@/modules/ops/cli";
import { cancelSchedule, createSchedule } from "@/modules/scheduling/service";
import { grantPremiumPasses } from "@/modules/wallet/passes";
import { balances, IdempotencyKeyReuseError, InsufficientCreditsError, intentRefFor, reconcile } from "@/modules/wallet/engine";
import { publishOwnedCard } from "@/modules/wallet/publish";
import { resolveEntitlements } from "@/modules/wallet/resolver";
import { ensureWallet, walletSummary } from "@/modules/wallet/wallet";

const T0 = new Date("2027-01-31T10:00:00.000Z"); // anchored on the 31st: the month ends 28 Feb, then 31 Mar (periods.ts)
const FEB_END = new Date("2027-02-28T10:00:00.000Z");
const ENV = { ...process.env, MAWICA_DEPLOY_ENV: "test", MAWICA_OPERATOR: "ops-vitest" } as Record<string, string | undefined>;
const accounts: string[] = [];
const users: string[] = [];
let k = 0;
const key = (p = "ca") => `${p}${Date.now().toString(36)}x${(++k).toString(36)}`.padEnd(20, "0").slice(0, 40);
type U = { id: string; email: string; emailVerified: boolean };

async function person(o: { verified?: boolean } = {}) {
  const id = crypto.randomUUID();
  const u: U = { id, email: `${id}@comp.example.test`, emailVerified: o.verified ?? true };
  await db.user.create({ data: { id, name: "", email: u.email, emailVerified: u.emailVerified } });
  const acc = await db.$transaction((tx) => ensureWallet(tx, u, T0));
  users.push(id); accounts.push(acc.id);
  return { u, acc };
}
async function ops(args: string[], now = T0) {
  const lines: string[] = [];
  const code = await runOps(["--env", "test", ...args], ENV, { out: (l) => lines.push(l), err: (l) => lines.push(l), now: () => now });
  const text = lines.join("\n");
  return { code, text, token: /--confirm (\S+)/.exec(text)?.[1] ?? "" };
}
const grantArgs = (u: U, cards = 50, holowish = "yes") => ["allowance", "grant", "--user", u.id, "--cards", String(cards), "--holowish", holowish, "--reason", "owner allowance"];
async function allow(u: U, cards = 50, now = T0) {
  const args = grantArgs(u, cards);
  const r = await ops([...args, "--execute", "--confirm", (await ops(args, now)).token], now);
  expect(r.code, r.text).toBe(0);
}
async function revoke(u: U, now = T0) {
  const args = ["allowance", "revoke", "--user", u.id, "--reason", "no longer needed"];
  const r = await ops([...args, "--execute", "--confirm", (await ops(args, now)).token], now);
  expect(r.code, r.text).toBe(0);
}
const card = (templateKey: string, over: Record<string, unknown> = {}) => ({ templateKey, recipientName: "CompTest", senderName: "Sam", message: "Hi", musicTrackId: "none", ...over }) as Parameters<typeof publishOwnedCard>[0];
const publish = (u: U, templateKey = "snow-globe", now = T0, idempotencyKey = key()) => publishOwnedCard(card(templateKey), u, { idempotencyKey, now });
const comp = async (u: U, now = T0) => (await walletSummary(u, now)).complimentary;
const own = (accountId: string, now = T0) => db.$transaction(async (tx) => { const b = await balances(tx, accountId, now); return { total: b.total, premium: b.premium, passes: b.passes }; });
const buyPass = async (accountId: string, intentKey?: string) => {
  const o = await db.billingOrder.create({ data: { accountId, kind: "PREMIUM_PASS", catalogueCode: "premium_card", quantity: 1, amountTotal: 299, status: "PAID", idempotencyKey: key("o"), requestHash: "h", livemode: false,
    intentRef: intentKey ? intentRefFor(accountId, intentKey) : null, intentExpiresAt: intentKey ? new Date(T0.getTime() + 7 * 86_400_000) : null } });
  await db.$transaction((tx) => grantPremiumPasses(tx, { orderId: o.id, paidAt: T0, actor: { type: "SYSTEM", id: "vitest" } }));
};
const schedule = (u: U, idempotencyKey: string, localDate = "2027-02-10") => createSchedule({ ...card("lumis-wish"), saveRecipient: false, channel: "LINK", schedule: { localDate, localTime: "09:00", timeZone: "UTC" } } as never, u, { idempotencyKey, now: T0 });

afterAll(async () => {
  await db.scheduledDelivery.deleteMany({ where: { ownerId: { in: users } } }); // the delivery queue is global: leave none behind
  for (const a of accounts) expect(await db.$transaction((tx) => reconcile(tx, a))).toEqual([]); // every balance equals its ledger
  await db.$disconnect();
});

describe("50 cards a month of any type", () => {
  it("publishes 50 (standard, premium, 3D, video) on the allowance alone; card 51 follows the normal rules", async () => {
    const { u, acc } = await person();
    await walletSummary(u, T0);
    await buyPass(acc.id);
    const before = await own(acc.id);
    await allow(u);
    expect(await comp(u)).toEqual({ limit: 50, used: 0, remaining: 50, nextReset: FEB_END.toISOString(), includesHoloWish: true });
    const types = ["snow-globe", "lumis-wish", "lumis-wish-cinema", "make-a-wish", "panda-party"];
    for (let i = 0; i < 50; i++) await publish(u, types[i % types.length]);
    expect(await comp(u)).toMatchObject({ used: 50, remaining: 0 });
    expect(await own(acc.id)).toEqual(before); // plan credit, welcome gift and purchased pass untouched
    expect(await db.card.count({ where: { ownerId: u.id } })).toBe(50);

    await publish(u, "snow-globe"); // 51: one plan card
    expect(await own(acc.id)).toEqual({ ...before, total: before.total - 1 });
    await publish(u, "lumis-wish"); // 52: one plan card and the welcome gift
    expect(await own(acc.id)).toEqual({ ...before, total: before.total - 2, premium: 0 });
    await publish(u, "lumis-wish"); // 53: the purchased pass, only now
    expect(await own(acc.id)).toMatchObject({ passes: 0, total: before.total - 2 });
    for (let i = before.total - 2; i > 0; i--) await publish(u, "snow-globe");
    await expect(publish(u, "snow-globe")).rejects.toBeInstanceOf(InsufficientCreditsError);
  }, 60_000);

  it("60 concurrent requests publish exactly 50 on the allowance", async () => {
    const { u, acc } = await person();
    await allow(u);
    const plan = (await walletSummary(u, T0)).sends.remaining;
    const res = await Promise.allSettled(Array.from({ length: 60 + plan }, () => publish(u)));
    const failures = res.flatMap((r) => (r.status === "rejected" ? [r.reason] : []));
    expect(failures.every((e) => e instanceof InsufficientCreditsError)).toBe(true);
    expect(failures).toHaveLength(10);
    const spent = await db.ledgerEntry.count({ where: { accountId: acc.id, kind: "RESERVE", grant: { unit: "COMPLIMENTARY" } } });
    expect(spent).toBe(50);
    expect(await comp(u)).toMatchObject({ remaining: 0 });
  }, 60_000);

  it("starts afresh on the wallet's own monthly boundary, with no rollover and no drift from the 31st", async () => {
    const { u, acc } = await person();
    await allow(u);
    for (let i = 0; i < 3; i++) await publish(u);
    const last = new Date(FEB_END.getTime() - 1);
    expect(await comp(u, last)).toMatchObject({ used: 3, remaining: 47 });
    expect(await comp(u, FEB_END)).toMatchObject({ used: 0, remaining: 50, nextReset: "2027-03-31T10:00:00.000Z" });
    expect((await walletSummary(u, FEB_END)).period.nextReset).toBe("2027-03-31T10:00:00.000Z"); // the same boundary as the plan
    const old = await db.creditGrant.findFirstOrThrow({ where: { accountId: acc.id, unit: "COMPLIMENTARY", validTo: FEB_END } });
    expect(old.remaining).toBe(0);
    await publish(u, "snow-globe", FEB_END);
    expect(await comp(u, FEB_END)).toMatchObject({ used: 1, remaining: 49 });
  });

  it("a repeated request returns the same card and uses one credit; the same key with another card is refused", async () => {
    const { u } = await person();
    await allow(u);
    const same = key("same");
    const all = await Promise.all(Array.from({ length: 6 }, () => publish(u, "lumis-wish", T0, same)));
    expect(new Set(all.map((r) => r.slug)).size).toBe(1);
    await expect(publish(u, "snow-globe", T0, same)).rejects.toBeInstanceOf(IdempotencyKeyReuseError);
    expect(await comp(u)).toMatchObject({ used: 1 });
    expect(await db.card.count({ where: { ownerId: u.id } })).toBe(1);
  });

  it("comes before a purchased pass, even one bought for this card: the pass is kept", async () => {
    const { u, acc } = await person();
    await allow(u);
    const cardKey = key("mark");
    await buyPass(acc.id, cardKey);
    await publish(u, "lumis-wish", T0, cardKey);
    expect(await own(acc.id)).toMatchObject({ passes: 1 });
    expect(await comp(u)).toMatchObject({ used: 1 });
  });

  it("a failed publish uses nothing", async () => {
    const { u } = await person();
    await allow(u);
    await expect(publishOwnedCard(card("lumis-wish-cinema", { mediaId: crypto.randomUUID() }), u, { idempotencyKey: key(), now: T0 })).rejects.toThrow();
    expect(await comp(u)).toMatchObject({ used: 0 });
  });
});

describe("scheduled cards", () => {
  it("use one credit when scheduled and none when delivered, even in the next month", async () => {
    const { u } = await person();
    await allow(u);
    const s = await schedule(u, key("sch"), "2027-02-28"); // 09:00, one hour before the reset
    expect(await comp(u)).toMatchObject({ used: 1 });
    const due = new Date("2027-02-28T10:30:00.000Z"); // the worker runs after it
    const ctx = { policy: { ...DEFAULT_POLICY, jitter: 0 }, clock: () => due };
    for (const c of (await claimDue("comp-test", due, { limit: 100, leaseMs: 60_000 })).filter((x) => x.deliveryId === s.schedule.id)) await processClaim(c, ctx as Parameters<typeof processClaim>[1]);
    expect((await db.scheduledDelivery.findUniqueOrThrow({ where: { id: s.schedule.id } })).status).toBe("PUBLISHED");
    expect(await comp(u, due)).toMatchObject({ used: 0, remaining: 50 });
  });
  it("a cancelled schedule returns its credit once; a repeated one holds a single credit", async () => {
    const { u } = await person();
    await allow(u);
    const kk = key("can");
    const s = await schedule(u, kk);
    expect((await schedule(u, kk)).replay).toBe(true);
    expect(await comp(u)).toMatchObject({ used: 1 });
    await cancelSchedule(u, s.schedule.id, T0);
    await cancelSchedule(u, s.schedule.id, T0);
    expect(await comp(u)).toMatchObject({ used: 0 });
  });
});

describe("only the named account, only by the operator", () => {
  it("nobody else has it: another account sees nothing and spends its own credit", async () => {
    const { u } = await person(), other = await person();
    await allow(u);
    const before = await walletSummary(other.u, T0);
    expect(before.complimentary).toBeNull();
    await publish(other.u);
    expect((await walletSummary(other.u, T0)).sends.remaining).toBe(before.sends.remaining - 1);
    expect(await comp(u)).toMatchObject({ used: 0 });
    expect((await db.$transaction((tx) => resolveEntitlements(tx, other.acc.id, T0))).complimentary).toBeNull();
    expect((await db.$transaction((tx) => resolveEntitlements(tx, accounts[accounts.indexOf(other.acc.id) - 1], T0))).sends.premium).toMatchObject({ allowed: true, via: "COMPLIMENTARY" });
  });

  it("follows the user id, not the address: a changed address keeps it, and a new account with the old one gets nothing", async () => {
    const { u } = await person();
    await allow(u);
    const old = u.email;
    await db.user.update({ where: { id: u.id }, data: { email: `moved-${old}` } });
    const id = crypto.randomUUID();
    await db.user.create({ data: { id, name: "", email: old, emailVerified: true } });
    const twin = { id, email: old, emailVerified: true };
    accounts.push((await db.$transaction((tx) => ensureWallet(tx, twin, T0))).id); users.push(id);
    expect(await comp(twin)).toBeNull();
    expect(await comp({ ...u, email: `moved-${old}` })).toMatchObject({ remaining: 50 });
  });

  it("does not bypass suspension or an unverified address", async () => {
    const { u } = await person();
    await allow(u);
    await db.accountSuspension.create({ data: { userId: u.id, suspendedAt: T0, reason: "test", suspendedBy: "ops-vitest" } });
    await expect(publish(u)).rejects.toBeInstanceOf(AccountSuspendedError);
    await db.accountSuspension.delete({ where: { userId: u.id } });
    await db.user.update({ where: { id: u.id }, data: { emailVerified: false } });
    expect(await comp(u)).toBeNull();
  });

  it("granting is a dry run until confirmed, is audited, needs a verified address and allows one at a time", async () => {
    const { u } = await person(), unverified = await person({ verified: false });
    const dry = await ops(grantArgs(u));
    expect(dry.code).toBe(0);
    expect(dry.text).not.toContain(u.email);
    expect(await db.complimentaryAllowance.count({ where: { userId: u.id } })).toBe(0);
    expect((await ops([...grantArgs(u), "--execute", "--confirm", "ALLOW-0000000000"])).code).toBe(3);
    expect((await ops([...grantArgs(u, 49), "--execute", "--confirm", dry.token])).code).toBe(3); // the token covers the amount
    expect((await ops(grantArgs(u, 101))).code).toBe(2);
    await allow(u);
    expect((await ops([...grantArgs(u), "--execute", "--confirm", dry.token])).code).toBe(4); // already active
    expect((await ops(grantArgs(unverified.u))).text).toMatch(/BLOCKED: the address is not verified/);
    const [a] = await db.auditLog.findMany({ where: { action: "wallet.complimentary_granted", meta: { path: ["subject"], equals: u.id } } });
    expect(a.meta).toMatchObject({ operator: "ops-vitest", monthlyCards: 50, includesHoloWish: true });
  });

  it("creates no order, payment, subscription, pass, plan or role", async () => {
    const { u, acc } = await person();
    await allow(u);
    await publish(u, "lumis-wish");
    expect(await Promise.all([db.billingOrder.count({ where: { accountId: acc.id } }), db.billingPayment.count({ where: { accountId: acc.id } }), db.billingSubscription.count({ where: { accountId: acc.id } }), db.premiumPass.count({ where: { accountId: acc.id } })])).toEqual([0, 0, 0, 0]);
    expect((await db.creditAccount.findUniqueOrThrow({ where: { id: acc.id } })).planKey).toBe("free");
    // Only the operator module can create or revoke one: no route, page or component does.
    const callers = execSync("grep -rlE 'grantAllowance|revokeAllowance|grantComplimentary|revokeComplimentary' src", { encoding: "utf8" }).trim().split("\n").sort();
    expect(callers).toEqual(["src/modules/ops/cli.ts", "src/modules/ops/service.ts", "src/modules/wallet/complimentary.ts"]);
  });

  it("the database refuses changed terms, a second active allowance and disguised credit", async () => {
    const { u, acc } = await person();
    await allow(u);
    const row = await db.complimentaryAllowance.findFirstOrThrow({ where: { userId: u.id } });
    await expect(db.complimentaryAllowance.update({ where: { id: row.id }, data: { monthlyCards: 100 } })).rejects.toThrow();
    expect(await db.complimentaryAllowance.findUniqueOrThrow({ where: { id: row.id } })).toEqual(row);
    await expect(db.complimentaryAllowance.create({ data: { userId: u.id, monthlyCards: 5, includesHoloWish: false, reason: "x", grantedBy: "x", grantedAt: T0 } })).rejects.toThrow();
    const g = { accountId: acc.id, amount: 1, remaining: 1, validFrom: T0 };
    await expect(db.creditGrant.create({ data: { ...g, unit: "COMPLIMENTARY", source: "PURCHASE", grantKey: "comp:x", validTo: FEB_END } })).rejects.toThrow();
    await expect(db.creditGrant.create({ data: { ...g, unit: "COMPLIMENTARY", source: "COMPLIMENTARY", grantKey: "comp:x", validTo: null } })).rejects.toThrow();
    await expect(db.creditGrant.create({ data: { ...g, unit: "TOTAL", source: "COMPLIMENTARY", grantKey: "comp:x", validTo: FEB_END } })).rejects.toThrow();
  });
});

describe("revoking", () => {
  it("withdraws unused cards at once and restores normal behaviour; scheduled cards keep their credit", async () => {
    const { u, acc } = await person();
    const plain = await own((await walletSummary(u, T0), acc.id));
    await allow(u);
    const s = await schedule(u, key("keep"));
    await publish(u);
    await revoke(u);
    expect(await comp(u)).toBeNull();
    expect(await own(acc.id)).toEqual(plain);
    await publish(u);
    expect(await own(acc.id)).toEqual({ ...plain, total: plain.total - 1 });
    expect((await db.creditReservation.findFirstOrThrow({ where: { scheduledDelivery: { id: s.schedule.id } } })).status).toBe("HELD");
    await cancelSchedule(u, s.schedule.id, T0); // its credit goes back to the withdrawn allowance, which can't be spent
    await publish(u);
    expect(await own(acc.id)).toEqual({ ...plain, total: plain.total - 2 });
    const row = await db.complimentaryAllowance.findFirstOrThrow({ where: { userId: u.id } });
    expect(row).toMatchObject({ revokedBy: "ops-vitest", revokedReason: "no longer needed" });
    await expect(db.$executeRaw`UPDATE "ComplimentaryAllowance" SET "revokedAt" = NULL, "revokedBy" = NULL, "revokedReason" = NULL WHERE id = ${row.id}::uuid`).rejects.toThrow();
  });
  it("granting again in the same month does not add a second 50", async () => {
    const { u } = await person();
    await allow(u);
    for (let i = 0; i < 4; i++) await publish(u);
    await revoke(u);
    await allow(u);
    expect(await comp(u)).toMatchObject({ limit: 50, used: 4, remaining: 46 });
    await publish(u);
    expect(await comp(u)).toMatchObject({ used: 5, remaining: 45 });
  });
});

describe("what the owner sees", () => {
  it("My Wallet shows the remaining cards and the reset date", () => {
    const html = renderToStaticMarkup(<ComplimentaryCards c={{ limit: 50, used: 8, remaining: 42, nextReset: FEB_END.toISOString() }} />);
    expect(html).toMatch(/42<span[^>]*> of 50 left/);
    expect(html).toContain("Resets on");
    expect(html).toContain("2027");
  });
  it("the creator offers the complimentary card first and does not block an account whose plan is used up", () => {
    expect(premiumPublishSource({ cards: 3, premium: 1, passes: 1, complimentary: 1 }, true)).toBe("complimentary");
    expect(premiumPublishSource({ cards: 3, premium: 1, passes: 1, complimentary: 0 }, true)).toBe("this-card-pass");
    const member = { state: "member" as const, cards: 0, premium: 0, passes: 0, monthsAhead: 1 };
    const noop = () => {};
    const html = (m: typeof member & { complimentary?: number }) => renderToStaticMarkup(<StandardPublish member={m} busy={false} onEdit={noop} onPublish={noop} onSignIn={noop} />);
    expect(html({ ...member, complimentary: 7 })).toMatch(/1 complimentary card<\/strong>\. You have 7 left/);
    expect(html(member)).toContain("No cards left this month");
  });
});
