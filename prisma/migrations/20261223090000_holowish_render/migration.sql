-- HW4-B4: HoloWish render stage. No schema change: the job stages, fencing and the READY CHECK already exist (20261221090000,
-- 20261222090000). This adds one narrow guard for the transition into READY, on top of card_media_guard (which keeps every earlier rule:
-- fence, live lease, job stage RENDERED, verified facts, tier-bounded duration):
--
--   * publishedAttemptId must be the job's CURRENT attempt (the fenced attempt that rendered it), so a stale attempt's renditions can never
--     be recorded even by an otherwise valid transaction;
--   * renditions must be format "mawica.holo.v1" and every rendition key must be exactly <mediaId>/<publishedAttemptId>/<name>, with a
--     SHA-256 and a positive size, so READY can only point at objects of this media and this attempt;
--   * the media's sha256/byteSize are those of the primary rendition (holo.mp4).
CREATE OR REPLACE FUNCTION card_media_ready_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  job_attempt uuid;
  job_stage text;
  r record;
BEGIN
  SELECT "attemptId", stage INTO job_attempt, job_stage FROM "HoloProcessingJob" WHERE "mediaId" = NEW.id;
  IF job_stage IS DISTINCT FROM 'RENDERED' OR job_attempt IS NULL OR NEW."publishedAttemptId" IS DISTINCT FROM job_attempt THEN
    RAISE EXCEPTION 'READY must record the rendering attempt' USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW.renditions->>'format' IS DISTINCT FROM 'mawica.holo.v1' THEN
    RAISE EXCEPTION 'unknown rendition format' USING ERRCODE = 'restrict_violation';
  END IF;
  FOR r IN SELECT * FROM (VALUES ('holo', 'holo.mp4'), ('holoLight', 'holo-light.mp4'), ('flat', 'flat.mp4'), ('poster', 'poster.webp')) AS v(k, name) LOOP
    IF jsonb_typeof(NEW.renditions->r.k) IS DISTINCT FROM 'object'
       OR NEW.renditions->r.k->>'key' IS DISTINCT FROM format('%s/%s/%s', NEW.id, NEW."publishedAttemptId", r.name)
       OR coalesce(NEW.renditions->r.k->>'sha256', '') !~ '^[0-9a-f]{64}$'
       OR jsonb_typeof(NEW.renditions->r.k->'bytes') IS DISTINCT FROM 'number' OR (NEW.renditions->r.k->>'bytes')::numeric <= 0 THEN
      RAISE EXCEPTION 'rendition % does not belong to this media and attempt', r.k USING ERRCODE = 'restrict_violation';
    END IF;
  END LOOP;
  IF NEW.sha256 IS DISTINCT FROM NEW.renditions->'holo'->>'sha256' OR NEW."byteSize"::numeric IS DISTINCT FROM (NEW.renditions->'holo'->>'bytes')::numeric THEN
    RAISE EXCEPTION 'READY facts must describe the primary rendition' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER card_media_ready_guard BEFORE UPDATE ON "CardMedia" FOR EACH ROW
  WHEN (NEW."holoStatus" = 'READY' AND OLD."holoStatus" IS DISTINCT FROM 'READY')
  EXECUTE FUNCTION card_media_ready_guard();
