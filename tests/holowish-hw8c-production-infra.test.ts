// HW8-C: production preparation of the HoloWish templates. Static checks only: nothing here reads or deploys Azure resources.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

const read = (p: string) => JSON.parse(readFileSync(p, "utf8"));
const worker = read("infra/holowish/worker.json");
const prodParams = read("infra/holowish/worker.production.parameters.json").parameters;
const monitoring = read("infra/holowish/monitoring.json");
const prodMain = read("infra/production/main.json");

describe("HW8-C HoloWish production infrastructure (prepared, not deployed)", () => {
  it("the production parameters keep processing off and schedules manual, and use the production network", () => {
    expect(prodParams.environmentName.value).toBe("production");
    expect(prodParams.processing.value).toBe("off");
    expect(prodParams.enableSchedules.value).toBe(false);
    expect(prodParams.vnetName.value).toBe(prodMain.variables.vnetName);
    for (const k of Object.keys(prodParams)) expect(Object.keys(worker.parameters)).toContain(k);
  });

  it("the worker subnet does not overlap the production subnets and sits inside the production address space", () => {
    const toInt = (ip: string) => ip.split(".").reduce((a, o) => a * 256 + Number(o), 0);
    const range = (cidr: string) => { const [ip, bits] = cidr.split("/"); const start = toInt(ip); return [start, start + 2 ** (32 - Number(bits)) - 1]; };
    const prefixes: string[] = [];
    const walk = (o: unknown): void => {
      if (Array.isArray(o)) o.forEach(walk);
      else if (o && typeof o === "object") for (const [k, v] of Object.entries(o)) { if (k === "addressPrefix" && typeof v === "string") prefixes.push(v); else walk(v); }
    };
    walk(prodMain);
    const [ws, we] = range(prodParams.workerSubnetPrefix.value);
    for (const p of prefixes) { const [s, e] = range(p); expect(we < s || ws > e).toBe(true); }
    expect(prefixes).toContain(prodParams.postgresPrefix.value);
  });

  it("monitoring derives every name, the workspace and the job prefix from environmentName; no staging literal remains in resources", () => {
    expect(monitoring.parameters.environmentName.allowedValues).toEqual(["staging", "production"]);
    expect(monitoring.parameters.environmentName.defaultValue).toBe("staging");
    // Alert titles name the environment they watch (production alerts were once titled "Mawica staging").
    const alerts = JSON.stringify(monitoring).match(/"displayName":"[^"]*Mawica[^"]*"/g) ?? [];
    expect(alerts).toHaveLength(3);
    for (const t of alerts) expect(t).toContain("concat('Mawica ', parameters('environmentName')");
    expect(monitoring.variables.jobPrefix).toBe("[concat('caj-mawica-', variables('short'), '-holo-')]");
    expect(JSON.stringify(monitoring.resources)).not.toMatch(/mawica-(stg|prd)-/);
    const queries: string[] = [];
    const walk = (o: unknown): void => {
      if (Array.isArray(o)) o.forEach(walk);
      else if (o && typeof o === "object") for (const [k, v] of Object.entries(o)) { if (k === "query" && typeof v === "string") queries.push(v); else walk(v); }
    };
    walk(monitoring.resources);
    expect(queries).toHaveLength(3);
    for (const q of queries) expect(q).toMatch(/^\[format\('.*startswith ''\{0\}''.*', variables\('jobPrefix'\)\)\]$/);
  });
});
