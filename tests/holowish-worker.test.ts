// HW4-B3: the isolated HoloWish processing worker against the real test database, real FFmpeg/FFprobe and the filesystem store.
// Fixtures are synthetic clips generated here with FFmpeg's lavfi sources (no customer media). No Azure, no network.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { db } from "@/lib/db";
import { entitleWithPass, legacyStandardUpload } from "./helpers/holowish-fixtures";
import { HOLO_CONSENT } from "@/modules/holowish/consent";
import { HOLO_LIMITS } from "@/modules/holowish/limits";
import { HoloStorageError } from "@/modules/holowish/errors";
import { filesystemHoloStore } from "@/modules/holowish/store-fs";
import type { HoloStore } from "@/modules/holowish/store";
import { attemptPrefix, processingKey, quarantineKey } from "@/modules/holowish/paths";
import { cancelUpload, completeUpload, initiateUpload, putChunk, uploadStatus } from "@/modules/holowish/upload";
import { reconcileOrphanBlobs, sweepHoloTombstones, HOLO_SECOND_PASS_DELAY_MS } from "@/modules/holowish/cleanup";
import { removePersonalData } from "@/modules/account/deletion";
import { postgresMediaStore } from "@/modules/media/store";
import { claimNext, finaliseNormalised, heartbeat, LeaseLost, WORKER_POLICY, type WorkerPolicy } from "@/modules/holowish/worker/jobs";
import { processNext, type WorkerContext } from "@/modules/holowish/worker/worker";
import { configuredTools } from "@/modules/holowish/worker/tools";
import { probeFile, ProbeRejected } from "@/modules/holowish/worker/probe";
import { NORMALISE_LIMITS } from "@/modules/holowish/worker/policy";
import { attachMedia } from "@/modules/media/service";
import { MEDIA_TEMPLATE_KEYS } from "@/modules/templates/registry";
import { MediaError } from "@/modules/media/validate";

vi.mock("@/modules/auth/session", () => ({ getRequestUser: async () => null, getSessionUser: async () => null }));

const tools = configuredTools({});
const haveFfmpeg = existsSync(tools.ffmpeg) && existsSync(tools.ffprobe);
const root = mkdtempSync(path.join(tmpdir(), "holo-worker-test-"));
const fx = path.join(root, "fixtures");
const scratch = path.join(root, "scratch");
const store: HoloStore = filesystemHoloStore(path.join(root, "store"));
const ON = { MAWICA_HOLOWISH_PROCESSING: "on" };
const FAST: WorkerPolicy = { ...WORKER_POLICY, backoffMs: [0, 0, 0], heartbeatMs: 10_000 };
const users: string[] = [];
let ipN = 0;
const ip = () => `198.18.${Math.floor(++ipN / 200)}.${(ipN % 200) + 1}`;

function gen(name: string, args: string[]) {
  execFileSync(tools.ffmpeg, ["-v", "error", "-y", ...args, path.join(fx, name)]);
  return path.join(fx, name);
}
const lavfi = (spec: string) => ["-f", "lavfi", "-i", spec];
const h264 = ["-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p"];

async function mkUser() {
  const id = randomUUID();
  await db.user.create({ data: { id, name: "", email: `${id}@holo-worker.example.test`, emailVerified: true } });
  users.push(id);
  return { id };
}

/** Uploads bytes through the real HW4-B2 upload path and returns QUARANTINED media with its job. */
async function quarantined(bytes: Buffer, o: { contentType?: string; tier?: "STANDARD" | "PREMIUM" } = {}) {
  const u = await mkUser();
  // HW7: Standard media can no longer be created by an upload; it is seeded as legacy (pre-HW7) media. Premium uploads need a paid entitlement.
  const m = (o.tier ?? "STANDARD") === "STANDARD"
    ? await legacyStandardUpload(u, { byteSize: bytes.length, contentType: (o.contentType ?? "video/mp4") as "video/mp4" })
    : (await entitleWithPass(u), await initiateUpload(u, { tier: "PREMIUM", contentType: o.contentType ?? "video/mp4", byteSize: bytes.length, consent: { version: HOLO_CONSENT.version, accepted: true } }, { idempotencyKey: randomUUID().replace(/-/g, ""), ip: ip() }));
  const C = HOLO_LIMITS.chunkBytes;
  for (let i = 0; i * C < bytes.length; i++) await putChunk(u, m.id, String(i), async () => bytes.subarray(i * C, Math.min(bytes.length, (i + 1) * C)), store);
  await completeUpload(u, m.id, store);
  return { user: u, id: m.id };
}
const ctx = (mediaId: string, o: Partial<WorkerContext> = {}): WorkerContext => ({ store, tools, env: ON, mediaId, tmpRoot: scratch, policy: FAST, workerId: `w-${randomUUID().slice(0, 8)}`, ...o });
const media = (id: string) => db.cardMedia.findUnique({ where: { id }, include: { holoJob: true } });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const fencedSql = (fence: bigint, sql: (tx: Parameters<Parameters<typeof db.$transaction>[0]>[0]) => Promise<unknown>) =>
  db.$transaction(async (tx) => { await tx.$queryRaw`SELECT set_config('mawica.holo_fence', ${fence.toString()}, true)`; return sql(tx); });
const refused = (p: Promise<unknown>) => p.then(() => "OK", (e: Error & { meta?: unknown }) => (/23001|23514|restrict_violation/.test(`${e.message} ${JSON.stringify(e.meta ?? {})}`) ? "REFUSED" : `OTHER:${e.message.slice(0, 160)}`));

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

const F: Record<string, string> = {};
beforeAll(() => {
  if (!haveFfmpeg) return;
  execFileSync("mkdir", ["-p", fx, scratch]);
  F.valid = gen("valid.mp4", [...lavfi("testsrc2=size=720x1280:rate=30"), ...lavfi("sine=f=440"), "-t", "3", ...h264, "-c:a", "aac", "-shortest",
    "-metadata", "location=+51.5074-000.1278/", "-metadata", "title=Private name", "-metadata:s:v:0", "handler_name=Phone camera"]);
  const plain = gen("plain.mp4", [...lavfi("testsrc2=size=720x1280:rate=30"), "-t", "2", ...h264]);
  F.rotated = gen("rotated.mov", ["-display_rotation:v:0", "90", "-i", plain, "-c", "copy", "-f", "mov"]);
  F.webm = gen("valid.webm", [...lavfi("testsrc2=size=540x960:rate=30"), ...lavfi("sine"), "-t", "2", "-c:v", "libvpx-vp9", "-deadline", "realtime", "-cpu-used", "8", "-c:a", "libopus", "-shortest"]);
  F.long16 = gen("long16.mp4", [...lavfi("testsrc2=size=480x854:rate=15"), "-t", "16", ...h264]);
  F.trim = gen("trim15_3.mp4", [...lavfi("testsrc2=size=480x854:rate=15"), "-t", "15.3", ...h264]);
  F.short = gen("short.mp4", [...lavfi("testsrc2=size=480x854:rate=30"), "-t", "0.5", ...h264]);
  F.lowres = gen("lowres.mp4", [...lavfi("testsrc2=size=320x240:rate=30"), "-t", "2", ...h264]);
  F.hugeres = gen("hugeres.mp4", [...lavfi("testsrc2=size=4200x480:rate=5"), "-t", "1.2", ...h264]);
  F.mpeg4 = gen("mpeg4.mp4", [...lavfi("testsrc2=size=480x854:rate=30"), "-t", "2", "-c:v", "mpeg4"]);
  F.hfps = gen("hfps.mp4", [...lavfi("testsrc2=size=480x480:rate=240"), "-t", "1.5", ...h264]);
  F.audioOnly = gen("audio.mp4", [...lavfi("sine"), "-t", "2", "-c:a", "aac"]);
  const fs = gen("faststart.mp4", [...lavfi("testsrc2=size=480x854:rate=30"), "-t", "3", ...h264, "-movflags", "+faststart"]);
  const corrupt = Buffer.from(readFileSync(fs));
  const r = randomBytes(40_000); r.copy(corrupt, Math.floor(corrupt.length / 3));
  writeFileSync(F.corrupt = path.join(fx, "corrupt.mp4"), corrupt);
  const endMoov = readFileSync(gen("endmoov.mp4", [...lavfi("testsrc2=size=480x854:rate=30"), "-t", "3", ...h264]));
  writeFileSync(F.truncated = path.join(fx, "truncated.mp4"), endMoov.subarray(0, Math.floor(endMoov.length * 0.6)));
  const garbage = randomBytes(20_000); Buffer.from([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70]).copy(garbage);
  writeFileSync(F.garbage = path.join(fx, "garbage.mp4"), garbage);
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

describe.skipIf(!haveFfmpeg)("HoloWish worker: validation and normalisation", () => {
  it("valid MP4: normalised intermediate stored under its attempt, verified facts on the job, media stays PROCESSING (never READY)", async () => {
    const q = await quarantined(readFileSync(F.valid));
    const r = await processNext(ctx(q.id));
    expect(r?.outcome).toBe("normalised");
    const m = await media(q.id);
    expect(m?.holoStatus).toBe("PROCESSING");
    expect([m?.contentType, m?.width, m?.height, m?.byteSize, m?.sha256, m?.durationMs, m?.publishedAttemptId, m?.renditions]).toEqual([null, null, null, null, null, null, null, null]);
    const job = m!.holoJob!;
    expect(job).toMatchObject({ stage: "NORMALISED", leaseOwner: null, leaseExpiresAt: null, attemptCount: 1, fence: BigInt(1) });
    const facts = job.intermediate as Record<string, unknown>;
    expect(facts).toMatchObject({ width: 720, height: 1280, fps: 30, hasAudio: true, attemptId: job.attemptId, key: processingKey(q.id, job.attemptId!, "normalised.mp4") });
    expect(facts.durationMs).toBeGreaterThanOrEqual(2900);
    // The stored intermediate is exactly what the job records, and its metadata was stripped.
    const local = path.join(root, "check.mp4");
    rmSync(local, { force: true });
    const head = await store.download("processing", facts.key as string, local, { maxBytes: 200 * 1024 * 1024 });
    expect(head.size).toBe(facts.byteSize);
    expect(createHash("sha256").update(readFileSync(local)).digest("hex")).toBe(facts.sha256);
    const out = await probeFile(tools, local, { cwd: root });
    expect(out).toMatchObject({ container: "mov", rotated: false, video: { codec: "h264", pixFmt: "yuv420p", width: 720, height: 1280 }, audio: { codec: "aac" } });
    expect(out.tagKeys.some((k) => /location|title|creation_time|com\.apple/i.test(k))).toBe(false);
    expect(JSON.stringify(out)).not.toContain("Phone camera");
    // B3 cannot take it further: the job is no longer claimable, the media is not attachable, the owner sees PROCESSING.
    expect(await claimNext("w-other", FAST, { mediaId: q.id })).toBeNull();
    expect((await uploadStatus(q.user, q.id)).status).toBe("PROCESSING");
    const card = await db.card.create({ data: { slug: randomUUID().replace(/-/g, "").slice(0, 12).replace(/[01ilo]/g, "a"), templateKey: MEDIA_TEMPLATE_KEYS[0], recipientName: "x", senderName: "y", message: "z", ownerId: q.user.id } });
    const e = await db.$transaction((tx) => attachMedia(tx, { mediaId: q.id, ownerId: q.user.id, cardId: card.id, templateKey: MEDIA_TEMPLATE_KEYS[0] })).catch((x) => x);
    expect(e).toBeInstanceOf(MediaError);
    expect((e as MediaError).code).toBe("NOT_AVAILABLE");
    expect((await media(q.id))!.cardId).toBeNull();
  });

  it("rotated MOV is normalised upright (rotation applied to pixels, no rotation metadata) and VP9/Opus WebM is accepted", async () => {
    const a = await quarantined(readFileSync(F.rotated), { contentType: "video/quicktime" });
    expect((await processNext(ctx(a.id)))?.outcome).toBe("normalised");
    expect((await media(a.id))!.holoJob!.intermediate).toMatchObject({ width: 1280, height: 720, source: { rotation: 90 } });
    const b = await quarantined(readFileSync(F.webm), { contentType: "video/webm" });
    expect((await processNext(ctx(b.id)))?.outcome).toBe("normalised");
    expect((await media(b.id))!.holoJob!.intermediate).toMatchObject({ width: 540, height: 960, source: { container: "matroska", videoCodec: "vp9", audioCodec: "opus" } });
  });

  it("duration is measured, not declared: 16 s is refused for Standard but accepted for Premium; 15.3 s Standard is trimmed to 15 s", async () => {
    const s = await quarantined(readFileSync(F.long16));
    expect(await processNext(ctx(s.id))).toMatchObject({ outcome: "rejected", code: "DURATION_TOO_LONG" });
    const p = await quarantined(readFileSync(F.long16), { tier: "PREMIUM" });
    expect((await processNext(ctx(p.id)))?.outcome).toBe("normalised");
    const t = await quarantined(readFileSync(F.trim));
    expect((await processNext(ctx(t.id)))?.outcome).toBe("normalised");
    const facts = (await media(t.id))!.holoJob!.intermediate as { durationMs: number; source: { trimmed: boolean } };
    expect(facts.durationMs).toBeLessThanOrEqual(15_000);
    expect(facts.source.trimmed).toBe(true);
  });

  it.each([
    ["short", "DURATION_TOO_SHORT"],
    ["lowres", "RESOLUTION_TOO_LOW"],
    ["hugeres", "RESOLUTION_TOO_HIGH"],
    ["mpeg4", "UNSUPPORTED_CODEC"],
    ["hfps", "FRAME_RATE_TOO_HIGH"],
    ["audioOnly", "NO_VIDEO_STREAM"],
    ["corrupt", "MALFORMED_MEDIA"],
    ["truncated", "MALFORMED_MEDIA"],
    ["garbage", "MALFORMED_MEDIA"],
  ])("rejects %s as %s: REJECTED is terminal, its blobs are queued for deletion and removed", async (name, code) => {
    const q = await quarantined(readFileSync(F[name]));
    expect(await processNext(ctx(q.id))).toMatchObject({ outcome: "rejected", code });
    const m = await media(q.id);
    expect(m).toMatchObject({ holoStatus: "REJECTED", failureCode: code });
    expect(m!.holoJob).toMatchObject({ stage: "QUEUED", leaseOwner: null, intermediate: null });
    expect(await db.holoMediaTombstone.findUnique({ where: { mediaId: q.id } })).toMatchObject({ reason: "media_rejected" });
    await sweepHoloTombstones(store, { mediaId: q.id });
    expect(await store.head("quarantine", quarantineKey(q.id, m!.uploadGeneration!))).toBeNull();
    expect(await claimNext("w-x", FAST, { mediaId: q.id })).toBeNull();
    expect((await uploadStatus(q.user, q.id))).toMatchObject({ status: "REJECTED", failureCode: code });
  });

  it("the detected container must agree with the declared type (WebM bytes declared as MOV are refused)", async () => {
    // The HW4-B2 first-chunk sniff already refuses a mismatched family at upload time; this proves the worker re-checks on its own.
    const q = await quarantined(readFileSync(F.valid), { contentType: "video/quicktime" }); // MP4 and MOV share ISO-BMFF: accepted
    expect((await processNext(ctx(q.id)))?.outcome).toBe("normalised");
    const facts = await probeFile(tools, F.webm, { cwd: root });
    const { validateSource } = await import("@/modules/holowish/worker/probe");
    expect(validateSource(facts, { tier: "STANDARD", declaredContentType: "video/mp4" })).toBe("CONTAINER_MISMATCH");
  });

  it("a source whose size differs from the declared size is refused; a source of another generation is never processed", async () => {
    const q = await quarantined(readFileSync(F.valid));
    const gen = (await media(q.id))!.uploadGeneration!;
    const file = path.join(root, "store", "quarantine", quarantineKey(q.id, gen));
    writeFileSync(file, Buffer.concat([readFileSync(file), Buffer.alloc(10)]));
    expect(await processNext(ctx(q.id))).toMatchObject({ outcome: "rejected", code: "SIZE_MISMATCH" });
    const q2 = await quarantined(readFileSync(F.valid));
    const gen2 = (await media(q2.id))!.uploadGeneration!;
    const meta = path.join(root, "store", "quarantine", `${quarantineKey(q2.id, gen2)}.meta.json`);
    writeFileSync(meta, JSON.stringify({ contentType: "video/mp4", metadata: { mediaid: q2.id, generation: randomUUID() } }));
    expect(await processNext(ctx(q2.id, { policy: { ...FAST, maxAttempts: 1 } }))).toMatchObject({ outcome: "failed", code: "SOURCE_INCONSISTENT" });
  });

  it("external references are never followed: playlists and concat scripts are refused and no network request is made", async () => {
    let hits = 0;
    const server: Server = createServer((_q, res) => { hits++; res.end("x"); });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;
    try {
      const files = {
        "remote.m3u8": `#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\nhttp://127.0.0.1:${port}/seg.ts\n#EXT-X-ENDLIST\n`,
        "list.ffconcat": `ffconcat version 1.0\nfile http://127.0.0.1:${port}/a.mp4\nfile ${F.valid}\n`,
        "remote.sdp": `v=0\no=- 0 0 IN IP4 127.0.0.1\ns=x\nc=IN IP4 127.0.0.1\nt=0 0\nm=video ${port} RTP/AVP 96\na=rtpmap:96 H264/90000\n`,
        "disguised.mp4": `....ftyp#EXTM3U\nhttp://127.0.0.1:${port}/seg.ts\n`,
      };
      for (const [name, body] of Object.entries(files)) {
        const p = path.join(root, name);
        writeFileSync(p, body);
        await expect(probeFile(tools, p, { cwd: root })).rejects.toBeInstanceOf(ProbeRejected);
      }
      // And through the whole pipeline (the bytes pass the upload sniff because they start with an ftyp box).
      const q = await quarantined(Buffer.from(files["disguised.mp4"].padEnd(2048, " ")));
      expect(await processNext(ctx(q.id))).toMatchObject({ outcome: "rejected", code: "MALFORMED_MEDIA" });
      expect(hits).toBe(0);
    } finally {
      server.close();
    }
  });
});

describe.skipIf(!haveFfmpeg)("HoloWish worker: gates, claims, fencing and recovery", () => {
  it("does nothing while processing is closed (unset, typo, or production)", async () => {
    const q = await quarantined(readFileSync(F.valid));
    for (const env of [{}, { MAWICA_HOLOWISH_PROCESSING: "true" }, { MAWICA_HOLOWISH_PROCESSING: "on", MAWICA_DEPLOY_ENV: "production" }]) {
      expect(await processNext(ctx(q.id, { env }))).toBeNull();
    }
    expect((await media(q.id))!.holoJob).toMatchObject({ fence: BigInt(0), attemptCount: 0 });
  });

  it("concurrent claims: exactly one of many workers wins a job; racing workers over several jobs claim each exactly once", async () => {
    const one = await quarantined(readFileSync(F.valid));
    const wins = await Promise.all(Array.from({ length: 8 }, (_, i) => claimNext(`race-${i}`, FAST, { mediaId: one.id })));
    expect(wins.filter((w) => w?.kind === "claimed")).toHaveLength(1);
    expect((await media(one.id))!.holoJob!.fence).toBe(BigInt(1));
    const many = await Promise.all(Array.from({ length: 4 }, () => quarantined(readFileSync(F.valid))));
    const claimedBy = new Map<string, string>();
    await Promise.all(Array.from({ length: 8 }, async (_, w) => {
      for (const q of [...many].sort(() => Math.random() - 0.5)) {
        const c = await claimNext(`pool-${w}`, FAST, { mediaId: q.id });
        if (c?.kind === "claimed") { expect(claimedBy.has(q.id)).toBe(false); claimedBy.set(q.id, `pool-${w}`); }
      }
    }));
    expect(claimedBy.size).toBe(4);
    for (const q of many) expect((await media(q.id))!.holoJob).toMatchObject({ fence: BigInt(1), attemptCount: 1 });
  });

  it("stale worker fencing: after its lease expires and another worker claims, the old worker can neither heartbeat, finalise, release, nor move the media, and its output never replaces the new one", async () => {
    const q = await quarantined(readFileSync(F.valid));
    const short = { ...FAST, leaseMs: 1000 };
    const a = await claimNext("worker-a", short, { mediaId: q.id });
    if (a?.kind !== "claimed") throw new Error("claim");
    expect(await heartbeat(a.job, short)).toBe(true);
    await sleep(1300);
    expect(await heartbeat(a.job, short)).toBe(false); // expired: cannot revive
    const b = await claimNext("worker-b", FAST, { mediaId: q.id });
    if (b?.kind !== "claimed") throw new Error("claim b");
    expect(b.job.fence).toBe(a.job.fence + BigInt(1));
    expect(b.job.attemptId).not.toBe(a.job.attemptId);
    // A writes "its" result under its own attempt; B's area is separate and create-only.
    await store.putObject("processing", processingKey(q.id, a.job.attemptId, "normalised.mp4"), Buffer.from("stale"), { contentType: "video/mp4", metadata: {} });
    await expect(finaliseNormalised(a.job, { attemptId: a.job.attemptId })).rejects.toBeInstanceOf(LeaseLost);
    expect(await refused(fencedSql(a.job.fence, (tx) => tx.$executeRaw`UPDATE "CardMedia" SET "holoStatus" = 'REJECTED', "failureCode" = 'X_X' WHERE id = ${q.id}::uuid`))).toBe("REFUSED");
    expect(await refused(fencedSql(a.job.fence, (tx) => tx.$executeRaw`UPDATE "HoloProcessingJob" SET "leaseOwner" = NULL, "leaseExpiresAt" = NULL WHERE "mediaId" = ${q.id}::uuid`))).toBe("REFUSED");
    expect(await refused(db.$executeRaw`UPDATE "HoloProcessingJob" SET stage = 'NORMALISED', intermediate = '{}'::jsonb, "stageCompletedAt" = now() WHERE "mediaId" = ${q.id}::uuid`)).toBe("REFUSED");
    // B, the current holder, completes normally through the worker path.
    const run = await processNext(ctx(q.id, { workerId: "worker-c" }));
    expect(run).toBeNull(); // still leased by B: nobody else can take it
    await fencedSql(b.job.fence, (tx) => tx.$executeRaw`UPDATE "HoloProcessingJob" SET "leaseExpiresAt" = clock_timestamp() + interval '50 milliseconds' WHERE "mediaId" = ${q.id}::uuid`);
    await sleep(100);
    const c = await processNext(ctx(q.id, { workerId: "worker-c" }));
    expect(c?.outcome).toBe("normalised");
    const job = (await media(q.id))!.holoJob!;
    expect(job.fence).toBe(BigInt(3));
    // The stale attempt's object is orphaned and reconciled away; the verified attempt is kept.
    await reconcileOrphanBlobs(store, { graceMs: 0, now: new Date(Date.now() + 1000) });
    expect(await store.list("processing", attemptPrefix(q.id, a.job.attemptId))).toEqual([]);
    expect(await store.head("processing", processingKey(q.id, job.attemptId!, "normalised.mp4"))).not.toBeNull();
  });

  it("worker crash mid-attempt (no heartbeat, no release): the job is recovered after the lease expires and completes on the next attempt", async () => {
    const q = await quarantined(readFileSync(F.valid));
    const crashed = await claimNext("crashing", { ...FAST, leaseMs: 1000 }, { mediaId: q.id });
    if (crashed?.kind !== "claimed") throw new Error("claim");
    await store.putObject("processing", processingKey(q.id, crashed.job.attemptId, "partial.bin"), Buffer.from("x"), { contentType: "application/octet-stream", metadata: {} });
    expect((await media(q.id))!.holoStatus).toBe("PROCESSING");
    expect(await processNext(ctx(q.id))).toBeNull(); // lease still live
    await sleep(1200);
    const r = await processNext(ctx(q.id));
    expect(r?.outcome).toBe("normalised");
    expect((await media(q.id))!.holoJob).toMatchObject({ attemptCount: 2, fence: BigInt(2), stage: "NORMALISED" });
    await reconcileOrphanBlobs(store, { graceMs: 0, now: new Date(Date.now() + 1000) });
    expect(await store.list("processing", attemptPrefix(q.id, crashed.job.attemptId))).toEqual([]);
  });

  it("lease lost just before finalisation (e.g. a long stall): nothing is written, this attempt's outputs are removed, a later attempt succeeds", async () => {
    const q = await quarantined(readFileSync(F.valid));
    let attempt = "";
    const r = await processNext(ctx(q.id, {
      policy: { ...FAST, leaseMs: 1000, heartbeatMs: 60_000 },
      hooks: { beforeFinalise: async (job) => { attempt = job.attemptId; await sleep(1300); } },
    }));
    expect(r?.outcome).toBe("lost");
    expect(await store.list("processing", attemptPrefix(q.id, attempt))).toEqual([]);
    expect((await media(q.id))!.holoJob).toMatchObject({ stage: "QUEUED", intermediate: null });
    expect((await processNext(ctx(q.id)))?.outcome).toBe("normalised");
  });

  it("bounded retries: storage failures back off and retry, then FAILED after the last attempt (blobs queued for deletion)", async () => {
    const q = await quarantined(readFileSync(F.valid));
    const s = faulty({ download: 10 });
    expect(await processNext(ctx(q.id, { store: s }))).toMatchObject({ outcome: "retry", code: "STORAGE_UNAVAILABLE" });
    expect((await media(q.id))).toMatchObject({ holoStatus: "QUARANTINED" });
    expect(await processNext(ctx(q.id, { store: s }))).toMatchObject({ outcome: "retry" });
    expect(await processNext(ctx(q.id, { store: s }))).toMatchObject({ outcome: "failed", code: "STORAGE_UNAVAILABLE" });
    expect(await media(q.id)).toMatchObject({ holoStatus: "FAILED", failureCode: "STORAGE_UNAVAILABLE" });
    expect(await db.holoMediaTombstone.findUnique({ where: { mediaId: q.id } })).toMatchObject({ reason: "processing_failed" });
    expect(await processNext(ctx(q.id))).toBeNull();
  });

  it("backoff is honoured: a retried job is not due until its next attempt time", async () => {
    const q = await quarantined(readFileSync(F.valid));
    expect(await processNext(ctx(q.id, { store: faulty({ download: 1 }), policy: { ...FAST, backoffMs: [60_000] } }))).toMatchObject({ outcome: "retry" });
    expect(await processNext(ctx(q.id))).toBeNull();
    expect((await media(q.id))!.holoJob!.nextAttemptAt.getTime()).toBeGreaterThan(Date.now() + 50_000);
  });

  it("upload and commit failures of the intermediate are retried; the retry succeeds and leaves no partial output behind", async () => {
    const q = await quarantined(readFileSync(F.valid));
    expect(await processNext(ctx(q.id, { store: faulty({ putBlock: 1 }) }))).toMatchObject({ outcome: "retry", code: "STORAGE_UNAVAILABLE" });
    expect(await processNext(ctx(q.id, { store: faulty({ commitBlocks: 1 }) }))).toMatchObject({ outcome: "retry", code: "STORAGE_UNAVAILABLE" });
    expect((await processNext(ctx(q.id)))?.outcome).toBe("normalised");
    const job = (await media(q.id))!.holoJob!;
    await reconcileOrphanBlobs(store, { graceMs: 0, now: new Date(Date.now() + 1000) });
    expect((await store.list("processing", `${q.id}/`)).map((o) => o.key)).toEqual([processingKey(q.id, job.attemptId!, "normalised.mp4")]);
  });

  it("a missing source blob is a storage failure (retried), not a crash", async () => {
    const q = await quarantined(readFileSync(F.valid));
    await store.deletePrefix("quarantine", `${q.id}/`);
    expect(await processNext(ctx(q.id, { policy: { ...FAST, maxAttempts: 1 } }))).toMatchObject({ outcome: "failed", code: "STORAGE_UNAVAILABLE" });
  });

  it("process timeouts kill FFmpeg and are retried as PROCESSING_TIMEOUT, then FAILED", async () => {
    const q = await quarantined(readFileSync(F.long16), { tier: "PREMIUM" });
    const limits = { normalise: { ...NORMALISE_LIMITS, timeoutMs: 5 } };
    expect(await processNext(ctx(q.id, { limits }))).toMatchObject({ outcome: "retry", code: "PROCESSING_TIMEOUT" });
    expect(await processNext(ctx(q.id, { limits }))).toMatchObject({ outcome: "retry", code: "PROCESSING_TIMEOUT" });
    expect(await processNext(ctx(q.id, { limits }))).toMatchObject({ outcome: "failed", code: "PROCESSING_TIMEOUT" });
  });

  it("exhausted jobs abandoned by a crashed worker are failed by the next claim (recovery claim, not another attempt)", async () => {
    const q = await quarantined(readFileSync(F.valid));
    const p = { ...FAST, leaseMs: 1000, maxAttempts: 1 };
    const c = await claimNext("dies", p, { mediaId: q.id });
    expect(c?.kind).toBe("claimed");
    await sleep(1200);
    expect(await processNext(ctx(q.id, { policy: p }))).toMatchObject({ outcome: "exhausted" });
    expect(await media(q.id)).toMatchObject({ holoStatus: "FAILED", failureCode: "PROCESSING_FAILED" });
    expect((await media(q.id))!.holoJob!.attemptCount).toBe(1);
  });
});

describe.skipIf(!haveFfmpeg)("HoloWish worker: cancellation, deletion and cleanup", () => {
  it("owner cancellation during processing: the worker loses the job, writes nothing, and every blob (including late output) is deleted", async () => {
    const q = await quarantined(readFileSync(F.valid));
    let attempt = "";
    const r = await processNext(ctx(q.id, { hooks: { beforeFinalise: async (job) => { attempt = job.attemptId; await cancelUpload(q.user, q.id); } } }));
    expect(r?.outcome).toBe("lost");
    expect(await media(q.id)).toBeNull();
    expect(await db.holoProcessingJob.count({ where: { mediaId: q.id } })).toBe(0);
    expect(await db.holoMediaTombstone.findUnique({ where: { mediaId: q.id } })).toMatchObject({ reason: "owner_cancelled" });
    await store.putObject("processing", processingKey(q.id, attempt, "late.bin"), Buffer.from("late"), { contentType: "application/octet-stream", metadata: {} });
    const t0 = new Date();
    await sweepHoloTombstones(store, { mediaId: q.id, now: t0 });
    await sweepHoloTombstones(store, { mediaId: q.id, now: new Date(t0.getTime() + HOLO_SECOND_PASS_DELAY_MS + 1000) });
    for (const area of ["quarantine", "processing", "published"] as const) expect(await store.list(area, `${q.id}/`)).toEqual([]);
  });

  it("cancellation while FFmpeg is running is noticed by the heartbeat and aborts the attempt", async () => {
    const q = await quarantined(readFileSync(F.long16), { tier: "PREMIUM" });
    const timer = setTimeout(() => { void cancelUpload(q.user, q.id); }, 60);
    const r = await processNext(ctx(q.id, { policy: { ...FAST, heartbeatMs: 20 } }));
    clearTimeout(timer);
    expect(r?.outcome).toBe("lost");
    expect(await media(q.id)).toBeNull();
  });

  it("account deletion during processing revokes the job the same way", async () => {
    const q = await quarantined(readFileSync(F.valid));
    const r = await processNext(ctx(q.id, { hooks: { beforeFinalise: async () => { await db.$transaction((tx) => removePersonalData(tx, q.user.id, new Date(), postgresMediaStore)); } } }));
    expect(r?.outcome).toBe("lost");
    expect(await media(q.id)).toBeNull();
    expect(await db.holoMediaTombstone.count({ where: { mediaId: q.id } })).toBe(1);
  });

  it("reconciler removes stale generations and attempts of live media, and everything of rejected media, after the grace period only", async () => {
    const q = await quarantined(readFileSync(F.valid));
    expect((await processNext(ctx(q.id)))?.outcome).toBe("normalised");
    const job = (await media(q.id))!.holoJob!;
    const oldGen = randomUUID(), oldAttempt = randomUUID();
    await store.putObject("quarantine", quarantineKey(q.id, oldGen), Buffer.from("old"), { contentType: "video/mp4", metadata: {} });
    await store.putObject("processing", processingKey(q.id, oldAttempt, "normalised.mp4"), Buffer.from("old"), { contentType: "video/mp4", metadata: {} });
    expect((await reconcileOrphanBlobs(store, { graceMs: 60 * 60_000 })).staleAttemptsDeleted).toBe(0);
    const r = await reconcileOrphanBlobs(store, { graceMs: 0, now: new Date(Date.now() + 1000) });
    expect(r.staleAttemptsDeleted).toBeGreaterThanOrEqual(2);
    expect(await store.list("quarantine", attemptPrefix(q.id, oldGen))).toEqual([]);
    expect(await store.list("processing", attemptPrefix(q.id, oldAttempt))).toEqual([]);
    expect(await store.head("processing", processingKey(q.id, job.attemptId!, "normalised.mp4"))).not.toBeNull();
    const gen = (await media(q.id))!.uploadGeneration!;
    expect(await store.head("quarantine", quarantineKey(q.id, gen))).not.toBeNull();
  });
});

describe("HoloWish job guard (migration 20261222090000_holowish_worker)", () => {
  it("refuses unfenced, stale and out-of-order job changes; allows the outbox field without a fence", async () => {
    if (!haveFfmpeg) return;
    const q = await quarantined(readFileSync(F.valid));
    expect(await refused(db.$executeRaw`UPDATE "CardMedia" SET "holoStatus" = 'PROCESSING' WHERE id = ${q.id}::uuid`)).toBe("REFUSED");
    expect(await refused(db.$executeRaw`UPDATE "CardMedia" SET "holoStatus" = 'FAILED', "failureCode" = 'X_X' WHERE id = ${q.id}::uuid`)).toBe("REFUSED");
    expect(await refused(db.$executeRaw`UPDATE "HoloProcessingJob" SET fence = 5, "attemptId" = gen_random_uuid(), "leaseOwner" = 'x', "leaseExpiresAt" = now() + interval '1 minute' WHERE "mediaId" = ${q.id}::uuid`)).toBe("REFUSED");
    expect(await refused(db.$executeRaw`UPDATE "HoloProcessingJob" SET "notifiedAt" = now() WHERE "mediaId" = ${q.id}::uuid`)).toBe("OK");
    const c = await claimNext("guard", FAST, { mediaId: q.id });
    if (c?.kind !== "claimed") throw new Error("claim");
    const f = c.job.fence;
    expect(await refused(db.$executeRaw`UPDATE "HoloProcessingJob" SET fence = fence + 1, "attemptId" = gen_random_uuid(), "leaseOwner" = 'thief', "leaseExpiresAt" = now() + interval '1 minute' WHERE "mediaId" = ${q.id}::uuid`)).toBe("REFUSED"); // leased
    expect(await refused(fencedSql(f, (tx) => tx.$executeRaw`UPDATE "HoloProcessingJob" SET stage = 'RENDERED', intermediate = '{}'::jsonb, "stageCompletedAt" = now() WHERE "mediaId" = ${q.id}::uuid`))).toBe("REFUSED"); // skips NORMALISED
    expect(await refused(fencedSql(f, (tx) => tx.$executeRaw`UPDATE "HoloProcessingJob" SET "leaseOwner" = 'other' WHERE "mediaId" = ${q.id}::uuid`))).toBe("REFUSED");
    expect(await refused(fencedSql(f, (tx) => tx.$executeRaw`UPDATE "HoloProcessingJob" SET "attemptCount" = 0 WHERE "mediaId" = ${q.id}::uuid`))).toBe("REFUSED");
    expect(await refused(fencedSql(f, (tx) => tx.$executeRaw`UPDATE "HoloProcessingJob" SET stage = 'NORMALISED' WHERE "mediaId" = ${q.id}::uuid`))).toBe("REFUSED"); // needs facts (CHECK)
    expect(await refused(fencedSql(f, (tx) => tx.$executeRaw`UPDATE "HoloProcessingJob" SET stage = 'NORMALISED', intermediate = '{"a":1}'::jsonb, "stageCompletedAt" = now() WHERE "mediaId" = ${q.id}::uuid`))).toBe("OK");
    expect(await refused(fencedSql(f, (tx) => tx.$executeRaw`UPDATE "HoloProcessingJob" SET intermediate = '{"a":2}'::jsonb WHERE "mediaId" = ${q.id}::uuid`))).toBe("REFUSED"); // immutable
    expect(await refused(fencedSql(f, (tx) => tx.$executeRaw`UPDATE "CardMedia" SET "holoStatus" = 'READY' WHERE id = ${q.id}::uuid`))).toBe("REFUSED"); // not RENDERED (and no verified data)
    expect(await refused(fencedSql(f + BigInt(1), (tx) => tx.$executeRaw`UPDATE "HoloProcessingJob" SET "heartbeatAt" = now() WHERE "mediaId" = ${q.id}::uuid`))).toBe("REFUSED"); // wrong fence
    expect(await refused(fencedSql(f, (tx) => tx.$executeRaw`UPDATE "HoloProcessingJob" SET fence = 0 WHERE "mediaId" = ${q.id}::uuid`))).toBe("REFUSED");
  });
});
