import { authorizeBilling, billingErrorResponse, json } from "@/modules/billing/http";
import { subscriptionManagementOpen } from "@/modules/billing/purchase-gate";
import { planChangeSchema, requestPlanChange } from "@/modules/billing/subscriptions/manage";
import { readJson, zodErrors } from "@/modules/scheduling/http";
import { IDEMPOTENCY_KEY_RE } from "@/modules/wallet/publish";

/**
 * Change the caller's own membership (E2D, sandbox): {plan:"plus", interval:"month"|"year"} or {plan:"free"} (cancel at the end of the
 * paid period). Requires an Idempotency-Key. The change is recorded and sent to Stripe; it takes effect only on the verified provider
 * fact (payment of the proration invoice, the renewal, or the confirmed cancellation). 404 while subscriptions are closed.
 */
export async function POST(request: Request) {
  const a = await authorizeBilling(request, { mutating: true, bucket: "subscription-change", limit: 10, gate: subscriptionManagementOpen });
  if ("response" in a) return a.response;
  const key = request.headers.get("idempotency-key");
  if (!key || !IDEMPOTENCY_KEY_RE.test(key)) return json({ error: "A valid Idempotency-Key header is required.", code: "INVALID_IDEMPOTENCY_KEY" }, 400);
  const b = await readJson(request, 1024);
  if ("response" in b) return b.response;
  const parsed = planChangeSchema.safeParse(b.body);
  if (!parsed.success) return json({ errors: zodErrors(parsed.error) }, 400);
  try {
    const out = await requestPlanChange(a.user, parsed.data, { idempotencyKey: key });
    return json({ change: out.change, submitted: out.submitted }, out.replay ? 200 : 201);
  } catch (e) { return billingErrorResponse(e); }
}
