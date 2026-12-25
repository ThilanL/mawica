// PG2D container minimisation (owner-approved 17 Dec 2026): the shipped jobs and migrate images carry only their runtime dependency
// closure, never the full development node_modules, and keep the Azure job command contract. The images themselves are built and run
// in CI (scripts/ci/container-validation.sh); these tests pin the Dockerfile shape and the closure tool on the local install.
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const ROOT = process.cwd();
const tmp = mkdtempSync(path.join(tmpdir(), "pg2d-closure-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

type Stage = { name: string; from: string; lines: string[] };
function stages(): Stage[] {
  const out: Stage[] = [];
  for (const raw of readFileSync("Dockerfile", "utf8").replace(/\\\n/g, " ").split("\n")) {
    const line = raw.trim();
    const m = /^FROM\s+(\S+)\s+AS\s+(\S+)/i.exec(line);
    if (m) out.push({ name: m[2], from: m[1], lines: [] });
    else if (line && !line.startsWith("#") && out.length) out[out.length - 1].lines.push(line.replace(/\s+/g, " "));
  }
  return out;
}
const stage = (n: string) => stages().find((s) => s.name === n)!;
const lock = JSON.parse(readFileSync("package-lock.json", "utf8")) as { packages: Record<string, { version?: string }> };
const CLEAN_BASES = new Set(["public.ecr.aws/docker/library/node:24-bookworm-slim", "tls-base"]);

describe("Dockerfile: shipped images are built from clean bases and receive only their closure", () => {
  it("runner, jobs and migrate start from a clean base (never deps or build) and never install packages", () => {
    for (const n of ["runner", "jobs", "migrate"]) {
      const s = stage(n);
      expect(CLEAN_BASES.has(s.from), `${n} FROM ${s.from}`).toBe(true);
      for (const l of s.lines) expect(l, `${n}: ${l}`).not.toMatch(/\bnpm (ci|install|i)\b|apt-get|COPY --from=(deps|build)\b.*node_modules|COPY\s+(\.\s|node_modules)/);
    }
    // HW4-B6 (owner-approved): apt reaches the SAME official Debian mirrors over HTTPS. tls-base now builds on apt-https, which is the
    // unchanged official slim image plus only (a) Debian's CA bundle from the official full image of the same Node release and (b) the
    // sources switched to https://deb.debian.org with the archive keyring check kept. Guarded as strictly as the old direct base.
    expect(stage("tls-base").from).toBe("apt-https");
    expect(stage("tls-base").lines.join("\n")).not.toMatch(/npm|COPY/); // only the OS TLS packages
    const https = stage("apt-https");
    expect(https.from).toBe("public.ecr.aws/docker/library/node:24-bookworm-slim"); // base-image mirror unchanged
    expect(stage("ca-bundle").from).toBe("public.ecr.aws/docker/library/node:24-bookworm"); // same official release, full variant
    expect(stage("ca-bundle").lines).toEqual([]); // a source of files only: nothing runs in it
    expect(https.lines.filter((l) => l.startsWith("COPY"))).toEqual(["COPY --from=ca-bundle /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt"]);
    const run = https.lines.filter((l) => l.startsWith("RUN")).join(" ");
    expect(run).toContain("s#http://deb.debian.org/#https://deb.debian.org/#g"); // same host, transport only
    expect(run).toContain("! grep -q '^URIs: http://'"); // fails the build if any plain-HTTP source remains
    expect(run).toContain("grep -q '^Signed-By: /usr/share/keyrings/debian-archive-keyring.gpg'"); // signature verification kept
    expect(https.lines.join("\n")).not.toMatch(/trusted=yes|AllowInsecure|allow-unauthenticated|Check-Valid-Until|\[trusted/i);
    expect(https.lines.join("\n")).not.toMatch(/npm|apt-get/); // switches the transport only; installs nothing
  });

  it("jobs and migrate copy node_modules only from their closure stage; the closure stages run the closure tool", () => {
    const nm = (n: string) => stage(n).lines.filter((l) => l.startsWith("COPY") && l.includes("node_modules"));
    expect(nm("jobs")).toEqual(["COPY --from=jobs-deps /out/node_modules ./node_modules"]);
    expect(nm("migrate")).toEqual(["COPY --from=migrate-deps /out/node_modules ./node_modules"]);
    expect(stage("jobs-deps").lines.join(" ")).toMatch(/runtime-closure\.mjs --out \/out --conditions react-server --entry scripts\/billing-job\.mts --entry scripts\/billing-reconcile\.mts --entry scripts\/ops\.mts --package tsx --bin tsx/);
    expect(stage("migrate-deps").lines.join(" ")).toMatch(/runtime-closure\.mjs --out \/out --package prisma --bin prisma/);
    for (const n of ["jobs", "migrate"]) expect(stage(n).lines).toContain("USER node");
  });

  it("the jobs image keeps the Azure job command contract (tsx, react-server condition, the .mts entry points)", () => {
    expect(stage("jobs").lines).toContain('CMD ["node_modules/.bin/tsx", "--conditions=react-server", "scripts/billing-job.mts"]');
    expect(stage("jobs").lines).toContain("COPY scripts ./scripts");
    expect(stage("jobs").lines).toContain("COPY --from=jobs-deps /app/src ./src"); // includes the generated Prisma client
    const staging = readFileSync("infra/staging/jobs.json", "utf8");
    expect(staging).toContain('"node_modules/.bin/tsx"');
    expect(staging).toContain('"--conditions=react-server"');
    for (const s of ["scripts/billing-reconcile.mts", "scripts/billing-job.mts"]) expect(staging).toContain(s);
    expect(stage("migrate").lines).toContain('CMD ["npx", "prisma", "migrate", "deploy"]');
    expect(stage("runner").lines.some((l) => l.startsWith("COPY --from=build --chown=node:node /app/.next/standalone"))).toBe(true);
  });
});

function closure(name: string, args: string[], cwd = ROOT) {
  const out = path.join(tmp, name);
  const r = spawnSync(process.execPath, [path.join(ROOT, "scripts/docker/runtime-closure.mjs"), "--out", out, ...args], { cwd, encoding: "utf8" });
  return { code: r.status, log: `${r.stdout}${r.stderr}`, out };
}
type Manifest = { roots: string[]; packages: { path: string; name: string; version: string }[] };
const manifest = (out: string) => JSON.parse(readFileSync(path.join(out, "runtime-closure.json"), "utf8")) as Manifest;

describe("runtime closure tool", () => {
  it("jobs: what the job and operator entry points import, plus tsx; no build, test, lint or migration tooling", () => {
    const r = closure("jobs", ["--conditions", "react-server", "--entry", "scripts/billing-job.mts", "--entry", "scripts/billing-reconcile.mts", "--entry", "scripts/ops.mts", "--package", "tsx", "--bin", "tsx"]);
    expect(r.code, r.log).toBe(0);
    const m = manifest(r.out);
    const names = new Set(m.packages.map((p) => p.name));
    for (const n of ["@prisma/client", "@prisma/adapter-pg", "pg", "stripe", "zod", "tsx", "esbuild"]) expect(names.has(n), n).toBe(true);
    for (const n of ["next", "react", "prisma", "@prisma/dev", "vitest", "typescript", "eslint", "@electric-sql/pglite-socket"]) expect(names.has(n), n).toBe(false);
    for (const p of m.packages) expect(lock.packages[p.path]?.version, p.path).toBe(p.version); // lockfile versions, unmodified
    const bin = path.join(r.out, "node_modules/.bin/tsx");
    expect(lstatSync(bin).isSymbolicLink()).toBe(true);
    expect(existsSync(path.resolve(path.dirname(bin), readlinkSync(bin)))).toBe(true);
    // Third-party contents are copied unmodified.
    for (const f of ["stripe/package.json", "pg/lib/index.js"]) expect(readFileSync(path.join(r.out, "node_modules", f))).toEqual(readFileSync(path.join(ROOT, "node_modules", f)));
  }, 120_000);

  it("migrate: the Prisma CLI and its declared dependencies; no application runtime, tsx, Next or Stripe", () => {
    const r = closure("migrate", ["--package", "prisma", "--bin", "prisma"]);
    expect(r.code, r.log).toBe(0);
    const names = new Set(manifest(r.out).packages.map((p) => p.name));
    for (const n of ["prisma", "@prisma/engines", "@prisma/config"]) expect(names.has(n), n).toBe(true);
    for (const n of ["next", "stripe", "tsx", "react", "vitest", "@prisma/adapter-pg"]) expect(names.has(n), n).toBe(false);
    expect(existsSync(path.join(r.out, "node_modules/.bin/prisma"))).toBe(true);
  }, 120_000);

  it("fails closed when an installed package does not match package-lock.json, has no integrity hash, or is missing", () => {
    const proj = (n: string, lockEntry: object | null, installed: string | null) => {
      const d = path.join(tmp, `proj-${n}`);
      mkdirSync(path.join(d, "node_modules", "a"), { recursive: true });
      writeFileSync(path.join(d, "package-lock.json"), JSON.stringify({ packages: { "": {}, ...(lockEntry ? { "node_modules/a": lockEntry } : {}) } }));
      if (installed) writeFileSync(path.join(d, "node_modules", "a", "package.json"), JSON.stringify({ name: "a", version: installed }));
      else rmSync(path.join(d, "node_modules", "a"), { recursive: true });
      return d;
    };
    const run = (d: string) => closure(`o-${path.basename(d)}`, ["--package", "a"], d);
    expect(run(proj("ok", { version: "1.0.0", integrity: "sha512-x" }, "1.0.0")).code).toBe(0);
    expect(run(proj("drift", { version: "1.0.0", integrity: "sha512-x" }, "1.0.1"))).toMatchObject({ code: 1, log: expect.stringContaining("package-lock.json has 1.0.0") });
    expect(run(proj("nointegrity", { version: "1.0.0" }, "1.0.0"))).toMatchObject({ code: 1, log: expect.stringContaining("no integrity hash") });
    expect(run(proj("unlocked", null, "1.0.0"))).toMatchObject({ code: 1, log: expect.stringContaining("not in package-lock.json") });
    expect(run(proj("missing", { version: "1.0.0", integrity: "sha512-x" }, null))).toMatchObject({ code: 1, log: expect.stringContaining("is not installed") });
  });
});

describe("container validation: the migrate images do exactly what the two releases' migrations say", () => {
  const APPLIED = "All migrations have been successfully applied.\n", NOOP = "No pending migrations to apply.\n";
  let n = 0;
  function outcome(o: { prev: string[]; next: string[]; appliedPrev?: string[]; appliedNow?: string[]; log: string }) {
    const dir = path.join(tmp, `outcome-${n++}`);
    const folder = (name: string, list: string[]) => { for (const m of list) { mkdirSync(path.join(dir, name, m), { recursive: true }); writeFileSync(path.join(dir, name, m, "migration.sql"), "SELECT 1;"); } return path.join(dir, name); };
    const file = (name: string, text: string) => { writeFileSync(path.join(dir, name), text); return path.join(dir, name); };
    const lines = (l: string[]) => l.map((x) => `${x}\n`).join("");
    const r = spawnSync("bash", ["scripts/ci/migration-outcome.sh", folder("prev", o.prev), folder("next", o.next),
      file("a", lines(o.appliedPrev ?? o.prev)), file("b", lines(o.appliedNow ?? o.next)), file("log", o.log)], { cwd: ROOT, encoding: "utf8" });
    return { code: r.status, out: r.stdout.trim(), err: r.stderr.trim() };
  }
  it("a release with new migrations must really apply them", () => {
    expect(outcome({ prev: ["1_a"], next: ["1_a", "2_b", "3_c"], log: APPLIED })).toMatchObject({ code: 0, out: "2" });
    expect(outcome({ prev: ["1_a"], next: ["1_a", "2_b"], log: NOOP })).toMatchObject({ code: 1, err: expect.stringContaining("no migration applied") });
    expect(outcome({ prev: ["1_a"], next: ["1_a", "2_b"], appliedNow: ["1_a"], log: APPLIED })).toMatchObject({ code: 1, err: expect.stringContaining("exactly this commit's") });
  });
  it("a release without new migrations passes only as a reported no-op", () => {
    expect(outcome({ prev: ["1_a", "2_b"], next: ["1_a", "2_b"], appliedNow: ["2_b", "1_a"], log: NOOP })).toMatchObject({ code: 0, out: "0" });
    expect(outcome({ prev: ["1_a"], next: ["1_a"], log: APPLIED })).toMatchObject({ code: 1, err: expect.stringContaining("did not report a no-op") });
    expect(outcome({ prev: ["1_a"], next: ["1_a"], log: "" })).toMatchObject({ code: 1 });
  });
  it("refuses a removed or renamed migration, an unexpected one in the database, and a previous image that applied something else", () => {
    expect(outcome({ prev: ["1_a", "2_b"], next: ["1_a", "2_renamed"], log: APPLIED })).toMatchObject({ code: 1, err: expect.stringContaining("missing: 2_b") });
    expect(outcome({ prev: ["1_a"], next: ["1_a"], appliedNow: ["1_a", "9_x"], log: NOOP })).toMatchObject({ code: 1 });
    expect(outcome({ prev: ["1_a", "2_b"], next: ["1_a", "2_b"], appliedPrev: ["1_a"], log: NOOP })).toMatchObject({ code: 1, err: expect.stringContaining("previous image") });
  });
  it("the validation script uses it and still checks the re-run, the kept rows and the previous images", () => {
    const s = readFileSync("scripts/ci/container-validation.sh", "utf8");
    expect(s).toContain("bash scripts/ci/migration-outcome.sh /tmp/prev/prisma/migrations prisma/migrations");
    for (const m of ["migrate re-run is not a no-op", "existing rows changed by the migration", "previous web image on the migrated schema", "previous jobs image on the migrated schema"]) expect(s).toContain(m);
  });
});
