import "server-only";

/**
 * Provider adapters used by Phase 3 workflows. All SIMULATED: no Stripe call exists in Phase 3. A later, separately authorised phase
 * (E2) replaces them with restricted-key implementations. A request recorded here is never treated as a confirmation: only a verified
 * provider fact confirms a cancellation.
 */
export interface CancellationAdapter { requestCancellation(s: { subscriptionId: string; stripeSubscriptionId: string; reason: "ACCOUNT_DELETION" | "REFUND_ENDED_COVERAGE" }): Promise<{ requested: true }> }
export const simulatedCancellationAdapter: CancellationAdapter = { async requestCancellation() { return { requested: true }; } };
