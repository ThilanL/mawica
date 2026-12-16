/**
 * Standard video cards in the UI (server-rendered markup, no DOM): poster-first catalogue with no eager video downloads, only non-empty
 * filters, no premium cues on video tiles, music picker hidden for video cards only, the player's accessible fallbacks, one-at-a-time
 * playback, and public builds rendering exactly as before. Click-level behaviour is checked in the browser (docs/standard-video-cards).
 */
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", async (importActual) => ({ ...(await importActual<typeof import("next/navigation")>()), useRouter: () => ({ push: () => {}, replace: () => {}, refresh: () => {} }) }));
vi.mock("next/server", async (importActual) => ({ ...(await importActual<typeof import("next/server")>()), connection: async () => undefined }));
import { CreateWizard } from "@/components/create/CreateWizard";
import { VideoCollection } from "@/components/landing/VideoCollection";
import { VideoCardPlayer } from "@/components/cards/video/VideoCardPlayer";
import { CardPlayer } from "@/components/cards/CardPlayer";
import { activeMedia, claimPlayback, releasePlayback } from "@/components/cards/video/mediaCoordinator";
import CreatePage from "@/app/(site)/create/page";
import { availabilityContext, offeredVideoKeys, selectableVideoKeys } from "@/modules/templates/availability";
import { entryInSeason, videoEntriesFor } from "@/modules/templates/catalogue";
import { videoCardData } from "@/modules/templates/video-catalogue.data";

const html = (el: React.ReactElement) => renderToStaticMarkup(el);
const keys = selectableVideoKeys(availabilityContext(new Date("2026-12-16T00:00:00Z"), { NODE_ENV: "test" }));
const text = (m: string) => m.replace(/<[^>]+>/g, " ");

afterEach(() => vi.unstubAllEnvs());

function findProp(node: unknown, prop: string, out: unknown[] = []): unknown[] {
  if (Array.isArray(node)) { for (const c of node) findProp(c, prop, out); return out; }
  if (!node || typeof node !== "object" || !("props" in node)) return out;
  const props = (node as { props: Record<string, unknown> }).props;
  if (prop in props) out.push(props[prop]);
  findProp(props.children, prop, out);
  return out;
}

describe("creator: choose step with video cards", () => {
  const m = html(<CreateWizard videoKeys={keys} />);

  it("shows all 44 selectable cards: 6 animated, 2 premium and 36 video", () => {
    expect(m.match(/role="radio"/g)).toHaveLength(44);
    expect(text(m)).toMatch(/44 cards for birthdays, Christmas, New Year and more/);
    for (const k of ["birthday-superhero", "birthday-grand-prix"]) expect(m).not.toContain(`data-key="${k}"`);
  });

  it("is poster-first: lazy WebP posters and no video element or video URL before a tap", () => {
    expect(m).not.toMatch(/<video/);
    expect(m).not.toMatch(/card\.mp4/);
    const posters = m.match(/<img[^>]*\/art\/cards\/video\/[^>]*>/g) ?? [];
    expect(posters).toHaveLength(36);
    for (const p of posters) expect(p).toMatch(/loading="lazy"/);
    for (const p of posters) expect(p).toMatch(/width="480" height="840"/); // fixed size: no layout shift
  });

  it("offers only non-empty filters, All Cards first", () => {
    const chips = [...m.matchAll(/aria-pressed="(?:true|false)"[^>]*>([^<]+)<\/button>/g)].map((x) => x[1]).filter((l) => !/^Preview|^Stop/.test(l));
    expect(chips).toEqual(["All Cards", "Birthday", "Kids", "Family", "Christmas", "New Year", "Anniversary", "Congratulations", "Get Well Soon", "Thinking of You", "Encouragement"]);
  });

  it("video tiles carry no crown, lock, price or premium cue", () => {
    const videoPart = m.slice(m.indexOf(">Video cards<"));
    expect(text(videoPart)).not.toMatch(/premium|★|👑|🔒|\$|AUD|credit|lock/i);
    expect(videoPart.match(/aria-label="Preview [^"]+ \(muted\)"/g)).toHaveLength(36);
  });

  it("a held card sent in the list is still never shown", () => {
    expect(html(<CreateWizard videoKeys={["birthday-superhero", "make-a-wish"]} />)).not.toContain('data-key="birthday-superhero"');
  });

  it("with no video cards the creator renders exactly as before", () => {
    expect(html(<CreateWizard videoKeys={[]} />)).toBe(html(<CreateWizard />));
    expect(html(<CreateWizard />)).toMatch(/Four Christmas cards and two for New Year\./);
  });
});

describe("public builds", () => {
  it("the production create page offers the 36 rights-verified cards (never the held ones)", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("MAWICA_DEPLOY_ENV", "production");
    vi.stubEnv("NEXT_PUBLIC_SITE_URL", "https://www.mawica.com");
    const [offered] = findProp(CreatePage(), "videoKeys") as string[][];
    expect(offered).toEqual(keys);
    expect(offered).toHaveLength(36);
    expect(offered).not.toContain("birthday-superhero");
    expect(offered).not.toContain("birthday-grand-prix");
  });
  it("the staging build offers the 36 available cards for review", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("MAWICA_DEPLOY_ENV", "staging");
    expect(selectableVideoKeys(availabilityContext())).toHaveLength(36);
  });
});

describe("homepage video collection", () => {
  it("renders nothing without entries (public builds)", () => {
    expect(html(<VideoCollection entries={[]} />)).toBe("");
  });
  it("poster tiles open the creator with the card chosen, and no clip is requested up front", () => {
    const m = html(<VideoCollection entries={videoEntriesFor(keys)} />);
    expect(m.match(/href="\/create\?card=[a-z0-9-]+"/g)).toHaveLength(36);
    expect(m).not.toMatch(/<video|card\.mp4/);
  });
  it("drops a year-specific card once its season has ended (in the browser; the server render has no clock)", () => {
    const entries = videoEntriesFor(keys);
    expect(entries.filter((e) => entryInSeason(e, null))).toHaveLength(36);
    expect(entries.filter((e) => entryInSeason(e, new Date("2027-01-31T23:59:00Z")))).toHaveLength(36);
    const after = entries.filter((e) => entryInSeason(e, new Date("2027-02-01T00:00:00Z"))).map((e) => e.key);
    expect(after).not.toContain("midnight-magic");
    expect(after).toHaveLength(35);
  });
  it("pages offer, without reading the clock, the same list the publish check allows today", () => {
    expect(offeredVideoKeys(true)).toEqual(keys);
    expect(offeredVideoKeys(false)).toEqual(keys); // public builds too, now that the 36 are rights-verified
  });
});

describe("video card player", () => {
  const v = videoCardData["make-a-wish"];
  const m = html(<VideoCardPlayer video={v} recipientName="Ava" senderName="Sam" message={"Happy birthday!\nLove you."} />);

  it("starts on the poster with a Play action and never autoplays or preloads", () => {
    const video = m.match(/<video[^>]*>/)![0];
    expect(video).toMatch(/preload="none"/);
    expect(video).not.toMatch(/autoplay/i);
    expect(video).toMatch(/playsInline|playsinline/);
    expect(video).toMatch(new RegExp(`poster="${v.asset.poster.src}"`));
    expect(m).toMatch(/aria-label="Play Make a Wish"/);
    expect(m).toMatch(/aria-pressed="true"[^>]*>Sound on</); // sound control (the clip's own soundtrack, only after a tap)
  });
  it("discloses that the video is an AI-generated animation (Leonardo.Ai Terms 5.2(j)), as do the homepage and creator intros", () => {
    expect(m).toMatch(/<p class="vcard-ai-note">AI-generated animation<\/p>/);
    expect(readFileSync("src/components/landing/VideoCollection.tsx", "utf8")).toMatch(/Each AI-generated animation plays its own music/);
    expect(readFileSync("src/components/create/CreateWizard.tsx", "utf8")).toMatch(/AI-generated animations, each with its own music/);
  });

  it("keeps the message in the document, hidden until the reveal, with a Read message action and a no-JavaScript fallback", () => {
    const section = m.match(/<section aria-label="Your greeting"[^>]*>/)![0];
    expect(section).toMatch(/aria-hidden="true"/);
    expect(section).toMatch(/inert/);
    expect(m).toMatch(/>Read message</);
    expect(m).toMatch(/<noscript>[\s\S]*Happy birthday!/);
    expect(text(m)).toMatch(/For Ava[\s\S]*Happy birthday![\s\S]*With love, Sam/);
  });

  it("the message is plain text (no HTML injection)", () => {
    const x = html(<VideoCardPlayer video={v} recipientName="<b>A</b>" senderName="S" message={'<img src=x onerror="alert(1)">'} />);
    expect(x).not.toMatch(/<img src=x/);
    expect(x).toMatch(/&lt;img src=x/);
  });

  it("CardPlayer routes video keys to the video player and scene keys to their scene", () => {
    expect(html(<CardPlayer card={{ templateKey: "make-a-wish", recipientName: "A", senderName: "B", message: "M", media: null }} />)).toMatch(/class="vcard /);
    expect(html(<CardPlayer card={{ templateKey: "snow-globe", recipientName: "A", senderName: "B", message: "M", media: null }} />)).not.toMatch(/vcard/);
  });

  it("only one video plays at a time", () => {
    const fake = () => { const el = { paused: false, pause: vi.fn(() => { el.paused = true; }) }; return el as unknown as HTMLMediaElement & { pause: ReturnType<typeof vi.fn> }; };
    const a = fake(), b = fake();
    claimPlayback(a);
    claimPlayback(b);
    expect(a.pause).toHaveBeenCalledOnce();
    expect(activeMedia()).toBe(b);
    releasePlayback(b);
    expect(activeMedia()).toBeNull();
  });

  it("respects reduced motion and never distorts the clip (letterboxed, not stretched or cropped)", () => {
    const css = readFileSync("src/app/globals.css", "utf8");
    expect(css).toMatch(/\.vcard-media, \.vcard-poster \{[^}]*object-fit: contain/);
    const rm = css.slice(css.indexOf("Standard video cards (components/cards/video"));
    expect(rm).toMatch(/@media \(prefers-reduced-motion: reduce\) \{\s*\.vcard-message, \.vcard-poster \{ transition: none; \}/);
  });
});

describe("personalise: music picker", () => {
  it("is hidden for video cards only", () => {
    const src = readFileSync("src/components/create/CreateWizard.tsx", "utf8");
    expect(src).toMatch(/\{isVideo\s*\? <p[^>]*>This video card plays its own soundtrack[\s\S]*?: <MusicField /);
  });
});

describe("delivery: caching of versioned media", () => {
  it("video card files get a long immutable cache, set after the general /art rule so it wins", () => {
    const cfg = readFileSync("next.config.ts", "utf8");
    const art = cfg.indexOf('source: "/art/:path*"');
    const video = cfg.indexOf('source: "/art/cards/video/:path*"');
    expect(art).toBeGreaterThan(-1);
    expect(video).toBeGreaterThan(art);
    expect(cfg.slice(video, video + 200)).toMatch(/max-age=31536000, immutable/);
    expect(cfg).toMatch(/media-src 'self' blob:/); // CSP: same-origin media only (unchanged)
  });
});
