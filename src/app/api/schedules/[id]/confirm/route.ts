import { z } from "zod";
import { authorize, errorResponse, json, readJson, zodErrors } from "@/modules/scheduling/http";
import { confirmHeldSchedule } from "@/modules/scheduling/service";
import { schedulingOpen } from "@/modules/scheduling/flags";

type Ctx = { params: Promise<{ id: string }> };
const confirmSchema = z.object({ action: z.literal("SEND_NOW"), version: z.number().int().min(0) }).strict();

/**
 * Phase 3E: explicit customer confirmation to send NOW a card awaiting confirmation (missed its time while deliveries were paused, or
 * needs a new card credit). Choosing a new time uses PATCH /api/schedules/[id]; cancelling uses DELETE. Never a bulk action.
 */
export async function POST(request: Request, ctx: Ctx) {
  if (!schedulingOpen()) return json({ error: "Not found" }, 404); // launch gate: "send now" is dispatched by the delivery worker
  const a = await authorize(request, { mutating: true, bucket: "mutate", limit: 120 });
  if ("response" in a) return a.response;
  const b = await readJson(request, 512);
  if ("response" in b) return b.response;
  const parsed = confirmSchema.safeParse(b.body);
  if (!parsed.success) return json({ errors: zodErrors(parsed.error) }, 400);
  try { return json(await confirmHeldSchedule(a.user, (await ctx.params).id, { version: parsed.data.version })); } catch (e) { return errorResponse(e); }
}
