import { HOLO_MEDIA_POLICY, PROBE_LIMITS, type RejectionCode } from "./policy";
import { runTool, ToolError, type ToolConfig, type ToolLimits } from "./tools";
import type { HoloTier } from "../limits";

/** What FFprobe found. Only these normalised facts leave this module; tags (names, locations, devices) are dropped here. */
export type ProbeFacts = {
  container: "mov" | "matroska";
  durationMs: number;
  streamCount: number;
  video: { index: number; codec: string; width: number; height: number; displayWidth: number; displayHeight: number; rotation: number; fps: number | null; pixFmt: string | null; colorTransfer: string | null; colorPrimaries: string | null; colorSpace: string | null } | null;
  audio: { index: number; codec: string; channels: number; sampleRate: number } | null;
  /** True when a display-rotation side data or rotate tag is present on the chosen video stream. */
  rotated: boolean;
  /** Present when the file carries any global or stream tags at all (used to prove normalisation strips them). */
  tagKeys: string[];
};

type RawStream = {
  index: number; codec_type?: string; codec_name?: string; width?: number; height?: number; pix_fmt?: string; avg_frame_rate?: string;
  r_frame_rate?: string; color_transfer?: string; color_primaries?: string; color_space?: string; channels?: number; sample_rate?: string; disposition?: { attached_pic?: number };
  tags?: Record<string, string>; side_data_list?: { side_data_type?: string; rotation?: number }[];
};
type RawProbe = { format?: { format_name?: string; duration?: string; nb_streams?: number; tags?: Record<string, string> }; streams?: RawStream[] };

/** Inputs are always opened as `file:` URLs with the protocol and demuxer allow-lists, so no name can select a protocol or a playlist. */
export const inputArgs = (file: string) => [
  "-protocol_whitelist", "file", "-format_whitelist", HOLO_MEDIA_POLICY.demuxers, "-max_streams", String(HOLO_MEDIA_POLICY.maxStreams * 2),
  "-i", `file:${file}`,
];

const rate = (r?: string): number | null => {
  const m = /^(\d+)\/(\d+)$/.exec(r ?? "");
  if (!m || Number(m[2]) === 0) return null;
  const v = Number(m[1]) / Number(m[2]);
  return v > 0 ? v : null;
};

export class ProbeRejected extends Error {
  constructor(readonly code: RejectionCode) { super(code); }
}

/** Runs FFprobe. A file FFprobe cannot open with the allow-lists (wrong format, playlist, external reference, garbage) is MALFORMED_MEDIA. */
export async function probeFile(cfg: ToolConfig, file: string, opts: { cwd: string; signal?: AbortSignal; limits?: ToolLimits }): Promise<ProbeFacts> {
  let raw: RawProbe;
  try {
    const r = await runTool(cfg, "ffprobe", [
      "-hide_banner", "-v", "error",
      "-protocol_whitelist", "file", "-format_whitelist", HOLO_MEDIA_POLICY.demuxers, "-max_streams", String(HOLO_MEDIA_POLICY.maxStreams * 2),
      "-print_format", "json=compact=1", "-show_format", "-show_streams",
      `file:${file}`,
    ], opts.limits ?? PROBE_LIMITS, opts);
    raw = JSON.parse(r.stdout.toString("utf8")) as RawProbe;
  } catch (e) {
    if (e instanceof ToolError && e.kind === "EXIT") throw new ProbeRejected("MALFORMED_MEDIA");
    if (e instanceof SyntaxError) throw new ProbeRejected("MALFORMED_MEDIA");
    throw e; // timeout, abort, resource limit: the caller decides (retry / fail)
  }
  const fmt = raw.format?.format_name ?? "";
  const container = fmt.split(",").includes("mov") ? "mov" : fmt.split(",").includes("matroska") ? "matroska" : null;
  if (!container) throw new ProbeRejected("MALFORMED_MEDIA");
  const streams = raw.streams ?? [];
  const v = streams.find((s) => s.codec_type === "video" && !s.disposition?.attached_pic);
  const a = streams.find((s) => s.codec_type === "audio");
  const sideRotation = v?.side_data_list?.find((d) => typeof d.rotation === "number")?.rotation;
  const tagRotation = v?.tags?.rotate !== undefined ? Number(v.tags.rotate) : undefined;
  const rotation = ((Math.round(sideRotation ?? tagRotation ?? 0) % 360) + 360) % 360;
  const swap = rotation === 90 || rotation === 270;
  const tagKeys = [...Object.keys(raw.format?.tags ?? {}), ...streams.flatMap((s) => Object.keys(s.tags ?? {}))];
  const seconds = Number(raw.format?.duration);
  return {
    container,
    durationMs: Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 1000) : 0,
    streamCount: raw.format?.nb_streams ?? streams.length,
    video: v && v.width && v.height && v.codec_name
      ? { index: v.index, codec: v.codec_name, width: v.width, height: v.height, displayWidth: swap ? v.height : v.width, displayHeight: swap ? v.width : v.height, rotation, fps: rate(v.avg_frame_rate) ?? rate(v.r_frame_rate), pixFmt: v.pix_fmt ?? null, colorTransfer: v.color_transfer ?? null, colorPrimaries: v.color_primaries ?? null, colorSpace: v.color_space ?? null }
      : null,
    audio: a && a.codec_name ? { index: a.index, codec: a.codec_name, channels: a.channels ?? 0, sampleRate: Number(a.sample_rate ?? 0) } : null,
    rotated: rotation !== 0 || sideRotation !== undefined || tagRotation !== undefined,
    tagKeys,
  };
}

/** Accept or reject a customer source, from probed facts only. */
export function validateSource(f: ProbeFacts, ctx: { tier: HoloTier; declaredContentType: string }): RejectionCode | null {
  const P = HOLO_MEDIA_POLICY;
  if (P.containerFamily[ctx.declaredContentType] !== f.container) return "CONTAINER_MISMATCH";
  if (f.streamCount > P.maxStreams) return "TOO_MANY_STREAMS";
  if (!f.video) return "NO_VIDEO_STREAM";
  if (!P.videoCodecs.includes(f.video.codec)) return "UNSUPPORTED_CODEC";
  if (f.audio && !P.audioCodecs.includes(f.audio.codec)) return "UNSUPPORTED_CODEC";
  const short = Math.min(f.video.displayWidth, f.video.displayHeight);
  const long = Math.max(f.video.displayWidth, f.video.displayHeight);
  if (short < P.minShortEdgePx) return "RESOLUTION_TOO_LOW";
  if (long > P.maxLongEdgePx || f.video.width * f.video.height > P.maxPixels) return "RESOLUTION_TOO_HIGH";
  if (f.video.fps !== null && f.video.fps > P.maxFps) return "FRAME_RATE_TOO_HIGH";
  if (!f.durationMs) return "MALFORMED_MEDIA";
  if (f.durationMs < P.minDurationMs) return "DURATION_TOO_SHORT";
  if (f.durationMs > P.maxDurationMs[ctx.tier] + P.durationToleranceMs) return "DURATION_TOO_LONG";
  return null;
}

/** Output frame size: keep the displayed aspect ratio, never upscale, long edge <= 1920 and short edge <= 1080, both even. */
export function targetSize(displayWidth: number, displayHeight: number): { width: number; height: number } {
  const { maxLongEdge, maxShortEdge } = HOLO_MEDIA_POLICY.output;
  const portrait = displayHeight >= displayWidth;
  const long = portrait ? displayHeight : displayWidth;
  const short = portrait ? displayWidth : displayHeight;
  const k = Math.min(1, maxLongEdge / long, maxShortEdge / short);
  const even = (n: number) => Math.max(2, 2 * Math.floor((n * k) / 2));
  return { width: even(displayWidth), height: even(displayHeight) };
}
