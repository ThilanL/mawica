import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { DeleteAccountForm, RefundRequestInfo } from "@/components/account/DeleteAccount";
import { ACCOUNT_GATES } from "@/modules/account/flags";
import { deletionSummary } from "@/modules/account/deletion";
import { getSessionUser } from "@/modules/auth/session";

export const metadata: Metadata = { title: "Delete your account | mawica.", robots: { index: false } };
export const instant = false;

const aud = (minor: number) => new Intl.NumberFormat("en-AU", { style: "currency", currency: "AUD" }).format(minor / 100);
const day = (iso: string) => new Intl.DateTimeFormat("en-AU", { dateStyle: "medium", timeZone: "UTC" }).format(new Date(iso));
const section = "rounded-[1.75rem] bg-white/80 p-5 shadow-soft ring-1 ring-midnight/5 sm:p-6";

/** Phase 3F: everything the customer should know before deleting, then an explicit confirmation (gated until production review). */
export default async function DeleteAccountPage() {
  const user = await getSessionUser();
  if (!user) redirect("/sign-in?next=/account/delete");
  const s = await deletionSummary(user.id, new Date());
  const m = s.membership;
  const cards = s.scheduledCards.waiting + s.scheduledCards.paused + s.scheduledCards.awaitingConfirmation;
  return (
    <main className="bg-[linear-gradient(180deg,#fff8f4,#f3ebfb)] px-5 pb-24 pt-10 sm:pt-14">
      <div className="mx-auto w-full max-w-2xl">
        <Link href="/account" className="text-sm font-semibold text-ink-soft underline underline-offset-4 hover:text-midnight">&larr; Your account</Link>
        <p className="mt-6 text-sm font-semibold uppercase tracking-[0.22em]" style={{ color: "#a63d78" }}>Your account</p>
        <h1 className="mt-2 font-display text-4xl leading-tight sm:text-5xl">Delete your account</h1>
        <p className="mt-3 text-ink-soft">Here&rsquo;s exactly what happens when you delete your Mawica account. Take your time: nothing changes until you confirm at the bottom.</p>

        <div className="mt-8 flex flex-col gap-5">
          <section className={section} aria-labelledby="passes">
            <h2 id="passes" className="font-display text-2xl">Premium passes</h2>
            {s.passes.items.length === 0 ? <p className="mt-2 text-ink-soft">You don&rsquo;t have any purchased premium passes.</p> : (
              <>
                <p className="mt-2 text-ink-soft">{s.passes.available} available, {s.passes.reserved} reserved for scheduled cards{s.passes.refundPending ? `, ${s.passes.refundPending} being refunded` : ""}. Original value {aud(s.passes.originalValueMinor)}.</p>
                <ul className="mt-4 flex flex-col gap-3">
                  {s.passes.items.map((p) => (
                    <li key={p.id} className="rounded-2xl bg-[#f8f3fc] p-4">
                      <p className="font-semibold">Premium pass · {aud(p.unitAmountMinor)} · bought {day(p.purchasedAt)}</p>
                      <p className="mt-1 text-sm text-ink-soft">
                        {p.status === "REFUND_PENDING" || p.openRefund ? "A refund request for this pass is in progress. It continues even if you delete your account."
                          : p.status === "HELD" ? "Reserved for a scheduled card. Cancel that scheduled card first if you'd like to request a refund for this pass."
                          : p.voluntarilyRefundable ? `Unused: you can request a refund until ${day(p.voluntaryRefundUntil)}.`
                          : "Outside our 14-day voluntary refund period."}
                      </p>
                      {p.voluntarilyRefundable && <RefundRequestInfo />}
                    </li>
                  ))}
                </ul>
                <p className="mt-4 text-sm text-ink-soft">If you delete your account, passes without a refund in progress are given up. Your rights under the Australian Consumer Law are not affected: if something went wrong with a purchase, contact us and we&rsquo;ll review it, before or after deletion.</p>
              </>
            )}
          </section>

          <section className={section} aria-labelledby="membership">
            <h2 id="membership" className="font-display text-2xl">Membership</h2>
            {m ? (
              <>
                <p className="mt-2 text-ink-soft">Your {m.plan === "unlimited" ? "Unlimited" : m.plan === "plus" ? "Plus" : m.plan} membership {m.renews ? "renews automatically" : "will not renew"}{m.paidThrough ? `; paid until ${day(m.paidThrough)}` : ""}.</p>
                <p className="mt-2 text-ink-soft">Deleting your account cancels future renewals. It does not refund the current period automatically.</p>
                {m.arrears && <p className="mt-2 text-ink-soft">A membership payment is currently unpaid. You can still delete your account; the unpaid amount stays a separate billing matter under your deletion reference.</p>}
              </>
            ) : <p className="mt-2 text-ink-soft">You&rsquo;re on the Free plan. There&rsquo;s nothing to cancel.</p>}
          </section>

          <section className={section} aria-labelledby="cards">
            <h2 id="cards" className="font-display text-2xl">Your cards</h2>
            <ul className="mt-2 list-disc space-y-1 pl-5 text-ink-soft">
              <li>{cards ? `${cards} scheduled card${cards === 1 ? "" : "s"} will be cancelled and never delivered. Credits held for them are released.` : "No scheduled cards."}</li>
              <li>{s.publishedCards ? `${s.publishedCards} delivered card link${s.publishedCards === 1 ? "" : "s"} will stop working.` : "No delivered card links."} We can&rsquo;t recall copies or screenshots a recipient already has.</li>
              <li>Your personal photos ({s.personalMedia}), saved recipients ({s.savedRecipients}), card messages and profile are removed.</li>
            </ul>
          </section>

          <section className={section} aria-labelledby="kept">
            <h2 id="kept" className="font-display text-2xl">What we keep</h2>
            <p className="mt-2 text-ink-soft">Records of payments, refunds and passes are kept for up to seven years for tax and accounting, linked to an internal reference instead of your name or email. They never include your card messages, photos or recipients. You&rsquo;re signed out everywhere and can&rsquo;t sign in to this account again.</p>
          </section>

          <DeleteAccountForm forfeitable={s.passes.forfeitable} available={ACCOUNT_GATES.selfServiceDeletion} />
        </div>
      </div>
    </main>
  );
}
