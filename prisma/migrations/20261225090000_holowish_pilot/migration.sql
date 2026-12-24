-- HW8-C private production pilot (temporary): the pilot's own append-only usage record. Additive: one table; no existing row, column, wallet,
-- pass, ledger or billing object is touched. Application versions that do not know this table ignore it.
CREATE TABLE "HoloPilotUse" (
    "id" BIGSERIAL NOT NULL,
    "userId" UUID NOT NULL,
    "kind" VARCHAR(10) NOT NULL,
    "mediaId" UUID NOT NULL,
    "cardId" UUID,
    "requestKey" VARCHAR(64) NOT NULL,
    "requestHash" VARCHAR(64) NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "HoloPilotUse_pkey" PRIMARY KEY ("id"),
    CONSTRAINT holo_pilot_use_kind CHECK ((kind = 'UPLOAD' AND "cardId" IS NULL) OR (kind = 'CARD' AND "cardId" IS NOT NULL))
);

CREATE UNIQUE INDEX "HoloPilotUse_userId_kind_requestKey_key" ON "HoloPilotUse"("userId", "kind", "requestKey");
CREATE INDEX "HoloPilotUse_userId_kind_createdAt_idx" ON "HoloPilotUse"("userId", "kind", "createdAt");
ALTER TABLE "HoloPilotUse" ADD CONSTRAINT "HoloPilotUse_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Append-only: a recorded use is never rewritten. Rows go only with the account itself (cascade).
CREATE FUNCTION holo_pilot_use_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'HoloPilotUse is append-only' USING ERRCODE = 'check_violation';
END $$;
CREATE TRIGGER holo_pilot_use_append_only BEFORE UPDATE ON "HoloPilotUse" FOR EACH ROW EXECUTE FUNCTION holo_pilot_use_append_only();
