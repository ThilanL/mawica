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

export type KeyName = "E1" | "Key A" | "Key B" | "Key C" | "Key S";
export type ProbedResource =
  | "Products" | "Prices" | "Events" | "Customers" | "Checkout Sessions" | "Subscriptions" | "Invoices"
  | "Payment Intents" | "Charges" | "Refunds" | "Disputes" | "Webhook Endpoints" | "Portal Configurations" | "Test Clocks";

/**
 * Approved READ visibility per key. `true` = a read-only list call must succeed; `false` = it must be refused. Write access is never
 * probed (no mutation is ever attempted).
 *  - E1, Key A, Key B: the E2A matrix (owner-approved 2 December 2026). Key B can read refunds only because the Dashboard combines
 *    Charges and Refunds; Key B never had Refunds Write.
 *  - Key C (local runtime) and Key S (staging runtime): the consolidated E2B–E3 matrix (owner-approved 3 December 2026, decisions D-1
 *    and D-4; MAWICA-BILLING-OWNER-ACTION-CHECKLIST.md §B.2). Key C additionally holds Test clocks (D-3, local sandbox window only);
 *    Key S never does. Key S also has no Refunds Write (owner decision 3 December 2026): staging only reads charges and refunds, and
 *    `refunds.create` runs only from the local tool scripts/sandbox-refund.mts. The Dashboard combines Charges and Refunds, so Key S
 *    sets that combined permission to Read.
 */
const r = (e1: boolean, a: boolean, b: boolean, c: boolean, st: boolean) => ({ E1: e1, "Key A": a, "Key B": b, "Key C": c, "Key S": st });
export const APPROVED_READ_ACCESS: Readonly<Record<ProbedResource, Readonly<Record<KeyName, boolean>>>> = Object.freeze({
  Products: r(true, true, true, true, true),
  Prices: r(true, true, true, true, true),
  Events: r(true, false, true, true, true),
  Customers: r(false, false, true, true, true),
  "Checkout Sessions": r(false, false, true, true, true),
  Subscriptions: r(false, false, true, true, true),
  Invoices: r(false, false, true, true, true),
  "Payment Intents": r(false, false, true, true, true),
  Charges: r(false, false, true, true, true),
  Refunds: r(false, false, true, true, true),
  Disputes: r(false, false, false, true, true),
  "Webhook Endpoints": r(false, false, false, false, false),
  "Portal Configurations": r(false, false, false, true, true),
  "Test Clocks": r(false, false, false, true, false),
});

/**
 * Owner-approved READ exceptions (3 December 2026). The approved matrix above is unchanged: these pairs are where Stripe's observed
 * behaviour differs from the Dashboard setting, and the preflight tolerates either answer (allowed or denied) for them only.
 *  - Key S × Test Clocks: the Dashboard shows Test Clocks = None, yet the sandbox answers GET /v1/test_helpers/test_clocks with 200
 *    (and 404 for an unknown id) instead of 403. Write is DENIED: the one approved diagnostic POST to advance a non-existent clock was
 *    refused with 403 (billing_clock_write; request req_dULe93X7LjzqTD; nothing created or changed). Read-only, staging sandbox key
 *    only. Test clocks WRITE stays forbidden for Key S (APPROVED_WRITE), and the application never calls test-clock endpoints.
 */
export const TOLERATED_READ: Readonly<Partial<Record<KeyName, readonly ProbedResource[]>>> = Object.freeze({ "Key S": Object.freeze(["Test Clocks"] as const) });

/** Preflight verdict for one read probe: passes when the answer equals the approved matrix, or for a tolerated (key, resource) pair. */
export function readProbeVerdict(resource: ProbedResource, key: KeyName, allowed: boolean): { pass: boolean; note: string } {
  const expected = APPROVED_READ_ACCESS[resource][key];
  if (allowed === expected) return { pass: true, note: "" };
  if (TOLERATED_READ[key]?.includes(resource)) return { pass: true, note: " (approved read exception: Stripe sandbox behaviour; write is denied)" };
  return { pass: false, note: ` (approved matrix says ${expected ? "allowed" : "denied"})` };
}

/** Permissions that may be WRITE per key. Everything else must be Read or None. Refunds Write exists only on the local runtime key C. */
export const APPROVED_WRITE: Readonly<Record<KeyName, readonly string[]>> = Object.freeze({
  E1: [],
  "Key A": ["Products", "Prices"],
  "Key B": ["Customers", "Checkout Sessions"],
  "Key C": ["Customers", "Checkout Sessions", "Subscriptions", "Subscription schedules", "Customer portal", "Refunds", "Test clocks"],
  "Key S": ["Customers", "Checkout Sessions", "Subscriptions", "Subscription schedules", "Customer portal"],
});
