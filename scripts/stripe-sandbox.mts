/**
 * The authoritative Mawica Stripe sandbox (owner decision, 2 December 2026) and account checks shared by the E2 scripts.
 * Account IDs are not secret. Nothing here prints, logs or stores a key.
 */
import { execFileSync } from "node:child_process";
import Stripe from "stripe";

export const AUTHORITATIVE_SANDBOX = "acct_1UenarLaifZsdpf9";
export const AUTHORITATIVE_PROFILE = { name: "Mawica sandbox", country: "AU", currency: "aud", url: "www.mawica.com" } as const;
export const API_VERSION = "2026-11-18.endive" as Stripe.LatestApiVersion;
export const RESTRICTED_TEST_KEY = /^rk_test_[A-Za-z0-9]{16,255}$/;

export type AccountCheck = { ok: boolean; method: "api" | "key-prefix" | "unavailable"; detail: string };

/** Supported check: the Stripe CLI login's `GET /v1/account`. Must be the authoritative sandbox with the Mawica profile. */
export function checkCliAccount(): AccountCheck {
  try {
    const out = execFileSync("stripe", ["get", "/v1/account"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 30_000 });
    const a = JSON.parse(out.slice(out.indexOf("{"))) as Stripe.Account;
    const profileOk =
      a.country === AUTHORITATIVE_PROFILE.country && a.default_currency === AUTHORITATIVE_PROFILE.currency &&
      (a.business_profile?.url ?? "").includes(AUTHORITATIVE_PROFILE.url);
    return { ok: a.id === AUTHORITATIVE_SANDBOX && profileOk, method: "api", detail: `${a.id} ${a.country}/${a.default_currency}${profileOk ? "" : " (profile differs)"}` };
  } catch {
    return { ok: false, method: "unavailable", detail: "Stripe CLI not signed in or unreachable" };
  }
}

/**
 * Account of an API key. Uses the supported `GET /v1/account` when the key may read it; restricted keys without that permission
 * fall back to the account segment Stripe embeds in the key prefix (undocumented, so the scripts also prove the account with
 * shared objects: the newest Event before provisioning, the provisioned Products after).
 */
export async function checkKeyAccount(stripe: Stripe, key: string): Promise<AccountCheck> {
  try {
    const a = await stripe.accounts.retrieveCurrent();
    return { ok: a.id === AUTHORITATIVE_SANDBOX, method: "api", detail: `…${a.id.slice(-4)}` };
  } catch (e) {
    if (!(e instanceof Stripe.errors.StripeError) || e.statusCode !== 403) {
      return { ok: false, method: "unavailable", detail: e instanceof Stripe.errors.StripeError ? e.type : "unknown error" };
    }
  }
  const m = /^rk_test_5([A-Za-z0-9]{16})/.exec(key);
  const embedded = m ? `acct_${m[1]}` : null;
  return { ok: embedded === AUTHORITATIVE_SANDBOX, method: "key-prefix", detail: `…${embedded ? embedded.slice(-4) : "????"}` };
}

/** Classifies a key without revealing it. */
export function classifyKey(key: string): string {
  if (!key) return "missing";
  if (key.startsWith("sk_org_")) return "organization key (refused)";
  if (/^(sk|rk|pk)_live_/.test(key)) return "live key (refused)";
  if (key.startsWith("sk_")) return "full-access key (refused)";
  if (key.startsWith("pk_")) return "publishable key (refused)";
  return RESTRICTED_TEST_KEY.test(key) ? "restricted test key" : "malformed";
}

export type KeyName = "E1" | "Key A" | "Key B";
export type ProbedResource =
  | "Products" | "Prices" | "Events" | "Customers" | "Checkout Sessions" | "Subscriptions" | "Invoices"
  | "Payment Intents" | "Charges" | "Refunds" | "Disputes" | "Webhook Endpoints";

/**
 * Approved READ visibility per key (E2A matrix, owner-approved 2 December 2026). `true` = a read-only list call must succeed;
 * `false` = it must be refused. Write access is never probed (no mutation is ever attempted).
 *
 * Refunds for Key B: the current Stripe Dashboard grants refunds through one combined "Charges and Refunds" permission, so
 * Charges: Read unavoidably includes Refunds: Read (owner-approved). Refunds WRITE remains unapproved: it must stay off in the
 * Dashboard, and no application refund operation exists or is enabled.
 */
export const APPROVED_READ_ACCESS: Readonly<Record<ProbedResource, Readonly<Record<KeyName, boolean>>>> = Object.freeze({
  Products: { E1: true, "Key A": true, "Key B": true },
  Prices: { E1: true, "Key A": true, "Key B": true },
  Events: { E1: true, "Key A": false, "Key B": true },
  Customers: { E1: false, "Key A": false, "Key B": true },
  "Checkout Sessions": { E1: false, "Key A": false, "Key B": true },
  Subscriptions: { E1: false, "Key A": false, "Key B": true },
  Invoices: { E1: false, "Key A": false, "Key B": true },
  "Payment Intents": { E1: false, "Key A": false, "Key B": true },
  Charges: { E1: false, "Key A": false, "Key B": true },
  Refunds: { E1: false, "Key A": false, "Key B": true },
  Disputes: { E1: false, "Key A": false, "Key B": false },
  "Webhook Endpoints": { E1: false, "Key A": false, "Key B": false },
});

/** Permissions that may be WRITE per key. Everything else must be Read or None. Refunds is deliberately absent everywhere. */
export const APPROVED_WRITE: Readonly<Record<KeyName, readonly string[]>> = Object.freeze({
  E1: [],
  "Key A": ["Products", "Prices"],
  "Key B": ["Customers", "Checkout Sessions"],
});
