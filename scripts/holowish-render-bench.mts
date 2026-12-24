// HoloWish HW4-B4 benchmark: the full media pipeline (probe -> normalise -> AI matte -> renditions -> verification) on one clip, as the
// worker runs it, with no database or storage. Meant to run INSIDE the worker image under the production job's resource limits:
//
//   docker run --rm --cpus 2 --memory 4g --memory-swap 4g --network none --read-only -v <clips>:/bench:ro -v <work volume>:/work \
//     -v $PWD/scripts/holowish-render-bench.mts:/app/scripts/holowish-render-bench.mts:ro mawica-holowish-worker \
//     node_modules/.bin/tsx --conditions=react-server scripts/holowish-render-bench.mts /bench/clip.mp4 /work PREMIUM
//
// Prints one JSON line: stage timings, inference time, the matting child's peak RSS, the container's cgroup peak memory (cgroup v2), CPU
// seconds and output sizes. Development tool: never part of the processing path.
import { mkdtemp, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { configuredTools } from "../src/modules/holowish/worker/tools";
import { probeFile } from "../src/modules/holowish/worker/probe";
import { normalise } from "../src/modules/holowish/worker/normalise";
import { renderHolo } from "../src/modules/holowish/worker/render";

const [clip, workRoot, tierArg] = process.argv.slice(2);
if (!clip || !workRoot || !path.isAbsolute(clip) || !path.isAbsolute(workRoot)) { console.error("usage: holowish-render-bench.mts <abs clip> <abs work dir> [STANDARD|PREMIUM]"); process.exit(2); }
const tier = (tierArg ?? "PREMIUM") as "STANDARD" | "PREMIUM";
const models = process.env.MAWICA_HOLOWISH_MODELS;
if (!models) { console.error("MAWICA_HOLOWISH_MODELS is not set"); process.exit(2); }
const cfg = configuredTools();
const cg = async (f: string) => readFile(`/sys/fs/cgroup/${f}`, "utf8").then((s) => s.trim(), () => null);
const cpuSeconds = async () => { const s = await cg("cpu.stat"); const m = s?.match(/usage_usec (\d+)/); return m ? Number(m[1]) / 1e6 : null; };

const dir = await mkdtemp(path.join(workRoot, "bench-"));
try {
  const cpu0 = await cpuSeconds();
  const t0 = Date.now();
  const p = await probeFile(cfg, clip, { cwd: dir });
  const t1 = Date.now();
  const n = await normalise(cfg, clip, path.join(dir, "normalised.mp4"), p, { tier, cwd: dir });
  const t2 = Date.now();
  const r = await renderHolo(cfg, { src: path.join(dir, "normalised.mp4"), facts: { width: n.width, height: n.height, fps: 30, durationMs: n.durationMs, hasAudio: n.hasAudio }, modelsDir: models, cwd: dir,
    matte: { stride: process.env.BENCH_STRIDE ? Number(process.env.BENCH_STRIDE) : undefined, longEdge: process.env.BENCH_LONG_EDGE ? Number(process.env.BENCH_LONG_EDGE) : undefined } });
  const t3 = Date.now();
  const cpu1 = await cpuSeconds();
  const peak = await cg("memory.peak");
  console.log(JSON.stringify({
    clip: path.basename(clip), tier, sandbox: cfg.sandbox, cpusLimit: await cg("cpu.max"), memoryLimit: await cg("memory.max"),
    source: { w: p.video?.width, h: p.video?.height, codec: p.video?.codec, durationMs: p.durationMs }, frames: r.stats.frames, durationMs: n.durationMs,
    ms: { probe: t1 - t0, normalise: t2 - t1, render: t3 - t2, total: t3 - t0, ...r.timings },
    inferMsPerFrame: +(r.stats.inferMs / Math.max(1, r.stats.inferences)).toFixed(1), postMsPerFrame: +(r.stats.postMs / Math.max(1, r.stats.frames)).toFixed(1),
    matteChildPeakRssMB: r.stats.maxRssMB, containerPeakMemMB: peak ? Math.round(Number(peak) / 1048576) : null,
    cpuSeconds: cpu0 !== null && cpu1 !== null ? +(cpu1 - cpu0).toFixed(1) : null,
    sizesMB: Object.fromEntries([...Object.entries(r.details.videos).map(([k, v]) => [k, +(v.bytes / 1048576).toFixed(2)]), ["poster", +(r.details.poster.bytes / 1048576).toFixed(3)]]),
    verdict: r.verdict, stride: r.stats.stride, input: r.details.matte.input, flicker: r.stats.flicker,
  }));
} finally {
  await rm(dir, { recursive: true, force: true });
}
