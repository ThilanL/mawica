/**
 * Browser side of the membership page (E3). Plain module for client components: no billing, Stripe or server imports, no price ids,
 * amounts or keys. The server decides everything; the browser sends only the plan and interval, with an Idempotency-Key per action.
 * It navigates only to Stripe's hosted Checkout (checkout.stripe.com) or Customer Portal (billing.stripe.com).
 */
import { isStripeCheckoutUrl } from "@/components/billing/purchase";

export type Interval = "month" | "year";
export type MembershipState = "PENDING" | "ACTIVE" | "GRACE" | "SUSPENDED" | "CANCEL_SCHEDULED" | "RENEWAL_UNVERIFIED" | "ENDED";
export type MembershipStatus = {
  subscription: null | { plan: string; interval: Interval; state: MembershipState; paidThrough: string | null; cancelAtPeriodEnd: boolean; graceEndsAt: string | null };
  checkout?: { status: "OPEN" | "COMPLETED" | "EXPIRED" };
  change: null | { id: string; kind: string; status: string; toPlan: string; toInterval: Interval; effectiveMode: string; submitted: boolean };
};
export type ChangeBody = { plan: "plus"; interval: Interval } | { plan: "free" };
type Nav = { navigate?: (url: string) => void };

export const SUBSCRIBE_KEY = "mawica.subscribe";
const PORTAL_HOST = "billing.stripe.com";

/** Only Stripe's hosted Customer Portal over https is ever navigated to. */
export function isStripePortalUrl(raw: unknown): raw is string {
  if (typeof raw !== "string") return false;
  try {
    const u = new URL(raw);
    return u.protocol === "https:" && u.host === PORTAL_HOST && !u.username && !u.password;
  } catch {
    return false;
  }
}

const MESSAGES: Record<number, string> = {
  401: "Please sign in again.",
  403: "Please reload the page and try again.",
  404: "Memberships can't be changed right now.",
  429: "You've tried a few times. Please wait a little and try again.",
};
const OFFLINE = "Could not reach the server. Check your connection and try again.";

async function send(url: string, method: string, body?: unknown, key?: string): Promise<{ status: number; data: Record<string, unknown> } | null> {
  try {
    const headers: Record<string, string> = {};
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (key) headers["Idempotency-Key"] = key;
    const res = await fetch(url, { method, credentials: "same-origin", cache: "no-store", headers, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, data: (await res.json().catch(() => ({}))) as Record<string, unknown> };
  } catch {
    return null;
  }
}
const refusal = (r: { status: number; data: Record<string, unknown> }) =>
  r.status === 400 || r.status === 409 || r.status === 422 || r.status === 502 || r.status === 503
    ? (typeof r.data.error === "string" ? r.data.error : "Billing is temporarily unavailable.")
    : MESSAGES[r.status] ?? "Something went wrong. Please try again.";

/** The signed-in member's own state (and their own checkout attempt). null when it could not be read. */
export async function fetchMembership(checkoutId: string | null): Promise<MembershipStatus | "closed" | null> {
  const r = await send(`/api/billing/subscription${checkoutId ? `?checkout=${encodeURIComponent(checkoutId)}` : ""}`, "GET");
  if (!r) return null;
  if (r.status === 404) return "closed";
  return r.status === 200 ? (r.data as MembershipStatus) : null;
}

function readSubscribeKey(interval: Interval): string {
  try {
    const raw = window.sessionStorage.getItem(SUBSCRIBE_KEY);
    const a = raw ? (JSON.parse(raw) as { key?: unknown; interval?: unknown }) : null;
    if (a && typeof a.key === "string" && a.interval === interval) return a.key; // resume the same Checkout while it is open
  } catch { /* storage unavailable */ }
  const key = crypto.randomUUID();
  try { window.sessionStorage.setItem(SUBSCRIBE_KEY, JSON.stringify({ key, interval })); } catch { /* resume is a convenience only */ }
  return key;
}
export function clearSubscribeKey(): void {
  try { window.sessionStorage.removeItem(SUBSCRIBE_KEY); } catch { /* storage unavailable */ }
}

/** Starts (or resumes) Plus Checkout and navigates there. Resolves to a message for the person, or null once navigation began. */
export async function startSubscription(interval: Interval, opts: Nav & { retried?: boolean } = {}): Promise<string | null> {
  const r = await send("/api/billing/checkout/subscription", "POST", { plan: "plus", interval }, readSubscribeKey(interval));
  if (!r) return OFFLINE;
  if (r.status === 200 || r.status === 201) {
    if (!isStripeCheckoutUrl(r.data.checkoutUrl)) return "Purchases are temporarily unavailable.";
    (opts.navigate ?? ((u) => window.location.assign(u)))(r.data.checkoutUrl);
    return null;
  }
  // The earlier attempt has ended: start once more with a new key.
  if (!opts.retried && r.data.code === "CHECKOUT_CLOSED") { clearSubscribeKey(); return startSubscription(interval, { ...opts, retried: true }); }
  return refusal(r);
}

/** Requests a plan change (one key per click; the server replays a repeated key). */
export async function requestChange(body: ChangeBody, key: string = crypto.randomUUID()): Promise<string | null> {
  const r = await send("/api/billing/subscription/change", "POST", body, key);
  if (!r) return OFFLINE;
  return r.status === 200 || r.status === 201 ? null : refusal(r);
}

export async function withdrawChange(id: string): Promise<string | null> {
  const r = await send(`/api/billing/subscription/change/${encodeURIComponent(id)}`, "DELETE");
  if (!r) return OFFLINE;
  return r.status === 200 ? null : refusal(r);
}

export async function keepMembership(): Promise<string | null> {
  const r = await send("/api/billing/subscription/keep", "POST", {});
  if (!r) return OFFLINE;
  return r.status === 200 || r.status === 202 ? null : refusal(r);
}

/** Opens Stripe's Customer Portal (payment method, invoices). */
export async function openBillingPortal(opts: Nav = {}): Promise<string | null> {
  const r = await send("/api/billing/portal", "POST", {});
  if (!r) return OFFLINE;
  if (r.status === 200) {
    if (!isStripePortalUrl(r.data.url)) return "Billing management is not available yet.";
    (opts.navigate ?? ((u) => window.location.assign(u)))(r.data.url);
    return null;
  }
  return refusal(r);
}
