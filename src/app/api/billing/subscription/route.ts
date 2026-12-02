import { authorizeBilling, billingErrorResponse, json } from "@/modules/billing/http";
import { getOwnSubscriptionStatus } from "@/modules/billing/checkout/subscription";
import { subscriptionCheckoutOpen } from "@/modules/billing/purchase-gate";

/**
 * The signed-in user's own membership state, and optionally one of their own subscription checkout attempts (?checkout=<id>), for the
 * membership page. Another user's attempt id is simply not reported. No Stripe ids or amounts. 404 while subscriptions are closed.
 */
export async function GET(request: Request) {
  const a = await authorizeBilling(request, { mutating: false, bucket: "subscription-status", limit: 600, gate: subscriptionCheckoutOpen });
  if ("response" in a) return a.response;
  try {
    return json(await getOwnSubscriptionStatus(a.user, new URL(request.url).searchParams.get("checkout")));
  } catch (e) { return billingErrorResponse(e); }
}
