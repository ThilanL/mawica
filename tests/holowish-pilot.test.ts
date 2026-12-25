// HW8-C private production pilot: one account, no payment, isolated usage record, kill switch, restricted playback. Real test database and
// real route handlers (session mocked), production environment simulated through MAWICA_DEPLOY_ENV. No Azure, no Stripe, no network.
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import { db } from "@/lib/db";
import type { Prisma } from "@/generated/prisma/client";
import { HOLO_CONSENT } from "@/modules/holowish/consent";
import { holowishPilotAllowed, holowishProcessingOpen, holowishProcessingOwner, holowishPublishingOpen, holowishTesterAllowed, holowishUploadsOpen, holowishViewerAllowed } from "@/modules/holowish/flags";
import type { RenditionName } from "@/modules/holowish/manifest";
import { publishedKey, RENDITION_NAMES } from "@/modules/holowish/paths";
import { pilotAccount, pilotSwitchOpen } from "@/modules/holowish/pilot-config";
import { deletePilotCard, listPilotCards, PILOT_LIMITS, PilotClosedError, PilotLimitError, pilotSummary, publishPilotCard } from "@/modules/holowish/pilot";
import { filesystemHoloStore } from "@/modules/holowish/store-fs";
import { completeUpload, initiateUpload, putChunk, uploadStatus } from "@/modules/holowish/upload";
import { claimNext, finaliseRendered, WORKER_POLICY } from "@/modules/holowish/worker/jobs";
import { processNext } from "@/modules/holowish/worker/worker";
import { getPublicSharePreview } from "@/modules/share-preview/service";
import { grantAllowance } from "@/modules/wallet/complimentary";
import { ensureWallet, walletSummary } from "@/modules/wallet/wallet";
import { publishOwnedCard } from "@/modules/wallet/publish";
import { seededUpload } from "./helpers/holowish-fixtures";

type U = { id: string; email: string; emailVerified: boolean };
const session = vi.hoisted(() => ({ user: null as null | { id: string; email: string; emailVerified: boolean } }));
vi.mock("@/modules/auth/session", () => ({ getRequestUser: async () => session.user, getSessionUser: async () => session.user }));

import { POST as cardsPost } from "@/app/api/cards/route";
import { GET as sessionGet } from "@/app/api/account/session/route";
import { GET as walletGet } from "@/app/api/wallet/route";
import { DELETE as cardDelete } from "@/app/api/holowish/cards/[slug]/route";
import { HEAD as mediaHead } from "@/app/api/holowish/media/[id]/[rendition]/route";
import { POST as uploadPost } from "@/app/api/holowish/uploads/route";
import { PUT as chunkPut } from "@/app/api/holowish/uploads/[id]/chunks/[index]/route";
import { POST as completePost } from "@/app/api/holowish/uploads/[id]/complete/route";
import { DELETE as uploadDelete, GET as statusGet } from "@/app/api/holowish/uploads/[id]/route";
import { GET as qrGet } from "@/app/(card)/c/[slug]/qr.png/route";
import { proxy } from "@/proxy";

const ORIGIN = "http://localhost:3000";
const root = mkdtempSync(path.join(tmpdir(), "holo-pilot-test-"));
const store = filesystemHoloStore(root);
const users: string[] = [];
const key = () => randomUUID().replace(/-/g, "");
let ipN = 0;
const headers = (extra: Record<string, string> = {}) => ({ origin: ORIGIN, "content-type": "application/json", "x-forwarded-for": `203.0.113.${(++ipN % 240) + 1}`, ...extra });
const inDays = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);

async function mkUser(): Promise<U> {
  const id = randomUUID();
  const u = { id, email: `${id}@holo-pilot.example.test`, emailVerified: true };
  await db.user.create({ data: { id, name: "", email: u.email, emailVerified: true } });
  users.push(id);
  return u;
}
const pilotEnv = (u: { id: string; email: string }, extra: Record<string, string | undefined> = {}) => ({
  NODE_ENV: "production", MAWICA_DEPLOY_ENV: "production", NEXT_PUBLIC_SITE_URL: "https://www.mawica.com", MAWICA_HOLOWISH_UPLOADS: "on", MAWICA_HOLOWISH_PROCESSING: "on",
  MAWICA_HOLOWISH_PILOT: "on", MAWICA_HOLOWISH_PILOT_ACCOUNT: `${u.id}:${u.email}`, MAWICA_HOLOWISH_PILOT_UNTIL: inDays(30), ...extra,
});
const KEYS = ["MAWICA_DEPLOY_ENV", "MAWICA_HOLOWISH_UPLOADS", "MAWICA_HOLOWISH_PROCESSING", "MAWICA_HOLOWISH_PUBLISHING", "MAWICA_HOLOWISH_PLAYBACK", "MAWICA_HOLOWISH_PILOT", "MAWICA_HOLOWISH_PILOT_ACCOUNT", "MAWICA_HOLOWISH_PILOT_UNTIL", "MAWICA_HOLOWISH_PILOT_SHARING", "MAWICA_HOLOWISH_CAMERA_VIEW", "NEXT_PUBLIC_SITE_URL", "MAWICA_SHARE_PREVIEWS"];
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
function restoreEnv() { for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } }
/** Simulated production with the pilot open for `u` (NODE_ENV stays "test"; MAWICA_DEPLOY_ENV decides). */
function production(u: { id: string; email: string }, extra: Record<string, string | undefined> = {}) {
  for (const [k, v] of Object.entries(pilotEnv(u, extra))) if (k !== "NODE_ENV") { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
}

const initBody = (byteSize = 3000) => ({ tier: "PREMIUM", contentType: "video/mp4", byteSize, consent: { version: HOLO_CONSENT.version, accepted: true } });
const startUpload = (u: U | null, k = key()) => { session.user = u; return uploadPost(new Request(`${ORIGIN}/api/holowish/uploads`, { method: "POST", headers: headers({ "idempotency-key": k }), body: JSON.stringify(initBody()) })); };
const cardBody = (mediaId: string | undefined, templateKey = "holowish-premium") => ({ templateKey, recipientName: "Ava", senderName: "Sam", message: "Happy birthday", musicTrackId: "none", ...(mediaId ? { mediaId } : {}) });
const postCard = (u: U | null, body: unknown, k = key()) => { session.user = u; return cardsPost(new Request(`${ORIGIN}/api/cards`, { method: "POST", headers: headers({ "idempotency-key": k }), body: JSON.stringify(body) })); };
const watch = async (u: U | null, id: string, name = "holo.mp4") => { session.user = u; return (await mediaHead(new Request(`${ORIGIN}/api/holowish/media/${id}/${name}`, { method: "HEAD" }), { params: Promise.resolve({ id, rendition: name }) })).status; };
const openPage = async (u: U | null, slug: string) => { session.user = u; return (await proxy(new NextRequest(`${ORIGIN}/c/${slug}`))).status; };
const openQr = async (u: U | null, slug: string) => { session.user = u; return (await qrGet(new Request(`${ORIGIN}/c/${slug}/qr.png`), { params: Promise.resolve({ slug }) })).status; };

function mp4(size: number): Buffer {
  const b = randomBytes(size);
  Buffer.from([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]).copy(b, 0);
  return b;
}
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const fencedSql = (fence: bigint, q: (tx: Prisma.TransactionClient) => Promise<unknown>) =>
  db.$transaction(async (tx) => { await tx.$queryRaw`SELECT set_config('mawica.holo_fence', ${fence.toString()}, true)`; return q(tx); });

/** Drives an initiated upload to READY through the real fenced worker transactions, with synthetic rendition bytes. */
async function makeReady(u: U, mediaId: string, size = 3000) {
  await putChunk(u, mediaId, "0", async () => mp4(size), store);
  await completeUpload(u, mediaId, store);
  const c = await claimNext(`pilot-${mediaId.slice(0, 8)}`, WORKER_POLICY, { mediaId, ownerId: u.id });
  if (c?.kind !== "claimed") throw new Error("claim failed");
  await fencedSql(c.job.fence, (tx) => tx.$executeRaw`UPDATE "HoloProcessingJob" SET stage = 'NORMALISED', intermediate = '{"attemptId":"x"}'::jsonb, "stageCompletedAt" = now() WHERE "mediaId" = ${mediaId}::uuid`);
  const files: Record<RenditionName, Buffer> = { "holo.mp4": randomBytes(3000), "holo-light.mp4": randomBytes(900), "flat.mp4": randomBytes(2000), "poster.webp": randomBytes(500) };
  const k = (n: RenditionName) => publishedKey(mediaId, c.job.attemptId, n);
  for (const n of RENDITION_NAMES) await store.putObject("published", k(n), files[n], { contentType: n.endsWith(".webp") ? "image/webp" : "video/mp4", metadata: {} });
  const video = (n: RenditionName, layout: "stacked-colour-alpha" | "flat", w: number, h: number) => ({ key: k(n), bytes: files[n].length, sha256: sha(files[n]), width: w, height: h, fps: 30, durationMs: 5000, frames: 150, hasAudio: true, codec: "h264", layout });
  const renditions = {
    format: "mawica.holo.v1",
    holo: video("holo.mp4", "stacked-colour-alpha", 720, 2576), holoLight: video("holo-light.mp4", "stacked-colour-alpha", 432, 1552), flat: { ...video("flat.mp4", "flat", 720, 1280), background: "branded", backdrop: "mawica-midnight-v1" },
    poster: { key: k("poster.webp"), bytes: 500, sha256: sha(files["poster.webp"]), width: 720, height: 1280, contentType: "image/webp" },
    matte: { model: "modnet", modelSha256: "0".repeat(64), input: { width: 224, height: 384 }, stride: 1, flicker: 0.01, medianCoverage: 0.3, multiPersonFraction: 0 },
  };
  await finaliseRendered({ ...c.job, stage: "NORMALISED" }, { width: 720, height: 1280, byteSize: 3000, sha256: sha(files["holo.mp4"]), durationMs: 5000, renditions });
  return mediaId;
}
const seededReady = async (u: U) => makeReady(u, (await seededUpload(u, { tier: "PREMIUM", byteSize: 3000 })).id);
const publishDirect = (u: U, mediaId: string, k = key(), now?: Date) => publishPilotCard({ templateKey: "holowish-premium", recipientName: "Ava", senderName: "Sam", message: "Hi", mediaId }, u, { idempotencyKey: k, now });

/** Row count of every table: proves exactly which tables a pilot journey touches. */
async function tableCounts(): Promise<Record<string, number>> {
  const t = await db.$queryRaw<{ name: string }[]>`SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' AND table_name <> '_prisma_migrations' ORDER BY 1`;
  const out: Record<string, number> = {};
  for (const { name } of t) out[name] = Number((await db.$queryRawUnsafe<{ c: bigint }[]>(`SELECT COUNT(*) AS c FROM "${name}"`))[0].c);
  return out;
}

beforeEach(async () => { await db.rateLimit.deleteMany(); restoreEnv(); session.user = null; });
afterAll(async () => {
  restoreEnv();
  const ids = (await db.cardMedia.findMany({ where: { ownerId: { in: users } }, select: { id: true } })).map((m) => m.id);
  await db.card.deleteMany({ where: { ownerId: { in: users } } });
  await db.user.deleteMany({ where: { id: { in: users } } });
  await db.holoMediaTombstone.deleteMany({ where: { mediaId: { in: ids } } });
  await db.auditLog.deleteMany({ where: { action: { startsWith: "holowish." } } });
  await db.rateLimit.deleteMany();
  await db.$disconnect();
  rmSync(root, { recursive: true, force: true });
});

describe("pilot configuration fails closed", () => {
  const u = { id: "11111111-2222-4333-8444-555555555555", email: "pilot@holo-pilot.example.test", emailVerified: true };
  const env = pilotEnv(u);
  it("opens uploads and processing for the exact configuration only", () => {
    expect([holowishUploadsOpen(env), holowishProcessingOpen(env), holowishPilotAllowed(u, env), holowishTesterAllowed(u, env)]).toEqual([true, true, true, true]);
    expect(holowishProcessingOwner(env)).toBe(u.id);
    expect(holowishPublishingOpen({ ...env, MAWICA_HOLOWISH_PUBLISHING: "on" })).toBe(false); // the ordinary wallet path stays closed in production
  });
  it.each([
    ["no switch", { MAWICA_HOLOWISH_PILOT: undefined }], ["switch off", { MAWICA_HOLOWISH_PILOT: "off" }], ["switch misspelt", { MAWICA_HOLOWISH_PILOT: "ON" }], ["switch 1", { MAWICA_HOLOWISH_PILOT: "1" }],
    ["no account", { MAWICA_HOLOWISH_PILOT_ACCOUNT: undefined }], ["empty account", { MAWICA_HOLOWISH_PILOT_ACCOUNT: "" }], ["email only", { MAWICA_HOLOWISH_PILOT_ACCOUNT: u.email }], ["id only", { MAWICA_HOLOWISH_PILOT_ACCOUNT: u.id }],
    ["two accounts", { MAWICA_HOLOWISH_PILOT_ACCOUNT: `${u.id}:${u.email},${u.id}:other@example.test` }], ["wildcard", { MAWICA_HOLOWISH_PILOT_ACCOUNT: `${u.id}:*` }], ["bad id", { MAWICA_HOLOWISH_PILOT_ACCOUNT: `1:${u.email}` }],
    ["no end date", { MAWICA_HOLOWISH_PILOT_UNTIL: undefined }], ["ended", { MAWICA_HOLOWISH_PILOT_UNTIL: inDays(-1) }], ["too far ahead", { MAWICA_HOLOWISH_PILOT_UNTIL: inDays(120) }], ["not a date", { MAWICA_HOLOWISH_PILOT_UNTIL: "2027-02-31" }], ["text", { MAWICA_HOLOWISH_PILOT_UNTIL: "forever" }],
    ["wrong site", { NEXT_PUBLIC_SITE_URL: "https://staging.mawica.com" }],
  ])("%s: closed for everyone", (_n, change) => {
    const e = { ...env, ...change };
    expect([pilotSwitchOpen(e), holowishUploadsOpen(e), holowishProcessingOpen(e), holowishPilotAllowed(u, e), holowishTesterAllowed(u, e)]).toEqual([false, false, false, false, false]);
  });
  it("the upload and processing switches still apply on top", () => {
    expect(holowishUploadsOpen({ ...env, MAWICA_HOLOWISH_UPLOADS: "off" })).toBe(false);
    expect(holowishProcessingOpen({ ...env, MAWICA_HOLOWISH_PROCESSING: undefined })).toBe(false);
  });
  it("needs the verified email AND the user id", () => {
    const other = "99999999-2222-4333-8444-555555555555";
    for (const v of [null, { ...u, emailVerified: false }, { ...u, id: other }, { ...u, email: "someone@holo-pilot.example.test" }, { email: u.email, emailVerified: true }]) expect(holowishPilotAllowed(v, env)).toBe(false);
    expect(holowishPilotAllowed({ ...u, email: u.email.toUpperCase() }, env)).toBe(true);
  });
  it("never opens anything on staging or locally, and other environments' processing is unrestricted", () => {
    expect(holowishPilotAllowed(u, { ...env, MAWICA_DEPLOY_ENV: "staging" })).toBe(false);
    expect(holowishPilotAllowed(u, { ...env, MAWICA_DEPLOY_ENV: undefined, NODE_ENV: "development" })).toBe(false);
    expect(holowishProcessingOwner({ MAWICA_DEPLOY_ENV: "staging" })).toBeNull();
    expect(holowishProcessingOwner({ ...env, MAWICA_HOLOWISH_PILOT_ACCOUNT: "bad" })).toBe("00000000-0000-0000-0000-000000000000");
  });
  it("a playback viewer is the pilot account, or anyone once sharing is on and the card is the pilot's", () => {
    const stranger = { id: randomUUID(), email: "s@example.test", emailVerified: true };
    expect([holowishViewerAllowed(u, u.id, env), holowishViewerAllowed(stranger, u.id, env), holowishViewerAllowed(null, u.id, env)]).toEqual([true, false, false]);
    const sharing = { ...env, MAWICA_HOLOWISH_PILOT_SHARING: "on" };
    expect([holowishViewerAllowed(null, u.id, sharing), holowishViewerAllowed(null, stranger.id, sharing), holowishViewerAllowed(null, null, sharing)]).toEqual([true, false, false]);
    expect(holowishViewerAllowed(null, u.id, { ...env, MAWICA_HOLOWISH_PILOT_SHARING: "yes" })).toBe(false);
    expect(holowishViewerAllowed(null, null, { ...sharing, MAWICA_HOLOWISH_PILOT_ACCOUNT: undefined })).toBe(false);
    expect(holowishViewerAllowed(u, u.id, { ...env, MAWICA_HOLOWISH_PLAYBACK: "off" })).toBe(false);
    expect(holowishViewerAllowed(null, u.id, { MAWICA_DEPLOY_ENV: "staging" })).toBe(true); // unchanged outside production
    expect(pilotAccount({})).toBeNull();
  });
});

describe("the pilot account's journey", () => {
  it("uploads and publishes without touching any wallet, credit, pass or billing table", async () => {
    const u = await mkUser();
    await db.$transaction((tx) => ensureWallet(tx, u, new Date())); // an ordinary account: monthly cards and the welcome gift
    const walletBefore = JSON.stringify(await walletSummary(u));
    const before = await tableCounts();
    production(u);

    const started = await startUpload(u);
    expect(started.status).toBe(201);
    const { id } = await started.json();
    await makeReady(u, id);
    expect((await uploadStatus(u, id)).stage).toBe("ready");
    const k = key();
    const res = await postCard(u, cardBody(id), k);
    expect(res.status).toBe(201);
    const { slug } = await res.json();
    const again = await postCard(u, cardBody(id), k);
    expect([again.status, (await again.json()).slug]).toEqual([200, slug]);
    expect((await postCard(u, { ...cardBody(id), message: "Different" }, k)).status).toBe(422);
    expect((await postCard(u, cardBody(id))).status).toBe(409); // the same video cannot be published twice

    const after = await tableCounts();
    const changed = Object.keys(after).filter((t) => after[t] !== before[t]).sort();
    expect(changed).toEqual(["AuditLog", "Card", "CardMedia", "HoloPilotUse", "HoloProcessingJob", "HoloUploadChunk", "RateLimit"].filter((t) => after[t] !== before[t]));
    expect(after.Card).toBe(before.Card + 1);
    expect(after.HoloPilotUse).toBe(before.HoloPilotUse + 2);
    expect(JSON.stringify(await walletSummary(u))).toBe(walletBefore);
    const row = await db.card.findUniqueOrThrow({ where: { slug }, select: { ownerId: true, tier: true, status: true, media: { select: { id: true, consentVersion: true } } } });
    expect(row).toMatchObject({ ownerId: u.id, tier: "PREMIUM", status: "PUBLISHED", media: { id, consentVersion: HOLO_CONSENT.version } });
    expect(await db.auditLog.count({ where: { actorId: u.id, action: { in: ["holowish.upload_initiated", "holowish.pilot_card_published"] } } })).toBe(2);
    expect(await pilotSummary(u.id)).toEqual({ cardsRemaining: PILOT_LIMITS.cardsTotal - 1, cardsRemainingToday: PILOT_LIMITS.cardsPerDay - 1, uploadsRemaining: PILOT_LIMITS.uploadsTotal - 1 });
    expect((await listPilotCards(u)).map((c) => c.slug)).toEqual([slug]);
  });

  it("consent is still required, and the usage record is append-only", async () => {
    const u = await mkUser();
    production(u);
    session.user = u;
    const r = await uploadPost(new Request(`${ORIGIN}/api/holowish/uploads`, { method: "POST", headers: headers({ "idempotency-key": key() }), body: JSON.stringify({ ...initBody(), consent: { version: HOLO_CONSENT.version, accepted: false } }) }));
    expect([r.status, (await r.json()).code]).toEqual([400, "CONSENT_REQUIRED"]);
    await startUpload(u);
    await expect(db.holoPilotUse.updateMany({ where: { userId: u.id }, data: { requestHash: "x" } })).rejects.toThrow();
  });

  it("enforces daily, total and upload limits, also when requests race", async () => {
    const u = await mkUser();
    production(u);
    const use = (kind: "CARD" | "UPLOAD", n: number, at: Date) => db.holoPilotUse.createMany({ data: Array.from({ length: n }, () => ({ userId: u.id, kind, mediaId: randomUUID(), cardId: kind === "CARD" ? randomUUID() : null, requestKey: key(), requestHash: "h", createdAt: at })) });
    await use("CARD", PILOT_LIMITS.cardsPerDay - 1, new Date());
    const [a, b] = [await seededReady(u), await seededReady(u)];
    const raced = await Promise.allSettled([publishDirect(u, a), publishDirect(u, b)]);
    expect(raced.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect((raced.find((r) => r.status === "rejected") as PromiseRejectedResult).reason).toBeInstanceOf(PilotLimitError);
    const left = raced[0].status === "rejected" ? a : b;
    const refused = await postCard(u, cardBody(left));
    expect([refused.status, (await refused.json()).code]).toEqual([429, "HOLOWISH_PILOT_LIMIT"]);
    expect((await db.cardMedia.findUniqueOrThrow({ where: { id: left } })).cardId).toBeNull(); // nothing consumed
    await use("CARD", PILOT_LIMITS.cardsTotal - PILOT_LIMITS.cardsPerDay, new Date(Date.now() - 5 * 86_400_000));
    await expect(publishDirect(u, left, key(), new Date(Date.now() + 86_400_000))).rejects.toBeInstanceOf(PilotLimitError); // tomorrow: the total still applies
    await use("UPLOAD", PILOT_LIMITS.uploadsTotal, new Date());
    await db.cardMedia.deleteMany({ where: { ownerId: u.id, cardId: null } });
    const up = await startUpload(u);
    expect([up.status, (await up.json()).code]).toEqual([429, "PILOT_LIMIT"]);
    expect(await db.cardMedia.count({ where: { ownerId: u.id, cardId: null } })).toBe(0);
  });

  it("cannot use another account's video or the retired Standard template", async () => {
    const [u, other] = [await mkUser(), await mkUser()];
    production(u);
    const foreign = await seededReady(other);
    expect((await postCard(u, cardBody(foreign))).status).toBeGreaterThanOrEqual(400);
    expect((await db.cardMedia.findUniqueOrThrow({ where: { id: foreign } })).cardId).toBeNull();
    const std = await postCard(u, cardBody(await seededReady(u), "holowish"));
    expect([std.status, (await std.json()).code]).toEqual([400, "GATED"]);
    expect((await postCard(u, cardBody(undefined))).status).toBe(400);
    expect(await db.card.count({ where: { ownerId: u.id } })).toBe(0);
  });
});

describe("every other account is denied", () => {
  it("direct API requests: upload, chunk, completion, publishing and hints", async () => {
    const [pilot, other] = [await mkUser(), await mkUser()];
    const media = await seededUpload(other, { tier: "PREMIUM", byteSize: 3000 });
    production(pilot);
    for (const who of [other, null, { ...pilot, emailVerified: false }, { ...pilot, id: other.id }, { ...other, email: pilot.email }, { ...pilot, email: other.email }]) {
      expect((await startUpload(who)).status).toBe(404);
      const p = { id: media.id, index: "0" };
      expect((await chunkPut(new Request(`${ORIGIN}/x`, { method: "PUT", headers: headers({ "content-type": "application/octet-stream" }), body: "x" }), { params: Promise.resolve(p) })).status).toBe(404);
      expect((await completePost(new Request(`${ORIGIN}/x`, { method: "POST", headers: headers() }), { params: Promise.resolve({ id: media.id }) })).status).toBe(404);
      const c = await postCard(who, cardBody(media.id));
      expect(c.status).toBe(who ? 400 : 401);
      if (who) expect((await c.json()).code).toBe("GATED");
    }
    session.user = other;
    const cookie = { cookie: "mawica.session_token=x" };
    expect(await (await sessionGet(new Request(`${ORIGIN}/api/account/session`, { headers: cookie }))).json()).not.toHaveProperty("holowishPilot");
    expect(await (await walletGet(new Request(`${ORIGIN}/api/wallet`))).json()).not.toHaveProperty("holowishPilot");
    session.user = pilot;
    expect(await (await sessionGet(new Request(`${ORIGIN}/api/account/session`, { headers: cookie }))).json()).toMatchObject({ holowishPilot: true });
    expect((await (await walletGet(new Request(`${ORIGIN}/api/wallet`))).json()).holowishPilot).toEqual({ cardsRemaining: 20, cardsRemainingToday: 5, uploadsRemaining: 40 });
    await expect(publishDirect(other, media.id)).rejects.toBeInstanceOf(PilotClosedError); // the service refuses too, not only the route
  });

  it("a pilot card also uses the account's complimentary allowance, once per card; the pilot limits stay, and an empty allowance changes nothing", async () => {
    const u = await mkUser();
    production(u);
    await db.$transaction((tx) => ensureWallet(tx, u, new Date()));
    await db.$transaction((tx) => grantAllowance(tx, { userId: u.id, monthlyCards: 1, includesHoloWish: true, reason: "owner allowance", operator: "ops-vitest", now: new Date() }));
    const before = await walletSummary(u), k = key(), media = await seededReady(u);
    const first = await publishDirect(u, media, k);
    expect(await publishDirect(u, media, k)).toEqual({ slug: first.slug, replay: true });
    const after = await walletSummary(u);
    expect(after.complimentary).toMatchObject({ used: 1, remaining: 0 });
    expect({ ...after, complimentary: null, holowishEligible: null }).toEqual({ ...before, complimentary: null, holowishEligible: null });
    await publishDirect(u, await seededReady(u)); // allowance used up: the pilot's own rules, as before
    expect((await walletSummary(u)).complimentary).toMatchObject({ used: 1 });
    expect((await pilotSummary(u.id)).cardsRemaining).toBe(PILOT_LIMITS.cardsTotal - 2);
  });
  it("the pilot grants no administrator or billing right: the code derives nothing else from it", async () => {
    const { execSync } = await import("node:child_process");
    const files = execSync("grep -rlE 'pilot-config|holowishPilotAllowed|isPilotAccount' src", { encoding: "utf8" }).trim().split("\n");
    expect(files.filter((f) => /admin|billing|wallet\/|modules\/ops|lib\/auth/.test(f) && f !== "src/app/api/wallet/route.ts")).toEqual([]);
  });

  it("ordinary cards behave as before in production, for the pilot account and others", async () => {
    const [pilot, other] = [await mkUser(), await mkUser()];
    production(pilot);
    for (const u of [pilot, other]) {
      const before = (await walletSummary(u)).sends.remaining;
      const r = await postCard(u, { ...cardBody(undefined, "birthday"), templateKey: "christmas-globe" });
      const ok = r.status === 201 ? r : await postCard(u, cardBody(undefined, (await import("@/modules/templates/registry")).TEMPLATE_KEYS[0]));
      expect(ok.status).toBe(201);
      const { slug } = await ok.json();
      expect((await walletSummary(u)).sends.remaining).toBe(before - 1);
      expect([await openPage(null, slug), await openQr(null, slug)]).toEqual([200, 200]);
    }
    expect(await db.holoPilotUse.count({ where: { userId: { in: [pilot.id, other.id] } } })).toBe(0);
    // Even the ordinary service path refuses HoloWish in production, pilot or not.
    await expect(publishOwnedCard(cardBody(randomUUID()) as Parameters<typeof publishOwnedCard>[0], pilot, { idempotencyKey: key() })).rejects.toThrow();
  });
});

describe("playback, kill switch and deletion", () => {
  it("only the pilot account can open the card, its files, its QR code and its preview; sharing is a separate switch", async () => {
    const [u, other] = [await mkUser(), await mkUser()];
    production(u, { MAWICA_SHARE_PREVIEWS: "1" });
    const id = await seededReady(u);
    expect([await watch(u, id), await watch(other, id), await watch(null, id)]).toEqual([200, 404, 404]); // unpublished: owner only
    const { slug } = await publishDirect(u, id);
    await db.$executeRaw`INSERT INTO "CardSharePreview" ("cardId", mode, "showSender", "consentVersion", "consentAt", "updatedAt") SELECT id, 'PERSONALISED', true, 'v', now(), now() FROM "Card" WHERE slug = ${slug}`;
    for (const who of [other, null]) {
      for (const n of RENDITION_NAMES) expect(await watch(who, id, n)).toBe(404);
      expect([await openPage(who, slug), await openQr(who, slug)]).toEqual([404, 404]);
    }
    expect([await openPage(u, slug), await openQr(u, slug), await watch(u, id)]).toEqual([200, 200, 200]);
    expect(await getPublicSharePreview(slug)).toBeNull();
    process.env.MAWICA_HOLOWISH_PILOT_SHARING = "on";
    expect([await openPage(null, slug), await openQr(other, slug), await watch(null, id)]).toEqual([200, 200, 200]);
    expect(await getPublicSharePreview(slug)).toBeNull(); // HoloWish links always show the generic preview, so no names leak
  });

  it("HW9 sharing on: signed-out recipients watch the pilot's published cards and nothing else changes for anyone", async () => {
    const [u, other] = [await mkUser(), await mkUser()];
    production(u, { MAWICA_HOLOWISH_PILOT_SHARING: "on" });
    const [id, unpublished] = [await seededReady(u), await seededReady(u)];
    const { slug } = await publishDirect(u, id);
    // Watching: the page, its QR code and every file, from private storage through our own route, never cached.
    expect([await openPage(null, slug), await openQr(null, slug)]).toEqual([200, 200]);
    for (const n of RENDITION_NAMES) expect(await watch(null, id, n)).toBe(200);
    session.user = null;
    const head = await mediaHead(new Request(`${ORIGIN}/api/holowish/media/${id}/holo.mp4`, { method: "HEAD" }), { params: Promise.resolve({ id, rendition: "holo.mp4" }) });
    expect([head.headers.get("cache-control"), head.headers.get("location"), head.headers.get("cross-origin-resource-policy")]).toEqual(["private, no-store", null, "same-origin"]);
    // Creating stays with the pilot account.
    for (const who of [other, null]) {
      expect((await startUpload(who)).status).toBe(404);
      expect([400, 401]).toContain((await postCard(who, cardBody(unpublished))).status);
    }
    // Unpublished videos stay private, and so does another account's card.
    expect([await watch(null, unpublished), await watch(other, unpublished), await watch(u, unpublished)]).toEqual([404, 404, 200]);
    await db.card.update({ where: { slug }, data: { ownerId: other.id } });
    expect([await openPage(null, slug), await openQr(null, slug)]).toEqual([404, 404]);
    await db.card.update({ where: { slug }, data: { ownerId: u.id } });
    // The pilot closing (kill switch, end date) does not break links people already have; sharing off, or deleting the card, does, at once.
    process.env.MAWICA_HOLOWISH_PILOT = "off"; expect([await openPage(null, slug), await watch(null, id)]).toEqual([200, 200]);
    process.env.MAWICA_HOLOWISH_PILOT_SHARING = "off"; expect([await openPage(null, slug), await watch(null, id)]).toEqual([404, 404]);
    process.env.MAWICA_HOLOWISH_PILOT_SHARING = "on"; expect(await deletePilotCard(u, slug)).toBe(true);
    expect([await openPage(null, slug), await openQr(null, slug), await watch(null, id)]).toEqual([404, 404, 404]);
  });

  it("HW9 camera view: the camera is allowed only on a HoloWish card page the visitor may open, and only while switched on", async () => {
    const u = await mkUser();
    production(u, { MAWICA_HOLOWISH_PILOT_SHARING: "on" });
    const { slug } = await publishDirect(u, await seededReady(u));
    const { TEMPLATE_KEYS } = await import("@/modules/templates/registry");
    const plain = (await (await postCard(u, cardBody(undefined, TEMPLATE_KEYS[0]))).json()).slug as string;
    const policy = async (path: string) => { session.user = null; return (await proxy(new NextRequest(`${ORIGIN}${path}`))).headers.get("permissions-policy"); };
    expect(await policy(`/c/${slug}`)).toBeNull(); // off: next.config's camera=() stands
    process.env.MAWICA_HOLOWISH_CAMERA_VIEW = "on";
    expect(await policy(`/c/${slug}`)).toContain("camera=(self)");
    expect([await policy(`/c/${plain}`), await policy("/create"), await policy("/"), await policy(`/c/${slug}/qr.png`)]).toEqual([null, null, null, null]);
    process.env.MAWICA_HOLOWISH_PILOT_SHARING = "off";
    expect(await policy(`/c/${slug}`)).toBeNull(); // hidden from this visitor: the plain 404
  });

  it("the kill switch closes upload, publishing and processing at once; status, deletion, playback and ordinary cards keep working", async () => {
    const u = await mkUser();
    production(u);
    const [live, waiting] = [await seededReady(u), await seededReady(u)];
    const { slug } = await publishDirect(u, live);
    const up = await seededUpload(u, { tier: "PREMIUM", byteSize: 3000 });
    process.env.MAWICA_HOLOWISH_PILOT = "off";
    expect((await startUpload(u)).status).toBe(404);
    expect((await completePost(new Request(`${ORIGIN}/x`, { method: "POST", headers: headers() }), { params: Promise.resolve({ id: up.id }) })).status).toBe(404);
    expect((await postCard(u, cardBody(waiting))).status).toBe(400);
    expect(await processNext({ store, tools: {} as never })).toBeNull();
    const p = { params: Promise.resolve({ id: up.id }) };
    expect((await statusGet(new Request(`${ORIGIN}/x`, { headers: headers() }), p)).status).toBe(200);
    expect((await uploadDelete(new Request(`${ORIGIN}/x`, { method: "DELETE", headers: headers() }), p)).status).toBe(204);
    expect([await openPage(u, slug), await watch(u, live)]).toEqual([200, 200]);
    const { TEMPLATE_KEYS } = await import("@/modules/templates/registry");
    expect((await postCard(u, cardBody(undefined, TEMPLATE_KEYS[0]))).status).toBe(201);
  });

  it("deleting a card closes it, queues its files for removal and never restores the allowance", async () => {
    const [u, other] = [await mkUser(), await mkUser()];
    production(u);
    const id = await seededReady(u);
    const { slug } = await publishDirect(u, id);
    const del = (who: U | null, h = headers()) => { session.user = who; return cardDelete(new Request(`${ORIGIN}/x`, { method: "DELETE", headers: h }), { params: Promise.resolve({ slug }) }); };
    expect((await del(other)).status).toBe(404);
    expect((await del(null)).status).toBe(401);
    expect((await del(u, { ...headers(), origin: "https://evil.example" })).status).toBe(403);
    expect(await deletePilotCard(other, slug)).toBe(false);
    process.env.MAWICA_HOLOWISH_PILOT = "off"; // still possible after the kill switch
    expect((await del(u)).status).toBe(204);
    expect((await del(u)).status).toBe(404);
    expect([await openPage(u, slug), await watch(u, id)]).toEqual([404, 404]);
    expect(await db.cardMedia.findUnique({ where: { id } })).toBeNull();
    expect((await db.holoMediaTombstone.findUniqueOrThrow({ where: { mediaId: id } })).reason).toBe("owner_deleted");
    expect((await pilotSummary(u.id)).cardsRemaining).toBe(PILOT_LIMITS.cardsTotal - 1);
  });

  it("the worker claims only the pilot account's jobs", async () => {
    const [u, other] = [await mkUser(), await mkUser()];
    production(u);
    const queue = async (who: U) => { const m = await seededUpload(who, { tier: "PREMIUM", byteSize: 3000 }); await putChunk(who, m.id, "0", async () => mp4(3000), store); await completeUpload(who, m.id, store); return m.id; };
    const [mine, theirs] = [await queue(u), await queue(other)];
    expect(await claimNext("pilot-w1", WORKER_POLICY, { mediaId: theirs, ownerId: holowishProcessingOwner() })).toBeNull();
    expect((await claimNext("pilot-w2", WORKER_POLICY, { mediaId: mine, ownerId: holowishProcessingOwner() }))?.kind).toBe("claimed");
  });

  it("a pilot upload without the server's pilot decision still needs a paid entitlement", async () => {
    const u = await mkUser();
    production(u);
    await expect(initiateUpload(u, initBody(), { idempotencyKey: key(), ip: "203.0.113.9" })).rejects.toMatchObject({ code: "ENTITLEMENT_REQUIRED" });
  });
});
