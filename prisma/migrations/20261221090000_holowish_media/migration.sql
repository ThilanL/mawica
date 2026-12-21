-- HW4-B2 HoloWish: private personalised-video upload metadata, upload chunks, the processing job record and durable blob-deletion records.
-- EXPAND-ONLY. Every existing photo row and every existing code path is unaffected:
--   * one enum value and one enum type added; new nullable columns; three new tables;
--   * the five stored-media columns lose NOT NULL, and the three photo CHECKs are replaced by an equivalent, kind-aware CHECK that pins
--     IMAGE rows to exactly the previous rules (and to NULL HoloWish columns);
--   * triggers only constrain HOLO_VIDEO rows, except that a media row's kind, owner and id can no longer change (no code ever changed them).
-- Video bytes never enter PostgreSQL. Nothing here enables uploads, processing or publishing: those are gated in src/modules/holowish/flags.ts.

-- CreateEnum
CREATE TYPE "HoloMediaStatus" AS ENUM ('UPLOADING', 'QUARANTINED', 'PROCESSING', 'READY', 'FAILED', 'REJECTED');

-- AlterEnum
ALTER TYPE "MediaKind" ADD VALUE 'HOLO_VIDEO';

-- AlterTable
ALTER TABLE "CardMedia" ADD COLUMN     "chunkCount" INTEGER,
ADD COLUMN     "consentAt" TIMESTAMPTZ(3),
ADD COLUMN     "consentVersion" VARCHAR(40),
ADD COLUMN     "declaredByteSize" INTEGER,
ADD COLUMN     "declaredContentType" VARCHAR(40),
ADD COLUMN     "durationMs" INTEGER,
ADD COLUMN     "expiresAt" TIMESTAMPTZ(3),
ADD COLUMN     "failureCode" VARCHAR(40),
ADD COLUMN     "holoStatus" "HoloMediaStatus",
ADD COLUMN     "holoTier" "CardTier",
ADD COLUMN     "initKey" VARCHAR(64),
ADD COLUMN     "initRequestHash" VARCHAR(64),
ADD COLUMN     "publishedAttemptId" UUID,
ADD COLUMN     "renditions" JSONB,
ADD COLUMN     "statusChangedAt" TIMESTAMPTZ(3),
ADD COLUMN     "uploadCompletedAt" TIMESTAMPTZ(3),
ADD COLUMN     "uploadGeneration" UUID,
ALTER COLUMN "contentType" DROP NOT NULL,
ALTER COLUMN "width" DROP NOT NULL,
ALTER COLUMN "height" DROP NOT NULL,
ALTER COLUMN "byteSize" DROP NOT NULL,
ALTER COLUMN "sha256" DROP NOT NULL;

-- CreateTable
CREATE TABLE "HoloUploadChunk" (
    "mediaId" UUID NOT NULL,
    "index" INTEGER NOT NULL,
    "byteLength" INTEGER NOT NULL,
    "sha256" VARCHAR(64) NOT NULL,
    "blockId" VARCHAR(64) NOT NULL,
    "receivedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "HoloUploadChunk_pkey" PRIMARY KEY ("mediaId","index")
);

-- CreateTable
CREATE TABLE "HoloProcessingJob" (
    "mediaId" UUID NOT NULL,
    "generation" UUID NOT NULL,
    "attemptId" UUID,
    "attemptCount" INTEGER NOT NULL DEFAULT 0,
    "leaseOwner" VARCHAR(80),
    "leaseExpiresAt" TIMESTAMPTZ(3),
    "nextAttemptAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "notifiedAt" TIMESTAMPTZ(3),
    "lastErrorCode" VARCHAR(40),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "HoloProcessingJob_pkey" PRIMARY KEY ("mediaId")
);

-- CreateTable
CREATE TABLE "HoloMediaTombstone" (
    "id" BIGSERIAL NOT NULL,
    "mediaId" UUID NOT NULL,
    "reason" VARCHAR(40) NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "passes" INTEGER NOT NULL DEFAULT 0,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMPTZ(3),
    "lastErrorCode" VARCHAR(40),

    CONSTRAINT "HoloMediaTombstone_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "HoloProcessingJob_nextAttemptAt_idx" ON "HoloProcessingJob"("nextAttemptAt");

-- CreateIndex
CREATE INDEX "HoloProcessingJob_notifiedAt_createdAt_idx" ON "HoloProcessingJob"("notifiedAt", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "HoloMediaTombstone_mediaId_key" ON "HoloMediaTombstone"("mediaId");

-- CreateIndex
CREATE INDEX "HoloMediaTombstone_completedAt_nextAttemptAt_idx" ON "HoloMediaTombstone"("completedAt", "nextAttemptAt");

-- CreateIndex
CREATE UNIQUE INDEX "CardMedia_uploadGeneration_key" ON "CardMedia"("uploadGeneration");

-- CreateIndex
CREATE INDEX "CardMedia_kind_expiresAt_idx" ON "CardMedia"("kind", "expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "CardMedia_ownerId_initKey_key" ON "CardMedia"("ownerId", "initKey");

-- AddForeignKey
ALTER TABLE "HoloUploadChunk" ADD CONSTRAINT "HoloUploadChunk_mediaId_fkey" FOREIGN KEY ("mediaId") REFERENCES "CardMedia"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "HoloProcessingJob" ADD CONSTRAINT "HoloProcessingJob_mediaId_fkey" FOREIGN KEY ("mediaId") REFERENCES "CardMedia"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- ===================== Hand-written guarantees (Prisma cannot express these) =====================
-- New enum values are compared as text: PostgreSQL does not allow using a value added in the same transaction as an enum literal.
-- Every multi-column CHECK is wrapped in coalesce(..., false): a NULL inside an AND chain would otherwise make the CHECK pass.

-- 1. Photos: the previous rules, unchanged, now explicitly scoped to IMAGE rows. CardMedia_sha_check (hex) is kept for every non-NULL hash.
ALTER TABLE "CardMedia" DROP CONSTRAINT "CardMedia_dimensions_check";
ALTER TABLE "CardMedia" DROP CONSTRAINT "CardMedia_size_check";
ALTER TABLE "CardMedia" DROP CONSTRAINT "CardMedia_type_check";
ALTER TABLE "CardMedia" ADD CONSTRAINT "CardMedia_image_shape_check" CHECK (
  kind::text <> 'IMAGE' OR coalesce((
        "contentType" = 'image/webp'
    AND "byteSize" BETWEEN 1 AND 614400
    AND width BETWEEN 16 AND 4096 AND height BETWEEN 16 AND 4096
    AND sha256 IS NOT NULL
    AND "holoStatus" IS NULL AND "holoTier" IS NULL AND "uploadGeneration" IS NULL AND "initKey" IS NULL AND "initRequestHash" IS NULL
    AND "declaredContentType" IS NULL AND "declaredByteSize" IS NULL AND "chunkCount" IS NULL
    AND "consentVersion" IS NULL AND "consentAt" IS NULL AND "uploadCompletedAt" IS NULL AND "statusChangedAt" IS NULL AND "expiresAt" IS NULL
    AND "durationMs" IS NULL AND "publishedAttemptId" IS NULL AND renditions IS NULL AND "failureCode" IS NULL
  ), false));

-- 2. HoloWish media: declared (client) facts are always present and bounded; verified (worker) facts exist only once READY; a row can be
--    attached to a card only when READY. Limits: 1 KiB .. 50 MiB, 4 MiB chunks, STANDARD <= 15 s, PREMIUM <= 30 s.
ALTER TABLE "CardMedia" ADD CONSTRAINT "CardMedia_holo_shape_check" CHECK (
  kind::text <> 'HOLO_VIDEO' OR coalesce((
        "holoStatus" IS NOT NULL AND "holoTier" IS NOT NULL AND "uploadGeneration" IS NOT NULL
    AND "initKey" ~ '^[A-Za-z0-9_-]{16,64}$' AND "initRequestHash" ~ '^[0-9a-f]{64}$'
    AND "declaredContentType" IN ('video/mp4', 'video/quicktime', 'video/webm')
    AND "declaredByteSize" BETWEEN 1024 AND 52428800
    AND "chunkCount" = (("declaredByteSize" - 1) / 4194304) + 1
    AND "consentVersion" ~ '^[a-z0-9.-]{1,40}$' AND "consentAt" IS NOT NULL
    AND "statusChangedAt" IS NOT NULL AND "expiresAt" IS NOT NULL
    AND ("cardId" IS NULL OR "holoStatus" = 'READY')
    AND CASE "holoStatus"
      WHEN 'UPLOADING' THEN "uploadCompletedAt" IS NULL AND "failureCode" IS NULL
        AND "contentType" IS NULL AND width IS NULL AND height IS NULL AND "byteSize" IS NULL AND sha256 IS NULL
        AND "durationMs" IS NULL AND "publishedAttemptId" IS NULL AND renditions IS NULL
      WHEN 'QUARANTINED' THEN "uploadCompletedAt" IS NOT NULL AND "failureCode" IS NULL
        AND "contentType" IS NULL AND width IS NULL AND height IS NULL AND "byteSize" IS NULL AND sha256 IS NULL
        AND "durationMs" IS NULL AND "publishedAttemptId" IS NULL AND renditions IS NULL
      WHEN 'PROCESSING' THEN "uploadCompletedAt" IS NOT NULL AND "failureCode" IS NULL
        AND "contentType" IS NULL AND width IS NULL AND height IS NULL AND "byteSize" IS NULL AND sha256 IS NULL
        AND "durationMs" IS NULL AND "publishedAttemptId" IS NULL AND renditions IS NULL
      WHEN 'READY' THEN "uploadCompletedAt" IS NOT NULL AND "failureCode" IS NULL
        AND "contentType" = 'video/mp4' AND "byteSize" > 0 AND width BETWEEN 16 AND 4096 AND height BETWEEN 16 AND 4096 AND sha256 IS NOT NULL
        AND "durationMs" BETWEEN 1 AND (CASE WHEN "holoTier" = 'PREMIUM' THEN 30000 ELSE 15000 END)
        AND "publishedAttemptId" IS NOT NULL
        AND jsonb_typeof(renditions) = 'object' AND renditions ?& ARRAY['holo', 'holoLight', 'flat', 'poster']
      ELSE "failureCode" ~ '^[A-Z_]{2,40}$'
        AND "contentType" IS NULL AND width IS NULL AND height IS NULL AND "byteSize" IS NULL AND sha256 IS NULL
        AND "durationMs" IS NULL AND "publishedAttemptId" IS NULL AND renditions IS NULL
    END
  ), false));

-- 3. Lifecycle guard. For every row: kind, owner and id never change. For HoloWish rows: starts UPLOADING and unattached; upload facts and
--    consent are immutable; completion (UPLOADING -> QUARANTINED) requires every chunk 0..n-1 with exactly the declared total; verified
--    READY media is immutable; an attachment is never re-pointed.
CREATE FUNCTION card_media_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.kind::text = 'HOLO_VIDEO' AND (NEW."holoStatus" IS DISTINCT FROM 'UPLOADING' OR NEW."cardId" IS NOT NULL OR NEW."uploadCompletedAt" IS NOT NULL) THEN
      RAISE EXCEPTION 'a HoloWish media row must start UPLOADING and unattached' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.kind IS DISTINCT FROM OLD.kind OR NEW."ownerId" IS DISTINCT FROM OLD."ownerId" OR NEW.id IS DISTINCT FROM OLD.id THEN
    RAISE EXCEPTION 'media kind, owner and id are immutable' USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.kind::text <> 'HOLO_VIDEO' THEN RETURN NEW; END IF;
  IF (NEW."holoTier", NEW."uploadGeneration", NEW."initKey", NEW."initRequestHash", NEW."declaredContentType", NEW."declaredByteSize",
      NEW."chunkCount", NEW."consentVersion", NEW."consentAt", NEW."createdAt")
     IS DISTINCT FROM
     (OLD."holoTier", OLD."uploadGeneration", OLD."initKey", OLD."initRequestHash", OLD."declaredContentType", OLD."declaredByteSize",
      OLD."chunkCount", OLD."consentVersion", OLD."consentAt", OLD."createdAt") THEN
    RAISE EXCEPTION 'HoloWish upload facts and consent are immutable' USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD."uploadCompletedAt" IS NOT NULL AND NEW."uploadCompletedAt" IS DISTINCT FROM OLD."uploadCompletedAt" THEN
    RAISE EXCEPTION 'upload completion time is immutable' USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD."cardId" IS NOT NULL AND NEW."cardId" IS DISTINCT FROM OLD."cardId" THEN
    RAISE EXCEPTION 'attached HoloWish media cannot be re-pointed' USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD."holoStatus" = 'READY' AND (NEW."holoStatus", NEW."contentType", NEW.width, NEW.height, NEW."byteSize", NEW.sha256, NEW."durationMs",
      NEW."publishedAttemptId", NEW.renditions)
     IS DISTINCT FROM (OLD."holoStatus", OLD."contentType", OLD.width, OLD.height, OLD."byteSize", OLD.sha256, OLD."durationMs",
      OLD."publishedAttemptId", OLD.renditions) THEN
    RAISE EXCEPTION 'verified HoloWish media is immutable' USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW."holoStatus" IS DISTINCT FROM OLD."holoStatus" THEN
    IF NOT ((OLD."holoStatus" = 'UPLOADING'   AND NEW."holoStatus" = 'QUARANTINED')
         OR (OLD."holoStatus" = 'QUARANTINED' AND NEW."holoStatus" IN ('PROCESSING', 'FAILED'))
         OR (OLD."holoStatus" = 'PROCESSING'  AND NEW."holoStatus" IN ('QUARANTINED', 'READY', 'FAILED', 'REJECTED'))) THEN
      RAISE EXCEPTION 'illegal HoloWish media transition % -> %', OLD."holoStatus", NEW."holoStatus" USING ERRCODE = 'restrict_violation';
    END IF;
    IF OLD."holoStatus" = 'UPLOADING' THEN
      PERFORM 1 FROM (SELECT count(*) AS n, coalesce(sum("byteLength"), 0) AS total, coalesce(max(index), -1) AS top
                        FROM "HoloUploadChunk" WHERE "mediaId" = NEW.id) c
       WHERE c.n = NEW."chunkCount" AND c.total = NEW."declaredByteSize" AND c.top = NEW."chunkCount" - 1;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'HoloWish upload is incomplete' USING ERRCODE = 'check_violation';
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER card_media_guard BEFORE INSERT OR UPDATE ON "CardMedia" FOR EACH ROW EXECUTE FUNCTION card_media_guard();

-- 4. Upload chunks: immutable, insertable only while the media is UPLOADING, index within range, and exactly the expected length
--    (4 MiB for every chunk except the last, which carries the remainder). FOR SHARE serialises chunk inserts against completion.
ALTER TABLE "HoloUploadChunk" ADD CONSTRAINT holo_chunk_shape CHECK (
  index >= 0 AND "byteLength" BETWEEN 1 AND 4194304 AND sha256 ~ '^[0-9a-f]{64}$' AND "blockId" ~ '^[A-Za-z0-9+/=]{4,64}$');
CREATE FUNCTION holo_chunk_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE m RECORD; expected integer;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'HoloWish upload chunks are immutable' USING ERRCODE = 'restrict_violation';
  END IF;
  SELECT kind::text AS kind, "holoStatus"::text AS status, "chunkCount" AS n, "declaredByteSize" AS size INTO m
    FROM "CardMedia" WHERE id = NEW."mediaId" FOR SHARE;
  IF NOT FOUND OR m.kind <> 'HOLO_VIDEO' OR m.status <> 'UPLOADING' THEN
    RAISE EXCEPTION 'HoloWish upload is not accepting chunks' USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW.index >= m.n THEN
    RAISE EXCEPTION 'chunk index out of range' USING ERRCODE = 'check_violation';
  END IF;
  expected := CASE WHEN NEW.index < m.n - 1 THEN 4194304 ELSE m.size - 4194304 * (m.n - 1) END;
  IF NEW."byteLength" <> expected THEN
    RAISE EXCEPTION 'chunk length does not match the expected length' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER holo_chunk_guard BEFORE INSERT OR UPDATE ON "HoloUploadChunk" FOR EACH ROW EXECUTE FUNCTION holo_chunk_guard();

-- 5. Processing job: created only for QUARANTINED media of the same upload generation; identity fields immutable; attempts only grow.
ALTER TABLE "HoloProcessingJob" ADD CONSTRAINT holo_job_shape CHECK ("attemptCount" >= 0 AND ("leaseExpiresAt" IS NULL OR "attemptId" IS NOT NULL));
CREATE FUNCTION holo_job_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    PERFORM 1 FROM "CardMedia" WHERE id = NEW."mediaId" AND kind::text = 'HOLO_VIDEO' AND "holoStatus" = 'QUARANTINED' AND "uploadGeneration" = NEW.generation;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'a processing job needs QUARANTINED HoloWish media of the same generation' USING ERRCODE = 'check_violation';
    END IF;
  ELSIF NEW."mediaId" IS DISTINCT FROM OLD."mediaId" OR NEW.generation IS DISTINCT FROM OLD.generation OR NEW."createdAt" IS DISTINCT FROM OLD."createdAt" THEN
    RAISE EXCEPTION 'processing job identity is immutable' USING ERRCODE = 'restrict_violation';
  ELSIF NEW."attemptCount" < OLD."attemptCount" THEN
    RAISE EXCEPTION 'processing attempts only grow' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER holo_job_guard BEFORE INSERT OR UPDATE ON "HoloProcessingJob" FOR EACH ROW EXECUTE FUNCTION holo_job_guard();

-- 6. Durable deletion record: every deleted HOLO_VIDEO row (any path, including ON DELETE CASCADE from a card or an account) leaves a
--    tombstone in the same transaction. The reason comes from SET LOCAL mawica.holo_delete_reason when it is a plain code.
ALTER TABLE "HoloMediaTombstone" ADD CONSTRAINT holo_tombstone_shape CHECK (passes >= 0 AND attempts >= 0 AND reason ~ '^[a-z_]{1,40}$');
CREATE FUNCTION holo_media_tombstone() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE r text := current_setting('mawica.holo_delete_reason', true);
BEGIN
  IF r IS NULL OR r !~ '^[a-z_]{1,40}$' THEN r := 'deleted'; END IF;
  INSERT INTO "HoloMediaTombstone" ("mediaId", reason) VALUES (OLD.id, r) ON CONFLICT ("mediaId") DO NOTHING;
  RETURN OLD;
END $$;
CREATE TRIGGER holo_media_tombstone AFTER DELETE ON "CardMedia" FOR EACH ROW WHEN (OLD.kind::text = 'HOLO_VIDEO') EXECUTE FUNCTION holo_media_tombstone();
