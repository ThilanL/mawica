"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { loadSessionInfo } from "@/components/auth/AccountNav";

/** HoloWish private pilot (temporary): shown only when the server's session answer names this account. Everyone else renders nothing. */
export function HoloWishPilotTile() {
  const [show, setShow] = useState(false);
  useEffect(() => { let live = true; loadSessionInfo().then((i) => live && setShow(i.holowishPilot === true)); return () => { live = false; }; }, []);
  if (!show) return null;
  return (
    <Link href="/create" className="mt-12 block rounded-[1.75rem] bg-[linear-gradient(160deg,#1d1530,#2a1b3d_55%,#3b2a5a)] p-6 text-ivory shadow-soft transition hover:-translate-y-0.5">
      <span className="block text-xs font-semibold uppercase tracking-[0.2em] text-gold">Private pilot</span>
      <span className="mt-2 block font-display text-2xl">HoloWish</span>
      <span className="mt-1 block text-ivory/80">Record a video wish and turn it into a glowing hologram greeting. Only your account can see this.</span>
    </Link>
  );
}
