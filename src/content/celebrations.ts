/**
 * Cinematic homepage hero — celebration scenes (Christmas → Birthday → Wedding).
 * Videos: see `public/art/hero/videos/ASSETS.md`.
 *
 * Public launch: only scenes with `launch: true` are shown (Christmas). Birthday and Wedding are kept for later but hidden, because
 * no Birthday or Wedding cards exist yet. `allCelebrations` keeps every scene; `celebrations` is what the hero renders.
 */

export type CelebrationId = "christmas" | "birthday" | "wedding";

export type CelebrationTheme = {
  /** Accent for selector / particles */
  accent: string;
  /** Soft veil behind left-side copy */
  veil: string;
  particle: "snow" | "confetti" | "petals";
};

export type Celebration = {
  id: CelebrationId;
  label: string;
  eyebrow: string;
  titleLines: readonly [string, string];
  body: string;
  cta: string;
  video: string;
  poster: string;
  /** Seconds to hold the scene before crossfading. */
  durationSec: number;
  /** Shown on the public site. Off for scenes whose cards do not exist yet. */
  launch: boolean;
  theme: CelebrationTheme;
};

/**
 * Hero videos are off pending rights evidence for the generated clips (see videos/ASSETS.md): the hero is poster-only, and the
 * Christmas poster is mawica.'s own catalogue render of the Snow Globe card. Turning video back on is a reviewed code change.
 */
export const HERO_VIDEO_ENABLED = false;

/** Crossfade length shared by video + copy transitions. */
export const HERO_CROSSFADE_MS = 1200;

export const allCelebrations: readonly Celebration[] = [
  {
    id: "christmas",
    label: "Christmas",
    eyebrow: "Christmas Magic 2026",
    titleLines: ["A Little Magic.", "A Lot of Love."],
    body: "Create beautiful 3D Christmas greetings that feel as special as the people you care about.",
    cta: "Create Your Free Card",
    video: "/art/hero/videos/christmas.mp4",
    poster: "/art/catalogue/snow-globe-16x10-1280.webp", // own render (was /art/hero/videos/christmas-poster.webp, pending rights)
    durationSec: 6,
    launch: true,
    theme: {
      accent: "#c9a227",
      veil: "linear-gradient(90deg, rgb(255 248 244 / 0.96) 0%, rgb(255 248 244 / 0.86) 38%, rgb(255 248 244 / 0.45) 58%, transparent 78%)",
      particle: "snow",
    },
  },
  {
    id: "birthday",
    label: "Birthday",
    eyebrow: "Make Every Birthday Magical",
    titleLines: ["Make Every Birthday", "Unforgettable."],
    body: "Turn birthday wishes into magical moments with beautiful, personalised 3D greeting cards.",
    cta: "Create Your Free Card",
    video: "/art/hero/videos/birthday.mp4",
    poster: "/art/hero/videos/birthday-poster.webp",
    durationSec: 6,
    launch: false, // no Birthday cards yet
    theme: {
      accent: "#e8a0bf",
      veil: "linear-gradient(90deg, rgb(255 246 250 / 0.96) 0%, rgb(255 246 250 / 0.86) 38%, rgb(255 246 250 / 0.45) 58%, transparent 78%)",
      particle: "confetti",
    },
  },
  {
    id: "wedding",
    label: "Wedding",
    eyebrow: "Celebrate Forever",
    // nbsp keeps "Love Story" together so the phrase cannot wrap to three ragged lines
    titleLines: ["Every Love\u00A0Story", "Deserves Magic."],
    body: "Celebrate beautiful beginnings with unforgettable personalised wedding greetings.",
    cta: "Create Your Free Card",
    video: "/art/hero/videos/wedding.mp4",
    poster: "/art/hero/videos/wedding-poster.webp",
    durationSec: 6,
    launch: false, // no Wedding cards yet
    theme: {
      accent: "#e8c9a0",
      veil: "linear-gradient(90deg, rgb(255 250 246 / 0.97) 0%, rgb(255 250 246 / 0.9) 40%, rgb(255 250 246 / 0.5) 60%, transparent 80%)",
      particle: "petals",
    },
  },
] as const;

/** The scenes the hero shows (at least one). With a single scene the hero does not rotate and shows no selector. */
export const celebrations: readonly Celebration[] = allCelebrations.filter((c) => c.launch);

export const celebrationById = Object.fromEntries(allCelebrations.map((c) => [c.id, c])) as Record<
  CelebrationId,
  Celebration
>;

export function nextCelebrationIndex(index: number): number {
  return (index + 1) % celebrations.length;
}
