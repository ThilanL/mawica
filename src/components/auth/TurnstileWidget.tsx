"use client";

import { useEffect, useImperativeHandle, useRef, type Ref } from "react";

/** The Cloudflare Turnstile script URL (explicit rendering). Kept here so the client bundle does not import server modules. */
const SCRIPT_URL = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
const ACTION = "send-code"; // must equal TURNSTILE_ACTION in modules/security/turnstile.ts (checked server-side)

type TurnstileApi = {
  render: (el: HTMLElement, opts: Record<string, unknown>) => string;
  reset: (id: string) => void;
  remove: (id: string) => void;
};
declare global { interface Window { turnstile?: TurnstileApi } }

export type TurnstileHandle = { reset: () => void };

let loading: Promise<TurnstileApi> | null = null;
function loadTurnstile(): Promise<TurnstileApi> {
  if (window.turnstile) return Promise.resolve(window.turnstile);
  loading ??= new Promise<TurnstileApi>((resolve, reject) => {
    const s = document.createElement("script");
    s.src = SCRIPT_URL;
    s.async = true;
    s.defer = true;
    s.onload = () => (window.turnstile ? resolve(window.turnstile) : reject(new Error("turnstile missing")));
    s.onerror = () => { loading = null; reject(new Error("turnstile failed to load")); };
    document.head.appendChild(s);
  });
  return loading;
}

/** Renders the bot check. `onToken(null)` when a token expires or the check errors, so the form disables sending again. */
export function TurnstileWidget({ siteKey, onToken, ref }: { siteKey: string; onToken: (token: string | null) => void; ref?: Ref<TurnstileHandle> }) {
  const box = useRef<HTMLDivElement>(null);
  const widget = useRef<string | null>(null);
  const tokenCb = useRef(onToken);
  useEffect(() => { tokenCb.current = onToken; }, [onToken]);

  useImperativeHandle(ref, () => ({ reset: () => { if (widget.current && window.turnstile) window.turnstile.reset(widget.current); } }), []);

  useEffect(() => {
    let cancelled = false;
    loadTurnstile().then((api) => {
      if (cancelled || !box.current) return;
      widget.current = api.render(box.current, {
        sitekey: siteKey,
        action: ACTION,
        theme: "dark",
        size: "flexible",
        callback: (t: string) => tokenCb.current(t),
        "expired-callback": () => tokenCb.current(null),
        "error-callback": () => tokenCb.current(null),
      });
    }).catch(() => tokenCb.current(null));
    return () => {
      cancelled = true;
      if (widget.current && window.turnstile) window.turnstile.remove(widget.current);
      widget.current = null;
    };
  }, [siteKey]);

  return <div ref={box} className="min-h-[65px]" aria-label="Security check" />;
}
