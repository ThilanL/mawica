/**
 * Fetches the pinned HoloWish model weights (HW4-B4) into a local directory and verifies each against its pinned size and SHA-256.
 * A file that does not match is deleted and the script fails. Run at image build time or locally, never by the worker at runtime
 * (the worker has no Internet egress).
 *
 *   npx tsx scripts/holowish-fetch-models.mts <absolute-dir> [model-id ...]   (default: every model)
 */
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { HOLO_MODELS, verifiedModelPath, type ModelId } from "../src/modules/holowish/worker/models";

const [dir, ...ids] = process.argv.slice(2);
if (!dir || !path.isAbsolute(dir)) { console.error("usage: holowish-fetch-models <absolute-dir> [model-id ...]"); process.exit(2); }
const wanted = (ids.length ? ids : Object.keys(HOLO_MODELS)) as ModelId[];
await mkdir(dir, { recursive: true, mode: 0o755 });
let failed = 0;
for (const id of wanted) {
  const spec = HOLO_MODELS[id];
  if (!spec) { console.error(JSON.stringify({ id, error: "unknown model" })); failed++; continue; }
  if (await verifiedModelPath(dir, id).then(() => true, () => false)) { console.log(JSON.stringify({ id, status: "present" })); continue; }
  const tmp = path.join(dir, `.${spec.file}.part`);
  try {
    const res = await fetch(spec.url, { redirect: "follow" });
    if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
    const h = createHash("sha256");
    let n = 0;
    const tap = new Transform({ transform(c: Buffer, _e, cb) { n += c.length; if (n > spec.bytes) return cb(new Error("larger than pinned size")); h.update(c); cb(null, c); } });
    await pipeline(Readable.fromWeb(res.body as never), tap, createWriteStream(tmp, { mode: 0o644, flags: "w" }));
    const sum = h.digest("hex");
    if (n !== spec.bytes || sum !== spec.sha256) throw new Error(`integrity mismatch (bytes ${n}, sha256 ${sum})`);
    await rename(tmp, path.join(dir, spec.file));
    console.log(JSON.stringify({ id, status: "verified", bytes: n, sha256: sum }));
  } catch (e) {
    await rm(tmp, { force: true });
    console.error(JSON.stringify({ id, error: (e as Error).message }));
    failed++;
  }
}
process.exit(failed ? 1 : 0);
