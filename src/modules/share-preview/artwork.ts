/**
 * Artwork behind sharing previews (SP3). Client-safe data. The Record type makes a new scene or premium card a compile error until it has an
 * entry; video cards carry their own signed picture in the catalogue (`asset.share`).
 */
import type { PremiumTemplateKey, TemplateKey } from "@/modules/templates/registry";

export const IMAGE_SIZE = { width: 1200, height: 630 } as const;
/** Part of every preview address. Raise it when any artwork, font or layout changes: messaging apps keep pictures by address. */
export const ART_VERSION = 1;

export type Plate = {
  /** 1200x630 background with the logo already on it (scripts/share/build-plates.mjs). */
  src: string;
  /** Colour of the greeting line. */
  accent: string;
  /** Room for the text, clear of the subject and of the logo at y 540. */
  text: { left: number; top: number; width: number; height: number };
};
const text = { left: 64, top: 70, width: 500, height: 430 };

export const PLATES: Record<TemplateKey | PremiumTemplateKey, Plate> = {
  "snow-globe": { src: "/art/share/snow-globe.webp", accent: "#f3c677", text },
  "christmas-tree": { src: "/art/share/christmas-tree.webp", accent: "#f3c677", text },
  "special-gift": { src: "/art/share/special-gift.webp", accent: "#ffc4dd", text },
  "warm-wishes": { src: "/art/share/warm-wishes.webp", accent: "#ffd394", text },
  "new-year-2027": { src: "/art/share/new-year-2027.webp", accent: "#f3c677", text },
  "new-year-celebration": { src: "/art/share/new-year-celebration.webp", accent: "#f3c677", text },
  "lumis-wish": { src: "/art/share/lumis-wish.webp", accent: "#ffd98a", text },
  "lumis-wish-cinema": { src: "/art/share/lumis-wish-cinema.webp", accent: "#ffd98a", text },
};

/** Finished pictures, sent as they are: nothing is ever drawn on them. */
export const SURPRISE_IMAGE = "/art/share/surprise.jpg";
export const PRIVATE_IMAGE = "/art/share/private.jpg";
