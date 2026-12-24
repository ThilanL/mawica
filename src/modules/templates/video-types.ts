/**
 * Types for STANDARD video greeting cards (docs/standard-video-cards). Kept apart from the data file so the generated
 * catalogue (video-catalogue.data.ts) and the import tooling share one shape.
 *
 * Format, classification, category, availability and media are separate on purpose:
 *   format       "video" (how the card renders)
 *   entitlement  "STANDARD" (the literal type makes any other value a compile error; the server tier still comes from
 *                templateTier() in registry.ts, which never reads this field)
 *   category     primary catalogue filter + free tags
 *   status       available | held | archived, plus an optional season window and the rights gate
 *   asset        versioned same-origin media under /art/cards/video/<key>/v<version>/
 */

/** Catalogue filters, in display order. A filter is shown only when at least one selectable card belongs to it. */
export const CATALOGUE_FILTER_IDS = [
  "birthday",
  "kids",
  "family",
  "christmas",
  "new-year",
  "anniversary",
  "congratulations",
  "get-well-soon",
  "new-baby",
  "thank-you",
  "thinking-of-you",
  "encouragement",
] as const;
export type CatalogueFilterId = (typeof CATALOGUE_FILTER_IDS)[number];

export const CATALOGUE_FILTER_LABELS: Record<CatalogueFilterId, string> = {
  birthday: "Birthday",
  kids: "Kids",
  family: "Family",
  christmas: "Christmas",
  "new-year": "New Year",
  anniversary: "Anniversary",
  congratulations: "Congratulations",
  "get-well-soon": "Get Well Soon",
  "new-baby": "New Baby",
  "thank-you": "Thank You",
  "thinking-of-you": "Thinking of You",
  encouragement: "Encouragement",
};

/** available: selectable and publishable (subject to season and rights). held: never selectable or publishable. archived: retired. */
export const VIDEO_CARD_STATUSES = ["available", "held", "archived"] as const;
export type VideoCardStatus = (typeof VIDEO_CARD_STATUSES)[number];

export const RIGHTS_STATUSES = ["unverified", "verified"] as const;
export type RightsStatus = (typeof RIGHTS_STATUSES)[number];

export type VideoCardAsset = {
  /** Asset version: files live under /art/cards/video/<key>/v<version>/ and are never overwritten once referenced. */
  version: number;
  /** Encoding profile id (scripts/video-cards.mts): a changed profile is a new version, never an in-place overwrite. */
  profile: string;
  /** The full-quality recipient video (source resolution). */
  video: { src: string; bytes: number; sha256: string };
  /**
   * Lighter 480×840 rendition (same aspect ratio, about 1 Mbps) for slow connections, Save-Data and catalogue previews. Never replaces
   * the full-quality video on a normal connection. Null until generated (`npm run video-cards -- apply` adds it).
   */
  light: { src: string; bytes: number; sha256: string; width: number; height: number; profile: string } | null;
  poster: { src: string; bytes: number; sha256: string; width: number; height: number; atSec: number };
  /** 1200x630 JPEG for link previews, signed with the original as its parent. Absent until generated (`npm run video-cards -- share`). */
  share?: { src: string; bytes: number; sha256: string; width: number; height: number };
  durationSec: number;
  width: number;
  height: number;
  /** The clip carries its own soundtrack (the separate music picker is off for video cards). */
  hasAudio: boolean;
  /** The untouched original (kept outside Git with its C2PA manifest). */
  source: { sha256: string; bytes: number; provenance: string };
};

export type VideoCardData = {
  key: string;
  title: string;
  /** Short display label for tiles, e.g. "Kids' Birthday". */
  occasion: string;
  description: string;
  format: "video";
  entitlement: "STANDARD";
  category: CatalogueFilterId;
  tags: readonly string[];
  /** Greeting text burnt into the video (never repeated as an overlay). */
  embeddedGreeting: string;
  embeddedSubline: string | null;
  /** Set when a year is part of the artwork: the card is not evergreen. */
  embeddedYear: number | null;
  defaultMessage: string;
  status: VideoCardStatus;
  holdReason: string | null;
  rights: { status: RightsStatus; note: string };
  /** Inclusive ISO dates (UTC days). null = available all year. */
  season: { availableFrom?: string; availableUntil?: string } | null;
  order: number;
  addedOn: string;
  asset: VideoCardAsset;
};
