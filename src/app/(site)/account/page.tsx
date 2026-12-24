import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { AccountSettings } from "@/components/auth/AccountSettings";
import { DeliveryNotice } from "@/components/account/DeliveryNotice";
import { deliveryOverview } from "@/modules/scheduling/service";
import { SCHEDULING_GATES } from "@/modules/scheduling/flags";
import { db } from "@/lib/db";
import { getSessionUser } from "@/modules/auth/session";
import { isPilotAccount } from "@/modules/holowish/pilot-config";
import { prepareStagingSandbox, stagingUserAllowed, subscriptionManagementOpen } from "@/modules/billing/purchase-gate";

export const metadata: Metadata = { title: "Your account | mawica.", robots: { index: false } };
// Reads the session at request time. Blocking (not streamed) so a signed-out visit gets a real 307 redirect.
export const instant = false;

export default async function AccountPage() {
  const user = await getSessionUser();
  if (!user) redirect("/sign-in?next=/account");
  const profile = await db.profile.upsert({ where: { userId: user.id }, update: {}, create: { userId: user.id, termsAcceptedAt: new Date() }, select: { displayName: true, timeZone: true } });
  const initial = Array.from((profile.displayName?.trim() || user.email))[0]?.toUpperCase() ?? "?";
  const delivery = await deliveryOverview(user.id); // Phase 3E: paused / renewal-pending / cards needing review
  // Scheduling launch gate: the list stays reachable for anyone who already has a schedule (to view or cancel it), hidden otherwise.
  const showScheduled = SCHEDULING_GATES.newSchedules || (await db.scheduledDelivery.count({ where: { ownerId: user.id } })) > 0;
  await prepareStagingSandbox();
  const membership = subscriptionManagementOpen() && stagingUserAllowed(user); // C-2: staging shows it to allowlisted test users only
  return (
    <main className="bg-[linear-gradient(180deg,#fff8f4,#f3ebfb)] px-5 pb-24 pt-10 sm:pt-14">
      <div className="mx-auto w-full max-w-xl">
        <div className="flex items-center gap-4">
          <span aria-hidden className="grid size-14 place-items-center rounded-full bg-[linear-gradient(145deg,#3a2556,#2a1b3d)] font-display text-2xl text-ivory shadow-soft">{initial}</span>
          <div>
            <p className="text-sm font-semibold uppercase tracking-[0.22em]" style={{ color: "#a63d78" }}>Your account</p>
            <h1 className="font-display text-3xl leading-tight sm:text-4xl">{profile.displayName?.trim() ? `Hello, ${profile.displayName.trim()}` : "Welcome back"}</h1>
          </div>
        </div>
        <div className="mt-8 empty:hidden"><DeliveryNotice overview={delivery} /></div>
        <Link href="/account/wallet" className="mt-8 flex items-center justify-between gap-4 rounded-[1.75rem] bg-[linear-gradient(150deg,#3a2556,#2a1b3d)] p-6 text-ivory shadow-lift ring-1 ring-white/10 transition hover:-translate-y-0.5 focus-visible:outline-offset-4">
          <span>
            <span className="block text-sm font-semibold uppercase tracking-[0.18em] text-ivory/70">Card Wallet</span>
            <span className="mt-1 block font-display text-2xl">See your cards and credits</span>
          </span>
          <span aria-hidden className="text-2xl">&rarr;</span>
        </Link>
        {membership && (
          <Link href="/account/membership" className="mt-4 flex items-center justify-between gap-4 rounded-[1.75rem] bg-white/80 p-6 shadow-soft ring-1 ring-midnight/5 transition hover:-translate-y-0.5 focus-visible:outline-offset-4">
            <span>
              <span className="block text-sm font-semibold uppercase tracking-[0.18em] text-ink-soft">Membership</span>
              <span className="mt-1 block font-display text-2xl">Your plan and billing</span>
            </span>
            <span aria-hidden className="text-2xl">&rarr;</span>
          </Link>
        )}
        {showScheduled && (
          <Link href="/account/scheduled" className="mt-4 flex items-center justify-between gap-4 rounded-[1.75rem] bg-white/80 p-6 shadow-soft ring-1 ring-midnight/5 transition hover:-translate-y-0.5 focus-visible:outline-offset-4">
            <span>
              <span className="block text-sm font-semibold uppercase tracking-[0.18em] text-ink-soft">Scheduled cards</span>
              <span className="mt-1 block font-display text-2xl">Cards waiting to be delivered</span>
            </span>
            <span aria-hidden className="text-2xl">&rarr;</span>
          </Link>
        )}
        {isPilotAccount(user) && (
          <Link href="/account/holowish" className="mt-4 flex items-center justify-between gap-4 rounded-[1.75rem] bg-white/80 p-6 shadow-soft ring-1 ring-midnight/5 transition hover:-translate-y-0.5 focus-visible:outline-offset-4">
            <span>
              <span className="block text-sm font-semibold uppercase tracking-[0.18em] text-ink-soft">HoloWish private pilot</span>
              <span className="mt-1 block font-display text-2xl">Your HoloWish cards</span>
            </span>
            <span aria-hidden className="text-2xl">&rarr;</span>
          </Link>
        )}
        <Link href="/account/notifications" className="mt-4 flex items-center justify-between gap-4 rounded-[1.75rem] bg-white/80 p-6 shadow-soft ring-1 ring-midnight/5 transition hover:-translate-y-0.5 focus-visible:outline-offset-4">
          <span>
            <span className="block text-sm font-semibold uppercase tracking-[0.18em] text-ink-soft">Notifications</span>
            <span className="mt-1 block font-display text-2xl">Updates about your cards</span>
          </span>
          <span className="flex items-center gap-3">
            {delivery.unreadNotifications > 0 && <span className="rounded-full bg-[#a63d78] px-3 py-1 text-sm font-semibold text-white">{delivery.unreadNotifications}<span className="sr-only"> new</span></span>}
            <span aria-hidden className="text-2xl">&rarr;</span>
          </span>
        </Link>
        <div className="mt-6">
          <AccountSettings initial={{ email: user.email, emailVerified: user.emailVerified, displayName: profile.displayName, timeZone: profile.timeZone }} />
        </div>
        <p className="mt-8 text-center text-sm text-ink-soft">
          <Link href="/account/delete" className="font-semibold underline underline-offset-4 hover:text-midnight">Delete my account</Link>
        </p>
      </div>
    </main>
  );
}
