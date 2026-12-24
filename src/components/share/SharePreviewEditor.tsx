"use client";

import { useEffect, useState } from "react";
import { Button } from "@/components/ui/Button";
import { NO_CHOICE, readChoice, toSharePreview, type ShareChoice } from "@/modules/share-preview/choice";
import { SharePreviewPanel, type ShareCard } from "./SharePreviewPanel";

type State = { kind: "loading" } | { kind: "error"; message: string } | { kind: "ok"; card: ShareCard };
const SIGNED_OUT = "Please sign in again to change this.";

/** The owner's settings for a card that already has a link. Nothing changes until Save is pressed. */
export function SharePreviewEditor({ slug }: { slug: string }) {
  const [state, setState] = useState<State>({ kind: "loading" });
  const [choice, setChoice] = useState<ShareChoice>(NO_CHOICE);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<"idle" | "saving" | "saved">("idle");
  const url = `/api/cards/${encodeURIComponent(slug)}/share-preview`;

  useEffect(() => {
    let live = true;
    fetch(url, { cache: "no-store", credentials: "same-origin" })
      .then(async (r) => {
        if (!r.ok) throw new Error(r.status === 401 ? SIGNED_OUT : r.status === 404 ? "This card is no longer available." : "We couldn't load this right now. Please try again.");
        const j = await r.json();
        if (live) { setChoice(readChoice(j.choice)); setState({ kind: "ok", card: j.card }); }
      })
      .catch((e: Error) => live && setState({ kind: "error", message: e instanceof TypeError ? "Could not reach the server. Check your connection and try again." : e.message }));
    return () => { live = false; };
  }, [url]);

  if (state.kind === "loading") return <p role="status" className="rounded-2xl bg-white/70 p-5 text-ink-soft">Loading…</p>;
  if (state.kind === "error") return <p role="alert" className="rounded-2xl bg-[#fdecf1] p-5 text-[#7a1738]">{state.message}</p>;

  async function save() {
    if (state.kind !== "ok") return;
    const input = toSharePreview(choice, !!state.card.photoSrc);
    if (!input.ok) { setError(input.error); return; }
    setError(null); setStatus("saving");
    try {
      const r = await fetch(url, { method: "PUT", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input.value) });
      if (r.ok) { setStatus("saved"); return; }
      const j = await r.json().catch(() => ({}));
      setError(r.status === 401 ? SIGNED_OUT : r.status === 404 ? "This card is no longer available." : j.error ?? Object.values(j.errors ?? {})[0] ?? "We couldn't save that. Please try again.");
    } catch { setError("Could not reach the server. Nothing was changed; check your connection and try again."); }
    setStatus("idle");
  }

  return (
    <div>
      <SharePreviewPanel card={state.card} value={choice} onChange={(c) => { setChoice(c); setError(null); setStatus("idle"); }} error={error} disabled={status === "saving"} />
      <div className="mt-4 flex flex-wrap items-center gap-3">
        <Button size="md" onClick={save} disabled={status === "saving"}>{status === "saving" ? "Saving…" : "Save"}</Button>
        <p role="status" className="min-w-0 flex-1 text-left text-sm text-midnight">{status === "saved" ? "Saved. New shares use this; a chat that already shows this link may keep the old preview." : ""}</p>
      </div>
    </div>
  );
}
