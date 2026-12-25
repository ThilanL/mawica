// Personalised sharing previews are on in production (25 December 2026). These tests run the real infra/production/prod.sh against a stand-in
// Azure CLI and prove that no ordinary deployment, HoloWish release or promotion can switch them off by accident. No Azure.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = process.cwd(), STUB = resolve(ROOT, "tests/fixtures/prod-az-stub"), A = "ca-mawica-prd--";
type State = { secrets: string[]; app?: Record<string, unknown>; previews_on?: Record<string, string>; promotions?: string[]; lose_previews?: boolean };
function prod(args: string[], state: Partial<State>, env: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "sp-protect-")), file = join(dir, "state.json");
  const secrets = ["database-url", "better-auth-secret", "welcome-pepper", "rate-limit-salt", "resend-api-key", "pg-app-password", "pg-migrate-password", "database-app-url", "database-migrate-url", "holowish-pilot-account"];
  writeFileSync(file, JSON.stringify({ secrets, ...state }));
  const r = spawnSync("bash", [resolve(ROOT, "infra/production/prod.sh"), ...args], {
    encoding: "utf8",
    env: { ...process.env, PATH: `${STUB}:${process.env.PATH}`, HOME: dir, STUB_STATE: file, AZURE_CONFIG_DIR: join(dir, "az"), PROD_SUBSCRIPTION: "11111111-2222-3333-4444-555555555555", OWNER_CIDR: "20.53.1.7/32", APPROVED: "yes", SHARE_PREVIEWS: "", SHARE_PREVIEWS_OFF_APPROVED: "", ...env },
  });
  return { status: r.status, out: r.stdout + r.stderr, st: JSON.parse(readFileSync(file, "utf8")) as State };
}
/** Revision 9 serves visitors; 10 is newer and was never promoted. */
const live = (on9: string, on10: string): Partial<State> => ({
  app: { rules: 1, revision: 10, serving: `${A}0000009`, from: "no-reply@mail.mawica.com", reg: "invite", rel: "beta" },
  previews_on: { [`${A}0000009`]: on9, [`${A}0000010`]: on10 },
});
const T = "ce9f4ca7c0bd", NEW = `${A}0000011`;

describe("prod.sh web", () => {
  it("keeps previews on when visitors have them on, even if a newer unpromoted revision does not", () => {
    const { status, out, st } = prod(["web", T], live("1", "0"));
    expect(out).toContain("personalised sharing previews: on (for visitors now: 1)");
    expect([status, st.previews_on![NEW], st.app!.serving]).toEqual([0, "1", `${A}0000009`]);
  });
  it("keeps previews on in a HoloWish release", () => {
    const until = new Date(Date.now() + 20 * 86_400_000).toISOString().slice(0, 10);
    const holo = { HOLOWISH_PILOT: "on", HOLOWISH_PILOT_UNTIL: until, HOLOWISH_PILOT_SHARING: "on", HOLOWISH_SHARING_APPROVED: "yes", HOLOWISH_CAMERA_VIEW: "on", HOLOWISH_CAMERA_APPROVED: "yes" };
    const { status, out, st } = prod(["web", T], live("1", "0"), holo);
    expect(out).toContain("HoloWish private pilot: on");
    expect([status, st.previews_on![NEW]]).toEqual([0, "1"]);
  });
  it("does not switch previews on because of an unpromoted revision", () => {
    expect(prod(["web", T], live("0", "1")).st.previews_on![NEW]).toBe("0");
  });
  it("switches previews off only with the owner's approval", () => {
    const refused = prod(["web", T], live("1", "1"), { SHARE_PREVIEWS: "0" });
    expect([refused.status, refused.st.previews_on![NEW]]).toEqual([1, undefined]);
    expect(refused.out).toContain("STOP: this would turn personalised sharing previews OFF");
    expect(prod(["web", T], live("1", "1"), { SHARE_PREVIEWS: "0", SHARE_PREVIEWS_OFF_APPROVED: "yes" }).st.previews_on![NEW]).toBe("0");
  });
  it("stops when the live setting cannot be read, instead of taking that for off", () => {
    const r = prod(["web", T], live("unreadable", "1"));
    expect([r.status, r.st.previews_on![NEW]]).toEqual([1, undefined]);
    expect(r.out).toContain("STOP: could not read whether sharing previews are on");
    expect(prod(["web", T], live("unreadable", "0"), { SHARE_PREVIEWS: "1" }).st.previews_on![NEW]).toBe("1");
    expect(prod(["web", T], live("unreadable", "0"), { SHARE_PREVIEWS: "0" }).status).toBe(1);
  });
  it("reports a new revision that lost the setting", () => {
    const r = prod(["web", T], { ...live("1", "1"), lose_previews: true });
    expect(r.status).toBe(1);
    expect(r.out).toContain("do not promote it");
  });
});

describe("prod.sh promote", () => {
  it("refuses a revision without previews while visitors have them, and moves nothing", () => {
    const r = prod(["promote", `${A}0000010`], live("1", "0"));
    expect([r.status, r.st.promotions, r.st.app!.serving]).toEqual([1, undefined, `${A}0000009`]);
    expect(r.out).toContain("has personalised sharing previews OFF");
  });
  it("still allows an approved rollback to one", () => {
    expect(prod(["promote", `${A}0000010`], live("1", "0"), { SHARE_PREVIEWS_OFF_APPROVED: "yes" }).st.promotions).toEqual([`${A}0000010`]);
  });
  it("promotes a revision that keeps them, and refuses when either side cannot be read", () => {
    expect(prod(["promote", `${A}0000010`], live("1", "1")).st.promotions).toEqual([`${A}0000010`]);
    for (const [a, b] of [["unreadable", "1"], ["1", "unreadable"]] as const) expect(prod(["promote", `${A}0000010`], live(a, b)).st.promotions).toBeUndefined();
  });
});

describe("other ways to change the web app", () => {
  it("nothing uses the CLI's revision copy, which takes the newest revision's settings", () => {
    const code = ["infra/production/prod.sh", ".github/workflows/deploy-production.yml"].map((f) => readFileSync(f, "utf8").split("\n").filter((l) => !l.trimStart().startsWith("#")).join("\n")).join("\n");
    expect(code).not.toMatch(/containerapp revision copy/);
  });
  it("the workflow compares the newest settings with those visitors have before it migrates or updates", () => {
    const y = readFileSync(".github/workflows/deploy-production.yml", "utf8");
    const guard = y.indexOf("- name: Settings guard"), step = y.slice(guard, y.indexOf("- name: Migrations"));
    expect(guard).toBeGreaterThan(-1);
    expect(y.indexOf("- name: Migrations")).toBeGreaterThan(guard);
    expect(y.indexOf('containerapp update -g "$RG" -n "$APP" --image')).toBeGreaterThan(guard);
    const script = step.slice(step.indexOf("run: |") + 7).replaceAll(/^ {10}/gm, "");
    const run = (served: string, newest: string) => {
      const dir = mkdtempSync(join(tmpdir(), "sp-guard-"));
      writeFileSync(join(dir, "az"), `#!/bin/sh\ncase "$*" in *ingress.traffic*) echo ca-mawica-prd--x ;; *"revision show"*) printf '%s' '${served}' ;; *) printf '%s' '${newest}' ;; esac\n`, { mode: 0o755 });
      return spawnSync("bash", ["-e", "-c", script], { encoding: "utf8", env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, RG: "rg", APP: "ca-mawica-prd" } }).status;
    };
    expect([run('[{"a":1}]', '[{"a":1}]'), run('[{"a":1}]', "[]"), run("", "")]).toEqual([0, 1, 1]);
  });
});
