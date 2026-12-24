import { HOLO_LIMITS } from "../limits";
import type { ToolLimits } from "./tools";

/**
 * HoloWish media acceptance and normalisation policy (HW4-B3). Everything here is decided from what FFprobe/FFmpeg actually find in the
 * file, never from what the client declared (the declared type only has to agree with the detected container family).
 */
export const HOLO_MEDIA_POLICY = Object.freeze({
  /** FFmpeg demuxer allow-list (names as av_match_list matches them): ISO-BMFF (MP4, MOV) and Matroska (WebM). Nothing else is opened. */
  demuxers: "mov,matroska",
  containerFamily: { "video/mp4": "mov", "video/quicktime": "mov", "video/webm": "matroska" } as Record<string, "mov" | "matroska">,
  videoCodecs: ["h264", "hevc", "vp8", "vp9", "av1"] as readonly string[],
  audioCodecs: ["aac", "opus", "vorbis", "mp3"] as readonly string[],
  /** Decoder allow-list handed to FFmpeg (-codec_whitelist), so only these decoders can ever run on customer bytes. */
  decoders: "h264,hevc,vp8,vp9,libvpx,libvpx-vp9,av1,libdav1d,libaom-av1,aac,aac_fixed,opus,libopus,vorbis,libvorbis,mp3,mp3float",
  maxStreams: 8,
  minShortEdgePx: HOLO_LIMITS.minShortEdgePx,
  maxLongEdgePx: 4096,
  maxPixels: 4096 * 2304,
  maxFps: 120,
  minDurationMs: 1000,
  /** A clip up to this much longer than the tier limit is trimmed to the limit; anything longer is rejected. */
  durationToleranceMs: 500,
  maxDurationMs: HOLO_LIMITS.maxDurationMs,
  /** Normalised intermediate: H.264 High, yuv420p, constant 30 fps, long edge <= 1920, short edge <= 1080, AAC-LC 48 kHz stereo. */
  output: { maxLongEdge: 1920, maxShortEdge: 1080, fps: 30, crf: 20, preset: "veryfast", audioBitrate: "128k", maxBytes: 120 * 1024 * 1024 },
});

/** Kernel and wall-clock limits per tool run (the prlimit sandbox enforces the first five in the container). */
export const PROBE_LIMITS: ToolLimits = Object.freeze({
  timeoutMs: 20_000, cpuSeconds: 20, addressSpaceBytes: 1024 * 1024 * 1024, maxFileBytes: 1024 * 1024, maxOpenFiles: 64,
  maxStdoutBytes: 1024 * 1024, maxStderrBytes: 16 * 1024,
});
export const NORMALISE_LIMITS: ToolLimits = Object.freeze({
  timeoutMs: 5 * 60_000, cpuSeconds: 15 * 60, addressSpaceBytes: 3 * 1024 * 1024 * 1024, maxFileBytes: HOLO_MEDIA_POLICY.output.maxBytes,
  maxOpenFiles: 128, maxStdoutBytes: 64 * 1024, maxStderrBytes: 16 * 1024,
});

/** Codes recorded on the media row (failureCode) and shown to the owner. */
export type RejectionCode =
  | "MALFORMED_MEDIA" | "CONTAINER_MISMATCH" | "TOO_MANY_STREAMS" | "NO_VIDEO_STREAM" | "UNSUPPORTED_CODEC" | "RESOLUTION_TOO_LOW"
  | "RESOLUTION_TOO_HIGH" | "FRAME_RATE_TOO_HIGH" | "DURATION_TOO_SHORT" | "DURATION_TOO_LONG" | "SIZE_MISMATCH";
