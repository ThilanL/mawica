// RC (Premium Pass) production templates: live billing is an OPTIONAL input of infra/production/app.json and prod.sh. Local checks
// only, nothing here talks to Azure or Stripe. The env and secret lists are computed from the template expressions (tests/helpers/
// arm-eval.ts) so "omitted = free-only, byte-identical" is proven against the previous template, not asserted by inspection.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { armContext, armEval } from "./helpers/arm-eval";

const ROOT = resolve(__dirname, "..");
const read = (f: string) => readFileSync(resolve(ROOT, f), "utf8");
type Tpl = { parameters: Record<string, { defaultValue?: unknown; allowedValues?: unknown[] }>; variables: Record<string, unknown>; resources: Record<string, unknown>[] };
const app = JSON.parse(read("infra/production/app.json")) as Tpl;
// The free-only template exactly as the Premium Pass RC branch received it (P2D tip `eaf9cb9`), frozen as a fixture (CI checks out
// shallowly, so the commit itself is not available): the baseline the default run must reproduce exactly.
const baseline = JSON.parse(read("tests/fixtures/production-app-free-only.json")) as Tpl;

type EnvVar = { name: string; value?: string; secretRef?: string };
const web = (t: Tpl) => t.resources.find((r) => r.type === "Microsoft.App/containerApps") as { properties: { configuration: { secrets: string }; template: { containers: { env: string }[] } } };
const render = (t: Tpl, given: Record<string, unknown>) => {
  const ctx = armContext(t, given);
  const w = web(t);
  return { env: armEval(w.properties.template.containers[0].env, ctx) as EnvVar[], secrets: armEval(w.properties.configuration.secrets, ctx) as { name: string; keyVaultUrl: string }[], ctx };
};

const FREE = ["database-url", "better-auth-secret", "welcome-pepper", "rate-limit-salt", "resend-api-key", "database-app-url"];
const LIVE = [...FREE, "stripe-secret-key", "stripe-webhook-secret"];
const ACCT = "acct_1LiveAccount0000"; // 16 characters after acct_: the minimum the app accepts (PG2B N-2; was 14, which only prod.sh accepted)
const PRICES = "premium_card=price_1PremiumCard000";
// Parameter sets the free-only app is deployed with today (closed beta, launch, Turnstile deferred, email stop, restore lock).
const FREE_RUNS: Record<string, unknown>[] = [
  { existingSecrets: FREE },
  { existingSecrets: [...FREE, "beta-tester-allowlist", "turnstile-secret-key"], betaAllowlistReady: true, turnstileSiteKey: "0x4AAAAAAAtestSiteKey00", registrationMode: "public", releaseMode: "public" },
  { existingSecrets: FREE, emailProvider: "resend", moderationNotifyEmail: "hello@mawica.com", turnstileEnabled: "0", disableExternalEmail: "1", restoreLock: "1" },
  // The live Stripe secrets may already be in Key Vault for the billing jobs (P3) while the web app stays free-only.
  { existingSecrets: [...LIVE, "purchase-allowlist"] },
];

describe("production app.json: live billing is optional and absent by default", () => {
  it.each(FREE_RUNS.map((p, i) => [i, p] as const))("free-only parameter set %i renders the identical env and secret lists as before", (_i, given) => {
    const now = render(app, given), before = render(baseline, given);
    expect(JSON.stringify(now.env)).toBe(JSON.stringify(before.env));
    expect(JSON.stringify(now.secrets)).toBe(JSON.stringify(before.secrets));
    expect(JSON.stringify(now.env)).not.toMatch(/STRIPE|PURCHASE/);
    expect(now.ctx.variables.liveBilling).toBe(false);
  });

  it("the new inputs default to off: no account, no prices, no portal, purchases closed", () => {
    expect(app.parameters.stripeLiveAccount.defaultValue).toBe("");
    expect(app.parameters.stripeLivePriceIds.defaultValue).toBe("");
    expect(app.parameters.stripePortalConfigurationId.defaultValue).toBe("");
    expect(app.parameters.newPurchases).toMatchObject({ defaultValue: "closed", allowedValues: ["closed", "open"] });
    for (const k of ["stripeSandbox", "stagingSandboxPayments", "stagingGates"]) expect(app.parameters[k]).toBeUndefined();
  });

  it("an account id without both live secrets in Key Vault wires nothing", () => {
    for (const secrets of [FREE, [...FREE, "stripe-secret-key"], [...FREE, "stripe-webhook-secret"]]) {
      const r = render(app, { existingSecrets: secrets, stripeLiveAccount: ACCT, stripeLivePriceIds: PRICES, newPurchases: "open" });
      expect(r.env.map((e) => e.name)).not.toContain("STRIPE_SECRET_KEY");
      expect(r.env.map((e) => e.name)).not.toContain("MAWICA_NEW_PURCHASES");
    }
  });
});

describe("production app.json: Premium Pass live configuration", () => {
  const premium = (extra: Record<string, unknown> = {}) => render(app, { existingSecrets: LIVE, stripeLiveAccount: ACCT, stripeLivePriceIds: PRICES, ...extra });
  const byName = (env: EnvVar[]) => Object.fromEntries(env.map((e) => [e.name, e]));

  it("wires the key and webhook secret as Key Vault references, the account and prices as plain values, and the switch closed", () => {
    const { env, secrets } = premium();
    const e = byName(env);
    expect(e.STRIPE_SECRET_KEY).toEqual({ name: "STRIPE_SECRET_KEY", secretRef: "stripe-secret-key" });
    expect(e.STRIPE_WEBHOOK_SECRET).toEqual({ name: "STRIPE_WEBHOOK_SECRET", secretRef: "stripe-webhook-secret" });
    expect(e.MAWICA_STRIPE_LIVE_ACCOUNT).toEqual({ name: "MAWICA_STRIPE_LIVE_ACCOUNT", value: ACCT });
    expect(e.MAWICA_STRIPE_LIVE_PRICE_IDS).toEqual({ name: "MAWICA_STRIPE_LIVE_PRICE_IDS", value: PRICES });
    expect(e.MAWICA_NEW_PURCHASES).toEqual({ name: "MAWICA_NEW_PURCHASES", value: "closed" });
    expect(e.MAWICA_DEPLOY_ENV.value).toBe("production");
    // Premium Pass needs no Plus setting at all.
    expect(e.STRIPE_PORTAL_CONFIGURATION_ID).toBeUndefined();
    expect(e.MAWICA_PURCHASE_ALLOWLIST).toBeUndefined();
    for (const name of ["stripe-secret-key", "stripe-webhook-secret"]) {
      expect(secrets.find((s) => s.name === name)?.keyVaultUrl).toMatch(new RegExp(`\\.vault\\.azure\\.net/secrets/${name}$`));
    }
  });

  it("no secret value is ever a plain value", () => {
    const { env } = premium({ existingSecrets: [...LIVE, "purchase-allowlist"], newPurchases: "open", stripePortalConfigurationId: "bpc_1Portal0000" });
    for (const name of ["STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET", "MAWICA_PURCHASE_ALLOWLIST"]) {
      const v = env.find((x) => x.name === name)!;
      expect(v.secretRef).toBeTruthy();
      expect(v.value).toBeUndefined();
    }
    expect(JSON.stringify(env)).not.toMatch(/(sk|rk)_(live|test)_|whsec_/);
    expect(read("infra/production/app.json")).not.toMatch(/(sk|rk)_(live|test)_[A-Za-z0-9]|whsec_[A-Za-z0-9]/);
  });

  it("the purchase allowlist is wired only when its secret exists; the portal only when given", () => {
    expect(byName(premium({ existingSecrets: [...LIVE, "purchase-allowlist"] }).env).MAWICA_PURCHASE_ALLOWLIST).toEqual({ name: "MAWICA_PURCHASE_ALLOWLIST", secretRef: "purchase-allowlist" });
    expect(byName(premium({ stripePortalConfigurationId: "bpc_1Portal0000" }).env).STRIPE_PORTAL_CONFIGURATION_ID?.value).toBe("bpc_1Portal0000");
    expect(byName(premium({ newPurchases: "open" }).env).MAWICA_NEW_PURCHASES.value).toBe("open");
  });

  it("the web identity gets per-secret grants for the billing secrets only once live billing is configured", () => {
    expect(app.variables.billingSecretGrants).toEqual([
      { identity: "id-mawica-prd-app", secret: "stripe-secret-key" },
      { identity: "id-mawica-prd-app", secret: "stripe-webhook-secret" },
      { identity: "id-mawica-prd-app", secret: "purchase-allowlist" },
    ]);
    const grant = app.resources.find((r) => (r.copy as { name?: string } | undefined)?.name === "billingSecretGrants")!;
    expect(grant.condition).toBe("[and(variables('liveBilling'), contains(parameters('existingSecrets'), variables('billingSecretGrants')[copyIndex()].secret))]");
    expect(String(grant.scope)).toContain("'/secrets/', variables('billingSecretGrants')[copyIndex()].secret");
    expect((app.resources.find((r) => r.type === "Microsoft.App/containerApps") as { dependsOn: string[] }).dependsOn).toContain("billingSecretGrants");
    // The free-only grant list is unchanged.
    expect(app.variables.secretGrants).toEqual(baseline.variables.secretGrants);
  });
});

describe("prod.sh: live billing inputs (stand-in az; nothing reaches Azure)", () => {
  const STUB = resolve(ROOT, "tests/fixtures/prod-az-stub");
  const SECRETS = ["database-url", "better-auth-secret", "welcome-pepper", "rate-limit-salt", "resend-api-key", "pg-app-password", "pg-migrate-password",
    "database-app-url", "database-migrate-url", "beta-tester-allowlist", "turnstile-secret-key"];
  type App = Record<string, unknown> & { env: string[] };
  type St = { secrets: string[]; grant_delay: number; arm_incremental?: boolean; app?: App; deployments?: unknown[] };
  const closedBeta = (secrets: string[] = SECRETS, extra: Partial<App> = {}): St => ({ secrets, grant_delay: -5, arm_incremental: true,
    app: { rules: 0, cidrs: [], state: "Succeeded", from: "no-reply@mail.mawica.com", revision: 3, reg: "invite", rel: "beta", tsk: "0x4AAAAAAAtestSiteKey00",
      env: ["MAWICA_REGISTRATION_MODE", "MAWICA_RELEASE", "TURNSTILE_SITE_KEY", "TURNSTILE_SECRET_KEY", "MAWICA_BETA_ALLOWLIST"], alert: false, ...extra } });
  const prod = (initial: St, extra: Record<string, string> = {}) => {
    const dir = mkdtempSync(join(tmpdir(), "prod-billing-"));
    const state = join(dir, "state.json");
    writeFileSync(state, JSON.stringify(initial));
    const r = spawnSync("bash", [resolve(ROOT, "infra/production/prod.sh"), "web", "ce9f4ca7c0bd"], { encoding: "utf8", input: "",
      env: { ...process.env, PATH: `${STUB}:${process.env.PATH}`, HOME: dir, STUB_STATE: state, AZURE_CONFIG_DIR: join(dir, "az"),
        PROD_SUBSCRIPTION: "11111111-2222-3333-4444-555555555555", OWNER_CIDR: "", EMAIL_FROM_AUTH: "no-reply@mail.mawica.com", APPROVED: "yes", BETA: "yes", ...extra } });
    return { status: r.status, out: `${r.stdout}${r.stderr}`, st: JSON.parse(readFileSync(state, "utf8")) as St };
  };
  const LIVE_SECRETS = [...SECRETS, "stripe-secret-key", "stripe-webhook-secret"];
  const PREMIUM = { STRIPE_LIVE_ACCOUNT: ACCT, STRIPE_LIVE_PRICE_IDS: PRICES };

  it("an ordinary web run (no billing input) deploys the free-only app: no Stripe variable, purchases closed", () => {
    const r = prod(closedBeta());
    expect(r.status, r.out).toBe(0);
    expect(r.st.app?.env.join(",")).not.toMatch(/STRIPE|PURCHASE/);
    expect(r.st.app?.np).toBeNull();
    expect(r.out).not.toMatch(/live billing|PURCHASES:/);
  });

  it("Premium Pass only: wired with the switch closed by default; carried forward by a later run that does not mention it", () => {
    const first = prod(closedBeta(LIVE_SECRETS), PREMIUM);
    expect(first.status, first.out).toBe(0);
    expect(first.out).toContain("products: Premium Pass only (Plus stays unavailable)");
    expect(first.out).toContain("PURCHASES: closed");
    expect(first.st.app).toMatchObject({ sa: ACCT, sp: PRICES, np: "closed", spc: "" });
    expect(first.st.app?.env).toEqual(expect.arrayContaining(["STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET", "MAWICA_STRIPE_LIVE_ACCOUNT", "MAWICA_STRIPE_LIVE_PRICE_IDS", "MAWICA_NEW_PURCHASES"]));
    expect(first.st.app?.env).not.toContain("STRIPE_PORTAL_CONFIGURATION_ID");
    const later = prod({ ...first.st, secrets: LIVE_SECRETS });
    expect(later.status, later.out).toBe(0);
    expect(later.st.app).toMatchObject({ sa: ACCT, sp: PRICES, np: "closed" });
  });

  it("the switch: open needs the allowlist or an explicit PURCHASE_AUDIENCE=everyone; it carries forward; closed closes it", () => {
    expect(prod(closedBeta(LIVE_SECRETS), { ...PREMIUM, PURCHASES: "open" }).out).toContain("opens purchases to EVERYONE");
    const allow = prod(closedBeta([...LIVE_SECRETS, "purchase-allowlist"]), { ...PREMIUM, PURCHASES: "open" });
    expect(allow.status, allow.out).toBe(0);
    expect(allow.out).toContain("PURCHASES: OPEN for the addresses in purchase-allowlist only");
    expect(allow.st.app?.env).toContain("MAWICA_PURCHASE_ALLOWLIST");
    expect(allow.st.app?.np).toBe("open");
    const carried = prod({ ...allow.st, secrets: [...LIVE_SECRETS, "purchase-allowlist"] });
    expect(carried.st.app?.np).toBe("open");
    const closed = prod({ ...carried.st, secrets: [...LIVE_SECRETS, "purchase-allowlist"] }, { PURCHASES: "closed" });
    expect(closed.status, closed.out).toBe(0);
    expect(closed.st.app?.np).toBe("closed");
    const everyone = prod(closedBeta(LIVE_SECRETS), { ...PREMIUM, PURCHASES: "open", PURCHASE_AUDIENCE: "everyone" });
    expect(everyone.status, everyone.out).toBe(0);
    expect(everyone.out).toContain("PURCHASES: OPEN to everyone");
  });

  it.each([
    [{ PURCHASES: "open" }, "PURCHASES=open needs live billing"],
    [{ PURCHASES: "maybe" }, "PURCHASES must be open or closed"],
    [{ STRIPE_LIVE_PRICE_IDS: PRICES }, "need STRIPE_LIVE_ACCOUNT"],
    [{ STRIPE_LIVE_ACCOUNT: "acct_bad!" , STRIPE_LIVE_PRICE_IDS: PRICES }, "must be the live account id"],
    [{ STRIPE_LIVE_ACCOUNT: ACCT }, "needs premium_card"],
    [{ STRIPE_LIVE_ACCOUNT: ACCT, STRIPE_LIVE_PRICE_IDS: "premium_card=sk_live_abcdefghijkl" }, "code=price_... pairs"],
    [{ STRIPE_LIVE_ACCOUNT: ACCT, STRIPE_LIVE_PRICE_IDS: `${PRICES},plus_month=price_1PlusMonth0000` }, "both plus_month and plus_year"],
    [{ ...PREMIUM, STRIPE_PORTAL_CONFIGURATION_ID: "bpc_1Portal0000" }, "is for Plus"],
  ])("refuses %o", (extra, message) => {
    const r = prod(closedBeta(LIVE_SECRETS), extra as Record<string, string>);
    expect(r.status).not.toBe(0);
    expect(r.out).toContain(message);
    expect(r.st.deployments ?? []).toHaveLength(0);
  });

  it("refuses live billing until both live secrets are in Key Vault", () => {
    const r = prod(closedBeta([...SECRETS, "stripe-secret-key"]), PREMIUM);
    expect(r.status).not.toBe(0);
    expect(r.out).toContain("live billing needs stripe-webhook-secret in Key Vault");
  });

  it("Plus adds both prices and the portal; STRIPE_LIVE_ACCOUNT=none removes live billing (and the switch) again", () => {
    const plus = prod(closedBeta(LIVE_SECRETS), { STRIPE_LIVE_ACCOUNT: ACCT, STRIPE_LIVE_PRICE_IDS: `${PRICES},plus_month=price_1PlusMonth0000,plus_year=price_1PlusYear00000`, STRIPE_PORTAL_CONFIGURATION_ID: "bpc_1Portal0000" });
    expect(plus.status, plus.out).toBe(0);
    expect(plus.out).toContain("products: Premium Pass and Plus");
    expect(plus.st.app?.env).toContain("STRIPE_PORTAL_CONFIGURATION_ID");
    const off = prod({ ...plus.st, secrets: LIVE_SECRETS }, { STRIPE_LIVE_ACCOUNT: "none", STRIPE_LIVE_PRICE_IDS: "none", STRIPE_PORTAL_CONFIGURATION_ID: "none" });
    expect(off.status, off.out).toBe(0);
    expect(off.st.app?.env.join(",")).not.toMatch(/STRIPE|PURCHASE/);
  });

  it("the secret store modes accept only live-form values and never print them", () => {
    const sh = read("infra/production/prod.sh");
    expect(sh).toContain("re='rk_live_[A-Za-z0-9]{20,255}'");
    expect(sh).toContain("re='whsec_[A-Za-z0-9+/=_-]{16,255}'");
    expect(sh).toMatch(/read -r -s -p "\$label: " k/);
    const tpl = JSON.parse(read("infra/production/billing-secret.json")) as Tpl;
    expect(tpl.parameters.secretName.allowedValues).toEqual(["stripe-secret-key", "stripe-webhook-secret", "purchase-allowlist"]);
    expect((tpl.parameters.secretValue as { type?: string }).type).toBe("secureString");
  });
});

describe("prod.sh: retire / reactivate (connection budget P2D §1.3; live-compatible rollback)", () => {
  const STUB = resolve(ROOT, "tests/fixtures/prod-az-stub");
  type St = Record<string, unknown> & { app?: Record<string, unknown> };
  const rev = (mode: string, revision: string, initial: St, extra: Record<string, string> = {}) => {
    const dir = mkdtempSync(join(tmpdir(), "prod-rev-"));
    const state = join(dir, "state.json");
    writeFileSync(state, JSON.stringify(initial));
    const r = spawnSync("bash", [resolve(ROOT, "infra/production/prod.sh"), mode, revision], { encoding: "utf8", input: "",
      env: { ...process.env, PATH: `${STUB}:${process.env.PATH}`, HOME: dir, STUB_STATE: state, AZURE_CONFIG_DIR: join(dir, "az"),
        PROD_SUBSCRIPTION: "11111111-2222-3333-4444-555555555555", ...extra } });
    return { status: r.status, out: `${r.stdout}${r.stderr}`, st: JSON.parse(readFileSync(state, "utf8")) as St };
  };
  const live = (): St => ({ secrets: [], app: { rules: 0, state: "Succeeded", revision: 5, serving: "ca-mawica-prd--0000005" } });

  it("needs APPROVED=yes and never retires the revision that serves traffic", () => {
    expect(rev("retire", "ca-mawica-prd--0000004", live()).out).toContain("STOP: re-run with APPROVED=yes");
    const serving = rev("retire", "ca-mawica-prd--0000005", live(), { APPROVED: "yes" });
    expect(serving.status).not.toBe(0);
    expect(serving.out).toContain("serves traffic");
    expect(serving.st.deactivated).toBeUndefined();
  });

  it("retires the previous revision and prints the rollback command", () => {
    const r = rev("retire", "ca-mawica-prd--0000004", live(), { APPROVED: "yes" });
    expect(r.status, r.out).toBe(0);
    expect(r.st.deactivated).toEqual(["ca-mawica-prd--0000004"]);
    expect(r.out).toContain("reactivate ca-mawica-prd--0000004");
  });

  it("reactivate waits for Healthy, moves no traffic, and names the promote and retire steps", () => {
    const r = rev("reactivate", "ca-mawica-prd--0000004", live(), { APPROVED: "yes" });
    expect(r.status, r.out).toBe(0);
    expect(r.st.activated).toEqual(["ca-mawica-prd--0000004"]);
    expect(r.st.promotions).toBeUndefined();
    expect(r.out).toContain("promote ca-mawica-prd--0000004, then APPROVED=yes");
    expect(r.out).toContain("retire ca-mawica-prd--0000005");
    const sick = rev("reactivate", "ca-mawica-prd--0000004", { ...live(), revision_state: "true\tUnhealthy\tRunning" }, { APPROVED: "yes" });
    expect(sick.status).not.toBe(0);
    expect(sick.out).toContain("did not become Healthy");
  });

  it("promote now points at retiring the previous revision", () => {
    expect(read("infra/production/prod.sh")).toContain('retire the previous revision (connection budget): APPROVED=yes $0 retire ${prev:-<revision>}');
  });
});
