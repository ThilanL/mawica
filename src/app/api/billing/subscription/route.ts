import { authorizeBilling, billingErrorResponse, json } from "@/modules/billing/http";
import { getOwnSubscriptionStatus } from "@/modules/billing/checkout/subscription";
import { subscriptionManagementOpen } from "@/modules/billing/purchase-gate";
import { ownOpenChange } from "@/modules/billing/subscriptions/manage";

/**
 * The signed-in user's own membership state, and optionally one of their own subscription checkout attempts (?checkout=<id>), for the
 * membership page, plus its open plan change (E2D). Another user's attempt id is simply not reported. No Stripe ids or amounts.
 * 404 while subscriptions are closed.
 */
export async function GET(request: Request) {
  const a = await authorizeBilling(request, { mutating: false, bucket: "subscription-status", limit: 600, gate: subscriptionManagementOpen });
  if ("response" in a) return a.response;
  try {
    const status = await getOwnSubscriptionStatus(a.user, new URL(request.url).searchParams.get("checkout"));
    return json({ ...status, change: await ownOpenChange(a.user.id) }); // E2D: the open plan change, if any (no Stripe ids)
  } catch (e) { return billingErrorResponse(e); }
}
