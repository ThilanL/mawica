import { holoErrorResponse, holoJson, requireUser } from "@/modules/holowish/http";
import { cancelUpload, uploadStatus } from "@/modules/holowish/upload";
import { clientIp } from "@/modules/security/client-hash";

/**
 * GET    /api/holowish/uploads/:id  owner-only status (anyone else: 404, indistinguishable from a missing id).
 * DELETE /api/holowish/uploads/:id  owner cancels unattached media in any state; access ends at once, blobs are deleted durably afterwards.
 * Neither is behind the uploads gate: a customer can always see and delete their own media.
 */
export async function GET(request: Request, ctx: { params: Promise<{ id: string }> }) {
  const user = await requireUser(request, { mutation: false });
  if (user instanceof Response) return user;
  const { id } = await ctx.params;
  try {
    return holoJson(await uploadStatus(user, id));
  } catch (e) {
    return holoErrorResponse(e);
  }
}

export async function DELETE(request: Request, ctx: { params: Promise<{ id: string }> }) {
  const user = await requireUser(request, { mutation: true });
  if (user instanceof Response) return user;
  const { id } = await ctx.params;
  try {
    await cancelUpload(user, id, { ip: clientIp(request.headers) });
    return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    return holoErrorResponse(e);
  }
}
