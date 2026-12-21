-- HW4-B3: isolated HoloWish processing worker. Expand-only: new nullable/defaulted job columns, a CHECK, an index, and stronger trigger
-- functions (CREATE OR REPLACE of the HW4-B2 guards). No data is rewritten. Photo media is unaffected.
--
-- Fencing model. Every claim increments HoloProcessingJob.fence and installs a fresh attemptId and lease. A worker proves it is the current
-- holder by running SET LOCAL mawica.holo_fence = '<fence>' in the same transaction as each write. The triggers below accept a worker write
-- (heartbeat, stage, release, media status change) only when that token equals the job's fence AND the lease has not expired, using the
-- database clock. A worker whose lease expired, or that was superseded by a newer claim, can therefore never finalise, extend its lease,
-- release a job it no longer holds, or move the media's status. Its blob writes go to its own attempt-scoped, create-only paths, which the
-- reconciler later removes.

-- AlterTable
ALTER TABLE "HoloProcessingJob" ADD COLUMN     "fence" BIGINT NOT NULL DEFAULT 0,
ADD COLUMN     "heartbeatAt" TIMESTAMPTZ(3),
ADD COLUMN     "intermediate" JSONB,
ADD COLUMN     "stage" VARCHAR(24) NOT NULL DEFAULT 'QUEUED',
ADD COLUMN     "stageCompletedAt" TIMESTAMPTZ(3);

-- CreateIndex
CREATE INDEX "HoloProcessingJob_stage_nextAttemptAt_idx" ON "HoloProcessingJob"("stage", "nextAttemptAt");

-- ---------------------------------------------------------------------------------------------------------------------------------------
-- Hand-written guarantees.

ALTER TABLE "HoloProcessingJob" ADD CONSTRAINT holo_job_stage_check CHECK (
  fence >= 0
  AND stage IN ('QUEUED', 'NORMALISED', 'RENDERED')
  AND (stage = 'QUEUED') = (intermediate IS NULL)
  AND (stage = 'QUEUED') = ("stageCompletedAt" IS NULL)
  AND (intermediate IS NULL OR jsonb_typeof(intermediate) = 'object'));

-- Processing job guard (replaces HW4-B2's): created unclaimed for QUARANTINED media of the same generation; identity immutable; attempts
-- and fence only grow; a claim (fence + 1) needs an absent or expired lease and installs a new attempt and lease without touching the stage;
-- every other worker-owned change needs the current fence and an unexpired lease. notifiedAt (the outbox) and updatedAt are not fenced.
CREATE OR REPLACE FUNCTION holo_job_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE f text := nullif(current_setting('mawica.holo_fence', true), '');
BEGIN
  IF TG_OP = 'INSERT' THEN
    PERFORM 1 FROM "CardMedia" WHERE id = NEW."mediaId" AND kind::text = 'HOLO_VIDEO' AND "holoStatus" = 'QUARANTINED' AND "uploadGeneration" = NEW.generation;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'a processing job needs QUARANTINED HoloWish media of the same generation' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.fence <> 0 OR NEW.stage <> 'QUEUED' OR NEW."attemptCount" <> 0 OR NEW."attemptId" IS NOT NULL OR NEW."leaseOwner" IS NOT NULL
       OR NEW."leaseExpiresAt" IS NOT NULL OR NEW.intermediate IS NOT NULL THEN
      RAISE EXCEPTION 'a processing job must start unclaimed' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW."mediaId" IS DISTINCT FROM OLD."mediaId" OR NEW.generation IS DISTINCT FROM OLD.generation OR NEW."createdAt" IS DISTINCT FROM OLD."createdAt" THEN
    RAISE EXCEPTION 'processing job identity is immutable' USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW."attemptCount" < OLD."attemptCount" OR NEW.fence < OLD.fence THEN
    RAISE EXCEPTION 'processing attempts and fence only grow' USING ERRCODE = 'restrict_violation';
  END IF;

  IF NEW.fence <> OLD.fence THEN -- a claim
    IF NEW.fence <> OLD.fence + 1 THEN
      RAISE EXCEPTION 'a claim advances the fence by exactly one' USING ERRCODE = 'restrict_violation';
    END IF;
    IF OLD."leaseExpiresAt" IS NOT NULL AND OLD."leaseExpiresAt" > clock_timestamp() THEN
      RAISE EXCEPTION 'processing job is leased by another worker' USING ERRCODE = 'restrict_violation';
    END IF;
    IF NEW."attemptId" IS NULL OR NEW."attemptId" IS NOT DISTINCT FROM OLD."attemptId" OR NEW."leaseOwner" IS NULL
       OR NEW."leaseExpiresAt" IS NULL OR NEW."leaseExpiresAt" <= clock_timestamp() OR NEW."attemptCount" > OLD."attemptCount" + 1 THEN
      RAISE EXCEPTION 'a claim needs a fresh attempt id and a live lease' USING ERRCODE = 'restrict_violation';
    END IF;
    IF (NEW.stage, NEW.intermediate, NEW."stageCompletedAt") IS DISTINCT FROM (OLD.stage, OLD.intermediate, OLD."stageCompletedAt") THEN
      RAISE EXCEPTION 'a claim cannot change the processing stage' USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN NEW;
  END IF;

  IF (NEW."attemptId", NEW."attemptCount", NEW."leaseOwner", NEW."leaseExpiresAt", NEW."heartbeatAt", NEW.stage, NEW.intermediate,
      NEW."stageCompletedAt", NEW."nextAttemptAt", NEW."lastErrorCode")
     IS DISTINCT FROM
     (OLD."attemptId", OLD."attemptCount", OLD."leaseOwner", OLD."leaseExpiresAt", OLD."heartbeatAt", OLD.stage, OLD.intermediate,
      OLD."stageCompletedAt", OLD."nextAttemptAt", OLD."lastErrorCode") THEN
    IF f IS NULL OR f <> OLD.fence::text OR OLD."leaseOwner" IS NULL OR OLD."leaseExpiresAt" IS NULL OR OLD."leaseExpiresAt" <= clock_timestamp() THEN
      RAISE EXCEPTION 'stale or missing processing fence' USING ERRCODE = 'restrict_violation';
    END IF;
    IF NEW."attemptId" IS DISTINCT FROM OLD."attemptId" OR NEW."attemptCount" <> OLD."attemptCount"
       OR (NEW."leaseOwner" IS NOT NULL AND NEW."leaseOwner" <> OLD."leaseOwner") THEN
      RAISE EXCEPTION 'attempt and lease owner change only with a claim' USING ERRCODE = 'restrict_violation';
    END IF;
    IF NEW.stage <> OLD.stage AND NOT ((OLD.stage = 'QUEUED' AND NEW.stage = 'NORMALISED') OR (OLD.stage = 'NORMALISED' AND NEW.stage = 'RENDERED')) THEN
      RAISE EXCEPTION 'illegal processing stage transition % -> %', OLD.stage, NEW.stage USING ERRCODE = 'restrict_violation';
    END IF;
    IF OLD.stage <> 'QUEUED' AND NEW.stage = OLD.stage AND (NEW.intermediate, NEW."stageCompletedAt") IS DISTINCT FROM (OLD.intermediate, OLD."stageCompletedAt") THEN
      RAISE EXCEPTION 'a verified intermediate is immutable' USING ERRCODE = 'restrict_violation';
    END IF;
  END IF;
  RETURN NEW;
END $$;

-- CardMedia guard (replaces HW4-B2's; every HW4-B2 rule is kept verbatim). New: the processing transitions (QUARANTINED -> PROCESSING/FAILED
-- and any change out of PROCESSING) need the current worker fence on the media's job with an unexpired lease, and READY additionally needs
-- the job to have reached the RENDERED stage (HW4-B4). Owner cancellation and every deletion path delete the row and are not affected.
CREATE OR REPLACE FUNCTION card_media_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE job_stage text;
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
    ELSE
      SELECT j.stage INTO job_stage FROM "HoloProcessingJob" j
       WHERE j."mediaId" = NEW.id AND j.fence::text = nullif(current_setting('mawica.holo_fence', true), '')
         AND j."leaseOwner" IS NOT NULL AND j."leaseExpiresAt" > clock_timestamp();
      IF NOT FOUND THEN
        RAISE EXCEPTION 'HoloWish processing transitions need the current worker fence' USING ERRCODE = 'restrict_violation';
      END IF;
      IF NEW."holoStatus" = 'READY' AND job_stage <> 'RENDERED' THEN
        RAISE EXCEPTION 'READY needs every processing stage to be complete' USING ERRCODE = 'restrict_violation';
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END $$;
