import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

// B7b: the snow-globe scene and its AR files (public/ar/snow-globe{,-still}.usdz) contain CC BY 4.0 models, so the card page that offers
// that AR shows a visible credit. Text-only checks: the card page is rendered with a stubbed card lookup (no database).
const card = vi.hoisted(() => ({ templateKey: "snow-globe" }));
vi.mock("@/modules/cards/service", () => ({
  getPublishedCard: async (slug: string) => ({ slug, templateKey: card.templateKey, recipientName: "Ava", senderName: "Sam", message: "Hello", musicTrackId: null, media: null }),
}));

import CardPage from "@/app/(card)/c/[slug]/page";
import { ModelCredits } from "@/components/cards/ModelCredits";
import { modelCredits } from "@/content/modelCredits";

const page = async (templateKey: string) => {
  card.templateKey = templateKey;
  return renderToStaticMarkup(await CardPage({ params: Promise.resolve({ slug: "abcdefghijkl" }) }));
};

describe("snow-globe AR attribution", () => {
  it("uses the exact titles, authors and links from the Sketchfab licence files", () => {
    expect(modelCredits["snow-globe"]).toEqual([
      { title: "Scandinavian Log Cabin", source: "https://sketchfab.com/3d-models/scandinavian-log-cabin-e89718f746484189902162a91ae0b504", author: "rivetech", authorUrl: "https://sketchfab.com/rivetech" },
      { title: "Realistic Animated Elk 3D Model", source: "https://sketchfab.com/3d-models/realistic-animated-elk-3d-model-787834f9caa2474d9f1814b807c072d7", author: "WildMesh 3D", authorUrl: "https://sketchfab.com/WildMesh_3D" },
    ]);
    const credits = readFileSync("public/models/snow-globe/CREDITS.md", "utf8");
    for (const c of modelCredits["snow-globe"]) { expect(credits).toContain(`"${c.title}"`); expect(credits).toContain(c.source); }
  });
  it("renders the credit with source, licence and terms links", () => {
    const html = renderToStaticMarkup(<ModelCredits templateKey="snow-globe" />);
    expect(html).toContain("3D models:");
    expect(html).toContain('“<a href="https://sketchfab.com/3d-models/scandinavian-log-cabin-e89718f746484189902162a91ae0b504"');
    expect(html).toContain('>Scandinavian Log Cabin</a>” by <a href="https://sketchfab.com/rivetech"');
    expect(html).toContain(">Realistic Animated Elk 3D Model</a>");
    expect(html).toContain(">WildMesh 3D</a>");
    expect(html).toContain('href="https://creativecommons.org/licenses/by/4.0/"');
    expect(html).toContain(">CC BY 4.0</a>");
    expect(html).toContain('href="/terms#credits"');
    expect(renderToStaticMarkup(<ModelCredits templateKey="lumis-wish" />)).toBe("");
  });
  it("the snow-globe card page (where its AR is offered) shows the credit; other cards do not", async () => {
    const globe = await page("snow-globe");
    expect(globe).toContain("data-model-credits");
    expect(globe).toContain("Scandinavian Log Cabin");
    expect(globe).toContain("CC BY 4.0");
    expect(await page("christmas-tree")).not.toContain("data-model-credits");
  });
});
