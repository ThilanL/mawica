// HW4-B5: HoloWish card publishing, existing wallet settlement and authorised rendition delivery, against the real test database, the
// real route handlers (session mocked) and the filesystem store in a temp dir. READY media is produced by the real fenced worker path
// (claim -> NORMALISED -> finaliseRendered) with synthetic rendition bytes, so these suites need neither FFmpeg nor the models. The real
// FFmpeg + model end-to-end flow is in tests/holowish-e2e.test.ts. No Azure, no network.
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { db } from "@/lib/db";
import { HOLOWISH_ENTITLEMENT_MESSAGE } from "@/modules/holowish/copy";
import { entitleWithPass, seededUpload } from "./helpers/holowish-fixtures";
import type { Prisma } from "@/generated/prisma/client";
import { filesystemHoloStore } from "@/modules/holowish/store-fs";
import { azureBlobHoloStore } from "@/modules/holowish/store-azure";
import { HoloStorageError } from "@/modules/holowish/errors";
import type { HoloStore } from "@/modules/holowish/store";
import { publishedKey, RENDITION_NAMES } from "@/modules/holowish/paths";
import { verifyManifest, type RenditionName } from "@/modules/holowish/manifest";
import { parseRange } from "@/modules/holowish/delivery";
import { HOLOWISH_GATES, holowishPublishingOpen } from "@/modules/holowish/flags";
import { cancelUpload, completeUpload, putChunk, uploadStatus } from "@/modules/holowish/upload";
import { claimNext, finaliseRendered, WORKER_POLICY } from "@/modules/holowish/worker/jobs";
import { publishOwnedCard } from "@/modules/wallet/publish";
import { walletSummary } from "@/modules/wallet/wallet";
import { grantPremiumPasses } from "@/modules/wallet/passes";
import { attachMedia } from "@/modules/media/service";
import { MediaError } from "@/modules/media/validate";
import { removeCard, getPublishedCard } from "@/modules/cards/service";
import { removePersonalData } from "@/modules/account/deletion";
import { postgresMediaStore } from "@/modules/media/store";
import { createSchedule, ScheduleValidationError } from "@/modules/scheduling/service";
import { templateAvailability, availabilityContext, TemplateUnavailableError } from "@/modules/templates/availability";
import { cardTitle, HOLOWISH_OFFERED_KEYS, isAnyTemplateKey, MEDIA_TEMPLATE_KEYS, premiumEntitlementPolicy, PREMIUM_TEMPLATE_KEYS, templateMediaKind, templateTier } from "@/modules/templates/registry";
import { HoloWishExperience } from "@/components/cards/holowish/HoloWishExperience";
import { holoPlaybackInfo } from "@/modules/holowish/playback";

const session = vi.hoisted(() => ({ user: null as null | { id: string; email: string; emailVerified: boolean } }));
vi.mock("@/modules/auth/session", () => ({ getRequestUser: async () => session.user, getSessionUser: async () => session.user }));
// The consent version is a module constant; this lets one test simulate a later wording (a new version) after the upload was accepted.
const consentState = vi.hoisted(() => ({ version: "holowish-consent-2026-12-draft-1" }));
vi.mock("@/modules/holowish/consent", async (orig) => {
  const m = await orig<typeof import("@/modules/holowish/consent")>();
  return {
    ...m,
    HOLO_CONSENT: { ...m.HOLO_CONSENT, get version() { return consentState.version; } },
    isCurrentConsent: (c: { version: string; accepted: boolean } | null | undefined) => !!c && c.accepted === true && c.version === consentState.version,
  };
});
const storeRoot = mkdtempSync(path.join(tmpdir(), "holo-publish-test-"));
vi.hoisted(() => { process.env.MAWICA_HOLOWISH_UPLOADS = "on"; process.env.MAWICA_HOLOWISH_PUBLISHING = "on"; });
process.env.MAWICA_HOLOWISH_FS_ROOT = storeRoot;

import { POST as cardsPost } from "@/app/api/cards/route";
import { GET as mediaGet, HEAD as mediaHead } from "@/app/api/holowish/media/[id]/[rendition]/route";
import { GET as statusRoute } from "@/app/api/holowish/uploads/[id]/route";
import { GET as photoGetRoute } from "@/app/api/media/[id]/route";

const ORIGINAL_CONSENT = consentState.version;
const ORIGIN = "http://localhost:3000";
const store: HoloStore = filesystemHoloStore(storeRoot);
const users: string[] = [];
let ipN = 0;
const ip = () => `198.51.100.${(++ipN % 240) + 1}`;
const key = () => randomUUID().replace(/-/g, "");
type U = { id: string; email: string; emailVerified: boolean };

/** HW7: HoloWish needs a paid entitlement, so test users hold one verified sandbox Premium pass unless `entitled: false`. */
async function mkUser(o: { verified?: boolean; entitled?: boolean } = {}): Promise<U> {
  const id = randomUUID();
  const u = { id, email: `${id}@holo-b5.example.test`, emailVerified: o.verified ?? true };
  await db.user.create({ data: { id, name: "", email: u.email, emailVerified: u.emailVerified } });
  users.push(id);
  if (o.entitled !== false) await entitleWithPass(u);
  return u;
}
function mp4(size: number): Buffer {
  const b = randomBytes(size);
  Buffer.from([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]).copy(b, 0);
  return b;
}
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const fencedSql = (fence: bigint, q: (tx: Prisma.TransactionClient) => Promise<unknown>) =>
  db.$transaction(async (tx) => { await tx.$queryRaw`SELECT set_config('mawica.holo_fence', ${fence.toString()}, true)`; return q(tx); });

/** Uploads, then drives the media to READY through the real fenced worker transactions, with synthetic (but hashed) rendition files. */
// HW7: Premium by default (Standard HoloWish is retired; STANDARD here is legacy media). The upload row is seeded, so the account's
// wallet is untouched and publish-time rules are tested on their own; the real upload path is covered in holowish-upload.test.ts.
async function readyMedia(u: U, tier: "STANDARD" | "PREMIUM" = "PREMIUM", o: { durationMs?: number } = {}) {
  const src = mp4(3000);
  const m = await seededUpload(u, { tier, byteSize: src.length });
  await putChunk(u, m.id, "0", async () => src, store);
  await completeUpload(u, m.id, store);
  const c = await claimNext(`b5-${m.id.slice(0, 8)}`, WORKER_POLICY, { mediaId: m.id });
  if (c?.kind !== "claimed") throw new Error("claim failed");
  await fencedSql(c.job.fence, (tx) => tx.$executeRaw`UPDATE "HoloProcessingJob" SET stage = 'NORMALISED', intermediate = '{"attemptId":"x"}'::jsonb, "stageCompletedAt" = now() WHERE "mediaId" = ${m.id}::uuid`);
  const files: Record<RenditionName, Buffer> = { "holo.mp4": randomBytes(300_000), "holo-light.mp4": randomBytes(90_000), "flat.mp4": randomBytes(200_000), "poster.webp": randomBytes(5_000) };
  const k = (n: RenditionName) => publishedKey(m.id, c.job.attemptId, n);
  for (const n of RENDITION_NAMES) await store.putObject("published", k(n), files[n], { contentType: n.endsWith(".webp") ? "image/webp" : "video/mp4", metadata: {} });
  const video = (n: RenditionName, layout: "stacked-colour-alpha" | "flat", w: number, h: number) => ({ key: k(n), bytes: files[n].length, sha256: sha(files[n]), width: w, height: h, fps: 30, durationMs: o.durationMs ?? 5000, frames: 150, hasAudio: true, codec: "h264", layout });
  const renditions = {
    format: "mawica.holo.v1",
    holo: video("holo.mp4", "stacked-colour-alpha", 720, 2576), holoLight: video("holo-light.mp4", "stacked-colour-alpha", 432, 1552), flat: { ...video("flat.mp4", "flat", 720, 1280), background: "branded", backdrop: "mawica-midnight-v1" },
    poster: { key: k("poster.webp"), bytes: files["poster.webp"].length, sha256: sha(files["poster.webp"]), width: 720, height: 1280, contentType: "image/webp" },
    matte: { model: "modnet", modelSha256: "0".repeat(64), input: { width: 224, height: 384 }, stride: 1, flicker: 0.01, medianCoverage: 0.3, multiPersonFraction: 0 },
  };
  await finaliseRendered({ ...c.job, stage: "NORMALISED" }, { width: 720, height: 1280, byteSize: files["holo.mp4"].length, sha256: sha(files["holo.mp4"]), durationMs: o.durationMs ?? 5000, renditions });
  return { id: m.id, attemptId: c.job.attemptId, files, fence: c.job.fence };
}

const card = (templateKey: string, mediaId?: string) => ({ templateKey, recipientName: "Ava", senderName: "Sam", message: "Happy birthday", musicTrackId: "none", ...(mediaId ? { mediaId } : {}) });
const publish = (u: U, templateKey: string, mediaId: string | undefined, o: { k?: string; now?: Date } = {}) =>
  publishOwnedCard(card(templateKey, mediaId) as Parameters<typeof publishOwnedCard>[0], u, { idempotencyKey: o.k ?? key(), now: o.now });
const code = (p: Promise<unknown>) => p.then(() => "OK", (e: unknown) => (e instanceof MediaError ? e.code : e instanceof TemplateUnavailableError ? `TEMPLATE_${e.reason}` : e instanceof Error ? `${e.constructor.name}` : "THROWN"));
async function postCard(u: U | null, body: unknown, k = key()) {
  session.user = u;
  return cardsPost(new Request(`${ORIGIN}/api/cards`, { method: "POST", headers: { origin: ORIGIN, "content-type": "application/json", "idempotency-key": k, "x-forwarded-for": ip() }, body: JSON.stringify(body) }));
}
function getMedia(u: U | null, id: string, name: string, headers: Record<string, string> = {}, o: { head?: boolean; signal?: AbortSignal } = {}) {
  session.user = u;
  const req = new Request(`${ORIGIN}/api/holowish/media/${id}/${name}`, { method: o.head ? "HEAD" : "GET", headers, signal: o.signal });
  return (o.head ? mediaHead : mediaGet)(req, { params: Promise.resolve({ id, rendition: name }) });
}
const bytes = async (r: Response) => Buffer.from(await r.arrayBuffer());
const balance = async (u: U) => { const s = await walletSummary(u); return { total: s.sends.remaining, premium: s.premium.remaining, passes: s.premium.passesForAnyCard ?? 0 }; };
const mediaRow = (id: string) => db.cardMedia.findUnique({ where: { id }, select: { cardId: true, holoStatus: true } });

beforeEach(async () => {
  await db.rateLimit.deleteMany();
  session.user = null;
  consentState.version = ORIGINAL_CONSENT;
  process.env.MAWICA_HOLOWISH_UPLOADS = "on";
  process.env.MAWICA_HOLOWISH_PUBLISHING = "on";
  delete process.env.MAWICA_HOLOWISH_PLAYBACK;
  delete process.env.MAWICA_DEPLOY_ENV;
});
afterAll(async () => {
  const ids = (await db.cardMedia.findMany({ where: { ownerId: { in: users } }, select: { id: true } })).map((m) => m.id);
  await db.card.deleteMany({ where: { ownerId: { in: users } } });
  await db.user.deleteMany({ where: { id: { in: users } } });
  await db.holoMediaTombstone.deleteMany({ where: { mediaId: { in: ids } } });
  await db.auditLog.deleteMany({ where: { action: { startsWith: "holowish." } } });
  await db.rateLimit.deleteMany();
  delete process.env.MAWICA_HOLOWISH_PUBLISHING;
  await db.$disconnect();
  rmSync(storeRoot, { recursive: true, force: true });
});

// ------------------------------------------------------------------------------------------------------------------------------------

describe("HoloWish publishing gate (local test environments only)", () => {
  it("opens only with MAWICA_HOLOWISH_PUBLISHING=on, a local environment and a localhost site URL; never staging or production", () => {
    const base = { NODE_ENV: "test", NEXT_PUBLIC_SITE_URL: "http://localhost:3000" };
    expect(HOLOWISH_GATES.publishing).toBe("local-and-staging-testers"); // HW8-B: staging opens for allowlisted testers only
    expect(Object.isFrozen(HOLOWISH_GATES)).toBe(true);
    expect(holowishPublishingOpen({ ...base })).toBe(false); // switch absent
    expect(holowishPublishingOpen({ ...base, MAWICA_HOLOWISH_PUBLISHING: "on" })).toBe(true);
    expect(holowishPublishingOpen({ ...base, MAWICA_HOLOWISH_PUBLISHING: "on", MAWICA_DEPLOY_ENV: "local" })).toBe(true);
    expect(holowishPublishingOpen({ ...base, MAWICA_HOLOWISH_PUBLISHING: "ON" })).toBe(false);
    expect(holowishPublishingOpen({ ...base, MAWICA_HOLOWISH_PUBLISHING: "true" })).toBe(false);
    expect(holowishPublishingOpen({ ...base, MAWICA_HOLOWISH_PUBLISHING: "on", MAWICA_DEPLOY_ENV: "staging" })).toBe(false);
    expect(holowishPublishingOpen({ ...base, MAWICA_HOLOWISH_PUBLISHING: "on", MAWICA_DEPLOY_ENV: "production" })).toBe(false);
    expect(holowishPublishingOpen({ ...base, MAWICA_HOLOWISH_PUBLISHING: "on", MAWICA_DEPLOY_ENV: "prod" })).toBe(false); // typo = production
    expect(holowishPublishingOpen({ NODE_ENV: "production", MAWICA_HOLOWISH_PUBLISHING: "on", NEXT_PUBLIC_SITE_URL: "http://localhost:3000" })).toBe(false); // unset env in a production build
    expect(holowishPublishingOpen({ ...base, MAWICA_HOLOWISH_PUBLISHING: "on", MAWICA_DEPLOY_ENV: "local", NEXT_PUBLIC_SITE_URL: "https://mawica.com" })).toBe(false);
    expect(holowishPublishingOpen({ NODE_ENV: "production", MAWICA_HOLOWISH_PUBLISHING: "on", MAWICA_DEPLOY_ENV: "local" })).toBe(false); // no site URL in a production build
  });

  it("availability refuses HoloWish templates while the gate is closed, and publishing refuses before any credit or media is touched", async () => {
    delete process.env.MAWICA_HOLOWISH_PUBLISHING;
    expect(templateAvailability("holowish", availabilityContext())).toEqual({ ok: false, reason: "RETIRED" }); // HW7: retired in every environment
    expect(templateAvailability("holowish-premium", availabilityContext())).toEqual({ ok: false, reason: "GATED" });
    const u = await mkUser();
    process.env.MAWICA_HOLOWISH_PUBLISHING = "on";
    const m = await readyMedia(u);
    delete process.env.MAWICA_HOLOWISH_PUBLISHING;
    const before = await balance(u);
    const res = await postCard(u, card("holowish-premium", m.id));
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("TEMPLATE_UNAVAILABLE");
    expect(await balance(u)).toEqual(before);
    expect((await mediaRow(m.id))?.cardId).toBeNull();
    process.env.MAWICA_DEPLOY_ENV = "staging";
    process.env.MAWICA_HOLOWISH_PUBLISHING = "on";
    expect(templateAvailability("holowish-premium", availabilityContext())).toEqual({ ok: false, reason: "GATED" });
  });

  it("registry: HoloWish stays out of the existing scene, premium and photo lists; tier and media kind come from the server", () => {
    expect([...PREMIUM_TEMPLATE_KEYS]).toEqual(["lumis-wish", "lumis-wish-cinema"]);
    expect([...MEDIA_TEMPLATE_KEYS]).toEqual(["lumis-wish-cinema"]);
    expect(isAnyTemplateKey("holowish")).toBe(false);
    expect([templateTier("holowish"), templateTier("holowish-premium")]).toEqual(["STANDARD", "PREMIUM"]);
    expect([templateMediaKind("holowish"), templateMediaKind("holowish-premium"), templateMediaKind("lumis-wish-cinema"), templateMediaKind("snow-globe")]).toEqual(["HOLO_VIDEO", "HOLO_VIDEO", "IMAGE", null]);
    expect(cardTitle("holowish-premium")).toBe("HoloWish"); // HW7: the one HoloWish offered, shown as Premium
    expect(cardTitle("holowish")).toBe("HoloWish (Standard)"); // retired; kept for cards that already exist
    expect([...HOLOWISH_OFFERED_KEYS]).toEqual(["holowish-premium"]);
    expect([premiumEntitlementPolicy("holowish-premium"), premiumEntitlementPolicy("holowish"), premiumEntitlementPolicy("lumis-wish"), premiumEntitlementPolicy("lumis-wish-cinema")]).toEqual(["PAID_PREMIUM", "PAID_PREMIUM", "ANY_PREMIUM", "ANY_PREMIUM"]);
  });

  it("scheduling refuses HoloWish cards in every environment (immediate publishing only in this phase)", async () => {
    const u = await mkUser();
    const e = await createSchedule({ templateKey: "holowish", recipientName: "A", senderName: "B", message: "C", musicTrackId: "none", channel: "LINK", saveRecipient: false, schedule: { localDate: "2027-06-01", localTime: "09:00", timeZone: "Australia/Melbourne" } } as never, u, { idempotencyKey: key() }).catch((x) => x);
    expect(e).toBeInstanceOf(ScheduleValidationError);
    expect((e as ScheduleValidationError).code).toBe("TEMPLATE_UNAVAILABLE");
  });
});

describe("rendition manifest verification (pure)", () => {
  const id = randomUUID(), att = randomUUID();
  const slot = (n: RenditionName, extra: Record<string, unknown> = {}) => ({ key: publishedKey(id, att, n), sha256: "a".repeat(64), bytes: 1000, width: 720, height: 1280, ...extra });
  const good = () => ({
    id, publishedAttemptId: att, sha256: "a".repeat(64), byteSize: 1000,
    renditions: { format: "mawica.holo.v1", holo: slot("holo.mp4", { codec: "h264", layout: "stacked-colour-alpha" }), holoLight: slot("holo-light.mp4", { codec: "h264", layout: "stacked-colour-alpha" }), flat: slot("flat.mp4", { codec: "h264", layout: "flat", background: "branded" }), poster: slot("poster.webp", { contentType: "image/webp" }) } as Record<string, unknown>,
  });
  const mut = (f: (g: ReturnType<typeof good>) => void) => { const g = good(); f(g); return verifyManifest(g); };
  it("accepts exactly the verified shape and rejects anything else", () => {
    expect(verifyManifest(good())?.renditions["flat.mp4"].key).toBe(`${id}/${att}/flat.mp4`);
    expect(mut((g) => { (g.renditions.flat as { key: string }).key = publishedKey(randomUUID(), att, "flat.mp4"); })).toBeNull(); // another media item
    expect(mut((g) => { (g.renditions.flat as { key: string }).key = publishedKey(id, randomUUID(), "flat.mp4"); })).toBeNull(); // another attempt
    expect(mut((g) => { delete (g.renditions.flat as { background?: string }).background; })).toBeNull(); // HW4-B6: original-background fallback
    expect(mut((g) => { (g.renditions.flat as { background: string }).background = "original"; })).toBeNull();
    expect(mut((g) => { (g.renditions.flat as { key: string }).key = `${id}/${att}/../source`; })).toBeNull();
    expect(mut((g) => { (g.renditions.poster as { key: string }).key = publishedKey(id, att, "flat.mp4"); })).toBeNull(); // slot swap
    expect(mut((g) => { g.renditions.format = "mawica.holo.v0"; })).toBeNull();
    expect(mut((g) => { delete g.renditions.holoLight; })).toBeNull();
    expect(mut((g) => { (g.renditions.flat as { sha256: string }).sha256 = "XYZ"; })).toBeNull();
    expect(mut((g) => { (g.renditions.poster as { bytes: number }).bytes = 400 * 1024 + 1; })).toBeNull(); // over the poster cap
    expect(mut((g) => { (g.renditions.flat as { bytes: number }).bytes = 0; })).toBeNull();
    expect(mut((g) => { (g.renditions.flat as { layout: string }).layout = "stacked-colour-alpha"; })).toBeNull();
    expect(mut((g) => { (g.renditions.poster as { contentType: string }).contentType = "text/html"; })).toBeNull();
    expect(mut((g) => { g.byteSize = 999; })).toBeNull(); // media facts disagree with the holo rendition
    expect(mut((g) => { g.publishedAttemptId = null as never; })).toBeNull();
  });
});

describe("HTTP Range parsing (pure)", () => {
  it("honours one byte range, ignores malformed or multi-range headers, refuses unsatisfiable ranges", () => {
    expect(parseRange(null, 100)).toEqual({ kind: "full" });
    expect(parseRange("bytes=0-9", 100)).toEqual({ kind: "partial", range: { start: 0, end: 9 } });
    expect(parseRange("bytes=90-", 100)).toEqual({ kind: "partial", range: { start: 90, end: 99 } });
    expect(parseRange("bytes=-10", 100)).toEqual({ kind: "partial", range: { start: 90, end: 99 } });
    expect(parseRange("bytes=-1000", 100)).toEqual({ kind: "partial", range: { start: 0, end: 99 } });
    expect(parseRange("bytes=50-5000", 100)).toEqual({ kind: "partial", range: { start: 50, end: 99 } });
    expect(parseRange("bytes=100-", 100)).toEqual({ kind: "unsatisfiable" });
    expect(parseRange("bytes=-0", 100)).toEqual({ kind: "unsatisfiable" });
    expect(parseRange("bytes=0-1,5-9", 100)).toEqual({ kind: "full" });
    expect(parseRange("bytes=9-0", 100)).toEqual({ kind: "full" });
    expect(parseRange("items=0-9", 100)).toEqual({ kind: "full" });
    expect(parseRange("bytes=-", 100)).toEqual({ kind: "full" });
  });
});

describe("publishing a HoloWish card through the existing wallet transaction", () => {
  it("publishes READY media via POST /api/cards: one card, media attached atomically, existing credit settled; replays are idempotent", async () => {
    const u = await mkUser();
    await entitleWithPass(u); // a second pass, so the final double-attach check below is about the media, not the balance
    const m = await readyMedia(u);
    const before = await balance(u);
    const k = key();
    const res = await postCard(u, card("holowish-premium", m.id), k);
    expect(res.status).toBe(201);
    const out = await res.json();
    expect(out.url).toBe(`${ORIGIN}/c/${out.slug}`);
    const row = await db.card.findUniqueOrThrow({ where: { slug: out.slug }, include: { media: true } });
    expect(row).toMatchObject({ templateKey: "holowish-premium", tier: "PREMIUM", status: "PUBLISHED", musicTrackId: "none", ownerId: u.id });
    expect(row.media).toMatchObject({ id: m.id, kind: "HOLO_VIDEO", holoStatus: "READY" });
    expect(row.media?.attachedAt).not.toBeNull();
    expect(await balance(u)).toEqual({ ...before, passes: before.passes - 1 });
    // Same key and request: the same card, nothing spent again. Same key, different request: refused.
    const again = await postCard(u, card("holowish-premium", m.id), k);
    expect(again.status).toBe(200);
    expect((await again.json()).slug).toBe(out.slug);
    expect((await postCard(u, { ...card("holowish-premium", m.id), message: "changed" }, k)).status).toBe(422);
    expect(await balance(u)).toEqual({ ...before, passes: before.passes - 1 });
    expect(await db.card.count({ where: { ownerId: u.id } })).toBe(1);
    // The upload view no longer offers a preview once attached, and attached media cannot be cancelled.
    expect((await uploadStatus(u, m.id))).toMatchObject({ attached: true, stage: "ready", preview: null });
    expect(await cancelUpload(u, m.id, { ip: ip() }).then(() => "OK", (e: { code?: string }) => e.code)).toBe("ATTACHED");
    // A published card cannot take a second card's media slot: the same media cannot be attached twice.
    expect(await code(publish(u, "holowish-premium", m.id))).toBe("NOT_AVAILABLE");
  });

  it("HW7: the free welcome Premium credit never pays for HoloWish: 402 with the required message, welcome credit and media untouched", async () => {
    const u = await mkUser({ verified: true, entitled: false });
    const m = await readyMedia(u, "PREMIUM", { durationMs: 25_000 });
    const before = await balance(u);
    expect(before.premium).toBe(1); // the free plan's welcome Premium credit
    const res = await postCard(u, card("holowish-premium", m.id));
    expect(res.status).toBe(402);
    expect(await res.json()).toEqual({ error: HOLOWISH_ENTITLEMENT_MESSAGE, code: "HOLOWISH_PREMIUM_REQUIRED" });
    expect(await balance(u)).toEqual(before);
    expect((await mediaRow(m.id))?.cardId).toBeNull();
    expect(await db.card.count({ where: { ownerId: u.id } })).toBe(0);
    // The same account can still use the welcome credit for an ordinary Premium card.
    await publish(u, "lumis-wish", undefined);
    expect(await balance(u)).toEqual({ ...before, total: before.total - 1, premium: 0 });
  });

  it("no Premium entitlement at all: 402, no card, nothing attached, nothing spent", async () => {
    const u = await mkUser({ verified: false, entitled: false });
    const m = await readyMedia(u, "PREMIUM");
    const before = await balance(u);
    if (before.premium > 0 || before.passes > 0) throw new Error(`fixture assumption: an unverified free account has no premium credit (has ${before.premium})`);
    const res = await postCard(u, card("holowish-premium", m.id));
    expect(res.status).toBe(402);
    expect((await res.json()).code).toBe("HOLOWISH_PREMIUM_REQUIRED");
    expect(await balance(u)).toEqual(before);
    expect((await mediaRow(m.id))?.cardId).toBeNull();
    expect(await db.card.count({ where: { ownerId: u.id } })).toBe(0);
  });

  it("a purchased AUD 2.99 Premium pass publishes HoloWish exactly like any premium card", async () => {
    const u = await mkUser({ verified: false, entitled: false });
    const acc = await db.$transaction((tx) => import("@/modules/wallet/wallet").then((w) => w.ensureWallet(tx, u, new Date())));
    const order = await db.billingOrder.create({ data: { accountId: acc.id, kind: "PREMIUM_PASS", catalogueCode: "premium_card", quantity: 1, amountTotal: 299, status: "PAID", idempotencyKey: key(), requestHash: "h", livemode: false } });
    const [g] = await db.$transaction((tx) => grantPremiumPasses(tx, { orderId: order.id, paidAt: new Date(), actor: { type: "SYSTEM", id: "vitest" } }));
    const m = await readyMedia(u, "PREMIUM");
    const before = await balance(u);
    expect(before.passes).toBe(1);
    await publish(u, "holowish-premium", m.id);
    const after = await balance(u);
    expect(after.passes).toBe(0);
    expect((await db.premiumPass.findUniqueOrThrow({ where: { id: g.passId } })).status).not.toBe("AVAILABLE");
    expect((await mediaRow(m.id))?.cardId).not.toBeNull();
  });

  it("no cards left this period and no pass: 402 with the HoloWish message; a pass still publishes (existing pass rule)", async () => {
    const u = await mkUser({ entitled: false });
    for (let i = 0; i < 10; i++) await publish(u, "snow-globe", undefined); // the free allowance (10)
    const m = await readyMedia(u);
    const res = await postCard(u, card("holowish-premium", m.id));
    expect(res.status).toBe(402);
    expect((await res.json()).code).toBe("HOLOWISH_PREMIUM_REQUIRED");
    expect((await mediaRow(m.id))?.cardId).toBeNull();
    await entitleWithPass(u);
    expect(await code(publish(u, "holowish-premium", m.id))).toBe("OK");
  });

  it("refuses media that is not the caller's, not READY, the wrong tier, consented under an old version, expired, or missing", async () => {
    const owner = await mkUser(), other = await mkUser();
    const m = await readyMedia(owner);
    const before = await balance(other);
    const res = await postCard(other, card("holowish-premium", m.id));
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("NOT_AVAILABLE");
    expect(await balance(other)).toEqual(before);
    expect((await mediaRow(m.id))?.cardId).toBeNull();

    // Not READY (uploaded, still queued for the worker).
    const q = await mkUser();
    const src = mp4(3000);
    const up = await seededUpload(q, { tier: "PREMIUM", byteSize: src.length }); // HW7: uploads need an entitlement; the upload path itself is covered in holowish-upload.test.ts
    await putChunk(q, up.id, "0", async () => src, store);
    await completeUpload(q, up.id, store);
    expect(await code(publish(q, "holowish-premium", up.id))).toBe("NOT_AVAILABLE");

    // Tier mismatch in both directions.
    const t = await mkUser();
    const std = await readyMedia(t, "STANDARD");
    const pre = await readyMedia(t, "PREMIUM");
    expect(await code(publish(t, "holowish-premium", std.id))).toBe("NOT_ALLOWED_FOR_TEMPLATE");
    expect(await code(publish(t, "holowish", pre.id))).toBe("TEMPLATE_RETIRED"); // HW7: Standard HoloWish is refused before any media check

    // HoloWish media on a photo card, a photo-less template, and a HoloWish card without media.
    expect(await code(publish(t, "lumis-wish-cinema", std.id))).toBe("NOT_AVAILABLE");
    expect(await code(publish(t, "snow-globe", std.id))).toBe("NOT_ALLOWED_FOR_TEMPLATE");
    expect(await code(publish(t, "holowish-premium", undefined))).toBe("NOT_AVAILABLE");
    expect(await code(publish(t, "holowish-premium", randomUUID()))).toBe("NOT_AVAILABLE");

    // Past its unattached-media expiry (24 h): refused even though the cleanup job has not deleted it yet.
    const e = await mkUser();
    const old = await readyMedia(e);
    const exp = (await db.cardMedia.findUniqueOrThrow({ where: { id: old.id } })).expiresAt!;
    expect(await code(publish(e, "holowish-premium", old.id, { now: new Date(exp.getTime() + 1000) }))).toBe("NOT_AVAILABLE");

    // Consent accepted under a wording that is no longer current.
    const c = await mkUser();
    const cm = await readyMedia(c);
    consentState.version = "holowish-consent-2027-01-test";
    expect(await code(publish(c, "holowish-premium", cm.id))).toBe("NOT_AVAILABLE");
    consentState.version = ORIGINAL_CONSENT;
    expect(await code(publish(c, "holowish-premium", cm.id))).toBe("OK");
  });

  it("a refused attach rolls back the card insert and the credit reservation (failed publication consumes nothing)", async () => {
    const u = await mkUser();
    const m = await readyMedia(u, "STANDARD");
    const before = await balance(u);
    const k = key();
    // card.create runs before attachMedia in the transaction: a tier mismatch at attach must undo both.
    expect(await code(publishOwnedCard({ ...card("holowish-premium", m.id), recipientName: "RollbackProbe" } as never, u, { idempotencyKey: k }))).toBe("NOT_ALLOWED_FOR_TEMPLATE");
    expect(await db.card.count({ where: { ownerId: u.id, recipientName: "RollbackProbe" } })).toBe(0);
    expect(await db.creditReservation.count({ where: { idempotencyKey: k } })).toBe(0);
    expect(await balance(u)).toEqual(before);
    expect((await mediaRow(m.id))?.cardId).toBeNull();
    // A failed or rejected render never reaches READY, so it can never be published (and never charges).
    const f = await mkUser();
    const src = mp4(3000);
    const up = await seededUpload(f, { tier: "PREMIUM", byteSize: src.length }); // HW7: uploads need an entitlement; the upload path itself is covered in holowish-upload.test.ts
    await putChunk(f, up.id, "0", async () => src, store);
    await completeUpload(f, up.id, store);
    const cl = await claimNext("b5-fail", WORKER_POLICY, { mediaId: up.id });
    if (cl?.kind !== "claimed") throw new Error("claim failed");
    await fencedSql(cl.job.fence, (tx) => tx.$executeRaw`UPDATE "CardMedia" SET "holoStatus" = 'REJECTED', "failureCode" = 'NO_USABLE_FOREGROUND', "statusChangedAt" = now() WHERE id = ${up.id}::uuid`);
    const fb = await balance(f);
    expect(await code(publish(f, "holowish-premium", up.id))).toBe("NOT_AVAILABLE");
    expect(await balance(f)).toEqual(fb);
    expect((await uploadStatus(f, up.id))).toMatchObject({ stage: "rejected", failureCode: "NO_USABLE_FOREGROUND", preview: null });
  });

  it("concurrent publications of one media item: exactly one card, one charge; concurrent identical retries: one card", async () => {
    const u = await mkUser();
    for (let i = 0; i < 5; i++) await entitleWithPass(u); // enough passes that only the media (one card per item) can limit the racers
    const m = await readyMedia(u);
    const before = await balance(u);
    const results = await Promise.all(Array.from({ length: 6 }, () => code(publish(u, "holowish-premium", m.id))));
    expect(results.filter((r) => r === "OK")).toHaveLength(1);
    expect(results.filter((r) => r !== "OK").every((r) => r === "NOT_AVAILABLE")).toBe(true);
    expect(await db.card.count({ where: { ownerId: u.id } })).toBe(1);
    expect(await balance(u)).toEqual({ ...before, passes: before.passes - 1 });

    const v = await mkUser();
    const n = await readyMedia(v);
    const vb = await balance(v);
    const k = key();
    const same = await Promise.allSettled(Array.from({ length: 5 }, () => publish(v, "holowish-premium", n.id, { k })));
    const slugs = new Set(same.filter((r) => r.status === "fulfilled").map((r) => (r as PromiseFulfilledResult<{ slug: string }>).value.slug));
    expect(slugs.size).toBe(1);
    expect(await db.card.count({ where: { ownerId: v.id } })).toBe(1);
    expect(await balance(v)).toEqual({ ...vb, passes: vb.passes - 1 });
  });

  it("publication racing cancellation: exactly one wins, and a cancelled upload is never charged", async () => {
    for (let i = 0; i < 4; i++) {
      const u = await mkUser();
      const m = await readyMedia(u);
      const before = await balance(u);
      const [p, c] = await Promise.all([code(publish(u, "holowish-premium", m.id)), cancelUpload(u, m.id, { ip: ip() }).then(() => "OK", (e: { code?: string }) => e.code ?? "THROWN")]);
      const row = await mediaRow(m.id);
      if (p === "OK") {
        expect(c).toBe("ATTACHED");
        expect(row?.cardId).not.toBeNull();
        expect(await balance(u)).toEqual({ ...before, passes: before.passes - 1 });
      } else {
        expect([p, c]).toEqual(["NOT_AVAILABLE", "OK"]);
        expect(row).toBeNull();
        expect(await db.card.count({ where: { ownerId: u.id } })).toBe(0);
        expect(await balance(u)).toEqual(before);
      }
    }
  });

  it("publication racing account deletion: either may win (Postgres may abort one as a deadlock victim), never a card holding deleted media", async () => {
    const outcomes = new Set<string>();
    for (let i = 0; i < 4; i++) {
      const u = await mkUser();
      const m = await readyMedia(u);
      const del = () => db.$transaction((tx) => removePersonalData(tx, u.id, new Date(), postgresMediaStore));
      const [p, d] = await Promise.allSettled([publish(u, "holowish-premium", m.id), del()]);
      const reason = (r: PromiseSettledResult<unknown>) => (r.status === "rejected" ? String((r.reason as Error)?.message ?? r.reason) : "");
      if (d.status === "fulfilled") {
        outcomes.add(p.status === "fulfilled" ? "publish-then-delete" : "delete-first");
      } else {
        // Only a deadlock or serialisation abort is acceptable; the publication then committed atomically, and the deletion sweep retries.
        expect(reason(d)).toMatch(/40P01|40001|deadlock/);
        expect(p.status).toBe("fulfilled");
        expect((await mediaRow(m.id))?.cardId).not.toBeNull();
        outcomes.add("deletion-retried");
        await del();
      }
      if (p.status === "rejected") expect(reason(p)).toMatch(/NOT_AVAILABLE|no longer available|40P01|deadlock|Foreign key|P2003|23503/i);
      expect(await mediaRow(m.id)).toBeNull(); // after deletion completes, the media (and its card link) is gone
      expect(await db.card.count({ where: { ownerId: u.id, status: "PUBLISHED" } })).toBe(0);
      expect(await db.holoMediaTombstone.count({ where: { mediaId: m.id } })).toBe(1);
      expect((await getMedia(null, m.id, "flat.mp4")).status).toBe(404);
    }
    expect(outcomes.size).toBeGreaterThan(0);
  });

  it("tampered manifest (database guard bypassed by a superuser): publishing still refuses", async (ctx) => {
    const u = await mkUser();
    const m = await readyMedia(u);
    const bad = { format: "mawica.holo.v1", holo: { key: `${m.id}/${randomUUID()}/holo.mp4` } };
    const ok = await db.$transaction(async (tx) => {
      try { await tx.$executeRaw`SET LOCAL session_replication_role = replica`; } catch { return false; }
      await tx.$executeRaw`UPDATE "CardMedia" SET renditions = ${JSON.stringify(bad)}::jsonb WHERE id = ${m.id}::uuid`;
      return true;
    }).catch(() => false);
    if (!ok) ctx.skip(); // the test role cannot bypass triggers: the database guard alone already prevents this state
    expect(await code(publish(u, "holowish-premium", m.id))).toBe("NOT_AVAILABLE");
    expect((await getMedia(u, m.id, "flat.mp4")).status).toBe(404);
  });
});

describe("authorised rendition delivery", () => {
  it("owner preview before publication; nobody else; correct bytes, types and headers", async () => {
    const u = await mkUser(), other = await mkUser();
    const m = await readyMedia(u);
    for (const n of RENDITION_NAMES) {
      const r = await getMedia(u, m.id, n);
      expect(r.status).toBe(200);
      expect(r.headers.get("content-type")).toBe(n.endsWith(".webp") ? "image/webp" : "video/mp4");
      expect(r.headers.get("cache-control")).toBe("private, no-store");
      expect(r.headers.get("accept-ranges")).toBe("bytes");
      expect(r.headers.get("x-content-type-options")).toBe("nosniff");
      expect(r.headers.get("cross-origin-resource-policy")).toBe("same-origin");
      expect(r.headers.get("etag")).toBe(`"${sha(m.files[n])}"`);
      expect(Number(r.headers.get("content-length"))).toBe(m.files[n].length);
      expect(sha(await bytes(r))).toBe(sha(m.files[n]));
      expect(JSON.stringify([...r.headers])).not.toMatch(/blob\.core|holo-published|sig=|attempt/i);
    }
    expect((await getMedia(other, m.id, "flat.mp4")).status).toBe(404);
    expect((await getMedia(null, m.id, "flat.mp4")).status).toBe(404);
    // Only the four rendition names, never a raw upload or a storage path.
    for (const n of ["source", "holo.MP4", "..%2Fsource", "intermediate.mkv", "poster.png", ""]) expect((await getMedia(u, m.id, n)).status).toBe(404);
    expect((await getMedia(u, "not-a-uuid", "flat.mp4")).status).toBe(404);
    expect((await getMedia(u, randomUUID(), "flat.mp4")).status).toBe(404);
    // The photo route still refuses HoloWish media entirely.
    session.user = u;
    expect((await photoGetRoute(new Request(`${ORIGIN}/api/media/${m.id}`), { params: Promise.resolve({ id: m.id }) })).status).toBe(404);
  });

  it("serves single byte ranges (206), suffix and open ranges, 416 for unsatisfiable ranges, If-Range fallback and HEAD", async () => {
    const u = await mkUser();
    const m = await readyMedia(u);
    const f = m.files["holo.mp4"];
    const r1 = await getMedia(u, m.id, "holo.mp4", { range: "bytes=0-1023" });
    expect(r1.status).toBe(206);
    expect(r1.headers.get("content-range")).toBe(`bytes 0-1023/${f.length}`);
    expect(r1.headers.get("content-length")).toBe("1024");
    expect((await bytes(r1)).equals(f.subarray(0, 1024))).toBe(true);
    const r2 = await getMedia(u, m.id, "holo.mp4", { range: `bytes=${f.length - 500}-` });
    expect(r2.status).toBe(206);
    expect((await bytes(r2)).equals(f.subarray(f.length - 500))).toBe(true);
    const r3 = await getMedia(u, m.id, "holo.mp4", { range: "bytes=-100" });
    expect((await bytes(r3)).equals(f.subarray(f.length - 100))).toBe(true);
    const r4 = await getMedia(u, m.id, "holo.mp4", { range: `bytes=${f.length}-` });
    expect(r4.status).toBe(416);
    expect(r4.headers.get("content-range")).toBe(`bytes */${f.length}`);
    const r5 = await getMedia(u, m.id, "holo.mp4", { range: "bytes=0-1,4-5" });
    expect(r5.status).toBe(200);
    expect((await bytes(r5)).length).toBe(f.length);
    const r6 = await getMedia(u, m.id, "holo.mp4", { range: "bytes=0-9", "if-range": '"stale"' });
    expect(r6.status).toBe(200);
    await r6.body?.cancel();
    const r7 = await getMedia(u, m.id, "holo.mp4", { range: "bytes=0-9", "if-range": `"${sha(f)}"` });
    expect(r7.status).toBe(206);
    await r7.body?.cancel();
    const h = await getMedia(u, m.id, "holo.mp4", { range: "bytes=10-19" }, { head: true });
    expect([h.status, h.headers.get("content-length"), h.headers.get("content-range")]).toEqual([206, "10", `bytes 10-19/${f.length}`]);
    expect(h.body).toBeNull();
    expect((await getMedia(null, m.id, "holo.mp4", {}, { head: true })).status).toBe(404);
  });

  it("interrupted playback: aborting a response mid-stream ends it cleanly and the next request is served in full", async () => {
    const u = await mkUser();
    const m = await readyMedia(u);
    const ac = new AbortController();
    const r = await getMedia(u, m.id, "holo.mp4", {}, { signal: ac.signal });
    const reader = r.body!.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    ac.abort();
    const outcome = await (async () => { try { for (;;) { const x = await reader.read(); if (x.done) return "ended"; } } catch { return "aborted"; } })();
    expect(["ended", "aborted"]).toContain(outcome);
    const again = await getMedia(u, m.id, "holo.mp4", { range: "bytes=1000-" });
    expect((await bytes(again)).equals(m.files["holo.mp4"].subarray(1000))).toBe(true);
  });

  it("HW4-B6: when the database cannot decide access, every request gets a generic 503 and no media (owner, stranger, published)", async () => {
    const u = await mkUser();
    const m = await readyMedia(u);
    const spy = vi.spyOn(db.cardMedia, "findUnique").mockRejectedValue(new Error("Can't reach database server at 127.0.0.1:5433"));
    try {
      for (const viewer of [u, null]) for (const name of ["holo.mp4", "flat.mp4", "poster.webp"] as const) {
        const r = await getMedia(viewer, m.id, name, { range: "bytes=0-99" });
        expect(r.status).toBe(503);
        expect(r.headers.get("cache-control")).toBe("no-store");
        expect(r.headers.get("content-type") ?? "").not.toMatch(/video|image/);
        expect(r.headers.get("content-range")).toBeNull();
        const body = await r.text();
        expect(body).toBe("Service unavailable"); // no cause, no host, no stack
      }
      // HEAD too, and an unknown id gets the same answer (nothing to distinguish).
      expect((await getMedia(null, m.id, "holo.mp4", {}, { head: true })).status).toBe(503);
      expect((await getMedia(null, randomUUID(), "holo.mp4")).status).toBe(503);
    } finally { spy.mockRestore(); }
    expect((await getMedia(u, m.id, "poster.webp")).status).toBe(200); // recovers as soon as the database answers
  });

  it("after publication anyone with the link may watch; removed, scheduled, playback-off and deleted cards serve nothing", async () => {
    const u = await mkUser(), stranger = await mkUser();
    const m = await readyMedia(u);
    const out = await publish(u, "holowish-premium", m.id);
    expect((await getMedia(null, m.id, "flat.mp4")).status).toBe(200);
    expect((await getMedia(stranger, m.id, "poster.webp")).status).toBe(200);
    process.env.MAWICA_HOLOWISH_PLAYBACK = "off";
    expect((await getMedia(null, m.id, "flat.mp4")).status).toBe(404);
    delete process.env.MAWICA_HOLOWISH_PLAYBACK;
    // Publishing closing later never breaks a card already sent (playback is a separate gate).
    delete process.env.MAWICA_HOLOWISH_PUBLISHING;
    expect((await getMedia(null, m.id, "flat.mp4")).status).toBe(200);
    process.env.MAWICA_HOLOWISH_PUBLISHING = "on";
    // HW4-B6: the card page data and the recipient experience reference only the same-origin delivery route, and expose no keys.
    const pc = await getPublishedCard(out.slug);
    expect(pc?.media).toMatchObject({ id: m.id, kind: "HOLO_VIDEO" });
    const info = await holoPlaybackInfo(m.id);
    expect(info).toMatchObject({ mediaId: m.id, holo: { width: 720, height: 1280 }, light: { width: 432, height: 768 }, flat: { width: 720, height: 1280 }, hasAudio: true });
    expect(JSON.stringify(info)).not.toMatch(/sha|key|attempt|\.mp4|[0-9a-f]{64}/i);
    const html = renderToStaticMarkup(createElement(HoloWishExperience, { card: { mediaId: m.id, slug: "ava-test", recipientName: "Ava", senderName: "Sam", message: "Hi there", greeting: "A HoloWish for you", premium: false, playback: { holo: info!.holo, light: info!.light, flat: info!.flat, durationMs: info!.durationMs, hasAudio: true } } }));
    expect(html).toContain(`/api/holowish/media/${m.id}/poster.webp`);     // poster first
    expect(html).toContain(`/api/holowish/media/${m.id}/flat.mp4`);        // no-JavaScript fallback (noscript)
    expect(html).not.toContain("holo.mp4");                                 // nothing hologram downloads before "Open your wish"
    expect(html).toContain("Open your wish");
    expect(html).toContain("Ava");
    expect(html).toContain("hologram-style video message from Sam");      // never presented as volumetric video
    expect(html).toContain("Hi there");                                     // the message is always in the document
    expect(html).toMatch(/preload="none"/);
    expect(html).not.toMatch(/blob\.core|holo-published|autoplay/);
    // Moderation removal: gone for everyone, the owner included.
    expect(await removeCard(out.slug, "test")).toBe(true);
    for (const v of [null, stranger, u]) expect((await getMedia(v, m.id, "flat.mp4")).status).toBe(404);

    // A scheduled (not yet delivered) card exposes nothing, even to its owner.
    const s = await mkUser();
    const sm = await readyMedia(s);
    const sc = await db.card.create({ data: { slug: `s${randomUUID().replace(/-/g, "").slice(0, 11)}`.replace(/[01ilo]/g, "a"), templateKey: "holowish-premium", recipientName: "x", senderName: "y", message: "z", ownerId: s.id, status: "SCHEDULED", musicTrackId: "none" } });
    await db.$transaction((tx) => attachMedia(tx, { mediaId: sm.id, ownerId: s.id, cardId: sc.id, templateKey: "holowish-premium" }));
    for (const v of [null, s]) expect((await getMedia(v, sm.id, "flat.mp4")).status).toBe(404);

    // Account deletion: the media row is gone (tombstoned for blob deletion), so nothing is served.
    const d = await mkUser();
    const dm = await readyMedia(d);
    await publish(d, "holowish-premium", dm.id);
    expect((await getMedia(null, dm.id, "flat.mp4")).status).toBe(200);
    await db.$transaction((tx) => removePersonalData(tx, d.id, new Date(), postgresMediaStore));
    expect((await getMedia(null, dm.id, "flat.mp4")).status).toBe(404);
    expect(await db.holoMediaTombstone.count({ where: { mediaId: dm.id } })).toBe(1);
  });

  it("a stored object that no longer matches its verified size is never served", async () => {
    const u = await mkUser();
    const m = await readyMedia(u);
    writeFileSync(path.join(storeRoot, "published", publishedKey(m.id, m.attemptId, "flat.mp4")), randomBytes(1234));
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await getMedia(u, m.id, "flat.mp4")).status).toBe(404);
    spy.mockRestore();
    rmSync(path.join(storeRoot, "published", publishedKey(m.id, m.attemptId, "poster.webp")));
    expect((await getMedia(u, m.id, "poster.webp")).status).toBe(404);
  });

  it("the owner-only status view reports meaningful stages and same-origin preview URLs, never storage keys", async () => {
    const u = await mkUser();
    const src = mp4(3000);
    const up = await seededUpload(u, { tier: "PREMIUM", byteSize: src.length }); // HW7: uploads need an entitlement; the upload path itself is covered in holowish-upload.test.ts
    expect((await uploadStatus(u, up.id)).stage).toBe("uploading");
    await putChunk(u, up.id, "0", async () => src, store);
    await completeUpload(u, up.id, store);
    expect((await uploadStatus(u, up.id)).stage).toBe("queued");
    const c = await claimNext("b5-stage", WORKER_POLICY, { mediaId: up.id });
    if (c?.kind !== "claimed") throw new Error("claim failed");
    expect((await uploadStatus(u, up.id)).stage).toBe("checking");
    await fencedSql(c.job.fence, (tx) => tx.$executeRaw`UPDATE "HoloProcessingJob" SET stage = 'NORMALISED', intermediate = '{"attemptId":"x"}'::jsonb, "stageCompletedAt" = now() WHERE "mediaId" = ${up.id}::uuid`);
    expect((await uploadStatus(u, up.id)).stage).toBe("creating");
    const m = await readyMedia(u);
    session.user = u;
    const res = await statusRoute(new Request(`${ORIGIN}/api/holowish/uploads/${m.id}`), { params: Promise.resolve({ id: m.id }) });
    const view = await res.json();
    expect(view).toMatchObject({ stage: "ready", status: "READY", durationMs: 5000, preview: { poster: `/api/holowish/media/${m.id}/poster.webp`, flat: `/api/holowish/media/${m.id}/flat.mp4`, holo: `/api/holowish/media/${m.id}/holo.mp4`, holoLight: `/api/holowish/media/${m.id}/holo-light.mp4`, width: 720, height: 1280 } });
    expect(JSON.stringify(view)).not.toContain(m.attemptId);
  });
});

describe("storage adapters: ranged reads", () => {
  it("filesystem: published area only, exact ranges, size mismatch refused", async () => {
    const u = await mkUser();
    const m = await readyMedia(u);
    const k = publishedKey(m.id, m.attemptId, "flat.mp4");
    const f = m.files["flat.mp4"];
    const s = await store.readRange("published", k, { start: 5, end: 14 }, { expectedSize: f.length });
    expect((await bytes(new Response(s))).equals(f.subarray(5, 15))).toBe(true);
    await expect(store.readRange("quarantine" as "published", k, { start: 0, end: 1 }, { expectedSize: f.length })).rejects.toMatchObject({ op: "area" });
    await expect(store.readRange("published", k, { start: 0, end: 1 }, { expectedSize: f.length + 1 })).rejects.toMatchObject({ status: 409 });
    await expect(store.readRange("published", k, { start: 0, end: f.length }, { expectedSize: f.length })).rejects.toMatchObject({ status: 416 });
    expect(await store.readRange("published", publishedKey(m.id, randomUUID(), "flat.mp4"), { start: 0, end: 1 }, { expectedSize: 2 })).toBeNull();
  });

  it("Azure (mocked REST): sends x-ms-range with the managed-identity token and checks Content-Range against the verified size", async () => {
    const calls: { url: string; headers: Record<string, string> }[] = [];
    let reply: () => Response = () => new Response("x");
    const fetchMock = (async (u: string | URL, init?: RequestInit) => {
      const url = String(u);
      if (url.startsWith("http://identity.local")) return Response.json({ access_token: "tok", expires_on: String(Math.floor(Date.now() / 1000) + 3600) });
      calls.push({ url, headers: Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>)) });
      return reply();
    }) as typeof fetch;
    const az = azureBlobHoloStore({ account: "mawicatestholo", identityEndpoint: "http://identity.local/token", identityHeader: "h", fetch: fetchMock });
    const k = publishedKey(randomUUID(), randomUUID(), "flat.mp4");
    reply = () => new Response("0123456789", { status: 206, headers: { "content-range": "bytes 10-19/100" } });
    const body = await az.readRange("published", k, { start: 10, end: 19 }, { expectedSize: 100 });
    expect(await new Response(body).text()).toBe("0123456789");
    expect(calls[0].url).toBe(`https://mawicatestholo.blob.core.windows.net/holo-published/${k}`);
    expect(calls[0].headers).toMatchObject({ Authorization: "Bearer tok", "x-ms-range": "bytes=10-19" });
    reply = () => new Response("x", { status: 206, headers: { "content-range": "bytes 10-19/101" } }); // a replaced blob
    await expect(az.readRange("published", k, { start: 10, end: 19 }, { expectedSize: 100 })).rejects.toMatchObject({ status: 409 });
    reply = () => new Response("x", { status: 200 }); // a proxy that ignored the range
    await expect(az.readRange("published", k, { start: 10, end: 19 }, { expectedSize: 100 })).rejects.toBeInstanceOf(HoloStorageError);
    reply = () => new Response(null, { status: 404 });
    expect(await az.readRange("published", k, { start: 0, end: 1 }, { expectedSize: 100 })).toBeNull();
    const n = calls.length;
    await expect(az.readRange("quarantine" as "published", k, { start: 0, end: 1 }, { expectedSize: 100 })).rejects.toMatchObject({ op: "area" });
    await expect(az.readRange("published", k, { start: 0, end: 100 }, { expectedSize: 100 })).rejects.toMatchObject({ status: 416 });
    expect(calls.length).toBe(n); // refused before any request
  });
});
