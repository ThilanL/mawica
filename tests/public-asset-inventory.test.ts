import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { allCelebrations, celebrations, HERO_VIDEO_ENABLED } from "@/content/celebrations";
import { finalCtaArt } from "@/content/finalCta";
import { listActiveMusicTracks } from "@/modules/music/catalogue";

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

/** Referenced in source but deliberately not shipped, because the feature that would load them is switched off (asserted below). */
const SWITCHED_OFF = new Set([
  // Music off pending rights evidence (every catalogue track inactive).
  "/music/rise-and-shine.mp3", "/music/snowflakes-and-lights.mp3", "/music/snowlight-on-the-sleigh-path.mp3",
  // Hero video off pending rights evidence; Birthday and Wedding scenes hidden.
  "/art/hero/videos/christmas.mp4", "/art/hero/videos/birthday.mp4", "/art/hero/videos/wedding.mp4",
  "/art/hero/videos/birthday-poster.webp", "/art/hero/videos/wedding-poster.webp",
  // Legacy hero config, used only by the unmounted HeroArtwork/HeroBackdrop and the (production-404) lab.
  "/art/hero/snow-globe-mawica.webp", "/art/hero/snow-globe-mawica-sm.webp", "/art/hero/christmas-bg-desktop.webp", "/art/hero/christmas-bg-mobile.webp",
]);

describe("public asset inventory", () => {
  it("finds the references it is meant to check", () => {
    expect(literal.size).toBeGreaterThan(15);
    expect(literal.has("/ar/snow-globe.usdz")).toBe(true);
    expect([...prefixes.keys()]).toEqual(expect.arrayContaining(["/art/catalogue/", "/models/snow-globe/"]));
  });
  it("every referenced public file exists on disk", () => {
    const missing = [...literal.keys()].filter((p) => !existsSync(path.join(root, "public", p)));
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
  it("the switched-off features really are off", () => {
    expect(listActiveMusicTracks()).toEqual([]);
    expect(HERO_VIDEO_ENABLED).toBe(false);
    for (const c of celebrations) expect(excluded(`public${c.poster}`), c.poster).toBe(false);
    expect(allCelebrations.filter((c) => SWITCHED_OFF.has(c.poster)).every((c) => !c.launch)).toBe(true);
    for (const a of [finalCtaArt.desktop.src, finalCtaArt.mobile.src]) expect(excluded(`public${a}`), a).toBe(false);
    const importers = sources.filter((f) => /from "@\/components\/landing\/Hero(Artwork|Backdrop)"|from "\.\/Hero(Artwork|Backdrop)"/.test(readFileSync(f, "utf8")));
    expect(importers).toEqual([]);
  });
});
