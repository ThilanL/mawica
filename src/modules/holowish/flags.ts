import { isPilotAccount, pilotAccount, pilotSwitchOpen, pilotViewerAllowed, type PilotUser } from "./pilot-config";

/**
 * HoloWish feature gates (HW4-B2). Four separate controls, all fail closed except playback (see below):
 *
 *  - uploads     new personalised-video uploads (initiate, chunk, complete). Runtime switch MAWICA_HOLOWISH_UPLOADS = exactly "on". In
 *                production ALSO only while the private pilot is open (pilot-config.ts), and then for the one pilot account only.
 *  - processing  the isolated worker (HW4-B3) and queue notifications. MAWICA_HOLOWISH_PROCESSING = exactly "on"; in production also only
 *                while the private pilot is open, and the worker claims the pilot account's jobs only.
 *  - publishing  new HoloWish cards (HW4-B5; staging testers HW8-B). MAWICA_HOLOWISH_PUBLISHING = exactly "on", AND EITHER
 *                  local: the site URL is http://localhost / 127.0.0.1 (unset only outside a production build), OR
 *                  staging: the site URL is exactly https://staging.mawica.com AND MAWICA_HOLOWISH_STAGING_TESTERS is a valid, non-empty list.
 *                NEVER in production (refused in code): the ordinary publishing path (wallet, templates/availability.ts) stays closed there
 *                even during the pilot, whose cards are published by pilot.ts instead. On staging every HoloWish surface (offer, upload, publish) is further limited per
 *                request to the email-verified testers on that list (holowishTesterAllowed); everyone else sees no HoloWish at all.
 *  - playback    serving ALREADY-PUBLISHED HoloWish cards (HW4-B6). Deliberately independent of publishing so that stopping new publishing
 *                can never break greetings people have already received. Open unless MAWICA_HOLOWISH_PLAYBACK is "off"; any value other
 *                than unset, "on" or "off" is treated as a misconfiguration and closes it. In production it is further limited per viewer
 *                (holowishViewerAllowed): the pilot account, or anyone with the link once pilot sharing is separately switched on.
 *
 * Owner-only status and cancellation are NOT gated: a customer can always see and delete their own media, even after uploads close.
 * The existing photo route /api/media keeps refusing video in every state (src/modules/media/validate.ts): HoloWish never reuses it.
 */
export type HoloEnv = Record<string, string | undefined>;
export type HoloEnvironment = "local" | "staging" | "production";

export const HOLOWISH_GATES = Object.freeze({
  /**
   * Where new HoloWish card publishing can ever open: local test environments, and staging for allowlisted testers only (HW8-B). Production
   * stays closed in code; opening it is a reviewed code change with owner approval, never configuration. (The private pilot does not use it.)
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
  return exactlyOn(env.MAWICA_HOLOWISH_UPLOADS) && (holowishEnvironment(env) !== "production" || pilotSwitchOpen(env));
}

export function holowishProcessingOpen(env: HoloEnv = process.env): boolean {
  return exactlyOn(env.MAWICA_HOLOWISH_PROCESSING) && (holowishEnvironment(env) !== "production" || pilotSwitchOpen(env));
}

/** Production: the only account whose jobs the worker may claim ("none" when the pilot is not configured). Elsewhere null: no restriction. */
export function holowishProcessingOwner(env: HoloEnv = process.env): string | null {
  return holowishEnvironment(env) === "production" ? pilotAccount(env)?.userId ?? "00000000-0000-0000-0000-000000000000" : null;
}

/** May THIS user create HoloWish cards under the private production pilot right now? Never true outside production. */
export function holowishPilotAllowed(user: PilotUser | null, env: HoloEnv = process.env): boolean {
  return holowishEnvironment(env) === "production" && pilotSwitchOpen(env) && isPilotAccount(user, env);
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
 * on MAWICA_HOLOWISH_STAGING_TESTERS. Production: only the private pilot account, while the pilot is open. Recipients are checked by
 * holowishViewerAllowed, not here.
 */
export function holowishTesterAllowed(user: PilotUser | null, env: HoloEnv = process.env): boolean {
  const where = holowishEnvironment(env);
  if (where === "local") return true;
  if (where !== "staging") return holowishPilotAllowed(user, env);
  const testers = holowishStagingTesters(env);
  return !!user && user.emailVerified && testers !== null && testers.has(user.email.trim().toLowerCase());
}

export function holowishPlaybackOpen(env: HoloEnv = process.env): boolean {
  const v = env.MAWICA_HOLOWISH_PLAYBACK;
  return v === undefined || v === "on";
}

/**
 * May this viewer watch a published HoloWish card? Playback must be open. Local and staging: anyone with the link. Production (pilot): the
 * pilot account, signed in; other people only when MAWICA_HOLOWISH_PILOT_SHARING is "on". The pilot kill switch does not affect playback.
 */
export function holowishViewerAllowed(viewer: PilotUser | null, ownerId: string | null, env: HoloEnv = process.env): boolean {
  return holowishPlaybackOpen(env) && (holowishEnvironment(env) !== "production" || pilotViewerAllowed(viewer, ownerId, env));
}
