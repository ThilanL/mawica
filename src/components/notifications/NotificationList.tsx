"use client";

import Link from "next/link";
import { useState } from "react";

type Item = { id: string; kind: string; title: string; body: string; actions: { label: string; href: string }[]; createdAt: string; acknowledgedAt: string | null };

/** Full page load on purpose, so the session-aware header starts fresh (same pattern as the scheduled cards list). */
const hardNavigate = (to: string) => { window.location.href = to; };
const when = (iso: string) => new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(new Date(iso));

/** In-app notification history with dismiss (acknowledge). Dismissing never changes a schedule or the membership. */
export function NotificationList({ initial }: { initial: Item[] }) {
  const [items, setItems] = useState(initial);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function dismiss(id: string) {
    if (busy) return;
    setBusy(id); setError(null);
    try {
      const res = await fetch(`/api/notifications/${id}`, { method: "POST", credentials: "same-origin", cache: "no-store" });
      if (res.status === 401) { hardNavigate("/sign-in?next=/account/notifications"); return; }
      const j = await res.json().catch(() => ({}));
      if (!res.ok) { setError("We couldn't dismiss that notification. Please try again."); return; }
      setItems((cur) => cur.map((x) => (x.id === id ? { ...x, acknowledgedAt: j.acknowledgedAt } : x)));
    } catch { setError("Could not reach the server. Nothing was changed."); }
    finally { setBusy(null); }
  }

  if (items.length === 0) {
    return (
      <div className="rounded-[1.75rem] bg-white/80 p-7 text-center shadow-soft ring-1 ring-midnight/5">
        <p className="font-display text-2xl">No notifications</p>
        <p className="mt-2 text-ink-soft">You&rsquo;re all caught up.</p>
      </div>
    );
  }
  return (
    <>
      {error && <p role="alert" className="mb-4 rounded-2xl bg-[#fdecf1] p-4 text-sm text-[#7a1738]">{error}</p>}
      <ul className="flex flex-col gap-4" aria-label="Notification history">
        {items.map((n) => (
          <li key={n.id} className={`rounded-[1.75rem] p-5 shadow-soft ring-1 sm:p-6 ${n.acknowledgedAt ? "bg-white/55 ring-midnight/5" : "bg-white/90 ring-[#cdb8f2]"}`}>
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0">
                <p className="flex flex-wrap items-center gap-2 text-xs font-semibold text-ink-soft">
                  {!n.acknowledgedAt && <span className="rounded-full bg-[#a63d78] px-2.5 py-0.5 text-white">New</span>}
                  <time dateTime={n.createdAt}>{when(n.createdAt)}</time>
                </p>
                <h2 className="mt-2 font-display text-xl">{n.title}</h2>
                <p className="mt-1 text-[0.97rem] leading-relaxed text-midnight/85">{n.body}</p>
              </div>
            </div>
            <div className="mt-4 flex flex-wrap gap-3">
              {n.actions.map((a) => <Link key={a.href} href={a.href} className="rounded-full border border-midnight/20 bg-white/70 px-5 py-2.5 text-sm font-semibold text-midnight transition hover:bg-white focus-visible:outline-offset-4">{a.label}</Link>)}
              {!n.acknowledgedAt && <button type="button" onClick={() => dismiss(n.id)} disabled={busy === n.id} className="rounded-full px-5 py-2.5 text-sm font-semibold text-ink-soft underline underline-offset-4 hover:text-midnight disabled:opacity-60">{busy === n.id ? "Dismissing…" : "Dismiss"}</button>}
            </div>
          </li>
        ))}
      </ul>
    </>
  );
}
