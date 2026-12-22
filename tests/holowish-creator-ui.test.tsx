/**
 * HW4-B5: HoloWish in the card creator, as server-rendered markup (no DOM). Upload, polling and publishing behaviour is exercised through
 * the real routes in holowish-publish.test.ts and holowish-e2e.test.ts; this file checks what each state renders and that public builds
 * render the creator exactly as before (no HoloWish entry unless the server gates say so).
 */
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", async (importActual) => ({ ...(await importActual<typeof import("next/navigation")>()), useRouter: () => ({ push: () => {}, replace: () => {}, refresh: () => {} }) }));
vi.mock("next/server", async (importActual) => ({ ...(await importActual<typeof import("next/server")>()), connection: async () => undefined }));
import { CreateWizard } from "@/components/create/CreateWizard";
import { HoloWishCreator } from "@/components/create/holowish/HoloWishCreator";
import CreatePage from "@/app/(site)/create/page";
import { HOLO_CONSENT } from "@/modules/holowish/consent";
import { HOLOWISH_ENTITLEMENT_MESSAGE, HOLOWISH_PASS_PRICE_LABEL } from "@/modules/holowish/copy";
import { CATALOGUE } from "@/modules/billing/catalogue";
import { PASS_PRICE_LABEL } from "@/components/billing/purchase";
import { BuyPremiumPass } from "@/components/billing/BuyPremiumPass";

const html = (el: React.ReactElement) => renderToStaticMarkup(el);
const noop = () => {};
// HW7: `holowish` is the server's display hint that an entitlement HoloWish accepts is available (the server decides again).
const member = { state: "member" as const, cards: 7, premium: 1, passes: 1, holowish: true };
const welcomeOnly = { state: "member" as const, cards: 7, premium: 1, passes: 0, holowish: false };

afterEach(() => { delete process.env.MAWICA_HOLOWISH_UPLOADS; delete process.env.MAWICA_HOLOWISH_PUBLISHING; delete process.env.MAWICA_DEPLOY_ENV; });

describe("HoloWish entry in the existing creator", () => {
  it("is absent unless the server says HoloWish is offered (public builds render as before)", () => {
    expect(html(<CreateWizard />)).not.toContain("HoloWish");
    const on = html(<CreateWizard holowish />);
    expect(on).toContain("HoloWish");
    expect(on).not.toContain("HoloWish Premium");
    expect(on).toMatch(/Premium · up to 30 s/); // HW7: shown as Premium
    expect(on).not.toContain("up to 15 s"); // HW7: Standard HoloWish is no longer offered
    expect(on).not.toContain("Standard");
    expect(on).toContain("Local test");
  });

  it("the create page offers HoloWish only with uploads AND publishing open in a local environment", () => {
    expect(html(CreatePage())).not.toContain("HoloWish");
    process.env.MAWICA_HOLOWISH_UPLOADS = "on";
    expect(html(CreatePage())).not.toContain("HoloWish"); // publishing still closed
    process.env.MAWICA_HOLOWISH_PUBLISHING = "on";
    expect(html(CreatePage())).toContain("HoloWish");
    process.env.MAWICA_DEPLOY_ENV = "production";
    expect(html(CreatePage())).not.toContain("HoloWish");
  });
});

describe("HoloWish details step", () => {
  it("guests are asked to sign in before adding a video (videos are private to an account)", () => {
    const out = html(<HoloWishCreator templateKey="holowish-premium" member={{ state: "guest" }} onExit={noop} onPublished={noop} onSignIn={noop} />);
    expect(out).toContain("Make your HoloWish");
    expect(out).toContain("Sign in to add your video");
    expect(out).not.toContain("Choose a video");
  });

  it("members see requirements, recording tips, group guidance, the current consent wording and the file picker with drag and drop", () => {
    const out = html(<HoloWishCreator templateKey="holowish-premium" member={member} onExit={noop} onPublished={noop} onSignIn={noop} />);
    expect(out).toContain("MP4, MOV or WebM, up to 50 MB and 30 seconds long");
    expect(out).toContain("good, even lighting");
    expect(out).toContain("Face the camera");
    expect(out).toContain("Group videos are welcome");
    expect(out).toContain(HOLO_CONSENT.text.replace(/'/g, "&#x27;").slice(0, 60));
    expect(out).toContain("Drag your video here");
    expect(out).toContain('accept="video/mp4,video/quicktime,video/webm,.mp4,.mov,.webm"');
    expect(out).toContain("HoloWish is Premium");
    expect(out).toContain("The free welcome credit can’t be used for HoloWish");
    expect(out).not.toContain(HOLOWISH_ENTITLEMENT_MESSAGE.slice(0, 40)); // eligible: no entitlement prompt
    expect(out).not.toMatch(/\d+%/); // nothing is uploading or processing: no progress shown, and never an invented percentage
    // Preview stays disabled until a verified video is ready.
    expect(out).toMatch(/<button[^>]*type="submit"[^>]*disabled=""[^>]*>Preview card/);
  });

  it("HW7: HoloWish is labelled Premium and states which Premium entitlements it accepts", () => {
    const out = html(<HoloWishCreator templateKey="holowish-premium" member={member} onExit={noop} onPublished={noop} onSignIn={noop} />);
    expect(out).toContain("HoloWish · Premium · Local test");
    expect(out).toContain("1 Premium credit from a paid membership, or 1 Premium pass");
  });

  it("HW7: without an eligible entitlement: the required message, no upload picker, a free on-device preview, and the existing pass purchase only when supplied", () => {
    const out = html(<HoloWishCreator templateKey="holowish-premium" member={welcomeOnly} onExit={noop} onPublished={noop} onSignIn={noop} />);
    expect(out).toContain(HOLOWISH_ENTITLEMENT_MESSAGE);
    expect(out).not.toContain("Drag your video here"); // nothing can be uploaded, so no server-side processing can start
    expect(out).toContain("Preview a clip on this device");
    expect(out).toContain("it isn’t uploaded");
    expect(out).not.toContain("Buy a premium pass"); // purchasing gates closed: no purchase option is invented
    const withBuy = html(<HoloWishCreator templateKey="holowish-premium" member={welcomeOnly} onExit={noop} onPublished={noop} onSignIn={noop} buy={<BuyPremiumPass body={{ purpose: "general" }} />} />);
    expect(withBuy).toContain("Buy a premium pass (AUD 2.99)");
    expect(withBuy.match(/Buy a premium pass/g)).toHaveLength(1); // one existing purchase button, nothing new
  });

  it("HW8-A: one price everywhere: the HoloWish message and the existing pass button both come from the billing catalogue", () => {
    const cents = CATALOGUE.find((e) => e.code === "premium_card")!.amountCents;
    expect(HOLOWISH_PASS_PRICE_LABEL).toBe(`AUD ${(cents / 100).toFixed(2)}`);
    expect(HOLOWISH_PASS_PRICE_LABEL).toBe(PASS_PRICE_LABEL);
    expect(HOLOWISH_ENTITLEMENT_MESSAGE).toContain(`an ${PASS_PRICE_LABEL} Premium pass`);
    expect(HOLOWISH_ENTITLEMENT_MESSAGE).not.toMatch(/(^|[^A-Z])\$\d/); // no separate hardcoded "$x.xx" HoloWish price
  });

  it("HW7: the wizard passes the existing purchase only when the existing gates open it", () => {
    expect(html(<CreateWizard holowish />)).not.toContain("Buy a premium pass");
  });
});
