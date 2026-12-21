// HW4-B5: the whole local HoloWish flow through the real route handlers and the real isolated-worker code path:
//   upload (initiate, chunks, complete) -> process (normalise, then AI matting + renditions with real FFmpeg and the pinned ONNX model)
//   -> READY -> owner preview (authorised delivery) -> publish (POST /api/cards, existing wallet) -> anonymous retrieval with Range.
// Session mocked, filesystem store, real test database. No Azure, no network.
//
// Requirements (otherwise the suite is SKIPPED with the reason printed; a skip is not a pass):
//   * FFmpeg/FFprobe; * the pinned weights in storage/holowish-models; * the licensed QA clip storage/holowish-testclips/02-waving.mp4.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { db } from "@/lib/db";
import { entitleWithPass } from "./helpers/holowish-fixtures";
import { HOLO_CONSENT } from "@/modules/holowish/consent";
import { filesystemHoloStore } from "@/modules/holowish/store-fs";
import { verifyManifest } from "@/modules/holowish/manifest";
import { processNext } from "@/modules/holowish/worker/worker";
import { WORKER_POLICY } from "@/modules/holowish/worker/jobs";
import { configuredTools } from "@/modules/holowish/worker/tools";
import { HOLO_MODELS } from "@/modules/holowish/worker/models";
import { walletSummary } from "@/modules/wallet/wallet";
import { getPublishedCard } from "@/modules/cards/service";

const session = vi.hoisted(() => ({ user: null as null | { id: string; email: string; emailVerified: boolean } }));
vi.mock("@/modules/auth/session", () => ({ getRequestUser: async () => session.user, getSessionUser: async () => session.user }));
const root = mkdtempSync(path.join(tmpdir(), "holo-e2e-test-"));
vi.hoisted(() => { process.env.MAWICA_HOLOWISH_UPLOADS = "on"; process.env.MAWICA_HOLOWISH_PUBLISHING = "on"; });
process.env.MAWICA_HOLOWISH_FS_ROOT = path.join(root, "store");

import { POST as initiateRoute } from "@/app/api/holowish/uploads/route";
import { GET as statusRoute } from "@/app/api/holowish/uploads/[id]/route";
import { PUT as chunkRoute } from "@/app/api/holowish/uploads/[id]/chunks/[index]/route";
import { POST as completeRoute } from "@/app/api/holowish/uploads/[id]/complete/route";
import { POST as cardsPost } from "@/app/api/cards/route";
import { GET as mediaGet } from "@/app/api/holowish/media/[id]/[rendition]/route";

const tools = configuredTools({});
const haveFfmpeg = existsSync(tools.ffmpeg) && existsSync(tools.ffprobe);
const MODELS = path.join(process.cwd(), "storage/holowish-models");
const CLIP = path.join(process.cwd(), "storage/holowish-testclips/02-waving.mp4");
const haveModels = Object.values(HOLO_MODELS).filter((m) => m.role === "production").every((m) => existsSync(path.join(MODELS, m.file)));
const haveClip = existsSync(CLIP);
const media = haveFfmpeg && haveModels && haveClip;
if (!media) console.warn(`[holowish-e2e] SKIPPED (not executed): ffmpeg=${haveFfmpeg} models=${haveModels} clip=${haveClip}`);

const ORIGIN = "http://localhost:3000";
const users: string[] = [];
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
let fixture = "";

beforeAll(() => {
  if (!media) return;
  mkdirSync(path.join(root, "scratch"), { recursive: true });
  fixture = path.join(root, "waving.mp4");
  // The QA clip has no audio: add a tone so audio passthrough is exercised end to end.
  execFileSync(tools.ffmpeg, ["-v", "error", "-y", "-i", CLIP, "-f", "lavfi", "-i", "sine=f=440:sample_rate=48000", "-t", "4.8", "-map", "0:v", "-map", "1:a", "-c:v", "copy", "-c:a", "aac", "-shortest", fixture]);
}, 120_000);
afterAll(async () => {
  const ids = (await db.cardMedia.findMany({ where: { ownerId: { in: users } }, select: { id: true } })).map((m) => m.id);
  await db.card.deleteMany({ where: { ownerId: { in: users } } });
  await db.user.deleteMany({ where: { id: { in: users } } });
  await db.holoMediaTombstone.deleteMany({ where: { mediaId: { in: ids } } });
  await db.auditLog.deleteMany({ where: { action: { startsWith: "holowish." } } });
  await db.rateLimit.deleteMany();
  delete process.env.MAWICA_HOLOWISH_PUBLISHING;
  await db.$disconnect();
  rmSync(root, { recursive: true, force: true });
});

const req = (url: string, init: RequestInit & { headers?: Record<string, string> } = {}) =>
  new Request(`${ORIGIN}${url}`, { ...init, headers: { origin: ORIGIN, "x-forwarded-for": "198.18.0.7", ...(init.headers ?? {}) } });

describe.skipIf(!media)("HoloWish end to end (real FFmpeg and model)", () => {
  it("upload -> process -> READY -> preview -> publish -> retrieve verified media", async () => {
    await db.rateLimit.deleteMany();
    const id = randomUUID();
    const u = { id, email: `${id}@holo-e2e.example.test`, emailVerified: true };
    await db.user.create({ data: { id, name: "", email: u.email, emailVerified: true } });
    users.push(id);
    await entitleWithPass(u); // HW7: HoloWish needs a paid entitlement before any upload is processed (one sandbox AUD 2.99 pass)
    session.user = u;
    const file = readFileSync(fixture);

    // 1. Upload through the routes.
    const init = await initiateRoute(req("/api/holowish/uploads", { method: "POST", headers: { "content-type": "application/json", "idempotency-key": randomUUID().replace(/-/g, "") }, body: JSON.stringify({ tier: "PREMIUM", contentType: "video/mp4", byteSize: file.length, consent: { version: HOLO_CONSENT.version, accepted: true } }) }));
    expect(init.status).toBe(201);
    const view = await init.json();
    expect(view.stage).toBe("uploading");
    for (let i = 0; i < view.chunkCount; i++) {
      const part = file.subarray(i * view.chunkSize, Math.min(file.length, (i + 1) * view.chunkSize));
      const r = await chunkRoute(req(`/api/holowish/uploads/${view.id}/chunks/${i}`, { method: "PUT", headers: { "content-type": "application/octet-stream", "content-length": String(part.length) }, body: part }), { params: Promise.resolve({ id: view.id, index: String(i) }) });
      expect(r.status).toBe(204);
    }
    const done = await completeRoute(req(`/api/holowish/uploads/${view.id}/complete`, { method: "POST" }), { params: Promise.resolve({ id: view.id }) });
    expect(done.status).toBe(202);
    expect((await done.json()).stage).toBe("queued");

    // 2. Process: the isolated worker code path (normalise, then matting + renditions), outside any route.
    const ctx = { store: filesystemHoloStore(path.join(root, "store")), tools, env: { MAWICA_HOLOWISH_PROCESSING: "on" }, mediaId: view.id, tmpRoot: path.join(root, "scratch"), policy: { ...WORKER_POLICY, backoffMs: [0, 0, 0], heartbeatMs: 10_000 }, workerId: "e2e", modelsDir: MODELS };
    expect((await processNext(ctx))?.outcome).toBe("normalised");
    expect((await processNext(ctx))?.outcome).toBe("rendered");

    // 3. READY with a verified preview in the owner-only status view.
    const st = await (await statusRoute(req(`/api/holowish/uploads/${view.id}`), { params: Promise.resolve({ id: view.id }) })).json();
    expect(st).toMatchObject({ status: "READY", stage: "ready", attached: false });
    expect(st.preview.flat).toBe(`/api/holowish/media/${view.id}/flat.mp4`);
    const row = await db.cardMedia.findUniqueOrThrow({ where: { id: view.id } });
    const manifest = verifyManifest(row)!;
    expect(manifest).not.toBeNull();

    // 4. Preview: the owner can fetch every verified rendition, byte-identical to the manifest; a stranger cannot.
    for (const name of ["holo.mp4", "holo-light.mp4", "flat.mp4", "poster.webp"] as const) {
      const r = await mediaGet(req(`/api/holowish/media/${view.id}/${name}`), { params: Promise.resolve({ id: view.id, rendition: name }) });
      expect(r.status).toBe(200);
      expect(sha(Buffer.from(await r.arrayBuffer()))).toBe(manifest.renditions[name].sha256);
    }
    session.user = null;
    expect((await mediaGet(req(`/api/holowish/media/${view.id}/flat.mp4`), { params: Promise.resolve({ id: view.id, rendition: "flat.mp4" }) })).status).toBe(404);

    // 5. Publish through the existing card route and wallet.
    session.user = u;
    const before = await walletSummary(u);
    const pub = await cardsPost(req("/api/cards", { method: "POST", headers: { "content-type": "application/json", "idempotency-key": randomUUID().replace(/-/g, "") }, body: JSON.stringify({ templateKey: "holowish-premium", recipientName: "Ava", senderName: "Sam", message: "Happy birthday!", musicTrackId: "none", mediaId: view.id, website: "" }) }));
    expect(pub.status).toBe(201);
    const { slug } = await pub.json();
    const after = await walletSummary(u);
    expect(after.premium.passes).toBe(before.premium.passes - 1); // HW7: the purchased pass pays (existing pass rule: the pass alone)
    expect(after.premium.welcomeCredit).toBe(before.premium.welcomeCredit); // the welcome credit is never used for HoloWish
    expect((await getPublishedCard(slug))?.media).toMatchObject({ id: view.id, kind: "HOLO_VIDEO" });

    // 6. Retrieve as the recipient (no session): ranged and whole, verified against the manifest.
    session.user = null;
    const flat = manifest.renditions["flat.mp4"];
    const part = await mediaGet(req(`/api/holowish/media/${view.id}/flat.mp4`, { headers: { range: "bytes=0-65535" } }), { params: Promise.resolve({ id: view.id, rendition: "flat.mp4" }) });
    expect(part.status).toBe(206);
    expect(part.headers.get("content-range")).toBe(`bytes 0-65535/${flat.bytes}`);
    const head = Buffer.from(await part.arrayBuffer());
    expect(head.subarray(4, 8).toString("latin1")).toBe("ftyp"); // a real MP4, faststart
    const whole = await mediaGet(req(`/api/holowish/media/${view.id}/flat.mp4`), { params: Promise.resolve({ id: view.id, rendition: "flat.mp4" }) });
    const all = Buffer.from(await whole.arrayBuffer());
    expect(sha(all)).toBe(flat.sha256);
    expect(all.subarray(0, 65536).equals(head)).toBe(true);
  }, 300_000);
});
