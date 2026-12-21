// HoloWish matting child process (HW4-B4). Started ONLY by the worker through runTool (worker/tools.ts): empty environment, own process
// group (killed as a whole on timeout, cancellation or lost lease), private working directory, and in the container the prlimit kernel limits
// (address space, CPU seconds, file size, open files, no core dumps). The FFmpeg decoder/encoder it starts inherit all of that.
//
// Input : the verified, normalised intermediate (local file, file protocol only), decoded frame by frame at the output resolution.
// Output: a lossless FFV1 alpha video (gray8, same frame count and rate) and one JSON line of statistics on stdout.
// Memory: bounded by a few frames (stride + 1 at most); the clip is never held in memory.
//
// argv[2] is a JSON job description (see matte-child.d.mts / render.ts). No customer data is ever printed.
import { spawn } from "node:child_process";
import * as ort from "onnxruntime-node";
import { countBlobs, frameStats, makeGuidedUpsampler, makeTemporalSmoother, staticFlicker, toAlpha, toModelInput } from "./matte-core.mjs";

const job = JSON.parse(process.argv[2] ?? "{}");
const fail = (code) => { process.stderr.write(`matte: ${code}\n`); process.exit(3); };
for (const k of ["ffmpeg", "modelPath", "input", "output"]) if (typeof job[k] !== "string" || !job[k].startsWith("/")) fail(`bad ${k}`);
const { outW, outH, inW, inH, fps } = job;
for (const v of [outW, outH, inW, inH, fps]) if (!Number.isInteger(v) || v < 2 || v > 4096) fail("bad geometry");
const stride = Math.max(1, Math.min(3, job.stride | 0 || 1));
const maxFrames = job.maxFrames | 0 || 30 * 31;

const session = await ort.InferenceSession.create(job.modelPath, {
  intraOpNumThreads: Math.max(1, Math.min(8, job.threads | 0 || 2)), interOpNumThreads: 1, graphOptimizationLevel: "all",
  executionMode: "sequential", enableCpuMemArena: true, logSeverityLevel: 3,
});
const inputName = session.inputNames[0], outputName = session.outputNames[0];

// One decode, three synchronised raw streams (all scaling in FFmpeg): model input RGB (pipe 1), low-resolution guide luma (pipe 3) and
// output-resolution guide luma (pipe 4).
const decoder = spawn(job.ffmpeg, [
  "-v", "error", "-nostdin", "-protocol_whitelist", "file", "-format_whitelist", "mov", "-i", `file:${job.input}`,
  "-filter_complex", `[0:v:0]split=3[a][b][c];[a]scale=${inW}:${inH}:flags=area,format=rgb24[lo];[b]scale=${inW}:${inH}:flags=area,format=gray[gl];[c]scale=${outW}:${outH}:flags=area,format=gray[gh]`,
  "-map", "[lo]", "-f", "rawvideo", "pipe:1", "-map", "[gl]", "-f", "rawvideo", "pipe:3", "-map", "[gh]", "-f", "rawvideo", "pipe:4",
], { stdio: ["ignore", "pipe", "pipe", "pipe", "pipe"] });
const encoder = spawn(job.ffmpeg, [
  "-v", "error", "-nostdin", "-f", "rawvideo", "-pix_fmt", "gray", "-s", `${outW}x${outH}`, "-r", String(fps), "-i", "pipe:0",
  "-c:v", "ffv1", "-level", "3", "-g", "1", "-n", `file:${job.output}`,
], { stdio: ["pipe", "ignore", "pipe"] });
let toolErr = "";
for (const p of [decoder, encoder]) p.stderr.on("data", (c) => { if (toolErr.length < 4096) toolErr += c; });
const exited = (p) => new Promise((res) => p.on("close", (code, sig) => res({ code, sig })));
const decDone = exited(decoder), encDone = exited(encoder);

const nOut = outW * outH, nLow = inW * inH;
const guided = makeGuidedUpsampler(inW, inH, outW, outH, { radius: job.guidedRadius ?? 3, eps: job.guidedEps ?? 1e-3 });
const smooth = job.temporal === false ? (raw) => raw : makeTemporalSmoother(nLow);
const modelIn = new Float32Array(3 * nLow);

/** Exact-size frame reads from a pipe (pull-based, so FFmpeg is back-pressured and memory stays bounded). */
function reader(stream, size) {
  const it = stream[Symbol.asyncIterator]();
  let parts = [], have = 0;
  return async () => {
    while (have < size) {
      const { value, done } = await it.next();
      if (done) { if (have === 0) return null; throw new Error("partial frame"); }
      parts.push(value); have += value.length;
    }
    const all = parts.length === 1 ? parts[0] : Buffer.concat(parts, have);
    const frame = all.subarray(0, size), rest = all.subarray(size);
    parts = rest.length ? [rest] : []; have = rest.length;
    return frame;
  };
}
const readLo = reader(decoder.stdio[1], nLow * 3), readGl = reader(decoder.stdio[3], nLow), readGh = reader(decoder.stdio[4], nOut);

let frames = 0, inferences = 0, inferMs = 0, postMs = 0, flickerSum = 0, prevSm = null, prevY = null, blobMax = 0, blobSamples = 0, multiFrames = 0;
const coverage = [], meanAlpha = [];

async function infer(rgbLow) {
  const t0 = performance.now();
  toModelInput(rgbLow, inW, inH, job.norm ?? "modnet", modelIn);
  const r = await session.run({ [inputName]: new ort.Tensor("float32", modelIn, [1, 3, inH, inW]) });
  const a = toAlpha(r[outputName].data, inW, inH, job.post ?? "clip");
  inferMs += performance.now() - t0; inferences++;
  return a;
}

async function write(buf) {
  if (!encoder.stdin.write(buf)) await new Promise((res, rej) => { encoder.stdin.once("drain", res); encoder.stdin.once("error", rej); });
}

async function emit(f, raw) {
  const t0 = performance.now();
  const sm = smooth(raw, f.yLow);
  const out = guided(sm, f.yLow, f.yOut);
  const s = frameStats(sm, nLow);
  coverage.push(+s.coverage.toFixed(4)); meanAlpha.push(+s.meanAlpha.toFixed(4));
  if (prevSm) flickerSum += staticFlicker(prevSm, sm, prevY, f.yLow, nLow);
  prevSm = sm; prevY = f.yLow;
  if (frames % 15 === 0) { const b = countBlobs(sm, inW, inH); blobMax = Math.max(blobMax, b); blobSamples++; if (b > 1) multiFrames++; }
  postMs += performance.now() - t0;
  frames++;
  await write(Buffer.from(out.buffer, out.byteOffset, out.byteLength));
}

let pending = [], lastKey = null, idx = 0, partial = false;
try {
  for (;;) {
    const lo = await readLo(), gl = await readGl(), gh = await readGh();
    if (!lo || !gl || !gh) { partial = !!(lo || gl || gh); break; }
    {
      if (idx >= maxFrames) fail("too many frames");
      const rgbLow = Float32Array.from(lo), yLow = new Float32Array(nLow);
      for (let i = 0; i < nLow; i++) yLow[i] = gl[i] / 255;
      const f = { idx, rgbLow, yLow, yOut: Uint8Array.from(gh) };
      if (idx % stride === 0) {
        const raw = await infer(rgbLow);
        if (lastKey) {
          for (const p of pending) {
            const t = (p.idx - lastKey.idx) / (idx - lastKey.idx), m = new Float32Array(nLow);
            for (let i = 0; i < nLow; i++) m[i] = lastKey.raw[i] + t * (raw[i] - lastKey.raw[i]);
            await emit(p, m);
          }
        }
        pending = [];
        await emit(f, raw);
        lastKey = { idx, raw };
      } else {
        f.rgbLow = null; pending.push(f);
      }
      idx++;
    }
  }
  for (const p of pending) await emit(p, lastKey.raw); // tail after the last keyframe: hold the last matte
  encoder.stdin.end();
} catch {
  try { encoder.stdin.destroy(); } catch {}
  fail("pipeline");
}
const [d, e] = await Promise.all([decDone, encDone]);
if (d.code !== 0 || e.code !== 0 || partial) fail(d.code !== 0 ? "decode" : e.code !== 0 ? "encode" : "partial frame");
if (frames === 0) fail("no frames");
await session.release();
const usage = process.resourceUsage();
process.stdout.write(JSON.stringify({
  frames, inferences, stride, inW, inH, outW, outH,
  inferMs: Math.round(inferMs), postMs: Math.round(postMs),
  flicker: +(flickerSum / Math.max(1, frames - 1)).toFixed(5),
  coverage, meanAlpha, blobMax, multiPersonFraction: blobSamples ? +(multiFrames / blobSamples).toFixed(3) : 0,
  maxRssMB: Math.round(usage.maxRSS / 1024),
}) + "\n");
