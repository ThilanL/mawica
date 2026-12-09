/**
 * Restore lock (Stripe Phase 3G). Set MAWICA_RESTORE_LOCK=1 BEFORE starting the application on a restored database. While set:
 *   - every session is treated as signed out and no new session can be created (restored sessions can never become valid);
 *   - the delivery worker claims nothing (restored scheduled cards are never dispatched).
 *   - public card content is not served: /c/[slug] (src/proxy.ts + the page), /c/[slug]/qr.png and /api/media/[id] answer a neutral 503
 *     (OL-30), so restored cards and photos of deleted accounts never reach the public before the registry replay.
 * It is an environment setting, not a database row, precisely so a restored snapshot cannot clear it. The restore runbook clears it only
 * after reapplyDeletionsFromRegistry has succeeded (ops `restore replay`, then `restore check` = 0) and payment / subscription state has been reconciled with the provider.
 * Client-safe (no imports).
 */
export function restoreLockActive(): boolean {
  return process.env.MAWICA_RESTORE_LOCK === "1";
}

const MAINTENANCE_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Temporarily unavailable | mawica.</title><style>body{margin:0;min-height:100dvh;display:grid;place-items:center;background:#FFF8F4;color:#2A1B3D;font-family:system-ui,sans-serif;text-align:center;padding:24px}h1{font-family:Georgia,serif;font-size:2.2rem;margin:0 0 12px}p{color:#5d4b73;margin:0}</style></head><body><main><h1>We&rsquo;ll be right back</h1><p>mawica. is undergoing maintenance. Please try again a little later.</p></main></body></html>`;

/**
 * OL-30: while the restore lock is on, public card content (card pages, card QR codes, card photos) is never served, because a restored
 * database may still hold cards and photos of deleted accounts until the registry replay has run. A neutral 503 (no database lookup, so
 * it says nothing about whether a card exists), never indexed or cached.
 */
export function restoreLockedResponse(): Response {
  return new Response(MAINTENANCE_HTML, {
    status: 503,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": "noindex", "Retry-After": "3600" },
  });
}
