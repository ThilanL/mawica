import "server-only";
import { getCatalogueEntry, PLAN_ENTITLEMENTS } from "@/modules/billing/catalogue";

/**
 * E3: what the membership page may offer, derived only from the approved catalogue and entitlements (display only; Stripe charges the
 * price object, never these labels). Free and Plus only: Corporate, Unlimited and Event stay unoffered, and (owner decision O-10,
 * 10 December 2026) are not mentioned or promised at all.
 */
export type MembershipOffer = {
  free: { sends: number; premium: number };
  plus: { sends: number; premium: number; monthly: string; annual: string; annualMonths: number };
};

/** P2E: one price format everywhere ("AUD 10.00"), matching the premium pass label ("AUD 2.99"). */
export function audLabel(cents: number): string {
  return `AUD ${(cents / 100).toFixed(2)}`;
}

export function membershipOffer(): MembershipOffer {
  const free = PLAN_ENTITLEMENTS.free;
  const plus = PLAN_ENTITLEMENTS.plus;
  const month = getCatalogueEntry("plus_month");
  const year = getCatalogueEntry("plus_year");
  if (!month || !year || free.sendsTotal === null || plus.sendsTotal === null) throw new Error("catalogue incomplete");
  return {
    free: { sends: free.sendsTotal, premium: free.sendsPremium ?? 0 },
    plus: { sends: plus.sendsTotal, premium: plus.sendsPremium ?? 0, monthly: audLabel(month.amountCents), annual: audLabel(year.amountCents), annualMonths: year.amountCents / month.amountCents },
  };
}
