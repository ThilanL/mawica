"use client";

import { useState } from "react";
import { Button } from "@/components/ui/Button";

type Card = { slug: string; recipientName: string; createdAt: string };

/** HoloWish private pilot (temporary): the account's cards with a two-step delete. */
export function PilotCards({ cards: initial }: { cards: Card[] }) {
  const [cards, setCards] = useState(initial);
  const [asking, setAsking] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function remove(slug: string) {
    setBusy(true);
    setError(null);
    try {
      const r = await fetch(`/api/holowish/cards/${slug}`, { method: "DELETE" });
      if (r.status !== 204 && r.status !== 404) throw new Error();
      setCards((c) => c.filter((x) => x.slug !== slug));
      setAsking(null);
    } catch { setError("That card wasn't deleted. Please try again."); } finally { setBusy(false); }
  }

  if (cards.length === 0) return <p className="mt-8 text-ink-soft">No HoloWish cards.</p>;
  return (
    <>
      {error && <p role="alert" className="mt-6 text-sm text-[#a3254f]">{error}</p>}
      <ul className="mt-8 space-y-4">
        {cards.map((c) => (
          <li key={c.slug} className="rounded-[1.5rem] bg-white/80 p-5 shadow-soft ring-1 ring-midnight/5">
            <a href={`/c/${c.slug}`} className="font-display text-2xl underline-offset-4 hover:underline">For {c.recipientName}</a>
            <p className="mt-1 text-sm text-ink-soft">Made on {c.createdAt.slice(0, 10)}</p>
            <div className="mt-3 flex flex-wrap items-center gap-3">
              {asking === c.slug ? (
                <>
                  <span className="text-sm">Delete this card and its video? This can&rsquo;t be undone.</span>
                  <Button size="md" onClick={() => void remove(c.slug)} disabled={busy}>Delete</Button>
                  <Button size="md" variant="ghost" onClick={() => setAsking(null)} disabled={busy}>Keep</Button>
                </>
              ) : <Button size="md" variant="ghost" onClick={() => setAsking(c.slug)}>Delete card</Button>}
            </div>
          </li>
        ))}
      </ul>
    </>
  );
}
