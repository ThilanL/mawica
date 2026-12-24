import { holowishUploadsOpen } from "@/modules/holowish/flags";
import { featureClosed, holoErrorResponse, holoJson, requireUser } from "@/modules/holowish/http";
import { configuredHoloNotifier } from "@/modules/holowish/notify";
import { configuredHoloStore } from "@/modules/holowish/store-config";
import { clientIp } from "@/modules/security/client-hash";
import { completeUpload } from "@/modules/holowish/upload";

/**
 * POST /api/holowish/uploads/:id/complete: commit the received chunks to private quarantine and queue processing. Idempotent:
 * 202 with the current state, including on a retry after success. 409 UPLOAD_INCOMPLETE lists the missing chunk numbers. Gated.
 */
export async function POST(request: Request, ctx: { params: Promise<{ id: string }> }) {
  if (!holowishUploadsOpen()) return featureClosed();
  const user = await requireUser(request, { mutation: true, tester: true });
  if (user instanceof Response) return user;
  const store = configuredHoloStore();
  if (!store) return holoJson({ error: "Uploads are unavailable right now.", code: "STORAGE_UNAVAILABLE" }, 503);
  const { id } = await ctx.params;
  try {
    const view: Partial<Awaited<ReturnType<typeof completeUpload>>> = await completeUpload(user, id, store, { notifier: configuredHoloNotifier(), ip: clientIp(request.headers) });
    delete view.replay;
    return holoJson(view, 202);
  } catch (e) {
    return holoErrorResponse(e);
  }
}
