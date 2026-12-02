import Link from "next/link";
import { deliveryNoticeFor, type DeliveryNoticeInput } from "@/modules/delivery/notices";

const TONE = {
  paused: "bg-[#fff0cf] text-[#5c3f00] ring-[#f1d58e]",
  pending: "bg-[#e9defb] text-[#3b2470] ring-[#cdb8f2]",
  attention: "bg-[#fdecf1] text-[#6b1430] ring-[#f3c2d2]",
} as const;

/**
 * Phase 3E scheduled-delivery notice (account dashboard and scheduled cards page). Renders nothing when there is nothing to say.
 * `here` drops the action that would link to the page the notice is already on.
 */
export function DeliveryNotice({ overview, here }: { overview: DeliveryNoticeInput; here?: string }) {
  const n = deliveryNoticeFor(overview);
  if (!n) return null;
  const actions = n.actions.filter((a) => a.href !== here);
  return (
    <section role={n.tone === "attention" ? "alert" : "status"} aria-labelledby="delivery-notice-title" className={`rounded-[1.75rem] p-5 shadow-soft ring-1 sm:p-6 ${TONE[n.tone]}`}>
      <h2 id="delivery-notice-title" className="font-display text-2xl leading-tight">{n.title}</h2>
      <p className="mt-2 text-[0.97rem] leading-relaxed">{n.body}</p>
      {n.extra && <p className="mt-2 text-[0.97rem] leading-relaxed">{n.extra}</p>}
      {actions.length > 0 && <div className="mt-4 flex flex-wrap gap-3">
        {actions.map((a) => (
          <Link key={a.href} href={a.href} className="rounded-full bg-midnight px-5 py-2.5 text-sm font-semibold text-ivory shadow-soft transition hover:bg-[#3d2a56] focus-visible:outline-offset-4">{a.label}</Link>
        ))}
      </div>}
    </section>
  );
}
