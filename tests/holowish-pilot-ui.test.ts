// HW8-C private production pilot: what the creator says to the pilot account, and that nothing about it is in the shared pages. No database.
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: () => {} }) }));
import { HoloWishCreator } from "@/components/create/holowish/HoloWishCreator";
import { CreateWizard } from "@/components/create/CreateWizard";
import { CardPreviews } from "@/components/landing/CardPreviews";
import { PilotCards } from "@/components/account/PilotCards";

const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/&#x27;|&rsquo;/g, "'").replace(/\s+/g, " ");
const creator = (pilot: { left: number | null } | null) => text(renderToStaticMarkup(createElement(HoloWishCreator, {
  templateKey: "holowish-premium", member: { state: "member", cards: 10, premium: 0, passes: 0, holowish: true }, pilot, onExit: () => {}, onPublished: () => {}, onSignIn: () => {},
})));

describe("pilot screens", () => {
  it("the pilot account reads that nothing is charged, how many are left, and who can open the card", () => {
    const t = creator({ left: 3 });
    expect(t).toContain("Private pilot: publishing is free for your account and uses no credits or passes. You can publish 3 more today.");
    expect(t).toContain("Only you can open the finished card for now.");
    expect(t).not.toMatch(/Local test|Premium pass|membership/);
  });
  it("everyone else keeps the commercial wording", () => {
    const t = creator(null);
    expect(t).toContain("HoloWish is Premium. Publishing uses 1 card and 1 Premium credit from a paid membership, or 1 Premium pass.");
    expect(t).not.toContain("Private pilot");
  });
  it("the server-rendered homepage collection and create page carry no trace of HoloWish", () => {
    const html = renderToStaticMarkup(createElement(CardPreviews)) + renderToStaticMarkup(createElement(CreateWizard, {}));
    expect(html).not.toMatch(/holowish|private pilot/i);
  });
  it("the prerendered create page never reads the clock through the pilot's end date, and the pilot page's title gives nothing away", async () => {
    // Found with a real production build: Date.now() in a prerendered page is a Next.js error.
    expect(readFileSync("src/app/(site)/create/page.tsx", "utf8")).toContain("holowishPublishingOpen() && holowishUploadsOpen()");
    expect(readFileSync("src/app/(site)/account/holowish/page.tsx", "utf8")).toContain('title: "Your account | mawica."');
    const { pilotSwitchOpen } = await import("@/modules/holowish/pilot-config");
    const now = vi.spyOn(Date, "now");
    expect(pilotSwitchOpen({ MAWICA_HOLOWISH_PILOT: "off" })).toBe(false);
    expect(now).not.toHaveBeenCalled();
    now.mockRestore();
  });
  it("the account's card list offers deletion, and the homepage tile asks the session check that the header already makes", () => {
    expect(text(renderToStaticMarkup(createElement(PilotCards, { cards: [{ slug: "abcdefghjkmn", recipientName: "Ava", createdAt: "2026-12-25T00:00:00.000Z" }] })))).toContain("For Ava Made on 2026-12-25 Delete card");
    expect(readFileSync("src/components/landing/HoloWishPilotTile.tsx", "utf8")).toContain("loadSessionInfo()");
  });
});
