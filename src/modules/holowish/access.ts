import "server-only";
import { db } from "@/lib/db";
import { holowishViewerAllowed } from "./flags";

/**
 * May this visitor open the published HoloWish card `slug`? Used by the card page (no argument: the current request), src/proxy.ts and the
 * QR image (their own request). The sign-in library is loaded, and the session read, only when the answer depends on it (the private
 * production pilot): recipients of every other card stay anonymous. Fails closed: an unreadable session is no session.
 */
export async function holoCardVisible(slug: string, request?: Request): Promise<boolean> {
  const card = await db.card.findFirst({ where: { slug, status: "PUBLISHED" }, select: { ownerId: true } });
  if (!card) return false;
  if (holowishViewerAllowed(null, card.ownerId)) return true;
  try {
    const session = await import("@/modules/auth/session");
    return holowishViewerAllowed(request ? await session.getRequestUser(request) : await session.getSessionUser(), card.ownerId);
  } catch {
    return false;
  }
}
