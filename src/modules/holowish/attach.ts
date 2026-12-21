import "server-only";
import type { Prisma } from "@/generated/prisma/client";
import { MediaError } from "@/modules/media/validate";
import { holowishTemplates, isHoloWishTemplateKey } from "@/modules/templates/registry";
import { HOLO_CONSENT } from "./consent";
import { HOLO_LIMITS } from "./limits";
import { verifyManifest } from "./manifest";
import { UUID_RE } from "./paths";

type Tx = Prisma.TransactionClient;

type LockedHolo = {
  id: string; ownerId: string; cardId: string | null; kind: string; holoStatus: string | null; holoTier: string | null; consentVersion: string | null;
  durationMs: number | null; publishedAttemptId: string | null; renditions: unknown; sha256: string | null; byteSize: number | null; expiresAt: Date | null;
};

/** One message for every refusal a stranger could probe (missing, someone else's, already used): no existence signal. */
const unavailable = () => new MediaError("NOT_AVAILABLE", "That video is no longer available. Upload it again.", 409);

/**
 * Claims a READY HoloWish video for a HoloWish card INSIDE the publish transaction (HW4-B5). Called by media/service.ts attachMedia.
 *
 * The media row is locked FOR UPDATE first. Cancellation (holowish/upload.ts cancelUpload), unattached-media expiry (cleanup.ts) and account
 * deletion all lock or delete the same row, so publication and those operations are serialised: whichever commits first wins, and the other
 * sees the outcome (a cancelled or deleted row is gone, so publication fails and the whole transaction, including the credit reservation, rolls
 * back; an attached row refuses cancellation with ATTACHED). Concurrent publications of the same media are serialised the same way: the
 * second sees cardId set and fails.
 *
 * Every condition is re-checked under the lock, against server-side facts only:
 *   - kind HOLO_VIDEO, owned by the caller, not attached to any card, not past its unattached-media expiry;
 *   - holoStatus READY (verified by the isolated worker);
 *   - the consent version the owner accepted is the CURRENT version;
 *   - the upload tier equals the template's media tier, and the verified duration is within that tier's limit;
 *   - the rendition manifest verifies (format, keys of this media's verified attempt, hashes, sizes, facts).
 * The attach itself is a conditional UPDATE (cardId IS NULL); the database additionally refuses attaching non-READY HoloWish media and
 * re-checks the manifest keys (card_media_ready_guard).
 */
export async function attachHoloMedia(tx: Tx, a: { mediaId: string; ownerId: string; cardId: string; templateKey: string; now: Date }): Promise<void> {
  if (!isHoloWishTemplateKey(a.templateKey)) throw new MediaError("NOT_ALLOWED_FOR_TEMPLATE", "This card can't carry a video.");
  if (!UUID_RE.test(a.mediaId)) throw unavailable();
  const [m] = await tx.$queryRaw<LockedHolo[]>`
    SELECT id::text, "ownerId"::text AS "ownerId", "cardId"::text AS "cardId", kind::text AS kind, "holoStatus"::text AS "holoStatus",
           "holoTier"::text AS "holoTier", "consentVersion", "durationMs", "publishedAttemptId"::text AS "publishedAttemptId", renditions,
           sha256, "byteSize", "expiresAt"
      FROM "CardMedia" WHERE id = ${a.mediaId}::uuid FOR UPDATE`;
  if (!m || m.ownerId !== a.ownerId || m.kind !== "HOLO_VIDEO" || m.cardId !== null) throw unavailable();
  if (m.expiresAt && m.expiresAt.getTime() <= a.now.getTime()) throw unavailable();
  if (m.holoStatus !== "READY") throw new MediaError("NOT_AVAILABLE", "Your video isn't ready yet. Wait for the preview, then publish.", 409);
  if (m.consentVersion !== HOLO_CONSENT.version) throw new MediaError("NOT_AVAILABLE", "Our video terms have changed. Please upload your video again and accept the current terms.", 409);
  const t = holowishTemplates[a.templateKey];
  if (m.holoTier !== t.mediaTier) throw new MediaError("NOT_ALLOWED_FOR_TEMPLATE", "This video was uploaded for a different HoloWish card. Choose that card, or upload again.", 409);
  if (m.durationMs === null || m.durationMs <= 0 || m.durationMs > HOLO_LIMITS.maxDurationMs[t.mediaTier]) throw new MediaError("NOT_ALLOWED_FOR_TEMPLATE", "This video is too long for this card.", 409);
  if (!verifyManifest(m)) throw unavailable();
  const n = await tx.$executeRaw`
    UPDATE "CardMedia" SET "cardId" = ${a.cardId}::uuid, "attachedAt" = ${a.now}
     WHERE id = ${a.mediaId}::uuid AND "ownerId" = ${a.ownerId}::uuid AND "cardId" IS NULL AND kind = 'HOLO_VIDEO' AND "holoStatus" = 'READY'`;
  if (n !== 1) throw unavailable();
}
