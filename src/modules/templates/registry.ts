/**
 * Data-driven card templates. Adding a card = add an entry here and a scene
 * component in src/components/cards/scenes (registered in scenes/index.ts).
 * Nothing here touches the database.
 * Standard VIDEO cards are data only (video-catalogue.data.ts, one shared player): see docs/standard-video-cards/.
 */
import { VIDEO_TEMPLATE_KEYS, videoCardData, type VideoTemplateKey } from "./video-catalogue.data";
export const TEMPLATE_KEYS = [
  "snow-globe",
  "christmas-tree",
  "special-gift",
  "warm-wishes",
  "new-year-2027",
  "new-year-celebration",
] as const;
export type TemplateKey = (typeof TEMPLATE_KEYS)[number];

export type CardTemplate = {
  key: TemplateKey;
  title: string;
  occasion: "Christmas" | "New Year";
  description: string;
  /** Heading shown on the final greeting */
  greeting: string;
  defaultMessage: string;
};

export const templates: Record<TemplateKey, CardTemplate> = {
  "snow-globe": {
    key: "snow-globe", title: "Christmas Snow Globe", occasion: "Christmas",
    description: "A tiny glowing village, shaken into a snowy hush.",
    greeting: "Merry Christmas", defaultMessage: "Wishing you warmth, joy and a little magic this Christmas.",
  },
  "christmas-tree": {
    key: "christmas-tree", title: "Magical Christmas Tree", occasion: "Christmas",
    description: "A tree that lights up, bauble by bauble, with a star on top.",
    greeting: "Merry Christmas", defaultMessage: "May every light on your tree remind you how loved you are.",
  },
  "special-gift": {
    key: "special-gift", title: "A Special Gift", occasion: "Christmas",
    description: "A wrapped gift opens in a shower of golden light.",
    greeting: "A gift, just for you", defaultMessage: "The best presents can't be wrapped. This is my way of saying thank you, and Merry Christmas.",
  },
  "warm-wishes": {
    key: "warm-wishes", title: "Warm Christmas Wishes", occasion: "Christmas",
    description: "A cosy window, warm lights and softly falling snow.",
    greeting: "Warm Christmas Wishes", defaultMessage: "Wishing you a cosy, joyful Christmas, full of laughter and the people you love.",
  },
  "new-year-2027": {
    key: "new-year-2027", title: "New Year 2027", occasion: "New Year",
    description: "A cinematic countdown, then golden fireworks.",
    greeting: "Happy New Year 2027", defaultMessage: "Here's to new beginnings, bright days and every wish coming true in 2027.",
  },
  "new-year-celebration": {
    key: "new-year-celebration", title: "New Year Celebration", occasion: "New Year",
    description: "Midnight plum and gold, with glasses raised and confetti.",
    greeting: "Happy New Year", defaultMessage: "Cheers to you. May the year ahead sparkle with joy, health and good company.",
  },
};

export const isTemplateKey = (v: string): v is TemplateKey => (TEMPLATE_KEYS as readonly string[]).includes(v);

/**
 * PREMIUM templates. Kept apart from the six launch cards on purpose: TEMPLATE_KEYS / templates / the homepage gallery stay
 * exactly as shipped (all STANDARD, free to publish). A premium card is reachable only from the creation flow, needs a
 * signed-in account and consumes 1 total + 1 premium credit from the wallet. The tier is resolved HERE, on the server,
 * from the template key. A client-supplied tier is never read.
 */
export const PREMIUM_TEMPLATE_KEYS = ["lumis-wish", "lumis-wish-cinema"] as const;
export type PremiumTemplateKey = (typeof PREMIUM_TEMPLATE_KEYS)[number];
export type { VideoTemplateKey };
export type AnyTemplateKey = TemplateKey | PremiumTemplateKey | VideoTemplateKey;
/** The eight scene and premium cards (unchanged). */
export const ALL_TEMPLATE_KEYS = [...TEMPLATE_KEYS, ...PREMIUM_TEMPLATE_KEYS] as const;
/**
 * Every key a card can be stored or rendered with: the eight cards plus every registered video card, including held, archived and
 * out-of-season ones, so an existing link never breaks. Whether a key may be chosen or published is availability.ts's decision.
 */
export const RENDERABLE_TEMPLATE_KEYS = [...ALL_TEMPLATE_KEYS, ...VIDEO_TEMPLATE_KEYS] as const;

export type PremiumCardTemplate = Omit<CardTemplate, "key" | "occasion"> & { key: PremiumTemplateKey; occasion: "Any occasion" };

export const premiumTemplates: Record<PremiumTemplateKey, PremiumCardTemplate> = {
  "lumis-wish": {
    key: "lumis-wish", title: "Lumi's Wish", occasion: "Any occasion",
    description: "Lumi, our golden star, wakes up, finds your person and makes a wish just for them.",
    greeting: "Lumi made a wish for you",
    defaultMessage: "Lumi travelled a long way to bring you this wish: may your days be full of warmth, wonder and everything that makes you smile.",
  },
  "lumis-wish-cinema": {
    key: "lumis-wish-cinema", title: "Lumi's Wish: Cinematic", occasion: "Any occasion",
    description: "A floating envelope arrives through a magical storm, opens in golden light and Lumi, in 3D, delivers your wish. Add a photo of your own.",
    greeting: "Lumi made a wish for you",
    defaultMessage: "Lumi travelled a long way to bring you this wish: may your days be full of warmth, wonder and everything that makes you smile.",
  },
};

/** Premium templates that can carry one personal photo (private until the card is published). */
export const MEDIA_TEMPLATE_KEYS: readonly AnyTemplateKey[] = ["lumis-wish-cinema"];
export const templateAllowsMedia = (key: string) => (MEDIA_TEMPLATE_KEYS as readonly string[]).includes(key);

export const isPremiumTemplateKey = (v: string): v is PremiumTemplateKey => (PREMIUM_TEMPLATE_KEYS as readonly string[]).includes(v);
/** STANDARD video greeting cards (docs/standard-video-cards). Never premium: they are not in PREMIUM_TEMPLATE_KEYS. */
export const isVideoTemplateKey = (v: string): v is VideoTemplateKey => Object.hasOwn(videoCardData, v);
export const isAnyTemplateKey = (v: string): v is AnyTemplateKey => isTemplateKey(v) || isPremiumTemplateKey(v) || isVideoTemplateKey(v);

/** Video cards seen through the common template shape (greeting = the greeting that is part of the video). */
export type VideoCardTemplate = Omit<CardTemplate, "key" | "occasion"> & { key: VideoTemplateKey; occasion: string };
const videoTemplate = (key: VideoTemplateKey): VideoCardTemplate => {
  const v = videoCardData[key];
  return { key, title: v.title, occasion: v.occasion, description: v.description, greeting: v.embeddedGreeting, defaultMessage: v.defaultMessage };
};

/** Template data for any card (standard scene, premium or standard video). */
export const getTemplate = (key: AnyTemplateKey): CardTemplate | PremiumCardTemplate | VideoCardTemplate =>
  isPremiumTemplateKey(key) ? premiumTemplates[key] : isVideoTemplateKey(key) ? videoTemplate(key) : templates[key];

export type CardTierName = "STANDARD" | "PREMIUM";

/**
 * HoloWish personalised hologram cards (HW4-B5). Kept OUT of AnyTemplateKey, ALL_TEMPLATE_KEYS, PREMIUM_TEMPLATE_KEYS and
 * MEDIA_TEMPLATE_KEYS on purpose: the scene/premium/video lists, the homepage gallery and the photo path stay exactly as shipped, and no
 * scene component is looked up for them. A HoloWish card carries one READY HoloWish video (kind HOLO_VIDEO), never a photo, and no
 * background music (the greeting has its own audio).
 *
 * HW7 (owner-approved business rules): HoloWish is an exclusive card in the existing Premium category.
 *  - "holowish-premium" is the only HoloWish offered. It is PREMIUM (the existing 1 total + 1 premium charge, or a purchased pass) and its
 *    premium entitlement policy is PAID_PREMIUM: the free welcome credit, internally assigned (unpaid) plan credit and adjustments never
 *    pay for it; paid-membership credit, a purchased AUD 2.99 pass and a live Unlimited membership do (wallet/engine.ts, resolver.ts).
 *  - "holowish" (Standard) is RETIRED: never offered, never published again (availability.ts), and no new Standard upload is accepted
 *    (holowish/upload.ts). The key stays valid for cards and media that already exist, so earlier test cards keep playing.
 * mediaTier must equal the media's upload tier (holoTier), which selects the verified duration limit (limits.ts: STANDARD 15 s, PREMIUM 30 s).
 * Whether a HoloWish key may be published at all is availability.ts's decision (HoloWish publishing gate, local test environments only).
 */
export const HOLOWISH_TEMPLATE_KEYS = ["holowish", "holowish-premium"] as const;
export type HoloWishTemplateKey = (typeof HOLOWISH_TEMPLATE_KEYS)[number];
export type HoloWishTemplate = Omit<CardTemplate, "key" | "occasion"> & { key: HoloWishTemplateKey; occasion: "Any occasion"; tier: CardTierName; mediaTier: CardTierName };

export const holowishTemplates: Readonly<Record<HoloWishTemplateKey, HoloWishTemplate>> = Object.freeze({
  holowish: {
    key: "holowish", title: "HoloWish (Standard)", occasion: "Any occasion", tier: "STANDARD", mediaTier: "STANDARD",
    description: "Record a short wish on video and we'll turn it into a glowing hologram-style greeting. Up to 15 seconds.",
    greeting: "A HoloWish for you", defaultMessage: "I recorded a little wish, just for you.",
  },
  "holowish-premium": {
    key: "holowish-premium", title: "HoloWish", occasion: "Any occasion", tier: "PREMIUM", mediaTier: "PREMIUM",
    description: "Your own video wish as a glowing hologram-style greeting, with room for a longer message. Up to 30 seconds.",
    greeting: "A HoloWish for you", defaultMessage: "I recorded a little wish, just for you.",
  },
});

export const isHoloWishTemplateKey = (v: string): v is HoloWishTemplateKey => (HOLOWISH_TEMPLATE_KEYS as readonly string[]).includes(v);
/** HW7: the HoloWish cards customers may choose and publish. "holowish" (Standard) is retired (see above). */
export const HOLOWISH_OFFERED_KEYS = ["holowish-premium"] as const satisfies readonly HoloWishTemplateKey[];
export const isOfferedHoloWishKey = (v: string): boolean => (HOLOWISH_OFFERED_KEYS as readonly string[]).includes(v);
export const isRetiredHoloWishKey = (v: string): boolean => isHoloWishTemplateKey(v) && !isOfferedHoloWishKey(v);

/**
 * HW7: which premium entitlements may pay for a template's premium send. Server-side only: the publish and schedule paths read it from
 * here by template key, never from the request.
 *   ANY_PREMIUM   every premium card as before (period credit, the welcome gift, purchased passes, Unlimited).
 *   PAID_PREMIUM  HoloWish: only paid entitlements (paid-membership premium credit, purchased passes, a live Unlimited membership).
 */
export type PremiumEntitlementPolicy = "ANY_PREMIUM" | "PAID_PREMIUM";
export const premiumEntitlementPolicy = (key: string): PremiumEntitlementPolicy => (isHoloWishTemplateKey(key) ? "PAID_PREMIUM" : "ANY_PREMIUM");
/** Every key a card may be stored with (renderable cards plus HoloWish). */
export const CARD_TEMPLATE_KEYS = [...RENDERABLE_TEMPLATE_KEYS, ...HOLOWISH_TEMPLATE_KEYS] as const;
export const isCardTemplateKey = (v: string): boolean => isAnyTemplateKey(v) || isHoloWishTemplateKey(v);
/** Which media kind a template's card may carry: a photo (cinematic premium card), a HoloWish video, or none. */
export function templateMediaKind(key: string): "IMAGE" | "HOLO_VIDEO" | null {
  if (templateAllowsMedia(key)) return "IMAGE";
  if (isHoloWishTemplateKey(key)) return "HOLO_VIDEO";
  return null;
}
/** Cards whose own media carries the sound: no separate background music track is stored for them. */
export const templateHasOwnAudio = (key: string): boolean => isVideoTemplateKey(key) || isHoloWishTemplateKey(key);
/** Display title for any stored card key (wallet history, schedules). */
export const cardTitle = (key: string): string => (isAnyTemplateKey(key) ? getTemplate(key).title : isHoloWishTemplateKey(key) ? holowishTemplates[key].title : "Card");

export function templateTier(key: string): CardTierName {
  if (isHoloWishTemplateKey(key)) return holowishTemplates[key].tier;
  if (!isAnyTemplateKey(key)) throw new Error(`Unknown template: ${key}`);
  return isPremiumTemplateKey(key) ? "PREMIUM" : "STANDARD";
}
