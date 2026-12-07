import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { DeleteAccountForm, RefundRequestInfo } from "@/components/account/DeleteAccount";
import { company } from "@/content/company";
import { ACCOUNT_GATES } from "@/modules/account/flags";
import { deletionSummary } from "@/modules/account/deletion";
import { getSessionUser } from "@/modules/auth/session";

export const metadata: Metadata = { title: "Delete your account | mawica.", robots: { index: false } };
export const instant = false;

const aud = (minor: number) => new Intl.NumberFormat("en-AU", { style: "currency", currency: "AUD" }).format(minor / 100);
const day = (iso: string) => new Intl.DateTimeFormat("en-AU", { dateStyle: "medium", timeZone: "UTC" }).format(new Date(iso));
const section = "rounded-[1.75rem] bg-white/80 p-5 shadow-soft ring-1 ring-midnight/5 sm:p-6";
const link = "font-semibold text-midnight underline underline-offset-4";

/**
 * Everything the customer should know before deleting. Self-service deletion is gated off (ACCOUNT_GATES.selfServiceDeletion), so at the
 * free-only launch deletion is requested by email and carried out by us; the wording below follows removePersonalData (deletion.ts).
 * Pass and membership sections render only for an account that actually holds them (none can be bought at the free-only launch).
 */
export default async function DeleteAccountPage() {
  const user = await getSessionUser();
  if (!user) redirect("/sign-in?next=/account/delete");
  const s = await deletionSummary(user.id, new Date());
  const m = s.membership;
  const paid = s.passes.items.length > 0 || !!m;
  const cards = s.scheduledCards.waiting + s.scheduledCards.paused + s.scheduledCards.awaitingConfirmation;
  return (
    <main className="bg-[linear-gradient(180deg,#fff8f4,#f3ebfb)] px-5 pb-24 pt-10 sm:pt-14">
      <div className="mx-auto w-full max-w-2xl">
        <Link href="/account" className="text-sm font-semibold text-ink-soft underline underline-offset-4 hover:text-midnight">&larr; Your account</Link>
        <p className="mt-6 text-sm font-semibold uppercase tracking-[0.22em]" style={{ color: "#a63d78" }}>Your account</p>
        <h1 className="mt-2 font-display text-4xl leading-tight sm:text-5xl">Delete your account</h1>
        <p className="mt-3 text-ink-soft">Here&rsquo;s how to ask us to delete your {company.name} account, and exactly what happens when we do. Nothing changes until your request is confirmed.</p>

        <div className="mt-8 flex flex-col gap-5">
          {!ACCOUNT_GATES.selfServiceDeletion && (
            <section className={section} aria-labelledby="how">
              <h2 id="how" className="font-display text-2xl">How to ask</h2>
              <ol className="mt-2 list-decimal space-y-2 pl-5 text-ink-soft">
                <li>
                  Email <a href={`mailto:${company.privacyEmail}?subject=${encodeURIComponent("Delete my Mawica account")}`} className={link}>{company.privacyEmail}</a>{" "}
                  (or <a href={`mailto:${company.email}`} className={link}>{company.email}</a>) from <strong className="text-midnight">{user.email}</strong>, the
                  address you sign in with, and ask us to delete your account.
                </li>
                <li>We&rsquo;ll reply to that address to confirm the request comes from you. We will never ask for a password (Mawica doesn&rsquo;t use them) or for identity documents.</li>
                <li>We&rsquo;ll delete your account as described below. We&rsquo;ll confirm by email when it&rsquo;s done.</li>
              </ol>
              {/* OWNER-PENDING: processing time for deletion requests (no number shown until approved). */}
            </section>
          )}

          {paid && (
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
          )}

          {m && (
            <section className={section} aria-labelledby="membership">
              <h2 id="membership" className="font-display text-2xl">Membership</h2>
              <p className="mt-2 text-ink-soft">Your {m.plan === "unlimited" ? "Unlimited" : m.plan === "plus" ? "Plus" : m.plan} membership {m.renews ? "renews automatically" : "will not renew"}{m.paidThrough ? `; paid until ${day(m.paidThrough)}` : ""}.</p>
              <p className="mt-2 text-ink-soft">Deleting your account cancels future renewals. It does not refund the current period automatically.</p>
              {m.arrears && <p className="mt-2 text-ink-soft">A membership payment is currently unpaid. You can still delete your account; the unpaid amount stays a separate billing matter under your deletion reference.</p>}
            </section>
          )}

          <section className={section} aria-labelledby="removed">
            <h2 id="removed" className="font-display text-2xl">What we delete</h2>
            <ul className="mt-2 list-disc space-y-1 pl-5 text-ink-soft">
              <li>{s.publishedCards ? `Your ${s.publishedCards} published card link${s.publishedCards === 1 ? "" : "s"} will stop working.` : "You have no published card links."} We can&rsquo;t recall copies or screenshots someone already has.</li>
              <li>The names and messages in all your cards are erased.</li>
              <li>{s.personalMedia ? `Your ${s.personalMedia} uploaded photo${s.personalMedia === 1 ? " is" : "s are"} deleted.` : "You have no uploaded photos."}</li>
              {cards > 0 && <li>{cards} scheduled card{cards === 1 ? "" : "s"} will be cancelled and never published.</li>}
              {s.savedRecipients > 0 && <li>Your {s.savedRecipients} saved recipient{s.savedRecipients === 1 ? " is" : "s are"} deleted.</li>}
              <li>Your email address, display name, time zone, settings, sign-in codes and sessions are deleted, and you&rsquo;re signed out everywhere. You can&rsquo;t sign in to this account again.</li>
            </ul>
          </section>

          <section className={section} aria-labelledby="kept">
            <h2 id="kept" className="font-display text-2xl">What we keep</h2>
            <ul className="mt-2 list-disc space-y-1 pl-5 text-ink-soft">
              <li>A one-way hash of your email address, so the welcome premium credit can&rsquo;t be claimed again with it. It doesn&rsquo;t contain your address.</li>
              <li>A record that each card existed (its design, link code, music choice and dates) without names, messages or photos, and your allowance history, linked only to an internal number instead of your email.</li>
              <li>A deletion record with counts only, and account activity records that are no longer linked to you.</li>
              <li>Records we&rsquo;re required by law to keep.</li>
              <li>Technical logs until they expire after 30 days, and database backups until they&rsquo;re overwritten after 35 days.</li>
              {paid && (
                // OWNER-PENDING: approved retention period for payment records (policy.ts is a proposal pending accountant/legal review).
                <li>Records of payments, refunds and passes, kept for tax and accounting and linked to an internal reference instead of your name or email. They never include your card messages, photos or recipients.</li>
              )}
            </ul>
            <p className="mt-3 text-sm text-ink-soft">More detail: <Link href="/privacy" className="underline underline-offset-4">Privacy Policy</Link>.</p>
          </section>

          {ACCOUNT_GATES.selfServiceDeletion && <DeleteAccountForm forfeitable={s.passes.forfeitable} available />}
        </div>
      </div>
    </main>
  );
}
