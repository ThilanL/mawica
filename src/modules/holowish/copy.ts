import { getCatalogueEntry } from "@/modules/billing/catalogue";

/**
 * HW8-A: the Premium pass price, taken from the existing billing catalogue (pure data, safe in client components) and written in the
 * site's one price format ("AUD 2.99", as PASS_PRICE_LABEL and the membership offer show it). There is no separate HoloWish price.
 */
const passCents = getCatalogueEntry("premium_card")?.amountCents;
if (typeof passCents !== "number") throw new Error("billing catalogue has no premium_card entry");
export const HOLOWISH_PASS_PRICE_LABEL = `AUD ${(passCents / 100).toFixed(2)}`;

/** HW7: the customer-facing explanation shown wherever HoloWish needs a paid Premium entitlement (creator, upload and publish refusals). */
export const HOLOWISH_ENTITLEMENT_MESSAGE =
  `HoloWish is a special Premium experience. Use an eligible Premium membership credit or unlock this card with an ${HOLOWISH_PASS_PRICE_LABEL} Premium pass.`;
