import "server-only";
import { allowedOrigins } from "@/lib/auth";
import { isAllowedOrigin } from "@/modules/auth/request";
import { getRequestUser, type SessionUser } from "@/modules/auth/session";
import { HoloError } from "./errors";
import { holowishEnvironment, holowishTesterAllowed } from "./flags";

/** Shared response and request helpers for the /api/holowish routes. Every response is no-store; errors are code + safe message only. */
export const NO_STORE = { "Cache-Control": "no-store" } as const;

export const holoJson = (body: unknown, status = 200, extra: Record<string, string> = {}) => Response.json(body, { status, headers: { ...NO_STORE, ...extra } });

/** A closed feature looks exactly like a route that does not exist. */
export const featureClosed = () => new Response("Not found", { status: 404, headers: NO_STORE });

export function holoErrorResponse(e: unknown): Response {
  if (e instanceof HoloError) {
    return holoJson({ error: e.message, code: e.code, ...(e.details ?? {}) }, e.status, e.retryAfterSeconds ? { "Retry-After": String(e.retryAfterSeconds) } : {});
  }
  console.error("holowish request failed"); // generic on purpose: never ids, names, storage details or tool output
  return holoJson({ error: "Something went wrong. Please try again." }, 500);
}

/**
 * CSRF (exact Origin) for mutations, then the signed-in user. Returns a Response to send instead when either check fails. `tester: true`
 * (the gated upload routes) also requires holowishTesterAllowed; owner-only status and cancellation never pass it, so they stay open.
 */
export async function requireUser(request: Request, opts: { mutation: boolean; tester?: boolean }): Promise<SessionUser | Response> {
  if (opts.mutation && !isAllowedOrigin(request.headers, allowedOrigins)) return holoJson({ error: "Forbidden" }, 403);
  const user = await getRequestUser(request).catch(() => null); // fail closed: an unreadable session is no session
  if (!user && opts.tester && holowishEnvironment() === "production") return featureClosed(); // the pilot is not advertised to strangers
  if (!user) return holoJson({ error: "Sign in to continue.", code: "SIGN_IN_REQUIRED" }, 401);
  // HW8-B: on staging only allowlisted testers reach HoloWish, and in production only the private pilot account (HW8-C pilot); anyone else gets the same answer as a closed feature.
  if (opts.tester && !holowishTesterAllowed(user)) return featureClosed();
  return user;
}

/**
 * Reads exactly `expected` bytes and never holds more than that in memory. Refuses a declared Content-Length that differs, aborts as soon as
 * the body grows past `expected` (413), and refuses a short or interrupted body (400). Nothing is stored unless the whole chunk arrived.
 */
export async function readExactBody(request: Request, expected: number): Promise<Buffer> {
  const declared = request.headers.get("content-length");
  if (declared !== null) {
    const n = Number(declared);
    if (!Number.isFinite(n)) throw new HoloError("CHUNK_LENGTH_MISMATCH", "That part of the upload has the wrong size.", 400);
    if (n > expected) throw new HoloError("TOO_LARGE", "That part of the upload is too large.", 413);
    if (n !== expected) throw new HoloError("CHUNK_LENGTH_MISMATCH", "That part of the upload has the wrong size.", 400);
  }
  if (!request.body) throw new HoloError("CHUNK_LENGTH_MISMATCH", "That part of the upload has the wrong size.", 400);
  const out = Buffer.allocUnsafe(expected);
  let total = 0;
  const reader = request.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (total + value.length > expected) {
        await reader.cancel().catch(() => {});
        throw new HoloError("TOO_LARGE", "That part of the upload is too large.", 413);
      }
      out.set(value, total);
      total += value.length;
    }
  } catch (e) {
    if (e instanceof HoloError) throw e;
    throw new HoloError("CHUNK_LENGTH_MISMATCH", "That part of the upload was interrupted. Please retry it.", 400);
  }
  if (total !== expected) throw new HoloError("CHUNK_LENGTH_MISMATCH", "That part of the upload has the wrong size.", 400);
  return out;
}
