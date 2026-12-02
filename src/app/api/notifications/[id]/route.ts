import { db } from "@/lib/db";
import { recordAudit } from "@/modules/auth/audit";
import { authorize, errorResponse, json } from "@/modules/scheduling/http";
import { acknowledgeInApp, NotificationNotFoundError } from "@/modules/notifications/inapp";

type Ctx = { params: Promise<{ id: string }> };

/** Acknowledge (dismiss) one of the customer's own notifications. Idempotent; changes no subscription or schedule state. */
export async function POST(request: Request, ctx: Ctx) {
  const a = await authorize(request, { mutating: true, bucket: "notifications-ack", limit: 240 });
  if ("response" in a) return a.response;
  try {
    const acc = await db.creditAccount.findUnique({ where: { userId: a.user.id }, select: { id: true } });
    if (!acc) return json({ error: "Not found" }, 404);
    const id = (await ctx.params).id;
    const out = await db.$transaction((tx) => acknowledgeInApp(tx, acc.id, id, new Date()));
    await recordAudit("notification.acknowledged", { userId: a.user.id });
    return json(out);
  } catch (e) {
    if (e instanceof NotificationNotFoundError) return json({ error: "Not found" }, 404);
    return errorResponse(e);
  }
}
