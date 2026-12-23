-- SP2: per-card sharing preview settings. Additive: one enum and one table; no existing row or column is touched. A card without a row
-- keeps the generic preview, and application versions that do not know this table ignore it.
CREATE TYPE "SharePreviewMode" AS ENUM ('PERSONALISED', 'SURPRISE', 'PRIVATE');

CREATE TABLE "CardSharePreview" (
    "cardId" UUID NOT NULL,
    "mode" "SharePreviewMode" NOT NULL,
    "showSender" BOOLEAN NOT NULL DEFAULT false,
    "wish" VARCHAR(120),
    "includePhoto" BOOLEAN NOT NULL DEFAULT false,
    "consentVersion" VARCHAR(20),
    "consentAt" TIMESTAMPTZ(3),
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "CardSharePreview_pkey" PRIMARY KEY ("cardId"),
    -- Each mode can hold only what it is allowed to show.
    CONSTRAINT card_share_preview_mode CHECK (
         (mode = 'PERSONALISED' AND "showSender")
      OR (mode = 'SURPRISE' AND wish IS NULL AND NOT "includePhoto")
      OR (mode = 'PRIVATE' AND NOT "showSender" AND wish IS NULL AND NOT "includePhoto")),
    -- Nothing personal without recorded consent.
    CONSTRAINT card_share_preview_consent CHECK (NOT "showSender" OR ("consentAt" IS NOT NULL AND "consentVersion" IS NOT NULL)),
    CONSTRAINT card_share_preview_version CHECK (version >= 1)
);

ALTER TABLE "CardSharePreview" ADD CONSTRAINT "CardSharePreview_cardId_fkey" FOREIGN KEY ("cardId") REFERENCES "Card"("id") ON DELETE CASCADE ON UPDATE CASCADE;
