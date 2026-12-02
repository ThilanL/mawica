/**
 * Restore lock (Stripe Phase 3G). Set MAWICA_RESTORE_LOCK=1 BEFORE starting the application on a restored database. While set:
 *   - every session is treated as signed out and no new session can be created (restored sessions can never become valid);
 *   - the delivery worker claims nothing (restored scheduled cards are never dispatched).
 * It is an environment setting, not a database row, precisely so a restored snapshot cannot clear it. The restore runbook clears it only
 * after reapplyDeletionsFromRegistry has succeeded and payment / subscription state has been reconciled with the provider.
 * Client-safe (no imports).
 */
export function restoreLockActive(): boolean {
  return process.env.MAWICA_RESTORE_LOCK === "1";
}
