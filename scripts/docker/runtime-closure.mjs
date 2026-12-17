#!/usr/bin/env node
/**
 * PG2D container minimisation: copies the runtime dependency closure of an image into a clean tree, so the shipped jobs and migrate
 * images carry only the packages they use instead of the whole development node_modules.
 *
 *   node scripts/docker/runtime-closure.mjs --out /out --conditions react-server \
 *     --entry scripts/billing-job.mts --entry scripts/billing-reconcile.mts --entry scripts/ops.mts --package tsx --bin tsx
 *   node scripts/docker/runtime-closure.mjs --out /out --package prisma --bin prisma
 *
 * - Roots: the packages the entry points import (esbuild's import graph from source, following tsconfig paths and literal dynamic
 *   imports; nothing is bundled or written), plus explicit --package roots (tools the image runs: tsx, the Prisma CLI).
 * - Closure: each root's declared dependencies and installed optionalDependencies, resolved like Node (nearest node_modules upward).
 *   peerDependencies are not followed: a peer the image needs is imported by the source, so it is already a root.
 * - Copies whole package directories from the node_modules that `npm ci` installed from package-lock.json, at the same relative path
 *   (third-party package contents are never edited), without their nested node_modules (those are packages in their own right, copied
 *   only if in the closure). Recreates the requested .bin links as npm does.
 * - Lockfile integrity: every copied package's version must equal its package-lock.json entry, which must carry an integrity hash;
 *   otherwise the build fails. Writes <out>/runtime-closure.json (name, version, path per package) for tests and reports.
 */
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { builtinModules } from "node:module";
import path from "node:path";

const args = process.argv.slice(2);
const opt = (name) => args.flatMap((a, i) => (a === name ? [args[i + 1]] : []));
const out = opt("--out")[0];
const entries = opt("--entry");
const extraRoots = opt("--package");
const bins = opt("--bin");
const conditions = opt("--conditions");
if (!out || (!entries.length && !extraRoots.length)) {
  console.error("usage: runtime-closure.mjs --out <dir> [--entry <file>]... [--package <name>]... [--bin <name>]... [--conditions <c>]...");
  process.exit(2);
}

const ROOT = process.cwd();
const lock = JSON.parse(readFileSync(path.join(ROOT, "package-lock.json"), "utf8"));
const BUILTIN = new Set([...builtinModules, ...builtinModules.map((m) => `node:${m}`)]);

/** "pkg/sub/path" → "pkg"; "@scope/pkg/sub" → "@scope/pkg". */
export const packageName = (spec) => (spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : spec.split("/")[0]);

async function importedPackages() {
  if (!entries.length) return [];
  const { build } = await import("esbuild");
  const r = await build({
    entryPoints: entries, bundle: true, write: false, metafile: true, platform: "node", format: "esm", logLevel: "silent",
    packages: "external", tsconfig: path.join(ROOT, "tsconfig.json"), conditions, outdir: "/nonexistent-closure-out",
  });
  const names = new Set();
  for (const input of Object.values(r.metafile.inputs)) {
    for (const imp of input.imports) {
      if (!imp.external || BUILTIN.has(imp.path) || imp.path.startsWith("node:")) continue;
      if (imp.path.startsWith(".") || imp.path.startsWith("/")) continue; // local files (type-only imports are recorded but never loaded)
      if (imp.path.startsWith("@/")) throw new Error(`unresolved tsconfig path alias: ${imp.path}`);
      names.add(packageName(imp.path));
    }
  }
  return [...names];
}

/** Node resolution of a package directory, from a requesting directory upward. */
function resolveDir(name, fromDir) {
  for (let d = fromDir; ; d = path.dirname(d)) {
    const candidate = path.join(d, "node_modules", name);
    if (existsSync(path.join(candidate, "package.json"))) return candidate;
    if (d === ROOT || d === path.dirname(d)) return null;
  }
}

const closure = new Map(); // relative dir → { name, version }
function add(name, fromDir, optional) {
  const dir = resolveDir(name, fromDir);
  if (!dir) {
    if (optional) return;
    throw new Error(`dependency ${name} (required from ${path.relative(ROOT, fromDir) || "."}) is not installed`);
  }
  const rel = path.relative(ROOT, dir).split(path.sep).join("/");
  if (closure.has(rel)) return;
  const pkg = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
  const locked = lock.packages?.[rel];
  if (!locked) throw new Error(`${rel} is not in package-lock.json`);
  if (locked.version !== pkg.version) throw new Error(`${rel}: installed ${pkg.version} but package-lock.json has ${locked.version}`);
  if (!locked.integrity && !locked.link) throw new Error(`${rel}: no integrity hash in package-lock.json`);
  closure.set(rel, { name: pkg.name ?? name, version: pkg.version });
  for (const dep of Object.keys(pkg.dependencies ?? {})) add(dep, dir, false);
  for (const dep of Object.keys(pkg.optionalDependencies ?? {})) add(dep, dir, true); // platform packages: only those installed
}

const roots = [...new Set([...(await importedPackages()), ...extraRoots])].sort();
for (const r of roots) add(r, ROOT, false);

mkdirSync(out, { recursive: true });
for (const rel of [...closure.keys()].sort()) {
  const src = path.join(ROOT, rel);
  cpSync(src, path.join(out, rel), {
    recursive: true, verbatimSymlinks: true,
    filter: (p) => !(path.basename(p) === "node_modules" && p !== src && lstatSync(p).isDirectory()),
  });
}

// .bin links, as npm creates them (relative symlinks to the package's bin file).
for (const b of bins) {
  const owner = [...closure.entries()].find(([rel]) => {
    const pkg = JSON.parse(readFileSync(path.join(ROOT, rel, "package.json"), "utf8"));
    return rel.split("/").length <= 3 && (typeof pkg.bin === "string" ? pkg.name === b : pkg.bin && b in pkg.bin);
  });
  if (!owner) throw new Error(`no package in the closure provides the bin ${b}`);
  const [rel] = owner;
  const pkg = JSON.parse(readFileSync(path.join(ROOT, rel, "package.json"), "utf8"));
  const target = typeof pkg.bin === "string" ? pkg.bin : pkg.bin[b];
  const binDir = path.join(out, "node_modules", ".bin");
  mkdirSync(binDir, { recursive: true });
  symlinkSync(path.relative(binDir, path.join(out, rel, target)), path.join(binDir, b));
}

const manifest = { roots, packages: [...closure.entries()].sort().map(([p, v]) => ({ path: p, ...v })) };
writeFileSync(path.join(out, "runtime-closure.json"), JSON.stringify(manifest, null, 2) + "\n");
const total = readdirSync(path.join(ROOT, "node_modules")).length;
console.log(`runtime closure: ${roots.length} roots, ${closure.size} packages (of ${Object.keys(lock.packages).length - 1} in the lockfile; ${total} top-level entries installed)`);
