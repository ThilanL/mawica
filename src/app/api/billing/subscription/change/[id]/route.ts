import { authorizeBilling, billingErrorResponse, json } from "@/modules/billing/http";
import { subscriptionManagementOpen } from "@/modules/billing/purchase-gate";
import { cancelPlanChange } from "@/modules/billing/subscriptions/manage";

type Ctx = { params: Promise<{ id: string }> };

/**
 * Withdraw one of the caller's own plan changes before it takes effect (E2D). Another user's change, a malformed id and a missing
 * change all answer the same 404. A change already sent for payment (or a confirmed cancellation) cannot be withdrawn here.
 */
export async function DELETE(request: Request, ctx: Ctx) {
  const a = await authorizeBilling(request, { mutating: true, bucket: "subscription-change", limit: 10, gate: subscriptionManagementOpen });
  if ("response" in a) return a.response;
  try {
    return json({ change: await cancelPlanChange(a.user, (await ctx.params).id) });
  } catch (e) { return billingErrorResponse(e); }
}
