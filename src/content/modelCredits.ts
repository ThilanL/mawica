/**
 * Attribution for third-party 3D models shipped inside a card's scene and its AR files (CC BY 4.0 requires a visible credit where the
 * work is shared). Titles, authors and links are copied exactly from the Sketchfab licence files (assets-src/sketchfab/<model>/license.txt)
 * and match public/models/snow-globe/CREDITS.md. CC0 assets (Poly Haven) need no credit and are listed only in CREDITS.md.
 */
export type ModelCredit = { title: string; source: string; author: string; authorUrl: string };

export const CC_BY_4 = { name: "CC BY 4.0", url: "https://creativecommons.org/licenses/by/4.0/" } as const;

export const modelCredits: Readonly<Record<string, readonly ModelCredit[]>> = {
  "snow-globe": [
    { title: "Scandinavian Log Cabin", source: "https://sketchfab.com/3d-models/scandinavian-log-cabin-e89718f746484189902162a91ae0b504", author: "rivetech", authorUrl: "https://sketchfab.com/rivetech" },
    { title: "Realistic Animated Elk 3D Model", source: "https://sketchfab.com/3d-models/realistic-animated-elk-3d-model-787834f9caa2474d9f1814b807c072d7", author: "WildMesh 3D", authorUrl: "https://sketchfab.com/WildMesh_3D" },
  ],
};

export const modelCreditsFor = (templateKey: string): readonly ModelCredit[] => modelCredits[templateKey] ?? [];
