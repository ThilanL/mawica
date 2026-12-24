import { holoErrorResponse, holoJson, requireUser } from "@/modules/holowish/http";
import { deletePilotCard } from "@/modules/holowish/pilot";
import { clientIp, hashFor } from "@/modules/security/client-hash";
import { SLUG_RE } from "@/modules/cards/schema";

/**
 * DELETE /api/holowish/cards/:slug: the private pilot account deletes one of its own HoloWish cards and the video in it. Not behind the
 * pilot's kill switch: media can always be deleted. Anyone else, and any other card, gets the same 404.
 */
export async function DELETE(request: Request, ctx: { params: Promise<{ slug: string }> }) {
  const user = await requireUser(request, { mutation: true });
  if (user instanceof Response) return user;
  const { slug } = await ctx.params;
  try {
    const done = SLUG_RE.test(slug) && (await deletePilotCard(user, slug, { ipHash: hashFor("audit", clientIp(request.headers)) }));
    return done ? new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } }) : holoJson({ error: "Not found", code: "NOT_FOUND" }, 404);
  } catch (e) {
    return holoErrorResponse(e);
  }
}
