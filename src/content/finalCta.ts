/** Emotional family-connection CTA — homepage closing section. */

export const finalCtaCopy = {
  eyebrow: "Send a Little Magic",
  titleLines: ["A Little Wish.", "A Lifetime of Love."] as const,
  body: "Near or far, make someone feel remembered. Create a beautiful personalised 3D greeting and send a little happiness straight to their heart.",
  cta: "Create Your Free Card",
  note: "Made with love. Shared in seconds.",
} as const;

/**
 * mawica.'s own catalogue render (scripts/render-catalogue.mjs). The previous family illustration (/art/cta/family-connection-*.webp)
 * is not used while its rights evidence is pending.
 */
export const finalCtaArt = {
  desktop: {
    src: "/art/catalogue/christmas-tree-16x10-1280.webp",
    width: 1280,
    height: 800,
  },
  mobile: {
    src: "/art/catalogue/christmas-tree-16x10-1280.webp",
    width: 1280,
    height: 800,
  },
  alt: "The Magical Christmas Tree card from mawica.",
} as const;
