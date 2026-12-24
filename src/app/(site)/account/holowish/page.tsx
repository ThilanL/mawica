import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { PilotCards } from "@/components/account/PilotCards";
import { getSessionUser } from "@/modules/auth/session";
import { isPilotAccount } from "@/modules/holowish/pilot-config";
import { listPilotCards } from "@/modules/holowish/pilot";

// Generic title: it is also sent to visitors who are turned away.
export const metadata: Metadata = { title: "Your account | mawica.", robots: { index: false } };
export const instant = false;

/** HoloWish private pilot (temporary): the pilot account's own cards, with deletion. Stays available after the kill switch is used. */
export default async function HoloWishPilotPage() {
  const user = await getSessionUser();
  if (!user) redirect("/sign-in?next=/account");
  if (!isPilotAccount(user)) notFound();
  return (
    <main className="px-5 pb-24 pt-10 sm:pt-14">
      <div className="mx-auto w-full max-w-xl">
        <Link href="/account" className="text-sm text-ink-soft underline underline-offset-4">Your account</Link>
        <h1 className="mt-3 font-display text-4xl">Your HoloWish cards</h1>
        <p className="mt-3 text-ink-soft">Private pilot. Deleting a card closes its link at once and removes its video from storage.</p>
        <PilotCards cards={await listPilotCards(user)} />
      </div>
    </main>
  );
}
