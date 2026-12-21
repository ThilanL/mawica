// HW4-B4: render stage (AI matting + hologram renditions) end to end against the real test database, real FFmpeg, the pinned ONNX models
// and the filesystem store. No Azure, no network.
//
// Requirements (otherwise the media suites skip with the reason printed, as the HW4-B3 suite does without FFmpeg):
//   * FFmpeg/FFprobe (configuredTools);
//   * the pinned weights in storage/holowish-models (scripts/holowish-fetch-models.mts verifies them);
//   * the licensed QA clips in storage/holowish-testclips (Pexels licence, local only, never committed).
// The READY-guard tests at the bottom need neither models nor clips.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import sharp from "sharp";
import { db } from "@/lib/db";
import { entitleWithPass, legacyStandardUpload } from "./helpers/holowish-fixtures";
import { HOLO_CONSENT } from "@/modules/holowish/consent";
import { HOLO_LIMITS } from "@/modules/holowish/limits";
import { HoloStorageError } from "@/modules/holowish/errors";
import { holowishPublishingOpen } from "@/modules/holowish/flags";
import { filesystemHoloStore } from "@/modules/holowish/store-fs";
import type { HoloStore } from "@/modules/holowish/store";
import { attemptPrefix, publishedKey } from "@/modules/holowish/paths";
import { cancelUpload, completeUpload, initiateUpload, putChunk, uploadStatus } from "@/modules/holowish/upload";
import { reconcileOrphanBlobs, sweepHoloTombstones, HOLO_SECOND_PASS_DELAY_MS } from "@/modules/holowish/cleanup";
import { removePersonalData } from "@/modules/account/deletion";
import { postgresMediaStore } from "@/modules/media/store";
import { attachMedia } from "@/modules/media/service";
import { MediaError } from "@/modules/media/validate";
import { MEDIA_TEMPLATE_KEYS } from "@/modules/templates/registry";
import { claimNext, WORKER_POLICY, type WorkerPolicy } from "@/modules/holowish/worker/jobs";
import { processNext, type WorkerContext } from "@/modules/holowish/worker/worker";
import { configuredTools } from "@/modules/holowish/worker/tools";
import { HOLO_MODELS } from "@/modules/holowish/worker/models";
import { countFrames } from "@/modules/holowish/worker/render";
import { probeFile } from "@/modules/holowish/worker/probe";
import type { Renditions } from "@/modules/holowish/worker/render";

vi.mock("@/modules/auth/session", () => ({ getRequestUser: async () => null, getSessionUser: async () => null }));

const tools = configuredTools({});
const haveFfmpeg = existsSync(tools.ffmpeg) && existsSync(tools.ffprobe);
const MODELS = path.join(process.cwd(), "storage/holowish-models");
const CLIPS = path.join(process.cwd(), "storage/holowish-testclips");
const haveModels = Object.values(HOLO_MODELS).filter((m) => m.role === "production").every((m) => existsSync(path.join(MODELS, m.file)));
const haveClips = ["02-waving.mp4", "04-street-dance-group.mp4", "09-no-person-forest.mp4"].every((f) => existsSync(path.join(CLIPS, f)));
const media = haveFfmpeg && haveModels && haveClips;
if (!media) console.warn(`[holowish-render] media suites skipped: ffmpeg=${haveFfmpeg} models=${haveModels} clips=${haveClips}`);

const root = mkdtempSync(path.join(tmpdir(), "holo-render-test-"));
const fx = path.join(root, "fx"), scratch = path.join(root, "scratch");
const store: HoloStore = filesystemHoloStore(path.join(root, "store"));
const ON = { MAWICA_HOLOWISH_PROCESSING: "on" };
const FAST: WorkerPolicy = { ...WORKER_POLICY, backoffMs: [0, 0, 0], heartbeatMs: 10_000 };
const users: string[] = [];
let ipN = 0;
const ip = () => `198.19.${Math.floor(++ipN / 200)}.${(ipN % 200) + 1}`;
const F: Record<string, string> = {};

async function mkUser() {
  const id = randomUUID();
  await db.user.create({ data: { id, name: "", email: `${id}@holo-render.example.test`, emailVerified: true } });
  users.push(id);
  return { id };
}
async function quarantined(bytes: Buffer, o: { tier?: "STANDARD" | "PREMIUM" } = {}) {
  const u = await mkUser();
  // HW7: Standard media can no longer be created by an upload; it is seeded as legacy (pre-HW7) media. Premium uploads need a paid entitlement.
  const m = (o.tier ?? "STANDARD") === "STANDARD"
    ? await legacyStandardUpload(u, { byteSize: bytes.length, contentType: "video/mp4" })
    : (await entitleWithPass(u), await initiateUpload(u, { tier: "PREMIUM", contentType: "video/mp4", byteSize: bytes.length, consent: { version: HOLO_CONSENT.version, accepted: true } }, { idempotencyKey: randomUUID().replace(/-/g, ""), ip: ip() }));
  const C = HOLO_LIMITS.chunkBytes;
  for (let i = 0; i * C < bytes.length; i++) await putChunk(u, m.id, String(i), async () => bytes.subarray(i * C, Math.min(bytes.length, (i + 1) * C)), store);
  await completeUpload(u, m.id, store);
  return { user: u, id: m.id };
}
const ctx = (mediaId: string, o: Partial<WorkerContext> = {}): WorkerContext => ({
  store, tools, env: ON, mediaId, tmpRoot: scratch, policy: FAST, workerId: `r-${randomUUID().slice(0, 8)}`, modelsDir: MODELS, ...o,
});
const row = (id: string) => db.cardMedia.findUnique({ where: { id }, include: { holoJob: true } });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Upload + normalise (stage NORMALISED, media PROCESSING). */
async function normalised(file: string, o: { tier?: "STANDARD" | "PREMIUM" } = {}) {
  const q = await quarantined(readFileSync(file), o);
  const r = await processNext(ctx(q.id, { modelsDir: undefined }));
  expect(r?.outcome).toBe("normalised");
  return q;
}
function faulty(fail: Partial<Record<keyof HoloStore, number>>): HoloStore {
  const left = { ...fail };
  const g = (k: keyof HoloStore) => { if ((left[k] ?? 0) > 0) { left[k]!--; throw new HoloStorageError(String(k), 503); } };
  return {
    kind: "test",
    putBlock: async (...a) => { g("putBlock"); return store.putBlock(...a); },
    readRange: async (...a) => { g("readRange"); return store.readRange(...a); },
    commitBlocks: async (...a) => { g("commitBlocks"); return store.commitBlocks(...a); },
    putObject: async (...a) => { g("putObject"); return store.putObject(...a); },
    head: async (...a) => { g("head"); return store.head(...a); },
    download: async (...a) => { g("download"); return store.download(...a); },
    list: async (...a) => { g("list"); return store.list(...a); },
    deletePrefix: async (...a) => { g("deletePrefix"); return store.deletePrefix(...a); },
  };
}
const fencedSql = (fence: bigint, q: (tx: Parameters<Parameters<typeof db.$transaction>[0]>[0]) => Promise<unknown>) =>
  db.$transaction(async (tx) => { await tx.$queryRaw`SELECT set_config('mawica.holo_fence', ${fence.toString()}, true)`; return q(tx); });
const refused = (p: Promise<unknown>) => p.then(() => "OK", (e: Error & { meta?: unknown }) => (/23001|23514|restrict_violation/.test(`${e.message} ${JSON.stringify(e.meta ?? {})}`) ? "REFUSED" : `OTHER:${e.message.slice(0, 160)}`));

beforeAll(() => {
  mkdirSync(fx, { recursive: true }); mkdirSync(scratch, { recursive: true });
  if (!haveFfmpeg) return;
  const ff = (args: string[]) => execFileSync(tools.ffmpeg, ["-v", "error", "-y", ...args]);
  F.tiny = path.join(fx, "tiny.mp4");
  ff(["-f", "lavfi", "-i", "testsrc2=size=480x854:rate=30", "-t", "2", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", F.tiny]);
  if (!media) return;
  // QA clips (no audio on the originals): add a 440 Hz tone so audio passthrough and sync are exercised.
  F.waving = path.join(fx, "waving.mp4");
  ff(["-i", path.join(CLIPS, "02-waving.mp4"), "-f", "lavfi", "-i", "sine=f=440:sample_rate=48000", "-t", "4.8", "-map", "0:v", "-map", "1:a", "-c:v", "copy", "-c:a", "aac", "-shortest", F.waving]);
  F.group = path.join(fx, "group.mp4");
  ff(["-i", path.join(CLIPS, "04-street-dance-group.mp4"), "-t", "4", "-an", "-vf", "scale=1280:720", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", F.group]);
  F.forest = path.join(fx, "forest.mp4");
  ff(["-i", path.join(CLIPS, "09-no-person-forest.mp4"), "-t", "4", "-an", "-vf", "scale=1280:720", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", F.forest]);
}, 120_000);
beforeEach(async () => { await db.rateLimit.deleteMany(); });
afterAll(async () => {
  const ids = (await db.cardMedia.findMany({ where: { ownerId: { in: users } }, select: { id: true } })).map((m) => m.id);
  await db.card.deleteMany({ where: { ownerId: { in: users } } });
  await db.user.deleteMany({ where: { id: { in: users } } });
  await db.holoMediaTombstone.deleteMany({ where: { mediaId: { in: ids } } });
  await db.auditLog.deleteMany({ where: { action: { startsWith: "holowish." } } });
  await db.rateLimit.deleteMany();
  await db.$disconnect();
  rmSync(root, { recursive: true, force: true });
});

describe.skipIf(!media)("HoloWish render: matting and renditions", () => {
  it("renders a verified intermediate to READY: four verified renditions of this attempt, synchronised frames, original audio, still unpublishable", async () => {
    const q = await normalised(F.waving);
    expect((await row(q.id))?.holoStatus).toBe("PROCESSING");
    const r = await processNext(ctx(q.id));
    expect(r?.outcome).toBe("rendered");
    const m = (await row(q.id))!;
    expect(m.holoStatus).toBe("READY");
    expect(m.holoJob).toMatchObject({ stage: "RENDERED", leaseOwner: null });
    expect(m.publishedAttemptId).toBe(m.holoJob!.attemptId);
    const rd = m.renditions as unknown as Renditions;
    expect(rd.format).toBe("mawica.holo.v1");
    expect(rd.holo).toMatchObject({ width: 1280, height: 720 * 2 + 16, layout: "stacked-colour-alpha", hasAudio: true, fps: 30, plane: { width: 1280, height: 720, guardPx: 16, premultiplied: true } });
    expect(rd.holoLight).toMatchObject({ width: 768, height: 432 * 2 + 16, layout: "stacked-colour-alpha", hasAudio: true });
    expect(rd.flat).toMatchObject({ width: 1280, height: 720, layout: "flat", hasAudio: true, background: "branded", backdrop: "mawica-midnight-v1" });
    expect(rd.poster).toMatchObject({ width: 1280, height: 720, contentType: "image/webp" });
    expect([m.width, m.height, m.contentType, m.sha256, m.byteSize]).toEqual([1280, 720, "video/mp4", rd.holo.sha256, rd.holo.bytes]);
    expect(rd.matte).toMatchObject({ model: "modnet", modelSha256: HOLO_MODELS.modnet.sha256 });
    expect(rd.matte.medianCoverage).toBeGreaterThan(0.05);
    // Every stored object is exactly the recorded one, under this media and attempt.
    const names = { holo: "holo.mp4", holoLight: "holo-light.mp4", flat: "flat.mp4", poster: "poster.webp" } as const;
    const facts = m.holoJob!.intermediate as { frames?: number; durationMs: number };
    for (const [k, name] of Object.entries(names) as [keyof typeof names, (typeof names)[keyof typeof names]][]) {
      const key = publishedKey(q.id, m.publishedAttemptId!, name);
      expect(rd[k].key).toBe(key);
      const local = path.join(root, `check-${k}-${name}`);
      rmSync(local, { force: true });
      const head = await store.download("published", key, local, { maxBytes: 100 * 1024 * 1024 });
      expect(head.size).toBe(rd[k].bytes);
      expect(createHash("sha256").update(readFileSync(local)).digest("hex")).toBe(rd[k].sha256);
      if (name.endsWith(".mp4")) {
        expect(await countFrames(tools, local, root)).toBe((rd[k] as Renditions["holo"]).frames);
        const p = await probeFile(tools, local, { cwd: root });
        expect(p.audio?.codec).toBe("aac");
        expect(Math.abs(p.durationMs - facts.durationMs)).toBeLessThanOrEqual(120);
        expect(p.tagKeys.some((t) => /location|title|creation_time|com\.apple/i.test(t))).toBe(false);
      } else {
        const meta = await sharp(local).metadata();
        expect([meta.format, meta.width, meta.height]).toEqual(["webp", 1280, 720]);
      }
    }
    // Same frame count across all three videos and the intermediate: colour, alpha and audio stay in sync.
    expect(new Set([rd.holo.frames, rd.holoLight.frames, rd.flat.frames]).size).toBe(1);
    // Still not publishable: publishing is a frozen gate, and the photo path cannot claim it.
    expect(holowishPublishingOpen()).toBe(false);
    const card = await db.card.create({ data: { slug: randomUUID().replace(/-/g, "").slice(0, 12).replace(/[01ilo]/g, "a"), templateKey: MEDIA_TEMPLATE_KEYS[0], recipientName: "x", senderName: "y", message: "z", ownerId: q.user.id } });
    const e = await db.$transaction((tx) => attachMedia(tx, { mediaId: q.id, ownerId: q.user.id, cardId: card.id, templateKey: MEDIA_TEMPLATE_KEYS[0] })).catch((x) => x);
    expect(e).toBeInstanceOf(MediaError);
    expect((await uploadStatus(q.user, q.id)).status).toBe("READY");
    // READY is immutable and the job is finished.
    expect(await claimNext("again", FAST, { mediaId: q.id, render: true })).toBeNull();
    expect(await refused(db.cardMedia.update({ where: { id: q.id }, data: { durationMs: 1 } }))).toBe("REFUSED");
  }, 180_000);

  it("without configured models the worker never renders: normalised media stays PROCESSING", async () => {
    const q = await normalised(F.waving);
    expect(await processNext(ctx(q.id, { modelsDir: undefined }))).toBeNull();
    expect(await processNext(ctx(q.id, { modelsDir: "relative/models" }))).toBeNull();
    expect((await row(q.id))).toMatchObject({ holoStatus: "PROCESSING", holoJob: { stage: "NORMALISED" } });
  }, 120_000);

  it("a clip without a person is REJECTED (NO_USABLE_FOREGROUND), never READY, and its blobs are queued for deletion", async () => {
    const q = await normalised(F.forest);
    expect(await processNext(ctx(q.id))).toMatchObject({ outcome: "rejected", code: "NO_USABLE_FOREGROUND" });
    expect(await row(q.id)).toMatchObject({ holoStatus: "REJECTED", failureCode: "NO_USABLE_FOREGROUND", renditions: null, publishedAttemptId: null });
    expect(await db.holoMediaTombstone.findUnique({ where: { mediaId: q.id } })).toMatchObject({ reason: "media_rejected" });
  }, 120_000);

  it("several people: rendered (all people are kept), and the multi-person share is recorded for review", async () => {
    const q = await normalised(F.group);
    expect((await processNext(ctx(q.id)))?.outcome).toBe("rendered");
    const rd = (await row(q.id))!.renditions as unknown as Renditions;
    expect(rd.matte.multiPersonFraction).toBeGreaterThan(0);
  }, 180_000);

  it("altered model weights are refused before loading: retried as MODEL_UNAVAILABLE, never READY; the render stage has its own attempt budget", async () => {
    const bad = path.join(root, "bad-models");
    mkdirSync(bad, { recursive: true });
    copyFileSync(path.join(MODELS, HOLO_MODELS.modnet.file), path.join(bad, HOLO_MODELS.modnet.file));
    const b = readFileSync(path.join(bad, HOLO_MODELS.modnet.file)); b[b.length - 100] ^= 0xff; writeFileSync(path.join(bad, HOLO_MODELS.modnet.file), b);
    // Normalisation needs two attempts (one storage failure) ...
    const q = await quarantined(readFileSync(F.waving));
    expect(await processNext(ctx(q.id, { modelsDir: undefined, store: faulty({ download: 1 }) }))).toMatchObject({ outcome: "retry" });
    expect((await processNext(ctx(q.id, { modelsDir: undefined })))?.outcome).toBe("normalised");
    // ... and the render stage still gets its full three attempts.
    expect(await processNext(ctx(q.id, { modelsDir: bad }))).toMatchObject({ outcome: "retry", code: "MODEL_UNAVAILABLE" });
    expect((await row(q.id))).toMatchObject({ holoStatus: "PROCESSING", holoJob: { stage: "NORMALISED" } });
    expect(await processNext(ctx(q.id, { modelsDir: bad }))).toMatchObject({ outcome: "retry", code: "MODEL_UNAVAILABLE" });
    expect(await processNext(ctx(q.id, { modelsDir: bad }))).toMatchObject({ outcome: "failed", code: "MODEL_UNAVAILABLE" });
    expect(await row(q.id)).toMatchObject({ holoStatus: "FAILED", failureCode: "MODEL_UNAVAILABLE", renditions: null });
    expect((await row(q.id))!.holoJob!.attemptCount).toBe(5);
  }, 180_000);

  it("storage failure while uploading renditions is retried within the render stage (media stays PROCESSING), then succeeds", async () => {
    const q = await normalised(F.waving);
    expect(await processNext(ctx(q.id, { store: faulty({ commitBlocks: 1 }) }))).toMatchObject({ outcome: "retry", code: "STORAGE_UNAVAILABLE" });
    expect(await row(q.id)).toMatchObject({ holoStatus: "PROCESSING", holoJob: { stage: "NORMALISED" } });
    expect((await processNext(ctx(q.id)))?.outcome).toBe("rendered");
    // The failed attempt's partial renditions are orphaned and reconciled away; the READY attempt is kept.
    const m = (await row(q.id))!;
    await reconcileOrphanBlobs(store, { graceMs: 0, now: new Date(Date.now() + 1000) });
    const left = await store.list("published", `${q.id}/`);
    expect(left.length).toBe(4);
    expect(left.every((o) => o.key.startsWith(attemptPrefix(q.id, m.publishedAttemptId!)))).toBe(true);
  }, 180_000);

  it("inference timeouts kill the matting child and are retried as PROCESSING_TIMEOUT", async () => {
    const q = await normalised(F.waving);
    const limits = { matte: { timeoutMs: 300, cpuSeconds: 60, addressSpaceBytes: 3 * 1024 ** 3, maxFileBytes: 1024 ** 3, maxOpenFiles: 256, maxStdoutBytes: 1024 ** 2, maxStderrBytes: 16384 } };
    expect(await processNext(ctx(q.id, { limits }))).toMatchObject({ outcome: "retry", code: "PROCESSING_TIMEOUT" });
    expect(await row(q.id)).toMatchObject({ holoStatus: "PROCESSING", renditions: null });
  }, 120_000);

  it("stale worker fencing: a render attempt whose lease expired cannot finalise; its renditions are removed and a later attempt becomes READY", async () => {
    const q = await normalised(F.waving);
    let stale = "";
    const r = await processNext(ctx(q.id, { policy: { ...FAST, leaseMs: 1000, heartbeatMs: 60_000 }, hooks: { beforeFinalise: async (job) => { stale = job.attemptId; await sleep(1300); } } }));
    expect(r?.outcome).toBe("lost");
    expect(await row(q.id)).toMatchObject({ holoStatus: "PROCESSING", renditions: null, publishedAttemptId: null, holoJob: { stage: "NORMALISED" } });
    expect(await store.list("published", attemptPrefix(q.id, stale))).toEqual([]);
    expect((await processNext(ctx(q.id)))?.outcome).toBe("rendered");
    const m = (await row(q.id))!;
    expect(m.publishedAttemptId).not.toBe(stale);
    expect(m.holoStatus).toBe("READY");
  }, 180_000);

  it("a superseded render worker (another worker claimed after expiry) cannot record its renditions", async () => {
    const q = await normalised(F.waving);
    let claimedByB = false;
    const r = await processNext(ctx(q.id, {
      policy: { ...FAST, leaseMs: 1000, heartbeatMs: 60_000 },
      hooks: { beforeFinalise: async () => { await sleep(1200); claimedByB = (await claimNext("worker-b", FAST, { mediaId: q.id, render: true }))?.kind === "claimed"; } },
    }));
    expect(claimedByB).toBe(true);
    expect(r?.outcome).toBe("lost");
    expect(await row(q.id)).toMatchObject({ holoStatus: "PROCESSING", renditions: null });
  }, 180_000);

  it("owner cancellation during rendering: nothing is recorded and every blob, including renditions, is deleted", async () => {
    const q = await normalised(F.waving);
    let attempt = "";
    const r = await processNext(ctx(q.id, { hooks: { afterUpload: async (job) => { attempt = job.attemptId; await cancelUpload(q.user, q.id); } } }));
    expect(r?.outcome).toBe("lost");
    expect(await row(q.id)).toBeNull();
    const t0 = new Date();
    await sweepHoloTombstones(store, { mediaId: q.id, now: t0 });
    await sweepHoloTombstones(store, { mediaId: q.id, now: new Date(t0.getTime() + HOLO_SECOND_PASS_DELAY_MS + 1000) });
    for (const area of ["quarantine", "processing", "published"] as const) expect(await store.list(area, `${q.id}/`)).toEqual([]);
    expect(attempt).not.toBe("");
  }, 180_000);

  it("account deletion during rendering revokes the job the same way", async () => {
    const q = await normalised(F.waving);
    const r = await processNext(ctx(q.id, { hooks: { beforeFinalise: async () => { await db.$transaction((tx) => removePersonalData(tx, q.user.id, new Date(), postgresMediaStore)); } } }));
    expect(r?.outcome).toBe("lost");
    expect(await row(q.id)).toBeNull();
    expect(await db.holoMediaTombstone.count({ where: { mediaId: q.id } })).toBe(1);
  }, 180_000);

  it("a tampered intermediate (checksum differs from the recorded facts) is never rendered", async () => {
    const q = await normalised(F.waving);
    const f = (await row(q.id))!.holoJob!.intermediate as { key: string };
    const file = path.join(root, "store", "processing", f.key);
    const b = readFileSync(file); b[Math.floor(b.length / 2)] ^= 0xff; writeFileSync(file, b);
    expect(await processNext(ctx(q.id, { policy: { ...FAST, maxAttempts: 1 } }))).toMatchObject({ outcome: "failed", code: "SOURCE_INCONSISTENT" });
    expect(await row(q.id)).toMatchObject({ holoStatus: "FAILED", renditions: null });
  }, 120_000);
});

describe.skipIf(!haveFfmpeg)("HoloWish READY guard (migration 20261223090000_holowish_render)", () => {
  it("READY needs the rendering attempt, this media's rendition keys, and facts of the primary rendition", async () => {
    const q = await quarantined(readFileSync(F.tiny));
    const c = await claimNext("guard", FAST, { mediaId: q.id });
    if (c?.kind !== "claimed") throw new Error("claim");
    const f = c.job.fence, att = c.job.attemptId;
    await fencedSql(f, (tx) => tx.$executeRaw`UPDATE "HoloProcessingJob" SET stage = 'NORMALISED', intermediate = '{"x":1}'::jsonb, "stageCompletedAt" = now() WHERE "mediaId" = ${q.id}::uuid`);
    await fencedSql(f, (tx) => tx.$executeRaw`UPDATE "HoloProcessingJob" SET stage = 'RENDERED', "stageCompletedAt" = now() WHERE "mediaId" = ${q.id}::uuid`);
    const sha = "a".repeat(64);
    const rend = (attempt: string, media = q.id, extra: Record<string, unknown> = {}) => ({
      format: "mawica.holo.v1",
      holo: { key: `${media}/${attempt}/holo.mp4`, sha256: sha, bytes: 1000 }, holoLight: { key: `${media}/${attempt}/holo-light.mp4`, sha256: sha, bytes: 10 },
      flat: { key: `${media}/${attempt}/flat.mp4`, sha256: sha, bytes: 10 }, poster: { key: `${media}/${attempt}/poster.webp`, sha256: sha, bytes: 10 }, ...extra,
    });
    const ready = (publishedAttemptId: string, renditions: object, o: { sha256?: string; byteSize?: number } = {}) => fencedSql(f, (tx) => tx.cardMedia.update({
      where: { id: q.id },
      data: { holoStatus: "READY", contentType: "video/mp4", width: 720, height: 1280, byteSize: o.byteSize ?? 1000, sha256: o.sha256 ?? sha, durationMs: 2000, publishedAttemptId, renditions },
    }));
    const other = randomUUID();
    expect(await refused(ready(other, rend(other)))).toBe("REFUSED"); // not the rendering attempt
    expect(await refused(ready(att, rend(att, randomUUID())))).toBe("REFUSED"); // keys of another media
    expect(await refused(ready(att, rend(other)))).toBe("REFUSED"); // keys of another attempt
    expect(await refused(ready(att, { ...rend(att), format: "v0" }))).toBe("REFUSED");
    expect(await refused(ready(att, { ...rend(att), poster: { key: `${q.id}/${att}/poster.webp`, sha256: "nothex", bytes: 10 } }))).toBe("REFUSED");
    expect(await refused(ready(att, rend(att), { sha256: "b".repeat(64) }))).toBe("REFUSED"); // facts not of holo.mp4
    expect(await refused(ready(att, rend(att), { byteSize: 999 }))).toBe("REFUSED");
    expect(await refused(db.cardMedia.update({ where: { id: q.id }, data: { holoStatus: "READY", contentType: "video/mp4", width: 720, height: 1280, byteSize: 1000, sha256: sha, durationMs: 2000, publishedAttemptId: att, renditions: rend(att) } }))).toBe("REFUSED"); // no fence
    expect(await refused(ready(att, rend(att)))).toBe("OK");
  });
});
