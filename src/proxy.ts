import { NextResponse, type NextRequest } from "next/server";
import { getPublishedCard } from "@/modules/cards/service";
import { holoCardVisible } from "@/modules/holowish/access";
import { HOLO_CARD_PERMISSIONS_POLICY, holoCameraViewOn } from "@/modules/holowish/camera-view";
import { NOINDEX_HEADER, proxyRobotsHeader } from "@/modules/release";
import { restoreLockActive, restoreLockedResponse } from "@/modules/account/restore-lock";
import { VIDEO_MEDIA_PREFIX, isBlockedVideoMediaPath } from "@/modules/templates/availability";
import { isHoloWishTemplateKey } from "@/modules/templates/registry";

const NOT_FOUND_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Card not found | mawica.</title><style>body{margin:0;min-height:100dvh;display:grid;place-items:center;background:#FFF8F4;color:#2A1B3D;font-family:system-ui,sans-serif;text-align:center;padding:24px}h1{font-family:Georgia,serif;font-size:2.2rem;margin:0 0 12px}p{color:#5d4b73;margin:0 0 24px}a{display:inline-block;background:#2A1B3D;color:#FFF8F4;padding:14px 28px;border-radius:999px;text-decoration:none;font-weight:600}</style></head><body><main><h1>This card isn&rsquo;t available</h1><p>The link may be mistyped, or the card may have been removed.</p><a href="/">Back to mawica.</a></main></body></html>`;

const CARD_PAGE = /^\/c\/[^/]+$/;

/**
 * 1. Indexing: X-Robots-Tag from the runtime release setting (MAWICA_RELEASE, src/modules/release). In the closed beta and on staging
 *    every page and public file carries it; in the public release none of them does. Cards, account, sign-in, the lab and the API carry it
 *    in every release from next.config (build-time headers cannot follow a runtime setting, hence this half lives here).
 * 2. Real HTTP 404 for unknown/removed cards. The card page streams under a partially prerendered shell (status 200 is committed first),
 *    so existence is checked here, before rendering. Uncached on purpose: removal takes effect instantly.
 * 3. Standard video card media, under /art/cards/video/: only files the catalogue references for cards this build may serve. Held cards'
 *    files, and in public builds rights-unverified ones, answer 404 even by direct URL (templates/availability.ts). Production images
 *    also leave those files out (Dockerfile), so this is the second of two layers.
 * 4. The image optimiser never re-encodes video card media: a re-encode would drop the files' C2PA content credentials (Leonardo.Ai
 *    Terms 5.2(i); docs/standard-video-cards/COMMERCIAL-USE-EVIDENCE.md). The site shows posters as the files themselves.
 * 5. HoloWish camera view (HW9): the camera is allowed on a HoloWish card page the visitor may open, only while its switch is on
 *    (modules/holowish/camera-view.ts). Every other response keeps camera=() from next.config.
 */
export async function proxy(request: NextRequest) {
  let holoCard = false;
  const { pathname } = request.nextUrl;
  if (pathname === "/_next/image") {
    let url = "";
    try { url = decodeURIComponent(request.nextUrl.searchParams.get("url") ?? ""); } catch { url = VIDEO_MEDIA_PREFIX; }
    if (url.toLowerCase().includes(VIDEO_MEDIA_PREFIX)) {
      return new NextResponse("Not found", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": NOINDEX_HEADER } });
    }
    return NextResponse.next();
  }
  if (isBlockedVideoMediaPath(pathname)) {
    return new NextResponse("Not found", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": NOINDEX_HEADER } });
  }
  if (CARD_PAGE.test(pathname)) {
    if (restoreLockActive()) return restoreLockedResponse(); // OL-30: no card content (and no lookup) while a restore is reconciled
    const slug = pathname.split("/")[2] ?? "";
    const card = await getPublishedCard(slug);
    // HoloWish: a card this visitor may not watch answers exactly like one that does not exist. Other cards never read the session.
    const hidden = !!card && isHoloWishTemplateKey(card.templateKey) && !(await holoCardVisible(slug, request));
    holoCard = !!card && !hidden && isHoloWishTemplateKey(card.templateKey);
    if (!card || hidden) {
      return new NextResponse(NOT_FOUND_HTML, {
        status: 404,
        headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": NOINDEX_HEADER },
      });
    }
  }
  const response = NextResponse.next();
  const robots = proxyRobotsHeader(pathname);
  if (robots) response.headers.set("X-Robots-Tag", robots);
  if (holoCard && holoCameraViewOn()) response.headers.set("Permissions-Policy", HOLO_CARD_PERMISSIONS_POLICY); // rule 5
  return response;
}

// Every page and public file (art, music, AR models), except the API (always noindex from next.config; not matched, so request bodies such
// as photo uploads and the Stripe webhook are never buffered by the proxy) and build assets (hashed JS/CSS, optimised images). The image
// optimiser endpoint itself is matched only to refuse video card media (rule 4); every other image request passes through unchanged.
export const config = { matcher: ["/((?!api|_next/static|_next/image).*)", "/_next/image"] };
