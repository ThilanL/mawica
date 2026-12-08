import "server-only";
import { headers } from "next/headers";
import { cache } from "react";
import { auth } from "@/lib/auth";
import { restoreLockActive } from "@/modules/account/restore-lock";
import { betaSessionAllowed } from "@/modules/beta/allowlist";

export type SessionUser = { id: string; email: string; emailVerified: boolean };

/** Validates the session cookie against the database on the server. Use in server components/pages; deduplicated per request. */
export const getSessionUser = cache(async (): Promise<SessionUser | null> => {
  if (restoreLockActive()) return null; // Phase 3G: after a database restore no session is valid until deletions are reapplied
  const s = await auth.api.getSession({ headers: await headers() });
  return s?.user && betaSessionAllowed(s.user.email) ? { id: s.user.id, email: s.user.email, emailVerified: s.user.emailVerified } : null;
});

/** Same check for route handlers, from the incoming request's own headers. */
export async function getRequestUser(request: Request): Promise<SessionUser | null> {
  if (restoreLockActive()) return null;
  const s = await auth.api.getSession({ headers: request.headers });
  return s?.user && betaSessionAllowed(s.user.email) ? { id: s.user.id, email: s.user.email, emailVerified: s.user.emailVerified } : null;
}

/** Phase 3F: the user plus when the current session was created (recent sign-in check for destructive actions). */
export async function getRequestSession(request: Request): Promise<{ user: SessionUser; createdAt: Date } | null> {
  if (restoreLockActive()) return null;
  const s = await auth.api.getSession({ headers: request.headers });
  return s?.user && betaSessionAllowed(s.user.email) ? { user: { id: s.user.id, email: s.user.email, emailVerified: s.user.emailVerified }, createdAt: new Date(s.session.createdAt) } : null;
}
