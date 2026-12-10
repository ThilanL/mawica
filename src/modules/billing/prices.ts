import "server-only";
import type Stripe from "stripe";
import { CATALOGUE, type CatalogueCode, type CatalogueEntry } from "@/modules/billing/catalogue";
import { modeMatches } from "@/modules/billing/mode";
import { stripeGateway } from "@/modules/billing/stripe-gateway";

/**
 * Server-side price resolution (E2B). The price a customer pays always comes from Stripe, found by the catalogue's versioned lookup
 * key, and is accepted only if it agrees exactly with the approved catalogue (amount, currency, one-time/recurring, interval) and
 * belongs to the provisioned Mawica product. There is no fallback price, no client-supplied price and no hard-coded Stripe ID.
 */

/**
 * Catalogue entries purchasable through hosted Checkout, with the Stripe product each must belong to (provisioned in E2A): the
 * premium pass (E2B) and Plus monthly/annual (E2C). Corporate, Unlimited and Event are absent until their prices are provisioned
 * and their open decisions are made (master plan §4), so resolving them always fails closed.
 */
export const E2B_CHECKOUT_PRODUCTS: Readonly<Partial<Record<CatalogueCode, string>>> = Object.freeze({
  premium_card: "mawica_premium_pass",
  plus_month: "mawica_plus",
  plus_year: "mawica_plus",
});

export type ResolvedPrice = {
  code: CatalogueCode;
  priceId: string;
  productId: string;
  lookupKey: string;
  amountCents: number;
  currency: "aud";
};

export type PriceProblem =
  | "NOT_PURCHASABLE_IN_E2B"
  | "NOT_FOUND"
  | "AMBIGUOUS"
  | "INACTIVE"
  | "LIVE_MODE"
  | "TEST_MODE"
  | "AMOUNT_MISMATCH"
  | "CURRENCY_MISMATCH"
  | "TYPE_MISMATCH"
  | "PRODUCT_MISMATCH"
  | "PRODUCT_INACTIVE"
  | "METADATA_MISMATCH";

export class CatalogueUnavailableError extends Error {
  constructor(readonly problem: PriceProblem) { super(`Catalogue price unavailable: ${problem}`); }
}

export const PRICE_CACHE_TTL_MS = 5 * 60_000;
const cache = new Map<CatalogueCode, { price: ResolvedPrice; expiresAt: number }>();

/** Clears the in-process cache (tests, and after an operator changes the catalogue). */
export function clearPriceCache(): void {
  cache.clear();
}

/** Pure check of one Stripe price against the catalogue entry. Returns the first problem found, or null. */
export function checkPrice(price: Stripe.Price, entry: CatalogueEntry, productId: string): PriceProblem | null {
  if (!modeMatches(price.livemode)) return price.livemode ? "LIVE_MODE" : "TEST_MODE";
  if (!price.active) return "INACTIVE";
  if (price.lookup_key !== entry.lookupKey) return "NOT_FOUND";
  if (price.currency !== entry.currency) return "CURRENCY_MISMATCH";
  // unit_amount_decimal is a Stripe Decimal object in this SDK (a string in raw JSON): compare its canonical string form.
  if (price.unit_amount !== entry.amountCents || price.billing_scheme !== "per_unit" || String(price.unit_amount_decimal) !== String(entry.amountCents)) return "AMOUNT_MISMATCH";
  const wantType = entry.kind === "one_time" ? "one_time" : "recurring";
  if (price.type !== wantType) return "TYPE_MISMATCH";
  if (wantType === "recurring" && (price.recurring?.interval !== entry.interval || price.recurring?.interval_count !== 1)) return "TYPE_MISMATCH";
  const product = price.product;
  const pid = typeof product === "string" ? product : product.id;
  if (pid !== productId) return "PRODUCT_MISMATCH";
  if (typeof product !== "string" && ("deleted" in product && product.deleted || !(product as Stripe.Product).active)) return "PRODUCT_INACTIVE";
  if (price.metadata?.mawica_catalogue_code !== entry.code) return "METADATA_MISMATCH";
  return null;
}

/**
 * The verified Stripe price for a catalogue code. Cached per process for five minutes (IDs and amounts only); fulfilment re-checks
 * the paid line item against the order independently, so a stale cache can never cause a wrong grant.
 */
export async function resolveCataloguePrice(code: CatalogueCode, now: number = Date.now()): Promise<ResolvedPrice> {
  const productId = E2B_CHECKOUT_PRODUCTS[code];
  const entry = CATALOGUE.find((e) => e.code === code);
  if (!productId || !entry) throw new CatalogueUnavailableError("NOT_PURCHASABLE_IN_E2B");

  const hit = cache.get(code);
  if (hit && hit.expiresAt > now) return hit.price;

  const prices = (await stripeGateway().listPricesByLookupKey(entry.lookupKey)).filter((p) => p.lookup_key === entry.lookupKey);
  if (prices.length === 0) throw new CatalogueUnavailableError("NOT_FOUND");
  if (prices.length > 1) throw new CatalogueUnavailableError("AMBIGUOUS");
  const problem = checkPrice(prices[0], entry, productId);
  if (problem) throw new CatalogueUnavailableError(problem);

  const price: ResolvedPrice = { code, priceId: prices[0].id, productId, lookupKey: entry.lookupKey, amountCents: entry.amountCents, currency: entry.currency };
  cache.set(code, { price, expiresAt: now + PRICE_CACHE_TTL_MS });
  return price;
}
