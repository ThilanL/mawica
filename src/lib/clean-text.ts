/**
 * Removes characters nobody can see from text people type: zero-width spaces, direction overrides and byte-order marks. The two joiners
 * (U+200C, U+200D) are kept between letters or emoji, because Sinhala conjuncts such as ශ්‍රී, some Persian and Indic spellings, and combined
 * emoji such as family groups are wrong without them. Anywhere else a joiner is only an invisible character, so it goes. Client-safe.
 */
const UNSEEN = /[\u200B\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;
const STRAY_JOINERS = /(?<![\p{L}\p{M}\p{Extended_Pictographic}\p{Emoji_Modifier}])[\u200C\u200D]+|[\u200C\u200D]+(?![\p{L}\p{M}\p{Extended_Pictographic}\u200C\u200D])/gu;
const REPEATED_JOINERS = /([\u200C\u200D])[\u200C\u200D]+/g;

export const removeInvisible = (s: string) => s.replace(UNSEEN, "").replace(REPEATED_JOINERS, "$1").replace(STRAY_JOINERS, "");
