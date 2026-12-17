#!/usr/bin/env node
/**
 * PG2D: build-artifact secret scan. Scans generated output and container images for credentials and for files that must never ship
 * (environment files, key material, local credentials, cloud / Stripe exports, database dumps, private reports, git metadata).
 *
 *   node scripts/scan-build-artifacts.mjs --dir .next/static --dir .next/server --dir .next/standalone
 *   node scripts/scan-build-artifacts.mjs --image image.tar        (from `docker save`; every LAYER is scanned, not only the final
 *                                                                   filesystem, so a file deleted in a later layer is still found)
 *
 * Output is sanitised (rule, path, layer, one-way fingerprint), never a value, so the log is safe to keep; nothing is uploaded.
 * Exit 1 on any finding, or when something could not be scanned (fail closed).
 */
import { closeSync, existsSync, fstatSync, lstatSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { forbiddenPath, report, scanSecrets } from "./lib/secret-rules.mjs";

// Exceptions (.github/artifact-scan-allowlist.json):
//  - osLibraries: OS files of the base image (one rule at one OS-library path pattern), every target;
//  - buildStageThirdParty: one third-party file in the BUILD target only, matched by exact rule, exact in-image path, exact target and
//    exact content fingerprint(s) (rule + path + matched value), so a different value in the same file, the same file in another image,
//    or any other file is still reported.
const ALLOW_FILE = ".github/artifact-scan-allowlist.json";
const allowCfg = existsSync(ALLOW_FILE) ? JSON.parse(readFileSync(ALLOW_FILE, "utf8")) : {};
const OS = (allowCfg.osLibraries ?? []).map((e) => ({ rule: e.rule, path: new RegExp(e.path) }));
const THIRD = (allowCfg.buildStageThirdParty ?? []).map((e) => ({ rule: e.rule, target: e.target, path: e.path, fingerprints: new Set(e.fingerprints) }));
let target = ""; // the image being scanned (--image <target>=<tar>); "" for directories and unlabelled images
export const allowedFinding = (f, name, t = target) =>
  OS.some((a) => a.rule === f.rule && a.path.test(name))
  || THIRD.some((a) => a.rule === f.rule && t !== "" && a.target === t && a.path === name && a.fingerprints.has(f.fingerprint));
let allowedCount = 0;
const MAX_FILE = 64 * 1024 * 1024;
const CHUNK = 32 * 1024 * 1024, OVERLAP = 64 * 1024;
const MAX_LAYER = 1.9 * 1024 * 1024 * 1024;
const findings = [];
const stats = { files: 0, layers: 0, chunked: 0, unscannable: [] };

function scanContent(name, buf, where) {
  stats.files++;
  // Fingerprints are computed from the in-image path (not the layer id), so they are stable across builds and can anchor an exception.
  const p = forbiddenPath(name);
  if (p) { if (allowedFinding(p, name)) allowedCount++; else findings.push({ ...p, file: `${where}${name}` }); }
  // Large files (runtimes, native libraries) are scanned in overlapping chunks, so nothing is skipped and memory stays bounded.
  const seen = new Set();
  for (let at = 0; at < buf.length; at += CHUNK) {
    if (buf.length > MAX_FILE && at === 0) stats.chunked++;
    const slice = buf.subarray(at, Math.min(buf.length, at + CHUNK + OVERLAP));
    for (const f of scanSecrets(slice.toString("latin1"), name)) {
      if (seen.has(f.fingerprint)) continue;
      seen.add(f.fingerprint);
      if (allowedFinding(f, name)) allowedCount++; else findings.push({ ...(at ? { ...f, line: 0, offset: at } : f), file: `${where}${name}` });
    }
  }
}

function walk(dir, root) {
  for (const e of readdirSync(dir)) {
    const full = path.join(dir, e);
    const st = lstatSync(full);
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) walk(full, root);
    else if (st.isFile()) scanContent(path.relative(root, full).split(path.sep).join("/"), readFileSync(full), `${root}:`);
  }
}

/** Minimal ustar/pax/gnu reader: yields { name, type, data } for every entry of an uncompressed tar buffer. */
export function* tarEntries(buf) {
  let off = 0, longName = null, paxName = null;
  while (off + 512 <= buf.length) {
    const h = buf.subarray(off, off + 512);
    if (h.every((b) => b === 0)) break;
    const str = (a, b) => h.subarray(a, b).toString("utf8").replace(/\0.*$/s, "");
    let name = str(0, 100);
    const prefix = str(345, 500);
    if (prefix && h.subarray(257, 262).toString() === "ustar") name = `${prefix}/${name}`;
    const sizeField = h.subarray(124, 136);
    const size = sizeField[0] & 0x80 ? Number(sizeField.subarray(4).readBigUInt64BE(0)) : parseInt(str(124, 136).trim() || "0", 8);
    const type = String.fromCharCode(h[156] || 48);
    const data = buf.subarray(off + 512, off + 512 + size);
    off += 512 + Math.ceil(size / 512) * 512;
    if (type === "L") { longName = data.toString("utf8").replace(/\0.*$/s, ""); continue; }
    if (type === "x") { const m = data.toString("utf8").match(/\d+ path=([^\n]*)\n/); paxName = m ? m[1] : null; continue; }
    if (type === "g") continue;
    yield { name: paxName ?? longName ?? name, type, data };
    longName = null; paxName = null;
  }
}

const isTar = (b) => b.length >= 512 && b.subarray(257, 262).toString() === "ustar";
const isGzip = (b) => b.length > 2 && b[0] === 0x1f && b[1] === 0x8b;

/** Outer docker-save tar, read entry by entry from disk (images exceed what one read can hold); each layer is scanned in memory. */
function scanImage(file) {
  const fd = openSync(file, "r");
  try {
    const size = fstatSync(fd).size;
    if (size < 1024) { stats.unscannable.push(`${file}: not a docker-save tar`); return; }
    const h = Buffer.alloc(512);
    let off = 0, longName = null;
    while (off + 512 <= size) {
      readSync(fd, h, 0, 512, off);
      if (h.every((b) => b === 0)) break;
      if (off === 0 && h.subarray(257, 262).toString() !== "ustar") { stats.unscannable.push(`${file}: not a docker-save tar`); return; }
      const str = (a, b) => h.subarray(a, b).toString("utf8").replace(/\0.*$/s, "");
      const sizeField = h.subarray(124, 136);
      const len = sizeField[0] & 0x80 ? Number(sizeField.subarray(4).readBigUInt64BE(0)) : parseInt(str(124, 136).trim() || "0", 8);
      const type = String.fromCharCode(h[156] || 48);
      const prefix = str(345, 500);
      const name = (longName ?? (prefix ? `${prefix}/${str(0, 100)}` : str(0, 100))).replace(/^\.\//, "");
      const dataAt = off + 512;
      off = dataAt + Math.ceil(len / 512) * 512;
      if (type === "L") { const b = Buffer.alloc(len); readSync(fd, b, 0, len, dataAt); longName = b.toString("utf8").replace(/\0.*$/s, ""); continue; }
      longName = null;
      if (type !== "0" && type !== "\0") continue;
      if (len > MAX_LAYER) { stats.unscannable.push(`${name}: layer larger than ${MAX_LAYER / 1073741824} GiB`); continue; }
      let data = Buffer.alloc(len);
      readSync(fd, data, 0, len, dataAt);
      if (isGzip(data)) { try { data = gunzipSync(data); } catch { stats.unscannable.push(`${name}: corrupt gzip layer`); continue; } }
      if (!isTar(data)) { scanContent(name, data, "image:"); continue; } // manifest.json, image config: scanned as files too
      stats.layers++;
      const where = `layer ${name.replace(/^blobs\/sha256\//, "").slice(0, 19)}:`;
      for (const f of tarEntries(data)) if (f.type === "0" || f.type === "\0" || f.type === "7") scanContent(f.name.replace(/^\.\//, ""), f.data, where);
    }
  } finally { closeSync(fd); }
}

const args = process.argv.slice(2);
const dirs = [], images = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--dir") dirs.push(args[++i]);
  else if (args[i] === "--image") { const v = args[++i]; const m = /^([a-z][a-z0-9-]*)=(.+)$/.exec(v); images.push(m ? { target: m[1], file: m[2] } : { target: "", file: v }); }
}
if (!dirs.length && !images.length) { console.error("usage: scan-build-artifacts.mjs --dir <path> ... --image [<target>=]<docker-save.tar> ..."); process.exit(2); }
for (const d of dirs) { try { statSync(d); walk(d, d); } catch { stats.unscannable.push(`${d}: missing`); } }
for (const i of images) {
  target = i.target;
  const before = { files: stats.files, findings: findings.length, allowed: allowedCount };
  scanImage(i.file);
  console.log(`image ${i.target || "(unlabelled)"}: ${stats.files - before.files} files, ${findings.length - before.findings} finding(s), ${allowedCount - before.allowed} allow-listed`);
}
target = "";

report(findings, "artifact");
for (const u of stats.unscannable) console.log(`UNSCANNABLE: ${u}`);
console.log(`artifact scan: ${stats.files} files, ${stats.layers} image layers, ${stats.chunked} over ${MAX_FILE / 1048576} MiB scanned in chunks, ${allowedCount} allow-listed (.github/artifact-scan-allowlist.json), ${findings.length} finding(s), ${stats.unscannable.length} unscannable`);
process.exit(findings.length || stats.unscannable.length ? 1 : 0);
