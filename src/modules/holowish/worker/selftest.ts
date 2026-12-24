import { foregroundVerdict, planeStats, runMatte } from "./render";
import { HOLO_MODELS, verifiedModelPath, type ModelId } from "./models";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { normalise } from "./normalise";
import { probeFile, ProbeRejected, validateSource } from "./probe";
import { runTool, ToolError, type ToolConfig } from "./tools";

/**
 * Media sandbox self-test (HW4-B3): run in the worker image before any deployment (and as a release gate) to prove, on the real runtime,
 * that the tools exist, the encoder is available, normalisation works under the kernel limits, references to anything but a local file
 * are refused, and the resource limits actually fire. Uses only synthetic media generated here (FFmpeg lavfi), never customer data.
 * The lavfi generator is used ONLY in this self-test: the worker's own invocations allow-list the mov and matroska demuxers.
 */
export type SelfTestResult = { ok: boolean; checks: Record<string, boolean | number | string> };

export async function mediaSelfTest(cfg: ToolConfig, o: { modelsDir?: string } = {}): Promise<SelfTestResult> {
  const dir = await mkdtemp(path.join(tmpdir(), "holo-selftest-"));
  const checks: SelfTestResult["checks"] = { sandbox: cfg.sandbox };
  const lim = { timeoutMs: 60_000, cpuSeconds: 60, addressSpaceBytes: 3 * 1024 ** 3, maxFileBytes: 64 * 1024 ** 2, maxOpenFiles: 128, maxStdoutBytes: 1024 ** 2, maxStderrBytes: 16384 };
  try {
    const src = path.join(dir, "sample.mp4");
    await runTool(cfg, "ffmpeg", ["-nostdin", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=720x1280:rate=30", "-f", "lavfi", "-i", "sine=f=440",
      "-t", "2", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", "-y", `file:${src}`], lim, { cwd: dir });
    checks.generate = true;
    const facts = await probeFile(cfg, src, { cwd: dir });
    checks.probe = facts.video?.codec === "h264";
    checks.policy = validateSource(facts, { tier: "STANDARD", declaredContentType: "video/mp4" }) === null;
    const n = await normalise(cfg, src, path.join(dir, "out.mp4"), facts, { tier: "STANDARD", cwd: dir });
    checks.normalise = n.width === 720 && n.height === 1280 && n.hasAudio;
    checks.normaliseMs = n.normaliseMs;

    // External references must never be followed: a playlist pointing at the network and a concat script pointing at a local path.
    await writeFile(path.join(dir, "remote.m3u8"), "#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1,\nhttp://169.254.169.254/latest/meta-data\n#EXT-X-ENDLIST\n");
    await writeFile(path.join(dir, "list.ffconcat"), "ffconcat version 1.0\nfile /etc/passwd\n");
    for (const f of ["remote.m3u8", "list.ffconcat"]) {
      const refused = await probeFile(cfg, path.join(dir, f), { cwd: dir }).then(() => false, (e) => e instanceof ProbeRejected);
      checks[`refuses_${f.split(".")[1]}`] = refused;
    }

    // Kernel limits fire (container sandbox only): an address-space cap far below what FFmpeg needs.
    if (cfg.sandbox === "prlimit") {
      const killed = await runTool(cfg, "ffmpeg", ["-nostdin", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=1920x1080", "-t", "1", "-f", "null", "-"],
        { ...lim, addressSpaceBytes: 32 * 1024 * 1024 }, { cwd: dir }).then(() => false, (e) => e instanceof ToolError && (e.kind === "RESOURCE_LIMIT" || e.kind === "EXIT"));
      checks.address_space_limit = killed;
    }
    // Wall-clock limit fires and kills the process group.
    const timedOut = await runTool(cfg, "ffmpeg", ["-nostdin", "-v", "error", "-re", "-f", "lavfi", "-i", "testsrc2", "-t", "30", "-f", "null", "-"],
      { ...lim, timeoutMs: 500 }, { cwd: dir }).then(() => false, (e) => e instanceof ToolError && e.kind === "TIMEOUT");
    checks.timeout_kill = timedOut;

    // HDR (HW4-B4): a 10-bit HLG BT.2020 HEVC clip is tone-mapped to SDR BT.709; HLG 75 % (reference white) must land near Y 220.
    const hlg = path.join(dir, "hlg.mp4");
    await runTool(cfg, "ffmpeg", ["-nostdin", "-v", "error", "-f", "lavfi", "-i", "color=c=0xBFBFBF:s=720x1280:r=30", "-t", "1", "-vf", "format=yuv420p10le",
      "-c:v", "libx265", "-x265-params", "log-level=error:colorprim=bt2020:transfer=arib-std-b67:colormatrix=bt2020nc", "-color_primaries", "bt2020",
      "-color_trc", "arib-std-b67", "-colorspace", "bt2020nc", "-y", `file:${hlg}`], lim, { cwd: dir });
    const hf = await probeFile(cfg, hlg, { cwd: dir });
    await normalise(cfg, hlg, path.join(dir, "hlg-out.mp4"), hf, { tier: "STANDARD", cwd: dir });
    const st = await planeStats(cfg, path.join(dir, "hlg-out.mp4"), { w: 64, h: 64, x: 0, y: 0 }, dir);
    checks.hdr_tonemap = Math.abs(st.y - 220) <= 4;

    // Inference (HW4-B4): pinned weights verify, the sandboxed matting child runs, and a clip without a person is not usable foreground.
    if (o.modelsDir) {
      for (const id of Object.keys(HOLO_MODELS) as ModelId[]) if (HOLO_MODELS[id].role === "production") await verifiedModelPath(o.modelsDir, id);
      checks.models_verified = true;
      const m = await runMatte(cfg, { src: path.join(dir, "out.mp4"), out: path.join(dir, "alpha.mkv"), facts: { width: 720, height: 1280, fps: 30 }, modelsDir: o.modelsDir, cwd: dir });
      checks.inference = m.stats.frames === 60;
      checks.no_person_rejected = !foregroundVerdict(m.stats).ok;
      checks.inferMsPerFrame = Math.round(m.stats.inferMs / Math.max(1, m.stats.inferences));
    }
  } catch (e) {
    checks.error = e instanceof ToolError ? `tool:${e.kind}` : (e as Error).name;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  const ok = Object.entries(checks).every(([k, v]) => k === "sandbox" || k === "normaliseMs" || k === "inferMsPerFrame" || v === true);
  return { ok, checks };
}
