/**
 * What a premium send (publish or schedule) will use, in the wallet engine's spend order (modules/wallet/engine.ts, spendPremium):
 *  1. the pass bought for THIS card (the card is unchanged since purchase, so its key matches the earmark);
 *  2. otherwise the allowance: 1 card + 1 premium credit;
 *  3. otherwise a bought pass usable for any card (a pass is self-contained: no card credit is needed);
 *  4. otherwise nothing.
 * Display only: the server re-decides on every request and is the only place credits are spent.
 */
export type PremiumSource = "this-card-pass" | "allowance" | "pass" | "none";

export function premiumPublishSource(m: { cards: number; premium: number; passes: number }, paidForThisCard: boolean): PremiumSource {
  if (paidForThisCard) return "this-card-pass";
  if (m.premium >= 1 && m.cards >= 1) return "allowance";
  return m.passes >= 1 ? "pass" : "none";
}
