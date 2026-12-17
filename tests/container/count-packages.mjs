// Counts installed npm packages under a node_modules directory (scoped and nested included). Used by scripts/ci/container-validation.sh
// inside the images (mounted, never shipped). Usage: node count-packages.mjs /app/node_modules
import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";

let n = 0;
function walk(dir) {
  if (!existsSync(dir)) return;
  for (const e of readdirSync(dir)) {
    if (e.startsWith(".")) continue;
    const p = path.join(dir, e);
    if (!statSync(p).isDirectory()) continue;
    if (e.startsWith("@")) { walk(p); continue; }
    if (existsSync(path.join(p, "package.json"))) n++;
    walk(path.join(p, "node_modules"));
  }
}
walk(process.argv[2] ?? "node_modules");
console.log(n);
