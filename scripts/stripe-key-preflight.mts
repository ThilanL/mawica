/**
 * READ-ONLY key preflight for E2A against the authoritative Mawica sandbox (acct_…dpf9).
 *
 * Inputs: the E1 key (STRIPE_SECRET_KEY in .env.local) and the two new restricted keys, supplied by the owner in their own
 * terminal as MAWICA_KEY_A and MAWICA_KEY_B (hidden input; never written to a file).
 *
 * Checks, in order. Any failure STOPS with a non-zero exit:
 *  1. The Stripe CLI login is the authoritative sandbox (supported GET /v1/account) with the Mawica profile (AU, AUD, www.mawica.com).
 *  2. Each key is a restricted sandbox key that the app's validator accepts. Full-access, live and organization keys are refused.
 *  3. Each key belongs to the authoritative sandbox: GET /v1/account where permitted, otherwise the key's embedded account.
 *  4. Supported cross-check: the E1 key, Key B and the CLI must all see the same newest Event (a shared object proves a
 *     shared account). Key A cannot read Events; it is proven after provisioning, when E1 must see the products Key A created.
 *  5. Permission probes: LIST calls only (GET, limit 1), reported as allowed or denied and compared with the approved matrix.
 *
 * Prints no secret; account IDs are shown by their last 4 characters only. Never creates, updates or deletes anything.
 *   npx tsx --conditions=react-server scripts/stripe-key-preflight.mts
 *
 * --runtime (E2B B5, plan §1 step 3): checks ONLY the key the app will use, STRIPE_SECRET_KEY in .env.local, against Key B's approved
 * matrix (so the E1 key fails it: Customers and Checkout Sessions denied), plus the shared-Event check with the CLI, and that the
 * STRIPE_WEBHOOK_SECRET in .env.local equals the active `stripe listen` signing secret (compared by SHA-256; neither is printed).
 *   npx tsx --conditions=react-server scripts/stripe-key-preflight.mts --runtime
 */
import { execFileSync } from "node:child_process";
import { hash } from "node:crypto";
import Stripe from "stripe";
import { resolveStripeApiConfig } from "../src/modules/billing/config.ts";
import { API_VERSION, APPROVED_READ_ACCESS, type ProbedResource, checkCliAccount, checkKeyAccount, classifyKey } from "./stripe-sandbox.mts";

try { process.loadEnvFile(".env.local"); } catch { /* optional */ }
const runtime = process.argv.includes("--runtime");
type Name = "E1" | "Key A" | "Key B";
const keys: Partial<Record<Name, string>> = runtime
  ? { "Key B": process.env.STRIPE_SECRET_KEY?.trim() ?? "" }
  : { E1: process.env.STRIPE_SECRET_KEY?.trim() ?? "", "Key A": process.env.MAWICA_KEY_A?.trim() ?? "", "Key B": process.env.MAWICA_KEY_B?.trim() ?? "" };
if (runtime) console.log("Mode: --runtime (STRIPE_SECRET_KEY from .env.local checked against Key B's approved matrix)");
type Probe = { label: ProbedResource; run: (s: Stripe) => PromiseLike<{ data: object[] }> };
/** Read-only LIST probes. Expectations come from the approved matrix (APPROVED_READ_ACCESS); no write is ever attempted. */
const probes: Probe[] = [
  { label: "Products", run: (s) => s.products.list({ limit: 1 }) },
  { label: "Prices", run: (s) => s.prices.list({ limit: 1 }) },
  { label: "Events", run: (s) => s.events.list({ limit: 1 }) },
  { label: "Customers", run: (s) => s.customers.list({ limit: 1 }) },
  { label: "Checkout Sessions", run: (s) => s.checkout.sessions.list({ limit: 1 }) },
  { label: "Subscriptions", run: (s) => s.subscriptions.list({ limit: 1, status: "all" }) },
  { label: "Invoices", run: (s) => s.invoices.list({ limit: 1 }) },
  { label: "Payment Intents", run: (s) => s.paymentIntents.list({ limit: 1 }) },
  { label: "Charges", run: (s) => s.charges.list({ limit: 1 }) },
  { label: "Refunds", run: (s) => s.refunds.list({ limit: 1 }) },
  { label: "Disputes", run: (s) => s.disputes.list({ limit: 1 }) },
  { label: "Webhook Endpoints", run: (s) => s.webhookEndpoints.list({ limit: 1 }) },
];

let stop = false;
const cli = checkCliAccount();
console.log(`Stripe CLI account (GET /v1/account): ${cli.detail} | authoritative: ${cli.ok ? "yes" : "NO"}`);
if (!cli.ok) stop = true;

const newestEvent: Partial<Record<Name | "CLI", string>> = {};
try {
  const out = execFileSync("stripe", ["get", "/v1/events", "-d", "limit=1"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 30_000 });
  newestEvent.CLI = (JSON.parse(out.slice(out.indexOf("{"))) as Stripe.ApiList<Stripe.Event>).data[0]?.id;
} catch { /* reported below */ }

for (const name of Object.keys(keys) as Name[]) {
  const key = keys[name] ?? "";
  const cls = classifyKey(key);
  const accepted = resolveStripeApiConfig({ STRIPE_SECRET_KEY: key }).enabled;
  console.log(`\n${name}: ${cls} | app validator: ${accepted ? "accepts" : "refuses"}`);
  if (!accepted) { stop = true; continue; }
  const stripe = new Stripe(key, { apiVersion: API_VERSION, maxNetworkRetries: 0 });
  const acct = await checkKeyAccount(stripe, key);
  console.log(`  account ${acct.detail} via ${acct.method === "api" ? "GET /v1/account" : acct.method} | authoritative: ${acct.ok ? "yes" : "NO"}`);
  if (!acct.ok) { stop = true; console.log("  STOP: account mismatch; no further calls with this key"); continue; }
  for (const p of probes) {
    let allowed: boolean;
    try {
      const r = await p.run(stripe);
      if (r.data.some((o) => "livemode" in o && o.livemode === true)) { console.log(`  ${p.label}: LIVE OBJECT RETURNED`); stop = true; continue; }
      allowed = true;
      if (p.label === "Events") newestEvent[name] = (r.data[0] as Stripe.Event | undefined)?.id;
    } catch (e) {
      if (!(e instanceof Stripe.errors.StripeError) || e.statusCode !== 403) {
        console.log(`  ${p.label}: error (${e instanceof Stripe.errors.StripeError ? e.type : "unknown"})`); stop = true; continue;
      }
      allowed = false;
    }
    const expected = APPROVED_READ_ACCESS[p.label][name];
    const asExpected = allowed === expected;
    if (!asExpected && name !== "E1") stop = true;
    console.log(`  ${p.label}: ${allowed ? "allowed" : "denied"}${asExpected ? "" : ` (approved matrix says ${expected ? "allowed" : "denied"})`}`);
  }
}

console.log("\nDashboard confirmation required (cannot be checked without a mutation): Key B \"Charges and Refunds\" is Read, not Write; Refunds Write is not approved for any key.");
const seenBy = runtime ? (["CLI", "Key B"] as const) : (["CLI", "E1", "Key B"] as const);
const seen = seenBy.map((n) => newestEvent[n]);
const shared = seen.every((id) => id && id === seen[0]);
console.log(`\nShared-object check (newest Event seen by ${seenBy.join(", ")}): ${shared ? "same event, same account" : "NOT CONFIRMED"}`);
if (!shared) stop = true;

if (runtime) {
  // The listener's signing secret, compared by hash with .env.local. `stripe listen --print-secret` only prints; it does not listen.
  const sha = (v: string) => hash("sha256", v); // one-shot digest, so the read-only guard test sees no update-style call
  let listener = "";
  try { listener = execFileSync("stripe", ["listen", "--print-secret"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 30_000 }).trim(); } catch { /* reported below */ }
  const configured = process.env.STRIPE_WEBHOOK_SECRET?.trim() ?? "";
  const match = !!listener && !!configured && sha(listener) === sha(configured);
  console.log(`Webhook signing secret (.env.local vs stripe listen, by SHA-256): ${match ? "match" : listener ? "MISMATCH" : "listener secret unavailable"}`);
  if (!match) stop = true;
}
console.log(`summary: ${stop ? "STOP - see above" : runtime ? "the runtime key is Key B on the authoritative sandbox with the approved permissions; webhook secret matches" : "all keys are restricted keys on the authoritative sandbox with the approved permissions"}. Read-only: nothing was created or changed.`);
process.exit(stop ? 1 : 0);
