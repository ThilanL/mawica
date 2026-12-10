import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { connection } from "next/server";
import { MembershipView } from "@/components/billing/MembershipView";
import { getSessionUser } from "@/modules/auth/session";
import { membershipOffer } from "@/modules/billing/membership-offer";
import { SandboxModeBanner } from "@/components/billing/SandboxModeBanner";
import { prepareStagingSandbox, stagingSandboxModeFor, stagingUserAllowed, subscriptionCheckoutOpen, subscriptionManagementOpen } from "@/modules/billing/purchase-gate";

export const metadata: Metadata = { title: "Membership | mawica.", robots: { index: false, follow: false } };
// Reads the session at request time; never cached or prerendered.
export const instant = false;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * E3 membership page: plans, the member's current state and every E2C/E2D action (subscribe, switch interval, move to Free, keep,
 * withdraw a change, Stripe billing). Also the Stripe Checkout and Customer Portal return page. 404 while subscriptions are closed
 * (committed state), and in staging also for anyone not on the approved test-user allowlist (C-2). It never grants anything: all
 * state comes from the owner-only status API, which changes only on verified facts.
 */
export default async function MembershipPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  await connection(); // request time only: a build-time prerender of the closed gate was cached as a permanent 404 (3 Dec 2026)
  await prepareStagingSandbox();
  if (!subscriptionManagementOpen()) notFound(); // P2C: management stays reachable while new purchases are paused
  const q = await searchParams;
  const checkout = typeof q.checkout === "string" && UUID_RE.test(q.checkout) ? q.checkout : null;
  const cancelled = checkout !== null && q.cancelled === "1";
  const user = await getSessionUser();
  if (!user) redirect(`/sign-in?next=${encodeURIComponent(checkout ? `/account/membership?checkout=${checkout}${cancelled ? "&cancelled=1" : ""}` : "/account/membership")}`);
  if (!stagingUserAllowed(user)) notFound();
  return (
    <main className="bg-[linear-gradient(180deg,#fff8f4,#f3ebfb)] px-5 pb-24 pt-10 sm:pt-14">
      <div className="mx-auto w-full max-w-2xl">
        <Link href="/account" className="text-sm font-semibold text-ink-soft underline underline-offset-4 hover:text-midnight">&larr; Your account</Link>
        <p className="mt-6 text-sm font-semibold uppercase tracking-[0.22em]" style={{ color: "#a63d78" }}>Membership</p>
        <h1 className="mt-2 font-display text-4xl leading-tight sm:text-5xl">Your plan</h1>
        {stagingSandboxModeFor(user) && <div className="mt-6"><SandboxModeBanner /></div>}
        <div className="mt-8"><MembershipView offer={membershipOffer()} checkoutId={checkout} cancelled={cancelled} purchasesOpen={subscriptionCheckoutOpen()} /></div>
      </div>
    </main>
  );
}
