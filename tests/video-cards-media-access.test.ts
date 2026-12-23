/**
 * Direct media URLs for Standard video cards (VC6A): held cards are never served, rights-unverified cards are not served by public
 * (production) builds, and only files the catalogue references are served at all. Two layers: the proxy answers 404
 * (src/proxy.ts) and the image build leaves the files out (scripts/video-media-prune.mts, Dockerfile).
 */
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { proxy } from "@/proxy";
import { allowsUnverifiedMedia, isBlockedVideoMediaPath, servableVideoMediaPaths } from "@/modules/templates/availability";
import { videoCardData } from "@/modules/templates/video-catalogue.data";
import type { VideoCardData } from "@/modules/templates/video-types";

const all = Object.values(videoCardData) as VideoCardData[];
const held = all.filter((v) => v.status === "held");
const available = all.filter((v) => v.status === "available");
const filesOf = (v: VideoCardData) => [v.asset.video.src, v.asset.poster.src, ...(v.asset.light ? [v.asset.light.src] : []), ...(v.asset.share ? [v.asset.share.src] : [])];
const PROD = { NODE_ENV: "production" } as const;

describe("which video media a build may serve", () => {
  it("held cards are Birthday Superhero and Birthday Grand Prix, and they stay held", () => {
    expect(held.map((v) => v.key).sort()).toEqual(["birthday-grand-prix", "birthday-superhero"]);
  });
  it("a production build allows no unverified media; staging and local development do", () => {
    expect(allowsUnverifiedMedia(PROD)).toBe(false);
    expect(allowsUnverifiedMedia({ ...PROD, MAWICA_DEPLOY_ENV: "production" })).toBe(false);
    expect(allowsUnverifiedMedia({ ...PROD, MAWICA_PREVIEW_UNVERIFIED_MEDIA: "1", NEXT_PUBLIC_SITE_URL: "https://www.mawica.com" })).toBe(false);
    expect(allowsUnverifiedMedia({ ...PROD, MAWICA_DEPLOY_ENV: "staging" })).toBe(true);
  });
  it("production (the 36 available cards are rights-verified since 16 Dec 2026): their files are servable, the held cards' are not", () => {
    expect(available.every((v) => v.rights.status === "verified")).toBe(true);
    expect(held.every((v) => v.rights.status === "unverified")).toBe(true);
    expect(servableVideoMediaPaths(false).size).toBe(available.length * 4);
    for (const v of available) for (const f of filesOf(v)) expect(isBlockedVideoMediaPath(f, false)).toBe(false);
    for (const v of held) for (const f of filesOf(v)) expect(isBlockedVideoMediaPath(f, false)).toBe(true);
  });
  it("staging and development: every file of the 36 available cards is servable, nothing of the 2 held ones", () => {
    const s = servableVideoMediaPaths(true);
    expect(s.size).toBe(available.length * 4);
    for (const v of available) for (const f of filesOf(v)) expect(isBlockedVideoMediaPath(f, true)).toBe(false);
    for (const v of held) for (const f of filesOf(v)) expect(isBlockedVideoMediaPath(f, true)).toBe(true);
  });
  it("the rights gate still holds: an unverified card is not served in production (but is on staging), and a held card never is", () => {
    const v = available[0]!;
    const h = held[0]!;
    const orig = v.rights, origHeld = h.rights;
    try {
      (v as { rights: VideoCardData["rights"] }).rights = { status: "unverified", note: "test" };
      for (const f of filesOf(v)) expect(servableVideoMediaPaths(false).has(f)).toBe(false);
      for (const f of filesOf(v)) expect(servableVideoMediaPaths(true).has(f)).toBe(true);
      (h as { rights: VideoCardData["rights"] }).rights = { status: "verified", note: "test" };
      expect(servableVideoMediaPaths(false).has(h.asset.video.src)).toBe(false);
    } finally {
      (v as { rights: VideoCardData["rights"] }).rights = orig;
      (h as { rights: VideoCardData["rights"] }).rights = origHeld;
    }
  });
  it("archived and out-of-season cards keep their media (cards already sent go on playing)", () => {
    const nye = all.find((v) => v.season?.availableUntil)!;
    expect(isBlockedVideoMediaPath(nye.asset.video.src, true)).toBe(false);
  });
  it("unreferenced, guessed, encoded and traversal paths under the prefix are blocked; other paths are not this rule's business", () => {
    const k = available[0]!;
    for (const p of [
      `/art/cards/video/${k.key}/v1/card.mp4`, `/art/cards/video/${k.key}/v3/card.mp4`, `/art/cards/video/${k.key}/v2/source.mp4`, `/art/cards/video/${k.key}/v2/`,
      "/art/cards/video/", `/art/cards/video/${k.key}/v1/..%2F..%2Fbirthday-superhero/v1/card.mp4`, "/art/cards/video/birthday-superhero/v1/card%2Emp4", "/art/cards/video/birthday%2Dsuperhero/v1/card.mp4",
      "/art/cards/video/birthday-superhero%252Fv1%252Fcard.mp4", "/art/cards/video/BIRTHDAY-SUPERHERO/v1/card.mp4",
      "/art/cards/video/%E0%A4%A", `/art/cards/video//${k.key}/v2/card.mp4`,
    ]) expect(isBlockedVideoMediaPath(p, true)).toBe(true);
    // An encoded form of a SERVABLE file decodes to that file: allowed (nothing is exposed that the plain URL does not serve).
    expect(isBlockedVideoMediaPath(`/art/cards/video/${k.key}%2Fv${k.asset.version}%2Fcard.mp4`, true)).toBe(false);
    for (const p of ["/art/cards/make-a-wish.webp", "/music/x.mp3", "/", "/art/cards/videos/x.mp4"]) expect(isBlockedVideoMediaPath(p, false)).toBe(false);
  });
});

describe("the proxy answers direct media URLs", () => {
  afterEach(() => vi.unstubAllEnvs());
  it("production: verified cards' files pass through; 404 for held video, light file and poster", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("MAWICA_DEPLOY_ENV", "");
    vi.stubEnv("MAWICA_PREVIEW_UNVERIFIED_MEDIA", "");
    for (const v of [available[0]!, available[available.length - 1]!]) for (const f of filesOf(v)) {
      expect((await proxy(new NextRequest(`https://www.mawica.com${f}`))).headers.get("x-middleware-next")).toBe("1");
    }
    for (const v of [held[0]!, held[1]!]) for (const f of filesOf(v)) {
      const res = await proxy(new NextRequest(`https://www.mawica.com${f}`));
      expect(res.status).toBe(404);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(await res.text()).toBe("Not found");
    }
  });
  it("staging build: available cards pass through, held cards are 404", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("MAWICA_DEPLOY_ENV", "staging");
    const ok = await proxy(new NextRequest(`https://staging.example${available[0]!.asset.video.src}`));
    expect(ok.status).toBe(200);
    expect(ok.headers.get("x-middleware-next")).toBe("1");
    expect((await proxy(new NextRequest(`https://staging.example${held[0]!.asset.light!.src}`))).status).toBe(404);
  });
});

describe("the image optimiser never re-encodes video card media (it would drop the C2PA content credentials)", () => {
  it("404 for any /_next/image request whose url is under the video media prefix, however encoded; other images pass through", async () => {
    const poster = available[0]!.asset.poster.src;
    for (const url of [poster, encodeURIComponent(poster), encodeURIComponent(encodeURIComponent(poster)).replace(/%25/g, "%"), poster.toUpperCase(), `https://www.mawica.com${poster}`, "%E0%A4%A"]) {
      const res = await proxy(new NextRequest(`https://www.mawica.com/_next/image?url=${url}&w=640&q=75`));
      expect(res.status, url).toBe(404);
      expect(res.headers.get("cache-control")).toBe("no-store");
    }
    const other = await proxy(new NextRequest(`https://www.mawica.com/_next/image?url=${encodeURIComponent("/art/catalogue/birthday.webp")}&w=640&q=75`));
    expect(other.headers.get("x-middleware-next")).toBe("1");
    expect(other.headers.get("x-robots-tag")).toBeNull();
  });
  it("the proxy is matched on the optimiser endpoint (and still not on hashed build assets or the API)", async () => {
    const { config } = await import("@/proxy");
    expect(config.matcher).toEqual(["/((?!api|_next/static|_next/image).*)", "/_next/image"]);
  });
});

describe("the image build leaves unservable media out", () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "vc-prune-"));
    // posters and light files (small), stand-ins for the full videos (360 MB), plus a stray file. Held media is not in the repository,
    // so stand-in files take its place too (the prune must remove whatever sits at those paths).
    for (const v of available) {
      cpSync(join("public", v.asset.poster.src), join(dir, v.asset.poster.src));
      cpSync(join("public", v.asset.light!.src), join(dir, v.asset.light!.src));
      cpSync(join("public", v.asset.share!.src), join(dir, v.asset.share!.src));
      writeFileSync(join(dir, v.asset.video.src), "stand-in for the full video");
    }
    for (const v of held) for (const f of [v.asset.poster.src, v.asset.light!.src]) {
      mkdirSync(dirname(join(dir, f)), { recursive: true });
      writeFileSync(join(dir, f), "stand-in for held media");
    }
    cpSync(join("public", available[0]!.asset.poster.src), join(dir, "art/cards/video/stray/v1/poster.webp"));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const run = (env: Record<string, string>, ...args: string[]) =>
    execFileSync(process.execPath, ["--import", "tsx", "scripts/video-media-prune.mts", dir, ...args], { env: { ...process.env, ...env }, encoding: "utf8" });

  it("staging build keeps the 36 available cards and drops the held ones and stray files", () => {
    expect(run({ NODE_ENV: "production", MAWICA_DEPLOY_ENV: "staging" }, "--dry-run")).toMatch(/kept 144 files, would remove 5/);
  });
  it("production build keeps the 36 verified cards and removes every held file, stray file and empty card folder", () => {
    const out = run({ NODE_ENV: "production", MAWICA_DEPLOY_ENV: "", MAWICA_PREVIEW_UNVERIFIED_MEDIA: "" });
    expect(out).toMatch(/public build: verified only\): kept 144 files, removed 5/);
    expect(readdirSync(join(dir, "art/cards/video")).sort()).toEqual(available.map((v) => v.key).sort());
    expect(existsSync(join(dir, held[0]!.asset.poster.src))).toBe(false);
    expect(readFileSync("Dockerfile", "utf8")).toMatch(/npx tsx scripts\/video-media-prune\.mts \.next\/standalone\/public/);
  });
});
