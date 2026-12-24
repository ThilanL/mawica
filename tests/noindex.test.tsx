// Indexing follows ONE runtime release setting (MAWICA_RELEASE, src/modules/release): the closed beta (default) versus the public release.
// Staging (MAWICA_NOINDEX=1 at build time, MAWICA_DEPLOY_ENV=staging at runtime) is never indexed. robots.txt, sitemap, the proxy's
// X-Robots-Tag, next.config headers, metadata and the header's Beta label.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { NextRequest } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import nextConfig from "../next.config";
import robots, { PREVIEW_CRAWLERS } from "@/app/robots";
import sitemap from "@/app/sitemap";
import { isNoindex } from "@/lib/site";
import { ReleaseBadge } from "@/components/layout/ReleaseBadge";
import { SiteHeader } from "@/components/layout/SiteHeader";
import { config as proxyConfig, proxy } from "@/proxy";
import { isPrivatePath, MARKETING_PATHS, proxyRobotsHeader, releaseMode } from "@/modules/release";

vi.mock("next/server", async (importActual) => ({ ...(await importActual<typeof import("next/server")>()), connection: async () => undefined })); // request time only
vi.mock("@/modules/cards/service", () => ({ getPublishedCard: async (slug: string) => (slug === "real-card" ? { slug } : null) }));

const read = (p: string) => readFileSync(resolve(__dirname, "..", p), "utf8");

// next.config path patterns as Next applies them (":path*" = zero or more segments).
const configMatches = (src: string, path: string) => {
  const re = new RegExp(`^${src.replace(/\./g, "\\.").replace(/\/:path\*$/, "(?:/.*)?").replace(/\/:file\*/, "/.*")}$`);
  return re.test(path);
};
const configHeaders = async (path: string) => {
  const rules = (await nextConfig.headers!()) as { source: string; headers: { key: string; value: string }[] }[];
  return Object.fromEntries(rules.filter((r) => configMatches(r.source, path)).flatMap((r) => r.headers.map((h) => [h.key, h.value])));
};
const proxyMatches = (path: string) => new RegExp(`^${proxyConfig.matcher[0]}$`).test(path);
/** X-Robots-Tag a response carries: next.config's (every release) or, where the proxy runs, the proxy's (runtime release). */
const robotsTag = async (path: string) => {
  const fromConfig = (await configHeaders(path))["X-Robots-Tag"];
  if (fromConfig) return fromConfig;
  if (!proxyMatches(path)) return undefined;
  const res = await proxy(new NextRequest(`https://www.mawica.com${path}`));
  return res.headers.get("X-Robots-Tag") ?? undefined;
};
const PRIVATE = ["/c/some-card", "/c/real-card", "/c/real-card/qr.png", "/account", "/account/wallet", "/sign-in", "/lab/globe", "/api/health", "/api/cards"];
const PUBLIC_FILES = ["/art/hero/videos/christmas.mp4", "/music/silent-night.mp3", "/ar/special-gift.usdz", "/brand/mawica-icon-192.png"];

afterEach(() => vi.unstubAllEnvs());

describe("the release setting (MAWICA_RELEASE)", () => {
  it("is the closed beta unless it is exactly public (fails closed)", () => {
    for (const v of [undefined, "", "beta", "Public", "PUBLIC", "yes", "1", "true", "publicc", "launch"]) expect(releaseMode({ MAWICA_RELEASE: v }), String(v)).toBe("beta");
    expect(releaseMode({ MAWICA_RELEASE: "public" })).toBe("public");
    expect(releaseMode({ MAWICA_RELEASE: " public " })).toBe("public");
  });

  it("the public release is indexed only in production: never on a staging build or a staging runtime", () => {
    expect(isNoindex({})).toBe(true);
    expect(isNoindex({ MAWICA_RELEASE: "public" })).toBe(false);
    expect(isNoindex({ MAWICA_RELEASE: "public", MAWICA_NOINDEX: "1" })).toBe(true);
    expect(isNoindex({ MAWICA_RELEASE: "public", MAWICA_DEPLOY_ENV: "staging" })).toBe(true);
    for (const v of ["0", "true", "yes", "", " 1", "1"]) expect(isNoindex({ MAWICA_NOINDEX: v })).toBe(true);
  });

  it("there is no other indexing switch left: no hard-coded beta constant, no build-time robots tag on the marketing pages", () => {
    expect(read("next.config.ts")).not.toContain("BETA_NOINDEX");
    expect(read("src/app/(site)/layout.tsx")).not.toMatch(/robots:|isNoindex/);
    expect(read("src/components/layout/SiteHeader.tsx")).not.toContain(">Beta<");
  });

  it("private paths: cards, account, sign-in, the lab and the API; the marketing pages are not private", () => {
    for (const p of PRIVATE) expect(isPrivatePath(p), p).toBe(true);
    for (const p of [...MARKETING_PATHS, "/cards", "/accounts-info", "/c"]) expect(isPrivatePath(p), p).toBe(p === "/c");
  });
});

describe("closed beta (default: MAWICA_RELEASE unset)", () => {
  it("robots.txt disallows everything and advertises no sitemap; the sitemap is empty", async () => {
    expect(await robots()).toEqual({ rules: [{ userAgent: "*", disallow: "/" }] });
    expect(await sitemap()).toEqual([]);
  });

  it("every page, public file and API response carries X-Robots-Tag noindex", async () => {
    for (const p of [...MARKETING_PATHS, ...PRIVATE, ...PUBLIC_FILES, "/robots.txt", "/sitemap.xml"]) expect(await robotsTag(p), p).toBe("noindex, nofollow");
  });

  it("the header shows the Beta label", async () => {
    const html = renderToStaticMarkup(<SiteHeader badge={await ReleaseBadge()} />);
    expect(html).toContain(">Beta</span>");
    expect(html).toContain('aria-label="mawica. home"');
  });

  it("a mistyped release value is still the closed beta", async () => {
    vi.stubEnv("MAWICA_RELEASE", "Public");
    expect(await robots()).toEqual({ rules: [{ userAgent: "*", disallow: "/" }] });
    expect(await robotsTag("/")).toBe("noindex, nofollow");
    expect(await ReleaseBadge()).not.toBeNull();
  });
});

describe("public release (MAWICA_RELEASE=public)", () => {
  it("robots.txt allows the marketing pages, disallows cards, account, sign-in, the lab and the API, and advertises the sitemap", async () => {
    vi.stubEnv("MAWICA_RELEASE", "public");
    const r = await robots();
    // Search engines stay out of card pages; only link-preview crawlers may read them (SP2), and never the other private paths.
    expect(r.rules).toEqual([
      { userAgent: "*", allow: "/", disallow: ["/c/", "/account", "/sign-in", "/lab", "/api"] },
      { userAgent: PREVIEW_CRAWLERS, allow: ["/", "/c/"], disallow: ["/account", "/sign-in", "/lab", "/api"] },
    ]);
    expect(PREVIEW_CRAWLERS.join(" ")).not.toMatch(/google|bing|duckduck|yandex|baidu|applebot|gptbot|claudebot|externalagent|\*/i);
    expect(r.sitemap).toMatch(/\/sitemap\.xml$/);
  });

  it("the sitemap lists exactly the marketing pages", async () => {
    vi.stubEnv("MAWICA_RELEASE", "public");
    const urls = (await sitemap()).map((e) => new URL(e.url).pathname);
    expect(urls).toEqual(["/", "/about", "/create", "/privacy", "/terms"]);
    for (const u of urls) expect(isPrivatePath(u)).toBe(false);
  });

  it("marketing pages and public files carry no X-Robots-Tag; private paths stay noindex", async () => {
    vi.stubEnv("MAWICA_RELEASE", "public");
    for (const p of [...MARKETING_PATHS, ...PUBLIC_FILES, "/robots.txt", "/sitemap.xml"]) expect(await robotsTag(p), p).toBeUndefined();
    for (const p of PRIVATE) expect(await robotsTag(p), p).toBe("noindex, nofollow");
    expect(proxyRobotsHeader("/c/real-card", { MAWICA_RELEASE: "public" })).toBeNull(); // next.config already sends it there
  });

  it("an unknown card is still a real 404 with noindex", async () => {
    vi.stubEnv("MAWICA_RELEASE", "public");
    const res = await proxy(new NextRequest("https://www.mawica.com/c/missing-card"));
    expect(res.status).toBe(404);
    expect(res.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
  });

  it("card, account and sign-in pages keep their own noindex metadata", () => {
    expect(read("src/app/(card)/layout.tsx")).toContain("robots: { index: false, follow: false");
    expect(read("src/app/(lab)/layout.tsx")).toContain("robots: { index: false, follow: false");
    expect(read("src/app/(site)/sign-in/page.tsx")).toContain("robots: { index: false }");
    expect(read("src/app/(site)/account/page.tsx")).toContain("robots: { index: false }");
  });

  it("the Beta label is removed; the rest of the header (official logo, nav, create CTA) is unchanged", async () => {
    vi.stubEnv("MAWICA_RELEASE", "public");
    expect(await ReleaseBadge()).toBeNull();
    const html = renderToStaticMarkup(<SiteHeader badge={await ReleaseBadge()} />);
    expect(html).not.toContain("Beta");
    expect(html).toContain('aria-label="mawica. home"');
    expect(html).toContain("Create Free Card");
  });

  it("a staging runtime stays out of search results even if the release were set to public", async () => {
    vi.stubEnv("MAWICA_RELEASE", "public");
    vi.stubEnv("MAWICA_DEPLOY_ENV", "staging");
    expect(await robots()).toEqual({ rules: [{ userAgent: "*", disallow: "/" }] });
    expect(await robotsTag("/")).toBe("noindex, nofollow");
  });
});

describe("security headers and delivery are the same in both releases", () => {
  it("HSTS one year in production builds, one day on staging builds; AR types kept", async () => {
    for (const rel of ["", "public"]) {
      vi.stubEnv("MAWICA_RELEASE", rel);
      vi.stubEnv("MAWICA_NOINDEX", "");
      expect((await configHeaders("/"))["Strict-Transport-Security"]).toBe("max-age=31536000");
      expect((await configHeaders("/"))["X-Frame-Options"]).toBe("DENY");
      vi.stubEnv("MAWICA_NOINDEX", "1");
      expect((await configHeaders("/c/x"))["Strict-Transport-Security"]).toBe("max-age=86400");
      expect((await configHeaders("/ar/special-gift.usdz"))["Content-Type"]).toBe("model/vnd.usdz+zip");
      expect((await configHeaders("/ar/special-gift.glb"))["Content-Type"]).toBe("model/gltf-binary");
    }
  });

  it("the proxy never runs on the API (request bodies such as uploads and the Stripe webhook are not buffered) or build assets", () => {
    for (const p of ["/api/media", "/api/stripe/webhook", "/_next/static/chunks/a.js", "/_next/image"]) expect(proxyMatches(p), p).toBe(false);
    for (const p of ["/", "/c/real-card", "/create", "/art/x.webp", "/robots.txt"]) expect(proxyMatches(p), p).toBe(true);
  });
});

describe("build wiring", () => {
  it("only the staging workflow passes MAWICA_NOINDEX=1; the Dockerfile defaults to off and scopes it to the build", () => {
    const wf = read(".github/workflows/deploy-staging.yml");
    const docker = read("Dockerfile");
    expect(wf).toContain("--build-arg MAWICA_NOINDEX=1");
    expect(docker).toContain('ARG MAWICA_NOINDEX=""');
    expect(docker).toContain('MAWICA_NOINDEX="$MAWICA_NOINDEX" npm run build');
    expect(docker).not.toMatch(/ENV[^\n]*MAWICA_NOINDEX/);
    // Staging readiness C-2: the staging web build also knows it is staging (per-request purchase pages); same scoping, default off.
    expect(wf).toContain("--build-arg MAWICA_DEPLOY_ENV=staging");
    expect(docker).toContain('ARG MAWICA_DEPLOY_ENV=""');
    expect(docker).toContain('MAWICA_DEPLOY_ENV="$MAWICA_DEPLOY_ENV" \\\n');
    expect(docker).not.toMatch(/^ENV[^\n]*MAWICA_DEPLOY_ENV/m); // never baked into an image
    // The release is never a build argument: one image serves the beta and the public release.
    expect(docker).not.toContain("MAWICA_RELEASE");
  });
});
