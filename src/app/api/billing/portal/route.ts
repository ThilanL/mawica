import { authorizeBilling, billingErrorResponse, json } from "@/modules/billing/http";
import { subscriptionManagementOpen } from "@/modules/billing/purchase-gate";
import { createOwnPortalSession } from "@/modules/billing/subscriptions/manage";

/**
 * A Stripe Customer Portal session for the caller's own billing account (E2D, sandbox): returns { url } on billing.stripe.com only.
 * Unavailable until the owner approves and creates the Portal configuration (STRIPE_PORTAL_CONFIGURATION_ID). 404 while closed.
 */
export async function POST(request: Request) {
  const a = await authorizeBilling(request, { mutating: true, bucket: "portal", limit: 20, gate: subscriptionManagementOpen });
  if ("response" in a) return a.response;
  try {
    return json(await createOwnPortalSession(a.user));
  } catch (e) { return billingErrorResponse(e); }
}
