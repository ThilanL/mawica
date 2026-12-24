import { removeInvisible } from "@/lib/clean-text";
import { z } from "zod";
import { MUSIC_TRACK_IDS } from "@/modules/music/catalogue";
import { sharePreviewSchema } from "@/modules/share-preview/schema";
import { CARD_TEMPLATE_KEYS } from "@/modules/templates/registry";

export const LIMITS = { name: 40, message: 500 } as const;

// Strip control chars (keeps \n in messages), collapse odd whitespace, trim.
const clean = (multiline: boolean) => (s: string) =>
  removeInvisible(s.normalize("NFC"))
    .replace(multiline ? /[\u0000-\u0009\u000B-\u001F\u007F-\u009F]/g : /[\u0000-\u001F\u007F-\u009F]/g, "")
    .replace(multiline ? /\n{3,}/g : /\s+/g, multiline ? "\n\n" : " ")
    .trim();

const name = (label: string) =>
  z.string({ error: `${label} is required` }).transform(clean(false)).pipe(z.string().min(1, `${label} is required`).max(LIMITS.name, `${label} must be ${LIMITS.name} characters or fewer`));

export const createCardSchema = z.object({
  templateKey: z.enum(CARD_TEMPLATE_KEYS, { error: "Choose a card" }), // HoloWish keys parse here; availability.ts decides whether they may be published
  recipientName: name("Recipient name"),
  senderName: name("Your name"),
  message: z
    .string({ error: "Message is required" })
    .transform(clean(true))
    .pipe(z.string().min(1, "Message is required").max(LIMITS.message, `Message must be ${LIMITS.message} characters or fewer`)),
  /** A photo the signed-in owner uploaded earlier (premium cinematic card only; checked on the server inside the publish transaction). */
  mediaId: z.uuid().optional(),
  /**
   * Curated soundtrack id (including "none"). Required on every new publish/schedule so the row never relies on the
   * historical null fallback. External URLs are rejected by the enum.
   */
  musicTrackId: z.enum(MUSIC_TRACK_IDS, { error: "Choose background music" }),
  /** How the link looks when shared (SP4). Absent: the generic preview. Never part of the publish fingerprint or the credit rules. */
  sharePreview: sharePreviewSchema.optional(),
  /** Honeypot: real users never fill this */
  website: z.string().max(200).optional().default(""),
});

export type CreateCardInput = z.infer<typeof createCardSchema>;

export const reportSchema = z.object({
  reason: z.enum(["INAPPROPRIATE", "HARASSMENT", "SPAM", "OTHER"], { error: "Choose a reason" }),
  details: z.string().transform((s) => s.replace(/[\u0000-\u001F\u007F-\u009F]/g, " ").trim()).pipe(z.string().max(300)).optional(),
});

export const SLUG_RE = /^[2-9a-hjkmnp-z]{12}$/;
