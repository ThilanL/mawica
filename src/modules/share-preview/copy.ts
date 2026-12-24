/**
 * Words shown in link previews, per occasion (SP2). Pure and client-safe: the sender's live preview uses the same functions.
 *
 * Rules: neutral defaults only. Never invent a relationship ("from your son") or a personal feeling on the sender's behalf; those come
 * from the sender's own wish, or from `suggestions`, which are shown as ideas to tap and are never applied automatically.
 */
import { getTemplate, isVideoTemplateKey, type AnyTemplateKey } from "@/modules/templates/registry";
import { videoCardData } from "@/modules/templates/video-catalogue.data";

export const SHARE_OCCASIONS = [
  "christmas", "new-year", "birthday", "anniversary", "congratulations", "get-well-soon", "new-baby", "thank-you", "thinking-of-you", "encouragement", "any",
] as const;
export type ShareOccasion = (typeof SHARE_OCCASIONS)[number];
export type ShareMode = "PERSONALISED" | "SURPRISE" | "PRIVATE";

type OccasionCopy = {
  /** Greeting drawn on the image, before the recipient's name. */
  greeting: string;
  /** "A birthday surprise": the start of the title; " from {sender}" follows. */
  title: string;
  emoji: string;
  description: string;
  /** Start of the title when the artwork is hidden. */
  surprise: string;
  suggestions: readonly string[];
};

export const OCCASION_COPY: Record<ShareOccasion, OccasionCopy> = {
  christmas: { greeting: "Merry Christmas", title: "A Christmas card", emoji: "❤️", description: "Open your card for a little Christmas magic.", surprise: "A Christmas surprise", suggestions: ["Wish I could be there to give you a hug."] },
  "new-year": { greeting: "Happy New Year", title: "A New Year card", emoji: "✨", description: "Open your card to welcome the new year.", surprise: "A New Year surprise", suggestions: ["Here's to a wonderful year ahead."] },
  birthday: { greeting: "Happy Birthday", title: "A birthday surprise", emoji: "🎂", description: "A little something for your special day. Tap to open your card.", surprise: "A birthday surprise", suggestions: ["A little something to make your special day even brighter."] },
  anniversary: { greeting: "Happy Anniversary", title: "An anniversary card", emoji: "❤️", description: "Open your card to celebrate the day.", surprise: "An anniversary surprise", suggestions: ["Some feelings deserve more than a message."] },
  congratulations: { greeting: "Congratulations", title: "A congratulations card", emoji: "🎉", description: "Open your card to celebrate.", surprise: "A little celebration", suggestions: ["So proud of you."] },
  "get-well-soon": { greeting: "Get well soon", title: "A get well card", emoji: "🌻", description: "Open your card for a little sunshine.", surprise: "Something to brighten your day", suggestions: ["Thinking of you and sending a hug."] },
  "new-baby": { greeting: "Welcome, little one", title: "A new baby card", emoji: "🍼", description: "Open your card to celebrate.", surprise: "A new baby surprise", suggestions: ["So happy for you all."] },
  "thank-you": { greeting: "Thank you", title: "A thank you card", emoji: "💛", description: "Open your card.", surprise: "A little thank you", suggestions: ["It meant more than you know."] },
  "thinking-of-you": { greeting: "Thinking of you", title: "A card", emoji: "💛", description: "Someone is thinking of you. Open your card.", surprise: "A little surprise", suggestions: ["Sending you a hug from far away."] },
  encouragement: { greeting: "You've got this", title: "A card", emoji: "✨", description: "Open your card for a little encouragement.", surprise: "A little surprise", suggestions: ["I believe in you."] },
  any: { greeting: "A card for you", title: "A card", emoji: "✨", description: "Open your card for a little magic.", surprise: "A little surprise", suggestions: ["Made this just for you."] },
};

/** Exactly what every card has always shown: used for PRIVATE, for cards without settings and whenever anything is missing. */
export const GENERIC_COPY = { title: "A card for you | mawica.", description: "Someone made you a card on mawica. Open it for a little magic.", imageAlt: "A card made for you on mawica." } as const;

const isOccasion = (v: string): v is ShareOccasion => (SHARE_OCCASIONS as readonly string[]).includes(v);

/** From the template registry, so a new template works without a change here: category first, then tags, otherwise "any". */
export function occasionFor(key: AnyTemplateKey): ShareOccasion {
  if (isVideoTemplateKey(key)) {
    const v = videoCardData[key];
    return [v.category, ...v.tags].find((t): t is ShareOccasion => isOccasion(t)) ?? "any";
  }
  const slug = getTemplate(key).occasion.toLowerCase().replace(/\s+/g, "-");
  return isOccasion(slug) ? slug : "any";
}

export type ShareCopy = {
  title: string;
  description: string;
  imageAlt: string;
  /** Text to draw on the image, or null when nothing personal may be drawn. */
  imageGreeting: { greeting: string; name: string } | null;
};
export type ShareCopyInput = { mode: ShareMode; templateKey: AnyTemplateKey; recipientName: string; senderName: string; showSender: boolean; wish: string | null };

const generic = (): ShareCopy => ({ ...GENERIC_COPY, imageGreeting: null });

export function shareCopy(i: ShareCopyInput): ShareCopy {
  const c = OCCASION_COPY[occasionFor(i.templateKey)];
  if (i.mode === "SURPRISE") {
    const sender = i.showSender ? safeName(i.senderName) : null;
    return { title: sender ? `${c.surprise} from ${sender} 🎁` : `${c.surprise} is waiting for you 🎁`, description: "There's something inside. Tap to unwrap it.", imageAlt: "A gift, glowing as it opens.", imageGreeting: null };
  }
  if (i.mode !== "PERSONALISED") return generic();
  const recipient = safeName(i.recipientName), sender = safeName(i.senderName);
  if (!recipient || !sender) return generic();
  const video = isVideoTemplateKey(i.templateKey);
  const from = `${c.title} from ${sender} ${c.emoji}`;
  return {
    // Video artwork is served with its content credentials intact, so no name is drawn on it (SP1 decision A): the title carries it.
    title: video ? `${recipient}, ${from.charAt(0).toLowerCase()}${from.slice(1)}` : from,
    description: i.wish || c.description,
    imageAlt: video ? `${c.greeting}.` : `${c.greeting}, ${recipient}!`,
    imageGreeting: video ? null : { greeting: c.greeting, name: recipient },
  };
}

const URL_RE = /(?:https?:\/\/|www\.)\S+|\b[\p{L}\p{N}-]+\.(?:com|net|org|io|co|app|me|info|biz|xyz|link|shop|site|online|au|uk|lk|in|nz|ca|us)\b/iu;
const EMAIL_RE = /\S+@\S+\.\S+/;
/** Eight or more digits, however they are spaced or punctuated: a phone number, not a year or a date. */
const PHONE_RE = /(?:\p{Nd}[\s().+-]*){8,}/u;
/** Links, email addresses and phone numbers never appear in a public preview. */
export const hasContactDetails = (s: string) => EMAIL_RE.test(s) || URL_RE.test(s) || PHONE_RE.test(s);

/** A name as it may be shown publicly, or null when it is empty or holds contact details. */
function safeName(raw: string): string | null {
  const s = raw.replace(/\s+/g, " ").trim();
  return s && !hasContactDetails(s) ? s : null;
}
