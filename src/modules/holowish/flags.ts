/**
 * HoloWish feature gates (HW4-B2). Four separate controls, all fail closed except playback (see below):
 *
 *  - uploads     new personalised-video uploads (initiate, chunk, complete). Runtime switch MAWICA_HOLOWISH_UPLOADS = exactly "on", and
 *                NEVER in production in this phase: the production refusal is in code, so no configuration can open it.
 *  - processing  the isolated worker (HW4-B3) and queue notifications. MAWICA_HOLOWISH_PROCESSING = exactly "on"; never in production.
 *  - publishing  new HoloWish cards (HW4-B5; staging testers HW8-B). MAWICA_HOLOWISH_PUBLISHING = exactly "on", AND EITHER
 *                  local: the site URL is http://localhost / 127.0.0.1 (unset only outside a production build), OR
 *                  staging: the site URL is exactly https://staging.mawica.com AND MAWICA_HOLOWISH_STAGING_TESTERS is a valid, non-empty list.
 *                NEVER in production (refused in code). On staging every HoloWish surface (offer, upload, publish) is further limited per
 *                request to the email-verified testers on that list (holowishTesterAllowed); everyone else sees no HoloWish at all.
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
   * Where new HoloWish card publishing can ever open: local test environments, and staging for allowlisted testers only (HW8-B). Production
   * stays closed in code; opening it is a reviewed code change with owner approval, never configuration.
   */
  publishing: "local-and-staging-testers",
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

/** The staging origin (same value as STAGING_ORIGIN in billing/staging-sandbox.ts; a test keeps them equal). */
export const HOLOWISH_STAGING_ORIGIN = "https://staging.mawica.com";
const EMAIL_RE = /^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/;

/**
 * HW8-B: the staging tester allowlist, MAWICA_HOLOWISH_STAGING_TESTERS (comma-separated emails, compared case-insensitively). Null when it is
 * missing, empty or contains anything that is not an email: a malformed list refuses everyone rather than guessing.
 */
export function holowishStagingTesters(env: HoloEnv = process.env): Set<string> | null {
  const items = (env.MAWICA_HOLOWISH_STAGING_TESTERS ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (items.length === 0 || !items.every((e) => EMAIL_RE.test(e))) return null;
  return new Set(items);
}

export function holowishPublishingOpen(env: HoloEnv = process.env): boolean {
  if (!exactlyOn(env.MAWICA_HOLOWISH_PUBLISHING)) return false;
  const where = holowishEnvironment(env);
  const site = env.NEXT_PUBLIC_SITE_URL;
  if (where === "staging") return site === HOLOWISH_STAGING_ORIGIN && holowishStagingTesters(env) !== null;
  if (where !== "local") return false;
  return site === undefined || site === "" ? env.NODE_ENV !== "production" : LOCAL_SITE_RE.test(site);
}

/**
 * HW8-B: may THIS user see and use HoloWish here? Local: yes (the environment gates above still apply). Staging: only an email-verified user
 * on MAWICA_HOLOWISH_STAGING_TESTERS. Production: never. Recipients of an already-published card need no account and are not checked here.
 */
export function holowishTesterAllowed(user: { email: string; emailVerified: boolean } | null, env: HoloEnv = process.env): boolean {
  const where = holowishEnvironment(env);
  if (where === "local") return true;
  if (where !== "staging") return false;
  const testers = holowishStagingTesters(env);
  return !!user && user.emailVerified && testers !== null && testers.has(user.email.trim().toLowerCase());
}

export function holowishPlaybackOpen(env: HoloEnv = process.env): boolean {
  const v = env.MAWICA_HOLOWISH_PLAYBACK;
  return v === undefined || v === "on";
}
