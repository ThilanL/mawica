import { registrationMode } from "@/modules/registration/mode";

/**
 * Cloudflare Turnstile bot check on the "send me a code" step (public registration).
 *
 * Configuration (runtime, no rebuild): TURNSTILE_SITE_KEY (public, rendered into the sign-in page) and TURNSTILE_SECRET_KEY
 * (server only, Key Vault). Production in public registration mode REQUIRES both: without them no code is sent (fail closed),
 * so opening registration can never silently drop the bot check. Elsewhere the check runs only when both keys are set.
 *
 * The token is verified server-side (siteverify) with the client IP, the expected hostname and the expected action.
 * A network error, a timeout or an unexpected answer counts as a failure.
 */
export const TURNSTILE_ACTION = "send-code";
export const TURNSTILE_VERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const MAX_TOKEN = 2048;

type Env = Record<string, string | undefined>;
export type TurnstileConfig = { siteKey: string; secret: string };

export function turnstileConfig(env: Env = process.env): TurnstileConfig | null {
  const siteKey = env.TURNSTILE_SITE_KEY?.trim();
  const secret = env.TURNSTILE_SECRET_KEY?.trim();
  return siteKey && secret ? { siteKey, secret } : null;
}

/** True when sends must pass the check: production in public mode, or explicitly forced (MAWICA_TURNSTILE_REQUIRED=1). */
export function turnstileRequired(env: Env = process.env): boolean {
  if (env.MAWICA_TURNSTILE_REQUIRED?.trim() === "1") return true;
  return env.MAWICA_DEPLOY_ENV?.trim() === "production" && registrationMode(env) === "public";
}

/** The public site key for the sign-in page, or null when the widget should not be shown. */
export function turnstileSiteKey(env: Env = process.env): string | null {
  return turnstileConfig(env)?.siteKey ?? null;
}

export type TurnstileDecision = "skip" | "pass" | "fail" | "unavailable";

/**
 * "skip": not configured and not required. "unavailable": required but not configured (refuse to send).
 * "pass"/"fail": the siteverify outcome.
 */
export async function checkTurnstile(
  token: unknown,
  ip: string,
  opts: { env?: Env; fetchImpl?: typeof fetch; expectedHostname?: string | null; timeoutMs?: number } = {},
): Promise<TurnstileDecision> {
  const env = opts.env ?? process.env;
  const cfg = turnstileConfig(env);
  if (!cfg) return turnstileRequired(env) ? "unavailable" : "skip";
  if (typeof token !== "string" || token.length === 0 || token.length > MAX_TOKEN) return "fail";

  const form = new URLSearchParams({ secret: cfg.secret, response: token });
  if (ip && ip !== "unknown") form.set("remoteip", ip);
  const doFetch = opts.fetchImpl ?? fetch;
  try {
    const res = await doFetch(TURNSTILE_VERIFY_URL, {
      method: "POST",
      body: form,
      signal: AbortSignal.timeout(opts.timeoutMs ?? 5000),
    });
    if (!res.ok) return "fail";
    const data = (await res.json()) as { success?: unknown; hostname?: unknown; action?: unknown };
    if (data.success !== true) return "fail";
    if (data.action !== TURNSTILE_ACTION) return "fail";
    const host = opts.expectedHostname === undefined ? expectedHost(env) : opts.expectedHostname;
    if (host && data.hostname !== host) return "fail";
    return "pass";
  } catch {
    return "fail";
  }
}

function expectedHost(env: Env): string | null {
  const base = env.BETTER_AUTH_URL ?? env.NEXT_PUBLIC_SITE_URL;
  if (!base || env.MAWICA_DEPLOY_ENV?.trim() !== "production") return null; // tests and staging: Cloudflare test keys answer "example.com"
  try { return new URL(base).hostname; } catch { return null; }
}
