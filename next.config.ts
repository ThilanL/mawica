import type { NextConfig } from "next";
import { HTML_LIMITED_BOT_UA_RE } from "next/dist/shared/lib/router/utils/html-bots";
import { NOINDEX_HEADER, PRIVATE_PATHS } from "./src/modules/release";

const CSP = [
  "default-src 'self'",
  // Cloudflare Turnstile (sign-in bot check): its script and its challenge iframe. Nothing else is loaded from a third party.
  "script-src 'self' 'unsafe-inline' https://challenges.cloudflare.com",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "media-src 'self' blob:",
  "font-src 'self' data:",
  "connect-src 'self' blob: data:",
  "worker-src 'self' blob:",
  "manifest-src 'self'",
  "frame-src https://challenges.cloudflare.com",
  "frame-ancestors 'none'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "upgrade-insecure-requests",
].join("; ");

const nextConfig: NextConfig = {
  // Self-contained server bundle (node .next/standalone/server.js): runs in the staging container on Azure Container Apps.
  output: "standalone",
  poweredByHeader: false,
  // Link-preview fetchers read only the first HTML, so their metadata must be in <head>. This setting REPLACES Next's list, hence the merge;
  // the last words catch crawlers nobody has listed. A false match only means that visitor's metadata is not streamed.
  htmlLimitedBots: new RegExp(`${HTML_LIMITED_BOT_UA_RE.source}|Viber|Snapchat|Iframely|Embedly|bot\\b|crawler|spider|preview`, "i"),
  // Fonts for names on link-preview pictures (src/modules/share-preview/fonts.ts), with their licences: read at runtime, so not found by tracing.
  outputFileTracingIncludes: { "/c/[slug]/preview/[file]": ["./assets/share-fonts/*"] },
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          { key: "X-Frame-Options", value: "DENY" },
          // xr-spatial-tracking: Android "View in AR" (WebXR immersive-ar) on our own pages only. Camera stays off for page scripts (WebXR does not need it).
          { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=(), payment=(), xr-spatial-tracking=(self)" },
          // Closed beta and a future public build: one year (soft-launch readiness B6). Staging builds (MAWICA_NOINDEX=1) keep one day.
          // No includeSubDomains: staging and mail subdomains are managed separately. The beta does not shorten HSTS.
          { key: "Strict-Transport-Security", value: process.env.MAWICA_NOINDEX === "1" ? "max-age=86400" : "max-age=31536000" },
          { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
          // CSP (B6). Partial prerendering rules out nonces (Next CSP guide), so scripts allow 'unsafe-inline' and everything else is
          // locked down: same-origin only, no plugins, no framing, no foreign forms or base URIs. blob:/data: cover photo previews, the AR
          // (USDZ/GLB) exports and three.js textures. Development needs eval and the HMR websocket, so the policy is production-only.
          ...(process.env.NODE_ENV === "production" ? [{ key: "Content-Security-Policy", value: CSP }] : []),
          // X-Robots-Tag for the marketing pages follows the runtime release setting (MAWICA_RELEASE), which build-time headers cannot:
          // src/proxy.ts adds it per request in the closed beta and on staging. The private paths below carry it in every release.
        ],
      },
      // Never indexed, in any release (src/modules/release): card pages, account, sign-in, the lab and the API.
      ...PRIVATE_PATHS.map((p) => ({ source: `${p}/:path*`, headers: [{ key: "X-Robots-Tag", value: NOINDEX_HEADER }] })),
      // Generic AR models (no personal data). USDZ needs its registered type for iOS; neither file type is in the default static MIME map.
      { source: "/ar/:file*.usdz", headers: [{ key: "Content-Type", value: "model/vnd.usdz+zip" }, { key: "Cache-Control", value: "public, max-age=3600" }] },
      { source: "/ar/:file*.glb", headers: [{ key: "Content-Type", value: "model/gltf-binary" }, { key: "Cache-Control", value: "public, max-age=3600" }] },
      // Curated card soundtracks (catalogue ids only; files under public/music/).
      { source: "/music/:file*.mp3", headers: [{ key: "Content-Type", value: "audio/mpeg" }, { key: "Cache-Control", value: "public, max-age=3600" }] },
      // Hero celebration videos + posters (stable filenames; long cache for repeat visits / back-nav).
      {
        source: "/art/hero/videos/:path*",
        headers: [{ key: "Cache-Control", value: "public, max-age=31536000, immutable" }],
      },
      {
        source: "/art/:path*",
        headers: [{ key: "Cache-Control", value: "public, max-age=86400, stale-while-revalidate=604800" }],
      },
      // Standard video cards: every file lives under a versioned folder (/art/cards/video/<key>/v<n>/) and is never changed in place
      // (a new poster or clip is a new version), so a year's immutable cache is safe. After the /art rule above: the later rule wins.
      {
        source: "/art/cards/video/:path*",
        headers: [{ key: "Cache-Control", value: "public, max-age=31536000, immutable" }],
      },
    ];
  },
  cacheComponents: true,
  partialPrefetching: true,
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
