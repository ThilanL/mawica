import { authorizeBilling, billingErrorResponse, json, notFound } from "@/modules/billing/http";
import { getOwnOrderStatus } from "@/modules/billing/checkout/premium-pass";

type Ctx = { params: Promise<{ id: string }> };

/**
 * The signed-in user's own order status (for the purchase success and cancelled pages). Another user's order, a malformed id and
 * a missing order all answer the same 404. No Stripe ids or payment details are returned.
 */
export async function GET(request: Request, ctx: Ctx) {
  const a = await authorizeBilling(request, { mutating: false, bucket: "order-status", limit: 600 });
  if ("response" in a) return a.response;
  try {
    const status = await getOwnOrderStatus(a.user, (await ctx.params).id);
    return status ? json(status) : notFound();
  } catch (e) { return billingErrorResponse(e); }
}
