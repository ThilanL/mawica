import { holowishUploadsOpen } from "@/modules/holowish/flags";
import { featureClosed, holoErrorResponse, holoJson, readExactBody, requireUser } from "@/modules/holowish/http";
import { configuredHoloStore } from "@/modules/holowish/store-config";
import { putChunk } from "@/modules/holowish/upload";

/**
 * PUT /api/holowish/uploads/:id/chunks/:index: one chunk, raw bytes (application/octet-stream). Every chunk is exactly 4 MiB except the last,
 * which is the remainder; the body is read with that exact cap. 204 stored, 200 identical retry. Gated like initiation.
 */
export async function PUT(request: Request, ctx: { params: Promise<{ id: string; index: string }> }) {
  if (!holowishUploadsOpen()) return featureClosed();
  const user = await requireUser(request, { mutation: true, tester: true });
  if (user instanceof Response) return user;
  if (request.headers.get("content-type")?.toLowerCase().split(";")[0].trim() !== "application/octet-stream") return holoJson({ error: "Unsupported content type" }, 415);
  const store = configuredHoloStore();
  if (!store) return holoJson({ error: "Uploads are unavailable right now.", code: "STORAGE_UNAVAILABLE" }, 503);
  const { id, index } = await ctx.params;
  try {
    const r = await putChunk(user, id, index, (expected) => readExactBody(request, expected), store);
    return r.replay ? holoJson({ index: r.index, replay: true }) : new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    return holoErrorResponse(e);
  }
}
