/**
 * E2A sandbox catalogue provisioning: Mawica Premium Pass and Mawica Plus (monthly + annual), nothing else.
 *
 * Default mode is a PLAN (read-only): it reads the sandbox and prints what it would do. It never creates anything unless run with
 *   --apply --confirm E2A-CATALOGUE
 * and a dedicated provisioning key in STRIPE_PROVISIONING_KEY (restricted `rk_test_`, Products + Prices: Write). That key is
 * read from the process environment only (the owner sets it in their own terminal); it is never loaded from .env files.
 * The plan can run with the existing read-only E1 key (STRIPE_SECRET_KEY from .env.local).
 *
 * Duplicate protection (each layer alone prevents duplicates):
 *  1. Products are created with fixed custom IDs. Stripe rejects a second create with `resource_already_exists`.
 *  2. Prices are found by their versioned lookup key. A lookup key is unique per account and is never transferred
 *     (`transfer_lookup_key` is not used), so a second price with the same key is rejected.
 *  3. Every create carries a deterministic Idempotency-Key, so a retried request returns the original object.
 *  4. Anything that already exists but differs from the catalogue STOPS the run. The script never updates, archives or deletes.
 *
 * Account guard: the run is refused unless the Stripe CLI login (supported GET /v1/account) AND the key both resolve to the
 * authoritative Mawica sandbox (acct_…dpf9). After an apply, the read-only E1 key (.env.local) must see the created products;
 * if it cannot, the run reports an account mismatch.
 *
 *   npx tsx scripts/stripe-e2a-provision.mts                                  # plan only
 *   npx tsx scripts/stripe-e2a-provision.mts --apply --confirm E2A-CATALOGUE  # owner-approved provisioning
 */
import Stripe from "stripe";
import { CATALOGUE, type CatalogueCode } from "../src/modules/billing/catalogue.ts";
import { API_VERSION, AUTHORITATIVE_SANDBOX, RESTRICTED_TEST_KEY, checkCliAccount, checkKeyAccount } from "./stripe-sandbox.mts";
const CATALOGUE_VERSION = "v1";

/** E2A scope. Corporate, Unlimited and Event stay deferred. */
const PRODUCTS = [
  { id: "mawica_premium_pass", name: "Mawica Premium Pass", productKey: "premium_card", codes: ["premium_card"] },
  { id: "mawica_plus", name: "Mawica Plus", productKey: "plus", codes: ["plus_month", "plus_year"] },
] as const satisfies readonly { id: string; name: string; productKey: string; codes: readonly CatalogueCode[] }[];

const apply = process.argv.includes("--apply");
const confirmed = process.argv[process.argv.indexOf("--confirm") + 1] === "E2A-CATALOGUE" && process.argv.includes("--confirm");
if (apply && !confirmed) fail("--apply also needs --confirm E2A-CATALOGUE");

let key: string;
if (apply) {
  key = process.env.STRIPE_PROVISIONING_KEY?.trim() ?? "";
} else {
  try { process.loadEnvFile(".env.local"); } catch { /* optional */ }
  key = (process.env.STRIPE_PROVISIONING_KEY ?? process.env.STRIPE_SECRET_KEY)?.trim() ?? "";
}
if (!RESTRICTED_TEST_KEY.test(key)) fail("a restricted sandbox key (rk_test_) is required; live and full-access keys are never used");

const stripe = new Stripe(key, { apiVersion: API_VERSION, maxNetworkRetries: 2 });
const cli = checkCliAccount();
const keyAccount = await checkKeyAccount(stripe, key);
console.log(`account guard: CLI ${cli.detail} (${cli.ok ? "authoritative" : "NOT authoritative"}); key ${keyAccount.detail} via ${keyAccount.method} (${keyAccount.ok ? "authoritative" : "NOT authoritative"})`);
if (!cli.ok || !keyAccount.ok) fail(`account mismatch: only ${AUTHORITATIVE_SANDBOX} may be provisioned`);
let problems = 0;
let created = 0;

for (const product of PRODUCTS) {
  const metadata = { mawica_product_key: product.productKey, mawica_catalogue_version: CATALOGUE_VERSION, mawica_release_gate: "E2" };
  const existing = await retrieveProduct(product.id);
  if (!existing) {
    if (!apply) console.log(`PLAN      create product ${product.id} "${product.name}"`);
    else {
      const p = await stripe.products.create(
        { id: product.id, name: product.name, active: true, metadata },
        { idempotencyKey: `mawica-e2a-product-${product.id}-${CATALOGUE_VERSION}` },
      );
      guardLive(p.livemode);
      created++;
      console.log(`CREATED   product ${p.id}`);
    }
  } else {
    guardLive(existing.livemode);
    const ok = existing.active && existing.name === product.name && existing.metadata.mawica_product_key === product.productKey;
    report(ok, `product ${product.id}`);
  }

  for (const code of product.codes) {
    const entry = CATALOGUE.find((e) => e.code === code);
    if (!entry) fail(`catalogue entry ${code} missing`);
    const found = await stripe.prices.list({ lookup_keys: [entry.lookupKey], limit: 10 });
    for (const p of found.data) guardLive(p.livemode);
    if (found.data.length > 1) { problems++; console.log(`STOP      ${entry.lookupKey}: more than one price found`); continue; }
    const price = found.data[0];
    if (price) {
      const productId = typeof price.product === "string" ? price.product : price.product.id;
      const ok =
        price.active && productId === product.id && price.unit_amount === entry.amountCents && price.currency === entry.currency &&
        (price.recurring?.interval ?? null) === entry.interval && (price.recurring?.interval_count ?? 1) === 1 &&
        price.type === (entry.kind === "one_time" ? "one_time" : "recurring");
      report(ok, `price ${entry.lookupKey}`);
      continue;
    }
    const desc = `${entry.amountCents / 100} ${entry.currency.toUpperCase()} ${entry.interval ? `every ${entry.interval}` : "one-time"}`;
    if (!apply) { console.log(`PLAN      create price ${entry.lookupKey} (${desc}) on ${product.id}`); continue; }
    if (problems) fail("stopping before creating prices because of earlier problems");
    const p = await stripe.prices.create(
      {
        product: product.id,
        currency: entry.currency,
        unit_amount: entry.amountCents,
        lookup_key: entry.lookupKey,
        nickname: entry.name,
        metadata: { mawica_catalogue_code: entry.code, mawica_catalogue_version: CATALOGUE_VERSION },
        ...(entry.interval ? { recurring: { interval: entry.interval, interval_count: 1, usage_type: "licensed" as const } } : {}),
      },
      { idempotencyKey: `mawica-e2a-price-${entry.lookupKey}` },
    );
    guardLive(p.livemode);
    created++;
    console.log(`CREATED   price ${entry.lookupKey} (${desc})`);
  }
}

if (apply && created) {
  try { process.loadEnvFile(".env.local"); } catch { /* optional */ }
  const e1Key = process.env.STRIPE_SECRET_KEY?.trim() ?? "";
  if (!RESTRICTED_TEST_KEY.test(e1Key)) {
    problems++; console.log("VERIFY    E1 key unavailable; run scripts/stripe-catalogue-check.mts to confirm the account");
  } else {
    const e1 = new Stripe(e1Key, { apiVersion: API_VERSION, maxNetworkRetries: 1 });
    for (const product of PRODUCTS) {
      const seen = await e1.products.retrieve(product.id).then(() => true, () => false);
      if (!seen) problems++;
      console.log(`VERIFY    E1 key sees ${product.id}: ${seen ? "yes (same account)" : "NO - account mismatch"}`);
    }
  }
}

console.log(`summary: mode=${apply ? "apply" : "plan"}, created=${created}, problems=${problems}. Nothing was updated, archived or deleted.`);
process.exit(problems ? 1 : 0);

async function retrieveProduct(id: string): Promise<Stripe.Product | null> {
  try {
    const p = await stripe.products.retrieve(id);
    return (p as Stripe.Product | Stripe.DeletedProduct).deleted ? null : p;
  } catch (e) {
    if (e instanceof Stripe.errors.StripeError && e.statusCode === 404) return null;
    throw e;
  }
}
function report(ok: boolean, label: string) {
  if (!ok) problems++;
  console.log(`${ok ? "MATCH    " : "STOP     "} ${label}${ok ? "" : " exists but differs from the catalogue (left unchanged)"}`);
}
function guardLive(livemode: boolean) {
  if (livemode) fail("a live-mode object was returned; refusing");
}
function fail(message: string): never {
  console.error(`Refusing: ${message}`);
  process.exit(2);
}
