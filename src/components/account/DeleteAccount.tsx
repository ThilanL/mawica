"use client";

import { useMemo, useState, useSyncExternalStore } from "react";

const primary = "rounded-full bg-[#7a1738] px-6 py-3 text-sm font-semibold text-white shadow-soft transition hover:bg-[#5f1029] focus-visible:outline-offset-4 disabled:cursor-not-allowed disabled:opacity-50";
const key = () => crypto.randomUUID().replace(/-/g, "");
/** Full page load on purpose, so the session-aware header starts fresh. */
const hardNavigate = (to: string) => { window.location.href = to; };

/**
 * Voluntary refund information for one unused pass. Online requests are not offered yet (no customer-facing purchase or refund surface
 * while purchasing is off): the request service exists and is tested; the customer is pointed to support instead.
 */
export function RefundRequestInfo() {
  return <p className="mt-2 text-sm text-ink-soft">To request this refund, contact us before deleting your account. Online refund requests open when premium passes go on sale.</p>;
}

/** Explicit, informed, irreversible confirmation. Gated until production review: the form is shown, the action is not enabled. */
export function DeleteAccountForm({ forfeitable, available }: { forfeitable: number; available: boolean }) {
  const [typed, setTyped] = useState("");
  const [ack, setAck] = useState(forfeitable === 0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ready = available && typed === "DELETE" && ack && !busy;
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!ready) return;
    setBusy(true); setError(null);
    try {
      const res = await fetch("/api/account/deletion", { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json", "idempotency-key": key() }, body: JSON.stringify({ confirmation: typed, acknowledgeForfeiture: ack }) });
      const j = await res.json().catch(() => ({}));
      if (res.ok) {
        try { sessionStorage.setItem("mawica.deletion", JSON.stringify(j.deletion)); } catch { /* the status page falls back to general wording */ }
        hardNavigate("/account/deleted");
        return;
      }
      setError(j.code === "RECENT_AUTH_REQUIRED" ? "For your security, please sign out and sign in again, then come back here." : j.error ?? "We couldn't delete your account. Nothing was changed.");
    } catch { setError("Could not reach the server. Nothing was changed."); }
    finally { setBusy(false); }
  }
  return (
    <form onSubmit={submit} className="rounded-[1.75rem] bg-white p-5 shadow-soft ring-2 ring-[#f3c2d2] sm:p-6" aria-labelledby="confirm-title">
      <h2 id="confirm-title" className="font-display text-2xl text-[#6b1430]">Delete my account permanently</h2>
      <p className="mt-2 text-ink-soft">This can&rsquo;t be undone. You&rsquo;ll be signed out everywhere straight away.</p>
      {forfeitable > 0 && (
        <label className="mt-4 flex gap-3 rounded-2xl bg-[#fdecf1] p-4 text-sm text-[#6b1430]">
          <input type="checkbox" className="mt-0.5 size-5 shrink-0" checked={ack} onChange={(e) => setAck(e.target.checked)} />
          <span>I understand that my {forfeitable} remaining premium pass{forfeitable === 1 ? "" : "es"} without a refund in progress will be given up. This doesn&rsquo;t affect my rights under the Australian Consumer Law.</span>
        </label>
      )}
      <label className="mt-4 block text-sm font-semibold" htmlFor="confirm-delete">Type DELETE to confirm</label>
      <input id="confirm-delete" value={typed} onChange={(e) => setTyped(e.target.value.toUpperCase())} autoComplete="off" spellCheck={false} className="mt-2 w-full rounded-2xl border border-midnight/15 bg-white px-4 py-3 text-base" />
      {error && <p role="alert" className="mt-3 text-sm text-[#7a1738]">{error}</p>}
      {!available && <p role="status" className="mt-4 rounded-2xl bg-[#fff0cf] p-4 text-sm text-[#5c3f00]">Online account deletion isn&rsquo;t available yet. Contact us and we&rsquo;ll delete your account for you, following the steps above.</p>}
      <button type="submit" className={`${primary} mt-5`} disabled={!ready}>{busy ? "Deleting…" : "Delete my account permanently"}</button>
    </form>
  );
}

/** Shown once after confirmation (the session is already revoked). Reads the reference kept in this tab only. */
export function DeletionStatus() {
  const raw = useSyncExternalStore(() => () => {}, () => { try { return sessionStorage.getItem("mawica.deletion"); } catch { return null; } }, () => null);
  const d = useMemo<{ reference?: string; status?: string } | null>(() => { try { return raw ? JSON.parse(raw) : null; } catch { return null; } }, [raw]);
  const waiting = d?.status && d.status !== "COMPLETED";
  return (
    <div className="rounded-[1.75rem] bg-white/85 p-6 shadow-soft ring-1 ring-midnight/5">
      <h1 className="font-display text-3xl leading-tight sm:text-4xl">Your account is being deleted</h1>
      <p className="mt-3 text-ink-soft">You&rsquo;ve been signed out on every device and this account can no longer be used. Scheduled cards were cancelled and your card links have stopped working{waiting ? "" : "; your personal data has been removed"}.</p>
      {waiting && <p className="mt-3 text-ink-soft">We&rsquo;re finishing a few steps: confirming the cancellation of your membership renewal with our payment provider, then removing your personal data. You don&rsquo;t need to do anything.</p>}
      {d?.reference && (
        <div className="mt-5 rounded-2xl bg-[#f3ebfb] p-4">
          <p className="text-sm font-semibold uppercase tracking-[0.18em] text-ink-soft">Your reference</p>
          <p className="mt-1 font-mono text-2xl tracking-wider text-midnight">{d.reference}</p>
          <p className="mt-2 text-sm text-ink-soft">Keep this for any refund or billing question. It&rsquo;s the only way to find these records once your account is gone.</p>
        </div>
      )}
    </div>
  );
}
