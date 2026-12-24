/**
 * HW4-B4 model evaluation (local only; never run by the worker). Compares candidate person-segmentation / matting models on local test
 * clips against BiRefNet-lite as a high-quality pseudo-reference (no hand-labelled ground truth exists for these clips, so the scores are
 * agreement with a much larger model, not absolute accuracy).
 *
 *   npx tsx scripts/holowish-model-eval.mts <models-dir> <out.json> <clip.mp4> [...]
 *
 * Per clip: the first EVAL_SECONDS are decoded once (FFmpeg, file protocol only), every model sees the same frames. Metrics:
 *   mad / iou / edgeMad : agreement with the reference on every REF_EVERY-th frame (edgeMad: only the reference's boundary band: hair, edges)
 *   flickerRaw / flickerSmoothed : mean alpha change where the picture is static (lower = more stable), raw and after temporal smoothing
 *   coverage : mean fraction of frames' pixels with alpha > 0.5 (detects "no usable foreground")
 *   msPerFrame : inference only, 2 intra-op threads on this machine
 */
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import path from "node:path";
import * as ort from "onnxruntime-node";
import { boxMean, frameStats, luma, makeResampler, makeTemporalSmoother, staticFlicker, toAlpha, toModelInput, type Norm, type Post } from "../src/modules/holowish/worker/matte-core.mjs";
import { HOLO_MODELS, verifiedModelPath, type ModelId } from "../src/modules/holowish/worker/models";

const EVAL_SECONDS = Number(process.env.EVAL_SECONDS ?? 8);
const REF_EVERY = Number(process.env.REF_EVERY ?? 8);
const [modelsDir, outFile, ...clips] = process.argv.slice(2);
if (!modelsDir || !outFile || !clips.length) { console.error("usage: holowish-model-eval <models-dir> <out.json> <clip> ..."); process.exit(2); }

type Cand = { key: string; id: ModelId; w: (portrait: boolean) => [number, number]; norm: Norm; post: Post };
const CANDS: Cand[] = [
  { key: "modnet-512", id: "modnet", w: (p) => (p ? [288, 512] : [512, 288]), norm: "modnet", post: "clip" },
  { key: "modnet-384", id: "modnet", w: (p) => (p ? [224, 384] : [384, 224]), norm: "modnet", post: "clip" },
  { key: "modnet-q8-384", id: "modnet-q8", w: (p) => (p ? [224, 384] : [384, 224]), norm: "modnet", post: "clip" },
  { key: "mediapipe-selfie", id: "mediapipe-selfie", w: () => [256, 256], norm: "unit", post: "clip" },
  { key: "mediapipe-landscape", id: "mediapipe-selfie-landscape", w: () => [256, 144], norm: "unit", post: "clip" },
  { key: "pphumanseg", id: "pphumanseg", w: () => [192, 192], norm: "pphumanseg", post: "prob2" },
];
const REF = { id: "birefnet-lite-fp16" as ModelId, w: 1024, h: 1024, norm: "imagenet" as Norm, post: "sigmoid" as Post };

async function decode(file: string, w: number, h: number): Promise<Buffer[]> {
  const p = spawn("/opt/homebrew/bin/ffmpeg", ["-v", "error", "-nostdin", "-protocol_whitelist", "file", "-i", `file:${file}`, "-t", String(EVAL_SECONDS),
    "-vf", `scale=${w}:${h}:flags=area,format=rgb24`, "-f", "rawvideo", "pipe:1"], { stdio: ["ignore", "pipe", "inherit"] });
  const frames: Buffer[] = []; let carry = Buffer.alloc(0); const fb = w * h * 3;
  for await (const c of p.stdout) { carry = Buffer.concat([carry, c]); while (carry.length >= fb) { frames.push(Buffer.from(carry.subarray(0, fb))); carry = carry.subarray(fb); } }
  return frames;
}

async function session(id: ModelId) {
  return ort.InferenceSession.create(await verifiedModelPath(modelsDir, id), { intraOpNumThreads: 2, interOpNumThreads: 1, graphOptimizationLevel: "all", logSeverityLevel: 3 });
}

async function run(s: ort.InferenceSession, rgb: Float32Array, w: number, h: number, norm: Norm, post: Post) {
  const x = toModelInput(rgb, w, h, norm);
  const t0 = performance.now();
  const r = await s.run({ [s.inputNames[0]]: new ort.Tensor("float32", x, [1, 3, h, w]) });
  return { a: toAlpha(r[s.outputNames[0]].data as Float32Array, w, h, post), ms: performance.now() - t0 };
}

const results: Record<string, unknown>[] = [];
const sessions = new Map<ModelId, ort.InferenceSession>();
const sess = async (id: ModelId) => sessions.get(id) ?? sessions.set(id, await session(id)).get(id)!;
for (const clip of clips) {
  const probe = spawn("/opt/homebrew/bin/ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0", clip]);
  let dims = ""; for await (const c of probe.stdout) dims += c;
  const [sw, sh] = dims.trim().split(",").map(Number);
  const portrait = sh > sw;
  const [ew, eh] = portrait ? [288, 512] : [512, 288]; // common evaluation grid
  const [dw, dh] = portrait ? [576, 1024] : [1024, 576];
  const frames = await decode(clip, dw, dh);
  const n = ew * eh;
  const toEval = makeResampler(dw, dh, ew, eh);
  const evalRgb = frames.map((f) => toEval.run(f, 3));
  const evalY = evalRgb.map((f) => luma(f, n));
  // Reference on every REF_EVERY-th frame.
  const ref = new Map<number, Float32Array>();
  const toRef = makeResampler(dw, dh, REF.w, REF.h), refBack = makeResampler(REF.w, REF.h, ew, eh);
  const rs = await sess(REF.id);
  let refMs = 0;
  for (let i = 0; i < frames.length; i += REF_EVERY) {
    const r = await run(rs, toRef.run(frames[i], 3), REF.w, REF.h, REF.norm, REF.post);
    refMs += r.ms; ref.set(i, refBack.run(r.a, 1));
  }
  const row: Record<string, unknown> = { clip: path.basename(clip), frames: frames.length, portrait, refMsPerFrame: Math.round(refMs / ref.size) };
  for (const c of CANDS) {
    const [mw, mh] = c.w(portrait);
    const s = await sess(c.id);
    const toModel = makeResampler(ew, eh, mw, mh), back = makeResampler(mw, mh, ew, eh);
    const smooth = makeTemporalSmoother(n);
    let ms = 0, mad = 0, iou = 0, edgeMad = 0, edgeN = 0, cmp = 0, flRaw = 0, flSm = 0, cov = 0;
    let prevRaw: Float32Array | null = null, prevSm: Float32Array | null = null;
    for (let i = 0; i < frames.length; i++) {
      const r = await run(s, toModel.run(evalRgb[i], 3), mw, mh, c.norm, c.post);
      ms += r.ms;
      const a = back.run(r.a, 1), sm = smooth(a, evalY[i]);
      if (prevRaw) { flRaw += staticFlicker(prevRaw, a, evalY[i - 1], evalY[i], n); flSm += staticFlicker(prevSm!, sm, evalY[i - 1], evalY[i], n); }
      prevRaw = a; prevSm = sm;
      cov += frameStats(sm, n).coverage;
      const rf = ref.get(i);
      if (rf) {
        let ad = 0, inter = 0, uni = 0, ed = 0, en = 0;
        const blur = boxMean(rf, ew, eh, 3);
        for (let k = 0; k < n; k++) {
          const d = Math.abs(sm[k] - rf[k]); ad += d;
          const A = sm[k] > 0.5, B = rf[k] > 0.5; if (A && B) inter++; if (A || B) uni++;
          if (Math.abs(rf[k] - blur[k]) > 0.03 || (rf[k] > 0.05 && rf[k] < 0.95)) { ed += d; en++; }
        }
        mad += ad / n; iou += uni ? inter / uni : 1; edgeMad += en ? ed / en : 0; edgeN += en ? 1 : 0; cmp++;
      }
    }
    row[c.key] = {
      msPerFrame: +(ms / frames.length).toFixed(1), mad: +(mad / cmp).toFixed(4), iou: +(iou / cmp).toFixed(3), edgeMad: +(edgeMad / Math.max(1, edgeN)).toFixed(4),
      flickerRaw: +(flRaw / (frames.length - 1)).toFixed(5), flickerSmoothed: +(flSm / (frames.length - 1)).toFixed(5), coverage: +(cov / frames.length).toFixed(3),
    };
    console.error(JSON.stringify({ clip: row.clip, model: c.key, ...(row[c.key] as object) }));
  }
  results.push(row);
  writeFileSync(outFile, JSON.stringify({ evalSeconds: EVAL_SECONDS, refEvery: REF_EVERY, models: Object.fromEntries(Object.entries(HOLO_MODELS).map(([k, v]) => [k, { sha256: v.sha256, licence: v.licence }])), results }, null, 1));
}
