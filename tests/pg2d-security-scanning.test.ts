// PG2D: repository, build-artifact and container-image secret scanning, and the public-repository safety gate. Every "secret" here
// is SYNTHETIC and assembled at run time (never a literal in this file), so the file itself stays clean for Gitleaks and the gate.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { afterAll, describe, expect, it } from "vitest";

const ROOT = process.cwd();
const tmp = mkdtempSync(path.join(tmpdir(), "pg2d-scan-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

// Synthetic credential shapes (assembled, never real).
const j = (...p: string[]) => p.join("");
const SYN = {
  stripeLive: j("sk", "_live_", "Q7w".repeat(9)),
  stripeRestricted: j("rk", "_test_", "Zp4".repeat(9)),
  webhook: j("wh", "sec_", "Mn8".repeat(11)),
  github: j("gh", "p_", "Ab1".repeat(13)),
  aws: j("AK", "IA", "QWERTYUIOPASDFGH"),
  storage: j("Account", "Key=", "Ab9+".repeat(14), "=="),
  dbUrl: j("postgresql://app:", "Sup3rS3cretPw", "@db.example.internal:5432/app"),
  pem: j("-----BEGIN ", "PRIVATE KEY-----\n", "MIIE".padEnd(64, "A"), "\n", "B".repeat(64), "\nAB==\n-----END PRIVATE KEY-----\n"),
  npm: j("//registry.npmjs.org/:_auth", "Token=", "Xy7".repeat(10)),
};

function runScript(script: string, args: string[], cwd = ROOT) {
  const r = spawnSync(process.execPath, [path.join(ROOT, script), ...args], { cwd, encoding: "utf8" });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}
const leaks = (out: string) => Object.values(SYN).filter((v) => out.includes(v) || out.includes(v.slice(8, 30)));

/** A docker-save-like image tar, built with the system tar: layer 1 adds a file, layer 2 deletes it (whiteout). */
function fakeImage(name: string, layers: Record<string, string>[], gzip = false) {
  const dir = path.join(tmp, name);
  mkdirSync(dir, { recursive: true });
  const layerNames: string[] = [];
  layers.forEach((files, i) => {
    const src = path.join(dir, `src${i}`);
    for (const [f, content] of Object.entries(files)) { mkdirSync(path.dirname(path.join(src, f)), { recursive: true }); writeFileSync(path.join(src, f), content); }
    const ln = `layer${i}/layer.tar`;
    mkdirSync(path.join(dir, "img", `layer${i}`), { recursive: true });
    execFileSync("tar", ["-cf", path.join(dir, "img", ln), "-C", src, "."]);
    if (gzip) writeFileSync(path.join(dir, "img", ln), gzipSync(readFileSync(path.join(dir, "img", ln))));
    layerNames.push(ln);
  });
  writeFileSync(path.join(dir, "img", "manifest.json"), JSON.stringify([{ Config: "config.json", RepoTags: ["fixture:1"], Layers: layerNames }]));
  writeFileSync(path.join(dir, "img", "config.json"), JSON.stringify({ config: { Env: ["NODE_ENV=production"] } }));
  const out = path.join(dir, "image.tar");
  execFileSync("tar", ["--format=ustar", "-cf", out, "-C", path.join(dir, "img"), "."]);
  return out;
}

describe("S1 build-artifact scanning (client bundle, server bundle, standalone output)", () => {
  it("detects every synthetic credential, prints rule and location only (never a value), fails the build", () => {
    const d = path.join(tmp, "bundle");
    mkdirSync(path.join(d, "static", "chunks"), { recursive: true });
    mkdirSync(path.join(d, "server"), { recursive: true });
    writeFileSync(path.join(d, "static", "chunks", "app.js"), `const a="${SYN.stripeLive}";const b="${SYN.webhook}";`);
    writeFileSync(path.join(d, "server", "route.js"), Object.values(SYN).join("\n"));
    const r = runScript("scripts/scan-build-artifacts.mjs", ["--dir", d]);
    expect(r.code).toBe(1);
    for (const rule of ["stripe-secret-key", "stripe-webhook-secret", "github-token", "aws-access-key", "azure-storage-key", "database-url-with-password", "private-key", "npm-token"]) expect(r.out).toContain(`rule=${rule}`);
    expect(leaks(r.out)).toEqual([]);
  });

  it("forbidden files are flagged by name whatever their content; synthetic CI dummies and bare PEM labels are not", () => {
    const d = path.join(tmp, "forbidden");
    for (const f of [".env.production", "deploy/id_rsa", "config/stripe-account-export.json", "backup.dump", "docs/launch/commercial/PG9-PRIVATE-REPORT.md", "certs/server.pem"]) {
      mkdirSync(path.dirname(path.join(d, f)), { recursive: true });
      writeFileSync(path.join(d, f), "x");
    }
    writeFileSync(path.join(d, "ok.js"), 'const u="postgresql://mawica_app:ci_only_password@127.0.0.1:5433/t"; if (k.indexOf("-----BEGIN PRIVATE KEY-----")) {}');
    const r = runScript("scripts/scan-build-artifacts.mjs", ["--dir", d]);
    expect(r.code).toBe(1);
    for (const rule of ["env-file", "key-material", "stripe-export", "database-dump", "private-report"]) expect(r.out).toContain(`rule=${rule}`);
    expect(r.out).not.toContain("ok.js");
  });

  it("a clean directory passes", () => {
    const d = path.join(tmp, "clean");
    mkdirSync(d, { recursive: true });
    writeFileSync(path.join(d, "a.js"), "export const x = 1;");
    expect(runScript("scripts/scan-build-artifacts.mjs", ["--dir", d])).toMatchObject({ code: 0 });
  });
});

describe("S2 container image layers (docker save)", () => {
  it("scans every layer: a secret added in one layer and deleted in the next is still found (plain and gzip layers)", () => {
    for (const gz of [false, true]) {
      const img = fakeImage(`img-${gz}`, [{ "app/config.js": `export const k = "${SYN.stripeRestricted}";`, "app/.env": "X=1" }, { "app/.wh.config.js": "", "app/.wh..env": "" }], gz);
      const r = runScript("scripts/scan-build-artifacts.mjs", ["--image", img]);
      expect(r.code).toBe(1);
      expect(r.out).toMatch(/rule=stripe-secret-key file=layer layer0\/layer\.tar:app\/config\.js/);
      expect(r.out).toMatch(/rule=env-file file=layer layer0\/layer\.tar:app\/\.env/);
      expect(r.out).toMatch(/2 image layers/);
      expect(leaks(r.out)).toEqual([]);
    }
  });

  it("an image config carrying a credential in its environment is found; a non-tar input fails closed", () => {
    const img = fakeImage("img-env", [{ "app/a.js": "1" }]);
    const dir = path.join(tmp, "img-env", "img");
    writeFileSync(path.join(dir, "config.json"), JSON.stringify({ config: { Env: [`STRIPE_SECRET_KEY=${SYN.stripeLive}`] } }));
    execFileSync("tar", ["--format=ustar", "-cf", img, "-C", dir, "."]);
    const r = runScript("scripts/scan-build-artifacts.mjs", ["--image", img]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("rule=stripe-secret-key file=image:config.json");
    const bad = path.join(tmp, "not-a-tar");
    writeFileSync(bad, "hello");
    expect(runScript("scripts/scan-build-artifacts.mjs", ["--image", bad])).toMatchObject({ code: 1, out: expect.stringContaining("UNSCANNABLE") });
  });

  type Os = { target: string; rule: string; path: string; debPackage: string; debArchitecture: string; debVersion: string; sha256: string; fingerprints: string[]; placeholder: string; reason: string; source: Record<string, string> };
  type Third = { target: string; rule: string; package: string; version: string; path: string; sha256: string; fingerprints: string[]; placeholder: string; reason: string; source: { npm: string; repository: string | null; file: string } };
  const cfg = () => JSON.parse(readFileSync(".github/artifact-scan-allowlist.json", "utf8")) as { osPackages: Os[]; osLibraries?: unknown; thirdParty: Third[]; entries?: unknown; buildStageThirdParty?: unknown };

  const GNUTLS = "usr/lib/x86_64-linux-gnu/libgnutls.so.30.34.3";
  it("the GnuTLS exception is exact: one Debian library file per image target, bound to package version, file hash and six findings", () => {
    const { osPackages, osLibraries, entries } = cfg();
    expect(osLibraries).toBeUndefined(); // the path-pattern exception is gone…
    expect(entries).toBeUndefined();
    expect(osPackages.map((e) => e.target).sort()).toEqual(["build", "jobs", "migrate", "runner"]); // …replaced by one entry per target
    const pinned = /FROM (public\.ecr\.aws\/docker\/library\/node:24-bookworm-slim@sha256:[0-9a-f]{64}) AS tls-base/.exec(readFileSync("Dockerfile", "utf8"))![1];
    for (const e of osPackages) {
      expect(e).toMatchObject({ rule: "private-key", path: GNUTLS, debPackage: "libgnutls30", debArchitecture: "amd64", debVersion: "3.7.9-2+deb12u7" });
      expect(e.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(new Set(e.fingerprints).size).toBe(6);
      for (const f of e.fingerprints) expect(f).toMatch(/^[0-9a-f]{16}$/);
      expect(e.source.baseImage).toBe(pinned); // tied to the pinned base image
      expect(e.source.debianDebSha256).toMatch(/^[0-9a-f]{64}$/);
      expect(e.source.upstreamFile).toBe("gnutls-3.7.9/lib/crypto-selftests-pk.c");
      expect(e.reason.length).toBeGreaterThan(40);
    }
    expect(new Set(osPackages.map((e) => `${e.sha256} ${[...e.fingerprints].sort().join(",")}`)).size).toBe(1); // same file everywhere
    // CI scans with the repository allowlist only; --allowlist exists for these tests.
    for (const w of [".github/workflows/security.yml", ".github/workflows/ci.yml"]) expect(readFileSync(w, "utf8")).not.toContain("--allowlist");
  });

  describe("GnuTLS regressions (synthetic library and a fixture allowlist; the real library is checked in the CI image scans)", () => {
    // Two synthetic "self-test" keys inside a fake library; never real key material.
    const key = (c: string) => j("-----BEGIN ", "PRIVATE KEY-----\n", "MIIE".padEnd(64, c), "\n", c.repeat(64), "\nAB==\n-----END PRIVATE KEY-----\n");
    const LIB = `\x7fELF fake libgnutls\n${key("A")}\0\0${key("B")}\0`;
    const extraKey = key("Q");
    const STATUS = (v = "3.7.9-2+deb12u7", arch = "amd64") =>
      `Package: libc6\nStatus: install ok installed\nArchitecture: amd64\nVersion: 2.36-9+deb12u10\n\nPackage: libgnutls30\nStatus: install ok installed\nArchitecture: ${arch}\nVersion: ${v}\n\n`;
    let k = 0;
    const img = (layers: Record<string, string>[]) => fakeImage(`gt-${k++}`, layers);
    const fps = (() => { // the fixture library's findings, as the scanner fingerprints them
      const out = runScript("scripts/scan-build-artifacts.mjs", ["--image", img([{ [GNUTLS]: LIB }])]).out;
      return [...out.matchAll(/fp=([0-9a-f]{16})/g)].map((m) => m[1]);
    })();
    const allow = (over: Partial<Os> = {}) => {
      const f = path.join(tmp, `allow-${k++}.json`);
      writeFileSync(f, JSON.stringify({ osPackages: [{ target: "runner", rule: "private-key", path: GNUTLS, debPackage: "libgnutls30", debArchitecture: "amd64", debVersion: "3.7.9-2+deb12u7", sha256: createHash("sha256").update(Buffer.from(LIB, "latin1")).digest("hex"), fingerprints: fps, ...over }], thirdParty: [] }));
      return f;
    };
    const scan = (layers: Record<string, string>[], target = "runner", allowFile = allow()) =>
      runScript("scripts/scan-build-artifacts.mjs", ["--allowlist", allowFile, "--image", `${target}=${img(layers)}`]);
    const base = { [GNUTLS]: LIB, "var/lib/dpkg/status": STATUS() };
    const noKeyMaterial = (out: string) => { expect(out).not.toContain("MIIE"); expect(out).not.toMatch(/A{40}|B{40}|Q{40}/); };

    it("the fixture library has two findings, and the exact library with its package version is allowed", () => {
      expect(fps).toHaveLength(2);
      expect(scan([base])).toMatchObject({ code: 0, out: expect.stringContaining("2 allow-listed") });
    });
    it("1-2, 8: a private key under libgnutls.so.30.99.1, any similarly named file, or a copy at another path is reported", () => {
      for (const p of ["usr/lib/x86_64-linux-gnu/libgnutls.so.30.99.1", "usr/lib/x86_64-linux-gnu/libgnutls.so.30", "usr/lib/x86_64-linux-gnu/libgnutls.so.30.34.3.bak",
        "usr/lib/aarch64-linux-gnu/libgnutls.so.30.34.3", "usr/local/lib/x86_64-linux-gnu/libgnutls.so.30.34.3", "usr/lib/x86_64-linux-gnu/libgnutls-dane.so.0", "app/lib/libgnutls.so.30.34.3"]) {
        const content = p.endsWith("30.99.1") ? `\x7fELF${SYN.pem}` : LIB; // a realistic key, or the genuine library copied elsewhere
        const r = scan([{ ...base, [p]: content }]);
        expect(r.code, p).toBe(1);
        expect(r.out).toContain(`rule=private-key file=layer layer0/layer.tar:${p}`);
        expect(r.out).toContain("2 allow-listed"); // the genuine library itself is still handled
        noKeyMaterial(r.out);
      }
    });
    it("3-4: an additional key inside the excepted library, or any other change to its bytes, is reported", () => {
      const added = scan([{ ...base, [GNUTLS]: `${LIB}${extraKey}` }]);
      expect(added.code).toBe(1);
      expect(added.out).toContain("0 allow-listed"); // the file hash no longer matches: every key in it is reported
      expect((added.out.match(/rule=private-key/g) ?? []).length).toBe(3);
      noKeyMaterial(added.out);
      const flipped = LIB.replace("fake libgnutls", "fake libgnutlx"); // same keys, modified binary
      expect(scan([{ ...base, [GNUTLS]: flipped }])).toMatchObject({ code: 1, out: expect.stringContaining("0 allow-listed") });
    });
    it("5-6: a changed, missing, unverifiable or conflicting Debian package version is reported", () => {
      const cases: [string, Record<string, string>[]][] = [
        ["changed version", [{ ...base, "var/lib/dpkg/status": STATUS("3.7.9-2+deb12u8") }]],
        ["other architecture only", [{ ...base, "var/lib/dpkg/status": STATUS("3.7.9-2+deb12u7", "arm64") }]],
        ["no dpkg status", [{ [GNUTLS]: LIB }]],
        ["package not listed", [{ [GNUTLS]: LIB, "var/lib/dpkg/status": "Package: libc6\nStatus: install ok installed\nArchitecture: amd64\nVersion: 2.36\n\n" }]],
        ["not installed", [{ [GNUTLS]: LIB, "var/lib/dpkg/status": STATUS().replace("libgnutls30\nStatus: install ok installed", "libgnutls30\nStatus: deinstall ok config-files") }]],
        ["unreadable status", [{ [GNUTLS]: LIB, "var/lib/dpkg/status": "\0\0garbage" }]],
        ["later layer changes the version", [base, { "var/lib/dpkg/status": STATUS("3.7.9-2+deb12u8") }]],
      ];
      for (const [name, layers] of cases) {
        const r = scan(layers);
        expect(r.code, name).toBe(1);
        expect(r.out, name).toContain("package version differs from the reviewed exception or is unknown");
        noKeyMaterial(r.out);
      }
    });
    it("7: a finding outside the approved fingerprints is reported", () => {
      const r = scan([base], "runner", allow({ fingerprints: [fps[0]] }));
      expect(r.code).toBe(1);
      expect(r.out).toContain("1 allow-listed");
      expect(r.out).toContain(`fp=${fps[1]}`);
    });
    it("9: the excepted library in an unapproved target, or an unlabelled image, is reported", () => {
      for (const t of ["jobs", "migrate", "build"]) expect(scan([base], t).code, t).toBe(1);
      expect(runScript("scripts/scan-build-artifacts.mjs", ["--allowlist", allow(), "--image", img([base])]).code).toBe(1);
    });
    it("10: after a base-image upgrade (new library bytes and package version) the stale exception no longer applies", () => {
      const upgraded = LIB.replace("fake libgnutls", "fake libgnutls 3.7.9-2+deb12u8");
      const r = scan([{ [GNUTLS]: upgraded, "var/lib/dpkg/status": STATUS("3.7.9-2+deb12u8") }]);
      expect(r).toMatchObject({ code: 1, out: expect.stringContaining("0 allow-listed") });
      expect((r.out.match(/rule=private-key/g) ?? []).length).toBe(2);
    });
    it("the retired path-pattern format is refused outright", () => {
      const f = path.join(tmp, "legacy.json");
      writeFileSync(f, JSON.stringify({ osLibraries: [{ rule: "private-key", path: "^usr/lib/.*$" }] }));
      const r = runScript("scripts/scan-build-artifacts.mjs", ["--allowlist", f, "--image", `runner=${img([base])}`]);
      expect(r.code).not.toBe(0);
      expect(r.out).toContain("osLibraries (path-pattern exceptions) are no longer accepted");
    });
  });

  // The owner-approved inventory (17 Dec 2026). A new exception, or one moved to another target, must change this list on purpose.
  const APPROVED: Record<string, Record<string, number>> = {
    build: { "@electric-sql/pglite-socket": 8, "@prisma/dev": 4, prisma: 1, "pg-connection-string": 1, "pg-pool": 1, next: 1, resolve: 1 },
    jobs: { "pg-connection-string": 1, "pg-pool": 1 },
    migrate: { "@electric-sql/pglite-socket": 8, "@prisma/dev": 4, prisma: 1 },
  };
  const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

  it("third-party exceptions are exactly the approved inventory: per target, exact file, locked version, file hash, fingerprints, evidence", () => {
    const { thirdParty: third, buildStageThirdParty } = cfg();
    expect(buildStageThirdParty).toBeUndefined();
    const lock = JSON.parse(readFileSync("package-lock.json", "utf8")) as { packages: Record<string, { version?: string }> };
    const counts: Record<string, Record<string, number>> = {};
    const seen = new Set<string>();
    for (const e of third) {
      expect(["build", "jobs", "migrate"]).toContain(e.target); // never the runner (web) image
      (counts[e.target] ??= {})[e.package] = (counts[e.target][e.package] ?? 0) + 1;
      expect(["database-url-with-password", "private-report"]).toContain(e.rule);
      expect(e.path).toMatch(/^app\/node_modules\/[^*?[\]{}()|\\^$]+$/); // an exact path: no pattern characters
      expect(e.path.startsWith(`app/node_modules/${e.package}/`)).toBe(true); // inside the named package…
      expect(e.path.slice(`app/node_modules/${e.package}/`.length)).not.toContain("node_modules/"); // …not a nested one
      expect(e.path).not.toMatch(/^app\/(src|scripts|prisma|public|\.next)\//); // never application-owned files
      expect(lock.packages[`node_modules/${e.package}`]?.version).toBe(e.version); // the version the lockfile installs
      expect(sha(readFileSync(e.path.replace(/^app\//, "")))).toBe(e.sha256); // the reviewed bytes are what npm ci installs
      expect(e.fingerprints.length).toBeGreaterThan(0);
      for (const f of e.fingerprints) expect(f).toMatch(/^[0-9a-f]{16}$/);
      expect(e.placeholder.length).toBeGreaterThan(40);
      expect(e.reason.length).toBeGreaterThan(40);
      expect(e.source.npm).toBe(`https://www.npmjs.com/package/${e.package}/v/${e.version}`);
      expect(e.source.file).toBe(e.path.slice(`app/node_modules/${e.package}/`.length));
      expect(seen.has(`${e.target} ${e.path}`)).toBe(false);
      seen.add(`${e.target} ${e.path}`);
    }
    expect(counts).toEqual(APPROVED);
  });

  // Fixture images: the excepted file plus its package.json (the version the scanner checks), optionally in separate layers.
  const entry = (target: string, pkg: string) => cfg().thirdParty.find((e) => e.target === target && e.package === pkg && e.rule === "database-url-with-password")!;
  const original = (e: Third) => readFileSync(path.join(ROOT, e.path.replace(/^app\//, "")), "utf8");
  const pkgJson = (e: Third, version = e.version) => ({ [`app/node_modules/${e.package}/package.json`]: JSON.stringify({ name: e.package, version }) });
  let n = 0;
  const scan = (target: string, layers: Record<string, string>[]) =>
    runScript("scripts/scan-build-artifacts.mjs", ["--image", `${target ? `${target}=` : ""}${fakeImage(`exc-${n++}`, layers)}`]);

  it("each approved exception suppresses its reviewed finding in its own target only (jobs, migrate, build)", () => {
    for (const [t, pkg] of [["jobs", "pg-pool"], ["jobs", "pg-connection-string"], ["migrate", "prisma"], ["migrate", "@prisma/dev"], ["migrate", "@electric-sql/pglite-socket"], ["build", "pg-pool"]]) {
      const e = entry(t, pkg);
      expect(scan(t, [{ [e.path]: original(e), ...pkgJson(e) }]), `${t} ${pkg}`).toMatchObject({ code: 0, out: expect.stringContaining("1 allow-listed") });
    }
  });

  it("regressions: a realistic credential added to, or replacing the placeholder in, an excepted file is reported and never printed", () => {
    const e = entry("jobs", "pg-pool");
    const added = scan("jobs", [{ [e.path]: `${original(e)}\n${SYN.dbUrl}\n${SYN.stripeLive}\n`, ...pkgJson(e) }]);
    expect(added.code).toBe(1);
    expect(added.out).toContain("rule=database-url-with-password");
    expect(added.out).toContain("rule=stripe-secret-key");
    expect(leaks(added.out)).toEqual([]);
    const real = j("postgres://", "billing_app:", "Wq8zT4nV2pLx", "@db.example.internal:5432/billing");
    const replaced = original(e).replace(/postgres:\/\/DBuser:secret@DBHost:#####\/myDB/, real);
    expect(replaced).not.toBe(original(e));
    const r = scan("jobs", [{ [e.path]: replaced, ...pkgJson(e) }]);
    expect(r.code).toBe(1);
    expect(r.out).toContain(`rule=database-url-with-password file=layer layer0/layer.tar:${e.path}`);
    expect(r.out).not.toContain("Wq8zT4nV2pLx");
  });

  it("regressions: the placeholder in an unapproved file, or the excepted file in an unapproved target, is reported", () => {
    const e = entry("jobs", "pg-pool");
    // same content elsewhere, even inside the same package, or under application code
    for (const p of [`app/node_modules/${e.package}/README.copy.md`, "app/node_modules/other-pkg/README.md", "app/src/lib/readme.md"]) {
      expect(scan("jobs", [{ [p]: original(e), ...pkgJson(e) }]).code, p).toBe(1);
    }
    // same file and version in another target: runner (web), migrate, an unlabelled image
    for (const t of ["runner", "migrate", ""]) expect(scan(t, [{ [e.path]: original(e), ...pkgJson(e) }]).code, t || "unlabelled").toBe(1);
    // a migrate-only exception does not apply to the jobs image
    const m = entry("migrate", "prisma");
    expect(scan("jobs", [{ [m.path]: original(m), ...pkgJson(m) }]).code).toBe(1);
  });

  it("regressions: a package upgrade, a missing or conflicting package.json, or any edit to the file invalidates the exception", () => {
    const e = entry("jobs", "pg-connection-string");
    const bumped = e.version.replace(/\d+$/, (d) => String(Number(d) + 1));
    const up = scan("jobs", [{ [e.path]: original(e), ...pkgJson(e, bumped) }]); // identical file, newer package: not inherited
    expect(up.code).toBe(1);
    expect(up.out).toContain("package version differs from the reviewed exception");
    expect(scan("jobs", [{ [e.path]: original(e) }]).code).toBe(1); // version unknown: fail closed
    expect(scan("jobs", [{ [e.path]: original(e), ...pkgJson(e) }, pkgJson(e, bumped)]).code).toBe(1); // a later layer changes the version
    expect(scan("jobs", [{ [e.path]: `${original(e)} `, ...pkgJson(e) }]).code).toBe(1); // one byte changed: file hash differs
    expect(scan("jobs", [{ [e.path]: original(e).replace("someuser", "someuserx"), ...pkgJson(e) }]).code).toBe(1); // new fingerprint
  });

  it("regressions: credentials in application code inside an image are reported (images, bundles and directories are covered in S1/S2)", () => {
    const r = scan("jobs", [{ "app/src/lib/config.ts": `export const url = "${SYN.dbUrl}";`, "app/scripts/x.mts": SYN.stripeRestricted }]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("rule=database-url-with-password file=layer layer0/layer.tar:app/src/lib/config.ts");
    expect(r.out).toContain("rule=stripe-secret-key file=layer layer0/layer.tar:app/scripts/x.mts");
    expect(leaks(r.out)).toEqual([]);
  });

  it("fingerprints are stable across builds (independent of the layer id), so exceptions cannot drift onto other content", () => {
    const a = runScript("scripts/scan-build-artifacts.mjs", ["--image", fakeImage("fp-a", [{ "app/x.js": SYN.dbUrl }])]).out.match(/fp=([0-9a-f]+)/)![1];
    const b = runScript("scripts/scan-build-artifacts.mjs", ["--image", fakeImage("fp-b", [{ "app/y.js": "1" }, { "app/x.js": SYN.dbUrl }])]).out.match(/fp=([0-9a-f]+)/)![1];
    expect(a).toBe(b);
  });
});

describe("S3 public-repository safety (the repository is public)", () => {
  it("flags private reports, exports, business, bank and account identifiers, customer emails and credentials; sanitised output", () => {
    const d = path.join(tmp, "repo");
    const files: Record<string, string> = {
      "docs/launch/commercial/PG9-DISPUTE-REPORT.md": "# notes",
      "notes/MAWICA-INCIDENT-2027-01.md": "# incident",
      "infra/az-export-prod.json": "{}",
      "docs/marker.md": j("<!-- mawica", ":private -->\nInternal."),
      "docs/biz.md": j("Partnership AB", "N 12 3", "45 678 901"),
      "docs/bank.md": j("BS", "B 06", "2-000"),
      "docs/acct.md": j("acct", "_1Real", "Account9999"),
      "docs/sub.md": j("/subscriptions/", "0f0e0d0c-1111-2222-3333-444455556666", "/resourceGroups/x"),
      "data/customers.csv": [j("ann", "@corp-one.com.au"), j("bob", "@corp-two.net"), j("cy", "@corp-three.org")].join("\n"),
      "src/leak.ts": `export const k = "${SYN.stripeLive}";`,
    };
    for (const [f, c] of Object.entries(files)) { mkdirSync(path.dirname(path.join(d, f)), { recursive: true }); writeFileSync(path.join(d, f), c); }
    const r = runScript("scripts/check-public-repo-safety.mjs", ["--baseline", "/nonexistent.json", "--files", ...Object.keys(files)], d);
    expect(r.code).toBe(1);
    for (const rule of ["private-report", "cloud-export", "private-marker", "business-registration", "bank-account", "stripe-account-id", "azure-subscription-path", "customer-emails", "stripe-secret-key"]) expect(r.out).toContain(`rule=${rule}`);
    expect(r.out).not.toMatch(/345 678|062-000|1RealAccount|ann@|corp-one|0f0e0d0c/);
    expect(leaks(r.out)).toEqual([]);
  });

  it("approved public documentation passes; synthetic account ids and test emails pass", () => {
    const d = path.join(tmp, "repo-ok");
    const files: Record<string, string> = {
      "docs/launch/operator-runbook.md": "# Runbook\nUse acct_fakeTestAccount0001 in tests only. Contact hello@mawica.com.",
      "tests/x.test.ts": 'const e = ["a@example.com", "b@example.test", "c@pg2d.example.test"];',
    };
    for (const [f, c] of Object.entries(files)) { mkdirSync(path.dirname(path.join(d, f)), { recursive: true }); writeFileSync(path.join(d, f), c); }
    expect(runScript("scripts/check-public-repo-safety.mjs", ["--baseline", "/nonexistent.json", "--files", ...Object.keys(files)], d)).toMatchObject({ code: 0 });
  });

  it("the current repository passes; the reviewed baseline holds fingerprints only, never values", () => {
    expect(runScript("scripts/check-public-repo-safety.mjs", [])).toMatchObject({ code: 0 });
    const b = JSON.parse(readFileSync(".github/public-safety-baseline.json", "utf8")) as { findings: Record<string, string>[] };
    for (const e of b.findings) {
      expect(Object.keys(e).sort()).toEqual(["file", "fingerprint", "rule"]);
      expect(e.fingerprint).toMatch(/^[0-9a-f]{16}$/);
    }
    expect(readFileSync(".github/public-safety-baseline.json", "utf8")).not.toMatch(/acct_|ABN \d|@/);
  });

  it(".gitignore keeps private reports and credentials out; no tracked public document is ignored", () => {
    const ignored = (f: string) => spawnSync("git", ["check-ignore", "-q", "--no-index", f]).status === 0;
    for (const f of ["docs/launch/commercial/PG2D-DISPUTE-SECURITY-IMPLEMENTATION-REPORT.md", "docs/launch/LEGAL-DECISIONS-FOR-APPROVAL.md", "notes/MAWICA-INCIDENT-1.md",
      "SECURITY-REVIEW-2027.md", ".env.production", "deploy/id_rsa", "x/server.key", "az-export-rg.json", "stripe-account.json", "db.dump", "storage/evidence.json", "tmp/a.txt"]) expect([f, ignored(f)]).toEqual([f, true]);
    for (const f of ["docs/launch/commercial/P2D-BILLING-OPERATIONS-DESIGN.md", "docs/launch/operator-runbook.md", ".env.example", "README.md"]) expect([f, ignored(f)]).toEqual([f, false]);
    expect(execFileSync("git", ["ls-files", "-ci", "--exclude-standard"], { encoding: "utf8" }).trim()).toBe("");
  });

  it(".dockerignore keeps environment files, private material and local scratch out of the build context", () => {
    const di = readFileSync(".dockerignore", "utf8").split("\n").map((l) => l.trim());
    for (const p of [".env*", ".git", "docs", "storage", "tmp", ".worktrees", "*.md", "**/*.pem", "**/*.key", "**/.app_pw", "**/*.dump", "**/*PRIVATE*.md", "**/*INCIDENT*.md"]) expect(di).toContain(p);
    expect(execFileSync("git", ["ls-files", "--", "*-export*.json"], { encoding: "utf8" }).trim()).toBe(""); // the export pattern hides no source file
  });
});

describe("S4 CI workflow hygiene", () => {
  const wf = (f: string) => readFileSync(path.join(".github/workflows", f), "utf8");
  it("security.yml: pinned actions, least privilege, no secrets, no pull_request_target, nothing uploaded, gitleaks checksum-verified", () => {
    const s = wf("security.yml").split("\n").filter((l) => !l.trim().startsWith("#")).join("\n"); // directives, not comments
    for (const m of s.matchAll(/uses:\s*([^\s#]+)/g)) expect(m[1]).toMatch(/@[0-9a-f]{40}$/);
    expect(s).toMatch(/^permissions:\n {2}contents: read$/m);
    expect(s).not.toMatch(/pull_request_target|\bsecrets\.[A-Z_]|\$\{\{\s*secrets|upload-artifact|write-all|id-token/);
    expect(s).toMatch(/sha256sum -c/);
    expect(s).toMatch(/--redact=100/);
    expect(s).toMatch(/persist-credentials: false/);
    expect(s).toContain("scripts/scan-build-artifacts.mjs --image");
    expect(s).toContain("scripts/check-public-repo-safety.mjs");
    expect(s).toContain("scripts/scan-stripe-secrets.mjs"); // the existing Mawica Stripe scan is retained
  });
  it("ci.yml actions are pinned to reviewed commit SHAs too", () => {
    for (const m of wf("ci.yml").matchAll(/uses:\s*([^\s#]+)/g)) expect(m[1]).toMatch(/@[0-9a-f]{40}$/);
  });
  it(".gitleaks.toml extends the defaults and excludes no path; exceptions are specific synthetic values", () => {
    const g = readFileSync(".gitleaks.toml", "utf8");
    expect(g).toMatch(/useDefault = true/);
    expect(g).not.toMatch(/^\s*paths\s*=/m);
    const regexes = [...g.matchAll(/'''([^']+)'''/g)].map((m) => m[1]);
    expect(regexes.length).toBeGreaterThan(0);
    for (const r of regexes) expect(r.length).toBeGreaterThan(8); // no catch-all
  });
});
