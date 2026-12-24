import { getRequestUser } from "@/modules/auth/session";
import { restoreLockActive } from "@/modules/account/restore-lock";
import { authoriseRendition, renditionNotFound, renditionResponse, renditionUnavailable } from "@/modules/holowish/delivery";
import { configuredHoloStore } from "@/modules/holowish/store-config";

/**
 * GET / HEAD /api/holowish/media/:id/:rendition  (HW4-B5): same-origin, authorised HoloWish rendition delivery with single-range support.
 * :rendition is one of holo.mp4, holo-light.mp4, flat.mp4, poster.webp. Access is decided on EVERY request (delivery.ts): the owner's
 * unattached preview, or a PUBLISHED HoloWish card while playback is open. Everything else is 404; when access cannot be decided (database
 * unavailable) the answer is a generic 503 and nothing is served. No storage URL is ever returned or
 * redirected to; bytes are streamed through this route from private storage. Not the photo route: /api/media keeps refusing video.
 */
async function handle(request: Request, ctx: { params: Promise<{ id: string; rendition: string }> }, head: boolean): Promise<Response> {
  if (restoreLockActive()) return renditionNotFound();
  const { id, rendition } = await ctx.params;
  const viewer = await getRequestUser(request).catch(() => null); // fail closed: an unreadable session sees only published cards
  let access;
  try {
    access = await authoriseRendition(id, rendition, viewer);
  } catch {
    // HW4-B6: authorisation could not be decided (database unreachable, timeout): a generic 503, never media and never a reason.
    return renditionUnavailable();
  }
  if (!access) return renditionNotFound();
  return renditionResponse(request, access, head ? null : configuredHoloStore(), { head });
}

export function GET(request: Request, ctx: { params: Promise<{ id: string; rendition: string }> }) {
  return handle(request, ctx, false);
}

export function HEAD(request: Request, ctx: { params: Promise<{ id: string; rendition: string }> }) {
  return handle(request, ctx, true);
}
