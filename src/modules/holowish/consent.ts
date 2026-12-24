/**
 * HoloWish upload consent (HW4-B2). The version and the server-side acceptance time are stored on the media row and cannot change afterwards
 * (database trigger). A new wording means a new version string; old rows keep the version their owner accepted.
 *
 * STATUS: DRAFT wording supplied by the owner, PENDING PRIVACY AND LEGAL REVIEW. It must be reviewed before any public HoloWish release
 * (HW4-B1 decision D6). Uploads are closed in production in code until then (flags.ts).
 */
export const HOLO_CONSENT = Object.freeze({
  version: "holowish-consent-2026-12-draft-1",
  status: "PENDING_PRIVACY_AND_LEGAL_REVIEW",
  text:
    "I confirm that I have permission to use and share this video, including any people, audio and music it contains. " +
    "I understand that Mawica will process this video to create a personalised hologram-style greeting and store the resulting media " +
    "to deliver my card.",
} as const);

export type HoloConsentInput = { version: string; accepted: boolean };

/** Only the current version, explicitly accepted, is valid. */
export const isCurrentConsent = (c: HoloConsentInput | undefined | null): boolean => !!c && c.accepted === true && c.version === HOLO_CONSENT.version;
