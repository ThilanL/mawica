import "server-only";
import { resolveStripeApiConfig } from "@/modules/billing/config";
import { PAYMENT_GATES } from "@/modules/billing/flags";

type EnvLike = Record<string, string | undefined>;

/**
 * E2B decision D-1: the second, runtime half of every purchase gate. Even if the code constants are switched on for the
 * owner-approved sandbox window, purchasing is possible ONLY when all of these hold:
 *  - the server's Stripe key is a restricted SANDBOX key (`rk_test_…`; full-access, live and organization keys are refused);
 *  - live payments are off (release gate E4 not reached);
 *  - the process is not a production build (`NODE_ENV !== "production"`), i.e. `next dev` on the owner's machine;
 *  - `MAWICA_DEPLOY_ENV` is unset or "local" (staging and production deployments set it, so they can never sell by accident).
 * Pure: takes the environment as an argument so it is testable without touching process.env.
 */
export function purchaseRuntimeAllowed(source: EnvLike = process.env): boolean {
  if (PAYMENT_GATES.livePayments) return false;
  if (!resolveStripeApiConfig(source).enabled) return false;
  if (source.NODE_ENV === "production") return false;
  const deploy = source.MAWICA_DEPLOY_ENV?.trim();
  return !deploy || deploy === "local";
}

/** Premium pass Checkout is open only when BOTH code gates are on AND the runtime guard allows it. */
export function premiumCheckoutOpen(source: EnvLike = process.env): boolean {
  return PAYMENT_GATES.checkout && PAYMENT_GATES.premiumPurchases && purchaseRuntimeAllowed(source);
}

/** E2C: Plus subscription Checkout is open only when the checkout AND subscriptions code gates are on AND the runtime guard allows it. */
export function subscriptionCheckoutOpen(source: EnvLike = process.env): boolean {
  return PAYMENT_GATES.checkout && PAYMENT_GATES.subscriptions && purchaseRuntimeAllowed(source);
}

export class TestClockRefusedError extends Error {
  constructor() { super("STRIPE_TEST_CLOCK_ID is set outside the local sandbox window, or is malformed"); }
}
const TEST_CLOCK_RE = /^clock_[A-Za-z0-9]{8,64}$/;

/**
 * Consolidated sandbox window, prepared change P-3 (owner decision D-3, 3 December 2026): the Stripe test clock that NEW wallet
 * customers are created on, so renewal, failed-renewal and grace scenarios can be run by advancing the clock.
 *  - unset → null (normal behaviour; every other environment);
 *  - set → honoured ONLY where purchasing itself is allowed locally (restricted sandbox key, live payments off, not a production
 *    build, MAWICA_DEPLOY_ENV unset or "local") and only with a well-formed clock id;
 *  - set anywhere else, or malformed → TestClockRefusedError (fail closed: a customer can never be moved onto or off a clock later,
 *    so a silently ignored setting would bind a test user wrongly).
 */
export function sandboxTestClockId(source: EnvLike = process.env): string | null {
  const raw = source.STRIPE_TEST_CLOCK_ID;
  if (raw === undefined || raw.trim() === "") return null;
  const id = raw.trim();
  if (!TEST_CLOCK_RE.test(id) || !purchaseRuntimeAllowed(source)) throw new TestClockRefusedError();
  return id;
}
