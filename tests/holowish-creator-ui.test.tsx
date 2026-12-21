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

const html = (el: React.ReactElement) => renderToStaticMarkup(el);
const noop = () => {};
const member = { state: "member" as const, cards: 7, premium: 1, passes: 0 };

afterEach(() => { delete process.env.MAWICA_HOLOWISH_UPLOADS; delete process.env.MAWICA_HOLOWISH_PUBLISHING; delete process.env.MAWICA_DEPLOY_ENV; });

describe("HoloWish entry in the existing creator", () => {
  it("is absent unless the server says HoloWish is offered (public builds render as before)", () => {
    expect(html(<CreateWizard />)).not.toContain("HoloWish");
    const on = html(<CreateWizard holowish />);
    expect(on).toContain("HoloWish Premium");
    expect(on).toContain("up to 15 s");
    expect(on).toContain("up to 30 s");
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
    const out = html(<HoloWishCreator templateKey="holowish" member={{ state: "guest" }} onExit={noop} onPublished={noop} onSignIn={noop} />);
    expect(out).toContain("Make your HoloWish");
    expect(out).toContain("Sign in to add your video");
    expect(out).not.toContain("Choose a video");
  });

  it("members see requirements, recording tips, group guidance, the current consent wording and the file picker with drag and drop", () => {
    const out = html(<HoloWishCreator templateKey="holowish" member={member} onExit={noop} onPublished={noop} onSignIn={noop} />);
    expect(out).toContain("MP4, MOV or WebM, up to 50 MB and 15 seconds long");
    expect(out).toContain("good, even lighting");
    expect(out).toContain("Face the camera");
    expect(out).toContain("Group videos are welcome");
    expect(out).toContain(HOLO_CONSENT.text.replace(/'/g, "&#x27;").slice(0, 60));
    expect(out).toContain("Drag your video here");
    expect(out).toContain('accept="video/mp4,video/quicktime,video/webm,.mp4,.mov,.webm"');
    expect(out).toContain("Publishing uses 1 card");
    expect(out).not.toContain("1 premium credit");
    expect(out).not.toMatch(/\d+%/); // nothing is uploading or processing: no progress shown, and never an invented percentage
    // Preview stays disabled until a verified video is ready.
    expect(out).toMatch(/<button[^>]*type="submit"[^>]*disabled=""[^>]*>Preview card/);
  });

  it("the premium HoloWish states the existing premium charge and the 30-second limit", () => {
    const out = html(<HoloWishCreator templateKey="holowish-premium" member={member} onExit={noop} onPublished={noop} onSignIn={noop} />);
    expect(out).toContain("1 premium credit");
    expect(out).toContain("30 seconds long");
  });
});
