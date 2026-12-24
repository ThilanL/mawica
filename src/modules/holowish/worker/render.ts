import { open, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import { HOLO_MODELS, verifiedModelPath, type ModelId } from "./models";
import { sha256File, type NormalisedFacts } from "./normalise";
import { probeFile, type ProbeFacts } from "./probe";
import { runTool, ToolError, type ToolConfig, type ToolLimits } from "./tools";

/**
 * HW4-B4 render stage: AI person matting and hologram renditions. Runs only in the isolated worker, on the verified normalised intermediate
 * (H.264, SDR BT.709, constant 30 fps) produced by HW4-B3.
 *
 *  1. matte      sandboxed child (matte-child.mjs): FFmpeg decode -> self-hosted ONNX segmentation/matting (pinned, checksum-verified
 *                weights) -> motion-adaptive temporal smoothing -> guided-filter edge refinement at output resolution -> lossless FFV1 alpha.
 *  2. verdict    clips without enough usable foreground (no person, person too small or only briefly visible) are rejected, not rendered.
 *  3. render     one sandboxed FFmpeg pass: holo.mp4 and holo-light.mp4 (colour premultiplied by alpha, a 16 px black guard band, then the
 *                alpha plane, stacked vertically in one H.264 stream: format "mawica.holo.v1") and flat.mp4 (conventional video). Audio is
 *                the intermediate's AAC track (copied, never regenerated) and every video keeps the intermediate's exact frame count.
 *  4. poster     one frame of the premultiplied colour plane (person on black: no background leaves the worker in the poster), WebP.
 *  5. verify     every output is re-probed and checked against the spec (codec, profile family, dimensions, colour tags, frame count, duration,
 *                audio, faststart, size caps) and the alpha plane's measured brightness must agree with the matte statistics. Nothing is
 *                uploaded or recorded unless all four pass.
 * Pixels are never altered beyond scaling, colour conversion and alpha: no face or identity change, no generated frames or speech.
 */

export const RENDER_POLICY = Object.freeze({
  model: "modnet" as ModelId,
  /** Long edge of the model input (multiple of 32). 512 costs ~1.7x the inference time for a gain mostly on group shots (HW4-B4 report). */
  inferenceLongEdge: 384,
  /**
   * Inference stride: 1 = every frame. Measured at 2 vCPU / 4 GiB (HW4-B4 report): stride 1 renders a 15 s clip in 67-80 s but a 30 s clip in
   * 136-143 s, over the 120 s target; stride 2 (keyframe mattes interpolated, then guided by each real frame) renders a 30 s clip in 97-110 s.
   * So clips longer than strideLongAfterMs use strideLong and everything else keeps full-rate matting.
   */
  stride: 1,
  strideLong: 2,
  strideLongAfterMs: 16_000,
  threads: 2,
  holoBox: { long: 1280, short: 720 },
  lightBox: { long: 768, short: 432 },
  guardPx: 16,
  crf: { holo: 20, light: 27, flat: 23 },
  preset: "veryfast",
  audio: { lightBitrate: "64k" },
  maxBytes: { holo: 80 * 1024 * 1024, holoLight: 25 * 1024 * 1024, flat: 50 * 1024 * 1024, poster: 400 * 1024 },
  posterQuality: 80,
  /** Usable foreground: at least this fraction of frames must have >= minCoverage of the picture as person, and the median frame too. */
  foreground: { minCoverage: 0.02, minUsableFraction: 0.6 },
  /** Alpha-plane check: measured mean luma of the alpha plane vs 16 + 219 * mean(alpha) from the matte, in 8-bit luma steps. */
  alphaTolerance: 8,
  /**
   * flat.mp4 backdrop (HW4-B6, owner decision after the HW4-B5 evaluation): the segmented person over a Mawica midnight backdrop instead of
   * the original background, so the conventional fallback never shows where the video was recorded. Colours are the brand's midnight and
   * lavender (globals.css) with a faint gold floor light. Rendered ONCE per clip (a still, looped), with fixed grain against banding.
   * matteGamma > 1 slightly thins the matte only where it is faint (alpha^1.15: 0.98 stays 0.98, 0.1 becomes 0.07), which is where the
   * original background bleeds in at hair and edges; it never changes fully opaque or fully transparent pixels.
   */
  backdrop: { id: "mawica-midnight-v1", top: [20, 12, 32], bottom: [42, 27, 61], glow: [156, 126, 219], glowStrength: 0.3, floor: [244, 195, 113], floorStrength: 0.16, grain: 3, matteGamma: 1.15 },
});

export const MATTE_LIMITS: ToolLimits = Object.freeze({
  timeoutMs: 8 * 60_000, cpuSeconds: 30 * 60, addressSpaceBytes: 3 * 1024 * 1024 * 1024, maxFileBytes: 1024 * 1024 * 1024, maxOpenFiles: 256,
  maxStdoutBytes: 1024 * 1024, maxStderrBytes: 16 * 1024,
});
export const RENDER_LIMITS: ToolLimits = Object.freeze({
  timeoutMs: 6 * 60_000, cpuSeconds: 30 * 60, addressSpaceBytes: 3 * 1024 * 1024 * 1024, maxFileBytes: 200 * 1024 * 1024, maxOpenFiles: 256,
  maxStdoutBytes: 8 * 1024 * 1024, maxStderrBytes: 16 * 1024,
});

export type MatteStats = {
  frames: number; inferences: number; stride: number; inW: number; inH: number; outW: number; outH: number; inferMs: number; postMs: number;
  flicker: number; coverage: number[]; meanAlpha: number[]; blobMax: number; multiPersonFraction: number; maxRssMB: number;
};
export type Plane = { width: number; height: number };
export type RenditionVideo = {
  key: string; bytes: number; sha256: string; width: number; height: number; fps: number; durationMs: number; frames: number; hasAudio: boolean;
  codec: "h264"; layout: "stacked-colour-alpha" | "flat"; plane?: Plane & { guardPx: number; premultiplied: true; alphaRange: "limited" };
  /** flat.mp4 only (HW4-B6): the person is composited over the branded backdrop; the original background is never in this file. */
  background?: "branded"; backdrop?: string;
};
export type RenditionImage = { key: string; bytes: number; sha256: string; width: number; height: number; contentType: "image/webp" };
export type Renditions = {
  format: "mawica.holo.v1";
  holo: RenditionVideo; holoLight: RenditionVideo; flat: RenditionVideo; poster: RenditionImage;
  matte: { model: ModelId; modelSha256: string; input: Plane; stride: number; flicker: number; medianCoverage: number; multiPersonFraction: number };
};

export class RenderRejected extends Error {
  constructor(readonly code: "NO_USABLE_FOREGROUND") { super(code); }
}
/** The render produced something other than the spec (never expected): an internal failure, retried. */
export class RenderVerifyFailed extends Error {
  constructor(readonly what: string) { super(`RENDER_VERIFY: ${what}`); }
}

const even = (n: number) => Math.max(2, 2 * Math.floor(n / 2));
/** Fits w x h inside a long x short box (orientation-aware), never upscaling, keeping the aspect ratio, even dimensions. */
export function fitPlane(w: number, h: number, box: { long: number; short: number }): Plane {
  const portrait = h >= w;
  const k = Math.min(1, box.long / (portrait ? h : w), box.short / (portrait ? w : h));
  return { width: even(w * k), height: even(h * k) };
}
/** Model input size: long edge as configured, short edge rounded to a multiple of 32 (MODNet's requirement), aspect kept. */
/** The inference stride for a clip of this verified duration (RENDER_POLICY.stride / strideLong). */
export function renderStride(durationMs: number): number {
  return durationMs > RENDER_POLICY.strideLongAfterMs ? RENDER_POLICY.strideLong : RENDER_POLICY.stride;
}

export function inferenceSize(w: number, h: number, longEdge: number = RENDER_POLICY.inferenceLongEdge): Plane {
  const portrait = h >= w;
  const short = Math.max(64, Math.round(((portrait ? w / h : h / w) * longEdge) / 32) * 32);
  return portrait ? { width: short, height: longEdge } : { width: longEdge, height: short };
}

export function foregroundVerdict(s: Pick<MatteStats, "coverage" | "frames">): { ok: boolean; usableFraction: number; medianCoverage: number } {
  const F = RENDER_POLICY.foreground;
  const sorted = [...s.coverage].sort((a, b) => a - b);
  const medianCoverage = sorted.length ? sorted[sorted.length >> 1] : 0;
  const usableFraction = s.frames ? s.coverage.filter((c) => c >= F.minCoverage).length / s.frames : 0;
  return { ok: s.frames > 0 && usableFraction >= F.minUsableFraction && medianCoverage >= F.minCoverage, usableFraction, medianCoverage };
}

const MATTE_CHILD = fileURLToPath(new URL("./matte-child.mjs", import.meta.url));

export async function runMatte(cfg: ToolConfig, o: {
  src: string; out: string; facts: Pick<NormalisedFacts, "width" | "height" | "fps">; modelsDir: string; cwd: string; signal?: AbortSignal; limits?: ToolLimits;
  model?: ModelId; longEdge?: number; stride?: number; threads?: number;
}): Promise<{ stats: MatteStats; wallMs: number; plane: Plane; input: Plane; modelSha256: string }> {
  const id = o.model ?? RENDER_POLICY.model;
  const spec = HOLO_MODELS[id];
  const modelPath = await verifiedModelPath(o.modelsDir, id); // refuses a missing or altered weight file
  const plane = fitPlane(o.facts.width, o.facts.height, RENDER_POLICY.holoBox);
  const input = id.startsWith("modnet") ? inferenceSize(plane.width, plane.height, o.longEdge) : { width: spec.input.width, height: spec.input.height };
  const job = {
    ffmpeg: cfg.ffmpeg, modelPath, input: o.src, output: o.out, outW: plane.width, outH: plane.height, inW: input.width, inH: input.height,
    fps: o.facts.fps, stride: o.stride ?? RENDER_POLICY.stride, threads: o.threads ?? RENDER_POLICY.threads, norm: spec.input.norm,
    post: id === "pphumanseg" ? "prob2" : id.startsWith("birefnet") ? "sigmoid" : "clip", maxFrames: 31 * 30,
  };
  const r = await runTool(cfg, "node", [MATTE_CHILD, JSON.stringify(job)], o.limits ?? MATTE_LIMITS, { cwd: o.cwd, signal: o.signal });
  let stats: MatteStats;
  try { stats = JSON.parse(r.stdout.toString("utf8").trim().split("\n").pop() ?? "") as MatteStats; } catch { throw new RenderVerifyFailed("matte stats"); }
  if (!Number.isInteger(stats.frames) || stats.coverage?.length !== stats.frames || stats.outW !== plane.width || stats.outH !== plane.height) throw new RenderVerifyFailed("matte stats");
  return { stats, wallMs: r.wallMs, plane, input, modelSha256: spec.sha256 };
}

const TAGS = "setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv";

/**
 * The branded backdrop as a filtergraph source: one frame evaluated with geq (vertical midnight gradient, a soft lavender glow behind the
 * person, a faint gold floor light), fixed grain, then looped for the whole clip. Planar RGB, full range.
 */
export function backdropSource(w: number, h: number): string {
  const B = RENDER_POLICY.backdrop;
  const glow = `${B.glowStrength}*pow(max(0\,1-hypot((X-W/2)/(0.62*W)\,(Y-0.5*H)/(0.55*H)))\,2)`;
  const floor = `${B.floorStrength}*pow(max(0\,1-hypot((X-W/2)/(0.7*W)\,(Y-H)/(0.2*H)))\,2)`;
  const ch = (i: number) => {
    const base = `(${B.top[i]}+(${B.bottom[i] - B.top[i]})*Y/H)`;
    return `clip(${base}+(${B.glow[i]}-${base})*${glow}+(${B.floor[i]}-${base})*${floor}\,0\,255)`;
  };
  return `color=c=black:s=${w}x${h}:r=30,format=gbrp,geq=r='${ch(0)}':g='${ch(1)}':b='${ch(2)}',noise=alls=${B.grain},trim=end_frame=1,loop=loop=-1:size=1:start=0`;
}

/** The single FFmpeg invocation that writes holo.mp4, holo-light.mp4 and flat.mp4. Inputs: the intermediate (0) and the FFV1 alpha (1). */
export function renderArgs(src: string, alpha: string, dir: string, plane: Plane, light: Plane, hasAudio: boolean, frames: number): string[] {
  const g = RENDER_POLICY.guardPx, P = RENDER_POLICY;
  const colourIn = (w: number, h: number) => `scale=${w}:${h}:flags=lanczos:in_color_matrix=bt709:in_range=tv,format=rgb24`;
  const premul = (w: number, h: number) => `alphamerge=shortest=1,premultiply=inplace=1,scale=out_color_matrix=bt709:out_range=tv,format=yuv420p,pad=${w}:${h + g}:0:0:black`;
  const alphaPlane = "scale=in_range=full:out_range=tv,format=yuv420p";
  const fc = [
    "[0:v]split=3[v0][v1][v2]",
    "[1:v]format=gray,split=3[ah][al0][af0]",
    "[ah]split=2[ahm][ahp]",
    `[v0]${colourIn(plane.width, plane.height)}[vh]`,
    `[vh][ahm]${premul(plane.width, plane.height)}[ch]`,
    `[ahp]${alphaPlane}[ph]`,
    `[ch][ph]vstack=inputs=2:shortest=1,${TAGS}[holo]`,
    `[al0]scale=${light.width}:${light.height}:flags=area,split=2[alm][alp]`,
    `[v1]${colourIn(light.width, light.height)}[vl]`,
    `[vl][alm]${premul(light.width, light.height)}[cl]`,
    `[alp]${alphaPlane}[pl]`,
    `[cl][pl]vstack=inputs=2:shortest=1,${TAGS}[light]`,
    // flat.mp4: straight-alpha composite of the original colour over the branded backdrop (single generation, nothing premultiplied twice).
    `[v2]scale=${plane.width}:${plane.height}:flags=lanczos:in_color_matrix=bt709:in_range=tv,format=gbrp[fc]`,
    `[af0]lut=c0='pow(val/255,${P.backdrop.matteGamma})*255'[af]`,
    `[fc][af]alphamerge[fg]`,
    `${backdropSource(plane.width, plane.height)}[bg]`,
    `[bg][fg]overlay=format=gbrp:shortest=1:eof_action=endall,scale=in_range=pc:out_range=tv:out_color_matrix=bt709,format=yuv420p,${TAGS}[flat]`,
  ].join(";");
  const common = ["-frames:v", String(frames), "-pix_fmt", "yuv420p", "-preset", P.preset, "-g", "60", "-keyint_min", "60", "-sc_threshold", "0", "-threads", "2",
    "-map_metadata", "-1", "-map_chapters", "-1", "-movflags", "+faststart", "-fflags", "+bitexact", "-flags:v", "+bitexact", "-flags:a", "+bitexact",
    "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709", "-color_range", "tv"];
  const audio = (copy: boolean) => (hasAudio ? ["-map", "0:a:0", ...(copy ? ["-c:a", "copy"] : ["-c:a", "aac", "-b:a", P.audio.lightBitrate, "-ac", "2", "-ar", "48000"])] : ["-an"]);
  return [
    "-nostdin", "-hide_banner", "-v", "error", "-xerror",
    "-protocol_whitelist", "file", "-format_whitelist", "mov", "-i", `file:${src}`,
    "-protocol_whitelist", "file", "-format_whitelist", "matroska", "-i", `file:${alpha}`,
    "-filter_complex", fc, "-filter_threads", "2",
    "-map", "[holo]", ...audio(true), "-c:v", "libx264", "-profile:v", "high", "-level:v", "4.1", "-crf", String(P.crf.holo), ...common,
    "-fs", String(P.maxBytes.holo), "-f", "mp4", "-y", `file:${path.join(dir, "holo.mp4")}`,
    "-map", "[light]", ...audio(false), "-c:v", "libx264", "-profile:v", "main", "-level:v", "3.1", "-crf", String(P.crf.light), ...common,
    "-fs", String(P.maxBytes.holoLight), "-f", "mp4", "-y", `file:${path.join(dir, "holo-light.mp4")}`,
    "-map", "[flat]", ...audio(true), "-c:v", "libx264", "-profile:v", "high", "-level:v", "4.0", "-crf", String(P.crf.flat), ...common,
    "-fs", String(P.maxBytes.flat), "-f", "mp4", "-y", `file:${path.join(dir, "flat.mp4")}`,
  ];
}

/** Video packet count of the first video stream (= frames for our CFR H.264/FFV1 outputs). */
export async function countFrames(cfg: ToolConfig, file: string, cwd: string, signal?: AbortSignal, demuxer = "mov"): Promise<number> {
  const r = await runTool(cfg, "ffprobe", ["-v", "error", "-protocol_whitelist", "file", "-format_whitelist", demuxer, "-select_streams", "v:0", "-count_packets",
    "-show_entries", "stream=nb_read_packets", "-of", "csv=p=0", `file:${file}`], RENDER_LIMITS, { cwd, signal });
  const n = Number(r.stdout.toString().trim());
  if (!Number.isInteger(n)) throw new RenderVerifyFailed("frame count");
  return n;
}

/** True when the top-level 'moov' box precedes 'mdat' (progressive playback without range requests to the end). */
export async function isFaststart(file: string): Promise<boolean> {
  const fh = await open(file, "r");
  try {
    const size = (await fh.stat()).size;
    let pos = 0;
    const b = Buffer.alloc(16);
    for (let i = 0; i < 64 && pos + 8 <= size; i++) {
      await fh.read(b, 0, 16, pos);
      let len = b.readUInt32BE(0);
      const type = b.toString("latin1", 4, 8);
      if (type === "moov") return true;
      if (type === "mdat") return false;
      if (len === 1) len = Number(b.readBigUInt64BE(8));
      if (len < 8) return false;
      pos += len;
    }
    return false;
  } finally {
    await fh.close();
  }
}

/** Mean Y/U/V of a crop region over every 10th frame (signalstats). */
export async function planeStats(cfg: ToolConfig, file: string, crop: { w: number; h: number; x: number; y: number }, cwd: string, signal?: AbortSignal) {
  const r = await runTool(cfg, "ffmpeg", ["-nostdin", "-hide_banner", "-v", "error", "-protocol_whitelist", "file", "-format_whitelist", "mov", "-i", `file:${file}`,
    "-an", "-vf", `crop=${crop.w}:${crop.h}:${crop.x}:${crop.y},select='not(mod(n\\,10))',signalstats,metadata=print:file=-`, "-f", "null", "-"],
    RENDER_LIMITS, { cwd, signal });
  const vals = { Y: [] as number[], U: [] as number[], V: [] as number[] };
  for (const m of r.stdout.toString().matchAll(/lavfi\.signalstats\.(Y|U|V)AVG=([\d.]+)/g)) vals[m[1] as "Y" | "U" | "V"].push(Number(m[2]));
  const mean = (a: number[]) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : NaN);
  return { y: mean(vals.Y), u: mean(vals.U), v: mean(vals.V), samples: vals.Y.length };
}

async function verifyVideo(cfg: ToolConfig, file: string, exp: { width: number; height: number; frames: number; durationMs: number; hasAudio: boolean; maxBytes: number }, cwd: string, signal?: AbortSignal) {
  const bytes = (await stat(file)).size;
  if (bytes <= 0 || bytes > exp.maxBytes) throw new RenderVerifyFailed(`${path.basename(file)} size`);
  let p: ProbeFacts;
  try { p = await probeFile(cfg, file, { cwd, signal }); } catch (e) { if (e instanceof ToolError && e.kind !== "EXIT") throw e; throw new RenderVerifyFailed(`${path.basename(file)} probe`); }
  const v = p.video;
  const ok = p.container === "mov" && v?.codec === "h264" && v.pixFmt === "yuv420p" && v.width === exp.width && v.height === exp.height && !p.rotated
    && v.colorPrimaries === "bt709" && v.colorTransfer === "bt709" && v.colorSpace === "bt709" && v.fps !== null && Math.abs(v.fps - 30) < 0.01
    && (exp.hasAudio ? p.audio?.codec === "aac" && p.streamCount === 2 : p.audio === null && p.streamCount === 1)
    && Math.abs(p.durationMs - exp.durationMs) <= 120 && p.tagKeys.every((k) => /^(major_brand|minor_version|compatible_brands|handler_name|vendor_id|language|encoder)$/.test(k));
  if (!ok) throw new RenderVerifyFailed(`${path.basename(file)} spec`);
  if ((await countFrames(cfg, file, cwd, signal)) !== exp.frames) throw new RenderVerifyFailed(`${path.basename(file)} frame count`);
  if (!(await isFaststart(file))) throw new RenderVerifyFailed(`${path.basename(file)} faststart`);
  return { bytes, durationMs: p.durationMs };
}

/** The alpha plane must carry the matte: its mean luma has to match the matte statistics, chroma neutral, guard band black. */
async function verifyStacked(cfg: ToolConfig, file: string, plane: Plane, expectedMeanAlpha: number, cwd: string, signal?: AbortSignal) {
  const g = RENDER_POLICY.guardPx;
  const a = await planeStats(cfg, file, { w: plane.width, h: plane.height, x: 0, y: plane.height + g }, cwd, signal);
  const guard = await planeStats(cfg, file, { w: plane.width, h: g - 4, x: 0, y: plane.height + 2 }, cwd, signal);
  const want = 16 + 219 * expectedMeanAlpha;
  if (!(a.samples > 0 && Math.abs(a.y - want) <= RENDER_POLICY.alphaTolerance && Math.abs(a.u - 128) <= 3 && Math.abs(a.v - 128) <= 3))
    throw new RenderVerifyFailed(`${path.basename(file)} alpha plane`);
  if (!(guard.samples > 0 && guard.y <= 20)) throw new RenderVerifyFailed(`${path.basename(file)} guard band`);
  return { alphaLuma: +a.y.toFixed(2), expectedLuma: +want.toFixed(2) };
}

export type RenderOutput = {
  files: { holo: string; holoLight: string; flat: string; poster: string };
  plane: Plane; light: Plane; stats: MatteStats; verdict: ReturnType<typeof foregroundVerdict>;
  details: Omit<Renditions, "holo" | "holoLight" | "flat" | "poster"> & {
    videos: Record<"holo" | "holoLight" | "flat", Omit<RenditionVideo, "key">>; poster: Omit<RenditionImage, "key">;
  };
  timings: { matteMs: number; inferMs: number; renderMs: number; posterMs: number; verifyMs: number };
};

/**
 * Runs matte -> verdict -> render -> poster -> verify for one attempt, entirely inside the attempt's private directory. Throws
 * RenderRejected (no usable foreground), RenderVerifyFailed (internal), ToolError (timeouts, limits, aborts) or ModelIntegrityError.
 */
export async function renderHolo(cfg: ToolConfig, o: {
  src: string; facts: Pick<NormalisedFacts, "width" | "height" | "fps" | "durationMs" | "hasAudio">; modelsDir: string; cwd: string; signal?: AbortSignal;
  limits?: { matte?: ToolLimits; render?: ToolLimits };
  /** Benchmark / evaluation overrides only; the worker always uses RENDER_POLICY. */
  matte?: { stride?: number; longEdge?: number };
}): Promise<RenderOutput> {
  const alpha = path.join(o.cwd, "alpha.mkv");
  const m = await runMatte(cfg, { src: o.src, out: alpha, facts: o.facts, modelsDir: o.modelsDir, cwd: o.cwd, signal: o.signal, limits: o.limits?.matte, stride: o.matte?.stride ?? renderStride(o.facts.durationMs), longEdge: o.matte?.longEdge });
  const verdict = foregroundVerdict(m.stats);
  if (!verdict.ok) throw new RenderRejected("NO_USABLE_FOREGROUND");
  const srcFrames = await countFrames(cfg, o.src, o.cwd, o.signal);
  const alphaFrames = await countFrames(cfg, alpha, o.cwd, o.signal, "matroska");
  if (srcFrames !== m.stats.frames || alphaFrames !== m.stats.frames) throw new RenderVerifyFailed("frame sync");
  const plane = m.plane, light = fitPlane(plane.width, plane.height, RENDER_POLICY.lightBox);
  const r = await runTool(cfg, "ffmpeg", renderArgs(o.src, alpha, o.cwd, plane, light, o.facts.hasAudio, srcFrames), o.limits?.render ?? RENDER_LIMITS, { cwd: o.cwd, signal: o.signal });
  const files = { holo: path.join(o.cwd, "holo.mp4"), holoLight: path.join(o.cwd, "holo-light.mp4"), flat: path.join(o.cwd, "flat.mp4"), poster: path.join(o.cwd, "poster.webp") };

  // Poster: the most-visible frame away from the very start/end, colour plane only (person on black).
  const t0p = Date.now();
  const n = m.stats.frames, lo = Math.floor(n * 0.1), hi = Math.max(lo + 1, Math.ceil(n * 0.9));
  let best = lo;
  for (let i = lo; i < hi; i++) if (m.stats.coverage[i] > m.stats.coverage[best]) best = i;
  const raw = await runTool(cfg, "ffmpeg", ["-nostdin", "-hide_banner", "-v", "error", "-protocol_whitelist", "file", "-format_whitelist", "mov",
    "-i", `file:${files.holo}`, "-an", "-vf", `select='eq(n\\,${best})',crop=${plane.width}:${plane.height}:0:0,format=rgb24`, "-frames:v", "1",
    "-f", "rawvideo", "pipe:1"], RENDER_LIMITS, { cwd: o.cwd, signal: o.signal });
  if (raw.stdout.length !== plane.width * plane.height * 3) throw new RenderVerifyFailed("poster frame");
  // sharp only encodes raw pixels we decoded ourselves: no customer container is parsed outside the FFmpeg sandbox.
  await sharp(raw.stdout, { raw: { width: plane.width, height: plane.height, channels: 3 } }).webp({ quality: RENDER_POLICY.posterQuality, effort: 4 }).toFile(files.poster);
  const posterMs = Date.now() - t0p;

  const t0v = Date.now();
  const meanAlpha = m.stats.meanAlpha.filter((_, i) => i % 10 === 0);
  const expectedAlpha = meanAlpha.reduce((a, b) => a + b, 0) / meanAlpha.length;
  const exp = { frames: n, durationMs: o.facts.durationMs, hasAudio: o.facts.hasAudio };
  const P = RENDER_POLICY;
  const holoV = await verifyVideo(cfg, files.holo, { ...exp, width: plane.width, height: plane.height * 2 + P.guardPx, maxBytes: P.maxBytes.holo }, o.cwd, o.signal);
  const lightV = await verifyVideo(cfg, files.holoLight, { ...exp, width: light.width, height: light.height * 2 + P.guardPx, maxBytes: P.maxBytes.holoLight }, o.cwd, o.signal);
  const flatV = await verifyVideo(cfg, files.flat, { ...exp, width: plane.width, height: plane.height, maxBytes: P.maxBytes.flat }, o.cwd, o.signal);
  await verifyStacked(cfg, files.holo, plane, expectedAlpha, o.cwd, o.signal);
  await verifyStacked(cfg, files.holoLight, light, expectedAlpha, o.cwd, o.signal);
  const pm = await sharp(files.poster).metadata();
  const posterBytes = (await stat(files.poster)).size;
  if (pm.format !== "webp" || pm.width !== plane.width || pm.height !== plane.height || posterBytes > P.maxBytes.poster) throw new RenderVerifyFailed("poster");
  const verifyMs = Date.now() - t0v;

  const vid = (f: string, v: { bytes: number; durationMs: number }, w: number, h: number, layout: RenditionVideo["layout"], p?: Plane) => sha256File(f).then((sha256) => ({
    bytes: v.bytes, sha256, width: w, height: h, fps: 30, durationMs: v.durationMs, frames: n, hasAudio: o.facts.hasAudio, codec: "h264" as const, layout,
    ...(p ? { plane: { ...p, guardPx: P.guardPx, premultiplied: true as const, alphaRange: "limited" as const } } : {}),
  }));
  const sorted = [...m.stats.coverage].sort((a, b) => a - b);
  return {
    files, plane, light, stats: m.stats, verdict,
    details: {
      format: "mawica.holo.v1",
      matte: { model: RENDER_POLICY.model, modelSha256: m.modelSha256, input: m.input, stride: m.stats.stride, flicker: m.stats.flicker, medianCoverage: sorted[sorted.length >> 1], multiPersonFraction: m.stats.multiPersonFraction },
      videos: {
        holo: await vid(files.holo, holoV, plane.width, plane.height * 2 + P.guardPx, "stacked-colour-alpha", plane),
        holoLight: await vid(files.holoLight, lightV, light.width, light.height * 2 + P.guardPx, "stacked-colour-alpha", light),
        flat: { ...(await vid(files.flat, flatV, plane.width, plane.height, "flat")), background: "branded" as const, backdrop: P.backdrop.id },
      },
      poster: { bytes: posterBytes, sha256: await sha256File(files.poster), width: plane.width, height: plane.height, contentType: "image/webp" },
    },
    timings: { matteMs: m.wallMs, inferMs: m.stats.inferMs, renderMs: r.wallMs, posterMs, verifyMs },
  };
}
