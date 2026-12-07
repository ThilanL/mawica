import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import AboutPage, { metadata } from "@/app/(site)/about/page";
import { SiteFooter } from "@/components/layout/SiteFooter";

// Public launch: only evidence-based company claims (no "Australian-made/owned", no launch-country count or list). Text-only checks.
const UNVERIFIED = /Australian[- ]made|Australian[- ]owned|made (?:&amp;|&|and) owned|7 countries|seven countries|launch countries|Launching in|Stockholm|Sri Lanka|Finland|Sweden|United Arab Emirates|premium digital greeting/i;

describe("company claims", () => {
  it("the About page and its metadata make no unverified origin or market claims", () => {
    const html = renderToStaticMarkup(AboutPage());
    expect(html).not.toMatch(UNVERIFIED);
    expect(html).toContain("Based in Victoria, Australia");
    expect(html).toContain("Cards open in any modern browser, wherever your people are.");
    expect(String(metadata.description)).not.toMatch(UNVERIFIED);
    expect(String(metadata.description)).toMatch(/free digital greeting cards/);
    expect(readFileSync("src/app/(site)/about/page.tsx", "utf8")).not.toMatch(/WorldMap|WorldClocks|launchMarkets/);
  });
  it("the footer makes no unverified origin or market claims", () => {
    const html = renderToStaticMarkup(<SiteFooter />);
    expect(html).not.toMatch(UNVERIFIED);
    expect(html).toContain("Based in Victoria, Australia");
    expect(html).toMatch(/>\s*English\s*</);
  });
});
