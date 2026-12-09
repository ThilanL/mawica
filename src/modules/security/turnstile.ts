import { registrationMode } from "@/modules/registration/mode";

/**
 * Cloudflare Turnstile bot check on the "send me a code" step (public registration).
 *
 * Configuration (runtime, no rebuild): TURNSTILE_SITE_KEY (public, rendered into the sign-in page) and TURNSTILE_SECRET_KEY
 * (server only, Key Vault). Production in public registration mode REQUIRES both: without them no code is sent (fail closed),
 * so opening registration can never silently drop the bot check. Elsewhere the check runs only when both keys are set.
 *
 * The token is verified server-side (siteverify) with the client IP, the expected hostname and the expected action.
 * A network error, a timeout or an unexpected answer counts as a failure: never a pass.
 *
 * TURNSTILE_ENABLED (server-only runtime setting, approved deployment configuration): the exact value "0" turns the whole check off
 * (no widget, no siteverify, and public registration no longer requires it). Unset, "1" or any other value keeps it on, so a missing
 * or mistyped setting can never weaken the check. No request field, header or cookie can influence it. Deferred at launch (10 Dec
 * 2026, owner decision): docs/launch/turnstile-deferral.md.
 */
export const TURNSTILE_ACTION = "send-code";
export const TURNSTILE_VERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const MAX_TOKEN = 2048;

type Env = Record<string, string | undefined>;
export type TurnstileConfig = { siteKey: string; secret: string };

/** False only for the exact server setting TURNSTILE_ENABLED=0 (explicitly deferred). Everything else: on. */
export function turnstileEnabled(env: Env = process.env): boolean {
  return env.TURNSTILE_ENABLED?.trim() !== "0";
}

export function turnstileConfig(env: Env = process.env): TurnstileConfig | null {
  const siteKey = env.TURNSTILE_SITE_KEY?.trim();
  const secret = env.TURNSTILE_SECRET_KEY?.trim();
  return siteKey && secret ? { siteKey, secret } : null;
}

/** True when sends must pass the check: production in public mode, or explicitly forced (MAWICA_TURNSTILE_REQUIRED=1). */
export function turnstileRequired(env: Env = process.env): boolean {
  if (!turnstileEnabled(env)) return false;
  if (env.MAWICA_TURNSTILE_REQUIRED?.trim() === "1") return true;
  return env.MAWICA_DEPLOY_ENV?.trim() === "production" && registrationMode(env) === "public";
}

/** The public site key for the sign-in page, or null when the widget should not be shown. */
export function turnstileSiteKey(env: Env = process.env): string | null {
  if (!turnstileEnabled(env)) return null;
  return turnstileConfig(env)?.siteKey ?? null;
}

export type TurnstileDecision = "disabled" | "skip" | "pass" | "fail" | "unavailable";
export type TurnstileReason = "disabled" | "not_configured" | "token_shape" | "http" | "not_success" | "action" | "hostname" | "network" | "ok";
/** One structured line per check. Fixed codes only: never the token, the secret, the IP, the hostname value or an email address. */
export type TurnstileLog = { event: "turnstile.verify"; outcome: TurnstileDecision; reason: TurnstileReason; errorCodes?: string[]; ms?: number };
const defaultLog = (l: TurnstileLog) => console.info(JSON.stringify(l));
/** Cloudflare's documented error codes are short kebab-case words; anything else is dropped rather than logged. */
const errorCodes = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((c): c is string => typeof c === "string" && /^[a-z0-9-]{1,40}$/.test(c)).slice(0, 5) : [];

/**
 * "disabled": TURNSTILE_ENABLED=0 (server setting). "skip": not configured and not required. "unavailable": required but not
 * configured (refuse to send). "pass"/"fail": the siteverify outcome.
 */
export async function checkTurnstile(
  token: unknown,
  ip: string,
  opts: { env?: Env; fetchImpl?: typeof fetch; expectedHostname?: string | null; timeoutMs?: number; log?: (l: TurnstileLog) => void } = {},
): Promise<TurnstileDecision> {
  const env = opts.env ?? process.env;
  const log = opts.log ?? defaultLog;
  const done = (outcome: TurnstileDecision, reason: TurnstileReason, extra: Partial<TurnstileLog> = {}) => {
    log({ event: "turnstile.verify", outcome, reason, ...extra });
    return outcome;
  };
  if (!turnstileEnabled(env)) return done("disabled", "disabled");
  const cfg = turnstileConfig(env);
  if (!cfg) return turnstileRequired(env) ? done("unavailable", "not_configured") : "skip";
  if (typeof token !== "string" || token.length === 0 || token.length > MAX_TOKEN) return done("fail", "token_shape");

  const form = new URLSearchParams({ secret: cfg.secret, response: token });
  if (ip && ip !== "unknown") form.set("remoteip", ip);
  const doFetch = opts.fetchImpl ?? fetch;
  const started = Date.now();
  try {
    const res = await doFetch(TURNSTILE_VERIFY_URL, {
      method: "POST",
      body: form,
      signal: AbortSignal.timeout(opts.timeoutMs ?? 5000),
    });
    const ms = Date.now() - started;
    if (!res.ok) return done("fail", "http", { ms });
    const data = (await res.json()) as { success?: unknown; hostname?: unknown; action?: unknown; "error-codes"?: unknown };
    if (data.success !== true) return done("fail", "not_success", { errorCodes: errorCodes(data["error-codes"]), ms });
    if (data.action !== TURNSTILE_ACTION) return done("fail", "action", { ms });
    const host = opts.expectedHostname === undefined ? expectedHost(env) : opts.expectedHostname;
    if (host && data.hostname !== host) return done("fail", "hostname", { ms });
    return done("pass", "ok", { ms });
  } catch {
    return done("fail", "network", { ms: Date.now() - started });
  }
}

function expectedHost(env: Env): string | null {
  const base = env.BETTER_AUTH_URL ?? env.NEXT_PUBLIC_SITE_URL;
  if (!base || env.MAWICA_DEPLOY_ENV?.trim() !== "production") return null; // tests and staging: Cloudflare test keys answer "example.com"
  try { return new URL(base).hostname; } catch { return null; }
}
