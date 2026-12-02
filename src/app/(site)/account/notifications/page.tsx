import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { NotificationList } from "@/components/notifications/NotificationList";
import { db } from "@/lib/db";
import { getSessionUser } from "@/modules/auth/session";
import { listInApp } from "@/modules/notifications/inapp";

export const metadata: Metadata = { title: "Notifications | mawica.", robots: { index: false } };
export const instant = false;

/** Phase 3E (P3-8): persistent in-app notification history. Nothing here is emailed or pushed. */
export default async function NotificationsPage() {
  const user = await getSessionUser();
  if (!user) redirect("/sign-in?next=/account/notifications");
  const acc = await db.creditAccount.findUnique({ where: { userId: user.id }, select: { id: true } });
  const items = acc ? await db.$transaction((tx) => listInApp(tx, acc.id, { limit: 50 })) : [];
  return (
    <main className="bg-[linear-gradient(180deg,#fff8f4,#f3ebfb)] px-5 pb-24 pt-10 sm:pt-14">
      <div className="mx-auto w-full max-w-2xl">
        <Link href="/account" className="text-sm font-semibold text-ink-soft underline underline-offset-4 hover:text-midnight">&larr; Your account</Link>
        <p className="mt-6 text-sm font-semibold uppercase tracking-[0.22em]" style={{ color: "#a63d78" }}>Your account</p>
        <h1 className="mt-2 font-display text-4xl leading-tight sm:text-5xl">Notifications</h1>
        <p className="mt-3 text-ink-soft">Updates about your scheduled cards and membership. They stay here until you dismiss them.</p>
        <div className="mt-8"><NotificationList initial={items} /></div>
      </div>
    </main>
  );
}
