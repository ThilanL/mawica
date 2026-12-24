import { holowishPilotAllowed, holowishUploadsOpen } from "@/modules/holowish/flags";
import { featureClosed, holoErrorResponse, holoJson, requireUser } from "@/modules/holowish/http";
import { initiateUpload } from "@/modules/holowish/upload";
import { clientIp } from "@/modules/security/client-hash";

const MAX_BODY = 2048;

/**
 * POST /api/holowish/uploads: start a HoloWish video upload (HW4-B2). Gated (404 while uploads are closed; in production open only to the private pilot account).
 * Body (JSON): { tier: "STANDARD"|"PREMIUM", contentType: "video/mp4"|"video/quicktime"|"video/webm", byteSize, consent: { version, accepted } }.
 * Header Idempotency-Key required. 201 new, 200 replay.
 */
export async function POST(request: Request) {
  if (!holowishUploadsOpen()) return featureClosed();
  const user = await requireUser(request, { mutation: true, tester: true });
  if (user instanceof Response) return user;
  if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/json")) return holoJson({ error: "Unsupported content type" }, 415);
  const raw = await request.text();
  if (raw.length > MAX_BODY) return holoJson({ error: "Request too large" }, 413);
  let body: unknown;
  try { body = JSON.parse(raw); } catch { return holoJson({ error: "Invalid JSON", code: "INVALID_REQUEST" }, 400); }
  try {
    const out = await initiateUpload(user, body, { idempotencyKey: request.headers.get("idempotency-key"), ip: clientIp(request.headers), pilot: holowishPilotAllowed(user) });
    const { replay, ...view } = out;
    return holoJson(view, replay ? 200 : 201);
  } catch (e) {
    return holoErrorResponse(e);
  }
}
