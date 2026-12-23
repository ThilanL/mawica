#!/usr/bin/env node
/**
 * PG2D: public-repository safety gate. The Mawica repository is PUBLIC: this fails when a tracked file is something that must stay
 * private (environment and key files, local credentials, cloud or Stripe configuration exports, database dumps, private operational,
 * incident or vulnerability reports) or contains private information (a private marker, business registration or bank numbers, a
 * Stripe account id, an Azure subscription path, a Stripe account export, many personal email addresses) or a credential.
 *
 * Findings are sanitised (rule, file, line, one-way fingerprint), never the value. Findings that already existed when this gate was
 * introduced are listed by fingerprint in .github/public-safety-baseline.json (reviewed by the owner); only NEW findings fail.
 * Public technical documentation stays allowed: private reports live in git-ignored locations (see .gitignore, "private reports").
 *
 *   node scripts/check-public-repo-safety.mjs                  every tracked file (CI)
 *   node scripts/check-public-repo-safety.mjs --files a b ...  only these paths (tests, pre-commit)
 *   node scripts/check-public-repo-safety.mjs --write-baseline record the current findings as reviewed (owner decision only)
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { forbiddenPath, report, scanPrivateContent, scanSecrets } from "./lib/secret-rules.mjs";

const args = process.argv.slice(2);
const baselinePath = args.includes("--baseline") ? args[args.indexOf("--baseline") + 1] : ".github/public-safety-baseline.json";
const files = args.includes("--files")
  ? args.slice(args.indexOf("--files") + 1).filter((a) => !a.startsWith("--"))
  : execFileSync("git", ["ls-files", "-z"], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 }).split("\0").filter(Boolean);

const findings = [];
let scanned = 0;
for (const f of files) {
  const p = forbiddenPath(f);
  if (p) findings.push(p);
  let buf;
  try { if (!existsSync(f) || statSync(f).size > 5_000_000) continue; buf = readFileSync(f); } catch { continue; }
  if (buf.subarray(0, 8000).includes(0)) continue; // binary: images, fonts, models
  const text = buf.toString("utf8");
  scanned++;
  findings.push(...scanSecrets(text, f), ...scanPrivateContent(text, f));
}

if (args.includes("--write-baseline")) {
  const entries = findings.map(({ rule, file, fingerprint }) => ({ rule, file, fingerprint })).sort((a, b) => (a.file + a.rule + a.fingerprint).localeCompare(b.file + b.rule + b.fingerprint));
  writeFileSync(baselinePath, JSON.stringify({ note: "Reviewed pre-existing findings (fingerprints only, never values). New findings fail CI.", findings: entries }, null, 2) + "\n");
  console.log(`baseline written: ${entries.length} findings`);
  process.exit(0);
}

const baseline = new Set(existsSync(baselinePath) ? JSON.parse(readFileSync(baselinePath, "utf8")).findings.map((x) => x.fingerprint) : []);
const fresh = findings.filter((x) => !baseline.has(x.fingerprint));
report(fresh, "public-repo");
console.log(`public-repo safety: ${files.length} files, ${scanned} text files scanned, ${findings.length - fresh.length} reviewed pre-existing, ${fresh.length} new finding(s)`);
process.exit(fresh.length ? 1 : 0);
