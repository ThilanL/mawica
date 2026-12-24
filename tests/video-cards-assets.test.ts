/**
 * Video card media on disk: every catalogued asset exists, matches its checksum, is real media (not a Git LFS pointer), is a
 * fast-start MP4 within budget, and the LFS delivery path (attributes, CI checkout, Docker guard) is in place. No ffmpeg needed.
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { videoCardData } from "@/modules/templates/video-catalogue.data";
import type { VideoCardData } from "@/modules/templates/video-types";
import { ORIGINAL_MAX_BYTES, embeddedC2pa } from "@/modules/video-cards/import-core";

const PUBLIC = join(process.cwd(), "public");
const catalogued = Object.values(videoCardData) as VideoCardData[];
/** Cards whose media is in the repository: every card except held ones (held media is kept outside Git and never published). */
const all = catalogued.filter((v) => v.status !== "held");
const held = catalogued.filter((v) => v.status === "held");
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

/** Top-level MP4 box types in file order. */
function boxes(b: Buffer): string[] {
  const out: string[] = [];
  let off = 0;
  while (off + 8 <= b.length && out.length < 50) {
    let size = b.readUInt32BE(off);
    const type = b.toString("latin1", off + 4, off + 8);
    if (size === 1) size = Number(b.readBigUInt64BE(off + 8));
    if (size === 0) size = b.length - off;
    if (size < 8) break;
    out.push(type);
    off += size;
  }
  return out;
}

describe("video card assets", () => {
  it.each(all.map((v) => [v.key, v] as const))("%s: video is the unmodified Leonardo original (content credentials intact), fast start, matching the catalogue", (_k, v) => {
    const p = join(PUBLIC, v.asset.video.src);
    expect(existsSync(p)).toBe(true);
    const b = readFileSync(p);
    expect(b.subarray(0, 40).toString("latin1")).not.toMatch(/^version https:\/\/git-lfs/); // run `git lfs pull` if this fails
    const order = boxes(b);
    expect(order[0]).toBe("ftyp");
    expect(order.indexOf("moov")).toBeGreaterThan(-1);
    expect(order.indexOf("moov")).toBeLessThan(order.indexOf("mdat")); // +faststart: playback starts before the whole file arrives
    expect(b.length).toBe(v.asset.video.bytes);
    expect(sha(b)).toBe(v.asset.video.sha256);
    expect(b.length).toBeGreaterThan(1_000_000);
    expect(b.length).toBeLessThanOrEqual(ORIGINAL_MAX_BYTES);
    // Leonardo.Ai Terms 5.2(i): the original as it is, never a re-encode, so its signed C2PA manifest is untouched
    expect([v.asset.video.sha256, v.asset.video.bytes]).toEqual([v.asset.source.sha256, v.asset.source.bytes]);
    expect(embeddedC2pa(b)).toEqual({ store: true, leonardo: true, mawica: false, fastStart: true });
    expect(v.asset.video.src).toBe(`/art/cards/video/${v.key}/v${v.asset.version}/card.mp4`);
    expect(v.asset.width).toBe(768);
    expect(v.asset.height).toBe(1344); // source aspect ratio kept: no upscale, no 9:16 crop
  });

  it.each(all.map((v) => [v.key, v] as const))("%s: poster is a 480×840 WebP under 150 KB", async (_k, v) => {
    const p = join(PUBLIC, v.asset.poster.src);
    const b = readFileSync(p);
    expect(sha(b)).toBe(v.asset.poster.sha256);
    expect(b.length).toBeLessThanOrEqual(150 * 1024);
    const m = await sharp(b).metadata();
    expect([m.format, m.width, m.height]).toEqual(["webp", 480, 840]);
    // derived from the original: carries its content credentials forward (Leonardo manifest as the parent ingredient)
    expect(embeddedC2pa(b)).toMatchObject({ store: true, leonardo: true, mawica: true });
  });

  it.each(all.map((v) => [v.key, v] as const))("%s: light rendition is a real fast-start MP4, about a quarter of the full file", (_k, v) => {
    const l = v.asset.light;
    expect(l).not.toBeNull();
    const b = readFileSync(join(PUBLIC, l!.src));
    expect(b.subarray(0, 40).toString("latin1")).not.toMatch(/^version https:\/\/git-lfs/);
    const order = boxes(b);
    expect(order.indexOf("moov")).toBeLessThan(order.indexOf("mdat"));
    expect(embeddedC2pa(b)).toEqual({ store: true, leonardo: true, mawica: true, fastStart: true });
    expect(b.length).toBe(l!.bytes);
    expect(sha(b)).toBe(l!.sha256);
    expect(l!.src).toBe(`/art/cards/video/${v.key}/v${v.asset.version}/card-light.mp4`);
    expect([l!.width, l!.height]).toEqual([480, 840]); // same 4:7 frame as the full video, never cropped
    expect(l!.width / l!.height).toBeCloseTo(v.asset.width / v.asset.height, 3);
    expect(b.length).toBeLessThanOrEqual(1_300_000);
    expect(b.length).toBeLessThan(v.asset.video.bytes / 2.5);
    // about 1 Mbps over the clip: a 1.6 Mbps connection plays it without stalling
    expect((b.length * 8) / v.asset.durationSec / 1e6).toBeLessThan(1.3);
  });

  it("held cards' media (video, light file, poster) is not in the repository at all", () => {
    expect(held.map((v) => v.key).sort()).toEqual(["birthday-grand-prix", "birthday-superhero"]);
    for (const v of held) {
      for (const f of [v.asset.video, v.asset.poster, v.asset.light!]) expect(existsSync(join(PUBLIC, f.src)), f.src).toBe(false);
      expect(existsSync(join(PUBLIC, "art/cards/video", v.key)), v.key).toBe(false);
    }
  });

  it("no stray or unreferenced files under public/art/cards/video", () => {
    const referenced = new Set(all.flatMap((v) => [v.asset.video.src, v.asset.poster.src, ...(v.asset.light ? [v.asset.light.src] : []), ...(v.asset.share ? [v.asset.share.src] : [])]));
    const walk = (d: string): string[] => readdirSync(d).flatMap((f) => (statSync(join(d, f)).isDirectory() ? walk(join(d, f)) : [join(d, f)]));
    const files = walk(join(PUBLIC, "art/cards/video")).map((f) => f.slice(PUBLIC.length));
    expect(files.sort()).toEqual([...referenced].sort());
  });
});

describe("Git LFS delivery path", () => {
  it("tracks card videos with LFS (posters stay in Git)", () => {
    const attrs = readFileSync(".gitattributes", "utf8");
    expect(attrs).toMatch(/^public\/art\/cards\/video\/\*\*\/\*\.mp4 filter=lfs diff=lfs merge=lfs -text$/m);
    expect(attrs).not.toMatch(/\.webp.*filter=lfs/);
  });
  it.each(["ci.yml", "deploy-staging.yml", "deploy-production.yml"])("%s checks out LFS content through the LFS cache", (f) => {
    const y = readFileSync(join(".github/workflows", f), "utf8");
    const checkouts = y.split("\n").filter((l) => l.includes("actions/checkout@")).length;
    expect(checkouts).toBeGreaterThan(0);
    // every checkout is followed by the cached LFS restore: object list, actions/cache of .git/lfs keyed on it, git lfs pull
    expect((y.match(/- uses: actions\/cache@[0-9a-f]{40} # v\d/g) ?? []).length).toBe(checkouts);
    expect((y.match(/^\s+path: \.git\/lfs$/gm) ?? []).length).toBe(checkouts);
    expect((y.match(/key: lfs-\$\{\{ hashFiles\('\.lfs-assets-id'\) \}\}/g) ?? []).length).toBe(checkouts);
    expect((y.match(/run: git lfs pull && rm \.lfs-assets-id$/gm) ?? []).length).toBe(checkouts);
    expect(y.indexOf("git lfs ls-files --long")).toBeLessThan(y.indexOf("actions/cache@"));
    expect(y.indexOf("actions/cache@")).toBeLessThan(y.indexOf("git lfs pull"));
  });
  it("the Docker build refuses LFS pointer files", () => {
    const d = readFileSync("Dockerfile", "utf8");
    const build = d.slice(d.indexOf("FROM deps AS build"), d.indexOf("npm run build"));
    expect(build).toMatch(/git-lfs/);
    expect(build).toMatch(/exit 1/);
  });
});
