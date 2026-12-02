import { db } from "@/lib/db";
import { authorize, errorResponse, json } from "@/modules/scheduling/http";
import { listInApp } from "@/modules/notifications/inapp";

/** The signed-in customer's own in-app notifications (Phase 3E, P3-8). The account comes from the session only. */
export async function GET(request: Request) {
  const a = await authorize(request, { mutating: false, bucket: "notifications", limit: 240 });
  if ("response" in a) return a.response;
  try {
    const acc = await db.creditAccount.findUnique({ where: { userId: a.user.id }, select: { id: true } });
    return json({ notifications: acc ? await db.$transaction((tx) => listInApp(tx, acc.id, { limit: 50 })) : [] });
  } catch (e) { return errorResponse(e); }
}
