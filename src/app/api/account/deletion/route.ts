import { ACCOUNT_GATES } from "@/modules/account/flags";
import { deletionSummary, DeletionRejectedError, requestAccountDeletion } from "@/modules/account/deletion";
import { getRequestSession } from "@/modules/auth/session";
import { authorize, errorResponse, json, readJson } from "@/modules/scheduling/http";

/** Phase 3F: what deleting the account would do (passes, refunds, membership, scheduled cards). Read-only, own account only. */
export async function GET(request: Request) {
  const a = await authorize(request, { mutating: false, bucket: "account-deletion", limit: 120 });
  if ("response" in a) return a.response;
  try { return json({ summary: await deletionSummary(a.user.id, new Date()), available: ACCOUNT_GATES.selfServiceDeletion }); } catch (e) { return errorResponse(e); }
}

/**
 * Confirms account deletion. Gated (off) until production review. Needs our origin, a session created within the last 15 minutes,
 * the typed confirmation, an Idempotency-Key and (when passes would be given up) the forfeiture acknowledgement.
 */
export async function POST(request: Request) {
  const a = await authorize(request, { mutating: true, bucket: "account-deletion", limit: 10 });
  if ("response" in a) return a.response;
  if (!ACCOUNT_GATES.selfServiceDeletion) return json({ error: "Account deletion isn't available online yet. Please contact us and we'll help.", code: "DELETION_NOT_YET_AVAILABLE" }, 403);
  const key = request.headers.get("idempotency-key");
  if (!key || !/^[A-Za-z0-9_-]{16,80}$/.test(key)) return json({ error: "A valid Idempotency-Key header is required." }, 400);
  const b = await readJson(request, 512);
  if ("response" in b) return b.response;
  const body = b.body as { confirmation?: unknown; acknowledgeForfeiture?: unknown };
  const s = await getRequestSession(request).catch(() => null);
  if (!s || s.user.id !== a.user.id) return json({ error: "Sign in required", code: "SIGN_IN_REQUIRED" }, 401);
  try {
    const d = await requestAccountDeletion({ user: s.user, authenticatedAt: s.createdAt, requestKey: key, confirmation: String(body.confirmation ?? ""), acknowledgeForfeiture: body.acknowledgeForfeiture === true, now: new Date() });
    return json({ deletion: d }, 202);
  } catch (e) {
    if (e instanceof DeletionRejectedError) return json({ error: e.message, code: e.code }, e.code === "RECENT_AUTH_REQUIRED" ? 401 : 422);
    return errorResponse(e);
  }
}
