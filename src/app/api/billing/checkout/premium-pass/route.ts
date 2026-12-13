import { authorizeBilling, billingErrorResponse, json } from "@/modules/billing/http";
import { createPremiumPassCheckout, premiumCheckoutSchema } from "@/modules/billing/checkout/premium-pass";
import { readJson, zodErrors } from "@/modules/scheduling/http";
import { IDEMPOTENCY_KEY_RE } from "@/modules/wallet/publish";

/**
 * Start (or resume) a Premium Pass purchase: AUD 2.99, one pass, Stripe hosted Checkout, sandbox only (E2B).
 * Returns { orderId, checkoutUrl }. Nothing is granted here or on the return redirect: only the verified webhook grants a pass.
 * While purchasing is closed (committed state) this route answers 404 to everyone.
 */
export async function POST(request: Request) {
  const a = await authorizeBilling(request, { mutating: true, bucket: "checkout", limit: 10, newPurchase: true });
  if ("response" in a) return a.response;
  const key = request.headers.get("idempotency-key");
  if (!key || !IDEMPOTENCY_KEY_RE.test(key)) return json({ error: "A valid Idempotency-Key header is required.", code: "INVALID_IDEMPOTENCY_KEY" }, 400);
  const b = await readJson(request, 1024);
  if ("response" in b) return b.response;
  const parsed = premiumCheckoutSchema.safeParse(b.body);
  if (!parsed.success) return json({ errors: zodErrors(parsed.error) }, 400);
  try {
    const out = await createPremiumPassCheckout(a.user, parsed.data, { idempotencyKey: key });
    return json({ orderId: out.orderId, checkoutUrl: out.checkoutUrl }, out.replay ? 200 : 201);
  } catch (e) { return billingErrorResponse(e); }
}
