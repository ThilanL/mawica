// HW8-C private production pilot: infrastructure settings, the one-account secret and the kill switch, against a stand-in Azure CLI. No Azure.
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const read = (p: string) => readFileSync(resolve(process.cwd(), p), "utf8");
const app = JSON.parse(read("infra/production/app.json"));
const worker = JSON.parse(read("infra/holowish/worker.json"));
const web = app.resources.find((r: { type: string }) => r.type === "Microsoft.App/containerApps");

describe("templates", () => {
  it("the web app has no HoloWish setting, secret or grant by default; on, the account comes from Key Vault only", () => {
    expect([app.parameters.holowishPilot.defaultValue, app.parameters.holowishPilotSharing.defaultValue, app.parameters.holowishPilotUntil.defaultValue]).toEqual(["absent", "off", ""]);
    expect(app.variables.holowishWired).toBe("[and(not(equals(parameters('holowishPilot'), 'absent')), contains(parameters('existingSecrets'), 'holowish-pilot-account'))]");
    expect(web.properties.template.containers[0].env).toContain("if(variables('holowishWired'), concat(variables('holowishEnv')");
    expect(web.properties.configuration.secrets).toContain("if(variables('holowishWired'), createArray(createObject('name', 'holowish-pilot-account', 'keyVaultUrl'");
    const env = Object.fromEntries(app.variables.holowishEnv.map((e: { name: string }) => [e.name, e]));
    expect(env.MAWICA_HOLOWISH_PILOT_ACCOUNT).toEqual({ name: "MAWICA_HOLOWISH_PILOT_ACCOUNT", secretRef: "holowish-pilot-account" });
    expect(Object.keys(env)).not.toContain("MAWICA_HOLOWISH_PUBLISHING"); // the ordinary publishing gate is never opened in production
    expect(env.MAWICA_HOLOWISH_STORAGE_ACCOUNT.value).toBe("[concat('stholoprd', variables('suffix'))]"); // the production account, never staging's
  });
  it("the worker reads the pilot settings; its account secret and grant exist only for the production pilot", () => {
    const job = worker.resources.find((r: { type: string; name: string }) => r.type === "Microsoft.App/jobs" && r.name.includes("holo-worker"));
    const env = Object.fromEntries(job.properties.template.containers[0].env.map((e: { name: string; value?: string; secretRef?: string }) => [e.name, e.value ?? e.secretRef]));
    expect(env).toMatchObject({ MAWICA_HOLOWISH_PILOT: "[parameters('pilot')]", MAWICA_HOLOWISH_PILOT_ACCOUNT: "holowish-pilot-account", MAWICA_HOLOWISH_PILOT_UNTIL: "[parameters('pilotUntil')]" });
    expect([worker.parameters.pilot.defaultValue, worker.parameters.pilotUntil.defaultValue]).toEqual(["off", "none"]);
    expect(worker.variables.pilotWired).toBe("[and(equals(parameters('environmentName'), 'production'), equals(parameters('pilot'), 'on'))]");
    const grants = worker.resources.filter((r: { type: string; name: string }) => r.type.endsWith("roleAssignments") && r.name.includes("holowish-pilot-account"));
    expect(grants.map((g: { condition: string }) => g.condition)).toEqual(["[variables('pilotWired')]"]);
  });
  it("the clean-up jobs can actually run: their script refuses NODE_ENV=production without --allow-production", () => {
    const jobs = worker.resources.filter((r: { type: string; name: string }) => r.type === "Microsoft.App/jobs" && !r.name.includes("holo-worker"));
    expect(jobs.map((j: { properties: { template: { containers: { args: string[] }[] } } }) => j.properties.template.containers[0].args)).toEqual([["scripts/holowish-maintenance.mts", "routine", "--allow-production"], ["scripts/holowish-maintenance.mts", "reconcile", "--allow-production"]]);
  });
  it("the worker is scheduled only while processing is on, so a stopped worker does not start, fail and alert every few minutes; clean-up stays scheduled", () => {
    const t = JSON.parse(readFileSync("infra/holowish/worker.json", "utf8")) as { resources: { type: string; name: string; properties: { configuration: string } }[] };
    const jobs = t.resources.filter((r) => r.type === "Microsoft.App/jobs");
    const gated = (n: string) => jobs.find((j) => j.name.includes(n))!.properties.configuration.includes("if(parameters('enableSchedules'), if(equals(parameters('processing'), 'on'), createObject('triggerType', 'Schedule'");
    expect([gated("-holo-worker"), gated("-holo-maint"), gated("-holo-reconcile")]).toEqual([true, false, false]);
  });
  it("the repository never names the pilot account", () => {
    const r = spawnSync("git", ["grep", "-nIE", "MAWICA_HOLOWISH_PILOT_ACCOUNT[\"']?[:=] ?[\"']?[0-9a-f]{8}-"], { encoding: "utf8" });
    expect(r.stdout).toBe("");
  });
  it("the production workflow builds and self-tests the worker only when asked, never deploys it, and checks strangers get 404", () => {
    const y = read(".github/workflows/deploy-production.yml");
    expect(y).toMatch(/if: inputs\.holowish_worker\n/);
    expect(y).toContain("--network none --read-only");
    expect(y).toContain("$url/api/holowish/uploads");
    expect(y).not.toMatch(/caj-mawica-prd-holo/);
  });
});

const STUB = `#!/usr/bin/env python3
import json, os, sys
a = sys.argv[1:]; j = " ".join(a); st = json.load(open(os.environ["STUB_STATE"]))
body = None
for x in a:
    if x.startswith("@"): body = json.load(open(x[1:]))
st["calls"].append({"argv": j, "body": body})
def save(): json.dump(st, open(os.environ["STUB_STATE"], "w"))
out, rc, S = "", 0, "11111111-2222-3333-4444-555555555555"
if j.startswith("account show"): out = S + "\\n82fd894e-62c7-4fc9-9773-4dc2ae8b2ee8" if "[id, tenantId]" in j else S
elif j.startswith("rest --method patch"): # ARM: a new revision from exactly the template that was sent (or, broken, from the newest one)
    t = body["properties"]["template"]; st["new"] = "ca-mawica-prd--" + t["revisionSuffix"]
    st["templates"][st["new"]] = {**t, "containers": st["templates"]["ca-mawica-prd--newest"]["containers"]} if st.get("wrong_source") else t
elif a[0] == "rest": out = json.dumps({"value": [{"name": n, "properties": {"attributes": {"enabled": True}}} for n in st["secrets"]]}) if "/secrets?" in j else "PayAsYouGo_2014-09-01"
elif j.startswith("keyvault list"): out = "kv-mawica-prd-test0"
elif j.startswith("acr list"): out = "acrmawicaprdtest0"
elif j.startswith("acr repository show"): out = "sha256:" + "a" * 64
elif j.startswith("identity show"): out = S
elif j.startswith("network vnet subnet show"): out = str(st.get("endpoints", 1)) if "length(" in j else "/x/subnets/snet-aca"
elif j.startswith("containerapp job") and st.get("job_fail") and "show" not in j: rc = 1
elif j.startswith("containerapp revision show") and "--query properties.template " in j: out = json.dumps(st["templates"][a[a.index("--revision") + 1]])
elif j.startswith("containerapp revision show"): out = st.get("health", "Healthy")
elif j.startswith("containerapp ingress traffic set"): st["live"] = a[a.index("--revision-weight") + 1].split("=")[0]
elif j.startswith("containerapp show"): out = st["live"]
elif "what-if" in a: out = json.dumps({"changes": []})
save(); print(out); sys.exit(rc)
`;
const tpl = (image: string, env: Record<string, string>) => ({ containers: [{ name: "web", image, env: [{ name: "DATABASE_URL", secretRef: "database-app-url", value: "" }, ...Object.entries(env).map(([name, value]) => ({ name, value }))] }], scale: { minReplicas: 1, maxReplicas: 3 } });
// As on 25 December 2026: visitors have previews on and HoloWish sharing off; a newer, unpromoted revision has the opposite.
const TEMPLATES = () => ({
  "ca-mawica-prd--live1": tpl("web@sha256:live", { MAWICA_SHARE_PREVIEWS: "1", MAWICA_HOLOWISH_PILOT: "on", MAWICA_HOLOWISH_UPLOADS: "on", MAWICA_HOLOWISH_PILOT_SHARING: "off" }),
  "ca-mawica-prd--newest": tpl("web@sha256:newest", { MAWICA_HOLOWISH_PILOT: "on", MAWICA_HOLOWISH_UPLOADS: "on", MAWICA_HOLOWISH_PILOT_SHARING: "on", MAWICA_HOLOWISH_CAMERA_VIEW: "on" }),
});
type St = { templates: Record<string, ReturnType<typeof tpl>>; wrong_source?: boolean; secrets: string[]; live: string; calls: { argv: string; body: { parameters: Record<string, { value: string }> } | null }[]; new?: string; health?: string; job_fail?: boolean; endpoints?: number };
function run(args: string[], init: Partial<St> = {}, env: Record<string, string> = {}, input = "") {
  const dir = mkdtempSync(join(tmpdir(), "holo-prod-sh-"));
  writeFileSync(join(dir, "az"), STUB); chmodSync(join(dir, "az"), 0o755);
  writeFileSync(join(dir, "sleep"), "#!/bin/sh\n"); chmodSync(join(dir, "sleep"), 0o755);
  writeFileSync(join(dir, "state.json"), JSON.stringify({ secrets: [], live: "ca-mawica-prd--live1", calls: [], templates: TEMPLATES(), ...init }));
  const r = spawnSync("bash", [resolve(process.cwd(), "infra/production/prod.sh"), ...args], { encoding: "utf8", input, env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, HOME: dir, STUB_STATE: join(dir, "state.json"), AZURE_CONFIG_DIR: dir, PROD_SUBSCRIPTION: "11111111-2222-3333-4444-555555555555", ...env } });
  return { status: r.status, out: r.stdout + r.stderr, st: JSON.parse(readFileSync(join(dir, "state.json"), "utf8")) as St };
}
const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);

describe("prod.sh holowish-kill", () => {
  it("stops the worker, then serves the same live revision with the pilot off", () => {
    const { status, out, st } = run(["holowish-kill"]);
    expect(out).toContain("HoloWish pilot OFF");
    expect(status).toBe(0);
    const c = st.calls.map((x) => x.argv);
    const at = (s: string) => c.findIndex((x) => x.includes(s));
    expect(at("MAWICA_HOLOWISH_PROCESSING=off")).toBeGreaterThan(-1);
    expect(at("containerapp job stop")).toBeGreaterThan(at("MAWICA_HOLOWISH_PROCESSING=off"));
    expect(at("revision copy")).toBe(-1); // the CLI's copy takes the container from the NEWEST revision (infra/production/revision_copy.py)
    const web = st.templates[st.new!]!.containers[0]!;
    expect(web.image).toBe("web@sha256:live");
    expect(Object.fromEntries(web.env.map((e) => [e.name, "secretRef" in e ? e.secretRef : e.value]))).toEqual({ DATABASE_URL: "database-app-url", MAWICA_SHARE_PREVIEWS: "1", MAWICA_HOLOWISH_PILOT: "off", MAWICA_HOLOWISH_UPLOADS: "off", MAWICA_HOLOWISH_PILOT_SHARING: "off" });
    expect(st.live).toBe(st.new);
    expect(c.some((x) => x.startsWith("deployment") || x.includes("--image"))).toBe(false); // nothing else is deployed or changed
  });
  it("never moves traffic to an unhealthy revision and says the pilot is still open", () => {
    const { status, out, st } = run(["holowish-kill"], { health: "Unhealthy" });
    expect(status).toBe(1);
    expect(out).toContain("still serves WITH the pilot open");
    expect(st.live).toBe("ca-mawica-prd--live1");
  });
  it("gives no traffic to a revision that is not an exact copy of the live one", () => {
    const { status, out, st } = run(["holowish-kill"], { wrong_source: true });
    expect(status).toBe(1);
    expect(out).toContain("differ from the source revision");
    expect(out).toContain("MAWICA_SHARE_PREVIEWS");
    expect(st.live).toBe("ca-mawica-prd--live1");
  });
  it("still closes the web side when the worker step fails, and reports the failure", () => {
    const { status, out, st } = run(["holowish-kill"], { job_fail: true });
    expect(status).toBe(1);
    expect(out).toContain("could NOT switch processing off");
    expect(st.live).toBe(st.new);
  });
});

describe("prod.sh pilot account and worker", () => {
  const ID = "0f8fad5b-d9cb-469f-a165-70867728950e", MAIL = "pilot@holo.example.test";
  it("stores exactly one id and email without printing them or putting them on a command line", () => {
    const { status, out, st } = run(["holowish-pilot-account"], {}, { HOLOWISH_PILOT_STDIN: "yes" }, `${MAIL.toUpperCase()}\n${ID}\n`);
    expect(status).toBe(0);
    const call = st.calls.find((c) => c.argv.includes("holowish-pilot-account.json"))!;
    expect(call.body?.parameters.pilotAccount.value).toBe(`${ID}:${MAIL}`);
    for (const s of [out, ...st.calls.map((c) => c.argv)]) { expect(s.toLowerCase()).not.toContain(MAIL); expect(s).not.toContain(ID); }
  });
  it.each([["a list", `${MAIL},b@x.example\n${ID}\n`], ["no id", `${MAIL}\n\n`], ["swapped", `${ID}\n${MAIL}\n`]])("refuses %s", (_n, input) => {
    const { status, st } = run(["holowish-pilot-account"], {}, { HOLOWISH_PILOT_STDIN: "yes" }, input);
    expect(status).toBe(1);
    expect(st.calls.some((c) => c.argv.startsWith("deployment"))).toBe(false);
  });
  it("the worker deployment needs approval; the pilot needs the secret and a valid end date; defaults stay off", () => {
    const T = "ce9f4ca7c0bd", secrets = ["holowish-pilot-account"];
    const created = (r: ReturnType<typeof run>) => r.st.calls.find((c) => c.argv.startsWith("deployment group create"))?.argv;
    const noApproval = run(["holowish-worker-deploy", T]);
    expect([noApproval.status, created(noApproval)]).toEqual([1, undefined]);
    const off = run(["holowish-worker-deploy", T], {}, { APPROVED: "yes" });
    expect(off.status).toBe(0);
    expect(created(off)).toMatch(/pilot=off pilotUntil=none processing=off enableSchedules=false/);
    const on = { APPROVED: "yes", PILOT: "on", PROCESSING: "on", SCHEDULES: "yes" };
    expect(run(["holowish-worker-deploy", T], {}, { ...on, HOLOWISH_PILOT_UNTIL: day(30) }).status).toBe(1); // no secret
    for (const d of ["", "soon", day(-1), day(91)]) expect(run(["holowish-worker-deploy", T], { secrets }, { ...on, HOLOWISH_PILOT_UNTIL: d }).status, d).toBe(1);
    expect(run(["holowish-worker-deploy", T], { secrets, endpoints: 0 }, { ...on, HOLOWISH_PILOT_UNTIL: day(30) }).status).toBe(1);
    const ok = run(["holowish-worker-deploy", T], { secrets }, { ...on, HOLOWISH_PILOT_UNTIL: day(30) });
    expect(ok.status).toBe(0);
    expect(created(ok)).toContain(`pilot=on pilotUntil=${day(30)} processing=on enableSchedules=true`);
  });
  it("a web run carries the pilot settings forward, and sharing needs its own approval", () => {
    const sh = read("infra/production/prod.sh");
    expect(sh).toContain('hwp="${HOLOWISH_PILOT:-$(livejs hwp)}"; hwp="${hwp:-absent}"');
    expect(sh).toContain("HOLOWISH_SHARING_APPROVED:-}\" == yes");
    expect(sh).toContain("HOLOWISH_CAMERA_APPROVED:-}\" == yes"); // HW9: the camera header has its own approval too
    expect([app.parameters.holowishCameraView.defaultValue, app.variables.holowishEnv.find((e: { name: string }) => e.name === "MAWICA_HOLOWISH_CAMERA_VIEW")?.value]).toEqual(["off", "[parameters('holowishCameraView')]"]);
    const q = /--query "\{(d: .*?)\}" -o json/.exec(sh)![1];
    const keys = q.split(/, (?=[a-z]+: )/).map((x) => x.split(":")[0]);
    expect(new Set(keys).size).toBe(keys.length); // each live setting has its own key (sharing previews and price ids once shared "sp")
  });
});
