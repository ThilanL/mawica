import "server-only";
import { formatAud, getCatalogueEntry, PLAN_ENTITLEMENTS } from "@/modules/billing/catalogue";

/**
 * E3: what the membership page may offer, derived only from the approved catalogue and entitlements (display only; Stripe charges the
 * price object, never these labels). Free and Plus only: Corporate, Unlimited and Event stay unoffered until their open decisions
 * (Q3/Q4/Q5/Q10, Q6, Q17) are made, so the page names them without a price or a button.
 */
export type MembershipOffer = {
  free: { sends: number; premium: number };
  plus: { sends: number; premium: number; monthly: string; annual: string; annualMonths: number };
  later: string[];
};

export function membershipOffer(): MembershipOffer {
  const free = PLAN_ENTITLEMENTS.free;
  const plus = PLAN_ENTITLEMENTS.plus;
  const month = getCatalogueEntry("plus_month");
  const year = getCatalogueEntry("plus_year");
  if (!month || !year || free.sendsTotal === null || plus.sendsTotal === null) throw new Error("catalogue incomplete");
  return {
    free: { sends: free.sendsTotal, premium: free.sendsPremium ?? 0 },
    plus: { sends: plus.sendsTotal, premium: plus.sendsPremium ?? 0, monthly: formatAud(month.amountCents), annual: formatAud(year.amountCents), annualMonths: year.amountCents / month.amountCents },
    later: [PLAN_ENTITLEMENTS.corporate.name, PLAN_ENTITLEMENTS.unlimited.name],
  };
}
