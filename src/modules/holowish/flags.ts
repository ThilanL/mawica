/**
 * HoloWish feature gates (HW4-B2). Four separate controls, all fail closed except playback (see below):
 *
 *  - uploads     new personalised-video uploads (initiate, chunk, complete). Runtime switch MAWICA_HOLOWISH_UPLOADS = exactly "on", and
 *                NEVER in production in this phase: the production refusal is in code, so no configuration can open it.
 *  - processing  the isolated worker (HW4-B3) and queue notifications. MAWICA_HOLOWISH_PROCESSING = exactly "on"; never in production.
 *  - publishing  new HoloWish cards (HW4-B5). LOCAL TEST ENVIRONMENTS ONLY: MAWICA_HOLOWISH_PUBLISHING = exactly "on", AND the environment is
 *                local (never staging or production, refused in code), AND the site URL is http://localhost / 127.0.0.1 (unset only outside a
 *                production build). A production or staging container always has its real https site URL, so no configuration opens it there.
 *  - playback    serving ALREADY-PUBLISHED HoloWish cards (HW4-B6). Deliberately independent of publishing so that stopping new publishing
 *                can never break greetings people have already received. Open unless MAWICA_HOLOWISH_PLAYBACK is "off"; any value other
 *                than unset, "on" or "off" is treated as a misconfiguration and closes it.
 *
 * Owner-only status and cancellation are NOT gated: a customer can always see and delete their own media, even after uploads close.
 * The existing photo route /api/media keeps refusing video in every state (src/modules/media/validate.ts): HoloWish never reuses it.
 */
export type HoloEnv = Record<string, string | undefined>;
export type HoloEnvironment = "local" | "staging" | "production";

export const HOLOWISH_GATES = Object.freeze({
  /**
   * Where new HoloWish card publishing can ever open (HW4-B5). Staging and production stay closed in code; widening this is a reviewed code
   * change (and the final Premium-only entitlement rule is a later phase), never configuration.
   */
  publishing: "local-test-only",
} as const);

/**
 * Where this process runs, failing closed: MAWICA_DEPLOY_ENV "staging" or "local" when set; unset counts as local ONLY outside a production
 * build (NODE_ENV !== "production"). Anything else, including a typo, is production.
 */
export function holowishEnvironment(env: HoloEnv = process.env): HoloEnvironment {
  const d = env.MAWICA_DEPLOY_ENV?.trim();
  if (d === "staging") return "staging";
  if (d === "local") return "local";
  if (!d && env.NODE_ENV !== "production") return "local";
  return "production";
}

const exactlyOn = (v: string | undefined) => v === "on";

export function holowishUploadsOpen(env: HoloEnv = process.env): boolean {
  return holowishEnvironment(env) !== "production" && exactlyOn(env.MAWICA_HOLOWISH_UPLOADS);
}

export function holowishProcessingOpen(env: HoloEnv = process.env): boolean {
  return holowishEnvironment(env) !== "production" && exactlyOn(env.MAWICA_HOLOWISH_PROCESSING);
}

const LOCAL_SITE_RE = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\/?$/;

export function holowishPublishingOpen(env: HoloEnv = process.env): boolean {
  if (holowishEnvironment(env) !== "local") return false;
  if (!exactlyOn(env.MAWICA_HOLOWISH_PUBLISHING)) return false;
  const site = env.NEXT_PUBLIC_SITE_URL;
  return site === undefined || site === "" ? env.NODE_ENV !== "production" : LOCAL_SITE_RE.test(site);
}

export function holowishPlaybackOpen(env: HoloEnv = process.env): boolean {
  const v = env.MAWICA_HOLOWISH_PLAYBACK;
  return v === undefined || v === "on";
}
