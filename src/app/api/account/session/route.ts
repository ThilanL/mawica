import { hasSessionCookie } from "@/modules/auth/request";
import { getRequestUser } from "@/modules/auth/session";
import { db } from "@/lib/db";
import { holowishPilotAllowed } from "@/modules/holowish/flags";
import { sharePreviewsEnabled } from "@/modules/share-preview/flags";

const noStore = { "Cache-Control": "no-store" };

/**
 * Tiny payload for the header: nothing sensitive, and anonymous visitors cost no database query. `sharePreviews` tells the create page, which
 * is prerendered and cannot read a runtime switch, to offer the link-preview choice; it is absent while that is off.
 * `holowishPilot` likewise tells the pages to offer HoloWish, and exists only in the private pilot account's own responses.
 */
export async function GET(request: Request) {
  const features = sharePreviewsEnabled() ? { sharePreviews: true } : {};
  if (!hasSessionCookie(request.headers.get("cookie"))) return Response.json({ signedIn: false, ...features }, { headers: noStore });
  const user = await getRequestUser(request).catch(() => null);
  if (!user) return Response.json({ signedIn: false, ...features }, { headers: noStore });
  const profile = await db.profile.findUnique({ where: { userId: user.id }, select: { displayName: true } });
  const source = profile?.displayName?.trim() || user.email;
  return Response.json({ signedIn: true, initial: Array.from(source)[0]?.toUpperCase() ?? "?", ...(holowishPilotAllowed(user) ? { holowishPilot: true } : {}), ...features }, { headers: noStore });
}
