import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import type { HoloTier } from "../limits";
import { HOLO_MEDIA_POLICY, NORMALISE_LIMITS, type RejectionCode } from "./policy";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { colourFilters, dynamicRangeOf, toneMapCube, type DynamicRange } from "./hdr";
import { inputArgs, probeFile, ProbeRejected, targetSize, type ProbeFacts } from "./probe";
import { runTool, ToolError, type ToolConfig, type ToolLimits } from "./tools";

/** Worker-verified facts of the normalised intermediate (stored on the job; not publishable on its own). */
export type NormalisedFacts = {
  key: string;
  attemptId: string;
  sha256: string;
  byteSize: number;
  width: number;
  height: number;
  durationMs: number;
  fps: number;
  hasAudio: boolean;
  source: { container: string; videoCodec: string; audioCodec: string | null; width: number; height: number; rotation: number; durationMs: number; trimmed: boolean; dynamicRange?: DynamicRange };
  toolMs: { probe: number; normalise: number; verify: number };
  /** The job's attemptCount when normalisation finished: the render stage counts its own attempts from here (HW4-B4). */
  normalisedAtAttempt?: number;
};

export class NormaliseRejected extends Error {
  constructor(readonly code: RejectionCode) { super(code); }
}

/**
 * Decodes the validated source with an allow-listed demuxer and decoder set and re-encodes it into the one intermediate format the later
 * stages accept. This re-encode is also the metadata strip: global, stream and chapter metadata, subtitle/data/attachment streams, cover
 * art and display-rotation side data are all dropped (rotation is applied to the pixels), and the bitexact flags keep encoder version tags
 * out. -xerror makes any decoding error fatal (corrupt bitstreams are rejected, not concealed); -max_pixels refuses oversized frames that a
 * malicious stream announces only mid-stream; -t enforces the tier duration whatever the container claims.
 */
export function normaliseArgs(src: string, out: string, f: ProbeFacts, tier: HoloTier, lutPath: string | null = null) {
  const P = HOLO_MEDIA_POLICY;
  const size = targetSize(f.video!.displayWidth, f.video!.displayHeight);
  const maxSeconds = (P.maxDurationMs[tier] / 1000).toFixed(3);
  const args = [
    "-nostdin", "-hide_banner", "-v", "error", "-xerror", "-max_alloc", String(512 * 1024 * 1024),
    "-codec_whitelist", P.decoders, "-max_pixels", String(P.maxPixels),
    ...inputArgs(src),
    "-map", `0:${f.video!.index}`, ...(f.audio ? ["-map", `0:${f.audio.index}`] : []),
    "-t", maxSeconds,
    "-map_metadata", "-1", "-map_chapters", "-1", "-sn", "-dn",
    "-vf", `${colourFilters(dynamicRangeOf(f.video), size.width, size.height, lutPath)},setsar=1,fps=${P.output.fps},format=yuv420p,setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv`,
    "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709", "-color_range", "tv",
    "-c:v", "libx264", "-preset", P.output.preset, "-crf", String(P.output.crf), "-profile:v", "high", "-g", String(P.output.fps * 2),
    "-threads", "2", "-filter_threads", "1",
    ...(f.audio ? ["-c:a", "aac", "-b:a", P.output.audioBitrate, "-ac", "2", "-ar", "48000"] : ["-an"]),
    "-movflags", "+faststart", "-fflags", "+bitexact", "-flags:v", "+bitexact", "-flags:a", "+bitexact",
    "-fs", String(P.output.maxBytes), "-f", "mp4", "-y", `file:${out}`,
  ];
  return { args, size };
}

export async function sha256File(path: string): Promise<string> {
  const h = createHash("sha256");
  for await (const c of createReadStream(path)) h.update(c as Buffer);
  return h.digest("hex");
}

/**
 * Normalises `src` into `out` and verifies the result by probing it again. Throws NormaliseRejected for media the decoder refuses,
 * ToolError for timeouts / aborts / resource limits (the caller retries or fails the job), and Error("NORMALISE_VERIFY") if FFmpeg produced
 * something other than what was asked (never expected; treated as an internal failure).
 */
export async function normalise(
  cfg: ToolConfig,
  src: string,
  out: string,
  f: ProbeFacts,
  ctx: { tier: HoloTier; cwd: string; signal?: AbortSignal; limits?: ToolLimits },
): Promise<Omit<NormalisedFacts, "key" | "attemptId" | "toolMs" | "source"> & { normaliseMs: number; verifyMs: number }> {
  const range = dynamicRangeOf(f.video);
  let lutPath: string | null = null;
  if (range !== "sdr") { lutPath = path.join(ctx.cwd, `${range}-to-sdr.cube`); await writeFile(lutPath, toneMapCube(range), { mode: 0o600 }); }
  const { args, size } = normaliseArgs(src, out, f, ctx.tier, lutPath);
  let normaliseMs: number;
  try {
    normaliseMs = (await runTool(cfg, "ffmpeg", args, ctx.limits ?? NORMALISE_LIMITS, { cwd: ctx.cwd, signal: ctx.signal })).wallMs;
  } catch (e) {
    if (e instanceof ToolError && e.kind === "EXIT") throw new NormaliseRejected("MALFORMED_MEDIA");
    throw e;
  }
  const t0 = Date.now();
  let o: ProbeFacts;
  try { o = await probeFile(cfg, out, { cwd: ctx.cwd, signal: ctx.signal }); } catch (e) { if (e instanceof ProbeRejected) throw new Error("NORMALISE_VERIFY"); throw e; }
  const maxMs = HOLO_MEDIA_POLICY.maxDurationMs[ctx.tier];
  const ok = o.container === "mov" && o.video?.codec === "h264" && o.video.pixFmt === "yuv420p" && o.video.width === size.width
    && o.video.height === size.height && !o.rotated && (f.audio ? o.audio?.codec === "aac" : o.audio === null)
    && o.durationMs > 0 && o.durationMs <= maxMs + 100 && o.streamCount === (f.audio ? 2 : 1)
    && dynamicRangeOf(o.video) === "sdr" && o.video.colorPrimaries === "bt709" && o.video.colorTransfer === "bt709";
  if (!ok) throw new Error("NORMALISE_VERIFY");
  const byteSize = (await stat(out)).size;
  return {
    sha256: await sha256File(out),
    byteSize,
    width: size.width,
    height: size.height,
    durationMs: Math.min(o.durationMs, maxMs),
    fps: HOLO_MEDIA_POLICY.output.fps,
    hasAudio: !!f.audio,
    normaliseMs,
    verifyMs: Date.now() - t0,
  };
}
