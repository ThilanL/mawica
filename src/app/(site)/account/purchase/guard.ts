import { notFound, redirect } from "next/navigation";
import { connection } from "next/server";
import { getSessionUser } from "@/modules/auth/session";
import { premiumBillingAvailable, prepareStagingSandbox, stagingUserAllowed } from "@/modules/billing/purchase-gate";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Guard shared by the E2B purchase return pages (plan §14): 404 while the premium billing path is not configured (both gates AND the
 * D-1 runtime guard, or the staging path). P2C: NOT tied to the kill switch, so a payment already in flight can still be followed to
 * completion while new purchases are paused. Also: 404 for a malformed order id, sign-in required, and in staging 404 unless the user is on the approved test-user allowlist (C-2). The order itself is checked by the owner-only status API in the browser.
 */
export async function purchasePageOrder(searchParams: Promise<Record<string, string | string[] | undefined>>, page: "success" | "cancelled"): Promise<string> {
  await connection(); // request time only: a build-time prerender of the closed gate was cached as a permanent 404 (3 Dec 2026)
  await prepareStagingSandbox();
  if (!premiumBillingAvailable()) notFound();
  const raw = (await searchParams).order;
  const orderId = typeof raw === "string" ? raw : "";
  if (!UUID_RE.test(orderId)) notFound();
  const user = await getSessionUser();
  if (!user) redirect(`/sign-in?next=${encodeURIComponent(`/account/purchase/${page}?order=${orderId}`)}`);
  if (!stagingUserAllowed(user)) notFound();
  return orderId;
}

export const shell = "bg-[linear-gradient(180deg,#fff8f4,#f3ebfb)] px-5 pb-24 pt-10 sm:pt-14";
