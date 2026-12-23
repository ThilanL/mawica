"use client";

import { useSyncExternalStore } from "react";
import { Button } from "@/components/ui/Button";

const never = () => () => {};
/** Opens the phone's own share menu. Renders nothing where the browser has none: the copy, WhatsApp and QR options are always there. */
export function ShareButton({ url, text }: { url: string; text: string }) {
  const can = useSyncExternalStore(never, () => typeof navigator.share === "function", () => false);
  if (!can) return null;
  return <Button onClick={() => { navigator.share({ text, url }).catch(() => { /* closed without sharing, or refused: the other options remain */ }); }}>Share</Button>;
}
