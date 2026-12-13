import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { WalletView } from "@/components/wallet/WalletView";
import { getSessionUser } from "@/modules/auth/session";
import { SandboxModeBanner } from "@/components/billing/SandboxModeBanner";
import { premiumBillingAvailable, premiumCheckoutOpen, prepareStagingSandbox, stagingSandboxModeFor, stagingUserAllowed, subscriptionCheckoutOpen } from "@/modules/billing/purchase-gate";

export const metadata: Metadata = { title: "Card wallet | mawica.", robots: { index: false } };
// Reads the session at request time (same pattern as /account). All numbers come from /api/wallet in the browser.
export const instant = false;

export default async function WalletPage() {
  const user = await getSessionUser();
  if (!user) redirect("/sign-in?next=/account/wallet");
  await prepareStagingSandbox();
  const purchaseEnabled = premiumCheckoutOpen() && stagingUserAllowed(user); // C-2: staging offers purchases to allowlisted test users only
  const plusAvailable = subscriptionCheckoutOpen() && stagingUserAllowed(user); // same gates as /account/membership
  // P2C/P2E: the billing path is configured but the kill switch has paused new purchases → a notice instead of the button.
  const purchasePaused = premiumBillingAvailable() && !premiumCheckoutOpen() && stagingUserAllowed(user);
  const sandbox = stagingSandboxModeFor(user);
  return (
    <main className="bg-[linear-gradient(180deg,#fff8f4,#f3ebfb)] px-5 pb-24 pt-10 sm:pt-14">
      <div className="mx-auto w-full max-w-2xl">
        <Link href="/account" className="text-sm font-semibold text-ink-soft underline underline-offset-4 hover:text-midnight">&larr; Your account</Link>
        <p className="mt-6 text-sm font-semibold uppercase tracking-[0.22em]" style={{ color: "#a63d78" }}>Your cards</p>
        <h1 className="mt-2 font-display text-4xl leading-tight sm:text-5xl">My Card Wallet</h1>
        {sandbox && <div className="mt-6"><SandboxModeBanner /></div>}
        <div className="mt-8"><WalletView purchaseEnabled={purchaseEnabled} plusAvailable={plusAvailable} purchasePaused={purchasePaused} /></div>
      </div>
    </main>
  );
}
