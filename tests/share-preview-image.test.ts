// SP3: the preview pictures. Artwork for every design, names in several scripts, and the public address: what it serves, refuses and never changes.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import sharp from "sharp";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET } from "@/app/(card)/c/[slug]/preview/[file]/route";
import { db } from "@/lib/db";
import { createCard, removeCard } from "@/modules/cards/service";
import { attachMedia, uploadPhoto } from "@/modules/media/service";
import { ART_VERSION, PLATES, PRIVATE_IMAGE, SURPRISE_IMAGE } from "@/modules/share-preview/artwork";
import { OCCASION_COPY, SHARE_OCCASIONS, occasionFor } from "@/modules/share-preview/copy";
import { cmapRanges, loadFonts } from "@/modules/share-preview/fonts";
import { RENDER_LIMITS, resetPreviewImages } from "@/modules/share-preview/image";
import { cardMetadata } from "@/modules/share-preview/metadata";
import * as render from "@/modules/share-preview/render";
import { sharePreviewSchema } from "@/modules/share-preview/schema";
import { saveOwnSharePreview } from "@/modules/share-preview/service";
import { ALL_TEMPLATE_KEYS } from "@/modules/templates/registry";
import { videoCardData } from "@/modules/templates/video-catalogue.data";
import type { VideoCardData } from "@/modules/templates/video-types";
import { SHARE, embeddedC2pa } from "@/modules/video-cards/import-core";

const { drawableName, publicFile, renderPreview } = render;
const SECRET = "SP3 private message";
const MAX = 300 * 1024;
const personalised = (o: Record<string, unknown> = {}) => sharePreviewSchema.parse({ mode: "PERSONALISED", consent: true, ...o });
const users: string[] = [];
async function owner() {
  const id = crypto.randomUUID();
  await db.user.create({ data: { id, name: "", email: `sp3.${id.slice(0, 8)}@sp3.example.test`, emailVerified: true } });
  users.push(id);
  return id;
}
async function card(ownerId: string, templateKey = "snow-globe", recipientName = "Sami") {
  const { slug } = await createCard({ templateKey: templateKey as never, recipientName, senderName: "Thilan", message: SECRET, musicTrackId: "none" as never, website: "" });
  await db.card.update({ where: { slug }, data: { ownerId } });
  return slug;
}
const get = (slug: string, file: string, headers: Record<string, string> = {}) => GET(new Request(`http://localhost/c/${slug}/preview/${file}`, { headers }), { params: Promise.resolve({ slug, file }) });
const body = async (r: Response) => Buffer.from(await r.arrayBuffer());
const isJpeg = async (b: Buffer) => { const m = await sharp(b).metadata(); expect([m.format, m.width, m.height]).toEqual(["jpeg", 1200, 630]); expect(b.length).toBeLessThan(MAX); };

/** The box around everything that differs from the empty plate (compressed the same way, so only the text counts). */
async function drawnBox(plate: string, jpg: Buffer) {
  const [a, b] = await Promise.all([sharp(publicFile(plate)).removeAlpha().jpeg({ quality: 84, mozjpeg: true }).toBuffer().then((x) => sharp(x).raw().toBuffer()), sharp(jpg).removeAlpha().raw().toBuffer()]);
  let [x0, y0, x1, y1] = [1200, 630, -1, -1];
  for (let i = 0; i < a.length; i += 3) if (Math.abs(a[i]! - b[i]!) + Math.abs(a[i + 1]! - b[i + 1]!) + Math.abs(a[i + 2]! - b[i + 2]!) > 150) { const p = i / 3, x = p % 1200, y = (p - x) / 1200; x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
  return { x0, y0, x1, y1 };
}

beforeEach(() => { vi.stubEnv("MAWICA_SHARE_PREVIEWS", "1"); resetPreviewImages(); });
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await db.card.deleteMany({ where: { message: SECRET } });
  await db.user.deleteMany({ where: { id: { in: users.splice(0) } } });
});

describe("artwork", () => {
  it("every scene and premium design has a 1200x630 plate, and nothing unused is shipped", async () => {
    const srcs = [...ALL_TEMPLATE_KEYS.map((k) => PLATES[k].src), SURPRISE_IMAGE, PRIVATE_IMAGE];
    for (const s of srcs) { const m = await sharp(publicFile(s)).metadata(); expect([m.width, m.height], s).toEqual([1200, 630]); }
    expect(readdirSync("public/art/share").map((f) => `/art/share/${f}`).sort()).toEqual([...srcs].sort());
  });

  it("every video card that can be sent has its own signed picture; held cards have none", async () => {
    for (const v of Object.values(videoCardData) as VideoCardData[]) {
      if (v.status === "held") { expect(v.asset.share, v.key).toBeUndefined(); continue; }
      const b = readFileSync(publicFile(v.asset.share!.src));
      await isJpeg(b);
      expect(b.length).toBeLessThanOrEqual(SHARE.maxBytes);
      expect(embeddedC2pa(b), v.key).toMatchObject({ store: true, leonardo: true, mawica: true });
    }
  });

  it("the credentials reader does not find any in a plain JPEG", async () => {
    expect(embeddedC2pa(readFileSync(publicFile(PRIVATE_IMAGE)))).toMatchObject({ store: false, leonardo: false, mawica: false });
  });
});

describe("drawing", () => {
  const NAMES = ["Sami", "Al", "Bartholomew-Alexandrina Featherstonehaug", "W".repeat(40), "ශ්‍රීමති ක්‍රිෂාන්ති පෙරේරා", "தமிழ்ச்செல்வி", "श्रीमती क्षत्रिय", "محمد عبد الرحمن", "Zoë Nguyễn", "<b>&\"'</b>", "Sami 🎄👨‍👩‍👧"];

  it.each(ALL_TEMPLATE_KEYS.map((k) => [k]))("%s: text stays in its box and the file is small", async (k) => {
    const plate = PLATES[k];
    const jpg = await renderPreview({ plate, greeting: OCCASION_COPY[occasionFor(k)].greeting, name: "Bartholomew-Alexandrina Featherstonehaug" });
    await isJpeg(jpg);
    const box = await drawnBox(plate.src, jpg);
    expect(box.x1).toBeGreaterThan(300);
    expect(box.x0).toBeGreaterThanOrEqual(plate.text.left - 2);
    expect(box.x1).toBeLessThanOrEqual(plate.text.left + plate.text.width + 2);
    expect(box.y0).toBeGreaterThanOrEqual(plate.text.top - 2);
    expect(box.y1).toBeLessThanOrEqual(plate.text.top + plate.text.height + 2);
  });

  it("names in every supported script, very short and very long, are drawn inside the box", async () => {
    const plate = PLATES["snow-globe"], blank = await drawnBox(plate.src, await renderPreview({ plate, greeting: "Merry Christmas", name: "漢" }));
    for (const name of NAMES) {
      const jpg = await renderPreview({ plate, greeting: "Merry Christmas", name });
      const b = await drawnBox(plate.src, jpg);
      expect(b.y1 - b.y0, name).toBeGreaterThan(blank.y1 - blank.y0); // a second line of text is really there
      expect(b.x1, name).toBeLessThanOrEqual(566);
      expect(b.y1, name).toBeLessThanOrEqual(502);
    }
  });

  it("every occasion's greeting fits", async () => {
    for (const o of SHARE_OCCASIONS) expect((await drawnBox(PLATES["lumis-wish"].src, await renderPreview({ plate: PLATES["lumis-wish"], greeting: OCCASION_COPY[o].greeting, name: "Sami" }))).x1, o).toBeLessThanOrEqual(566);
  });

  it("a Sinhala conjunct is shaped, not drawn as separate letters", async () => {
    const plate = PLATES["snow-globe"], at = async (name: string) => (await renderPreview({ plate, greeting: "Merry Christmas", name })).toString("base64");
    expect(await at("ශ්‍රී")).not.toBe(await at("ශ්රී"));
  });

  it("leaves out emoji, and leaves out a whole name it has no letters for", async () => {
    const has = await loadFonts();
    expect(drawableName("Sami 🎄👨‍👩‍👧", has)).toBe("Sami");
    expect(drawableName("ශ්‍රීමති", has)).toBe("ශ්‍රීමති");
    for (const n of ["漢字", "Sami 漢", "สมชาย", "🎄", "", "\u200D"]) expect(drawableName(n, has), n).toBeNull();
    expect(cmapRanges(readFileSync("assets/share-fonts/NotoSerifSinhala.ttf")).some(([a, z]) => a <= 0x0dc1 && z >= 0x0dc1)).toBe(true);
  });

  it("ships the font licences with the fonts", () => {
    for (const f of ["fraunces", "notoserifsinhala", "notoseriftamil", "notoserifdevanagari", "notosansarabic"]) expect(readFileSync(join("assets/share-fonts", `OFL-${f}.txt`), "utf8")).toMatch(/SIL OPEN FONT LICENSE/i);
  });
});

describe("the public address", () => {
  it("the page's tags name the picture, its size and alt text, and the address works", async () => {
    const o = await owner(), slug = await card(o);
    await saveOwnSharePreview(o, slug, personalised());
    const m = await cardMetadata(slug, [{ url: new URL("http://localhost/generic.png") }] as never);
    const url = `/c/${slug}/preview/1-${ART_VERSION}.jpg`;
    expect(m.openGraph!.images).toEqual([{ url, width: 1200, height: 630, alt: "Merry Christmas, Sami!", type: "image/jpeg" }]);
    expect(m.twitter!.images).toEqual(m.openGraph!.images);
    const r = await get(slug, url.split("/").pop()!);
    expect([r.status, r.headers.get("content-type"), r.headers.get("cache-control"), r.headers.get("x-content-type-options")]).toEqual([200, "image/jpeg", "public, no-cache", "nosniff"]);
    const b = await body(r);
    await isJpeg(b);
    expect((await sharp(b).metadata()).exif).toBeUndefined();
    const again = await get(slug, `1-${ART_VERSION}.jpg`, { "if-none-match": r.headers.get("etag")! });
    expect(again.status).toBe(304);
  });

  it("surprise and private send finished pictures with nothing personal in them", async () => {
    const o = await owner(), slug = await card(o);
    await saveOwnSharePreview(o, slug, { mode: "SURPRISE", showSender: true, consent: true });
    expect(await body(await get(slug, "1-1.jpg"))).toEqual(readFileSync(publicFile(SURPRISE_IMAGE)));
    await saveOwnSharePreview(o, slug, { mode: "PRIVATE" });
    expect(await body(await get(slug, "2-1.jpg"))).toEqual(readFileSync(publicFile(PRIVATE_IMAGE)));
  });

  it("a changed choice moves the address and the old one stops working", async () => {
    const o = await owner(), slug = await card(o);
    await saveOwnSharePreview(o, slug, personalised());
    await saveOwnSharePreview(o, slug, { mode: "PRIVATE" });
    expect((await get(slug, "1-1.jpg")).status).toBe(404);
    expect((await get(slug, "2-1.jpg")).status).toBe(200);
  });

  it("video cards send the signed file byte for byte, or the envelope when this build may not serve that card", async () => {
    const o = await owner(), slug = await card(o, "birthday-surprise", "Sarah");
    await saveOwnSharePreview(o, slug, personalised());
    const share = (videoCardData["birthday-surprise"] as VideoCardData).asset.share!;
    expect(await body(await get(slug, "1-1.jpg"))).toEqual(readFileSync(publicFile(share.src)));
    const v = videoCardData["birthday-surprise"] as VideoCardData, was = v.status;
    try { v.status = "held"; expect(await body(await get(slug, "1-1.jpg"))).toEqual(readFileSync(publicFile(PRIVATE_IMAGE))); } finally { v.status = was; }
  });

  it("the photo appears only when the owner ticked it", async () => {
    const o = await owner(), slug = await card(o, "lumis-wish-cinema");
    const png = await sharp({ create: { width: 600, height: 500, channels: 3, background: "#00ff00" } }).png().toBuffer();
    const { id: cardId } = await db.card.findUniqueOrThrow({ where: { slug }, select: { id: true } });
    const m = await uploadPhoto({ id: o }, { contentType: "image/png", bytes: png, ip: "203.0.113.9" });
    await db.$transaction((tx) => attachMedia(tx, { mediaId: m.id, ownerId: o, cardId, templateKey: "lumis-wish-cinema" }));
    const green = async (file: string) => { const [r, g, b] = await sharp(await body(await get(slug, file))).extract({ left: 890, top: 300, width: 1, height: 1 }).raw().toBuffer(); return g! > 200 && r! < 80 && b! < 80; };
    await saveOwnSharePreview(o, slug, personalised());
    expect(await green("1-1.jpg")).toBe(false);
    await saveOwnSharePreview(o, slug, personalised({ includePhoto: true }));
    expect(await green("2-1.jpg")).toBe(true);
    expect(JSON.stringify(await cardMetadata(slug, undefined))).not.toContain(m.id);
  });

  it("no settings, removed, unknown, malformed, switched off and restore-locked cards serve no picture", async () => {
    const o = await owner(), slug = await card(o), plain = await card(o), gone = await card(o);
    await saveOwnSharePreview(o, slug, personalised());
    await saveOwnSharePreview(o, gone, personalised());
    await get(gone, "1-1.jpg"); // drawn once, so it is in memory
    await removeCard(gone, "test");
    for (const [s, f] of [[plain, "1-1.jpg"], [gone, "1-1.jpg"], ["zzzzzzzzzzzz", "1-1.jpg"], ["../../etc", "1-1.jpg"], [slug, "0-1.jpg"], [slug, "2-1.jpg"], [slug, "1.jpg"], [slug, "1-1.png"], [slug, "../1-1.jpg"], [slug, "1-1.jpg.exe"], [slug, "99999999999-1.jpg"]] as const) {
      const r = await get(s, f);
      expect([r.status, r.headers.get("cache-control")], `${s} ${f}`).toEqual([404, "no-store"]);
    }
    vi.stubEnv("MAWICA_RESTORE_LOCK", "1");
    expect((await get(slug, "1-1.jpg")).status).toBe(503);
    vi.stubEnv("MAWICA_RESTORE_LOCK", "0");
    vi.stubEnv("MAWICA_SHARE_PREVIEWS", "0");
    expect((await get(slug, "1-1.jpg")).status).toBe(404);
  });

  it("a visit changes nothing in the database", async () => {
    const o = await owner(), slug = await card(o);
    await saveOwnSharePreview(o, slug, personalised());
    const state = async () => JSON.stringify([await db.card.findUnique({ where: { slug }, include: { sharePreview: true } }), await db.ledgerEntry.count({ where: { account: { userId: o } } }), await db.rateLimit.count({ where: { key: { contains: "share" } } })]);
    const before = await state();
    for (let i = 0; i < 5; i++) await get(slug, "1-1.jpg", { "user-agent": "WhatsApp/2.22" });
    expect(await state()).toBe(before);
  });
});

describe("protection", () => {
  it("many requests at once for one card draw it once", async () => {
    const o = await owner(), slug = await card(o);
    await saveOwnSharePreview(o, slug, personalised());
    const spy = vi.spyOn(render, "renderPreview");
    const all = await Promise.all(Array.from({ length: 12 }, () => get(slug, "1-1.jpg")));
    expect(all.every((r) => r.status === 200 && r.headers.get("etag") === all[0]!.headers.get("etag"))).toBe(true);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("too much drawing at once, or a failure, sends the envelope uncached; the next visit draws the real picture", async () => {
    const o = await owner(), n = RENDER_LIMITS.parallel + RENDER_LIMITS.waiting + 3;
    const slugs = await Promise.all(Array.from({ length: n }, (_, i) => card(o, "snow-globe", `Name ${i}`)));
    for (const s of slugs) await saveOwnSharePreview(o, s, personalised());
    const rs = await Promise.all(slugs.map((s) => get(s, "1-1.jpg")));
    const busy = rs.filter((r) => r.headers.get("cache-control") === "no-store");
    expect(rs.every((r) => r.status === 200)).toBe(true);
    expect(busy).toHaveLength(3);
    expect(busy[0]!.headers.get("etag")).toBeNull();
    expect(await body(busy[0]!)).toEqual(readFileSync(publicFile(PRIVATE_IMAGE)));
    expect((await get(slugs[rs.indexOf(busy[0]!)]!, "1-1.jpg")).headers.get("cache-control")).toBe("public, no-cache");

    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    resetPreviewImages();
    vi.spyOn(render, "renderPreview").mockRejectedValueOnce(new Error(`boom ${slugs[0]} Name 0`));
    expect((await get(slugs[0]!, "1-1.jpg")).headers.get("cache-control")).toBe("no-store");
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/Name 0|boom/);
    expect((await get(slugs[0]!, "1-1.jpg")).headers.get("cache-control")).toBe("public, no-cache");
  });
});

it("the fonts and artwork are in the server bundle's file list", async () => {
  const { default: config } = await import("../next.config");
  expect(config.outputFileTracingIncludes).toEqual({ "/c/[slug]/preview/[file]": ["./assets/share-fonts/*"] });
  expect(existsSync("assets/share-fonts/Fraunces-Italic.ttf")).toBe(true);
  expect(readFileSync(".dockerignore", "utf8")).not.toMatch(/^(assets|public\/art\/share)/m);
});
