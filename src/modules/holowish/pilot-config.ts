/**
 * HoloWish private production pilot: configuration (HW8-C pilot). TEMPORARY. Pure and dependency-free, so the web app and the worker decide
 * the same way. Everything fails closed: a missing, malformed or expired setting means no pilot, for anyone.
 *
 *  MAWICA_HOLOWISH_PILOT          exactly "on". The kill switch: any other value closes creation, upload and processing at once.
 *  MAWICA_HOLOWISH_PILOT_ACCOUNT  "<user id>:<email>", exactly ONE account. Both must match the signed-in user, and the email must be
 *                                 verified. From Key Vault (secret holowish-pilot-account): never committed, logged or sent to a browser.
 *  MAWICA_HOLOWISH_PILOT_UNTIL    last day (YYYY-MM-DD, UTC), at most 90 days ahead: the pilot ends by itself.
 *  MAWICA_HOLOWISH_PILOT_SHARING  "on" lets anyone with the link watch the pilot account's published cards. Off unless separately approved.
 *
 * Being the pilot account grants HoloWish only: no administrator, billing or wallet right is derived from it.
 */
type Env = Record<string, string | undefined>;
export type PilotAccount = { userId: string; email: string };
export type PilotUser = { id?: string; email: string; emailVerified: boolean };

export const HOLOWISH_PRODUCTION_ORIGIN = "https://www.mawica.com";
export const PILOT_MAX_DAYS = 90;
const ACCOUNT_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):([^\s@,:;]+@[^\s@,:;]+\.[^\s@,:;]+)$/;

/** The one configured account, or null. A list, a bare email or a bare id is not valid. */
export function pilotAccount(env: Env = process.env): PilotAccount | null {
  const m = ACCOUNT_RE.exec((env.MAWICA_HOLOWISH_PILOT_ACCOUNT ?? "").trim().toLowerCase());
  return m ? { userId: m[1], email: m[2] } : null;
}

/** True when `user` is the configured pilot account (id AND verified email). Independent of the kill switch and the end date. */
export function isPilotAccount(user: PilotUser | null | undefined, env: Env = process.env): boolean {
  const a = pilotAccount(env);
  return !!a && !!user && user.emailVerified === true && user.id?.toLowerCase() === a.userId && user.email.trim().toLowerCase() === a.email;
}

function withinPeriod(env: Env, now: number): boolean {
  const day = env.MAWICA_HOLOWISH_PILOT_UNTIL?.trim() ?? "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  const start = Date.parse(`${day}T00:00:00.000Z`);
  if (Number.isNaN(start) || new Date(start).toISOString().slice(0, 10) !== day) return false; // 2027-02-31 is not a date
  return now < start + 86_400_000 && start - now <= PILOT_MAX_DAYS * 86_400_000;
}

/** Creation, upload and processing may run for the pilot account. The caller has already established that this is production. */
export function pilotSwitchOpen(env: Env = process.env, now?: number): boolean {
  return env.MAWICA_HOLOWISH_PILOT === "on" && env.NEXT_PUBLIC_SITE_URL === HOLOWISH_PRODUCTION_ORIGIN && pilotAccount(env) !== null && withinPeriod(env, now ?? Date.now()); // the clock is read last: prerendered pages must not read it
}

/** May `viewer` see this published pilot card? The pilot account always; other people only once sharing is separately switched on. */
export function pilotViewerAllowed(viewer: PilotUser | null, ownerId: string | null, env: Env = process.env): boolean {
  if (isPilotAccount(viewer, env)) return true;
  return env.MAWICA_HOLOWISH_PILOT_SHARING === "on" && ownerId !== null && ownerId.toLowerCase() === pilotAccount(env)?.userId;
}
