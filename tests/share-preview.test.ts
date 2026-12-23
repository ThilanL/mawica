// SP2: personalised sharing previews. Copy rules (pure), settings and consent, what a link reveals in each card state, account deletion,
// the off switch and the crawler rules. Text and database only; no messaging platform is contacted.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { removePersonalData } from "@/modules/account/deletion";
import { createCard, removeCard } from "@/modules/cards/service";
import { postgresMediaStore } from "@/modules/media/store";
import { GENERIC_COPY, OCCASION_COPY, SHARE_OCCASIONS, hasContactDetails, occasionFor, shareCopy, type ShareCopyInput } from "@/modules/share-preview/copy";
import { sharePreviewsEnabled } from "@/modules/share-preview/flags";
import { cardMetadata } from "@/modules/share-preview/metadata";
import { sharePreviewSchema, WISH_MAX } from "@/modules/share-preview/schema";
import { getPublicSharePreview, saveOwnSharePreview } from "@/modules/share-preview/service";
import { cancelSchedule, createSchedule } from "@/modules/scheduling/service";
import { RENDERABLE_TEMPLATE_KEYS } from "@/modules/templates/registry";
import robots, { PREVIEW_CRAWLERS } from "@/app/robots";
import nextConfig from "../next.config";

vi.mock("next/server", async (orig) => ({ ...(await orig<typeof import("next/server")>()), connection: async () => {} }));

const base: ShareCopyInput = { mode: "PERSONALISED", templateKey: "snow-globe", recipientName: "Sami", senderName: "Thilan", showSender: true, wish: null };
const SECRET = "This private message must never leave the card";
const IMAGES = [{ url: new URL("http://localhost:3000/generic.png") }];
const personalised = (o: Record<string, unknown> = {}) => sharePreviewSchema.parse({ mode: "PERSONALISED", consent: true, ...o });

const users: string[] = [];
async function owner() {
  const id = crypto.randomUUID();
  await db.user.create({ data: { id, name: "", email: `sp2.${id.slice(0, 8)}@sp2.example.test`, emailVerified: true } });
  users.push(id);
  return id;
}
async function card(ownerId: string | null, o: { templateKey?: string; recipientName?: string } = {}) {
  const { slug } = await createCard({ templateKey: (o.templateKey ?? "snow-globe") as never, recipientName: o.recipientName ?? "Sami", senderName: "Thilan", message: SECRET, musicTrackId: "none" as never, website: "" });
  await db.card.update({ where: { slug }, data: { ownerId } });
  return slug;
}
/** A real scheduled card (the database refuses a SCHEDULED or CANCELLED card without its schedule). */
async function scheduled(ownerId: string) {
  const u = { id: ownerId, email: (await db.user.findUniqueOrThrow({ where: { id: ownerId } })).email, emailVerified: true };
  const day = new Date(Date.now() + 5 * 86_400_000).toISOString().slice(0, 10);
  const r = await createSchedule({ templateKey: "snow-globe", recipientName: "Sami", senderName: "Thilan", message: SECRET, musicTrackId: "none", saveRecipient: false, channel: "LINK", schedule: { localDate: day, localTime: "09:00", timeZone: "UTC" } } as never, u, { idempotencyKey: `sp2_${crypto.randomUUID()}` });
  const row = await db.scheduledDelivery.findUniqueOrThrow({ where: { id: r.schedule.id }, select: { card: { select: { slug: true } } } });
  return { u, id: r.schedule.id, slug: row.card.slug };
}
const meta = async (slug: string) => JSON.stringify(await cardMetadata(slug, IMAGES as never));

beforeEach(() => vi.stubEnv("MAWICA_SHARE_PREVIEWS", "1"));
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await db.scheduledDelivery.deleteMany({ where: { ownerId: { in: users } } });
  await db.card.deleteMany({ where: { OR: [{ ownerId: { in: users } }, { message: SECRET }] } });
  await db.user.deleteMany({ where: { id: { in: users.splice(0) } } });
});

describe("copy", () => {
  it("Christmas, birthday and new-year scene cards use the approved wording", () => {
    expect(shareCopy(base)).toEqual({ title: "A Christmas card from Thilan ❤️", description: "Open your card for a little Christmas magic.", imageAlt: "Merry Christmas, Sami!", imageGreeting: { greeting: "Merry Christmas", name: "Sami" } });
    expect(shareCopy({ ...base, templateKey: "new-year-2027" }).imageAlt).toBe("Happy New Year, Sami!");
    expect(shareCopy({ ...base, wish: "Wish I could be there." }).description).toBe("Wish I could be there.");
  });

  it("video cards carry the name in the title and never on the artwork (content credentials, decision A)", () => {
    expect(shareCopy({ ...base, templateKey: "birthday-surprise", recipientName: "Sarah" })).toMatchObject({ title: "Sarah, a birthday surprise from Thilan 🎂", imageGreeting: null });
  });

  it("every template has an occasion, and only the Lumi cards are 'any'", () => {
    const any = RENDERABLE_TEMPLATE_KEYS.filter((k) => occasionFor(k) === "any");
    expect(any).toEqual(["lumis-wish", "lumis-wish-cinema"]);
    expect(occasionFor("mum-my-first-love")).toBe("birthday");
    expect(occasionFor("christmas-love-story")).toBe("christmas");
  });

  it("defaults never invent a relationship or a feeling; personal lines are only suggestions", () => {
    for (const o of SHARE_OCCASIONS) {
      const { greeting, title, description, surprise } = OCCASION_COPY[o];
      expect([greeting, title, description, surprise].join(" "), o).not.toMatch(/\b(son|daughter|mum|dad|wife|husband|love|hug|proud|miss|wish I|my)\b/i);
    }
  });

  it("surprise hides the recipient, the occasion artwork and the wish; the sender only when chosen", () => {
    const hidden = shareCopy({ ...base, mode: "SURPRISE", showSender: false, wish: "leak" });
    expect(JSON.stringify(hidden)).not.toMatch(/Sami|Thilan|leak/);
    expect(hidden.imageGreeting).toBeNull();
    expect(shareCopy({ ...base, mode: "SURPRISE" }).title).toBe("A Christmas surprise from Thilan 🎁");
  });

  it("private is word for word the generic preview", () => {
    expect(shareCopy({ ...base, mode: "PRIVATE", wish: "leak" })).toEqual({ ...GENERIC_COPY, imageGreeting: null });
  });

  it("a name that is empty or holds contact details falls back to the generic preview", () => {
    for (const bad of ["", "  ", "me@example.com", "0412 345 678", "+94 (77) 123-4567", "www.example.com", "shop.link"]) {
      expect(shareCopy({ ...base, recipientName: bad }).title, bad).toBe(GENERIC_COPY.title);
      expect(shareCopy({ ...base, senderName: bad }).title, bad).toBe(GENERIC_COPY.title);
      expect(shareCopy({ ...base, mode: "SURPRISE", senderName: bad }).title, bad).toBe("A Christmas surprise is waiting for you 🎁");
    }
  });

  it("ordinary names and years are not mistaken for contact details", () => {
    for (const ok of ["Sami", "Dr. Silva", "J.R. O'Neil", "ශ්‍රීමති පෙරේරා", "محمد", "Zoë 🎄", "Class of 2027", "Mum & Dad", "St. Ives"]) expect(hasContactDetails(ok), ok).toBe(false);
  });
});

describe("settings", () => {
  it("nothing personal is accepted without explicit consent", () => {
    expect(sharePreviewSchema.safeParse({ mode: "PERSONALISED" }).success).toBe(false);
    expect(sharePreviewSchema.safeParse({ mode: "PERSONALISED", consent: false }).success).toBe(false);
    expect(sharePreviewSchema.safeParse({ mode: "SURPRISE", showSender: true }).success).toBe(false);
    expect(sharePreviewSchema.safeParse({ mode: "SURPRISE" }).success).toBe(true);
    expect(sharePreviewSchema.safeParse({ mode: "PRIVATE" }).success).toBe(true);
    expect(sharePreviewSchema.safeParse({ mode: "PRIVATE", wish: "x" }).success).toBe(false);
    expect(sharePreviewSchema.safeParse({}).success).toBe(false); // no default mode
  });

  it("the wish is short, free of links and contact details, and keeps Sinhala joiners and emoji", () => {
    expect(personalised({ wish: "x".repeat(WISH_MAX) })).toMatchObject({ wish: "x".repeat(WISH_MAX) });
    for (const bad of ["x".repeat(WISH_MAX + 1), "see https://evil.example", "mail me a@b.co", "call 0412 345 678"]) expect(sharePreviewSchema.safeParse({ mode: "PERSONALISED", consent: true, wish: bad }).success, bad).toBe(false);
    expect(personalised({ wish: "  ශ්‍රී \u202Eලංකා\n👨‍👩‍👧  " })).toMatchObject({ wish: "ශ්‍රී ලංකා 👨‍👩‍👧" });
    expect(personalised({ wish: "   " })).toMatchObject({ wish: null });
  });

  it("only the owner can save; other people, ownerless and ended cards all look like 'not found'", async () => {
    const [a, b] = [await owner(), await owner()];
    const mine = await card(a);
    expect(await saveOwnSharePreview(a, mine, personalised())).toEqual({ version: 1 });
    await expect(saveOwnSharePreview(b, mine, personalised())).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(saveOwnSharePreview(a, await card(null), personalised())).rejects.toMatchObject({ code: "NOT_FOUND" });
    const s = await scheduled(a);
    expect(await saveOwnSharePreview(a, s.slug, personalised())).toEqual({ version: 1 }); // chosen before delivery
    await cancelSchedule(s.u, s.id);
    await expect(saveOwnSharePreview(a, s.slug, personalised())).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("the version rises only on a real change; withdrawing removes the wish and the consent", async () => {
    const o = await owner(), slug = await card(o);
    expect((await saveOwnSharePreview(o, slug, personalised({ wish: "Hello" }))).version).toBe(1);
    expect((await saveOwnSharePreview(o, slug, personalised({ wish: "Hello" }))).version).toBe(1);
    expect((await saveOwnSharePreview(o, slug, personalised({ wish: "Hi" }))).version).toBe(2);
    expect((await saveOwnSharePreview(o, slug, { mode: "PRIVATE" })).version).toBe(3);
    expect(await db.cardSharePreview.findFirstOrThrow({ where: { card: { slug } } })).toMatchObject({ mode: "PRIVATE", showSender: false, wish: null, consentAt: null, consentVersion: null });
  });

  it("the photo needs a photo", async () => {
    const o = await owner();
    await expect(saveOwnSharePreview(o, await card(o), personalised({ includePhoto: true }))).rejects.toMatchObject({ code: "NO_PHOTO" });
  });

  it("the database itself refuses personal settings without consent, or in the wrong mode", async () => {
    const id = (await db.card.findUniqueOrThrow({ where: { slug: await card(await owner()) }, select: { id: true } })).id;
    await expect(db.cardSharePreview.create({ data: { cardId: id, mode: "PERSONALISED", showSender: true } })).rejects.toThrow();
    await expect(db.cardSharePreview.create({ data: { cardId: id, mode: "PRIVATE", wish: "x" } })).rejects.toThrow();
    await expect(db.cardSharePreview.create({ data: { cardId: id, mode: "SURPRISE", includePhoto: true } })).rejects.toThrow();
  });
});

describe("what a link reveals", () => {
  it("a card without settings keeps the generic preview, now with og:url", async () => {
    const m = await cardMetadata(await card(await owner()), IMAGES as never);
    expect(m.openGraph).toMatchObject({ title: GENERIC_COPY.title, description: GENERIC_COPY.description, siteName: "mawica.", images: IMAGES });
    expect(m.openGraph!.url).toMatch(/^\/c\/[a-z0-9]{12}$/);
    expect(m.twitter).toMatchObject({ card: "summary_large_image", title: GENERIC_COPY.title, images: IMAGES });
    expect(JSON.stringify(m)).not.toMatch(/Sami|Thilan|private message/);
  });

  it("an opted-in card shows its names and wish, never the message, ids or a page title with names", async () => {
    const o = await owner(), slug = await card(o);
    await saveOwnSharePreview(o, slug, personalised({ wish: "Big hug" }));
    const m = await cardMetadata(slug, IMAGES as never), text = JSON.stringify(m);
    expect(m.openGraph).toMatchObject({ title: "A Christmas card from Thilan ❤️", description: "Big hug" });
    expect(m.title).toBeUndefined();
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain(o);
    expect(text).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/);
    expect(JSON.stringify(await getPublicSharePreview(slug))).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/);
  });

  it("removed, scheduled, cancelled, unknown and malformed links reveal nothing", async () => {
    const o = await owner(), slug = await card(o);
    await saveOwnSharePreview(o, slug, personalised());
    await removeCard(slug, "test");
    const waiting = await scheduled(o), cancelled = await scheduled(o);
    for (const x of [waiting, cancelled]) await saveOwnSharePreview(o, x.slug, personalised());
    await cancelSchedule(cancelled.u, cancelled.id);
    for (const s of [slug, waiting.slug, cancelled.slug, "zzzzzzzzzzzz", "../../etc", "x' OR 1=1"]) {
      expect(await getPublicSharePreview(s), s).toBeNull();
      expect(await meta(s), s).not.toMatch(/Sami|Thilan/);
    }
  });

  it("the switch: anything but '1' is off, and off means generic without a lookup", async () => {
    const o = await owner(), slug = await card(o);
    await saveOwnSharePreview(o, slug, personalised());
    for (const v of [undefined, "", "0", "true", "on", " 1"]) expect(sharePreviewsEnabled({ MAWICA_SHARE_PREVIEWS: v }), String(v)).toBe(false);
    vi.stubEnv("MAWICA_SHARE_PREVIEWS", "0");
    const spy = vi.spyOn(db.cardSharePreview, "findFirst");
    expect(await meta(slug)).not.toMatch(/Sami|Thilan/);
    expect(spy).not.toHaveBeenCalled();
  });

  it("the restore lock hides names even when the switch is on", async () => {
    const o = await owner(), slug = await card(o);
    await saveOwnSharePreview(o, slug, personalised());
    vi.stubEnv("MAWICA_RESTORE_LOCK", "1");
    expect(await meta(slug)).not.toMatch(/Sami|Thilan/);
  });

  it("a failed lookup gives the generic preview and logs nothing personal", async () => {
    const o = await owner(), slug = await card(o);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(db.cardSharePreview, "findFirst").mockRejectedValue(new Error(`boom ${slug}`));
    expect(await meta(slug)).toContain(GENERIC_COPY.title);
    expect(JSON.stringify(log.mock.calls)).not.toContain(slug);
  });

  it("deleting the account erases the settings", async () => {
    const o = await owner(), slug = await card(o);
    await saveOwnSharePreview(o, slug, personalised({ wish: "Erase me" }));
    await db.$transaction((tx) => removePersonalData(tx, o, new Date(), postgresMediaStore));
    expect(await db.cardSharePreview.count({ where: { card: { slug } } })).toBe(0);
    expect(await getPublicSharePreview(slug)).toBeNull();
    await db.card.delete({ where: { slug } });
  });
});

describe("crawlers", () => {
  it("beta and staging stay closed to everyone; preview crawlers may read card pages there only while previews are on", async () => {
    const closed = { userAgent: "*", disallow: "/" };
    for (const [k, v] of [["MAWICA_RELEASE", "beta"], ["MAWICA_DEPLOY_ENV", "staging"]]) {
      vi.stubEnv("MAWICA_SHARE_PREVIEWS", "1");
      vi.stubEnv(k, v);
      expect(await robots()).toEqual({ rules: [closed, { userAgent: PREVIEW_CRAWLERS, allow: ["/c/", "/opengraph-image"], disallow: "/" }] });
      vi.stubEnv("MAWICA_SHARE_PREVIEWS", "0");
      expect(await robots()).toEqual({ rules: [closed] });
    }
  });

  it("next.config keeps Next's own bot list and adds the preview fetchers it lacks", () => {
    const re = nextConfig.htmlLimitedBots as RegExp;
    for (const ua of ["WhatsApp/2.22.20.72 A", "facebookexternalhit/1.1", "Twitterbot/1.0", "LinkedInBot/1.0", "Slackbot-LinkExpanding 1.0", "TelegramBot (like TwitterBot)", "Viber/13", "Discordbot/2.0", "Bingbot/2.0", "SomeNewBot/1.0", "AcmeLinkPreview/2"]) expect(re.test(ua), ua).toBe(true);
    expect(re.test("Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 Version/26.0 Mobile/15E148 Safari/604.1")).toBe(false);
  });
});
