// HW8-A: the HoloWish purchase journey end to end, with Stripe replaced by a FAKE gateway (no network, no Stripe account). It drives the
// real code path: the existing Premium pass checkout service (gate opened only through its test seam; committed gates stay closed), the
// real signed webhook route and verified fulfilment, the real HoloWish upload service, the real fenced worker transactions (synthetic
// renditions), the real /api/cards route and the real recipient media route. This is NOT the real Stripe sandbox run (see the HW8-A
// report): it proves the server sequence the sandbox run will exercise.
import Stripe from "stripe";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { db } from "@/lib/db";
import type { Prisma } from "@/generated/prisma/client";
import { createPremiumPassCheckout, CheckoutError } from "@/modules/billing/checkout/premium-pass";
import { reconcilePendingCheckoutOrders } from "@/modules/billing/checkout/sweep";
import { PAYMENT_GATES } from "@/modules/billing/flags";
import { clearPriceCache } from "@/modules/billing/prices";
import { __setStripeGatewayForTests, type StripeGateway } from "@/modules/billing/stripe-gateway";
import { HOLO_CONSENT } from "@/modules/holowish/consent";
import { HOLOWISH_ENTITLEMENT_MESSAGE } from "@/modules/holowish/copy";
import { filesystemHoloStore } from "@/modules/holowish/store-fs";
import type { HoloStore } from "@/modules/holowish/store";
import { publishedKey, RENDITION_NAMES } from "@/modules/holowish/paths";
import type { RenditionName } from "@/modules/holowish/manifest";
import { completeUpload, initiateUpload, putChunk } from "@/modules/holowish/upload";
import { claimNext, finaliseRendered, WORKER_POLICY } from "@/modules/holowish/worker/jobs";
import { getPublishedCard } from "@/modules/cards/service";
import { beginPassRefund, completePassRefund, reconcilePasses } from "@/modules/wallet/passes";
import { reconcile } from "@/modules/wallet/engine";
import { ensureWallet, walletSummary } from "@/modules/wallet/wallet";
import { noSubscriptionWrites } from "./stubs/fake-stripe-subscriptions";

const session = vi.hoisted(() => ({ user: null as null | { id: string; email: string; emailVerified: boolean } }));
vi.mock("@/modules/auth/session", () => ({ getRequestUser: async () => session.user, getSessionUser: async () => session.user }));
const storeRoot = mkdtempSync(path.join(tmpdir(), "holo-hw8a-test-"));
vi.hoisted(() => { process.env.MAWICA_HOLOWISH_UPLOADS = "on"; process.env.MAWICA_HOLOWISH_PUBLISHING = "on"; });
process.env.MAWICA_HOLOWISH_FS_ROOT = storeRoot;

import { POST as webhookPost } from "@/app/api/stripe/webhook/route";
import { POST as cardsPost } from "@/app/api/cards/route";
import { GET as mediaGet } from "@/app/api/holowish/media/[id]/[rendition]/route";

const ORIGIN = "http://localhost:3000";
const SECRET = "whsec_vitest_only_" + "hw8ahw8ahw8ahw8ahw8ahw8ahw8ahw8a";
const LOOKUP = "mawica_premium_card_aud_v1";
const store: HoloStore = filesystemHoloStore(storeRoot);
const accounts: string[] = [];
let n = 0;
const seq = () => `${Date.now().toString(36)}${(++n).toString(36)}`;
const key = () => randomUUID().replace(/-/g, "");
const dec = (v: string) => ({ toString: () => v }) as unknown as Stripe.Price["unit_amount_decimal"];
let ipN = 0;
const ip = () => `192.0.2.${(++ipN % 240) + 1}`;

// ---------------------------------------------------------------- fake Stripe (same shapes as tests/e2b-b3.test.ts)
type Phase = "open" | "paid" | "expired";
function fakeStripe() {
  const recs = new Map<string, { params: Stripe.Checkout.SessionCreateParams; phase: Phase; piId: string; chargeId: string; paidAt: number }>();
  const customers = new Map<string, Stripe.Customer>();
  const build = (id: string): Stripe.Checkout.Session => {
    const r = recs.get(id);
    if (!r) throw new Error("No such checkout session");
    const md = r.params.metadata!;
    const paid = r.phase === "paid";
    const charge = { id: r.chargeId, object: "charge", livemode: false, paid: true, captured: true, status: "succeeded", amount: 299, currency: "aud", created: r.paidAt, payment_intent: r.piId };
    return {
      id, object: "checkout.session", livemode: false, mode: "payment", client_reference_id: r.params.client_reference_id, metadata: { ...md }, customer: r.params.customer,
      amount_total: 299, currency: "aud", expires_at: r.params.expires_at, url: r.phase === "open" ? `https://checkout.stripe.com/c/pay/${id}` : null,
      status: r.phase === "open" ? "open" : r.phase === "expired" ? "expired" : "complete", payment_status: paid ? "paid" : "unpaid",
      payment_intent: paid ? { id: r.piId, object: "payment_intent", livemode: false, amount_received: 299, currency: "aud", customer: r.params.customer, metadata: { ...md }, status: "succeeded", latest_charge: charge } : null,
      line_items: { object: "list", has_more: false, data: [{ id: `li_fake_${id}`, quantity: 1, amount_total: 299, currency: "aud", price: { id: (r.params.line_items![0] as { price: string }).price, lookup_key: LOOKUP } }] },
    } as unknown as Stripe.Checkout.Session;
  };
  const gateway: StripeGateway = {
    async retrieveOwnAccount() { return { id: "acct_fake0000000000000", country: "AU", default_currency: "aud", charges_enabled: true }; },
    async listPricesByLookupKey() {
      return [{ id: "price_fake_premium", object: "price", active: true, livemode: false, lookup_key: LOOKUP, currency: "aud", unit_amount: 299, unit_amount_decimal: dec("299"),
        billing_scheme: "per_unit", type: "one_time", recurring: null, metadata: { mawica_catalogue_code: "premium_card" }, product: { id: "mawica_premium_pass", object: "product", active: true } } as unknown as Stripe.Price];
    },
    async createCustomer({ accountId }, k) {
      if (!customers.has(k)) customers.set(k, { id: `cus_fake_${seq()}`, object: "customer", livemode: false, metadata: { mawica_account_id: accountId } } as unknown as Stripe.Customer);
      return customers.get(k)!;
    },
    async createCheckoutSession(params) {
      const id = `cs_test_fake_${seq()}`;
      recs.set(id, { params, phase: "open", piId: `pi_fake_${seq()}`, chargeId: `ch_fake_${seq()}`, paidAt: Math.floor(Date.now() / 1000) });
      return build(id);
    },
    async retrieveCheckoutSession(id) { return build(id); },
    async expireCheckoutSession(id) { const r = recs.get(id)!; if (r.phase !== "open") throw new Error("session is not open"); r.phase = "expired"; return build(id); },
    async retrieveSubscription() { throw new Error("not used"); },
    async retrieveInvoice() { throw new Error("not used"); },
    ...noSubscriptionWrites,
  };
  return { gateway, recs, set: (id: string, phase: Phase) => { recs.get(id)!.phase = phase; } };
}
let fake: ReturnType<typeof fakeStripe>;
let ev = 0;
function webhook(type: string, sessionId: string, id = `evt_vitest_hw8a_${seq()}_${++ev}`) {
  const payload = JSON.stringify({ id, object: "event", api_version: "2026-11-18.endive", created: Math.floor(Date.now() / 1000), livemode: false, type, data: { object: { id: sessionId, object: "checkout.session" } } });
  const sig = Stripe.webhooks.generateTestHeaderString({ payload, secret: SECRET });
  return { id, send: () => webhookPost(new Request(`${ORIGIN}/api/stripe/webhook`, { method: "POST", headers: { "content-type": "application/json", "stripe-signature": sig }, body: payload })) };
}
const outcome = (id: string) => db.stripeEvent.findUniqueOrThrow({ where: { id } }).then((r) => r.outcome);

// ---------------------------------------------------------------- customer helpers
type U = { id: string; email: string; emailVerified: boolean };
async function freeUserWithWelcome(): Promise<U & { accountId: string }> {
  const id = randomUUID();
  const u = { id, email: `${id}@holo-hw8a.example.test`, emailVerified: true };
  await db.user.create({ data: { id, name: "", email: u.email, emailVerified: true } });
  const acc = await db.$transaction((tx) => ensureWallet(tx, u, new Date()));
  accounts.push(acc.id);
  await walletSummary(u);
  return { ...u, accountId: acc.id };
}
/** Step 4: the EXISTING Premium pass checkout (purpose "general", exactly what the HoloWish creator sends). */
async function buyPass(u: U, idempotencyKey = key()) {
  const out = await createPremiumPassCheckout(u, { purpose: "general" }, { idempotencyKey, gateOpen: () => true, siteUrl: ORIGIN });
  const o = await db.billingOrder.findUniqueOrThrow({ where: { id: out.orderId } });
  return { ...out, sessionId: o.stripeCheckoutSessionId! };
}
const wallet = async (u: U) => { const w = await walletSummary(u); return { cards: w.sends.remaining, welcome: w.premium.welcomeCredit, passes: w.premium.passes, eligible: w.holowishEligible }; };
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const fenced = (fence: bigint, q: (tx: Prisma.TransactionClient) => Promise<unknown>) => db.$transaction(async (tx) => { await tx.$queryRaw`SELECT set_config('mawica.holo_fence', ${fence.toString()}, true)`; return q(tx); });
/** Step 7: a REAL HoloWish upload (eligibility checked by the server), then the real fenced worker transactions to READY. */
async function uploadAndProcess(u: U) {
  const src = randomBytes(3000);
  Buffer.from([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]).copy(src, 0);
  const m = await initiateUpload(u, { tier: "PREMIUM", contentType: "video/mp4", byteSize: src.length, consent: { version: HOLO_CONSENT.version, accepted: true } }, { idempotencyKey: key(), ip: ip() });
  await putChunk(u, m.id, "0", async () => src, store);
  await completeUpload(u, m.id, store);
  const c = await claimNext(`hw8a-${m.id.slice(0, 8)}`, WORKER_POLICY, { mediaId: m.id });
  if (c?.kind !== "claimed") throw new Error("claim failed");
  await fenced(c.job.fence, (tx) => tx.$executeRaw`UPDATE "HoloProcessingJob" SET stage = 'NORMALISED', intermediate = '{"attemptId":"x"}'::jsonb, "stageCompletedAt" = now() WHERE "mediaId" = ${m.id}::uuid`);
  const files: Record<RenditionName, Buffer> = { "holo.mp4": randomBytes(300_000), "holo-light.mp4": randomBytes(90_000), "flat.mp4": randomBytes(200_000), "poster.webp": randomBytes(5_000) };
  const k = (r: RenditionName) => publishedKey(m.id, c.job.attemptId, r);
  for (const r of RENDITION_NAMES) await store.putObject("published", k(r), files[r], { contentType: r.endsWith(".webp") ? "image/webp" : "video/mp4", metadata: {} });
  const video = (r: RenditionName, layout: "stacked-colour-alpha" | "flat", w: number, h: number) => ({ key: k(r), bytes: files[r].length, sha256: sha(files[r]), width: w, height: h, fps: 30, durationMs: 5000, frames: 150, hasAudio: true, codec: "h264", layout });
  await finaliseRendered({ ...c.job, stage: "NORMALISED" }, { width: 720, height: 1280, byteSize: files["holo.mp4"].length, sha256: sha(files["holo.mp4"]), durationMs: 5000, renditions: {
    format: "mawica.holo.v1",
    holo: video("holo.mp4", "stacked-colour-alpha", 720, 2576), holoLight: video("holo-light.mp4", "stacked-colour-alpha", 432, 1552), flat: { ...video("flat.mp4", "flat", 720, 1280), background: "branded", backdrop: "mawica-midnight-v1" },
    poster: { key: k("poster.webp"), bytes: files["poster.webp"].length, sha256: sha(files["poster.webp"]), width: 720, height: 1280, contentType: "image/webp" },
    matte: { model: "modnet", modelSha256: "0".repeat(64), input: { width: 224, height: 384 }, stride: 1, flicker: 0.01, medianCoverage: 0.3, multiPersonFraction: 0 },
  } });
  return { mediaId: m.id, flat: files["flat.mp4"] };
}
function postCard(u: U | null, body: Record<string, unknown>, k = key()) {
  session.user = u;
  return cardsPost(new Request(`${ORIGIN}/api/cards`, { method: "POST", headers: { origin: ORIGIN, "content-type": "application/json", "idempotency-key": k, "x-forwarded-for": ip() }, body: JSON.stringify(body) }));
}
const holoCard = (mediaId: string, extra: Record<string, unknown> = {}) => ({ templateKey: "holowish-premium", recipientName: "Ava", senderName: "Sam", message: "Happy birthday", musicTrackId: "none", mediaId, ...extra });

let savedSecret: string | undefined;
beforeAll(() => { savedSecret = process.env.STRIPE_WEBHOOK_SECRET; process.env.STRIPE_WEBHOOK_SECRET = SECRET; });
beforeEach(async () => {
  await db.rateLimit.deleteMany();
  session.user = null;
  fake = fakeStripe();
  __setStripeGatewayForTests(fake.gateway);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "info").mockImplementation(() => {});
});
afterEach(() => { __setStripeGatewayForTests(null); clearPriceCache(); vi.restoreAllMocks(); });
afterAll(async () => {
  if (savedSecret === undefined) delete process.env.STRIPE_WEBHOOK_SECRET; else process.env.STRIPE_WEBHOOK_SECRET = savedSecret;
  const drift = await db.$transaction(async (tx) => (await Promise.all(accounts.map((a) => reconcile(tx, a)))).flat());
  const passDrift = await db.$transaction(async (tx) => (await Promise.all(accounts.map((a) => reconcilePasses(tx, a)))).flat());
  expect(drift).toEqual([]);
  expect(passDrift).toEqual([]);
  rmSync(storeRoot, { recursive: true, force: true });
  await db.$disconnect();
});

describe("HW8-A HoloWish purchase journey (fake Stripe, real server path)", () => {
  it("free user with welcome credit → refused → buys the existing pass → webhook → uploads → publishes → recipient plays; one pass used, welcome kept", async () => {
    expect(PAYMENT_GATES.checkout || PAYMENT_GATES.premiumPurchases).toBe(false); // committed gates stay closed
    // 1-3. Free user with an unused welcome credit; HoloWish refuses it (upload and wallet hint).
    const u = await freeUserWithWelcome();
    const start = await wallet(u);
    expect(start).toMatchObject({ welcome: 1, passes: 0, eligible: false });
    await expect(initiateUpload(u, { tier: "PREMIUM", contentType: "video/mp4", byteSize: 4096, consent: { version: HOLO_CONSENT.version, accepted: true } }, { idempotencyKey: key(), ip: ip() }))
      .rejects.toMatchObject({ code: "ENTITLEMENT_REQUIRED", message: HOLOWISH_ENTITLEMENT_MESSAGE });
    // 4. The existing checkout: one AUD 2.99 order, hosted Checkout URL; no pass yet (passes come only from the verified webhook).
    const o = await buyPass(u);
    expect(o.checkoutUrl).toMatch(/^https:\/\/checkout\.stripe\.com\//);
    expect(await db.billingOrder.findUniqueOrThrow({ where: { id: o.orderId } })).toMatchObject({ kind: "PREMIUM_PASS", amountTotal: 299, currency: "aud", status: "PENDING", livemode: false });
    expect((await wallet(u)).passes).toBe(0);
    // 5. Payment confirmation and webhook processing.
    fake.set(o.sessionId, "paid");
    const e = webhook("checkout.session.completed", o.sessionId);
    expect((await e.send()).status).toBe(200);
    expect(await outcome(e.id)).toBe("PAID");
    expect(await db.billingOrder.findUniqueOrThrow({ where: { id: o.orderId } })).toMatchObject({ status: "PAID" });
    // 6. Back on the saved draft: now eligible.
    expect(await wallet(u)).toMatchObject({ welcome: 1, passes: 1, eligible: true });
    // 7. Upload and process the wishing video.
    const m = await uploadAndProcess(u);
    // 8. Preview is owner-only before publication; publish through the existing card route.
    expect((await (async () => { session.user = null; return mediaGet(new Request(`${ORIGIN}/api/holowish/media/${m.mediaId}/flat.mp4`), { params: Promise.resolve({ id: m.mediaId, rendition: "flat.mp4" }) }); })()).status).toBe(404);
    const res = await postCard(u, holoCard(m.mediaId));
    expect(res.status).toBe(201);
    const { slug, url } = await res.json();
    expect(url).toBe(`${ORIGIN}/c/${slug}`);
    // 9. The recipient link: the published card and its media, without a session.
    session.user = null;
    expect((await getPublishedCard(slug))?.media).toMatchObject({ id: m.mediaId, kind: "HOLO_VIDEO" });
    const flat = await mediaGet(new Request(`${ORIGIN}/api/holowish/media/${m.mediaId}/flat.mp4`), { params: Promise.resolve({ id: m.mediaId, rendition: "flat.mp4" }) });
    expect(flat.status).toBe(200);
    expect(sha(Buffer.from(await flat.arrayBuffer()))).toBe(sha(m.flat));
    // 10-11. Exactly one purchased pass consumed; the welcome credit and the card allowance untouched.
    expect(await wallet(u)).toMatchObject({ welcome: 1, passes: 0, cards: start.cards });
    expect(await db.premiumPass.findMany({ where: { accountId: u.accountId }, select: { status: true } })).toEqual([{ status: "REDEEMED" }]);
    expect(await db.billingOrder.count({ where: { accountId: u.accountId } })).toBe(1);
  });

  it("cancelled payment: the expired session grants nothing and HoloWish stays locked", async () => {
    const u = await freeUserWithWelcome();
    const o = await buyPass(u);
    fake.set(o.sessionId, "expired");
    const e = webhook("checkout.session.expired", o.sessionId);
    expect((await e.send()).status).toBe(200);
    expect(await outcome(e.id)).toBe("EXPIRED");
    expect(await db.billingOrder.findUniqueOrThrow({ where: { id: o.orderId } })).toMatchObject({ status: "EXPIRED" });
    expect(await wallet(u)).toMatchObject({ welcome: 1, passes: 0, eligible: false });
  });

  it("duplicate webhooks (replayed and concurrent) grant exactly one pass, so only one HoloWish can be published", async () => {
    const u = await freeUserWithWelcome();
    const o = await buyPass(u);
    fake.set(o.sessionId, "paid");
    const e = webhook("checkout.session.completed", o.sessionId);
    await e.send();
    expect((await e.send()).status).toBe(200); // the same event again
    await Promise.all(Array.from({ length: 6 }, (_, i) => webhook(i % 2 ? "checkout.session.async_payment_succeeded" : "checkout.session.completed", o.sessionId).send()));
    expect(await db.premiumPass.count({ where: { accountId: u.accountId } })).toBe(1);
    const a = await uploadAndProcess(u), b = await uploadAndProcess(u);
    expect((await postCard(u, holoCard(a.mediaId))).status).toBe(201);
    const second = await postCard(u, holoCard(b.mediaId));
    expect(second.status).toBe(402);
    expect((await second.json()).code).toBe("HOLOWISH_PREMIUM_REQUIRED");
    expect((await wallet(u)).welcome).toBe(1);
  });

  it("failed publication consumes nothing: the purchased pass stays available and publishes afterwards", async () => {
    const u = await freeUserWithWelcome();
    const o = await buyPass(u);
    fake.set(o.sessionId, "paid");
    await webhook("checkout.session.completed", o.sessionId).send();
    const m = await uploadAndProcess(u);
    const bad = await postCard(u, holoCard(m.mediaId, { recipientName: "" })); // invalid card: refused before any reservation
    expect(bad.status).toBe(400);
    const wrongMedia = await postCard(u, holoCard(randomUUID())); // media that isn't the caller's: refused inside the transaction
    expect(wrongMedia.status).toBe(409);
    expect(await wallet(u)).toMatchObject({ passes: 1, welcome: 1 });
    expect(await db.creditReservation.count({ where: { accountId: u.accountId } })).toBe(0);
    expect((await postCard(u, holoCard(m.mediaId))).status).toBe(201);
    expect(await wallet(u)).toMatchObject({ passes: 0, welcome: 1 });
  });

  it("refunded pass: HoloWish can neither start processing nor publish; the welcome credit still never substitutes", async () => {
    const u = await freeUserWithWelcome();
    const o = await buyPass(u);
    fake.set(o.sessionId, "paid");
    await webhook("checkout.session.completed", o.sessionId).send();
    const m = await uploadAndProcess(u); // uploaded while eligible
    const pass = await db.premiumPass.findFirstOrThrow({ where: { accountId: u.accountId } });
    const refundRef = `re_fake_${seq()}`;
    await db.$transaction((tx) => beginPassRefund(tx, { accountId: u.accountId, passId: pass.id, now: new Date(), actor: { type: "STAFF", id: "staff-vitest" }, refundRef }));
    await db.$transaction((tx) => completePassRefund(tx, { accountId: u.accountId, passId: pass.id, now: new Date(), actor: { type: "SYSTEM", id: "vitest" }, refundRef }));
    expect(await wallet(u)).toMatchObject({ passes: 0, welcome: 1, eligible: false });
    const res = await postCard(u, holoCard(m.mediaId));
    expect(res.status).toBe(402);
    expect((await res.json()).code).toBe("HOLOWISH_PREMIUM_REQUIRED");
    await expect(initiateUpload(u, { tier: "PREMIUM", contentType: "video/mp4", byteSize: 4096, consent: { version: HOLO_CONSENT.version, accepted: true } }, { idempotencyKey: key(), ip: ip() })).rejects.toMatchObject({ code: "ENTITLEMENT_REQUIRED" });
    expect((await wallet(u)).welcome).toBe(1);
  });

  it("checkout recovery: the same attempt resumes the same session; a paid order whose webhook never arrived is fulfilled by the sweep; a paid attempt is never charged twice", async () => {
    const u = await freeUserWithWelcome();
    const k = key();
    const first = await buyPass(u, k);
    const again = await buyPass(u, k); // e.g. the customer returned from Stripe without paying and pressed Buy again in the same tab
    expect(again).toMatchObject({ orderId: first.orderId, checkoutUrl: first.checkoutUrl, replay: true });
    expect(await db.billingOrder.count({ where: { accountId: u.accountId } })).toBe(1);
    // Paid at Stripe, but the webhook was lost: the existing sweep recovers it (after its minimum age).
    fake.set(first.sessionId, "paid");
    expect((await wallet(u)).passes).toBe(0);
    const s = await reconcilePendingCheckoutOrders({ now: new Date(Date.now() + 10 * 60_000), accountId: u.accountId });
    expect(s.errors).toBe(0);
    expect(await wallet(u)).toMatchObject({ passes: 1, eligible: true });
    // The same attempt after payment is refused rather than charged again.
    await expect(buyPass(u, k)).rejects.toBeInstanceOf(CheckoutError);
    await expect(buyPass(u, k)).rejects.toMatchObject({ code: "ALREADY_PAID" });
    // A late webhook for the recovered order changes nothing.
    await webhook("checkout.session.completed", first.sessionId).send();
    expect(await db.premiumPass.count({ where: { accountId: u.accountId } })).toBe(1);
  });
});
