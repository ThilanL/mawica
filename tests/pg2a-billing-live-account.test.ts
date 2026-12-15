// PG2A (blocker B3): the production billing jobs and the billing operator job must receive the expected live Stripe account id
// (MAWICA_STRIPE_LIVE_ACCOUNT), or every production billing job, operator command and `billing mode set-live` refuses with
// ACCOUNT_CONFIG. These tests render infra/production/billing.json the way ARM would (tests/helpers/arm-eval.ts) and feed the RENDERED
// container environment to the real readiness, job and set-live checks, so a template that drops the variable fails here.
// Nothing talks to Azure or Stripe: the Stripe gateway is a fake and prod.sh runs against tests/fixtures/prod-az-stub. Live payments
// are switched on ONLY through this file's mock of the code constants (the committed constants stay off; asserted below).
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { armContext, armEval } from "./helpers/arm-eval";

const gates = vi.hoisted(() => ({ live: false }));
vi.mock("@/modules/billing/flags", async (importActual) => {
  const actual = await importActual<typeof import("@/modules/billing/flags")>();
  return {
    ...actual,
    get PAYMENT_GATES() {
      return gates.live ? Object.freeze({ ...actual.PAYMENT_GATES, livePayments: true }) : actual.PAYMENT_GATES;
    },
  };
});

import { jobEnvironmentCheck, verifyJobEnvironment } from "@/modules/billing/job-commands";
import type { BillingJob } from "@/modules/billing/jobs";
import { planSetLive } from "@/modules/billing/mode-admin";
import { __resetProductionReadinessForTests, PRODUCTION_ORIGIN, productionEnvironmentCheck, verifyProductionAccount } from "@/modules/billing/readiness";
import { AUTHORITATIVE_SANDBOX_ACCOUNT } from "@/modules/billing/staging-sandbox";
import { __setStripeGatewayForTests, type StripeGateway } from "@/modules/billing/stripe-gateway";

const ROOT = resolve(__dirname, "..");
const read = (f: string) => readFileSync(resolve(ROOT, f), "utf8");

type Param = { type: string; defaultValue?: unknown; minLength?: number; maxLength?: number };
type Tpl = { parameters: Record<string, Param>; variables: Record<string, unknown>; resources: Record<string, unknown>[] };
type EnvVar = { name: string; value?: string; secretRef?: string };
type Job = { type: string; name: string; copy?: unknown; properties: { template: { containers: { name: string; args: unknown; env: unknown }[] } } };

const billing = JSON.parse(read("infra/production/billing.json")) as Tpl;
// The template exactly as it was before PG2A (origin/main ca6f790), frozen: the defect these tests must detect.
const before = JSON.parse(read("tests/fixtures/production-billing-pre-pg2a.json")) as Tpl;

// Obviously fake values (never real ids or keys).
const ACCOUNT = "acct_PgTwoALiveFake0000";
const OTHER = "acct_SomeoneElse0000000";
const LIVE_KEY = `rk_live_${"P".repeat(40)}`;
const TEST_KEY = `rk_test_${"T".repeat(40)}`;
const SECRETS = ["database-app-url", "rate-limit-salt", "welcome-pepper", "stripe-secret-key"];
const GIVEN = { jobsImage: `acrmawicaprdtest0.azurecr.io/mawica/jobs@sha256:${"a".repeat(64)}`, existingSecrets: SECRETS, entraTenantId: "00000000-0000-0000-0000-000000000001" };

type Ctx = ReturnType<typeof armContext>;
/** Evaluates the "[...]" strings OF THE TEMPLATE once, also inside literal arrays and objects (as ARM does); results are not re-evaluated. */
function literal(v: unknown, ctx: Ctx): unknown {
  if (typeof v === "string") return v.startsWith("[") && v.endsWith("]") ? armEval(v, ctx) : v;
  if (Array.isArray(v)) return v.map((x) => literal(x, ctx));
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, literal(x, ctx)]));
  return v;
}

/** armContext, with array and object variables evaluated too (in template order, so jobEnv sees the evaluated baseEnv). */
function context(t: Tpl, given: Record<string, unknown>): Ctx {
  const ctx = armContext(t, given);
  for (const [k, v] of Object.entries(t.variables)) {
    try { ctx.variables[k] = literal(v, ctx); } catch { ctx.variables[k] = `<unevaluated ${k}>`; } // names built with unsupported functions
  }
  return ctx;
}

/** The container env and args of every job the template creates (the copy loop expanded), keyed by job name. */
function renderJobs(t: Tpl, given: Record<string, unknown>): Record<string, { args: string[]; env: EnvVar[] }> {
  const ctx = context(t, given);
  const out: Record<string, { args: string[]; env: EnvVar[] }> = {};
  for (const r of t.resources as Job[]) {
    if (r.type !== "Microsoft.App/jobs") continue;
    const c = r.properties.template.containers[0];
    // The copy loop's per-job values (name, args) come from variables('jobs')[copyIndex()]; the env expression has no copyIndex.
    if (r.copy) for (const j of ctx.variables.jobs as { name: string; args: string[] }[]) out[j.name] = { args: j.args, env: literal(c.env, ctx) as EnvVar[] };
    else out[r.name] = { args: literal(c.args, ctx) as string[], env: literal(c.env, ctx) as EnvVar[] };
  }
  return out;
}

/** The process environment a rendered container would see, with fake values for its Key Vault references. */
function processEnv(env: EnvVar[], key = LIVE_KEY): Record<string, string | undefined> {
  const fake: Record<string, string> = { "stripe-secret-key": key, "database-app-url": "postgres://fake", "rate-limit-salt": "x".repeat(32), "welcome-pepper": "y".repeat(32) };
  return Object.fromEntries(env.map((e) => [e.name, e.secretRef ? fake[e.secretRef] : e.value]));
}

const JOB_OF: Record<string, BillingJob> = {
  "caj-mawica-prd-billing-reconcile": "reconcile",
  "caj-mawica-prd-deletion-resume": "deletion-resume",
  "caj-mawica-prd-billing-finance": "finance-report",
};

let account = { id: ACCOUNT, country: "AU", default_currency: "aud", charges_enabled: true };
beforeEach(() => {
  gates.live = false;
  account = { id: ACCOUNT, country: "AU", default_currency: "aud", charges_enabled: true };
  __resetProductionReadinessForTests();
  __setStripeGatewayForTests({ async retrieveOwnAccount() { return account; } } as unknown as StripeGateway);
});
afterEach(() => {
  __setStripeGatewayForTests(null);
  __resetProductionReadinessForTests();
});

describe("PG2A (1) production billing.json supplies the account-verification configuration", () => {
  it("declares stripeLiveAccount as REQUIRED (no default) and bounded so ARM itself refuses an empty or malformed value", () => {
    const p = billing.parameters.stripeLiveAccount;
    expect(p.type).toBe("string");
    expect("defaultValue" in p).toBe(false);
    // The bounds match the app's form check acct_[A-Za-z0-9]{16,32} (readiness.ts): 5 + 16 and 5 + 32 characters.
    expect([p.minLength, p.maxLength]).toEqual([21, 37]);
    expect("".length < p.minLength!).toBe(true);
  });

  it("every job and the operator job render MAWICA_STRIPE_LIVE_ACCOUNT = the parameter, as a plain value next to every other input the production check reads", () => {
    const jobs = renderJobs(billing, { ...GIVEN, stripeLiveAccount: ACCOUNT });
    expect(Object.keys(jobs).sort()).toEqual([...Object.keys(JOB_OF), "caj-mawica-prd-billing-ops"].sort());
    for (const [name, j] of Object.entries(jobs)) {
      const e = Object.fromEntries(j.env.map((x) => [x.name, x]));
      expect(e.MAWICA_STRIPE_LIVE_ACCOUNT, name).toEqual({ name: "MAWICA_STRIPE_LIVE_ACCOUNT", value: ACCOUNT });
      expect(e.MAWICA_DEPLOY_ENV?.value, name).toBe("production");
      expect(e.NEXT_PUBLIC_SITE_URL?.value, name).toBe(PRODUCTION_ORIGIN);
      expect(e.BETTER_AUTH_URL?.value, name).toBe(PRODUCTION_ORIGIN);
      expect(e.STRIPE_SECRET_KEY, name).toEqual({ name: "STRIPE_SECRET_KEY", secretRef: "stripe-secret-key" });
      // Never a test-only switch, a purchase switch, prices or a webhook secret in a job.
      for (const k of ["MAWICA_ENV", "STRIPE_TEST_CLOCK_ID", "MAWICA_TEST_BILLING_MODE", "MAWICA_NEW_PURCHASES", "MAWICA_STRIPE_LIVE_PRICE_IDS", "STRIPE_WEBHOOK_SECRET"]) {
        expect(e[k], `${name} ${k}`).toBeUndefined();
      }
      expect(j.env.filter((x) => x.name === "MAWICA_STRIPE_LIVE_ACCOUNT"), name).toHaveLength(1);
    }
  });

  it("the account is configuration, not a secret: no Key Vault secret is added and no account id is written into the public template", () => {
    expect(JSON.stringify(billing.variables.secretNames)).toBe(JSON.stringify(before.variables.secretNames));
    expect(read("infra/production/billing.json")).not.toMatch(/acct_[A-Za-z0-9]{8,}/);
    expect(read("infra/production/billing.json")).not.toMatch(/rk_live_|sk_live_|whsec_/);
  });

  it("the pre-PG2A template (the B3 defect) renders no live account, and its jobs refuse with ACCOUNT_CONFIG", () => {
    gates.live = true;
    const old = renderJobs(before, GIVEN);
    for (const [name, j] of Object.entries(old)) {
      expect(j.env.map((x) => x.name), name).not.toContain("MAWICA_STRIPE_LIVE_ACCOUNT");
      expect(productionEnvironmentCheck(processEnv(j.env)), name).toEqual({ ok: false, reason: "ACCOUNT_CONFIG" });
      if (JOB_OF[name]) expect(jobEnvironmentCheck(JOB_OF[name], processEnv(j.env)), name).toMatchObject({ ok: false, code: "PRODUCTION_ACCOUNT_CONFIG" });
    }
  });

  it("apart from the new variable, every rendered job environment is unchanged", () => {
    const now = renderJobs(billing, { ...GIVEN, stripeLiveAccount: ACCOUNT });
    const old = renderJobs(before, GIVEN);
    for (const name of Object.keys(old)) {
      expect(JSON.stringify(now[name].env.filter((x) => x.name !== "MAWICA_STRIPE_LIVE_ACCOUNT")), name).toBe(JSON.stringify(old[name].env));
      expect(now[name].args, name).toEqual(old[name].args);
    }
  });
});

describe("PG2A (2-4) every scheduled production billing job receives and verifies the expected account", () => {
  const jobs = renderJobs(billing, { ...GIVEN, stripeLiveAccount: ACCOUNT });

  it.each(Object.entries(JOB_OF))("%s (%s): the rendered env passes the production checks once live payments are on in code", async (name, job) => {
    expect(jobs[name].args).toEqual(["scripts/billing-job.mts", job]);
    const env = processEnv(jobs[name].env);
    gates.live = true;
    expect(productionEnvironmentCheck(env)).toEqual({ ok: true, account: ACCOUNT });
    expect(jobEnvironmentCheck(job, env)).toEqual({ ok: true, deploy: "production" });
    expect(await verifyJobEnvironment(job, env)).toMatchObject({ ok: true });
  });

  it.each(Object.entries(JOB_OF))("%s (%s): with live payments off in code (as committed) it still refuses, now for that reason only", (name, job) => {
    const env = processEnv(jobs[name].env);
    expect(productionEnvironmentCheck(env)).toEqual({ ok: false, reason: "LIVE_PAYMENTS_OFF" });
    expect(jobEnvironmentCheck(job, env)).toMatchObject({ ok: false, code: "PRODUCTION_LIVE_PAYMENTS_OFF" });
  });
});

describe("PG2A (5) the billing operator job receives the configuration the operator commands need", () => {
  const ops = renderJobs(billing, { ...GIVEN, stripeLiveAccount: ACCOUNT })["caj-mawica-prd-billing-ops"];

  it("renders the account and the operator authentication inputs, and passes the shared production check", () => {
    const e = Object.fromEntries(ops.env.map((x) => [x.name, x.value ?? `secret:${x.secretRef}`]));
    expect(e).toMatchObject({ MAWICA_STRIPE_LIVE_ACCOUNT: ACCOUNT, MAWICA_PROCESS_KIND: "ops", MAWICA_OPERATORS: "[]", MAWICA_OPERATOR_AUTH: "entra-token" });
    gates.live = true;
    expect(productionEnvironmentCheck(processEnv(ops.env))).toEqual({ ok: true, account: ACCOUNT });
  });

  it("ops_override.py keeps the account when it hands the operator's token to one execution", () => {
    const container = { name: "ops", image: `acrmawicaprdtest0.azurecr.io/mawica/jobs@sha256:${"a".repeat(64)}`, command: ["node_modules/.bin/tsx", "--conditions=react-server", "scripts/ops.mts"], env: ops.env };
    const token = `eyJ${"a".repeat(30)}.eyJ${"b".repeat(30)}.${"c".repeat(40)}`;
    const r = spawnSync("python3", ["-I", "infra/production/ops_override.py", "@b64:abc"], { cwd: ROOT, input: JSON.stringify(container), encoding: "utf8", env: { ...process.env, OPS_OPERATOR_TOKEN: token } });
    expect(r.status, r.stderr).toBe(0);
    const env = (JSON.parse(r.stdout) as { containers: { env: EnvVar[] }[] }).containers[0].env;
    expect(env.filter((x) => x.name === "MAWICA_STRIPE_LIVE_ACCOUNT")).toEqual([{ name: "MAWICA_STRIPE_LIVE_ACCOUNT", value: ACCOUNT }]);
  });
});

describe("PG2A (6-9) fail closed: missing, wrong or sandbox accounts never satisfy production", () => {
  const PROD = (over: Record<string, string | undefined> = {}) => ({ ...processEnv(renderJobs(billing, { ...GIVEN, stripeLiveAccount: ACCOUNT })["caj-mawica-prd-billing-ops"].env), ...over });

  it("(6) set-live refuses without the account configuration, before touching the database", async () => {
    gates.live = true;
    expect(await planSetLive(PROD({ MAWICA_STRIPE_LIVE_ACCOUNT: undefined }))).toEqual({ ok: false, code: "PRODUCTION_CONDITIONS", detail: "ACCOUNT_CONFIG" });
    expect(await planSetLive(PROD({ MAWICA_STRIPE_LIVE_ACCOUNT: "" }))).toEqual({ ok: false, code: "PRODUCTION_CONDITIONS", detail: "ACCOUNT_CONFIG" });
    expect(await planSetLive(PROD({ MAWICA_STRIPE_LIVE_ACCOUNT: "acct_short" }))).toEqual({ ok: false, code: "PRODUCTION_CONDITIONS", detail: "ACCOUNT_CONFIG" });
  });

  it("(6) and with live payments off in code (as committed) set-live refuses even with the account", async () => {
    expect(await planSetLive(PROD())).toEqual({ ok: false, code: "PRODUCTION_CONDITIONS", detail: "LIVE_PAYMENTS_OFF" });
  });

  it("(7) a key whose authenticated account is not the configured one is refused by every job", async () => {
    gates.live = true;
    account = { ...account, id: OTHER };
    expect(await verifyProductionAccount(PROD())).toBe(false);
    for (const job of Object.values(JOB_OF)) {
      __resetProductionReadinessForTests();
      expect(await verifyJobEnvironment(job, PROD())).toMatchObject({ ok: false, code: "PRODUCTION_ACCOUNT_UNVERIFIED" });
    }
  });

  it("(8) the sandbox account cannot satisfy production: its test key is refused, and as the configured id Stripe's live answer never matches", async () => {
    gates.live = true;
    // A sandbox key (rk_test_) in production: refused before any Stripe call.
    expect(productionEnvironmentCheck(PROD({ STRIPE_SECRET_KEY: TEST_KEY, MAWICA_STRIPE_LIVE_ACCOUNT: AUTHORITATIVE_SANDBOX_ACCOUNT }))).toEqual({ ok: false, reason: "KEY" });
    // The sandbox id configured as the live account with a live key: the live key's own account is the live one, so verification fails.
    const env = PROD({ MAWICA_STRIPE_LIVE_ACCOUNT: AUTHORITATIVE_SANDBOX_ACCOUNT });
    expect(await verifyProductionAccount(env)).toBe(false);
    __resetProductionReadinessForTests();
    expect(await verifyJobEnvironment("reconcile", env)).toMatchObject({ ok: false, code: "PRODUCTION_ACCOUNT_UNVERIFIED" });
  });

  it("(9) a rendered job missing the account, or with a malformed one, refuses (no fallback, no default)", () => {
    gates.live = true;
    for (const bad of [undefined, "", " ", "acct_", "none", "acct_bad!chars0000000", `acct_${"x".repeat(40)}`]) {
      const env = PROD({ MAWICA_STRIPE_LIVE_ACCOUNT: bad });
      expect(productionEnvironmentCheck(env), String(bad)).toEqual({ ok: false, reason: "ACCOUNT_CONFIG" });
      for (const job of Object.values(JOB_OF)) expect(jobEnvironmentCheck(job, env), `${job} ${String(bad)}`).toMatchObject({ ok: false, code: "PRODUCTION_ACCOUNT_CONFIG" });
    }
  });
});

describe("PG2A (10-11) nothing is activated: live payments and new purchases stay closed by default", () => {
  it("(10) the committed code gates are all off, including livePayments", async () => {
    const actual = await vi.importActual<typeof import("@/modules/billing/flags")>("@/modules/billing/flags");
    expect(Object.values(actual.PAYMENT_GATES).every((g) => g === false)).toBe(true);
    expect(actual.PAYMENT_GATES.livePayments).toBe(false);
  });

  it("(11) the web app's purchase switch still defaults to closed and billing.json has no purchase switch or price input at all", () => {
    const app = JSON.parse(read("infra/production/app.json")) as Tpl;
    expect(app.parameters.newPurchases).toMatchObject({ defaultValue: "closed", allowedValues: ["closed", "open"] });
    expect(app.parameters.stripeLiveAccount.defaultValue).toBe("");
    for (const k of Object.keys(billing.parameters)) expect(k).not.toMatch(/purchase|price|portal|webhook/i);
    expect(JSON.stringify(billing)).not.toMatch(/MAWICA_NEW_PURCHASES|MAWICA_PURCHASE_ALLOWLIST|MAWICA_STRIPE_LIVE_PRICE_IDS/);
  });
});

describe("PG2A (12) staging is unaffected", () => {
  it("staging jobs keep their own sandbox conditions and never receive a live account", () => {
    const jobs = JSON.parse(read("infra/staging/jobs.json")) as Tpl;
    expect(JSON.stringify(jobs)).not.toContain("MAWICA_STRIPE_LIVE_ACCOUNT");
    expect(JSON.stringify(jobs)).not.toContain("stripeLiveAccount");
    expect(read("infra/staging/app.json")).not.toContain("MAWICA_STRIPE_LIVE_ACCOUNT");
    expect(read("infra/staging/app.sh")).not.toContain("STRIPE_LIVE_ACCOUNT");
  });

  it("a staging deployment is never judged by the production account check", () => {
    const staging = { MAWICA_DEPLOY_ENV: "staging", NEXT_PUBLIC_SITE_URL: "https://staging.mawica.com", BETTER_AUTH_URL: "https://staging.mawica.com", STRIPE_SECRET_KEY: TEST_KEY, MAWICA_STRIPE_LIVE_ACCOUNT: ACCOUNT };
    expect(productionEnvironmentCheck(staging)).toEqual({ ok: false, reason: "NOT_PRODUCTION" });
    expect(jobEnvironmentCheck("reconcile", staging).ok).toBe(false);
  });
});

describe("PG2A prod.sh billing-what-if / billing-deploy pass the live account (az stub; nothing reaches Azure)", () => {
  const STUB = resolve(ROOT, "tests/fixtures/prod-az-stub");
  type St = { secrets: string[]; app?: Record<string, unknown>; previews?: { billing: boolean; stripeLiveAccount: string | null }[]; billing_deployments?: { stripeLiveAccount: string | null; schedules: string }[] };
  const run = (mode: string, initial: St, extra: Record<string, string> = {}) => {
    const dir = mkdtempSync(join(tmpdir(), "prod-pg2a-"));
    const state = join(dir, "state.json");
    writeFileSync(state, JSON.stringify(initial));
    const r = spawnSync("bash", [resolve(ROOT, "infra/production/prod.sh"), mode, "ce9f4ca7c0bd"], { encoding: "utf8", input: "",
      env: { ...process.env, PATH: `${STUB}:${process.env.PATH}`, HOME: dir, STUB_STATE: state, AZURE_CONFIG_DIR: join(dir, "az"),
        PROD_SUBSCRIPTION: "11111111-2222-3333-4444-555555555555", STRIPE_LIVE_ACCOUNT: "", ...extra } });
    return { status: r.status, out: `${r.stdout}${r.stderr}`, st: JSON.parse(readFileSync(state, "utf8")) as St };
  };
  const KV = [...SECRETS, "stripe-webhook-secret"];
  const freeApp = (): St => ({ secrets: KV, app: { rules: 0, state: "Succeeded", revision: 3, env: [] } });
  const liveApp = (sa = ACCOUNT): St => ({ secrets: KV, app: { rules: 0, state: "Succeeded", revision: 3, env: [], sa } });

  it("billing-what-if passes the given account to ARM validation and the what-if", () => {
    const r = run("billing-what-if", freeApp(), { STRIPE_LIVE_ACCOUNT: ACCOUNT });
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain("ARM template validation: passed (billing.json)");
    expect(r.out).toContain(`live account ${ACCOUNT} (given)`);
    expect(r.st.previews?.filter((p) => p.billing).map((p) => p.stripeLiveAccount)).toEqual([ACCOUNT, ACCOUNT]);
  });

  it("billing-deploy carries the web app's live account forward when none is given, with schedules still off by default", () => {
    const r = run("billing-deploy", liveApp(), { APPROVED: "yes" });
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain("carried from the web app");
    expect(r.st.billing_deployments).toEqual([expect.objectContaining({ stripeLiveAccount: ACCOUNT, schedules: "false" })]);
  });

  it.each([
    ["no account anywhere", freeApp(), {}, "need the live Stripe account id"],
    ["none", freeApp(), { STRIPE_LIVE_ACCOUNT: "none" }, "need the live Stripe account id"],
    ["malformed", freeApp(), { STRIPE_LIVE_ACCOUNT: "acct_bad!" }, "must be the live account id"],
    ["too short for the app's check", freeApp(), { STRIPE_LIVE_ACCOUNT: "acct_1234567890" }, "must be the live account id"],
    ["different from the web app's", liveApp(), { STRIPE_LIVE_ACCOUNT: OTHER }, "differs from the web app's live billing account"],
    ["unreadable web app", { secrets: KV }, { STRIPE_LIVE_ACCOUNT: ACCOUNT }, "could not read the web app's live billing account"],
  ] as const)("refuses (%s) and deploys nothing", (_label, initial, extra, message) => {
    for (const mode of ["billing-what-if", "billing-deploy"]) {
      const r = run(mode, structuredClone(initial) as St, { APPROVED: "yes", ...extra });
      expect(r.status, `${mode}: ${r.out}`).not.toBe(0);
      expect(r.out).toContain(message);
      expect(r.st.previews ?? []).toHaveLength(0);
      expect(r.st.billing_deployments ?? []).toHaveLength(0);
    }
  });

  it("billing-deploy still needs APPROVED=yes", () => {
    const r = run("billing-deploy", liveApp());
    expect(r.status).not.toBe(0);
    expect(r.out).toContain("STOP: re-run with APPROVED=yes");
    expect(r.st.billing_deployments ?? []).toHaveLength(0);
  });
});
