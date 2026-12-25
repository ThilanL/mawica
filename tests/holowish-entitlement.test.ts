// HW7: HoloWish Premium entitlement restriction. The owner-approved scenario matrix, against the real test database, the real route
// handlers (session mocked), the real wallet engine and the filesystem store in a temp dir. Paid memberships are simulated, verified
// sandbox subscriptions (no Stripe call); passes are granted exactly as the verified webhook grants them. No Azure, no network.
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { db } from "@/lib/db";
import type { Prisma } from "@/generated/prisma/client";
import { entitleWithPass, seededUpload } from "./helpers/holowish-fixtures";
import { filesystemHoloStore } from "@/modules/holowish/store-fs";
import type { HoloStore } from "@/modules/holowish/store";
import { publishedKey, RENDITION_NAMES } from "@/modules/holowish/paths";
import type { RenditionName } from "@/modules/holowish/manifest";
import { HOLO_CONSENT } from "@/modules/holowish/consent";
import { HOLOWISH_ENTITLEMENT_MESSAGE } from "@/modules/holowish/copy";
import { holoWishEligibility } from "@/modules/holowish/entitlement";
import { HoloError } from "@/modules/holowish/errors";
import { completeUpload, initiateUpload, putChunk } from "@/modules/holowish/upload";
import { claimNext, finaliseRendered, WORKER_POLICY } from "@/modules/holowish/worker/jobs";
import { publishOwnedCard } from "@/modules/wallet/publish";
import { grantAllowance, revokeAllowance } from "@/modules/wallet/complimentary";
import { assignPlan, ensureWallet, walletSummary } from "@/modules/wallet/wallet";
import { beginPassRefund, completePassRefund, reconcilePasses } from "@/modules/wallet/passes";
import { grantCredit, InsufficientCreditsError, reconcile, reserveCredits } from "@/modules/wallet/engine";
import { resolveEntitlements } from "@/modules/wallet/resolver";
import { MediaError } from "@/modules/media/validate";
import { TemplateUnavailableError } from "@/modules/templates/availability";

const session = vi.hoisted(() => ({ user: null as null | { id: string; email: string; emailVerified: boolean } }));
vi.mock("@/modules/auth/session", () => ({ getRequestUser: async () => session.user, getSessionUser: async () => session.user }));
const storeRoot = mkdtempSync(path.join(tmpdir(), "holo-hw7-test-"));
vi.hoisted(() => { process.env.MAWICA_HOLOWISH_UPLOADS = "on"; process.env.MAWICA_HOLOWISH_PUBLISHING = "on"; });
process.env.MAWICA_HOLOWISH_FS_ROOT = storeRoot;

import { POST as cardsPost } from "@/app/api/cards/route";
import { POST as initiateRoute } from "@/app/api/holowish/uploads/route";

const ORIGIN = "http://localhost:3000";
const store: HoloStore = filesystemHoloStore(storeRoot);
const users: string[] = [];
const accounts: string[] = [];
let ipN = 0;
const ip = () => `203.0.113.${(++ipN % 240) + 1}`;
const key = () => randomUUID().replace(/-/g, "");
const DAY = 86_400_000;
const SYSTEM = { type: "SYSTEM" as const, id: "vitest" };
type U = { id: string; email: string; emailVerified: boolean };

async function mkUser(o: { verified?: boolean } = {}): Promise<U & { accountId: string }> {
  const id = randomUUID();
  const u = { id, email: `${id}@holo-hw7.example.test`, emailVerified: o.verified ?? true };
  await db.user.create({ data: { id, name: "", email: u.email, emailVerified: u.emailVerified } });
  users.push(id);
  const acc = await db.$transaction((tx) => ensureWallet(tx, u, new Date()));
  accounts.push(acc.id);
  await walletSummary(u); // allocates the current Free period, as any wallet read does, so "before" snapshots are complete
  return { ...u, accountId: acc.id };
}
/** A verified sandbox paid membership (as the verified webhook records it), live now. */
async function subscribe(accountId: string, plan: "plus" | "unlimited", state: "ACTIVE" | "GRACE" | "SUSPENDED" | "ENDED" = "ACTIVE") {
  const now = Date.now();
  const anchor = new Date(now - DAY), paidThrough = new Date(now + 29 * DAY);
  const cust = await db.billingCustomer.upsert({ where: { accountId_livemode: { accountId, livemode: false } }, update: {}, create: { accountId, stripeCustomerRef: `cus_t${key()}`, livemode: false } });
  return db.billingSubscription.create({
    data: { accountId, customerId: cust.id, stripeSubscriptionId: `sub_t${key()}`, stripePriceId: `price_t_${plan}_month`, catalogueCode: `${plan}_month`,
      planKey: plan, interval: "MONTH", stripeStatus: "active", entitlementState: state, billingAnchor: anchor, currentPeriodStart: anchor, currentPeriodEnd: paidThrough, paidThrough, livemode: false },
  });
}
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const fencedSql = (fence: bigint, q: (tx: Prisma.TransactionClient) => Promise<unknown>) =>
  db.$transaction(async (tx) => { await tx.$queryRaw`SELECT set_config('mawica.holo_fence', ${fence.toString()}, true)`; return q(tx); });

/** READY Premium HoloWish media through the real fenced worker transactions (synthetic, hashed renditions). The upload row is seeded, so
 *  the wallet is untouched: publish-time rules are tested on their own. */
async function readyMedia(u: U, tier: "STANDARD" | "PREMIUM" = "PREMIUM") {
  const src = randomBytes(3000);
  Buffer.from([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]).copy(src, 0);
  const m = await seededUpload(u, { tier, byteSize: src.length });
  await putChunk(u, m.id, "0", async () => src, store);
  await completeUpload(u, m.id, store);
  const c = await claimNext(`hw7-${m.id.slice(0, 8)}`, WORKER_POLICY, { mediaId: m.id });
  if (c?.kind !== "claimed") throw new Error("claim failed");
  await fencedSql(c.job.fence, (tx) => tx.$executeRaw`UPDATE "HoloProcessingJob" SET stage = 'NORMALISED', intermediate = '{"attemptId":"x"}'::jsonb, "stageCompletedAt" = now() WHERE "mediaId" = ${m.id}::uuid`);
  const files: Record<RenditionName, Buffer> = { "holo.mp4": randomBytes(300_000), "holo-light.mp4": randomBytes(90_000), "flat.mp4": randomBytes(200_000), "poster.webp": randomBytes(5_000) };
  const k = (n: RenditionName) => publishedKey(m.id, c.job.attemptId, n);
  for (const n of RENDITION_NAMES) await store.putObject("published", k(n), files[n], { contentType: n.endsWith(".webp") ? "image/webp" : "video/mp4", metadata: {} });
  const video = (n: RenditionName, layout: "stacked-colour-alpha" | "flat", w: number, h: number) => ({ key: k(n), bytes: files[n].length, sha256: sha(files[n]), width: w, height: h, fps: 30, durationMs: 5000, frames: 150, hasAudio: true, codec: "h264", layout });
  const renditions = {
    format: "mawica.holo.v1",
    holo: video("holo.mp4", "stacked-colour-alpha", 720, 2576), holoLight: video("holo-light.mp4", "stacked-colour-alpha", 432, 1552), flat: { ...video("flat.mp4", "flat", 720, 1280), background: "branded", backdrop: "mawica-midnight-v1" },
    poster: { key: k("poster.webp"), bytes: files["poster.webp"].length, sha256: sha(files["poster.webp"]), width: 720, height: 1280, contentType: "image/webp" },
    matte: { model: "modnet", modelSha256: "0".repeat(64), input: { width: 224, height: 384 }, stride: 1, flicker: 0.01, medianCoverage: 0.3, multiPersonFraction: 0 },
  };
  await finaliseRendered({ ...c.job, stage: "NORMALISED" }, { width: 720, height: 1280, byteSize: files["holo.mp4"].length, sha256: sha(files["holo.mp4"]), durationMs: 5000, renditions });
  return { id: m.id };
}

const card = (templateKey: string, mediaId?: string, extra: Record<string, unknown> = {}) => ({ templateKey, recipientName: "Ava", senderName: "Sam", message: "Happy birthday", musicTrackId: "none", ...(mediaId ? { mediaId } : {}), ...extra });
const publish = (u: U, templateKey: string, mediaId: string | undefined, k = key()) => publishOwnedCard(card(templateKey, mediaId) as Parameters<typeof publishOwnedCard>[0], u, { idempotencyKey: k });
const code = (p: Promise<unknown>) => p.then(() => "OK", (e: unknown) => (e instanceof InsufficientCreditsError ? `INSUFFICIENT_${e.unit}_${e.policy}` : e instanceof MediaError ? e.code : e instanceof TemplateUnavailableError ? `TEMPLATE_${e.reason}` : e instanceof HoloError ? e.code : `THROWN:${(e as Error).message}`));
async function postCard(u: U | null, body: unknown, k = key()) {
  session.user = u;
  return cardsPost(new Request(`${ORIGIN}/api/cards`, { method: "POST", headers: { origin: ORIGIN, "content-type": "application/json", "idempotency-key": k, "x-forwarded-for": ip() }, body: JSON.stringify(body) }));
}
const startUpload = (u: U, tier: "STANDARD" | "PREMIUM" = "PREMIUM") =>
  initiateUpload(u, { tier, contentType: "video/mp4", byteSize: 4096, consent: { version: HOLO_CONSENT.version, accepted: true } }, { idempotencyKey: key(), ip: ip() });
/** Wallet buckets by provenance (server truth, not the display summary). */
async function buckets(accountId: string) {
  const now = new Date();
  const rows = await db.creditGrant.findMany({ where: { accountId, validFrom: { lte: now }, OR: [{ validTo: null }, { validTo: { gt: now } }] }, select: { unit: true, source: true, remaining: true } });
  const sum = (f: (r: (typeof rows)[number]) => boolean) => rows.filter(f).reduce((a, r) => a + r.remaining, 0);
  return {
    total: sum((r) => r.unit === "TOTAL"),
    welcome: sum((r) => r.unit === "PREMIUM" && r.source === "WELCOME"),
    paidPremium: sum((r) => r.unit === "PREMIUM" && r.source === "SUBSCRIPTION_PERIOD"),
    otherPremium: sum((r) => r.unit === "PREMIUM" && r.source !== "WELCOME" && r.source !== "SUBSCRIPTION_PERIOD"),
    passes: sum((r) => r.unit === "PREMIUM_PASS"),
  };
}
const eligible = (u: U) => db.$transaction((tx) => holoWishEligibility(tx, u.id, new Date()));
const cards = (u: U) => db.card.count({ where: { ownerId: u.id } });

beforeEach(async () => {
  await db.rateLimit.deleteMany();
  session.user = null;
  process.env.MAWICA_HOLOWISH_UPLOADS = "on";
  process.env.MAWICA_HOLOWISH_PUBLISHING = "on";
});
afterAll(async () => {
  // Ledger and pass reconciliation must show no drift for any account these scenarios touched.
  const drift = await db.$transaction(async (tx) => (await Promise.all(accounts.map((a) => reconcile(tx, a)))).flat());
  const passDrift = await db.$transaction(async (tx) => (await Promise.all(accounts.map((a) => reconcilePasses(tx, a)))).flat());
  expect(drift).toEqual([]);
  expect(passDrift).toEqual([]);
  rmSync(storeRoot, { recursive: true, force: true });
  await db.$disconnect();
});

describe("complimentary allowance: a HoloWish exception for one named account", () => {
  const allow = (u: U, includesHoloWish: boolean) => db.$transaction((tx) => grantAllowance(tx, { userId: u.id, monthlyCards: 2, includesHoloWish, reason: "owner allowance", operator: "ops-vitest", now: new Date() }));
  it("an allowance that includes HoloWish pays for uploads and cards; used up, the paid-only rule is back", async () => {
    const u = await mkUser();
    const before = await buckets(u.accountId);
    expect(await eligible(u)).toEqual({ eligible: false, via: null });
    await allow(u, true);
    expect(await eligible(u)).toEqual({ eligible: true, via: "COMPLIMENTARY" });
    expect((await walletSummary(u)).holowishEligible).toBe(true);
    await startUpload(u);
    for (let i = 0; i < 2; i++) expect(await code(publish(u, "holowish-premium", (await readyMedia(u)).id))).toBe("OK");
    expect(await buckets(u.accountId)).toEqual(before);
    expect(await eligible(u)).toEqual({ eligible: false, via: null });
    expect(await code(publish(u, "holowish-premium", (await readyMedia(u)).id))).toBe("INSUFFICIENT_PREMIUM_PAID_PREMIUM");
  });
  it("without HoloWish it pays for other cards only; revoked, HoloWish is paid-only again; other accounts never gain anything", async () => {
    const u = await mkUser(), other = await mkUser();
    await allow(u, false);
    expect(await eligible(u)).toEqual({ eligible: false, via: null });
    expect(await code(publish(u, "holowish-premium", (await readyMedia(u)).id))).toBe("INSUFFICIENT_PREMIUM_PAID_PREMIUM");
    await db.$transaction((tx) => revokeAllowance(tx, { userId: u.id, reason: "change", operator: "ops-vitest", now: new Date() }));
    await allow(u, true);
    expect((await eligible(u)).eligible).toBe(true);
    await db.$transaction((tx) => revokeAllowance(tx, { userId: u.id, reason: "end", operator: "ops-vitest", now: new Date() }));
    expect((await eligible(u)).eligible).toBe(false);
    expect(await eligible(other)).toEqual({ eligible: false, via: null });
    expect(await code(startUpload(other))).not.toBe("OK");
  });
});

describe("HW7 scenario matrix", () => {
  it("guest customer: cannot upload or publish (401), nothing created", async () => {
    session.user = null;
    const up = await initiateRoute(new Request(`${ORIGIN}/api/holowish/uploads`, { method: "POST", headers: { origin: ORIGIN, "content-type": "application/json", "idempotency-key": key(), "x-forwarded-for": ip() }, body: JSON.stringify({ tier: "PREMIUM", contentType: "video/mp4", byteSize: 4096, consent: { version: HOLO_CONSENT.version, accepted: true } }) }));
    expect(up.status).toBe(401);
    const res = await postCard(null, card("holowish-premium", randomUUID()));
    expect(res.status).toBe(401);
  });

  it("free user with Standard allowance only (no welcome credit): cannot start processing or publish", async () => {
    const u = await mkUser({ verified: false });
    const b = await buckets(u.accountId);
    expect([b.welcome, b.paidPremium, b.passes]).toEqual([0, 0, 0]);
    expect(await eligible(u)).toEqual({ eligible: false, via: null });
    const e = await startUpload(u).catch((x) => x as HoloError);
    expect(e).toMatchObject({ code: "ENTITLEMENT_REQUIRED", status: 402, message: HOLOWISH_ENTITLEMENT_MESSAGE });
    expect(await db.cardMedia.count({ where: { ownerId: u.id } })).toBe(0); // refused before any quota or row
    const m = await readyMedia(u);
    const res = await postCard(u, card("holowish-premium", m.id));
    expect(res.status).toBe(402);
    expect(await res.json()).toEqual({ error: HOLOWISH_ENTITLEMENT_MESSAGE, code: "HOLOWISH_PREMIUM_REQUIRED" });
    expect(await buckets(u.accountId)).toEqual(b);
    expect(await cards(u)).toBe(0);
  });

  it("free user with the welcome Premium credit: cannot publish HoloWish; the welcome credit is unchanged", async () => {
    const u = await mkUser();
    const b = await buckets(u.accountId);
    expect(b.welcome).toBe(1);
    expect(await eligible(u)).toEqual({ eligible: false, via: null });
    expect(await code(startUpload(u))).toBe("ENTITLEMENT_REQUIRED");
    const m = await readyMedia(u);
    expect(await code(publish(u, "holowish-premium", m.id))).toBe("INSUFFICIENT_PREMIUM_PAID_PREMIUM");
    expect(await buckets(u.accountId)).toEqual(b);
    expect(await db.creditReservation.count({ where: { accountId: u.accountId } })).toBe(0);
    expect((await walletSummary(u)).holowishEligible).toBe(false);
  });

  it("free user with a valid purchased Premium pass: can upload and publish; the pass is redeemed; welcome and card allowance untouched", async () => {
    const u = await mkUser();
    await entitleWithPass(u);
    expect(await eligible(u)).toEqual({ eligible: true, via: "PASS" });
    expect((await walletSummary(u)).holowishEligible).toBe(true);
    expect(await code(startUpload(u))).toBe("OK"); // read-only check: nothing consumed by starting processing
    const b = await buckets(u.accountId);
    expect(b.passes).toBe(1);
    const m = await readyMedia(u);
    const out = await publish(u, "holowish-premium", m.id);
    expect(out.replay).toBe(false);
    expect(await buckets(u.accountId)).toEqual({ ...b, passes: 0 });
    expect(await db.premiumPass.findFirstOrThrow({ where: { accountId: u.accountId } })).toMatchObject({ status: "REDEEMED" });
  });

  it("paid Plus member with eligible Premium credit: can publish under existing rules (1 card + 1 paid Premium credit); welcome preserved", async () => {
    const u = await mkUser();
    await subscribe(u.accountId, "plus");
    expect(await eligible(u)).toEqual({ eligible: true, via: "ALLOWANCE" });
    const m = await readyMedia(u);
    await walletSummary(u); // allocates the membership period (as any wallet read does)
    const b = await buckets(u.accountId);
    expect([b.paidPremium, b.welcome]).toEqual([5, 1]);
    await publish(u, "holowish-premium", m.id);
    expect(await buckets(u.accountId)).toEqual({ ...b, total: b.total - 1, paidPremium: 4 });
  });

  it("paid member with exhausted Premium allowance: cannot publish without an eligible pass; with a pass it publishes", async () => {
    const u = await mkUser();
    await subscribe(u.accountId, "plus");
    for (let i = 0; i < 5; i++) await publish(u, "lumis-wish", undefined); // ordinary Premium cards use the paid credit first (welcome last)
    const b = await buckets(u.accountId);
    expect([b.paidPremium, b.welcome]).toEqual([0, 1]);
    expect(await eligible(u)).toEqual({ eligible: false, via: null });
    const m = await readyMedia(u);
    const res = await postCard(u, card("holowish-premium", m.id));
    expect(res.status).toBe(402);
    expect((await res.json()).code).toBe("HOLOWISH_PREMIUM_REQUIRED");
    expect(await buckets(u.accountId)).toEqual(b);
    await entitleWithPass(u);
    await publish(u, "holowish-premium", m.id);
    expect(await buckets(u.accountId)).toEqual({ ...b, passes: 0 }); // the pass alone, as for any Premium card; welcome still 1
  });

  it("expired or refunded entitlements cannot be used: refunded pass, ended membership, unpaid assigned plan and adjustments", async () => {
    // Refunded pass.
    const r = await mkUser({ verified: false });
    await entitleWithPass(r);
    const pass = await db.premiumPass.findFirstOrThrow({ where: { accountId: r.accountId } });
    const refundRef = `re_${key()}`;
    await db.$transaction((tx) => beginPassRefund(tx, { accountId: r.accountId, passId: pass.id, now: new Date(), actor: { type: "STAFF", id: "staff-vitest" }, refundRef }));
    expect(await eligible(r)).toEqual({ eligible: false, via: null }); // refund pending: not usable
    await db.$transaction((tx) => completePassRefund(tx, { accountId: r.accountId, passId: pass.id, now: new Date(), actor: SYSTEM, refundRef }));
    expect((await db.premiumPass.findUniqueOrThrow({ where: { id: pass.id } })).status).toBe("REFUNDED");
    const rm = await readyMedia(r);
    expect(await code(publish(r, "holowish-premium", rm.id))).toMatch(/^INSUFFICIENT_.*_PAID_PREMIUM$/);
    expect(await code(startUpload(r))).toBe("ENTITLEMENT_REQUIRED");

    // Membership no longer live: its Premium credit is expired by the allocator before any spend.
    const s = await mkUser({ verified: false });
    const sub = await subscribe(s.accountId, "plus");
    await walletSummary(s);
    expect((await buckets(s.accountId)).paidPremium).toBe(5);
    await db.billingSubscription.update({ where: { id: sub.id }, data: { entitlementState: "SUSPENDED" } });
    expect(await eligible(s)).toEqual({ eligible: false, via: null });
    const sm = await readyMedia(s);
    expect(await code(publish(s, "holowish-premium", sm.id))).toMatch(/^INSUFFICIENT_.*_PAID_PREMIUM$/); // (its expiry rolled back with the refusal)
    await walletSummary(s); // the next wallet read records the compensating EXPIRE
    expect((await buckets(s.accountId)).paidPremium).toBe(0);

    // Internally assigned Plus plan (complimentary, no verified payment) and an adjustment: Premium credit HoloWish never accepts.
    const c = await mkUser({ verified: false });
    await db.$transaction((tx) => assignPlan(tx, c.accountId, "plus", new Date()));
    await db.$transaction((tx) => grantCredit(tx, { accountId: c.accountId, unit: "PREMIUM", source: "ADJUSTMENT", grantKey: `adj:${key()}`, amount: 2, validFrom: new Date(Date.now() - 1000), validTo: null, reason: "goodwill" }));
    await walletSummary(c);
    const cb = await buckets(c.accountId);
    expect(cb.otherPremium).toBeGreaterThanOrEqual(7); // 5 plan + 2 adjustment
    expect(await eligible(c)).toEqual({ eligible: false, via: null });
    const cm = await readyMedia(c);
    expect(await code(publish(c, "holowish-premium", cm.id))).toBe("INSUFFICIENT_PREMIUM_PAID_PREMIUM");
    expect(await buckets(c.accountId)).toEqual(cb);
    await publish(c, "lumis-wish", undefined); // the same credit still works for ordinary Premium cards
    expect((await buckets(c.accountId)).otherPremium).toBe(cb.otherPremium - 1);
  });

  it("user with both welcome and paid Premium credits: the paid credit is consumed and the welcome credit preserved", async () => {
    const u = await mkUser();
    await subscribe(u.accountId, "plus");
    await walletSummary(u);
    const b = await buckets(u.accountId);
    expect([b.welcome, b.paidPremium]).toEqual([1, 5]);
    for (let i = 0; i < 5; i++) await publish(u, "holowish-premium", (await readyMedia(u)).id);
    const a = await buckets(u.accountId);
    expect([a.welcome, a.paidPremium, a.total]).toEqual([1, 0, b.total - 5]);
    expect(await code(publish(u, "holowish-premium", (await readyMedia(u)).id))).toBe("INSUFFICIENT_PREMIUM_PAID_PREMIUM"); // the welcome credit is never the fallback
    expect((await buckets(u.accountId)).welcome).toBe(1);
  });

  it("existing ordinary Premium card with the welcome credit keeps working", async () => {
    const u = await mkUser();
    const b = await buckets(u.accountId);
    expect(b.welcome).toBe(1);
    const res = await postCard(u, card("lumis-wish"));
    expect(res.status).toBe(201);
    expect(await buckets(u.accountId)).toEqual({ ...b, total: b.total - 1, welcome: 0 });
  });

  it("API request for Standard HoloWish: rejected for publishing and for new uploads, whatever the account holds", async () => {
    const u = await mkUser();
    await subscribe(u.accountId, "plus");
    await entitleWithPass(u);
    const legacy = await readyMedia(u, "STANDARD");
    const before = await buckets(u.accountId);
    const res = await postCard(u, card("holowish", legacy.id));
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: "TEMPLATE_UNAVAILABLE" });
    expect(await code(publish(u, "holowish", legacy.id))).toBe("TEMPLATE_RETIRED");
    expect(await code(startUpload(u, "STANDARD"))).toBe("TIER_RETIRED");
    expect(await buckets(u.accountId)).toEqual(before);
    expect(await cards(u)).toBe(0);
  });

  it("client-supplied tiers or entitlement claims cannot bypass the restriction", async () => {
    const u = await mkUser();
    const m = await readyMedia(u);
    const before = await buckets(u.accountId);
    for (const extra of [{ tier: "STANDARD" }, { premium: false }, { entitlement: "welcome", premiumPolicy: "ANY_PREMIUM" }, { tier: "PREMIUM", paid: true, source: "SUBSCRIPTION_PERIOD" }]) {
      const res = await postCard(u, card("holowish-premium", m.id, extra));
      expect([400, 402]).toContain(res.status);
    }
    expect(await buckets(u.accountId)).toEqual(before);
    expect(await cards(u)).toBe(0);
    // A Premium upload can't be relabelled Standard to dodge the check either: the tier is server-side and Standard is retired.
    expect(await code(startUpload(u, "STANDARD"))).toBe("TIER_RETIRED");
  });

  it("failed HoloWish publication consumes no credit or pass (attach refused after the card insert: everything rolls back)", async () => {
    const u = await mkUser();
    await subscribe(u.accountId, "plus");
    await entitleWithPass(u);
    await walletSummary(u);
    const legacy = await readyMedia(u, "STANDARD"); // wrong media tier for HoloWish (Premium): refused at attach, inside the transaction
    const before = await buckets(u.accountId);
    const k = key();
    expect(await code(publish(u, "holowish-premium", legacy.id, k))).toBe("NOT_ALLOWED_FOR_TEMPLATE");
    expect(await db.creditReservation.count({ where: { idempotencyKey: k } })).toBe(0);
    expect(await buckets(u.accountId)).toEqual(before);
    expect(await db.premiumPass.count({ where: { accountId: u.accountId, status: "AVAILABLE" } })).toBe(1);
    expect(await cards(u)).toBe(0);
  });

  it("concurrent HoloWish publications cannot overspend: one pass, many cards at once → exactly one published", async () => {
    const u = await mkUser();
    await entitleWithPass(u);
    const media = await Promise.all(Array.from({ length: 5 }, () => readyMedia(u)));
    const before = await buckets(u.accountId);
    const results = await Promise.all(media.map((m) => code(publish(u, "holowish-premium", m.id))));
    expect(results.filter((r) => r === "OK")).toHaveLength(1);
    expect(results.filter((r) => r !== "OK").every((r) => r === "INSUFFICIENT_PREMIUM_PAID_PREMIUM")).toBe(true);
    expect(await cards(u)).toBe(1);
    expect(await buckets(u.accountId)).toEqual({ ...before, passes: 0 }); // welcome credit never used as the overflow
    expect(await db.creditReservation.count({ where: { accountId: u.accountId, status: "COMMITTED" } })).toBe(1);
  });

  it("concurrent publications by a Plus member with one paid credit left: one paid spend, welcome preserved", async () => {
    const u = await mkUser();
    await subscribe(u.accountId, "plus");
    for (let i = 0; i < 4; i++) await publish(u, "lumis-wish", undefined);
    const media = await Promise.all(Array.from({ length: 4 }, () => readyMedia(u)));
    const before = await buckets(u.accountId);
    expect([before.paidPremium, before.welcome]).toEqual([1, 1]);
    const results = await Promise.all(media.map((m) => code(publish(u, "holowish-premium", m.id))));
    expect(results.filter((r) => r === "OK")).toHaveLength(1);
    expect(await buckets(u.accountId)).toEqual({ ...before, total: before.total - 1, paidPremium: 0 });
  });

  it("idempotent replay: same key and request → same card, consumed once; concurrent identical retries → one card", async () => {
    const u = await mkUser();
    await entitleWithPass(u);
    await entitleWithPass(u);
    const m = await readyMedia(u);
    const k = key();
    const first = await postCard(u, card("holowish-premium", m.id), k);
    expect(first.status).toBe(201);
    const slug = (await first.json()).slug;
    const after = await buckets(u.accountId);
    const again = await postCard(u, card("holowish-premium", m.id), k);
    expect(again.status).toBe(200);
    expect((await again.json()).slug).toBe(slug);
    expect(await buckets(u.accountId)).toEqual(after);
    expect((await postCard(u, card("holowish-premium", m.id, { message: "changed" }), k)).status).toBe(422);

    const n = await readyMedia(u);
    const k2 = key();
    const same = await Promise.allSettled(Array.from({ length: 5 }, () => publish(u, "holowish-premium", n.id, k2)));
    const slugs = new Set(same.filter((r) => r.status === "fulfilled").map((r) => (r as PromiseFulfilledResult<{ slug: string }>).value.slug));
    expect(slugs.size).toBe(1);
    expect(await cards(u)).toBe(2);
    expect((await buckets(u.accountId)).passes).toBe(0); // two cards, two passes: never more
  });

  it("Unlimited paid membership publishes HoloWish without consuming a balance (existing Unlimited rule)", async () => {
    const u = await mkUser();
    await subscribe(u.accountId, "unlimited");
    expect(await eligible(u)).toEqual({ eligible: true, via: "UNLIMITED" });
    const b = await buckets(u.accountId);
    await publish(u, "holowish-premium", (await readyMedia(u)).id);
    expect((await buckets(u.accountId)).welcome).toBe(b.welcome);
    expect(await db.creditReservation.findFirstOrThrow({ where: { accountId: u.accountId } })).toMatchObject({ unlimited: true, premium: true });
  });
});

describe("HW7 engine and resolver (unit level, real database)", () => {
  it("reserveCredits PAID_PREMIUM never locks or spends the welcome credit; ANY_PREMIUM is unchanged", async () => {
    const u = await mkUser();
    const a = { id: u.accountId, ...(await db.creditAccount.findUniqueOrThrow({ where: { id: u.accountId }, select: { planKey: true, periodAnchor: true } })) };
    const now = new Date();
    await expect(db.$transaction((tx) => reserveCredits(tx, a, { key: key(), request: { x: 1 }, premium: true, now, premiumPolicy: "PAID_PREMIUM" }))).rejects.toMatchObject({ unit: "PREMIUM", policy: "PAID_PREMIUM" });
    expect((await buckets(u.accountId)).welcome).toBe(1);
    await db.$transaction((tx) => reserveCredits(tx, a, { key: key(), request: { x: 2 }, premium: true, now })); // default ANY_PREMIUM
    expect((await buckets(u.accountId)).welcome).toBe(0);
  });

  it("the read-only snapshot reports paid-premium availability without writing anything", async () => {
    const free = await mkUser(), plus = await mkUser();
    await subscribe(plus.accountId, "plus");
    const ledger = async () => db.ledgerEntry.count({ where: { accountId: { in: [free.accountId, plus.accountId] } } });
    const n = await ledger();
    const fs = await db.$transaction((tx) => resolveEntitlements(tx, free.accountId, new Date()));
    const ps = await db.$transaction((tx) => resolveEntitlements(tx, plus.accountId, new Date()));
    expect(fs.sends.premium).toMatchObject({ allowed: true, via: "ALLOWANCE" }); // ordinary Premium: the welcome credit counts
    expect(fs.sends.paidPremium).toMatchObject({ allowed: false, via: null, reason: "NO_PREMIUM_ENTITLEMENT" });
    expect(ps.sends.paidPremium).toMatchObject({ allowed: true, via: "ALLOWANCE", available: 5 });
    expect(await ledger()).toBe(n); // read-only
  });
});
