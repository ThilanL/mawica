/**
 * Account feature gates (Stripe Phase 3F). Code constants, not environment variables: turning one on is a reviewed code change that
 * needs the owner's approval after production review. The services behind them are complete and tested; only the customer-facing
 * entry points are gated. Separate from the seven purchasing gates (billing/flags.ts), which are unchanged.
 */
export const ACCOUNT_GATES = Object.freeze({
  /** Customer self-service account deletion (destructive). */
  selfServiceDeletion: false,
  /** Customer online voluntary refund requests (no route exists yet; passes cannot be bought while purchasing is off). */
  customerRefundRequests: false,
} as const);
