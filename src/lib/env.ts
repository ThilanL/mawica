import "server-only";
import { z } from "zod";
import { assertMawicaDatabaseUrl } from "./db-guard";

const schema = z.object({
  DATABASE_URL: z.string().url(),
  /**
   * Max PostgreSQL connections per process (pg pool). Unset = the process kind's default. In staging and production it is clamped to
   * the kind's ceiling (src/lib/db-pool.ts: web 3, job 2, ops 2, worker 1) so the role's 25-connection budget holds whatever is set.
   */
  DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(50).optional(),
  RATE_LIMIT_SALT: z.string().min(16),
  ADMIN_TOKEN: z.string().min(24).optional(),
  /** Staging only: enables /api/_proxy-debug (needs ADMIN_TOKEN). Must be unset in production. */
  ENABLE_PROXY_DEBUG: z.enum(["0", "1"]).optional(),
  /** Number of trusted reverse proxies in front of the app (see docs/security.md). 0 = ignore forwarded headers. */
  TRUSTED_PROXY_HOPS: z.coerce.number().int().min(0).max(5).default(0),
  NEXT_PUBLIC_SITE_URL: z.string().url().default("http://localhost:3000"),
  /** Accounts (Better Auth). Optional so the guest card flow never depends on them; auth routes fail closed without them. */
  BETTER_AUTH_SECRET: z.string().min(32).optional(),
  /** Public base URL used for Origin checks and cookies. Defaults to NEXT_PUBLIC_SITE_URL. */
  BETTER_AUTH_URL: z.string().url().optional(),
  /** Extra comma-separated origins allowed to call auth endpoints (local dev on other ports only). */
  AUTH_TRUSTED_ORIGINS: z.string().optional(),
  /** Secret for the welcome-credit tombstone HMAC. Used for nothing else; never rotate (rotating unlinks old tombstones). Wallet creation fails closed without it. */
  WELCOME_PEPPER: z.string().min(32).optional(),
  /** File that the LOCAL mail transport appends one-time codes to. Dev/test only; unset in production = no mail is sent. */
  MAIL_LOCAL_OUTBOX: z.string().optional(),
  /** Transactional email provider. Unset = local outbox in development/test, none in production (sending fails closed). */
  EMAIL_PROVIDER: z.enum(["none", "local-outbox", "acs", "resend"]).optional(),
  /** Marks a deliberate local run of a production build (with a loopback database). Never set it in staging or production. */
  MAWICA_ENV: z.enum(["local"]).optional(),
  ACS_EMAIL_ENDPOINT: z.string().optional(),
  ACS_EMAIL_ACCESS_KEY: z.string().optional(),
  /** Resend API key (server-side only; from Key Vault). Validated in modules/email/config.ts, never logged. */
  RESEND_API_KEY: z.string().optional(),
  /** Comma/newline-separated exact recipient addresses allowed to receive ANY email (staging). Personal data: Key Vault only. */
  EMAIL_RECIPIENT_ALLOWLIST: z.string().optional(),
  /** "1" = the allowlist is mandatory: missing, empty or malformed means no email is sent at all (fail closed). Set on staging. */
  MAWICA_EMAIL_ALLOWLIST_REQUIRED: z.enum(["0", "1"]).optional(),
  /** Sender for account sign-in codes, e.g. DoNotReply@<verified domain>. */
  EMAIL_FROM_AUTH: z.string().optional(),
  /**
   * OL-06: one plain address that receives a short notice when a card is reported (e.g. hello@mawica.com). Configuration, not a
   * secret. Unset = no notice. Read at call time by modules/moderation/schedule-report-alert.ts; validated in report-alert.ts.
   */
  MODERATION_NOTIFY_EMAIL: z.string().optional(),
  /** "1" = no external provider is ever used (kill switch). */
  MAWICA_DISABLE_EXTERNAL_EMAIL: z.enum(["0", "1"]).optional(),
  /**
   * Stripe restricted SANDBOX key (`rk_test_…`, least privilege). Server-side only: never NEXT_PUBLIC_, never logged.
   * Optional and deliberately not format-checked here: a missing or refused key disables payments (modules/billing/config.ts)
   * instead of breaking the app. Full-access `sk_` keys and every live key are refused there.
   */
  STRIPE_SECRET_KEY: z.string().optional(),
  /** Stripe webhook signing secret (`whsec_…`; locally from `stripe listen --print-secret`). Missing = webhook endpoint answers 503. */
  STRIPE_WEBHOOK_SECRET: z.string().optional(),
  /**
   * Who may register (modules/registration/mode.ts): unset or "invite" = closed beta (MAWICA_BETA_ALLOWLIST), "public" = anyone.
   * Deliberately NOT an enum here: a typo must not crash the app; the module treats any other value as "refuse everyone".
   */
  MAWICA_REGISTRATION_MODE: z.string().optional(),
  /** Cloudflare Turnstile (modules/security/turnstile.ts). The site key is public; the secret is server-only (Key Vault). */
  TURNSTILE_SITE_KEY: z.string().optional(),
  TURNSTILE_SECRET_KEY: z.string().optional(),
  /**
   * Server-only switch: exactly "0" turns Turnstile off (deferred at launch; docs/launch/turnstile-deferral.md). Not an enum on purpose:
   * any other value, including a typo, keeps the check ON rather than crashing the app.
   */
  TURNSTILE_ENABLED: z.string().optional(),
  /** "1" forces the bot check even outside production public mode (staging rehearsal). */
  MAWICA_TURNSTILE_REQUIRED: z.enum(["0", "1"]).optional(),
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  // Never print values, only which keys are wrong.
  throw new Error(`Invalid environment: ${Object.keys(parsed.error.flatten().fieldErrors).join(", ")}`);
}

export const env = parsed.data;

// Isolation guard: always enforced (see db-guard.ts).
assertMawicaDatabaseUrl(env.DATABASE_URL);
