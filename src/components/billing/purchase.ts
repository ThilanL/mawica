/**
 * Browser side of the E2B Premium Pass purchase (plan §2, §14). Plain module for client components: it imports no billing, Stripe or
 * server code and knows no price ids, amounts or keys. The server decides everything; the browser sends only the purpose and, for a
 * card purchase, the publish key of its own draft.
 *
 * The last attempt (order id, Idempotency-Key and body) is kept in this tab's sessionStorage so "Try again" on the cancelled page can
 * resume the SAME order while its Stripe session is still open. It holds no payment data.
 */

export type PurchaseBody = { purpose: "general" } | { purpose: "card"; publishKey: string };
type Attempt = { orderId?: string; key: string; body: PurchaseBody };

export const PURCHASE_KEY = "mawica.purchase";
const CHECKOUT_HOST = "checkout.stripe.com";
export const PASS_PRICE_LABEL = "AUD 2.99";
/**
 * P2E (WP-X): the tax line shown next to every price. Mawica is not registered for GST (src/content/company.ts and the legal pages'
 * OperatorIdentity say the same), so prices are final and include no GST. Never imply a GST registration.
 */
export const PRICE_TAX_NOTE = "Prices are in Australian dollars. No GST is charged: Mawica is not registered for GST.";
/** Support contact for purchase questions (public support mailbox, owner decision O-9). */
export const SUPPORT_EMAIL = "hello@mawica.com";
/**
 * P2C/P2E: what a customer reads while the server-only kill switch has paused new purchases. It must say plainly that nothing they
 * already have changes. The server's 503 PURCHASES_PAUSED answer carries its own short message; this is the fallback and the notice.
 */
export const PURCHASES_PAUSED_NOTICE = "Premium passes are paused for a short while. Everything you already have is unaffected: your cards, premium passes and credits work as normal.";
export const PURCHASES_PAUSED_MESSAGE = "New purchases are paused for a short while. No payment was taken, and everything you already have is unaffected: your cards, premium passes, credits and membership work as normal. Please try again later.";

/** Only Stripe's hosted Checkout over https is ever navigated to (plan §2: the client refuses any other host). */
export function isStripeCheckoutUrl(raw: unknown): raw is string {
  if (typeof raw !== "string") return false;
  try {
    const u = new URL(raw);
    return u.protocol === "https:" && u.host === CHECKOUT_HOST && !u.username && !u.password;
  } catch {
    return false;
  }
}

export function readAttempt(): Attempt | null {
  try {
    const raw = window.sessionStorage.getItem(PURCHASE_KEY);
    if (!raw) return null;
    const a = JSON.parse(raw) as Attempt;
    if (typeof a?.key !== "string" || !a.body || (a.body.purpose !== "general" && a.body.purpose !== "card")) return null;
    return a;
  } catch {
    return null;
  }
}

export function clearAttempt(): void {
  try { window.sessionStorage.removeItem(PURCHASE_KEY); } catch { /* storage unavailable */ }
}

function saveAttempt(a: Attempt): void {
  try { window.sessionStorage.setItem(PURCHASE_KEY, JSON.stringify(a)); } catch { /* resume is a convenience only */ }
}

const MESSAGES: Record<number, string> = {
  401: "Please sign in again to buy a premium pass.",
  404: "Premium passes can't be bought right now.",
  429: "You've tried a few times. Please wait a little and try again.",
};

/**
 * Starts (or, with `resume`, re-opens) a purchase and navigates to Stripe Checkout. Resolves to an error message for the person, or
 * null once navigation has begun. `navigate` is injectable for tests.
 */
export async function startPremiumPurchase(body: PurchaseBody, opts: { resume?: Attempt; navigate?: (url: string) => void } = {}): Promise<string | null> {
  const attempt: Attempt = opts.resume ?? { key: crypto.randomUUID(), body };
  saveAttempt(attempt);
  let res: Response;
  try {
    res = await fetch("/api/billing/checkout/premium-pass", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json", "Idempotency-Key": attempt.key },
      body: JSON.stringify(attempt.body),
    });
  } catch {
    return "Could not reach the server. Check your connection and try again.";
  }
  const data = (await res.json().catch(() => ({}))) as { orderId?: string; checkoutUrl?: unknown; error?: string; code?: string };
  if (res.status === 201 || res.status === 200) {
    if (!isStripeCheckoutUrl(data.checkoutUrl)) return "Purchases are temporarily unavailable.";
    saveAttempt({ ...attempt, orderId: data.orderId });
    (opts.navigate ?? ((u) => window.location.assign(u)))(data.checkoutUrl);
    return null;
  }
  // The resumed order has ended (its session expired): start a fresh purchase once, with a new key.
  if (opts.resume && data.code === "ORDER_CLOSED") return startPremiumPurchase(attempt.body, { navigate: opts.navigate });
  if (data.code === "PURCHASES_PAUSED") return data.error ?? PURCHASES_PAUSED_MESSAGE;
  if (res.status === 409 || res.status === 422 || res.status === 503 || res.status === 502) return data.error ?? "Purchases are temporarily unavailable.";
  return MESSAGES[res.status] ?? "Something went wrong. Please try again.";
}
