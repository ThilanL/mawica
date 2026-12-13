import Stripe from "stripe";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { POST as webhook } from "@/app/api/stripe/webhook/route";
import { POST as changeRoute } from "@/app/api/billing/subscription/change/route";
import { DELETE as cancelChangeRoute } from "@/app/api/billing/subscription/change/[id]/route";
import { POST as keepRoute } from "@/app/api/billing/subscription/keep/route";
import { POST as portalRoute } from "@/app/api/billing/portal/route";
import { createSubscriptionCheckout } from "@/modules/billing/checkout/subscription";
import { SWEEP_MIN_AGE_MS } from "@/modules/billing/checkout/sweep";
import { allPurchasingDisabled } from "@/modules/billing/flags";
import { reconcileAll } from "@/modules/billing/integrity";
import { clearPriceCache } from "@/modules/billing/prices";
import { subscriptionCheckoutOpen } from "@/modules/billing/purchase-gate";
import { __setStripeGatewayForTests } from "@/modules/billing/stripe-gateway";
import { invoiceFacts } from "@/modules/billing/subscriptions/adapter";
import { cancelPlanChange, createOwnPortalSession, keepMembership, planChangeSchema, requestPlanChange, SubscriptionManageError } from "@/modules/billing/subscriptions/manage";
import { stripeCancellationAdapter, submitChange } from "@/modules/billing/subscriptions/provider";
import { CHANGE_SUBMIT_GIVE_UP_MS, reconcileSubscriptions } from "@/modules/billing/subscriptions/sweep";
import { ensureWallet, walletSummary } from "@/modules/wallet/wallet";
import { fakeStripe, nowS, PRICES } from "./stubs/fake-stripe-subscriptions";
vi.mock("next/server", async (importActual) => ({ ...(await importActual<typeof import("next/server")>()), connection: async () => undefined })); // authorizeBilling awaits connection() (request time only)

// E2D: subscription management against a fake Stripe (no network; obviously fake ids). Plus monthly → annual (immediate, settled by
// the paid proration invoice), annual → monthly (subscription schedule, applied at the verified renewal), move to Free (cancel at
// period end), keep membership, change cancellation, provider failures and retries, the sweep, the Customer Portal, the immediate
// cancellation adapter for account deletion, and ownership. The committed gates stay closed: services are called directly.

const SECRET = "whsec_vitest_only_" + "e2de2de2de2de2de2de2de2de2de2de2d";
const PREFIX = `evt_vitest_e2d_${Date.now().toString(36)}_`;
const key = () => crypto.randomUUID().replace(/-/g, "");
let ev = 0;

function signedPost(event: object) {
  const payload = JSON.stringify(event);
  const sig = Stripe.webhooks.generateTestHeaderString({ payload, secret: SECRET });
  return webhook(new Request("http://localhost:3000/api/stripe/webhook", { method: "POST", headers: { "content-type": "application/json", "stripe-signature": sig }, body: payload }));
}
const sendEvent = async (type: string, object: Record<string, unknown>) => {
  const id = `${PREFIX}${++ev}`;
  const res = await signedPost({ id, object: "event", api_version: "2026-11-18.endive", created: nowS(), livemode: false, type, data: { object } });
  expect(res.status).toBe(200);
  return db.stripeEvent.findUniqueOrThrow({ where: { id } }).then((r) => ({ status: r.status, outcome: r.outcome }));
};

let fake: ReturnType<typeof fakeStripe>;
const install = () => { fake = fakeStripe(); __setStripeGatewayForTests(fake.gateway); };
const open = { gateOpen: () => true, siteUrl: "http://localhost:3000" };
const subObj = (subId: string) => ({ id: subId, object: "subscription", customer: fake.subs.get(subId)!.customer, metadata: fake.subs.get(subId)!.metadata });
const invObj = (invId: string) => ({ id: invId, object: "invoice", parent: { subscription_details: { subscription: fake.invoices.get(invId)!.sub, metadata: fake.subs.get(fake.invoices.get(invId)!.sub)!.metadata } } });
const local = (subId: string) => db.billingSubscription.findUniqueOrThrow({ where: { stripeSubscriptionId: subId } });
const change = (id: string) => db.subscriptionChange.findUniqueOrThrow({ where: { id } });

async function mkUser() {
  const id = crypto.randomUUID();
  const u = { id, email: `${id}@e2d.example.test`, emailVerified: true };
  await db.user.create({ data: { id, name: "", email: u.email, emailVerified: true } });
  const acc = await db.$transaction((tx) => ensureWallet(tx, u, new Date()));
  return { u, accountId: acc.id };
}
/** An ACTIVE Plus member (verified through the webhook). */
async function member(interval: "month" | "year" = "month") {
  const { u, accountId } = await mkUser();
  const out = await createSubscriptionCheckout(u, { plan: "plus", interval }, { idempotencyKey: key(), ...open });
  const a = await db.subscriptionCheckout.findUniqueOrThrow({ where: { id: out.checkoutId } });
  const { subId } = fake.pay(a.stripeCheckoutSessionId!);
  await sendEvent("checkout.session.completed", { id: a.stripeCheckoutSessionId!, object: "checkout.session" });
  expect((await local(subId)).entitlementState).toBe("ACTIVE");
  return { u, accountId, subId };
}
const rejects = (p: Promise<unknown>, code: string) => expect(p).rejects.toMatchObject({ code });

let savedSecret: string | undefined;
// P2C: these suites model an open sandbox window, so the kill switch is open (a closed switch is covered in p2c-payment-controls).
let savedSwitch: string | undefined;
beforeAll(() => {
  savedSecret = process.env.STRIPE_WEBHOOK_SECRET; process.env.STRIPE_WEBHOOK_SECRET = SECRET;
  savedSwitch = process.env.MAWICA_NEW_PURCHASES; process.env.MAWICA_NEW_PURCHASES = "open";
});
afterEach(() => { __setStripeGatewayForTests(null); clearPriceCache(); });
afterAll(async () => {
  if (savedSecret === undefined) delete process.env.STRIPE_WEBHOOK_SECRET; else process.env.STRIPE_WEBHOOK_SECRET = savedSecret;
  if (savedSwitch === undefined) delete process.env.MAWICA_NEW_PURCHASES; else process.env.MAWICA_NEW_PURCHASES = savedSwitch;
  await db.$disconnect();
});

describe("committed state: subscription management is closed", () => {
  it("every gate is off and all four routes answer 404 before anything else is evaluated", async () => {
    expect(allPurchasingDisabled()).toBe(true);
    expect(subscriptionCheckoutOpen()).toBe(false);
    const h = { "content-type": "application/json", "idempotency-key": key() };
    const responses = await Promise.all([
      changeRoute(new Request("http://localhost:3000/api/billing/subscription/change", { method: "POST", headers: h, body: JSON.stringify({ plan: "plus", interval: "year" }) })),
      cancelChangeRoute(new Request("http://localhost:3000/api/billing/subscription/change/x", { method: "DELETE" }), { params: Promise.resolve({ id: crypto.randomUUID() }) }),
      keepRoute(new Request("http://localhost:3000/api/billing/subscription/keep", { method: "POST" })),
      portalRoute(new Request("http://localhost:3000/api/billing/portal", { method: "POST" })),
    ]);
    expect(responses.map((r) => r.status)).toEqual([404, 404, 404, 404]);
  });

  it("the request schema allows only Plus monthly/annual or Free: no Unlimited, Corporate, price ids or extra fields", () => {
    expect(planChangeSchema.safeParse({ plan: "plus", interval: "year" }).success).toBe(true);
    expect(planChangeSchema.safeParse({ plan: "free" }).success).toBe(true);
    for (const bad of [{ plan: "unlimited", interval: "month" }, { plan: "corporate", interval: "year" }, { plan: "plus" }, { plan: "plus", interval: "year", price: "price_x" }, { plan: "free", interval: "month" }]) {
      expect(planChangeSchema.safeParse(bad).success).toBe(false);
    }
  });
});

describe("monthly → annual: immediate, settled only by the paid proration invoice", () => {
  it("sends exactly one price swap (always_invoice, pending_if_incomplete); the plan changes only on the verified invoice", async () => {
    install();
    const m = await member("month");
    const before = await local(m.subId);
    const k = key();
    const r = await requestPlanChange(m.u, { plan: "plus", interval: "year" }, { idempotencyKey: k });
    expect(r).toMatchObject({ submitted: true, replay: false, change: { kind: "INTERVAL_CHANGE", status: "AWAITING_SETTLEMENT", toInterval: "YEAR", effectiveMode: "IMMEDIATE" } });
    const updates = fake.writes.filter((w) => w.op === "update");
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({ id: m.subId, key: `mawica-change-${r.change.id}`, params: { items: [{ id: `si_fake_${m.subId}`, price: PRICES.plus_year.id, quantity: 1 }], proration_behavior: "always_invoice", payment_behavior: "pending_if_incomplete" } });
    expect(await change(r.change.id)).toMatchObject({ targetPriceId: PRICES.plus_year.id, status: "AWAITING_SETTLEMENT" });
    expect((await change(r.change.id)).providerSubmittedAt).not.toBeNull();
    expect((await local(m.subId))).toMatchObject({ interval: "MONTH", stripePriceId: PRICES.plus_month.id }); // nothing changes on request

    // The same key is a replay: no second Stripe write.
    expect(await requestPlanChange(m.u, { plan: "plus", interval: "year" }, { idempotencyKey: k })).toMatchObject({ replay: true, change: { id: r.change.id } });
    expect(fake.writes.filter((w) => w.op === "update")).toHaveLength(1);

    const inv = fake.subs.get(m.subId)!.latest!;
    expect(await sendEvent("invoice.paid", invObj(inv))).toMatchObject({ status: "PROCESSED", outcome: "SYNCED" });
    const c = await change(r.change.id);
    expect(c).toMatchObject({ status: "APPLIED", settlementKind: "CHARGE", settlementInvoiceRef: inv });
    expect(c.settlementAmountMinor).toBe(fake.invoices.get(inv)!.total);
    const after = await local(m.subId);
    expect(after).toMatchObject({ interval: "YEAR", catalogueCode: "plus_year", stripePriceId: PRICES.plus_year.id, entitlementState: "ACTIVE" });
    expect(after.billingAnchor!.getTime()).toBe(fake.invoices.get(inv)!.start * 1000);
    expect(await change(r.change.id)).toMatchObject({ anchorBefore: before.billingAnchor, anchorAfter: after.billingAnchor }); // the declared anchor move
    expect((await walletSummary(m.u)).plan.key).toBe("plus");

    // Duplicate delivery changes nothing; the next annual renewal is accepted at the new price; reconciliation is clean.
    await sendEvent("invoice.paid", invObj(inv));
    expect(await db.subscriptionLifecycleEvent.count({ where: { subscriptionId: after.id, kind: "CHANGE_APPLIED", NOT: { dedupeKey: "change:activation" } } })).toBe(1);
    const renewal = fake.renew(m.subId, true);
    expect(await sendEvent("invoice.paid", invObj(renewal))).toMatchObject({ outcome: "SYNCED" });
    expect((await local(m.subId)).paidThrough!.getTime()).toBe(fake.invoices.get(renewal)!.end * 1000);
    const problems = (await db.$transaction((tx) => reconcileAll(tx, new Date()))).filter((p) => [after.id, m.accountId, r.change.id].includes(p.ref));
    expect(problems).toEqual([]);
  });

  it("a failed proration payment fails the change; the monthly membership is untouched and a new request is allowed", async () => {
    install();
    const m = await member("month");
    fake.knobs.updatePayment = "failed";
    const r = await requestPlanChange(m.u, { plan: "plus", interval: "year" }, { idempotencyKey: key() });
    const inv = fake.subs.get(m.subId)!.latest!;
    expect(fake.subs.get(m.subId)!.price).toBe(PRICES.plus_month.id); // pending_if_incomplete: Stripe kept the old price
    await rejects(requestPlanChange(m.u, { plan: "plus", interval: "year" }, { idempotencyKey: key() }), "CHANGE_IN_PROGRESS");
    await rejects(cancelPlanChange(m.u, r.change.id), "CHANGE_IN_PROGRESS");
    expect(await sendEvent("invoice.payment_failed", invObj(inv))).toMatchObject({ outcome: "SYNCED" });
    expect(await change(r.change.id)).toMatchObject({ status: "FAILED", failureReason: "PAYMENT_FAILED" });
    expect(await local(m.subId)).toMatchObject({ interval: "MONTH", stripePriceId: PRICES.plus_month.id, entitlementState: "ACTIVE" });
    fake.knobs.updatePayment = "paid";
    fake.subs.get(m.subId)!.pendingPrice = null; // Stripe's pending update expired
    expect((await requestPlanChange(m.u, { plan: "plus", interval: "year" }, { idempotencyKey: key() })).change.status).toBe("AWAITING_SETTLEMENT");
  });

  it("a proration invoice Mawica did not request is never treated as settlement", () => {
    const inv = { id: "in_fake_x", livemode: false, billing_reason: "subscription_update", status: "paid", currency: "aud", total: 5000, amount_paid: 5000, status_transitions: { paid_at: 1 },
      parent: { subscription_details: { subscription: "sub_fake_x" } }, lines: { data: [{ amount: 6000, period: { start: 1, end: 2 }, pricing: { price_details: { price: PRICES.plus_year.id } } }] } } as unknown as Stripe.Invoice;
    const localSub = { accountId: crypto.randomUUID(), subscriptionRef: "sub_fake_x", priceId: PRICES.plus_month.id, amount: 1000 };
    expect(invoiceFacts(inv, localSub, new Date())).toBe("SKIP");
    expect(invoiceFacts(inv, localSub, new Date(), { id: crypto.randomUUID(), effectiveMode: "AT_RENEWAL", priceId: PRICES.plus_year.id, amount: 6000 })).toBe("SKIP");
    expect(invoiceFacts(inv, localSub, new Date(), { id: crypto.randomUUID(), effectiveMode: "IMMEDIATE", priceId: PRICES.plus_year.id, amount: 5999 })).toBe("MISMATCH");
    const ok = invoiceFacts(inv, localSub, new Date(), { id: "00000000-0000-4000-8000-000000000001", effectiveMode: "IMMEDIATE", priceId: PRICES.plus_year.id, amount: 6000 });
    expect(ok).toMatchObject([{ kind: "CHANGE_SETTLED", factId: "inv_change:in_fake_x", amountMinor: 5000, currency: "aud", priceRef: PRICES.plus_year.id }]);
  });
});

describe("annual → monthly: a subscription schedule, applied at the verified renewal", () => {
  it("creates one tagged schedule (current phase, then monthly); the renewal at the monthly price applies the change", async () => {
    install();
    const m = await member("year");
    const r = await requestPlanChange(m.u, { plan: "plus", interval: "month" }, { idempotencyKey: key() });
    expect(r.change).toMatchObject({ kind: "INTERVAL_CHANGE", status: "SCHEDULED", effectiveMode: "AT_RENEWAL" });
    const sched = [...fake.schedules.entries()].find(([, s]) => s.sub === m.subId)!;
    expect(sched[1]).toMatchObject({ status: "active", metadata: { mawica_change_id: r.change.id, mawica_account_id: m.accountId } });
    expect(sched[1].phases.map((p) => p.price)).toEqual([PRICES.plus_year.id, PRICES.plus_month.id]);
    expect(fake.writes.find((w) => w.op === "schedule.update")!.params).toMatchObject({ end_behavior: "release", proration_behavior: "none" });
    expect(await change(r.change.id)).toMatchObject({ providerRef: sched[0], targetPriceId: PRICES.plus_month.id });
    expect(await local(m.subId)).toMatchObject({ interval: "YEAR" });

    // The subscription now carries the schedule: a subscription.updated re-fetch is accepted (no PRICE_MISMATCH).
    expect((await sendEvent("customer.subscription.updated", subObj(m.subId))).status).toBe("PROCESSED");
    const renewal = fake.renew(m.subId, true);
    expect(fake.invoices.get(renewal)!.price).toBe(PRICES.plus_month.id);
    expect(await sendEvent("invoice.paid", invObj(renewal))).toMatchObject({ outcome: "SYNCED" });
    expect(await change(r.change.id)).toMatchObject({ status: "APPLIED" });
    const after = await local(m.subId);
    expect(after).toMatchObject({ interval: "MONTH", catalogueCode: "plus_month", stripePriceId: PRICES.plus_month.id, entitlementState: "ACTIVE" });
    expect(after.billingAnchor!.getTime()).toBe(fake.invoices.get(renewal)!.start * 1000);
    expect(after.paidThrough!.getTime()).toBe(fake.invoices.get(renewal)!.end * 1000);
    // Monthly renewals continue at the monthly amount.
    const next = fake.renew(m.subId, true);
    expect(await sendEvent("invoice.paid", invObj(next))).toMatchObject({ outcome: "SYNCED" });
  });

  it("withdrawing the change releases the schedule; the annual renewal is unaffected; the sweep finds nothing left to release", async () => {
    install();
    const m = await member("year");
    const r = await requestPlanChange(m.u, { plan: "plus", interval: "month" }, { idempotencyKey: key() });
    const view = await cancelPlanChange(m.u, r.change.id);
    expect(view.status).toBe("CANCELLED");
    const schedId = (await change(r.change.id)).providerRef!;
    expect(fake.schedules.get(schedId)!.status).toBe("released");
    expect(fake.subs.get(m.subId)!.schedule).toBeNull();
    const sweep = await reconcileSubscriptions({ accountId: m.accountId });
    expect(sweep.outcomes.SCHEDULE_RELEASED).toBeUndefined();
    const renewal = fake.renew(m.subId, true);
    expect(fake.invoices.get(renewal)!.price).toBe(PRICES.plus_year.id);
    expect(await sendEvent("invoice.paid", invObj(renewal))).toMatchObject({ outcome: "SYNCED" });
    expect(await local(m.subId)).toMatchObject({ interval: "YEAR" });
  });

  it("if the release failed, the sweep releases the orphaned Mawica schedule", async () => {
    install();
    const m = await member("year");
    const r = await requestPlanChange(m.u, { plan: "plus", interval: "month" }, { idempotencyKey: key() });
    const realRelease = fake.gateway.releaseSubscriptionSchedule;
    fake.gateway.releaseSubscriptionSchedule = async () => { throw new Error("fake Stripe: unavailable"); };
    await cancelPlanChange(m.u, r.change.id);
    const schedId = (await change(r.change.id)).providerRef!;
    expect(fake.schedules.get(schedId)!.status).toBe("active");
    fake.gateway.releaseSubscriptionSchedule = realRelease;
    const sweep = await reconcileSubscriptions({ accountId: m.accountId });
    expect(sweep.outcomes.SCHEDULE_RELEASED).toBe(1);
    expect(fake.schedules.get(schedId)!.status).toBe("released");
  });
});

describe("move to Free (cancel at period end) and keep membership", () => {
  it("sends cancel_at_period_end; the verified fact schedules it; keeping the membership revokes it through Stripe", async () => {
    install();
    const m = await member("month");
    const r = await requestPlanChange(m.u, { plan: "free" }, { idempotencyKey: key() });
    expect(r.change).toMatchObject({ kind: "TO_FREE", status: "AWAITING_SETTLEMENT" });
    expect(fake.writes.filter((w) => w.op === "update")).toEqual([expect.objectContaining({ params: { cancel_at_period_end: true }, key: `mawica-change-${r.change.id}` })]);
    expect((await local(m.subId)).cancelAtPeriodEnd).toBe(false); // not until Stripe confirms
    await sendEvent("customer.subscription.updated", subObj(m.subId));
    expect((await local(m.subId)).cancelAtPeriodEnd).toBe(true);
    expect(await change(r.change.id)).toMatchObject({ status: "SCHEDULED" });

    await rejects(requestPlanChange(m.u, { plan: "plus", interval: "year" }, { idempotencyKey: key() }), "CANCELLATION_SCHEDULED");
    await rejects(cancelPlanChange(m.u, r.change.id), "CANCELLATION_SCHEDULED");

    expect(await keepMembership(m.u)).toEqual({ status: "REVOKE_REQUESTED" });
    const revoke = fake.writes.filter((w) => w.op === "update").at(-1)!;
    expect(revoke.params).toEqual({ cancel_at_period_end: false });
    expect(revoke.key).toMatch(/^mawica-resume-/);
    expect((await local(m.subId)).cancelAtPeriodEnd).toBe(true); // still the verified state until the fact arrives
    await sendEvent("customer.subscription.updated", subObj(m.subId));
    expect((await local(m.subId)).cancelAtPeriodEnd).toBe(false);
    expect(await change(r.change.id)).toMatchObject({ status: "CANCELLED" });
    await rejects(keepMembership(m.u), "NOT_CANCELLING");
  });

  it("keeping the membership before Stripe's confirmation arrives withdraws the unconfirmed request; a late event changes nothing", async () => {
    install();
    const m = await member("month");
    const r = await requestPlanChange(m.u, { plan: "free" }, { idempotencyKey: key() });
    await keepMembership(m.u);
    expect(await change(r.change.id)).toMatchObject({ status: "CANCELLED" });
    await sendEvent("customer.subscription.updated", subObj(m.subId)); // the original "cancel" event, delivered late
    expect(await local(m.subId)).toMatchObject({ cancelAtPeriodEnd: false, entitlementState: "ACTIVE" });
  });

  it("the paid term ends at Stripe → ENDED, the TO_FREE change is APPLIED and the wallet is on Free", async () => {
    install();
    const m = await member("month");
    const r = await requestPlanChange(m.u, { plan: "free" }, { idempotencyKey: key() });
    await sendEvent("customer.subscription.updated", subObj(m.subId));
    Object.assign(fake.subs.get(m.subId)!, { status: "canceled", endedAt: nowS() });
    await sendEvent("customer.subscription.deleted", subObj(m.subId));
    expect(await local(m.subId)).toMatchObject({ entitlementState: "ENDED" });
    expect(await change(r.change.id)).toMatchObject({ status: "APPLIED" });
    expect((await walletSummary(m.u)).plan.key).toBe("free");
  });
});

describe("provider failures, retries and the sweep", () => {
  it("a connection error leaves the change open and unsubmitted; the same key retries and sends it once", async () => {
    install();
    const m = await member("month");
    const k = key();
    fake.knobs.failNext = "before";
    await rejects(requestPlanChange(m.u, { plan: "plus", interval: "year" }, { idempotencyKey: k }), "PROVIDER_UNAVAILABLE");
    const [c] = await db.subscriptionChange.findMany({ where: { subscriptionId: (await local(m.subId)).id, kind: "INTERVAL_CHANGE" } });
    expect(c).toMatchObject({ status: "AWAITING_SETTLEMENT", providerSubmittedAt: null });
    expect(fake.writes.filter((w) => w.op === "update")).toHaveLength(0);
    expect((await requestPlanChange(m.u, { plan: "plus", interval: "year" }, { idempotencyKey: k })).replay).toBe(true);
    expect(fake.writes.filter((w) => w.op === "update")).toHaveLength(1);
  });

  it("a timeout after Stripe applied the change is detected from Stripe's state: the retry never sends a second update", async () => {
    install();
    const m = await member("month");
    fake.knobs.failNext = "after";
    const k = key();
    await rejects(requestPlanChange(m.u, { plan: "free" }, { idempotencyKey: k }), "PROVIDER_UNAVAILABLE");
    expect(fake.subs.get(m.subId)!.cancelAtPeriodEnd).toBe(true);
    const [c] = await db.subscriptionChange.findMany({ where: { subscriptionId: (await local(m.subId)).id, kind: "TO_FREE" } });
    expect(c.providerSubmittedAt).toBeNull();
    // The sweep (after five minutes) confirms it from Stripe's state.
    const sweep = await reconcileSubscriptions({ accountId: m.accountId, now: new Date(Date.now() + SWEEP_MIN_AGE_MS + 60_000) });
    expect(sweep.outcomes.CHANGE_SUBMITTED).toBe(1);
    expect((await change(c.id)).providerSubmittedAt).not.toBeNull();
    expect(fake.writes.filter((w) => w.op === "update")).toHaveLength(1);
  });

  it("a change that cannot be sent for a day is closed as FAILED (PROVIDER_UNAVAILABLE); a submitted change never is", async () => {
    install();
    const m = await member("month");
    fake.gateway.updateSubscription = async () => { throw new Error("fake Stripe: unavailable"); };
    await rejects(requestPlanChange(m.u, { plan: "plus", interval: "year" }, { idempotencyKey: key() }), "PROVIDER_UNAVAILABLE");
    const [c] = await db.subscriptionChange.findMany({ where: { subscriptionId: (await local(m.subId)).id, kind: "INTERVAL_CHANGE" } });
    const early = await reconcileSubscriptions({ accountId: m.accountId, now: new Date(Date.now() + SWEEP_MIN_AGE_MS + 60_000) });
    expect(early.errors).toBeGreaterThan(0);
    expect((await change(c.id)).status).toBe("AWAITING_SETTLEMENT");
    const late = await reconcileSubscriptions({ accountId: m.accountId, now: new Date(Date.now() + CHANGE_SUBMIT_GIVE_UP_MS + 60_000) });
    expect(late.outcomes.CHANGE_FAILED_UNSUBMITTED).toBe(1);
    expect(await change(c.id)).toMatchObject({ status: "FAILED", failureReason: "PROVIDER_UNAVAILABLE" });
  });

  it("live-mode and ended subscriptions are never written", async () => {
    install();
    const m = await member("month");
    fake.subs.get(m.subId)!.livemode = true;
    await rejects(requestPlanChange(m.u, { plan: "plus", interval: "year" }, { idempotencyKey: key() }), "PROVIDER_UNAVAILABLE");
    const m2 = await member("month");
    fake.subs.get(m2.subId)!.status = "canceled"; // ended at Stripe; the webhook has not arrived yet
    await rejects(requestPlanChange(m2.u, { plan: "free" }, { idempotencyKey: key() }), "PROVIDER_UNAVAILABLE");
    expect(await submitChange(crypto.randomUUID(), new Date())).toBe("NOT_OPEN");
    expect(fake.writes.filter((w) => w.op === "update")).toHaveLength(0);
  });
});

describe("ownership and the Customer Portal", () => {
  it("another user's change answers NOT_FOUND; a user without a membership has nothing to change or keep", async () => {
    install();
    const m = await member("year");
    const r = await requestPlanChange(m.u, { plan: "plus", interval: "month" }, { idempotencyKey: key() });
    const other = await mkUser();
    await rejects(cancelPlanChange(other.u, r.change.id), "NOT_FOUND");
    await rejects(cancelPlanChange(other.u, "not-a-uuid"), "NOT_FOUND");
    await rejects(requestPlanChange(other.u, { plan: "free" }, { idempotencyKey: key() }), "NO_SUBSCRIPTION");
    await rejects(keepMembership(other.u), "NO_SUBSCRIPTION");
    expect((await change(r.change.id)).status).toBe("SCHEDULED");
    await rejects(requestPlanChange(m.u, { plan: "plus", interval: "month" }, { idempotencyKey: "short" }), "INVALID_IDEMPOTENCY_KEY");
    await rejects(requestPlanChange(m.u, { plan: "plus", interval: "year" }, { idempotencyKey: key() }), "NO_CHANGE");
    expect(SubscriptionManageError).toBeDefined();
  });

  it("the Portal needs the owner-approved configuration, the caller's own sandbox customer and an open wallet; it returns a billing.stripe.com URL only", async () => {
    install();
    const m = await member("month");
    await rejects(createOwnPortalSession(m.u, { configurationId: "" }), "PORTAL_UNAVAILABLE");
    await rejects(createOwnPortalSession(m.u, { configurationId: "cfg_not_a_portal_config" }), "PORTAL_UNAVAILABLE");
    const cfg = "bpc_fake1234567890";
    const out = await createOwnPortalSession(m.u, { configurationId: cfg, siteUrl: "http://localhost:3000" });
    expect(new URL(out.url).host).toBe("billing.stripe.com");
    const call = fake.writes.find((w) => w.op === "portal")!;
    const cust = await db.billingCustomer.findFirstOrThrow({ where: { accountId: m.accountId } });
    expect(call.params).toEqual({ customer: cust.stripeCustomerRef, configuration: cfg, return_url: "http://localhost:3000/account/membership" });
    fake.knobs.portalUrl = "https://evil.example.test/p/session";
    await rejects(createOwnPortalSession(m.u, { configurationId: cfg }), "PROVIDER_RESPONSE_INVALID");
    const none = await mkUser();
    await rejects(createOwnPortalSession(none.u, { configurationId: cfg }), "NO_BILLING_ACCOUNT");
    await db.creditAccount.update({ where: { id: m.accountId }, data: { closedAt: new Date() } });
    fake.knobs.portalUrl = null;
    await expect(createOwnPortalSession(m.u, { configurationId: cfg })).rejects.toThrow();
  });
});

describe("account deletion: immediate cancellation adapter", () => {
  it("cancels once, without proration or a final invoice (gateway contract), and is a no-op for an ended subscription", async () => {
    install();
    const m = await member("month");
    const row = await local(m.subId);
    await stripeCancellationAdapter.requestCancellation({ subscriptionId: row.id, stripeSubscriptionId: m.subId, reason: "ACCOUNT_DELETION" });
    await stripeCancellationAdapter.requestCancellation({ subscriptionId: row.id, stripeSubscriptionId: m.subId, reason: "ACCOUNT_DELETION" });
    expect(fake.writes.filter((w) => w.op === "cancel")).toEqual([{ op: "cancel", id: m.subId, key: `mawica-cancel-${row.id}` }]);
    await sendEvent("customer.subscription.deleted", subObj(m.subId));
    expect(await local(m.subId)).toMatchObject({ entitlementState: "ENDED" });
  });
});

describe("P2C: the purchase kill switch closes only what charges now", () => {
  it("closed: monthly → annual is refused (PURCHASES_PAUSED) and nothing is sent; move to Free and annual → monthly still work", async () => {
    install();
    const closed = () => false;
    const m = await member("month");
    const changesBefore = await db.subscriptionChange.count({ where: { subscriptionId: (await local(m.subId)).id } });
    await rejects(requestPlanChange(m.u, { plan: "plus", interval: "year" }, { idempotencyKey: key(), upgradesOpen: closed }), "PURCHASES_PAUSED");
    expect(fake.writes.filter((w) => w.op === "update")).toEqual([]);
    expect(await db.subscriptionChange.count({ where: { subscriptionId: (await local(m.subId)).id } })).toBe(changesBefore); // nothing recorded
    const toFree = await requestPlanChange(m.u, { plan: "free" }, { idempotencyKey: key(), upgradesOpen: closed });
    expect(toFree.change).toMatchObject({ kind: "TO_FREE", status: "AWAITING_SETTLEMENT" });

    const a = await member("year");
    const down = await requestPlanChange(a.u, { plan: "plus", interval: "month" }, { idempotencyKey: key(), upgradesOpen: closed });
    expect(down.change).toMatchObject({ status: "SCHEDULED" });
    expect(down.submitted).toBe(true);
  });

  it("open (the default reads MAWICA_NEW_PURCHASES): the same upgrade is accepted", async () => {
    install();
    const m = await member("month");
    const r = await requestPlanChange(m.u, { plan: "plus", interval: "year" }, { idempotencyKey: key() });
    expect(r.change).toMatchObject({ status: "AWAITING_SETTLEMENT" });
  });
});

describe("P2C (D1): the subscription sweep is round robin", () => {
  it("every live subscription is re-checked within ceil(n / batch) runs, even when nothing changes", async () => {
    install();
    const ours = [await member("month"), await member("month"), await member("year")];
    const live = await db.billingSubscription.count({ where: { entitlementState: { not: "ENDED" }, livemode: false } });
    const batch = 2;
    for (let run = 0; run < Math.ceil((live + 10) / batch); run++) {
      await reconcileSubscriptions({ now: new Date(), limit: batch });
      const swept = await db.billingSubscription.count({ where: { stripeSubscriptionId: { in: ours.map((o) => o.subId) }, lastSweptAt: { not: null } } });
      if (swept === ours.length) break;
    }
    const rows = await db.billingSubscription.findMany({ where: { stripeSubscriptionId: { in: ours.map((o) => o.subId) } } });
    expect(rows.every((r) => r.lastSweptAt !== null)).toBe(true);
    // An unchanged sync left the entitlement state alone: the cursor is bookkeeping only.
    expect(rows.map((r) => r.entitlementState)).toEqual(["ACTIVE", "ACTIVE", "ACTIVE"]);
    const first = new Map(rows.map((r) => [r.id, r.lastSweptAt!.getTime()]));
    // Re-running with batch = 1 picks the least recently swept row first (never the one just swept).
    await reconcileSubscriptions({ now: new Date(), limit: 1 });
    const after = await db.billingSubscription.findMany({ where: { id: { in: [...first.keys()] } } });
    const moved = after.filter((r) => r.lastSweptAt!.getTime() !== first.get(r.id));
    expect(moved.length).toBeLessThanOrEqual(1);
  });
});
