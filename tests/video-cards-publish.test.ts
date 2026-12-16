/**
 * Standard video cards through the real publish and schedule paths (database): they follow the existing STANDARD rules exactly.
 * One regular credit per send, no premium credit or Premium Pass touched, Free allowance and suspension still enforced, held cards
 * refused by the server, no separate background music, and the shared link resolves.
 */
import { afterAll, describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { getPublishedCard } from "@/modules/cards/service";
import { publishOwnedCard } from "@/modules/wallet/publish";
import { InsufficientCreditsError } from "@/modules/wallet/engine";
import { walletSummary } from "@/modules/wallet/wallet";
import { AccountSuspendedError } from "@/modules/account/suspension";
import { TemplateUnavailableError } from "@/modules/templates/availability";
import { createSchedule, ScheduleValidationError } from "@/modules/scheduling/service";
import { isAnyTemplateKey, templateTier } from "@/modules/templates/registry";
import { MUSIC_NONE, resolveEffectiveMusic } from "@/modules/music/catalogue";

const users: string[] = [];
async function mkUser() {
  const id = crypto.randomUUID();
  const u = { id, email: `${id}@videocards.example.test`, emailVerified: true };
  await db.user.create({ data: { id, name: "", email: u.email, emailVerified: true } });
  users.push(id);
  return u;
}
const key = (s: string) => `${s}-${crypto.randomUUID().slice(0, 8)}`.padEnd(16, "-");
const card = (templateKey: string, over: Record<string, unknown> = {}) =>
  ({ templateKey, recipientName: "VideoCardTest", senderName: "Sam", message: "Happy birthday!", musicTrackId: MUSIC_NONE, ...over }) as Parameters<typeof publishOwnedCard>[0];

afterAll(async () => {
  const accs = (await db.creditAccount.findMany({ where: { userId: { in: users } }, select: { id: true } })).map((a) => a.id);
  await db.scheduledDelivery.deleteMany({ where: { ownerId: { in: users } } });
  await db.card.deleteMany({ where: { OR: [{ ownerId: { in: users } }, { recipientName: "VideoCardTest" }] } });
  await db.accountSuspension.deleteMany({ where: { userId: { in: users } } });
  await db.$transaction(async (tx) => {
    await tx.$executeRaw`SET LOCAL mawica.ledger_purge = 'on'`;
    await tx.$executeRaw`DELETE FROM "LedgerEntry" WHERE "accountId" = ANY(${accs}::uuid[])`;
    await tx.$executeRaw`DELETE FROM "CreditReservation" WHERE "accountId" = ANY(${accs}::uuid[])`;
    await tx.$executeRaw`DELETE FROM "CreditGrant" WHERE "accountId" = ANY(${accs}::uuid[])`;
    await tx.$executeRaw`DELETE FROM "CreditAccount" WHERE id = ANY(${accs}::uuid[])`;
  });
  await db.user.deleteMany({ where: { id: { in: users } } });
  await db.$disconnect();
});

describe("publishing a standard video card", () => {
  it("spends exactly one regular credit, stores tier STANDARD, and leaves premium credits and passes untouched", async () => {
    const u = await mkUser();
    const before = await walletSummary(u);
    const out = await publishOwnedCard(card("make-a-wish"), u, { idempotencyKey: key("vc-pub") });
    const after = await walletSummary(u);
    expect(after.sends.remaining).toBe(before.sends.remaining - 1);
    expect(after.premium).toEqual(before.premium); // welcome premium credit, period credit and Premium Passes all unchanged
    const row = await db.card.findUnique({ where: { slug: out.slug } });
    expect(row).toMatchObject({ templateKey: "make-a-wish", tier: "STANDARD", musicTrackId: MUSIC_NONE });
    const res = await db.creditReservation.findFirst({ where: { cardId: row!.id } });
    expect(res?.premium).toBe(false);
    expect(out.premiumRemaining).toBe(before.premium.remaining);
  });

  it("replays the same request idempotently (no second card, no second credit)", async () => {
    const u = await mkUser();
    const k = key("vc-idem");
    const a = await publishOwnedCard(card("panda-party"), u, { idempotencyKey: k });
    const b = await publishOwnedCard(card("panda-party"), u, { idempotencyKey: k });
    expect(b).toMatchObject({ slug: a.slug, replay: true });
    expect(await db.card.count({ where: { ownerId: u.id } })).toBe(1);
  });

  it("stores no separate background music even if a client sends a track", async () => {
    const u = await mkUser();
    const out = await publishOwnedCard(card("christmas-tree-sparkle", { musicTrackId: "snowlight-on-the-sleigh-path" }), u, { idempotencyKey: key("vc-mus") });
    const row = await getPublishedCard(out.slug);
    expect(row?.musicTrackId).toBe(MUSIC_NONE);
    expect(resolveEffectiveMusic(row!.musicTrackId, row!.templateKey).track).toBeNull();
  });

  it("the shared link resolves to the published video card with the personal message intact", async () => {
    const u = await mkUser();
    const out = await publishOwnedCard(card("a-mothers-love", { message: "Love you, Mum.\n\nSee you Sunday." }), u, { idempotencyKey: key("vc-link") });
    const pub = await getPublishedCard(out.slug);
    expect(pub && isAnyTemplateKey(pub.templateKey)).toBe(true);
    expect(pub).toMatchObject({ templateKey: "a-mothers-love", recipientName: "VideoCardTest", senderName: "Sam", message: "Love you, Mum.\n\nSee you Sunday." });
    expect((await db.card.findUnique({ where: { slug: out.slug }, select: { status: true } }))?.status).toBe("PUBLISHED"); // the link lookup only returns published cards
  });

  it("refuses held cards on the server and spends nothing", async () => {
    const u = await mkUser();
    const before = await walletSummary(u);
    for (const k of ["birthday-superhero", "birthday-grand-prix"]) {
      await expect(publishOwnedCard(card(k), u, { idempotencyKey: key("vc-held") })).rejects.toBeInstanceOf(TemplateUnavailableError);
    }
    expect((await walletSummary(u)).sends.remaining).toBe(before.sends.remaining);
    expect(await db.card.count({ where: { ownerId: u.id } })).toBe(0);
  });

  it("refuses a year-specific card after its season", async () => {
    const u = await mkUser();
    await expect(publishOwnedCard(card("midnight-magic"), u, { idempotencyKey: key("vc-season"), now: new Date("2027-02-02T00:00:00Z") })).rejects.toBeInstanceOf(TemplateUnavailableError);
  });

  it("the Free monthly allowance still applies (10 cards), exactly as for the existing standard cards", async () => {
    const u = await mkUser();
    const { sends } = await walletSummary(u);
    expect(sends.limit).toBe(10);
    for (let i = 0; i < sends.remaining; i++) await publishOwnedCard(card("you-did-it"), u, { idempotencyKey: key(`vc-q${i}`) });
    await expect(publishOwnedCard(card("you-did-it"), u, { idempotencyKey: key("vc-q-over") })).rejects.toBeInstanceOf(InsufficientCreditsError);
    await expect(publishOwnedCard(card("snow-globe"), u, { idempotencyKey: key("vc-q-scene") })).rejects.toBeInstanceOf(InsufficientCreditsError);
  });

  it("a suspended account cannot publish a video card", async () => {
    const u = await mkUser();
    await db.accountSuspension.create({ data: { userId: u.id, suspendedAt: new Date(), reason: "test", suspendedBy: "vitest" } });
    await expect(publishOwnedCard(card("make-a-wish"), u, { idempotencyKey: key("vc-susp") })).rejects.toBeInstanceOf(AccountSuspendedError);
  });

  it("existing premium cards keep their protection (premium credit required)", async () => {
    const u = await mkUser();
    expect(templateTier("lumis-wish")).toBe("PREMIUM");
    await publishOwnedCard(card("lumis-wish"), u, { idempotencyKey: key("vc-prem1") }); // the one welcome premium credit
    await expect(publishOwnedCard(card("lumis-wish"), u, { idempotencyKey: key("vc-prem2") })).rejects.toMatchObject({ unit: "PREMIUM" });
    // ...while a video card still publishes with a regular credit only.
    await expect(publishOwnedCard(card("unicorn-dreamland"), u, { idempotencyKey: key("vc-prem3") })).resolves.toMatchObject({ replay: false });
  });
});

describe("scheduling a video card", () => {
  it("refuses held cards with the same rule as publishing", async () => {
    const u = await mkUser();
    await expect(createSchedule({
      templateKey: "birthday-superhero", recipientName: "VideoCardTest", senderName: "Sam", message: "Hi", musicTrackId: MUSIC_NONE,
      saveRecipient: false, channel: "LINK", schedule: { localDate: "2027-03-01", localTime: "09:00", timeZone: "Australia/Sydney" },
    } as Parameters<typeof createSchedule>[0], u, { idempotencyKey: key("vc-sch") })).rejects.toMatchObject({ code: "TEMPLATE_UNAVAILABLE" });
    expect(ScheduleValidationError).toBeTypeOf("function");
  });
});
