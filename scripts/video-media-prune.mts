/**
 * Image build step (Dockerfile, build stage): removes Standard video card media that THIS build must not serve, from the copy of
 * public/ that goes into the image (never from the repository checkout). Same rule as the proxy: templates/availability.ts
 * servableVideoMediaPaths. A production image therefore contains no held and no rights-unverified video or poster at all; the
 * staging image keeps unverified cards for review but not held ones.
 *
 *   npx tsx scripts/video-media-prune.mts <public dir>          # decides from NODE_ENV / MAWICA_DEPLOY_ENV like the app
 *   npx tsx scripts/video-media-prune.mts <public dir> --dry-run
 */
import { readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { VIDEO_MEDIA_PREFIX, allowsUnverifiedMedia, servableVideoMediaPaths } from "../src/modules/templates/availability";

const [dir, flag] = process.argv.slice(2);
if (!dir) { console.error("usage: video-media-prune.mts <public dir> [--dry-run]"); process.exit(2); }
const dry = flag === "--dry-run";
const root = join(dir, VIDEO_MEDIA_PREFIX);
const allow = allowsUnverifiedMedia();
const keep = servableVideoMediaPaths(allow);

const walk = (d: string): string[] => readdirSync(d).flatMap((f) => (statSync(join(d, f)).isDirectory() ? walk(join(d, f)) : [join(d, f)]));
let files: string[] = [];
try { files = walk(root); } catch { console.log(`video media: ${root} not present, nothing to prune`); process.exit(0); }

let removed = 0, bytes = 0, kept = 0;
for (const f of files) {
  const served = VIDEO_MEDIA_PREFIX + f.slice(root.length).split("\\").join("/");
  if (keep.has(served)) { kept++; continue; }
  removed++; bytes += statSync(f).size;
  if (!dry) rmSync(f);
}
// Empty card folders go too, so the image does not even list held or unverified card keys.
if (!dry) for (const key of readdirSync(root)) {
  const kd = join(root, key);
  for (const v of readdirSync(kd)) if (readdirSync(join(kd, v)).length === 0) rmSync(join(kd, v), { recursive: true });
  if (readdirSync(kd).length === 0) rmSync(kd, { recursive: true });
}
console.log(`video media (${allow ? "unverified allowed: staging/dev" : "public build: verified only"}): kept ${kept} files, ${dry ? "would remove" : "removed"} ${removed} (${(bytes / 1e6).toFixed(1)} MB)`);
if (kept !== keep.size) { console.error(`expected ${keep.size} servable files, found ${kept}: missing media`); process.exit(1); }
