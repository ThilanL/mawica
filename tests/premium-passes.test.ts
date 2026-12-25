import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { afterAll, describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { balances, ensurePeriodGrants, InsufficientCreditsError, intentRefFor, reconcile, reserveCredits, settleReservation } from "@/modules/wallet/engine";
import { publishOwnedCard } from "@/modules/wallet/publish";
import { assignPlan, ensureWallet, walletSummary } from "@/modules/wallet/wallet";
import {
  beginPassRefund, completePassRefund, correctPassBalance, failPassRefund, grantPremiumPasses, passRefundEligibility,
  PassStateError, reconcilePasses, releaseEarmark, reverseRedemption, UnauthorisedPassOperationError,
} from "@/modules/wallet/passes";
import { PAYMENT_GATES } from "@/modules/billing/flags";
import { createSchedule } from "@/modules/scheduling/service";

// Controlled clock: every operation receives an explicit `now`; nothing waits in real time.
const T0 = new Date("2027-03-10T09:00:00.000Z");
const DAY = 86_400_000;
const at = (days: number) => new Date(T0.getTime() + days * DAY);
const SYSTEM = { type: "SYSTEM" as const, id: "vitest" };
const STAFF = { type: "STAFF" as const, id: "staff-vitest-1" };
const CUSTOMER = { type: "CUSTOMER" as const, id: "customer" };
const accounts: string[] = [];
let k = 0;
const key = (p = "k") => `${p}${Date.now().toString(36)}x${(++k).toString(36)}`.padEnd(20, "0").slice(0, 40);

type U = { id: string; email: string; emailVerified: boolean };
async function mkAccount(opts: { verified?: boolean } = {}) {
  const id = crypto.randomUUID();
  const u: U = { id, email: `${id}@passes.example.test`, emailVerified: opts.verified ?? false };
  await db.user.create({ data: { id, name: "", email: u.email, emailVerified: u.emailVerified } });
  const acc = await db.$transaction((tx) => ensureWallet(tx, u, T0));
  accounts.push(acc.id);
  return { u, acc };
}
async function paidOrder(accountId: string, opts: { quantity?: number; intentKey?: string; status?: "PAID" | "PENDING" } = {}) {
  return db.billingOrder.create({
    data: {
      accountId, kind: "PREMIUM_PASS", catalogueCode: "premium_card", quantity: opts.quantity ?? 1, amountTotal: 299 * (opts.quantity ?? 1),
      status: opts.status ?? "PAID", idempotencyKey: key("o"), requestHash: "h", livemode: false,
      intentRef: opts.intentKey ? intentRefFor(accountId, opts.intentKey) : null,
      intentExpiresAt: opts.intentKey ? new Date(T0.getTime() + 7 * DAY) : null,
    },
  });
}
const grant = (orderId: string, paidAt = T0) => db.$transaction((tx) => grantPremiumPasses(tx, { orderId, paidAt, actor: SYSTEM }));
type CardInput = { templateKey: "lumis-wish" | "snow-globe"; recipientName: string; senderName: string; message: string; musicTrackId: "snowlight-on-the-sleigh-path" };
const premiumCard: CardInput = { templateKey: "lumis-wish", recipientName: "PassTest", senderName: "Sam", message: "Hi", musicTrackId: "snowlight-on-the-sleigh-path" as const };
const standardCard: CardInput = { ...premiumCard, templateKey: "snow-globe" };
const publish = (u: U, card = premiumCard, opts: { k?: string; now?: Date } = {}) => publishOwnedCard(card, u, { idempotencyKey: opts.k ?? key("p"), now: opts.now ?? T0 });
// Like walletSummary: the current period's allowance is created lazily (idempotent) before balances are read.
const bal = (accountId: string, now = T0) => db.$transaction(async (tx) => {
  const a = await tx.creditAccount.findUniqueOrThrow({ where: { id: accountId }, select: { id: true, planKey: true, periodAnchor: true } });
  await ensurePeriodGrants(tx, a, now);
  return balances(tx, accountId, now);
});
const passRow = (id: string) => db.premiumPass.findUniqueOrThrow({ where: { id } });
const events = (passId: string) => db.premiumPassEvent.findMany({ where: { passId }, orderBy: { id: "asc" } }).then((e) => e.map((x) => x.kind));
async function exhaustTotal(u: U) { for (let i = 0; i < 10; i++) await publish(u, standardCard); }

afterAll(async () => {
  // Ledger, pass and audit rows are append-only by design; the accounts stay (anonymised) like every other wallet test.
  const drift = await db.$transaction(async (tx) => (await Promise.all(accounts.map((a) => reconcile(tx, a)))).flat());
  const passDrift = await db.$transaction(async (tx) => (await Promise.all(accounts.map((a) => reconcilePasses(tx, a)))).flat());
  expect(drift).toEqual([]);
  expect(passDrift).toEqual([]);
  await db.scheduledDelivery.deleteMany({ where: { card: { recipientName: { startsWith: "PassTest" } } } }); // the delivery queue is global: leave none behind
  await db.$disconnect();
});

describe("purchase grant", () => {
  it("a verified paid order grants one pass: ledger GRANT +1, audit PURCHASED, separate from premium allowance", async () => {
    const { acc } = await mkAccount();
    const order = await paidOrder(acc.id);
    const [g] = await grant(order.id);
    expect(g).toMatchObject({ ordinal: 1, created: true, earmarked: false });
    expect(await bal(acc.id)).toMatchObject({ passes: 1, premium: 0 });
    const pass = await passRow(g.passId);
    expect(pass).toMatchObject({ status: "AVAILABLE", orderId: order.id, intentRef: null });
    const grantRow = await db.creditGrant.findUniqueOrThrow({ where: { id: pass.grantId } });
    expect(grantRow).toMatchObject({ unit: "PREMIUM_PASS", source: "PURCHASE", amount: 1, remaining: 1, validTo: null, grantKey: `purchase:${order.id}:1` });
    expect(await events(g.passId)).toEqual(["PURCHASED"]);
    expect((await db.billingOrder.findUniqueOrThrow({ where: { id: order.id } })).fulfilledAt).not.toBeNull();
  });
  it("is idempotent: repeated and 20 concurrent grants create each pass exactly once", async () => {
    const { acc } = await mkAccount();
    const order = await paidOrder(acc.id, { quantity: 3 });
    const first = await grant(order.id);
    expect(first.map((p) => p.created)).toEqual([true, true, true]);
    const again = await Promise.all(Array.from({ length: 20 }, () => grant(order.id)));
    expect(again.flat().every((p) => p.created === false)).toBe(true);
    expect(await db.premiumPass.count({ where: { orderId: order.id } })).toBe(3);
    expect(await db.creditGrant.count({ where: { accountId: acc.id, unit: "PREMIUM_PASS" } })).toBe(3);
    expect((await bal(acc.id)).passes).toBe(3);
  });
  it("refuses unpaid orders, other order kinds and anything not in the database", async () => {
    const { acc } = await mkAccount();
    await expect(grant((await paidOrder(acc.id, { status: "PENDING" })).id)).rejects.toBeInstanceOf(PassStateError);
    const event = await db.billingOrder.create({ data: { accountId: acc.id, kind: "EVENT_PASS", catalogueCode: "event", amountTotal: 6000, status: "PAID", idempotencyKey: key("e"), requestHash: "h", livemode: false } });
    await expect(grant(event.id)).rejects.toBeInstanceOf(PassStateError);
    await expect(grant(crypto.randomUUID())).rejects.toThrow();
    expect((await bal(acc.id)).passes).toBe(0);
  });
});

describe("redemption order (allowances first, passes are self-contained)", () => {
  it("a Free customer with no regular sends left can still send a premium card with a pass: no regular credit needed", async () => {
    const { u, acc } = await mkAccount();
    await exhaustTotal(u);
    await grant((await paidOrder(acc.id)).id);
    expect(await bal(acc.id)).toMatchObject({ total: 0, passes: 1 });
    const out = await publish(u);
    expect(out.replay).toBe(false);
    expect(await bal(acc.id)).toMatchObject({ total: 0, passes: 0 });
    const card = await db.card.findUniqueOrThrow({ where: { slug: out.slug } });
    expect(card.tier).toBe("PREMIUM");
  });
  it("standard sends never use a pass", async () => {
    const { u, acc } = await mkAccount();
    await exhaustTotal(u);
    await grant((await paidOrder(acc.id)).id);
    await expect(publish(u, standardCard)).rejects.toMatchObject({ unit: "TOTAL" });
    expect((await bal(acc.id)).passes).toBe(1);
  });
  it("the welcome gift (allowance) is used before a pass, and the pass after it", async () => {
    const { u, acc } = await mkAccount({ verified: true });
    await grant((await paidOrder(acc.id)).id);
    expect(await bal(acc.id)).toMatchObject({ premium: 1, premiumFromWelcome: 1, passes: 1, total: 10 });
    await publish(u);
    expect(await bal(acc.id)).toMatchObject({ premium: 0, passes: 1, total: 9 }); // welcome + 1 TOTAL, pass untouched
    await publish(u);
    expect(await bal(acc.id)).toMatchObject({ premium: 0, passes: 0, total: 9 }); // pass alone, no TOTAL
  });
  it("Plus premium allowance is used before a pass", async () => {
    const { u, acc } = await mkAccount();
    await db.$transaction((tx) => assignPlan(tx, acc.id, "plus", T0));
    await grant((await paidOrder(acc.id)).id);
    await publish(u);
    expect(await bal(acc.id)).toMatchObject({ total: 49, premium: 4, passes: 1 });
  });
  it("unchanged behaviour without passes: no TOTAL → TOTAL error (welcome untouched); TOTAL but no premium → PREMIUM error", async () => {
    const a = await mkAccount({ verified: true });
    await exhaustTotal(a.u);
    await expect(publish(a.u)).rejects.toMatchObject({ unit: "TOTAL" });
    expect((await bal(a.acc.id)).premiumFromWelcome).toBe(1);
    const b = await mkAccount();
    await expect(publish(b.u)).rejects.toMatchObject({ unit: "PREMIUM" });
    expect((await bal(b.acc.id)).total).toBe(10); // nothing partially spent
  });
});

describe("card-specific purchase (7-day earmark)", () => {
  it("is used for its own card even when an allowance is available, and is not usable by other cards for 7 days", async () => {
    const { u, acc } = await mkAccount({ verified: true }); // has welcome premium + 10 total
    const cardKey = key("card");
    const [g] = await grant((await paidOrder(acc.id, { intentKey: cardKey })).id);
    expect(g.earmarked).toBe(true);
    expect((await passRow(g.passId)).intentExpiresAt?.toISOString()).toBe(at(7).toISOString());
    // Another premium card uses the allowance (welcome), not the earmarked pass…
    await publish(u, premiumCard, { now: at(1) });
    expect(await bal(acc.id, at(1))).toMatchObject({ premiumFromWelcome: 0, passes: 1 });
    // …and with no allowance left, it cannot take the earmarked pass either.
    await expect(publish(u, premiumCard, { now: at(1) })).rejects.toBeInstanceOf(InsufficientCreditsError);
    // The card it was bought for redeems it.
    await publish(u, premiumCard, { k: cardKey, now: at(2) });
    expect(await passRow(g.passId)).toMatchObject({ status: "REDEEMED" });
  });
  it("after 7 days an unused earmarked pass becomes a general pass (no job needed); purchase reference kept", async () => {
    const { u, acc } = await mkAccount();
    await exhaustTotal(u);
    const order = await paidOrder(acc.id, { intentKey: key("card") });
    const [g] = await grant(order.id);
    await expect(publish(u, premiumCard, { now: at(6.99) })).rejects.toBeInstanceOf(InsufficientCreditsError);
    await publish(u, premiumCard, { now: at(7) });
    expect(await passRow(g.passId)).toMatchObject({ status: "REDEEMED", orderId: order.id });
  });
  it("the wallet summary shows bought passes apart from plan credits, and which ones work for any card (display only)", async () => {
    const { u, acc } = await mkAccount({ verified: true });
    expect((await walletSummary(u, at(1))).premium).toMatchObject({ remaining: 1, passes: 0, passesForAnyCard: 0 });
    await grant((await paidOrder(acc.id, { intentKey: key("card") })).id);
    await grant((await paidOrder(acc.id)).id);
    expect((await walletSummary(u, at(1))).premium).toMatchObject({ remaining: 1, welcomeCredit: 1, passes: 2, passesForAnyCard: 1 });
    expect((await walletSummary(u, at(7))).premium).toMatchObject({ passes: 2, passesForAnyCard: 2 }); // earmark ended
  });
  it("scheduling uses passes like publishing: this card's earmarked pass by its key, else a general pass with no card credit", async () => {
    const { u, acc } = await mkAccount({ verified: true });
    await publish(u, premiumCard); // welcome credit gone
    const cardKey = key("card");
    const [mark] = await grant((await paidOrder(acc.id, { intentKey: cardKey })).id);
    const input = { ...premiumCard, saveRecipient: false, channel: "LINK", schedule: { localDate: "2027-03-20", localTime: "09:00", timeZone: "UTC" } };
    await createSchedule(input as never, u, { idempotencyKey: cardKey, now: at(1) });
    expect(await passRow(mark.passId)).toMatchObject({ status: "HELD" });
    for (let i = 0; i < 9; i++) await publish(u, standardCard); // 1 TOTAL went with the welcome publish; the earmarked schedule used none
    const [gen] = await grant((await paidOrder(acc.id)).id);
    await createSchedule({ ...input, recipientName: "PassTest2" } as never, u, { idempotencyKey: key("s"), now: at(1) });
    expect(await passRow(gen.passId)).toMatchObject({ status: "HELD" });
    expect(await bal(acc.id, at(1))).toMatchObject({ total: 0, premium: 0, passes: 0 });
  });
  it("an earmark can be released early (audited), making the pass general immediately", async () => {
    const { u, acc } = await mkAccount();
    await exhaustTotal(u);
    const [g] = await grant((await paidOrder(acc.id, { intentKey: key("card") })).id);
    expect(await db.$transaction((tx) => releaseEarmark(tx, { accountId: acc.id, passId: g.passId, actor: CUSTOMER }))).toBe(true);
    await publish(u, premiumCard, { now: at(1) });
    expect(await events(g.passId)).toEqual(["PURCHASED", "EARMARK_RELEASED", "HELD", "REDEEMED"]);
  });
});

describe("concurrency", () => {
  it("20 concurrent premium sends against one pass: exactly one succeeds, the pass is redeemed once", async () => {
    const { u, acc } = await mkAccount();
    await exhaustTotal(u);
    const [g] = await grant((await paidOrder(acc.id)).id);
    const results = await Promise.allSettled(Array.from({ length: 20 }, () => publish(u)));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected").every((r) => (r as PromiseRejectedResult).reason instanceof InsufficientCreditsError)).toBe(true);
    expect(await passRow(g.passId)).toMatchObject({ status: "REDEEMED" });
    expect(await db.ledgerEntry.count({ where: { grantId: (await passRow(g.passId)).grantId, kind: "RESERVE" } })).toBe(1);
  });
  it("refund vs redemption racing on the same pass: never both succeed (10 races)", async () => {
    for (let i = 0; i < 10; i++) {
      const { u, acc } = await mkAccount();
      await exhaustTotal(u);
      const [g] = await grant((await paidOrder(acc.id)).id);
      const [refund, send] = await Promise.allSettled([
        db.$transaction((tx) => beginPassRefund(tx, { accountId: acc.id, passId: g.passId, now: at(1), actor: STAFF, refundRef: `re_race_${i}` })),
        publish(u, premiumCard, { now: at(1) }),
      ]);
      const ok = [refund, send].filter((r) => r.status === "fulfilled");
      expect(ok).toHaveLength(1);
      const status = (await passRow(g.passId)).status;
      expect(status).toBe(refund.status === "fulfilled" ? "REFUND_PENDING" : "REDEEMED");
    }
  });
});

describe("holds, releases and survival", () => {
  it("a held pass (e.g. scheduled card) returns on release and is redeemed on commit; it never expires", async () => {
    const { acc } = await mkAccount();
    const [g] = await grant((await paidOrder(acc.id)).id);
    const account = { id: acc.id, planKey: "free", periodAnchor: T0 };
    // Exhaust the TOTAL allowance through the engine so the premium reservation must use the pass.
    for (let i = 0; i < 10; i++) await db.$transaction((tx) => reserveCredits(tx, account, { key: key("std"), request: { i }, premium: false, now: T0 }));
    const r1 = await db.$transaction((tx) => reserveCredits(tx, account, { key: key("sch"), request: { s: 1 }, premium: true, deliverAt: at(30), now: T0 }));
    expect(await passRow(g.passId)).toMatchObject({ status: "HELD", reservationId: r1.reservationId });
    await db.$transaction((tx) => settleReservation(tx, acc.id, r1.reservationId, "RELEASE", { now: at(400) })); // long after: still restored
    expect(await passRow(g.passId)).toMatchObject({ status: "AVAILABLE", reservationId: null });
    expect((await bal(acc.id, at(400))).passes).toBe(1);
    const r2 = await db.$transaction((tx) => reserveCredits(tx, account, { key: key("sch"), request: { s: 2 }, premium: true, now: at(400) }));
    await db.$transaction((tx) => settleReservation(tx, acc.id, r2.reservationId, "COMMIT", { now: at(401) }));
    expect(await passRow(g.passId)).toMatchObject({ status: "REDEEMED", reservationId: r2.reservationId });
    expect(await events(g.passId)).toEqual(["PURCHASED", "HELD", "RELEASED", "HELD", "REDEEMED"]);
  });
  it("purchased passes survive cancellation / downgrade (plan change) and period expiry", async () => {
    const { acc } = await mkAccount();
    await db.$transaction((tx) => assignPlan(tx, acc.id, "plus", T0));
    await grant((await paidOrder(acc.id)).id);
    await db.$transaction((tx) => assignPlan(tx, acc.id, "free", at(3)));
    expect((await bal(acc.id, at(3))).passes).toBe(1);
    expect((await bal(acc.id, at(3650))).passes).toBe(1); // ten years later
  });
});

describe("refunds", () => {
  it("voluntary refund within 14 days: pending holds the pass (cannot be redeemed), completion is terminal and updates the order", async () => {
    const { u, acc } = await mkAccount();
    await exhaustTotal(u);
    const order = await paidOrder(acc.id);
    const [g] = await grant(order.id);
    const r = await db.$transaction((tx) => beginPassRefund(tx, { accountId: acc.id, passId: g.passId, now: at(13.9), actor: CUSTOMER, refundRef: "re_vol_1" }));
    expect(r.basis).toBe("VOLUNTARY_14_DAY");
    expect(await passRow(g.passId)).toMatchObject({ status: "REFUND_PENDING" });
    expect((await bal(acc.id, at(14))).passes).toBe(0);
    await expect(publish(u, premiumCard, { now: at(14) })).rejects.toBeInstanceOf(InsufficientCreditsError);
    await db.$transaction((tx) => completePassRefund(tx, { accountId: acc.id, passId: g.passId, now: at(15), actor: SYSTEM, refundRef: "re_vol_1" }));
    await db.$transaction((tx) => completePassRefund(tx, { accountId: acc.id, passId: g.passId, now: at(15), actor: SYSTEM, refundRef: "re_vol_1" })); // idempotent
    expect(await passRow(g.passId)).toMatchObject({ status: "REFUNDED" });
    expect((await db.billingOrder.findUniqueOrThrow({ where: { id: order.id } })).status).toBe("REFUNDED");
    const kinds = (await db.ledgerEntry.findMany({ where: { grantId: (await passRow(g.passId)).grantId }, orderBy: { id: "asc" } })).map((e) => `${e.kind}:${e.delta}`);
    expect(kinds).toEqual(["GRANT:1", "REFUND_HOLD:-1"]);
  });
  it("after 14 days the voluntary refund is refused, but an authorised statutory remedy is not limited by the window", async () => {
    const { acc } = await mkAccount();
    const [g] = await grant((await paidOrder(acc.id)).id);
    await expect(db.$transaction((tx) => beginPassRefund(tx, { accountId: acc.id, passId: g.passId, now: at(14), actor: CUSTOMER, refundRef: "re_late" })))
      .rejects.toMatchObject({ reason: "VOLUNTARY_WINDOW_EXPIRED" });
    await expect(db.$transaction((tx) => beginPassRefund(tx, { accountId: acc.id, passId: g.passId, now: at(200), actor: CUSTOMER, refundRef: "re_s", statutory: { authorisedBy: "x", reference: "ACL-1" } })))
      .rejects.toBeInstanceOf(UnauthorisedPassOperationError);
    const r = await db.$transaction((tx) => beginPassRefund(tx, { accountId: acc.id, passId: g.passId, now: at(200), actor: STAFF, refundRef: "re_s", statutory: { authorisedBy: STAFF.id, reference: "ACL-1" } }));
    expect(r.basis).toBe("STATUTORY");
    expect(passRefundEligibility({ status: "AVAILABLE", purchasedAt: T0 }, at(200), { authorisedBy: " ", reference: "x" })).toEqual({ eligible: false, reason: "STATUTORY_NOT_AUTHORISED" });
  });
  it("a used pass is never auto-refunded (statutory review instead); a refund request alone revokes nothing", async () => {
    const { u, acc } = await mkAccount();
    await exhaustTotal(u);
    const [g] = await grant((await paidOrder(acc.id)).id);
    expect(passRefundEligibility(await passRow(g.passId), at(1))).toEqual({ eligible: true, basis: "VOLUNTARY_14_DAY" }); // asking changes nothing
    expect((await bal(acc.id, at(1))).passes).toBe(1);
    await publish(u, premiumCard, { now: at(1) });
    await expect(db.$transaction((tx) => beginPassRefund(tx, { accountId: acc.id, passId: g.passId, now: at(2), actor: CUSTOMER, refundRef: "re_used" })))
      .rejects.toMatchObject({ reason: "USED_PASS_REQUIRES_STATUTORY_REVIEW" });
  });
  it("refund failure restores the entitlement (REFUND_RELEASE +1), idempotently, and the pass is redeemable again", async () => {
    const { u, acc } = await mkAccount();
    await exhaustTotal(u);
    const [g] = await grant((await paidOrder(acc.id)).id);
    await db.$transaction((tx) => beginPassRefund(tx, { accountId: acc.id, passId: g.passId, now: at(1), actor: CUSTOMER, refundRef: "re_fail" }));
    for (let i = 0; i < 2; i++) await db.$transaction((tx) => failPassRefund(tx, { accountId: acc.id, passId: g.passId, now: at(2), actor: SYSTEM, refundRef: "re_fail", reason: "card_declined" }));
    expect(await passRow(g.passId)).toMatchObject({ status: "AVAILABLE", refundPendingAt: null });
    await publish(u, premiumCard, { now: at(3) });
    expect(await events(g.passId)).toEqual(["PURCHASED", "REFUND_PENDING", "REFUND_FAILED", "HELD", "REDEEMED"]);
  });
  it("another account can never touch the pass", async () => {
    const a = await mkAccount();
    const b = await mkAccount();
    const [g] = await grant((await paidOrder(a.acc.id)).id);
    await expect(db.$transaction((tx) => beginPassRefund(tx, { accountId: b.acc.id, passId: g.passId, now: at(1), actor: CUSTOMER, refundRef: "re_x" }))).rejects.toThrow("No such premium pass");
    await expect(db.$transaction((tx) => releaseEarmark(tx, { accountId: b.acc.id, passId: g.passId, actor: CUSTOMER }))).rejects.toThrow("No such premium pass");
  });
});

describe("reversal and administrative correction", () => {
  it("a redeemed pass can be restored after an eligible delivery failure by system/staff with evidence; never by the customer", async () => {
    const { u, acc } = await mkAccount();
    await exhaustTotal(u);
    const [g] = await grant((await paidOrder(acc.id)).id);
    await publish(u);
    await expect(db.$transaction((tx) => reverseRedemption(tx, { accountId: acc.id, passId: g.passId, actor: CUSTOMER, reason: "x", evidenceRef: "y" }))).rejects.toBeInstanceOf(UnauthorisedPassOperationError);
    await expect(db.$transaction((tx) => reverseRedemption(tx, { accountId: acc.id, passId: g.passId, actor: STAFF, reason: "failed", evidenceRef: " " }))).rejects.toBeInstanceOf(UnauthorisedPassOperationError);
    await db.$transaction((tx) => reverseRedemption(tx, { accountId: acc.id, passId: g.passId, actor: SYSTEM, reason: "delivery permanently failed", evidenceRef: "attempt:abc" }));
    expect(await passRow(g.passId)).toMatchObject({ status: "AVAILABLE", reservationId: null });
    await expect(db.$transaction((tx) => reverseRedemption(tx, { accountId: acc.id, passId: g.passId, actor: SYSTEM, reason: "again", evidenceRef: "attempt:abc" }))).rejects.toBeInstanceOf(PassStateError);
    expect((await bal(acc.id)).passes).toBe(1);
  });
  it("correction is staff-only with evidence, compensates via ADJUST, and keeps the ledger reconciled", async () => {
    const { acc } = await mkAccount();
    const [g] = await grant((await paidOrder(acc.id)).id);
    const pass = await passRow(g.passId);
    // Simulate drift left by a faulty past operation: the balance was taken without a status change (ledger itself stays consistent).
    await db.$executeRaw`UPDATE "CreditGrant" SET remaining = 0 WHERE id = ${pass.grantId}::uuid`;
    await db.$executeRaw`INSERT INTO "LedgerEntry" ("accountId","grantId",kind,delta,reason) VALUES (${acc.id}::uuid, ${pass.grantId}::uuid, 'ADJUST', -1, 'simulated faulty op')`;
    expect(await db.$transaction((tx) => reconcilePasses(tx, acc.id))).toEqual([{ passId: g.passId, grantId: pass.grantId, problem: "BALANCE_MISMATCH" }]);
    await expect(db.$transaction((tx) => correctPassBalance(tx, { accountId: acc.id, passId: g.passId, actor: SYSTEM, reason: "fix", evidenceRef: "INC-1" }))).rejects.toBeInstanceOf(UnauthorisedPassOperationError);
    await expect(db.$transaction((tx) => correctPassBalance(tx, { accountId: acc.id, passId: g.passId, actor: STAFF, reason: "fix", evidenceRef: "" }))).rejects.toBeInstanceOf(UnauthorisedPassOperationError);
    expect(await db.$transaction((tx) => correctPassBalance(tx, { accountId: acc.id, passId: g.passId, actor: STAFF, reason: "restore after INC-1", evidenceRef: "INC-1" }))).toBe(1);
    expect(await db.$transaction((tx) => correctPassBalance(tx, { accountId: acc.id, passId: g.passId, actor: STAFF, reason: "again", evidenceRef: "INC-1" }))).toBe(0);
    expect(await db.$transaction((tx) => reconcilePasses(tx, acc.id))).toEqual([]);
    expect(await db.$transaction((tx) => reconcile(tx, acc.id))).toEqual([]);
    const ev = await db.premiumPassEvent.findMany({ where: { passId: g.passId, kind: "ADJUSTED" } });
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ actorType: "STAFF", actorId: STAFF.id, evidenceRef: "INC-1" });
  });
});

describe("database guarantees", () => {
  it("audit events and pass rows are append-only / non-deletable; illegal transitions and identity changes are refused", async () => {
    const { acc } = await mkAccount();
    const [g] = await grant((await paidOrder(acc.id)).id);
    const ev = await db.premiumPassEvent.findFirstOrThrow({ where: { passId: g.passId } });
    await expect(db.$executeRaw`UPDATE "PremiumPassEvent" SET reason = 'x' WHERE id = ${ev.id}`).rejects.toThrow();
    await expect(db.$executeRaw`DELETE FROM "PremiumPassEvent" WHERE id = ${ev.id}`).rejects.toThrow();
    await expect(db.$executeRaw`DELETE FROM "PremiumPass" WHERE id = ${g.passId}::uuid`).rejects.toThrow();
    await expect(db.$executeRaw`UPDATE "PremiumPass" SET status = 'REDEEMED', "redeemedAt" = now() WHERE id = ${g.passId}::uuid`).rejects.toThrow(); // AVAILABLE -> REDEEMED skips HELD
    await expect(db.$executeRaw`UPDATE "PremiumPass" SET "orderId" = gen_random_uuid() WHERE id = ${g.passId}::uuid`).rejects.toThrow();
    await expect(db.$executeRaw`UPDATE "PremiumPass" SET "intentRef" = 'x', "intentExpiresAt" = now() WHERE id = ${g.passId}::uuid`).rejects.toThrow(); // earmark only releasable
    await db.$transaction((tx) => beginPassRefund(tx, { accountId: acc.id, passId: g.passId, now: at(1), actor: CUSTOMER, refundRef: "re_t" }));
    await db.$transaction((tx) => completePassRefund(tx, { accountId: acc.id, passId: g.passId, now: at(1), actor: SYSTEM, refundRef: "re_t" }));
    await expect(db.$executeRaw`UPDATE "PremiumPass" SET status = 'AVAILABLE', "refundedAt" = NULL, "refundPendingAt" = NULL WHERE id = ${g.passId}::uuid`).rejects.toThrow(); // REFUNDED is terminal
  });
  it("ledger rules for the new kinds and the pass grant shape are enforced by CHECK constraints", async () => {
    const { acc } = await mkAccount();
    const [g] = await grant((await paidOrder(acc.id)).id);
    const pass = await passRow(g.passId);
    await expect(db.$executeRaw`INSERT INTO "LedgerEntry" ("accountId","grantId",kind,delta) VALUES (${acc.id}::uuid, ${pass.grantId}::uuid, 'REFUND_HOLD', 1)`).rejects.toThrow();
    await expect(db.$executeRaw`INSERT INTO "LedgerEntry" ("accountId","grantId",kind,delta) VALUES (${acc.id}::uuid, ${pass.grantId}::uuid, 'REFUND_RELEASE', -1)`).rejects.toThrow();
    await expect(db.$executeRaw`INSERT INTO "CreditGrant" ("accountId",unit,source,"grantKey",amount,remaining,"validFrom","validTo") VALUES (${acc.id}::uuid, 'PREMIUM_PASS', 'PURCHASE', 'bad1', 1, 1, now(), now() + interval '1 day')`).rejects.toThrow();
    await expect(db.$executeRaw`INSERT INTO "CreditGrant" ("accountId",unit,source,"grantKey",amount,remaining,"validFrom") VALUES (${acc.id}::uuid, 'PREMIUM_PASS', 'ADJUSTMENT', 'bad2', 1, 1, now())`).rejects.toThrow();
    await expect(db.$executeRaw`INSERT INTO "CreditGrant" ("accountId",unit,source,"grantKey",amount,remaining,"validFrom") VALUES (${acc.id}::uuid, 'PREMIUM_PASS', 'PURCHASE', 'bad3', 5, 5, now())`).rejects.toThrow();
  });
});

describe("boundaries", () => {
  it("nothing outside the wallet module can create passes (no route, page, webhook or component), and every payment gate is still off", () => {
    const hits = execFileSync("grep", ["-rln", "grantPremiumPasses", "src", "--include=*.ts", "--include=*.tsx"], { encoding: "utf8" }).split("\n").filter(Boolean).filter((f) => !f.includes("generated")).sort();
    // E2B B3: the single approved crediting path is verified Checkout fulfilment (plan §8); still no route, page, webhook or component.
    expect(hits).toEqual(["src/modules/billing/checkout/fulfil.ts", "src/modules/wallet/passes.ts"]);
    expect(Object.values(PAYMENT_GATES).every((v) => v === false)).toBe(true);
  });
  it("the pass service is server-only", () => {
    expect(readFileSync("src/modules/wallet/passes.ts", "utf8")).toMatch(/^import "server-only";/m);
  });
});
