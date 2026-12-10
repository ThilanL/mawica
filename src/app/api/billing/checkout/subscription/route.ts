import { authorizeBilling, billingErrorResponse, json } from "@/modules/billing/http";
import { createSubscriptionCheckout, subscriptionCheckoutSchema } from "@/modules/billing/checkout/subscription";
import { subscriptionManagementOpen } from "@/modules/billing/purchase-gate";
import { readJson, zodErrors } from "@/modules/scheduling/http";
import { IDEMPOTENCY_KEY_RE } from "@/modules/wallet/publish";

/**
 * Start (or resume) a Plus subscription: monthly or annual, Stripe hosted Checkout, sandbox only (E2C). Body {plan:"plus", interval}.
 * Returns { checkoutId, checkoutUrl }. Nothing is activated here or on the return redirect: only the verified subscription and invoice
 * facts activate a membership. While subscription purchasing is closed (committed state) this route answers 404 to everyone.
 */
export async function POST(request: Request) {
  const a = await authorizeBilling(request, { mutating: true, bucket: "subscribe", limit: 10, gate: subscriptionManagementOpen, newPurchase: true });
  if ("response" in a) return a.response;
  const key = request.headers.get("idempotency-key");
  if (!key || !IDEMPOTENCY_KEY_RE.test(key)) return json({ error: "A valid Idempotency-Key header is required.", code: "INVALID_IDEMPOTENCY_KEY" }, 400);
  const b = await readJson(request, 1024);
  if ("response" in b) return b.response;
  const parsed = subscriptionCheckoutSchema.safeParse(b.body);
  if (!parsed.success) return json({ errors: zodErrors(parsed.error) }, 400);
  try {
    const out = await createSubscriptionCheckout(a.user, parsed.data, { idempotencyKey: key });
    return json({ checkoutId: out.checkoutId, checkoutUrl: out.checkoutUrl }, out.replay ? 200 : 201);
  } catch (e) { return billingErrorResponse(e); }
}
