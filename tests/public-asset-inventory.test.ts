import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { allCelebrations, celebrations, HERO_VIDEO_ENABLED } from "@/content/celebrations";
import { finalCtaArt } from "@/content/finalCta";
import { listActiveMusicTracks } from "@/modules/music/catalogue";
import { videoCardData } from "@/modules/templates/video-catalogue.data";

// Public asset inventory: every public file the site refers to exists and ships in the production image (.dockerignore does not
// exclude it), and every excluded public file is either unreferenced or on the explicit "switched off" list below.

const root = process.cwd();
const PREFIX = "(?:ar|art|models|music|brand|hero)";

/** .dockerignore rules (Docker semantics, simplified: `*` within a segment, `**` across, a matched directory excludes its contents). */
const rules = readFileSync(path.join(root, ".dockerignore"), "utf8").split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"))
  .map((l) => {
    const neg = l.startsWith("!");
    const pat = (neg ? l.slice(1) : l).replace(/^\/+|\/+$/g, "");
    const re = new RegExp(`^${pat.split("**").map((p) => p.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("[^/]*")).join(".*")}$`);
    return { neg, re };
  });
function excluded(rel: string): boolean {
  const parts = rel.split("/");
  let out = false;
  for (const r of rules) if (parts.some((_, i) => r.re.test(parts.slice(0, i + 1).join("/")))) out = !r.neg;
  return out;
}

const walk = (dir: string): string[] => readdirSync(dir).flatMap((n) => { const p = path.join(dir, n); return statSync(p).isDirectory() ? walk(p) : [p]; });
const sources = [...walk(path.join(root, "src")).filter((f) => /\.(ts|tsx|css)$/.test(f) && !f.includes(`${path.sep}generated${path.sep}`)), path.join(root, "public/site.webmanifest")];

/** Full literal public paths, and the static prefix of template paths (`/art/catalogue/${...}`). */
const literal = new Map<string, string>();
const prefixes = new Map<string, string>();
for (const f of sources) {
  const text = readFileSync(f, "utf8");
  for (const m of text.matchAll(new RegExp(`["'\`(](/${PREFIX}/[^"'\`)\\s]*)`, "g"))) {
    const v = m[1].split(/[?#]/)[0];
    const at = path.relative(root, f);
    if (v.includes("*")) continue; // a glob in a comment, not a reference
    if (v.includes("${")) prefixes.set(v.slice(0, v.indexOf("${")), at);
    else if (/\.[a-z0-9]+$/i.test(v)) literal.set(v, at);
    else prefixes.set(v.endsWith("/") ? v : `${v}/`, at);
  }
}

/** Referenced in source but deliberately not shipped (unmounted legacy hero stills). Approved video, music and CTA files must not be listed here. */
const SWITCHED_OFF = new Set([
  "/art/hero/snow-globe-mawica.webp", "/art/hero/snow-globe-mawica-sm.webp", "/art/hero/christmas-bg-desktop.webp", "/art/hero/christmas-bg-mobile.webp",
]);

describe("public asset inventory", () => {
  it("finds the references it is meant to check", () => {
    expect(literal.size).toBeGreaterThan(15);
    expect(literal.has("/ar/snow-globe.usdz")).toBe(true);
    expect([...prefixes.keys()]).toEqual(expect.arrayContaining(["/art/catalogue/", "/models/snow-globe/"]));
  });
  it("every referenced public file exists on disk", () => {
    // Held video cards keep their catalogue entries (with checksums) but, by design, not their media: it is kept outside the
    // repository and never published (docs/standard-video-cards). Those exact paths must be ABSENT; every other path must exist.
    const heldMedia = new Set(Object.values(videoCardData).filter((v) => v.status === "held")
      .flatMap((v) => [v.asset.video.src, v.asset.poster.src, ...(v.asset.light ? [v.asset.light.src] : []), ...(v.asset.share ? [v.asset.share.src] : [])]));
    expect(heldMedia.size).toBe(6);
    for (const p of heldMedia) expect(existsSync(path.join(root, "public", p)), p).toBe(false);
    const missing = [...literal.keys()].filter((p) => !heldMedia.has(p) && !existsSync(path.join(root, "public", p)));
    expect(missing).toEqual([]);
    for (const p of prefixes.keys()) expect(existsSync(path.join(root, "public", p)), p).toBe(true);
  });
  it("nothing the site uses is excluded from the production image", () => {
    const bad = [...literal].filter(([p]) => excluded(`public${p}`) && !SWITCHED_OFF.has(p)).map(([p, f]) => `${p} (${f})`);
    expect(bad).toEqual([]);
    for (const p of prefixes.keys()) expect(excluded(`public${p.slice(0, -1)}`), p).toBe(false);
    // the snow-globe AR and its CC BY credits ship
    for (const p of ["public/ar/snow-globe.usdz", "public/ar/snow-globe-still.usdz", "public/ar/snow-globe.usdz.json", "public/ar/snow-globe-still.usdz.json", "public/models/snow-globe/CREDITS.md", "public/ar/snow-globe-CREDITS.md"]) expect(excluded(p), p).toBe(false);
  });
  it("every excluded public file is unreferenced, or belongs to a switched-off feature", () => {
    const excludedFiles = walk(path.join(root, "public")).map((f) => path.relative(root, f).split(path.sep).join("/")).filter(excluded);
    expect(excludedFiles.length).toBeGreaterThan(0);
    const referenced = excludedFiles.map((f) => f.slice("public".length)).filter((p) => literal.has(p) && !SWITCHED_OFF.has(p));
    expect(referenced).toEqual([]);
    for (const p of SWITCHED_OFF) expect(excluded(`public${p}`), p).toBe(true); // keep the list honest
  });
  it("approved media ships, and hidden scenes stay hidden without dropping their files", () => {
    expect(listActiveMusicTracks().map((t) => t.id)).toEqual(["rise-and-shine", "snowflakes-and-lights", "snowlight-on-the-sleigh-path"]);
    expect(HERO_VIDEO_ENABLED).toBe(true);
    expect(celebrations.map((c) => c.id)).toEqual(["christmas"]);
    for (const c of allCelebrations) {
      expect(excluded(`public${c.video}`), c.video).toBe(false);
      expect(excluded(`public${c.poster}`), c.poster).toBe(false);
    }
    expect(allCelebrations.filter((c) => c.id !== "christmas").every((c) => !c.launch)).toBe(true);
    for (const a of [finalCtaArt.desktop.src, finalCtaArt.mobile.src]) expect(excluded(`public${a}`), a).toBe(false);
    const importers = sources.filter((f) => /from "@\/components\/landing\/Hero(Artwork|Backdrop)"|from "\.\/Hero(Artwork|Backdrop)"/.test(readFileSync(f, "utf8")));
    expect(importers).toEqual([]);
  });
});
