import { removeInvisible } from "@/lib/clean-text";
import { z } from "zod";
import { hasContactDetails } from "./copy";

export const WISH_MAX = 120;
/** Identifies the disclosure text below. Change it whenever the text changes: it is stored with each sender's consent. */
export const CONSENT_VERSION = "2026-12-24.2";
/** True whatever is chosen; also what is shown when the preview holds nothing personal. */
export const KEPT_TEXT = "Messaging apps may keep the preview even if the card is later removed.";
export const CONSENT_TEXT = `Anyone who sees this link can see these names, and any wish or photo you add here. ${KEPT_TEXT}`;

const cleanWish = (s: string) => removeInvisible(s.normalize("NFC")).replace(/[\u0000-\u001F\u007F-\u009F\u2028\u2029]/g, " ").replace(/\s+/g, " ").trim();

const wish = z.string().max(1000).transform(cleanWish)
  .pipe(z.string().max(WISH_MAX, `Your wish must be ${WISH_MAX} characters or fewer`).refine((s) => !hasContactDetails(s), "Please leave out links, email addresses and phone numbers"))
  .transform((s) => s || null);

/** Each mode accepts only what it may show; `consent: true` is required before anything personal is public. */
export const sharePreviewSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("PERSONALISED"), wish: wish.nullish().transform((v) => v ?? null), includePhoto: z.boolean().default(false), consent: z.literal(true) }).strict(),
  z.object({ mode: z.literal("SURPRISE"), showSender: z.boolean().default(false), consent: z.literal(true).optional() }).strict()
    .refine((v) => !v.showSender || v.consent === true, { message: "Confirm that your name may be shown", path: ["consent"] }),
  z.object({ mode: z.literal("PRIVATE") }).strict(),
]);
export type SharePreviewInput = z.infer<typeof sharePreviewSchema>;
