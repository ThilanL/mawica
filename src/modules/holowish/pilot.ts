import "server-only";
import { createHash } from "node:crypto";
import { Prisma } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { assertNotSuspended } from "@/modules/account/suspension";
import { newSlug } from "@/modules/cards/slug";
import { MUSIC_NONE } from "@/modules/music/catalogue";
import { MediaError } from "@/modules/media/validate";
import { HOLOWISH_OFFERED_KEYS, isOfferedHoloWishKey, templateTier } from "@/modules/templates/registry";
import { attachHoloMedia } from "./attach";
import { HoloError } from "./errors";
import { holowishPilotAllowed } from "./flags";
import { accountRef, spendComplimentary } from "@/modules/wallet/engine";
import { isPilotAccount, type PilotUser } from "./pilot-config";

/**
 * HoloWish private production pilot entitlement (HW8-C pilot, TEMPORARY). Isolated on purpose: a pilot card is paid for by nothing. This
 * module never reads or writes a wallet, credit, pass, reservation, ledger entry, order or payment; its only record is HoloPilotUse
 * (append-only) plus the audit log. The commercial entitlement (an AUD 2.99 Premium pass or an eligible paid membership credit) is
 * unchanged and stays the only way to publish HoloWish outside the pilot.
 * One exception: if the pilot account also has a complimentary monthly allowance that covers HoloWish (wallet/complimentary.ts), a pilot card
 * uses one of those credits too, so the monthly total covers every card. The pilot limits below apply either way, and once that allowance is
 * used up the pilot works exactly as without it.
 */
export const PILOT_LIMITS = Object.freeze({ cardsTotal: 20, cardsPerDay: 5, uploadsTotal: 40 });

type Tx = Prisma.TransactionClient;
type PilotOwner = PilotUser & { id: string };
export type PilotSummary = { cardsRemaining: number; cardsRemainingToday: number; uploadsRemaining: number };

/** Not the pilot account, or the pilot is closed. Callers answer exactly as for a template that does not exist here. */
export class PilotClosedError extends Error {}
export class PilotLimitError extends Error {}
export class PilotKeyReuseError extends Error {}

const sha = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
const lock = (tx: Tx, userId: string) => tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtextextended(${`holowish-pilot:${userId}`}, 0))`;
const dayStart = (now: Date) => new Date(`${now.toISOString().slice(0, 10)}T00:00:00.000Z`);

async function usage(tx: Tx | typeof db, userId: string, now: Date) {
  const [cards, today, uploads] = await Promise.all([
    tx.holoPilotUse.count({ where: { userId, kind: "CARD" } }),
    tx.holoPilotUse.count({ where: { userId, kind: "CARD", createdAt: { gte: dayStart(now) } } }),
    tx.holoPilotUse.count({ where: { userId, kind: "UPLOAD" } }),
  ]);
  return { cards, today, uploads };
}

export async function pilotSummary(userId: string, now: Date = new Date()): Promise<PilotSummary> {
  const u = await usage(db, userId, now);
  const cardsRemaining = Math.max(0, PILOT_LIMITS.cardsTotal - u.cards);
  return { cardsRemaining, cardsRemainingToday: Math.min(cardsRemaining, Math.max(0, PILOT_LIMITS.cardsPerDay - u.today)), uploadsRemaining: Math.max(0, PILOT_LIMITS.uploadsTotal - u.uploads) };
}

/** Records one pilot upload in the transaction that creates it (upload.ts initiateUpload). Refused once the pilot's total is used. */
export async function recordPilotUpload(tx: Tx, a: { userId: string; mediaId: string; requestHash: string; now: Date }): Promise<void> {
  await lock(tx, a.userId);
  if ((await usage(tx, a.userId, a.now)).uploads >= PILOT_LIMITS.uploadsTotal) throw new HoloError("PILOT_LIMIT", "You've used all the pilot's video uploads.", 429);
  await tx.holoPilotUse.create({ data: { userId: a.userId, kind: "UPLOAD", mediaId: a.mediaId, requestKey: a.mediaId, requestHash: a.requestHash, createdAt: a.now } });
}

export type PilotCardInput = { templateKey: string; recipientName: string; senderName: string; message: string; mediaId?: string };

/**
 * Publishes a HoloWish card for the pilot account: usage record, card and video claim in ONE transaction, serialised per account. A replay of
 * the same Idempotency-Key and request returns the original card; the same key with another request is refused. The video claim applies the
 * same ownership, consent, duration and manifest checks as ordinary publishing (attach.ts).
 */
export async function publishPilotCard(input: PilotCardInput, user: PilotOwner, o: { idempotencyKey: string; now?: Date; ipHash?: string }): Promise<{ slug: string; replay: boolean }> {
  const now = o.now ?? new Date();
  if (!holowishPilotAllowed(user) || !isOfferedHoloWishKey(input.templateKey)) throw new PilotClosedError();
  const mediaId = input.mediaId;
  if (!mediaId) throw new MediaError("NOT_AVAILABLE", "Add your video before publishing.", 400);
  const requestHash = sha([input.templateKey, input.recipientName, input.senderName, input.message, mediaId]);
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      return await db.$transaction(async (tx) => {
        await lock(tx, user.id);
        await assertNotSuspended(tx, user.id);
        const prior = await tx.holoPilotUse.findUnique({ where: { userId_kind_requestKey: { userId: user.id, kind: "CARD", requestKey: o.idempotencyKey } } });
        if (prior) {
          if (prior.requestHash !== requestHash) throw new PilotKeyReuseError();
          const card = await tx.card.findUnique({ where: { id: prior.cardId! }, select: { slug: true } });
          if (!card) throw new PilotClosedError();
          return { slug: card.slug, replay: true };
        }
        const used = await usage(tx, user.id, now);
        if (used.cards >= PILOT_LIMITS.cardsTotal) throw new PilotLimitError("You've used all the pilot's HoloWish cards.");
        if (used.today >= PILOT_LIMITS.cardsPerDay) throw new PilotLimitError("You've reached today's pilot limit. Try again tomorrow.");
        const card = await tx.card.create({
          data: { slug: newSlug(), templateKey: input.templateKey, recipientName: input.recipientName, senderName: input.senderName, message: input.message, musicTrackId: MUSIC_NONE, ownerId: user.id, tier: templateTier(input.templateKey) },
          select: { id: true, slug: true },
        });
        await attachHoloMedia(tx, { mediaId, ownerId: user.id, cardId: card.id, templateKey: input.templateKey, now });
        await tx.holoPilotUse.create({ data: { userId: user.id, kind: "CARD", mediaId, cardId: card.id, requestKey: o.idempotencyKey, requestHash, createdAt: now } });
        const account = await tx.creditAccount.findUnique({ where: { userId: user.id }, select: { id: true } });
        const complimentary = account ? await spendComplimentary(tx, await accountRef(tx, account.id), { key: `pilot_${sha(o.idempotencyKey).slice(0, 48)}`, request: { pilot: requestHash }, cardId: card.id, now }) : null;
        await tx.auditLog.create({ data: { actorId: user.id, action: "holowish.pilot_card_published", meta: { cardId: card.id, mediaId, ...(complimentary ? { complimentary: true } : {}) }, ipHash: o.ipHash ?? null } });
        return { slug: card.slug, replay: false };
      }, { timeout: 15_000, maxWait: 15_000 });
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") continue; // slug collision: everything rolled back
      throw e;
    }
  }
  throw new Error("Could not allocate a card slug");
}

export type PilotCard = { slug: string; recipientName: string; createdAt: string };

/** The pilot account's live HoloWish cards, newest first (pilot cards are not in the wallet history, because no credit was spent). */
export async function listPilotCards(user: PilotOwner): Promise<PilotCard[]> {
  if (!isPilotAccount(user)) return [];
  const cards = await db.card.findMany({
    where: { ownerId: user.id, status: "PUBLISHED", templateKey: { in: [...HOLOWISH_OFFERED_KEYS] } },
    orderBy: { createdAt: "desc" }, take: PILOT_LIMITS.cardsTotal, select: { slug: true, recipientName: true, createdAt: true },
  });
  return cards.map((c) => ({ ...c, createdAt: c.createdAt.toISOString() }));
}

/**
 * Deletes one of the pilot account's cards and its video. Works after the kill switch too. Access ends at the commit; the tombstone trigger
 * then has the private blobs removed by the scheduled sweep (cleanup.ts). The usage record stays, so deleting never restores the allowance.
 */
export async function deletePilotCard(user: PilotOwner, slug: string, o: { ipHash?: string } = {}): Promise<boolean> {
  if (!isPilotAccount(user)) return false;
  return db.$transaction(async (tx) => {
    const [c] = await tx.$queryRaw<{ id: string; templateKey: string }[]>`
      SELECT id::text, "templateKey" FROM "Card" WHERE slug = ${slug} AND "ownerId" = ${user.id}::uuid AND status = 'PUBLISHED' FOR UPDATE`;
    if (!c || !isOfferedHoloWishKey(c.templateKey)) return false;
    await tx.card.update({ where: { id: c.id }, data: { status: "REMOVED", removedAt: new Date(), removedReason: "Deleted by its owner (HoloWish pilot)" } });
    await tx.$executeRaw`SELECT set_config('mawica.holo_delete_reason', 'owner_deleted', true)`;
    await tx.cardMedia.deleteMany({ where: { cardId: c.id, kind: "HOLO_VIDEO" } });
    await tx.auditLog.create({ data: { actorId: user.id, action: "holowish.pilot_card_deleted", meta: { cardId: c.id }, ipHash: o.ipHash ?? null } });
    return true;
  });
}
