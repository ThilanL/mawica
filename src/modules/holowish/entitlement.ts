import "server-only";
import type { Prisma } from "@/generated/prisma/client";
import { resolveEntitlements } from "@/modules/wallet/resolver";

export { HOLOWISH_ENTITLEMENT_MESSAGE } from "./copy";

export type HoloEligibility = { eligible: boolean; via: "COMPLIMENTARY" | "EARMARKED_PASS" | "UNLIMITED" | "ALLOWANCE" | "PASS" | null };

/**
 * HW7: READ-ONLY HoloWish eligibility (never grants, reserves or consumes anything). Used before server-side video processing starts, so
 * unpaid accounts cannot run the AI pipeline, and by the creator to decide what to show. The wallet engine decides again at publication
 * (PAID_PREMIUM policy), inside the same transaction that consumes the credit or pass.
 *
 * Eligible: a live paid membership with paid Premium credit and a card left this period, a live Unlimited membership, or a purchased pass
 * that is AVAILABLE (general, or still set aside for a card: either way it was paid for). Never the welcome gift, unpaid plan credit
 * or adjustments (one exception: a complimentary allowance recorded for this account that includes HoloWish); never an expired, refunded, refund-pending, forfeited or disputed pass.
 */
export async function holoWishEligibility(tx: Prisma.TransactionClient, userId: string, now: Date): Promise<HoloEligibility> {
  const account = await tx.creditAccount.findUnique({ where: { userId }, select: { id: true, closedAt: true } });
  if (!account || account.closedAt) return { eligible: false, via: null };
  const snap = await resolveEntitlements(tx, account.id, now);
  const p = snap.sends.paidPremium;
  if (p.allowed) return { eligible: true, via: p.via };
  if (snap.passes.earmarked > 0) return { eligible: true, via: "EARMARKED_PASS" };
  return { eligible: false, via: null };
}
