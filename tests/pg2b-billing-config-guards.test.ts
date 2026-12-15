// PG2B: two production billing configuration guards found by the PG2A configuration audit.
//  N-1: prod.sh billing-what-if / billing-deploy refuse, before any ARM validation, what-if or deployment, unless every Key Vault secret
//       the billing jobs reference exists (stripe-secret-key among them). Only secret NAMES are listed (kv_secrets.py require through
//       the management API); no value is ever read.
//  N-2: one Stripe account id rule everywhere: the app (src/modules/billing/account-id.ts), prod.sh (ACCT_RE, web and billing modes)
//       and the ARM parameter length bounds (billing.json, app.json).
// Nothing here talks to Azure or Stripe: prod.sh runs against tests/fixtures/prod-az-stub.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  isStripeAccountId, STRIPE_ACCOUNT_ID_MAX_SUFFIX, STRIPE_ACCOUNT_ID_MIN_SUFFIX, STRIPE_ACCOUNT_ID_PREFIX, STRIPE_ACCOUNT_ID_RE,
} from "@/modules/billing/account-id";
import { PAYMENT_GATES } from "@/modules/billing/flags";
import { productionEnvironmentCheck } from "@/modules/billing/readiness";

const ROOT = resolve(__dirname, "..");
const read = (f: string) => readFileSync(resolve(ROOT, f), "utf8");
type Param = { type: string; defaultValue?: unknown; minLength?: number; maxLength?: number };
type Tpl = { parameters: Record<string, Param>; variables: Record<string, unknown> };
const billing = JSON.parse(read("infra/production/billing.json")) as Tpl;
const app = JSON.parse(read("infra/production/app.json")) as Tpl;
const prodSh = read("infra/production/prod.sh");

// Obviously fake ids of every interesting length (suffix = the part after acct_).
const id = (n: number, ch = "A") => `acct_${ch.repeat(n)}`;
const VALID = [id(16), id(24, "b"), id(32, "9"), "acct_1PgTwoBMixedCase00"];
const INVALID = ["", "acct_", id(8), id(14), id(15), id(33), id(40), "acct_bad!chars000000000", "ACCT_AAAAAAAAAAAAAAAA", "acct_AAAA AAAAAAAAAAAA", "none"];
// Surrounding whitespace: the rule and prod.sh refuse it; the runtime trims the environment value first (readiness.ts), so a padded
// valid id is the same id there. prod.sh is the only writer of the deployed value and never writes padding.
const PADDED = [` ${id(16)}`, `${id(16)}\n`];

const PROD = { MAWICA_DEPLOY_ENV: "production", NEXT_PUBLIC_SITE_URL: "https://www.mawica.com", BETTER_AUTH_URL: "https://www.mawica.com", STRIPE_SECRET_KEY: `rk_live_${"P".repeat(40)}` };
/** Applies ARM's string length constraints of a parameter (what `az deployment group validate` enforces). */
const armAccepts = (p: Param, v: string) => (p.minLength === undefined || v.length >= p.minLength) && (p.maxLength === undefined || v.length <= p.maxLength);
/** prod.sh's ACCT_RE, evaluated by bash itself exactly as prod.sh does. */
const acctRe = /^ACCT_RE='([^']+)'$/m.exec(prodSh)?.[1];
const bashAccepts = (v: string) => spawnSync("bash", ["-c", 'ACCT_RE="$1"; [[ "$2" =~ $ACCT_RE ]]', "_", acctRe!, v]).status === 0;

describe("PG2B N-2: one Stripe account id rule", () => {
  it("the shared rule is acct_ + 16-32 letters or digits", () => {
    expect([STRIPE_ACCOUNT_ID_PREFIX, STRIPE_ACCOUNT_ID_MIN_SUFFIX, STRIPE_ACCOUNT_ID_MAX_SUFFIX]).toEqual(["acct_", 16, 32]);
    expect(STRIPE_ACCOUNT_ID_RE.source).toBe(`^acct_[A-Za-z0-9]{${STRIPE_ACCOUNT_ID_MIN_SUFFIX},${STRIPE_ACCOUNT_ID_MAX_SUFFIX}}$`);
  });

  it("prod.sh defines the rule once, equal to the app's, and both modes use it (no other acct_ pattern)", () => {
    expect(acctRe).toBe(STRIPE_ACCOUNT_ID_RE.source);
    expect(prodSh.match(/=~ \$ACCT_RE/g)).toHaveLength(2); // web (STRIPE_LIVE_ACCOUNT) and billing-what-if/billing-deploy
    expect(prodSh.match(/acct_\[A-Za-z0-9\]/g)).toHaveLength(1); // only the ACCT_RE definition
  });

  it("no other account id pattern exists in application or script code", () => {
    const offenders: string[] = [];
    const walk = (d: string) => {
      for (const n of readdirSync(d)) {
        const p = join(d, n);
        if (n === "generated" || n === "node_modules") continue;
        if (statSync(p).isDirectory()) walk(p);
        else if (/\.(ts|tsx|mts|mjs)$/.test(n) && /acct_\[A-Za-z0-9\]\{(?!4,\})/.test(readFileSync(p, "utf8"))) offenders.push(relative(ROOT, p));
      }
    };
    walk(resolve(ROOT, "src"));
    walk(resolve(ROOT, "scripts"));
    // account-id.ts is the definition; {4,} is preflight's display mask, not a validator.
    expect(offenders).toEqual(["src/modules/billing/account-id.ts"]);
  });

  it("the ARM length bounds equal the rule: billing.json requires it, app.json bounds it and keeps empty = live billing off", () => {
    const min = STRIPE_ACCOUNT_ID_PREFIX.length + STRIPE_ACCOUNT_ID_MIN_SUFFIX, max = STRIPE_ACCOUNT_ID_PREFIX.length + STRIPE_ACCOUNT_ID_MAX_SUFFIX;
    expect(billing.parameters.stripeLiveAccount).toMatchObject({ type: "string", minLength: min, maxLength: max });
    expect("defaultValue" in billing.parameters.stripeLiveAccount).toBe(false);
    expect(app.parameters.stripeLiveAccount).toMatchObject({ type: "string", defaultValue: "", maxLength: max });
    expect(app.parameters.stripeLiveAccount.minLength).toBeUndefined();
  });

  it.each(VALID)("accepted everywhere: %s", (v) => {
    expect(isStripeAccountId(v)).toBe(true);
    expect(bashAccepts(v)).toBe(true);
    expect(armAccepts(billing.parameters.stripeLiveAccount, v)).toBe(true);
    expect(armAccepts(app.parameters.stripeLiveAccount, v)).toBe(true);
    // The production check passes the account step (and stops at the committed live-payments gate, which stays off).
    expect(productionEnvironmentCheck({ ...PROD, MAWICA_STRIPE_LIVE_ACCOUNT: v })).toEqual({ ok: false, reason: "LIVE_PAYMENTS_OFF" });
  });

  it.each(INVALID.map((v) => [JSON.stringify(v), v]))("refused by the app and by prod.sh: %s", (_l, v) => {
    expect(isStripeAccountId(v)).toBe(false);
    expect(bashAccepts(v)).toBe(false);
    expect(productionEnvironmentCheck({ ...PROD, MAWICA_STRIPE_LIVE_ACCOUNT: v })).toEqual({ ok: false, reason: "ACCOUNT_CONFIG" });
  });

  it.each(PADDED.map((v) => [JSON.stringify(v), v]))("padded %s: refused by the rule and prod.sh; the runtime trims it to the same valid id", (_l, v) => {
    expect(isStripeAccountId(v)).toBe(false);
    expect(bashAccepts(v)).toBe(false);
    expect(productionEnvironmentCheck({ ...PROD, MAWICA_STRIPE_LIVE_ACCOUNT: v })).toEqual({ ok: false, reason: "LIVE_PAYMENTS_OFF" });
  });

  it("the ARM bounds alone refuse every wrong length the rule refuses (billing.json)", () => {
    for (const n of [0, 8, 14, 15, 33, 40]) expect(armAccepts(billing.parameters.stripeLiveAccount, id(n)), String(n)).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------------------------- prod.sh end to end
const STUB = resolve(ROOT, "tests/fixtures/prod-az-stub");
type St = Record<string, unknown> & { secrets: string[]; previews?: { billing?: boolean }[]; billing_deployments?: unknown[]; deployments?: unknown[]; app?: Record<string, unknown> };
const run = (args: string[], initial: St, extra: Record<string, string> = {}) => {
  const dir = mkdtempSync(join(tmpdir(), "prod-pg2b-"));
  const state = join(dir, "state.json");
  writeFileSync(state, JSON.stringify(initial));
  const r = spawnSync("bash", [resolve(ROOT, "infra/production/prod.sh"), ...args], { encoding: "utf8", input: "",
    env: { ...process.env, PATH: `${STUB}:${process.env.PATH}`, HOME: dir, STUB_STATE: state, AZURE_CONFIG_DIR: join(dir, "az"),
      PROD_SUBSCRIPTION: "11111111-2222-3333-4444-555555555555", STRIPE_LIVE_ACCOUNT: "", ...extra } });
  return { status: r.status, out: `${r.stdout}${r.stderr}`, st: JSON.parse(readFileSync(state, "utf8")) as St };
};
const ACCOUNT = "acct_PgTwoBLiveFake0000";
const REQUIRED = billing.variables.secretNames as string[];
const KV = [...REQUIRED, "stripe-webhook-secret"];
const appWith = (secrets: string[], extra: Record<string, unknown> = {}): St => ({ secrets, app: { rules: 0, state: "Succeeded", revision: 3, env: [], sa: ACCOUNT }, ...extra });

describe("PG2B N-1: billing operations need every referenced Key Vault secret before anything is validated or deployed", () => {
  it("the check covers exactly the secrets the jobs reference (billing.json secrets == secretNames, stripe-secret-key included)", () => {
    const refs = [...String(billing.variables.secrets).matchAll(/createObject\('name', '([a-z-]+)', 'keyVaultUrl', concat\(variables\('kvUri'\), '([a-z-]+)'\)/g)];
    expect(refs.map((m) => m[1])).toEqual(refs.map((m) => m[2]));
    expect(refs.map((m) => m[1])).toEqual(REQUIRED);
    expect(REQUIRED).toContain("stripe-secret-key");
    expect(REQUIRED).not.toContain("stripe-webhook-secret"); // the jobs never hold the webhook secret
  });

  it("with every secret present both modes go ahead, and say that only names were checked", () => {
    const what = run(["billing-what-if", "ce9f4ca7c0bd"], appWith(KV));
    expect(what.status, what.out).toBe(0);
    expect(what.out).toContain("Key Vault: the billing jobs' secrets exist");
    expect(what.out).toContain("exist and are usable");
    expect(what.out).toContain("names and attributes only, no value read");
    const deploy = run(["billing-deploy", "ce9f4ca7c0bd"], appWith(KV), { APPROVED: "yes" });
    expect(deploy.status, deploy.out).toBe(0);
    expect(deploy.st.billing_deployments).toHaveLength(1);
  });

  it.each(REQUIRED)("refuses when %s is missing, names it, and validates or deploys nothing", (name) => {
    for (const mode of ["billing-what-if", "billing-deploy"]) {
      const r = run([mode, "ce9f4ca7c0bd"], appWith(KV.filter((s) => s !== name)), { APPROVED: "yes" });
      expect(r.status, `${mode}: ${r.out}`).not.toBe(0);
      expect(r.out).toContain(`STOP: billing operations need these Key Vault secrets first: missing: ${name}`);
      expect(r.st.previews ?? []).toHaveLength(0);
      expect(r.st.billing_deployments ?? []).toHaveLength(0);
    }
  });

  it("before P3 (no live key stored yet) the run stops and points at prod.sh stripe-secret", () => {
    const r = run(["billing-what-if", "ce9f4ca7c0bd"], appWith(KV.filter((s) => s !== "stripe-secret-key")));
    expect(r.status).not.toBe(0);
    expect(r.out).toContain("missing: stripe-secret-key -- store the live key with");
    expect(r.out).toContain("stripe-secret");
  });

  it("fails closed when the secret names cannot be listed", () => {
    for (const mode of ["billing-what-if", "billing-deploy"]) {
      const r = run([mode, "ce9f4ca7c0bd"], appWith(KV, { rest_fail: true }), { APPROVED: "yes" });
      expect(r.status, r.out).not.toBe(0);
      expect(r.out).toContain("STOP: could not list the Key Vault secrets; nothing was deployed");
      expect(r.st.previews ?? []).toHaveLength(0);
      expect(r.st.billing_deployments ?? []).toHaveLength(0);
    }
  });

  const NOW = Math.floor(Date.now() / 1000), DAY = 86400;
  const UNUSABLE: [string, unknown, string][] = [
    ["disabled", { enabled: false }, "disabled"],
    ["expired", { enabled: true, exp: NOW - DAY }, "expired"],
    ["expired just now", { enabled: true, exp: NOW - 5 }, "expired"],
    ["not yet valid", { enabled: true, nbf: NOW + 7 * DAY }, "not yet valid"],
    ["disabled and expired", { enabled: false, exp: NOW - DAY }, "disabled"],
    ["without attributes", "OMIT", "attributes unreadable"],
    ["without an enabled flag", { exp: NOW + 365 * DAY }, "enabled flag unreadable"],
    ["with enabled as a string", { enabled: "true" }, "enabled flag unreadable"],
    ["with an unreadable expiry", { enabled: true, exp: "2027-01-01T00:00:00Z" }, "expiry unreadable"],
    ["with an unreadable activation date", { enabled: true, nbf: true }, "activation date unreadable"],
  ];
  it.each(UNUSABLE)("refuses when stripe-secret-key is present but %s, and deploys nothing", (_l, attrs, reason) => {
    for (const mode of ["billing-what-if", "billing-deploy"]) {
      const r = run([mode, "ce9f4ca7c0bd"], appWith(KV, { secret_attrs: { "stripe-secret-key": attrs } }), { APPROVED: "yes" });
      expect(r.status, `${mode}: ${r.out}`).not.toBe(0);
      expect(r.out).toContain(`STOP: Key Vault secrets the billing jobs use are not usable: stripe-secret-key (${reason})`);
      expect(r.st.previews ?? []).toHaveLength(0);
      expect(r.st.billing_deployments ?? []).toHaveLength(0);
    }
  });

  it.each(REQUIRED)("checks %s the same way (a disabled one stops the run)", (name) => {
    const r = run(["billing-what-if", "ce9f4ca7c0bd"], appWith(KV, { secret_attrs: { [name]: { enabled: false } } }));
    expect(r.status).not.toBe(0);
    expect(r.out).toContain(`not usable: ${name} (disabled)`);
  });

  it("names every missing and unusable secret together; missing wins the exit path", () => {
    const r = run(["billing-what-if", "ce9f4ca7c0bd"], appWith(KV.filter((s) => s !== "welcome-pepper"), { secret_attrs: { "stripe-secret-key": { enabled: false } } }));
    expect(r.status).not.toBe(0);
    expect(r.out).toContain("missing: welcome-pepper");
    expect(r.out).toContain("unusable: stripe-secret-key (disabled)");
    expect(r.st.previews ?? []).toHaveLength(0);
  });

  it("valid dates pass; an expiry within 30 days passes with a warning", () => {
    const ok = run(["billing-what-if", "ce9f4ca7c0bd"], appWith(KV, { secret_attrs: { "stripe-secret-key": { enabled: true, nbf: NOW - DAY, exp: NOW + 365 * DAY } } }));
    expect(ok.status, ok.out).toBe(0);
    expect(ok.out).not.toContain("warning: expires");
    const soon = run(["billing-what-if", "ce9f4ca7c0bd"], appWith(KV, { secret_attrs: { "stripe-secret-key": { enabled: true, exp: NOW + 10 * DAY } } }));
    expect(soon.status, soon.out).toBe(0);
    expect(soon.out).toContain("warning: expires within 30 days: stripe-secret-key");
  });

  it("the secrets the jobs do NOT use are not judged (a disabled webhook secret does not block the jobs)", () => {
    const r = run(["billing-what-if", "ce9f4ca7c0bd"], appWith(KV, { secret_attrs: { "stripe-webhook-secret": { enabled: false } } }));
    expect(r.status, r.out).toBe(0);
  });

  it("never reads a secret value: no data-plane secret read exists in prod.sh, and the stub saw no unexpected call", () => {
    expect(prodSh).not.toMatch(/keyvault secret (show|download)|secrets\/[^"' ]+\?api-version.*value|--query\s+value/);
    const r = run(["billing-what-if", "ce9f4ca7c0bd"], appWith(KV));
    expect(r.out).not.toContain("stub az: unexpected call");
  });
});

describe("PG2B: prod.sh web uses the same account rule (N-2) and live billing stays opt-in", () => {
  const SECRETS = ["database-url", "better-auth-secret", "welcome-pepper", "rate-limit-salt", "resend-api-key", "pg-app-password", "pg-migrate-password",
    "database-app-url", "database-migrate-url", "beta-tester-allowlist", "turnstile-secret-key", "stripe-secret-key", "stripe-webhook-secret"];
  const closedBeta = (): St => ({ secrets: SECRETS, grant_delay: -5, arm_incremental: true,
    app: { rules: 0, cidrs: [], state: "Succeeded", from: "no-reply@mail.mawica.com", revision: 3, reg: "invite", rel: "beta", tsk: "0x4AAAAAAAtestSiteKey00",
      env: ["MAWICA_REGISTRATION_MODE", "MAWICA_RELEASE", "TURNSTILE_SITE_KEY", "TURNSTILE_SECRET_KEY", "MAWICA_BETA_ALLOWLIST"], alert: false } });
  const web = (extra: Record<string, string>) => run(["web", "ce9f4ca7c0bd"], closedBeta(), { OWNER_CIDR: "", EMAIL_FROM_AUTH: "no-reply@mail.mawica.com", APPROVED: "yes", BETA: "yes", ...extra });

  it.each([id(8), id(14), id(15), id(33), id(40)])("refuses %s, which the app would refuse at runtime (was accepted before PG2B)", (v) => {
    const r = web({ STRIPE_LIVE_ACCOUNT: v, STRIPE_LIVE_PRICE_IDS: "premium_card=price_1PremiumCard000" });
    expect(r.status).not.toBe(0);
    expect(r.out).toContain("STRIPE_LIVE_ACCOUNT must be the live account id");
    expect(r.st.deployments ?? []).toHaveLength(0);
  });

  it("accepts the shortest and longest valid ids, with purchases still closed", () => {
    for (const v of [id(16), id(32)]) {
      const r = web({ STRIPE_LIVE_ACCOUNT: v, STRIPE_LIVE_PRICE_IDS: "premium_card=price_1PremiumCard000" });
      expect(r.status, r.out).toBe(0);
      expect(r.out).toContain("PURCHASES: closed");
      expect(r.st.app).toMatchObject({ sa: v, np: "closed" });
    }
  });

  it("the committed live-payment gates stay off", () => {
    expect(Object.values(PAYMENT_GATES).every((g) => g === false)).toBe(true);
    expect(app.parameters.newPurchases).toMatchObject({ defaultValue: "closed" });
  });
});

// kv_secrets.py itself: require-usable is new; the existing modes (used by staging app.sh) behave exactly as before.
describe("PG2B: kv_secrets.py require-usable, with the existing modes unchanged", () => {
  const HELPER = resolve(ROOT, "infra/staging/kv_secrets.py");
  const FIRST = "https://management.azure.com/subscriptions/s/resourceGroups/rg/providers/Microsoft.KeyVault/vaults/kv/secrets?api-version=2023-07-01";
  const NOW = Math.floor(Date.now() / 1000);
  const helper = (mode: string, items: unknown[], wanted: string[]) => {
    const dir = mkdtempSync(join(tmpdir(), "kv-pg2b-"));
    writeFileSync(join(dir, "az"), `#!/usr/bin/env python3\nprint(${JSON.stringify(JSON.stringify({ value: items }))})\n`, { mode: 0o755 });
    const r = spawnSync("python3", ["-I", HELPER, mode, FIRST, ...wanted], { encoding: "utf8", env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } });
    return { status: r.status, out: r.stdout, err: r.stderr };
  };
  const disabled = [{ name: "a", properties: { attributes: { enabled: false } } }, { name: "b", properties: { attributes: { enabled: true, exp: NOW - 60 } } }];

  it("require (staging's mode) still only checks presence: disabled or expired secrets pass it", () => {
    expect(helper("require", disabled, ["a", "b"]).status).toBe(0);
    expect(helper("require", disabled, ["a", "c"])).toMatchObject({ status: 5, err: "missing: c\n" });
  });

  it("require-usable refuses both with reasons and prints nothing on stdout", () => {
    const r = helper("require-usable", disabled, ["a", "b"]);
    expect(r).toMatchObject({ status: 6, out: "" });
    expect(r.err).toBe("unusable: a (disabled), b (expired)\n");
  });

  it("require-usable passes usable secrets silently, and treats a missing secret as exit 5", () => {
    const usable = [{ name: "a", properties: { attributes: { enabled: true, nbf: NOW - 60, exp: NOW + 400 * 86400 } } }];
    expect(helper("require-usable", usable, ["a"])).toMatchObject({ status: 0, out: "", err: "" });
    expect(helper("require-usable", usable, ["a", "z"]).status).toBe(5);
  });

  it("list and guard-absent output is unchanged", () => {
    expect(helper("list", disabled, []).out).toBe('["a","b"]\n');
    expect(helper("guard-absent", disabled, ["a"]).status).toBe(4);
    expect(helper("guard-absent", disabled, ["x"]).status).toBe(0);
  });
});
