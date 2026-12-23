// SP4: the sender's choice. Saved with the publish or schedule (never part of credits or the request fingerprint), changed later only by the
// signed-in owner, offered only while the switch is on, and never chosen for the sender. Deployment templates keep it off by default.
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";

const session = vi.hoisted(() => ({ user: null as null | { id: string; email: string; emailVerified: boolean } }));
vi.mock("@/modules/auth/session", () => ({ getRequestUser: async () => session.user, getSessionUser: async () => session.user }));

import { GET as sessionProbe } from "@/app/api/account/session/route";
import { POST as publish } from "@/app/api/cards/route";
import { GET as readOwn, PUT as saveOwn } from "@/app/api/cards/[slug]/share-preview/route";
import { GET as activity } from "@/app/api/wallet/activity/route";
import { SharePreviewPanel, type ShareCard } from "@/components/share/SharePreviewPanel";
import { suspendAccount } from "@/modules/account/suspension";
import { CHOOSE_FIRST, NO_CHOICE, previewArt, previewName, readChoice, toSharePreview, type ShareChoice } from "@/modules/share-preview/choice";
import { shareCopy } from "@/modules/share-preview/copy";
import { CONSENT_TEXT } from "@/modules/share-preview/schema";
import { getPublicSharePreview } from "@/modules/share-preview/service";
import { createScheduleSchema } from "@/modules/scheduling/schema";
import { createSchedule } from "@/modules/scheduling/service";
import { publishOwnedCard } from "@/modules/wallet/publish";
import { walletSummary } from "@/modules/wallet/wallet";

const ORIGIN = "http://localhost:3000";
const PERSONAL = { mode: "PERSONALISED", wish: "Wish I could be there.", consent: true } as const;
const card = { templateKey: "snow-globe", recipientName: "Sami", senderName: "Thilan", message: "Private words", musicTrackId: "none" } as const;
const users: string[] = [];
type U = { id: string; email: string; emailVerified: boolean };
async function user(): Promise<U> {
  const id = crypto.randomUUID();
  const email = `sp4.${id.slice(0, 8)}@sp4.example.test`;
  await db.user.create({ data: { id, name: "", email, emailVerified: true } });
  users.push(id);
  return { id, email, emailVerified: true };
}
const key = () => `sp4_${crypto.randomUUID()}`;
const req = (method: string, body?: unknown, headers: Record<string, string> = {}) =>
  new Request("http://t/api", { method, headers: { "content-type": "application/json", origin: ORIGIN, "x-forwarded-for": "1.1.1.1, 203.0.113.9", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const post = (body: unknown, k = key()) => publish(req("POST", body, { "idempotency-key": k }));
const ctx = (slug: string) => ({ params: Promise.resolve({ slug }) });
const row = (slug: string) => db.cardSharePreview.findFirst({ where: { card: { slug } } });

beforeEach(async () => { vi.stubEnv("MAWICA_SHARE_PREVIEWS", "1"); await db.rateLimit.deleteMany(); });
afterEach(async () => {
  vi.unstubAllEnvs();
  session.user = null;
  await db.scheduledDelivery.deleteMany({ where: { ownerId: { in: users } } });
  await db.card.deleteMany({ where: { ownerId: { in: users } } });
  await db.user.deleteMany({ where: { id: { in: users.splice(0) } } });
});

describe("publishing with a choice", () => {
  it("saves the choice with the card and spends exactly the usual credit", async () => {
    session.user = await user();
    const before = (await walletSummary(session.user)).sends.remaining;
    const r = await post({ ...card, sharePreview: PERSONAL });
    expect(r.status).toBe(201);
    const j = await r.json();
    expect(j.remaining).toBe(before - 1);
    expect(await row(j.slug)).toMatchObject({ mode: "PERSONALISED", wish: PERSONAL.wish });
    expect((await getPublicSharePreview(j.slug))?.copy.title).toContain("Thilan");
  });

  it("no choice sent: no row, so the link stays generic", async () => {
    session.user = await user();
    const j = await (await post(card)).json();
    expect(await row(j.slug)).toBeNull();
  });

  it("a retry with a different choice returns the same card, spends nothing more and keeps the latest choice", async () => {
    session.user = await user();
    const k = key();
    const first = await (await post({ ...card, sharePreview: PERSONAL }, k)).json();
    const again = await post({ ...card, sharePreview: { mode: "PRIVATE" } }, k);
    expect(again.status).toBe(200);
    const j = await again.json();
    expect([j.slug, j.remaining]).toEqual([first.slug, first.remaining]);
    expect(await row(j.slug)).toMatchObject({ mode: "PRIVATE", wish: null });
    expect(await db.card.count({ where: { ownerId: session.user.id } })).toBe(1);
  });

  it("a refused choice publishes nothing and spends nothing", async () => {
    session.user = await user();
    const before = (await walletSummary(session.user)).sends.remaining;
    for (const sharePreview of [{ mode: "PERSONALISED" }, { ...PERSONAL, wish: "call 0412 345 678" }, { mode: "OTHER" }]) {
      const r = await post({ ...card, sharePreview });
      expect(r.status).toBe(400);
      expect(Object.keys((await r.json()).errors)).toEqual(["sharePreview"]);
    }
    const noPhoto = await post({ ...card, sharePreview: { ...PERSONAL, includePhoto: true } }); // fails inside the transaction: rolls back
    expect(noPhoto.status).toBe(400);
    expect((await noPhoto.json()).errors.sharePreview).toBeTruthy();
    expect(await db.card.count({ where: { ownerId: session.user.id } })).toBe(0);
    expect((await walletSummary(session.user)).sends.remaining).toBe(before);
  });

  it("switched off: a choice from an old tab is ignored and the card still publishes", async () => {
    vi.stubEnv("MAWICA_SHARE_PREVIEWS", "0");
    session.user = await user();
    const r = await post({ ...card, sharePreview: PERSONAL });
    expect(r.status).toBe(201);
    expect(await row((await r.json()).slug)).toBeNull();
  });

  it("scheduling saves it too, a retry updates it, and nothing shows before delivery", async () => {
    const u = await user();
    const k = key();
    const input = { ...card, saveRecipient: false, channel: "LINK", schedule: { localDate: new Date(Date.now() + 5 * 86_400_000).toISOString().slice(0, 10), localTime: "09:00", timeZone: "UTC" } };
    await createSchedule(createScheduleSchema.parse({ ...input, sharePreview: PERSONAL }), u, { idempotencyKey: k });
    const c = await db.card.findFirstOrThrow({ where: { ownerId: u.id }, select: { slug: true } });
    expect(await row(c.slug)).toMatchObject({ mode: "PERSONALISED" });
    expect(await getPublicSharePreview(c.slug)).toBeNull();
    const again = await createSchedule(createScheduleSchema.parse({ ...input, sharePreview: { mode: "SURPRISE" } }), u, { idempotencyKey: k });
    expect(again.replay).toBe(true);
    expect(await row(c.slug)).toMatchObject({ mode: "SURPRISE", showSender: false, wish: null });
  });
});

describe("changing a card that is already shared", () => {
  it("only its signed-in owner can read or change it, and only from our own pages", async () => {
    const owner = await user();
    const { slug } = await publishOwnedCard(card, owner, { idempotencyKey: key() });
    expect((await readOwn(req("GET"), ctx(slug))).status).toBe(401);
    session.user = await user();
    expect((await readOwn(req("GET"), ctx(slug))).status).toBe(404);
    expect((await saveOwn(req("PUT", PERSONAL), ctx(slug))).status).toBe(404);
    session.user = owner;
    expect((await saveOwn(req("PUT", PERSONAL, { origin: "https://evil.example" }), ctx(slug))).status).toBe(403);
    expect((await saveOwn(req("PUT", { mode: "PERSONALISED" }), ctx(slug))).status).toBe(400);
    expect(await row(slug)).toBeNull();

    const own = await (await readOwn(req("GET"), ctx(slug))).json();
    expect(own).toEqual({ card: { templateKey: "snow-globe", recipientName: "Sami", senderName: "Thilan", photoSrc: null }, choice: null }); // no message, no ids
    expect((await saveOwn(req("PUT", PERSONAL), ctx(slug))).status).toBe(200);
    expect((await (await readOwn(req("GET"), ctx(slug))).json()).choice).toMatchObject({ mode: "PERSONALISED", wish: PERSONAL.wish });
  });

  it("ownerless cards cannot be opted in, and the routes do not exist while switched off", async () => {
    session.user = await user();
    const { slug } = await publishOwnedCard(card, session.user, { idempotencyKey: key() });
    await db.card.update({ where: { slug }, data: { ownerId: null } });
    expect((await saveOwn(req("PUT", PERSONAL), ctx(slug))).status).toBe(404);
    await db.card.update({ where: { slug }, data: { ownerId: session.user.id } });
    vi.stubEnv("MAWICA_SHARE_PREVIEWS", "0");
    expect((await readOwn(req("GET"), ctx(slug))).status).toBe(404);
    expect((await saveOwn(req("PUT", PERSONAL), ctx(slug))).status).toBe(404);
  });

  it("a suspended account can hide a preview but not publish new text through one", async () => {
    session.user = await user();
    const { slug } = await publishOwnedCard(card, session.user, { idempotencyKey: key() });
    await suspendAccount({ userId: session.user.id, reason: "test", operator: "test", now: new Date() });
    expect((await saveOwn(req("PUT", PERSONAL), ctx(slug))).status).toBe(403);
    expect((await saveOwn(req("PUT", { mode: "PRIVATE" }), ctx(slug))).status).toBe(200);
  });
});

describe("offering the choice", () => {
  it("the create page and wallet are told only while it is on", async () => {
    session.user = await user();
    expect(await (await sessionProbe(req("GET"))).json()).toEqual({ signedIn: false, sharePreviews: true });
    expect((await (await activity(new Request("http://t/api/wallet/activity"))).json()).sharePreviews).toBe(true);
    vi.stubEnv("MAWICA_SHARE_PREVIEWS", "");
    expect(await (await sessionProbe(req("GET"))).json()).toEqual({ signedIn: false });
    expect(await (await activity(new Request("http://t/api/wallet/activity"))).json()).not.toHaveProperty("sharePreviews");
  });

  const show = (c: Partial<ShareChoice>, o: Partial<ShareCard> = {}) => renderToStaticMarkup(<SharePreviewPanel card={{ templateKey: "snow-globe", recipientName: "Sami", senderName: "Thilan", photoSrc: null, ...o }} value={{ ...NO_CHOICE, ...c }} onChange={() => {}} />);

  const figure = (m: string) => m.slice(m.indexOf("<figure"), m.indexOf("</figure>")); // the link preview only, not the form around it

  it("nothing is chosen to begin with, and what choosing means is on screen", () => {
    expect(toSharePreview(NO_CHOICE, false)).toEqual({ ok: false, error: CHOOSE_FIRST });
    const m = show({});
    expect(m).not.toMatch(/checked=""/);
    expect(m).toContain(CONSENT_TEXT);
  });

  it("each mode shows only what the link would show", () => {
    const personal = show({ mode: "PERSONALISED", wish: "See you soon" });
    for (const t of ["Merry Christmas", "Sami!", "A Christmas card from Thilan", "See you soon"]) expect(personal).toContain(t);
    for (const mode of ["SURPRISE", "PRIVATE"] as const) expect(figure(show({ mode, wish: "See you soon" }))).not.toMatch(/Sami|Thilan|See you soon|Merry Christmas/);
    expect(figure(show({ mode: "SURPRISE", showSender: true }))).toContain("Thilan");
    expect(show({ mode: "PERSONALISED", includePhoto: true }, { photoSrc: "/api/media/x" })).toContain("/api/media/x");
  });

  it("sends only what the chosen mode may use, and restores a draft safely", () => {
    const all: ShareChoice = { mode: "PRIVATE", showSender: true, wish: "hello", includePhoto: true };
    expect(toSharePreview(all, true)).toEqual({ ok: true, value: { mode: "PRIVATE" } });
    expect(JSON.stringify(toSharePreview({ ...all, mode: "SURPRISE" }, true))).not.toContain("hello");
    expect(toSharePreview({ ...all, mode: "PERSONALISED" }, false)).toMatchObject({ value: { includePhoto: false } });
    for (const v of [null, "x", {}, { mode: "ALL" }]) expect(readChoice(v)).toEqual(NO_CHOICE);
    expect(readChoice(JSON.parse(JSON.stringify(all)))).toEqual(all);
  });

  it("the drawn preview uses the server's artwork, and leaves names off video cards", () => {
    const video = previewArt("PERSONALISED", "make-a-wish", shareCopy({ mode: "PERSONALISED", templateKey: "make-a-wish", recipientName: "Sami", senderName: "Thilan", showSender: true, wish: null }));
    expect(video.plate).toBeNull();
    expect([previewName("Sami 🎄"), previewName("සමි"), previewName("小明"), previewName("🎄")]).toEqual(["Sami", "සමි", null, null]);
  });
});

describe("deployment", () => {
  it("both templates leave it out unless it is exactly on, and prod.sh carries it forward", () => {
    for (const f of ["infra/production/app.json", "infra/staging/app.json"]) {
      const s = readFileSync(f, "utf8");
      expect(JSON.parse(s).parameters.sharePreviews).toMatchObject({ defaultValue: "0", allowedValues: ["0", "1"] });
      expect(s).toContain("if(equals(parameters('sharePreviews'), '1'), createArray(createObject('name', 'MAWICA_SHARE_PREVIEWS', 'value', '1')), createArray())");
    }
    const sh = readFileSync("infra/production/prod.sh", "utf8");
    expect(sh).toContain("sp: properties.template.containers[0].env[?name=='MAWICA_SHARE_PREVIEWS'].value | [0]");
    expect(sh).toContain('sharePreviews="$share"');
  });

  it("staging: request, then live, then off", () => {
    const run = (request: object, env: object) => {
      const r = spawnSync("python3", ["-I", "infra/staging/web_params.py"], { encoding: "utf8", input: JSON.stringify({ envId: "/subscriptions/x/managedEnvironments/cae-mawica-stg", azureDefaultUrl: "https://ca-mawica-stg.example.azurecontainerapps.io", live: { exists: true, customDomains: [], env }, request, secrets: [] }) });
      return r.status === 0 ? JSON.parse(r.stdout).sharePreviews : r.stderr.trim();
    };
    expect(run({}, {})).toBe("0");
    expect(run({}, { MAWICA_SHARE_PREVIEWS: "1" })).toBe("1");
    expect(run({ SHARE_PREVIEWS: "0" }, { MAWICA_SHARE_PREVIEWS: "1" })).toBe("0");
    expect(run({ SHARE_PREVIEWS: "yes" }, {})).toContain("STOP");
  });
});

describe("policies", () => {
  it("describe link previews only while they are offered", async () => {
    vi.doMock("next/server", async (orig) => ({ ...(await orig<typeof import("next/server")>()), connection: async () => {} }));
    const { SharePreviewWording } = await import("@/components/legal/SharePreviewText");
    const say = async () => renderToStaticMarkup(await SharePreviewWording({ on: "ON", off: "OFF" }));
    expect(await say()).toBe("ON");
    vi.stubEnv("MAWICA_SHARE_PREVIEWS", "0");
    expect(await say()).toBe("OFF");
    vi.doUnmock("next/server");
    for (const p of ["privacy", "terms"]) {
      const src = readFileSync(`src/app/(site)/${p}/page.tsx`, "utf8");
      expect(src).toMatch(/<SharePreviewText on=/);
      expect(src).toMatch(/may keep/);
    }
  });
});
