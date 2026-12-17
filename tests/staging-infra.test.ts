// Staging readiness §3 (access, email, test-only features) and §4 (I-1 to I-6 infrastructure definitions). Local checks only: nothing
// here talks to Azure, Stripe or an email provider. Templates are parsed and inspected; Python helpers run on fixed inputs.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { configuredDeletionRegistry } from "@/modules/account/registry";
import { emailDeliveryEnabled } from "@/modules/delivery/email/eligibility";
import { localOutboxAllowed, resolveAllowlist, resolveEmailConfig } from "@/modules/email/config";
import { createEmailService } from "@/modules/email/service";

const ROOT = resolve(__dirname, "..");
const read = (f: string) => readFileSync(resolve(ROOT, f), "utf8");
const LOOPBACK_DB = "postgresql://u:p@127.0.0.1:5433/mawica_test";
const REMOTE_DB = "postgresql://u:p@psql-mawica-stg-urw2b.postgres.database.azure.com:5432/mawica";
afterEach(() => vi.unstubAllEnvs());

describe("§3 staging email: only approved test recipients", () => {
  it("staging always requires the recipient allowlist, whatever MAWICA_EMAIL_ALLOWLIST_REQUIRED says", () => {
    for (const required of [undefined, "0", "1"]) {
      const a = resolveAllowlist({ MAWICA_DEPLOY_ENV: "staging", MAWICA_EMAIL_ALLOWLIST_REQUIRED: required as "0" | "1" | undefined });
      expect(a).toMatchObject({ required: true, problems: [expect.stringContaining("required")] });
      expect(a.recipients?.size).toBe(0); // fail closed: nobody
    }
    expect(resolveAllowlist({ MAWICA_DEPLOY_ENV: "staging", EMAIL_RECIPIENT_ALLOWLIST: "Tester@Example.test" }).recipients).toEqual(new Set(["tester@example.test"]));
    expect(resolveAllowlist({}).recipients).toBeNull(); // unchanged elsewhere
  });

  it("a staging service sends to an allowlisted tester and blocks a real customer before any transport", async () => {
    const sent: string[] = [];
    const transport = { name: "fake" as const, external: true, send: async (m: { to: string }) => { sent.push(m.to); return { status: "accepted" as const, providerRef: "ref" }; } };
    const svc = createEmailService({ DATABASE_URL: REMOTE_DB, NODE_ENV: "production", MAWICA_DEPLOY_ENV: "staging", EMAIL_RECIPIENT_ALLOWLIST: "tester@example.test", MAWICA_EMAIL_ALLOWLIST_REQUIRED: "0" },
      { transport, log: () => {}, config: { provider: "resend", apiKey: "re_fake", from: "noreply@example.test", problems: [] } });
    const msg = (to: string) => ({ to, subject: "Your code", text: "123456", html: "<p>123456</p>" });
    expect(await svc.send("auth-code", msg("customer@example.test"))).toMatchObject({ ok: false, reason: "blocked" });
    expect(await svc.send("auth-code", msg("TESTER@example.test"))).toMatchObject({ ok: true });
    expect(sent).toEqual(["TESTER@example.test"]);
  });

  it("the sign-in email service is built with the deployment identity", () => {
    expect(read("src/modules/email/auth-code.ts")).toContain("MAWICA_DEPLOY_ENV: process.env.MAWICA_DEPLOY_ENV");
  });

  it("greeting delivery (third-party recipients) can never be enabled in staging", () => {
    expect(emailDeliveryEnabled({ EMAIL_DELIVERY_ENABLED: "1" })).toBe(true);
    expect(emailDeliveryEnabled({ EMAIL_DELIVERY_ENABLED: "1", MAWICA_DEPLOY_ENV: "staging" })).toBe(false);
  });
});

describe("§3 test-only features never run in a deployed environment", () => {
  it("the local outbox (readable sign-in codes) is refused in staging and production, even with MAWICA_ENV=local and a loopback database", () => {
    expect(localOutboxAllowed({ NODE_ENV: "development", DATABASE_URL: LOOPBACK_DB })).toBe(true); // local development unchanged
    expect(localOutboxAllowed({ NODE_ENV: "production", MAWICA_ENV: "local", DATABASE_URL: LOOPBACK_DB })).toBe(true); // deliberate local prod run unchanged
    for (const deploy of ["staging", "production"]) {
      expect(localOutboxAllowed({ NODE_ENV: "production", MAWICA_ENV: "local", MAWICA_DEPLOY_ENV: deploy, DATABASE_URL: LOOPBACK_DB })).toBe(false);
      expect(localOutboxAllowed({ NODE_ENV: "development", MAWICA_DEPLOY_ENV: deploy, DATABASE_URL: LOOPBACK_DB })).toBe(false);
      expect(resolveEmailConfig({ NODE_ENV: "production", MAWICA_ENV: "local", MAWICA_DEPLOY_ENV: deploy, DATABASE_URL: LOOPBACK_DB, EMAIL_PROVIDER: "local-outbox" }).provider).toBe("none");
    }
  });

  it("the temp-file deletion registry is never used in staging or production", () => {
    vi.stubEnv("MAWICA_DELETION_REGISTRY_PATH", "");
    delete process.env.MAWICA_DELETION_REGISTRY_PATH;
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("MAWICA_ENV", "local");
    vi.stubEnv("MAWICA_DEPLOY_ENV", "staging");
    expect(configuredDeletionRegistry()).toBeNull();
    vi.stubEnv("MAWICA_DEPLOY_ENV", "local");
    expect(configuredDeletionRegistry()).not.toBeNull(); // unchanged for a deliberate local run
  });

  it("test clocks and MAWICA_ENV=local close the staging purchase path (staging-sandbox tests cover the matrix)", () => {
    const src = read("src/modules/billing/staging-sandbox.ts");
    expect(src).toContain('if (env.MAWICA_ENV !== undefined || (env.STRIPE_TEST_CLOCK_ID ?? "") !== "") return { ok: false, reason: "TEST_ONLY_SWITCH" };');
  });
});

describe("I-1 to I-4: the web app template (app.json)", () => {
  const t = JSON.parse(read("infra/staging/app.json"));
  const web = t.resources.find((r: { type: string }) => r.type === "Microsoft.App/containerApps");
  const env: string = web.properties.template.containers[0].env;
  it("I-1: the web app always identifies itself as staging", () => {
    expect(env).toContain("createObject('name', 'MAWICA_DEPLOY_ENV', 'value', 'staging')");
  });
  it("I-2: Stripe secrets are Key Vault references read by the web identity, wired only with stripeSandbox", () => {
    const secrets: string = web.properties.configuration.secrets;
    for (const n of ["stripe-secret-key", "stripe-webhook-secret", "staging-purchase-allowlist"]) {
      expect(secrets).toContain(`createObject('name', '${n}', 'keyVaultUrl', concat(variables('kvUri'), '${n}'), 'identity', variables('appId'))`);
    }
    for (const [name, ref] of [["STRIPE_SECRET_KEY", "stripe-secret-key"], ["STRIPE_WEBHOOK_SECRET", "stripe-webhook-secret"], ["MAWICA_STAGING_PURCHASE_ALLOWLIST", "staging-purchase-allowlist"]]) {
      expect(env).toContain(`createObject('name', '${name}', 'secretRef', '${ref}')`);
    }
    expect(JSON.stringify(t)).not.toMatch(/rk_(test|live)_[A-Za-z0-9]{10}|whsec_[A-Za-z0-9]{10}/); // no secret values in the template
  });
  it("I-3: purchasing stays closed by default (switch 0, no gates); the portal id only when set", () => {
    expect(t.parameters.stagingSandboxPayments.defaultValue).toBe("0");
    expect(t.parameters.stagingGates.defaultValue).toBe("");
    expect(env).toContain("createObject('name', 'MAWICA_STAGING_SANDBOX_PAYMENTS', 'value', parameters('stagingSandboxPayments'))");
    expect(env).toContain("if(and(parameters('stripeSandbox'), not(empty(parameters('stripePortalConfigurationId'))))");
  });
  it("I-4: ingress allow rules only from ingressAllowCidrs (Allow only; empty = public)", () => {
    expect(web.properties.configuration.ingress).toContain("if(empty(parameters('ingressAllowCidrs')), createObject(), createObject('ipSecurityRestrictions', variables('ipRules')))");
    expect(t.variables.copy[0].input).toMatchObject({ action: "Allow" });
  });
});

describe("I-2 / I-4 / I-6 deployment helpers (web_params.py, ingress_rules.py, stripe-secrets)", () => {
  const ENV_ID = "/subscriptions/d5b6244c-44ac-49fb-9e93-a628acfea802/resourceGroups/rg-mawica-staging-aue/providers/Microsoft.App/managedEnvironments/cae-mawica-stg";
  const AZ = "https://ca-mawica-stg.lemonmushroom-f91c9fdb.australiaeast.azurecontainerapps.io";
  const CERT = `${ENV_ID}/managedCertificates/mc-cae-mawica-stg-staging-mawica-1234`;
  const STRIPE_SECRETS = ["stripe-secret-key", "stripe-webhook-secret", "staging-purchase-allowlist"];
  const RULES = [{ name: "owner", cidr: "203.0.113.7/32" }, { name: "stripe-webhook-1", cidr: "198.51.100.10/32" }];
  const LIVE = { exists: true, customDomains: [{ name: "staging.mawica.com", certificateId: CERT, bindingType: "SniEnabled" }], env: { NEXT_PUBLIC_SITE_URL: "https://staging.mawica.com" } };
  const decide = (live: object, request: Record<string, string> = {}, secrets: string[] = STRIPE_SECRETS) => {
    const r = spawnSync("python3", ["-I", resolve(ROOT, "infra/staging/web_params.py")], { input: JSON.stringify({ envId: ENV_ID, azureDefaultUrl: AZ, live, request, secrets }), encoding: "utf8" });
    return { status: r.status, out: r.status === 0 ? JSON.parse(r.stdout) : null, err: r.stderr };
  };

  it("opens the payment window only with Stripe wired, gates, the staging site and an ingress allowlist", () => {
    const req = { STRIPE_SANDBOX: "yes", STAGING_SANDBOX_PAYMENTS: "1", STAGING_GATES: "checkout,subscriptions", INGRESS_RULES: JSON.stringify(RULES) };
    expect(decide(LIVE, req).out).toMatchObject({ stripeSandbox: true, stagingSandboxPayments: "1", stagingGates: "checkout,subscriptions", ingressAllowCidrs: RULES });
    expect(decide(LIVE, { ...req, INGRESS_RULES: "public" }).err).toMatch(/ingress allowlist/);
    expect(decide(LIVE, { ...req, STAGING_GATES: "none" }).err).toMatch(/needs STAGING_GATES/);
    expect(decide(LIVE, { ...req, STRIPE_SANDBOX: "no" }).err).toMatch(/needs STRIPE_SANDBOX=yes/);
    expect(decide(LIVE, req, ["stripe-secret-key"]).err).toMatch(/missing for the Stripe sandbox: stripe-webhook-secret, staging-purchase-allowlist/);
    expect(decide({ exists: true, customDomains: null, env: { NEXT_PUBLIC_SITE_URL: AZ } }, req).err).toMatch(/only at https:\/\/staging\.mawica\.com/);
    expect(decide(LIVE, { ...req, STAGING_GATES: "checkout,livePayments" }).err).toMatch(/subset/);
    expect(decide(LIVE, { ...req, STAGING_SANDBOX_PAYMENTS: "yes" }).err).toMatch(/0 or 1/);
    expect(decide(LIVE, { ...req, STRIPE_PORTAL_CONFIGURATION_ID: "not-a-config" }).err).toMatch(/bpc_/);
  });

  it("a redeploy carries the live Stripe wiring, switch, gates, portal id and ingress allowlist forward (never silently dropped)", () => {
    const live = { ...LIVE, env: { ...LIVE.env, STRIPE_SECRET_KEY: "stripe-secret-key", MAWICA_STAGING_SANDBOX_PAYMENTS: "1", MAWICA_STAGING_GATES: "checkout,premiumPurchases", STRIPE_PORTAL_CONFIGURATION_ID: "bpc_1AbCdEfGhIjK" },
      ipSecurityRestrictions: RULES.map((r) => ({ name: r.name, ipAddressRange: r.cidr, action: "Allow" })) };
    expect(decide(live).out).toMatchObject({ stripeSandbox: true, stagingSandboxPayments: "1", stagingGates: "checkout,premiumPurchases", stripePortalConfigurationId: "bpc_1AbCdEfGhIjK", ingressAllowCidrs: RULES });
    expect(decide(live, { STAGING_SANDBOX_PAYMENTS: "0", INGRESS_RULES: "public" }).out).toMatchObject({ stagingSandboxPayments: "0", ingressAllowCidrs: [] }); // the approved close-down
    expect(decide(live, { INGRESS_RULES: "public" }).status).toBe(1); // cannot open access while payments are on
    expect(decide({ ...live, ipSecurityRestrictions: [{ name: "x", ipAddressRange: "1.2.3.4/32", action: "Deny" }] }).err).toMatch(/non-Allow/);
  });

  it("the default is unchanged: no Stripe, closed, public", () => {
    expect(decide(LIVE, {}, []).out).toMatchObject({ stripeSandbox: false, stagingSandboxPayments: "0", stagingGates: "", newPurchases: "closed", ingressAllowCidrs: [] });
  });

  it("RC: the P2C purchase switch (NEW_PURCHASES) defaults closed, opens only inside the sandbox window, and carries forward", () => {
    const req = { STRIPE_SANDBOX: "yes", STAGING_SANDBOX_PAYMENTS: "1", STAGING_GATES: "checkout,premiumPurchases", INGRESS_RULES: JSON.stringify(RULES) };
    expect(decide(LIVE, req).out).toMatchObject({ newPurchases: "closed" });
    expect(decide(LIVE, { ...req, NEW_PURCHASES: "open" }).out).toMatchObject({ newPurchases: "open", stagingSandboxPayments: "1" });
    expect(decide(LIVE, { ...req, NEW_PURCHASES: "yes" }).err).toMatch(/NEW_PURCHASES must be open or closed/);
    expect(decide(LIVE, { ...req, STAGING_SANDBOX_PAYMENTS: "0", NEW_PURCHASES: "open" }).err).toMatch(/needs the staging sandbox payment window/);
    const live = { ...LIVE, env: { ...LIVE.env, STRIPE_SECRET_KEY: "stripe-secret-key", MAWICA_STAGING_SANDBOX_PAYMENTS: "1", MAWICA_STAGING_GATES: "checkout,premiumPurchases", MAWICA_NEW_PURCHASES: "open" },
      ipSecurityRestrictions: RULES.map((r) => ({ name: r.name, ipAddressRange: r.cidr, action: "Allow" })) };
    expect(decide(live).out).toMatchObject({ newPurchases: "open" });
    expect(decide(live, { NEW_PURCHASES: "closed" }).out).toMatchObject({ newPurchases: "closed", stagingSandboxPayments: "1" }); // emergency close, window stays
    // Closing the window while the switch is carried forward as open is refused: close the switch in the same run.
    expect(decide(live, { STAGING_SANDBOX_PAYMENTS: "0", INGRESS_RULES: "public" }).err).toMatch(/needs the staging sandbox payment window/);
    expect(decide(live, { STAGING_SANDBOX_PAYMENTS: "0", NEW_PURCHASES: "closed", INGRESS_RULES: "public" }).out).toMatchObject({ newPurchases: "closed", stagingSandboxPayments: "0" });
    // Without the Stripe sandbox the switch is not wired at all (template: inside the stripeSandbox block).
    expect(decide(LIVE, {}, []).out.newPurchases).toBe("closed");
    const t = JSON.parse(read("infra/staging/app.json"));
    expect(t.parameters.newPurchases).toMatchObject({ defaultValue: "closed", allowedValues: ["closed", "open"] });
    expect(read("infra/staging/app.json")).toContain("createObject('name', 'MAWICA_STAGING_GATES', 'value', parameters('stagingGates')), createObject('name', 'MAWICA_NEW_PURCHASES', 'value', parameters('newPurchases'))), createArray())");
    expect(read("infra/staging/app.sh")).toContain("MAWICA_NEW_PURCHASES: properties.template.containers[0].env[?name=='MAWICA_NEW_PURCHASES'].value | [0]");
  });

  it("ingress_rules.py builds owner/tester and Stripe webhook rules and fails closed", () => {
    const dir = mkdtempSync(join(tmpdir(), "mawica-ingress-"));
    const file = (name: string, text: string) => { const p = join(dir, name); writeFileSync(p, text); return p; };
    const runRules = (people: string, stripe: string) => spawnSync("python3", ["-I", resolve(ROOT, "infra/staging/ingress_rules.py"), file("p.txt", people), file("s.txt", stripe)], { encoding: "utf8" });
    try {
      const ok = runRules("# people\nowner 203.0.113.7/32\nTester 2001:db8::1/128\n", "198.51.100.10\n198.51.100.11\n198.51.100.10\n");
      expect(ok.status).toBe(0);
      expect(JSON.parse(ok.stdout)).toEqual([{ name: "owner", cidr: "203.0.113.7/32" }, { name: "tester", cidr: "2001:db8::1/128" }, { name: "stripe-webhook-1", cidr: "198.51.100.10/32" }, { name: "stripe-webhook-2", cidr: "198.51.100.11/32" }]);
      for (const [people, stripe, msg] of [
        ["", "198.51.100.10\n", /no people/], ["owner 203.0.113.7/32\n", "", /no Stripe/], ["owner 0.0.0.0/0\n", "198.51.100.10\n", /everyone/],
        ["owner 10.0.0.0/8\n", "198.51.100.10\n", /wider/], ["owner 203.0.113.7/32\nowner 203.0.113.8/32\n", "198.51.100.10\n", /duplicate/],
        ["stripe-webhook-9 203.0.113.7/32\n", "198.51.100.10\n", /invalid rule name/], ["owner 203.0.113.7/33\n", "198.51.100.10\n", /not a valid/],
        ["owner 203.0.113.7/32\n", "198.51.100.0/24\n", /single addresses/],
      ] as [string, string, RegExp][]) {
        const r = runRules(people, stripe);
        expect(r.status).toBe(1);
        expect(r.stderr).toMatch(msg);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("stripe-secrets: owner-only hidden prompts, authoritative restricted sandbox key only, no overwrite without ROTATE_STRIPE", () => {
    const sh = read("infra/staging/app.sh");
    expect(sh).toContain('read -r -s -p "Stripe restricted sandbox key, Key S (hidden): " k');
    expect(sh).toContain('re.fullmatch(r"rk_test_51UenarLaifZsdpf9[A-Za-z0-9]{8,255}",k)');
    expect(sh).toContain('if has_secret "$n" && [[ "${ROTATE_STRIPE:-}" != yes ]]; then');
    const tpl = JSON.parse(read("infra/staging/stripe-secrets.json"));
    expect(Object.values(tpl.parameters).every((p) => (p as { type: string }).type === "secureString")).toBe(true);
    expect(tpl.resources.map((r: { name: string }) => r.name.split("/'")[0]).length).toBe(3);
  });

  it("purchase-allowlist: replaces ONLY the allowlist (hidden prompt, app validation, no Stripe secrets asked), then restarts the app", () => {
    const sh = read("infra/staging/app.sh");
    const mode = sh.slice(sh.indexOf("  purchase-allowlist)"), sh.indexOf("  jobs-what-if)"));
    expect(mode).toContain('read -r -s -p "Purchase test-user addresses, comma-separated (hidden): " a');
    expect(mode).not.toMatch(/Key S|webhook signing secret|stripe-secret-key|stripe-webhook-secret|ROTATE_STRIPE/);
    expect(mode).toContain('has_secret staging-purchase-allowlist ||');
    expect(mode).toContain('re.fullmatch(r"[^\\s@,]{1,64}@[^\\s@,]{1,190}\\.[a-z]{2,24}",x)');
    expect(mode).toContain('--template-file "$HERE/purchase-allowlist.json"');
    expect(mode).toContain('az containerapp secret set -g "$RG" -n ca-mawica-stg --secrets "staging-purchase-allowlist=keyvaultref:$kvu,identityref:$sid"');
    expect(mode).toContain('az containerapp update -g "$RG" -n ca-mawica-stg --revision-suffix "$rev"'); // a restart alone kept the cached value
    expect(mode).not.toMatch(/echo "\$a"|printf '%s\\n' "\$a"/); // the addresses are never echoed to the terminal
    const tpl = JSON.parse(read("infra/staging/purchase-allowlist.json"));
    expect(Object.keys(tpl.parameters)).toEqual(["purchaseAllowlist"]);
    expect(tpl.parameters.purchaseAllowlist.type).toBe("secureString");
    expect(tpl.resources.map((r: { name: string }) => r.name)).toEqual(["[concat(variables('kvName'), '/staging-purchase-allowlist')]"]);
  });

  it("app.sh parses, and its Python helpers compile", () => {
    expect(spawnSync("bash", ["-n", resolve(ROOT, "infra/staging/app.sh")]).status).toBe(0);
    for (const f of ["web_params.py", "ingress_rules.py", "kv_secrets.py"]) expect(spawnSync("python3", ["-I", "-c", "import ast,sys; ast.parse(open(sys.argv[1]).read())", resolve(ROOT, "infra/staging", f)]).status).toBe(0);
  });
});

describe("I-5 scheduled jobs (jobs.json, Dockerfile, workflow)", () => {
  const t = JSON.parse(read("infra/staging/jobs.json"));
  const jobs = t.variables.jobs as { name: string; cron: string; timeout: number; args: string[] }[];
  const job = t.resources.find((r: { type: string }) => r.type === "Microsoft.App/jobs");
  const env = t.variables.env as { name: string; value?: string; secretRef?: string }[];

  it("three jobs, never overlapping, each finishing before its next schedule", () => {
    expect(jobs.map((j) => j.name)).toEqual(["caj-mawica-stg-billing-reconcile", "caj-mawica-stg-deletion-resume", "caj-mawica-stg-finance-report"]);
    expect([t.parameters.reconcileCron.defaultValue, t.parameters.deletionCron.defaultValue, t.parameters.financeCron.defaultValue]).toEqual(["0,15,30,45 * * * *", "5,20,35,50 * * * *", "10 16 * * *"]);
    expect(jobs.map((j) => j.timeout)).toEqual([600, 600, 900]); // < 15 min each (deletion-resume: a cold image pull took 106 s), < 1 day
    expect(job.properties.configuration).toContain("'parallelism', 1");
    expect(job.properties.configuration).toContain("'replicaRetryLimit', 1");
  });

  it("run the existing commands with tsx: billing:reconcile --scheduled and billing:job", () => {
    expect(t.variables.tsx).toEqual(["node_modules/.bin/tsx", "--conditions=react-server"]);
    expect(jobs.map((j) => j.args)).toEqual([["scripts/billing-reconcile.mts", "--scheduled"], ["scripts/billing-job.mts", "deletion-resume"], ["scripts/billing-job.mts", "finance-report"]]);
  });

  it("are staging jobs with only the secrets they need, email off, and no purchase switch", () => {
    const byName = Object.fromEntries(env.map((e) => [e.name, e.value ?? `secret:${e.secretRef}`]));
    expect(byName).toEqual({ NODE_ENV: "production", MAWICA_DEPLOY_ENV: "staging", NEXT_PUBLIC_SITE_URL: "[parameters('siteUrl')]", BETTER_AUTH_URL: "[parameters('siteUrl')]",
      DATABASE_URL: "secret:database-app-url", DATABASE_POOL_MAX: "2", RATE_LIMIT_SALT: "secret:rate-limit-salt", STRIPE_SECRET_KEY: "secret:stripe-secret-key",
      EMAIL_PROVIDER: "none", MAWICA_DISABLE_EXTERNAL_EMAIL: "1", EMAIL_DELIVERY_ENABLED: "0" });
    expect(t.parameters.siteUrl.allowedValues).toEqual(["https://staging.mawica.com"]);
    expect(t.variables.secrets.map((s: { name: string }) => s.name)).toEqual(["database-app-url", "rate-limit-salt", "stripe-secret-key"]);
    expect(t.variables.secrets.every((s: { identity: string }) => s.identity === "[variables('jobsId')]")).toBe(true);
    expect(Object.keys(job.identity.userAssignedIdentities)).toEqual(["[variables('jobsId')]"]);
    expect(job.tags).toBe("[variables('tags')]"); // not tagged costguard=essential: the cost guard pauses them with the app
    expect(JSON.stringify(t)).not.toMatch(/@[a-z0-9-]+\.[a-z]{2,}/i); // no address committed: the alert email is a parameter
  });

  it("alert on failed or refused runs and on a missing reconciliation", () => {
    const rules = t.resources.filter((r: { type: string }) => r.type === "Microsoft.Insights/scheduledQueryRules");
    expect(rules.map((r: { name: string }) => r.name)).toEqual(["alert-mawica-stg-billing-job-failed", "alert-mawica-stg-billing-reconcile-missed"]);
    expect(t.variables.failedQuery).toContain(`Log_s has '"status":"FAILED"' or Log_s has '"status":"REFUSED"'`);
    expect(rules[1].properties).toMatchObject({ windowSize: "PT45M", evaluationFrequency: "PT15M" });
  });

  it("the deploy workflow may update only these jobs' image, and the jobs image is built from the Dockerfile's jobs target", () => {
    const roles = t.resources.filter((r: { type: string }) => r.type === "Microsoft.Authorization/roleAssignments");
    expect(roles).toHaveLength(1);
    expect(roles[0].scope).toBe("[concat('Microsoft.App/jobs/', variables('jobs')[copyIndex()].name)]");
    const docker = read("Dockerfile");
    // PG2D: the jobs image starts from the clean base and receives only the jobs runtime closure and the generated Prisma client
    // (built in jobs-deps); tests/pg2d-container-images.test.ts pins the closure itself.
    expect(docker).toMatch(/FROM deps AS jobs-deps\nCOPY tsconfig\.json \.\/\nCOPY src \.\/src\nCOPY scripts \.\/scripts\nRUN npx prisma generate /);
    expect(docker).toMatch(/FROM public\.ecr\.aws\/docker\/library\/node:24-bookworm-slim@sha256:[0-9a-f]{64} AS jobs\nWORKDIR \/app\nCOPY --from=jobs-deps \/out\/node_modules \.\/node_modules\nCOPY --from=jobs-deps \/out\/runtime-closure\.json \.\/runtime-closure\.json\nCOPY package\.json tsconfig\.json \.\/\nCOPY --from=jobs-deps \/app\/src \.\/src\nCOPY scripts \.\/scripts\nENV NODE_ENV=production\nUSER node\nCMD \["node_modules\/\.bin\/tsx", "--conditions=react-server", "scripts\/billing-job\.mts"\]/);
    const wf = read(".github/workflows/deploy-staging.yml");
    expect(wf).toContain('docker build --target jobs -t "$ACR_LOGIN/mawica/jobs:$tag" .');
    expect(wf).toContain('case "$JOBS_IMAGE" in "$ACR_LOGIN/mawica/jobs@sha256:"*)');
    expect(wf).toMatch(/if: inputs\.update_jobs\n/);
  });

  it("while the ingress allowlist is on, the workflow smoke test proves a non-allowlisted source is refused", () => {
    expect(read(".github/workflows/deploy-staging.yml")).toContain('[ "$code" = "403" ] || { echo "expected 403 from a non-allowlisted source while STAGING_IP_RESTRICTED=1');
  });
});
