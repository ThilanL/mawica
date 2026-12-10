import { authorizeBilling, billingErrorResponse, json } from "@/modules/billing/http";
import { subscriptionManagementOpen } from "@/modules/billing/purchase-gate";
import { keepMembership } from "@/modules/billing/subscriptions/manage";

/** Keep the caller's own membership: revoke its scheduled cancellation at Stripe (E2D). Confirmed by the verified provider fact. */
export async function POST(request: Request) {
  const a = await authorizeBilling(request, { mutating: true, bucket: "subscription-change", limit: 10, gate: subscriptionManagementOpen });
  if ("response" in a) return a.response;
  try {
    return json(await keepMembership(a.user), 202);
  } catch (e) { return billingErrorResponse(e); }
}
