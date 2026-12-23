/**
 * The sender's choice as the form holds it (SP4). Client-safe and pure. Nothing is chosen to begin with: picking a mode is the consent, so
 * the form never picks one for the sender.
 */
import { IMAGE_SIZE, PLATES, PRIVATE_IMAGE, SURPRISE_IMAGE, type Plate } from "./artwork";
import type { ShareCopy, ShareMode } from "./copy";
import { sharePreviewSchema, type SharePreviewInput } from "./schema";
import { isVideoTemplateKey, type AnyTemplateKey } from "@/modules/templates/registry";
import { videoCardData } from "@/modules/templates/video-catalogue.data";
import type { VideoCardData } from "@/modules/templates/video-types";

export type ShareChoice = { mode: ShareMode | null; showSender: boolean; wish: string; includePhoto: boolean };
export const NO_CHOICE: ShareChoice = { mode: null, showSender: false, wish: "", includePhoto: false };
export const CHOOSE_FIRST = "Choose how your link looks before you continue.";

/** What is sent to the server, or the message to show. Only what the chosen mode may use is sent. */
export function toSharePreview(c: ShareChoice, hasPhoto: boolean): { ok: true; value: SharePreviewInput } | { ok: false; error: string } {
  if (!c.mode) return { ok: false, error: CHOOSE_FIRST };
  const r = sharePreviewSchema.safeParse(
    c.mode === "PERSONALISED" ? { mode: c.mode, wish: c.wish, includePhoto: c.includePhoto && hasPhoto, consent: true }
      : c.mode === "SURPRISE" ? { mode: c.mode, showSender: c.showSender, ...(c.showSender ? { consent: true } : {}) }
        : { mode: c.mode });
  return r.success ? { ok: true, value: r.data } : { ok: false, error: r.error.issues[0]?.message ?? CHOOSE_FIRST };
}

/** A choice kept with the draft while the sender signs in. Anything unexpected becomes "not chosen". */
export function readChoice(v: unknown): ShareChoice {
  if (!v || typeof v !== "object") return NO_CHOICE;
  const { mode, showSender, wish, includePhoto } = v as Record<string, unknown>;
  if (mode !== "PERSONALISED" && mode !== "SURPRISE" && mode !== "PRIVATE") return NO_CHOICE;
  return { mode, showSender: showSender === true, wish: typeof wish === "string" ? wish.slice(0, 200) : "", includePhoto: includePhoto === true };
}

export type PreviewArt = { src: string; plate: Plate | null };
/** The same picture the server would choose (image.ts), for drawing the preview in the browser. */
export function previewArt(mode: ShareMode, templateKey: AnyTemplateKey, copy: Pick<ShareCopy, "imageGreeting">): PreviewArt {
  if (mode === "SURPRISE") return { src: SURPRISE_IMAGE, plate: null };
  if (mode === "PERSONALISED") {
    if (isVideoTemplateKey(templateKey)) return { src: (videoCardData[templateKey] as VideoCardData).asset.share?.src ?? PRIVATE_IMAGE, plate: null };
    if (copy.imageGreeting) return { src: PLATES[templateKey].src, plate: PLATES[templateKey] };
  }
  return { src: PRIVATE_IMAGE, plate: null };
}

const EMOJI = /[\p{Extended_Pictographic}\p{Regional_Indicator}\p{Emoji_Modifier}\uFE0F\u20E3]\u200D?/gu;
/** The name roughly as the server draws it: no emoji, and nothing in a script its fonts lack. The server's own check is exact. */
export function previewName(name: string): string | null {
  const s = name.replace(EMOJI, "").replace(/\s+/g, " ").trim();
  if (!/[\p{L}\p{N}]/u.test(s)) return null;
  return /^[\p{Script=Latin}\p{Script=Sinhala}\p{Script=Tamil}\p{Script=Devanagari}\p{Script=Arabic}\p{Script=Common}\p{Script=Inherited}]+$/u.test(s) ? s : null;
}
/** Text size as a share of the picture's width, close to what the server's fitting gives. */
export function nameSize(s: string, room: number): number {
  const at = (n: number) => room / (0.55 * Math.max(1, n));
  const one = Math.min(104, at([...s].length));
  const px = one >= 62 ? one : Math.max(32, Math.min(80, at(Math.max(...s.split(/(?<=-)|\s+/u).map((w) => [...w].length)))));
  return (px / IMAGE_SIZE.width) * 100;
}
