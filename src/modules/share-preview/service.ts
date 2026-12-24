import "server-only";
import type { Prisma } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { assertNotSuspended } from "@/modules/account/suspension";
import { SLUG_RE } from "@/modules/cards/schema";
import { isAnyTemplateKey, type AnyTemplateKey } from "@/modules/templates/registry";
import { sharePreviewsEnabled } from "./flags";
import { shareCopy, type ShareCopy, type ShareMode } from "./copy";
import { CONSENT_VERSION, type SharePreviewInput } from "./schema";

/** `photo` is set only when the owner ticked it. It is for the server's renderer and must never reach a page or a response. */
export type PublicSharePreview = { mode: ShareMode; version: number; copy: ShareCopy; templateKey: AnyTemplateKey; photo: { id: string; sha256: string } | null };

/**
 * What the public may see of a card's link, or null for the generic preview (no settings, not published, unknown). Uncached, so removal
 * and a change of mode take effect at once. Read-only. Selects no message, owner or card id.
 */
export async function getPublicSharePreview(slug: string): Promise<PublicSharePreview | null> {
  if (!SLUG_RE.test(slug)) return null;
  const row = await db.cardSharePreview.findFirst({
    where: { card: { slug, status: "PUBLISHED" } },
    select: { mode: true, showSender: true, wish: true, includePhoto: true, version: true, card: { select: { templateKey: true, recipientName: true, senderName: true, media: { select: { id: true, sha256: true } } } } },
  });
  if (!row || !isAnyTemplateKey(row.card.templateKey)) return null;
  const { templateKey, recipientName, senderName, media } = row.card;
  const photo = row.mode === "PERSONALISED" && row.includePhoto && media?.sha256 ? { id: media.id, sha256: media.sha256 } : null;
  return { mode: row.mode, version: row.version, templateKey, photo, copy: shareCopy({ mode: row.mode, templateKey, recipientName, senderName, showSender: row.showSender, wish: row.wish }) };
}

export class SharePreviewError extends Error {
  constructor(readonly code: "NOT_FOUND" | "NO_PHOTO", message: string) { super(message); }
}

/** Stores settings for a card the caller has already authorised, inside the caller's transaction. An unchanged choice keeps its version. */
export async function writeSharePreview(tx: Prisma.TransactionClient, cardId: string, input: SharePreviewInput, now: Date): Promise<{ version: number }> {
  const showSender = input.mode === "PERSONALISED" || (input.mode === "SURPRISE" && input.showSender);
  const wish = input.mode === "PERSONALISED" ? input.wish : null;
  const includePhoto = input.mode === "PERSONALISED" && input.includePhoto;
  if (includePhoto && !(await tx.cardMedia.findFirst({ where: { cardId, kind: "IMAGE" }, select: { id: true } }))) throw new SharePreviewError("NO_PHOTO", "This card has no photo to show.");
  const consentVersion = showSender ? CONSENT_VERSION : null, consentAt = showSender ? now : null;
  // One statement, so two saves at once cannot reuse a version number.
  const rows = await tx.$queryRaw<{ version: number }[]>`
    INSERT INTO "CardSharePreview" ("cardId", mode, "showSender", wish, "includePhoto", "consentVersion", "consentAt", "createdAt", "updatedAt")
    VALUES (${cardId}::uuid, ${input.mode}::"SharePreviewMode", ${showSender}, ${wish}, ${includePhoto}, ${consentVersion}, ${consentAt}, ${now}, ${now})
    ON CONFLICT ("cardId") DO UPDATE SET
      mode = EXCLUDED.mode, "showSender" = EXCLUDED."showSender", wish = EXCLUDED.wish, "includePhoto" = EXCLUDED."includePhoto",
      "consentVersion" = EXCLUDED."consentVersion", "consentAt" = EXCLUDED."consentAt", "updatedAt" = EXCLUDED."updatedAt",
      version = "CardSharePreview".version + CASE WHEN ("CardSharePreview".mode, "CardSharePreview"."showSender", "CardSharePreview".wish, "CardSharePreview"."includePhoto")
        IS DISTINCT FROM (EXCLUDED.mode, EXCLUDED."showSender", EXCLUDED.wish, EXCLUDED."includePhoto") THEN 1 ELSE 0 END
    RETURNING version`;
  return rows[0];
}

/**
 * The choice sent along with a publish or schedule, saved in that same transaction. Also called when the request is a retry: the card and its
 * credit are untouched, but the sender's latest choice wins, so switching to Private before retrying is never lost. No-op while switched off.
 */
export async function applySharePreview(tx: Prisma.TransactionClient, cardId: string, input: SharePreviewInput | undefined, now: Date): Promise<void> {
  if (input && sharePreviewsEnabled()) await writeSharePreview(tx, cardId, input, now);
}

export type OwnSharePreview = {
  card: { templateKey: AnyTemplateKey; recipientName: string; senderName: string; photoSrc: string | null };
  /** Null: nothing chosen, so the link shows the generic preview. */
  choice: { mode: ShareMode; showSender: boolean; wish: string; includePhoto: boolean } | null;
};
/** For the owner's own settings form. Someone else's card and an unknown card look identical. */
export async function readOwnSharePreview(ownerId: string, slug: string): Promise<OwnSharePreview | null> {
  if (!SLUG_RE.test(slug)) return null;
  const c = await db.card.findFirst({
    where: { slug, ownerId, status: { in: ["PUBLISHED", "SCHEDULED"] } },
    select: { templateKey: true, recipientName: true, senderName: true, media: { select: { id: true } }, sharePreview: { select: { mode: true, showSender: true, wish: true, includePhoto: true } } },
  });
  if (!c || !isAnyTemplateKey(c.templateKey)) return null;
  const p = c.sharePreview;
  return {
    card: { templateKey: c.templateKey, recipientName: c.recipientName, senderName: c.senderName, photoSrc: c.media ? `/api/media/${c.media.id}` : null },
    choice: p ? { mode: p.mode, showSender: p.mode === "SURPRISE" && p.showSender, wish: p.wish ?? "", includePhoto: p.includePhoto } : null,
  };
}

/** The signed-in owner's choice for one of their own live or scheduled cards. Someone else's card and an unknown card look identical. */
export async function saveOwnSharePreview(ownerId: string, slug: string, input: SharePreviewInput, now = new Date()): Promise<{ version: number }> {
  if (!SLUG_RE.test(slug)) throw new SharePreviewError("NOT_FOUND", "Card not found");
  return db.$transaction(async (tx) => {
    // Locked, so account deletion or removal cannot interleave with the write.
    const [card] = await tx.$queryRaw<{ id: string }[]>`SELECT id::text FROM "Card" WHERE slug = ${slug} AND "ownerId" = ${ownerId}::uuid AND status IN ('PUBLISHED', 'SCHEDULED') FOR UPDATE`;
    if (!card) throw new SharePreviewError("NOT_FOUND", "Card not found");
    if (input.mode !== "PRIVATE") await assertNotSuspended(tx, ownerId); // hiding a preview is always allowed
    return writeSharePreview(tx, card.id, input, now);
  });
}
