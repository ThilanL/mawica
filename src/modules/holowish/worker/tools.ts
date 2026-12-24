import { spawn, type ChildProcessByStdio } from "node:child_process";
import type { Readable } from "node:stream";
import { holowishEnvironment, type HoloEnv } from "../flags";

/**
 * Sandboxed execution of FFmpeg and FFprobe (HW4-B3). Only the isolated worker process calls this; nothing here is reachable from the
 * Next.js web process (the worker module tree is never imported by a route).
 *
 * Every invocation:
 *  - runs an absolute, configured binary with an argument vector (never a shell), stdin closed;
 *  - gets an EMPTY environment (PATH and LC_ALL only), so the managed-identity endpoint/header, database URL, proxies and every other
 *    secret of the worker are invisible to the media tools;
 *  - runs in its own process group, killed as a whole (SIGKILL) on timeout, abort (lost lease, cancellation) or output overflow;
 *  - runs in a private per-job working directory;
 *  - in the container (sandbox "prlimit"): hard kernel limits on address space, CPU seconds, output file size, open files and core dumps,
 *    applied by util-linux prlimit before exec;
 *  - is told by its own arguments to open local files only (-protocol_whitelist file) with an allow-listed demuxer set (callers add it).
 * Network egress of the worker container is additionally restricted at the platform level (infra/holowish, HW4-B8).
 */
export type SandboxMode = "prlimit" | "none";
/** node: the absolute Node.js binary that runs the matting child (HW4-B4), under the same sandbox as FFmpeg. */
export type ToolConfig = { ffmpeg: string; ffprobe: string; sandbox: SandboxMode; prlimit: string; node?: string };
export type ToolName = "ffmpeg" | "ffprobe" | "node";
export type ToolLimits = {
  timeoutMs: number;
  cpuSeconds: number;
  addressSpaceBytes: number;
  maxFileBytes: number;
  maxOpenFiles: number;
  maxStdoutBytes: number;
  maxStderrBytes: number;
};
export type ToolResult = { stdout: Buffer; stderr: string; wallMs: number };
export type ToolFailure = "TIMEOUT" | "ABORTED" | "EXIT" | "OUTPUT_LIMIT" | "SPAWN" | "RESOURCE_LIMIT";

export class ToolError extends Error {
  constructor(
    readonly kind: ToolFailure,
    readonly exitCode: number | null = null,
    readonly signalName: string | null = null,
    /** Truncated tool diagnostics. Never logged or stored: it can contain media metadata. Classification only. */
    readonly stderr = "",
  ) {
    super(`media tool failed: ${kind}`);
  }
}

const ABS = /^\/[A-Za-z0-9._@+/-]+$/;

/** Resolves the tool configuration. Outside the local environment the kernel sandbox is mandatory and the binaries must be absolute paths. */
export function configuredTools(env: HoloEnv = process.env as HoloEnv): ToolConfig {
  const local = holowishEnvironment(env) === "local";
  const linux = process.platform === "linux";
  const sandbox = (env.MAWICA_HOLOWISH_SANDBOX ?? (linux ? "prlimit" : "none")) as string;
  if (sandbox !== "prlimit" && sandbox !== "none") throw new Error("MAWICA_HOLOWISH_SANDBOX must be prlimit or none");
  if (sandbox === "none" && !local) throw new Error("the media tool sandbox is mandatory outside local development");
  const cfg: ToolConfig = {
    ffmpeg: env.MAWICA_HOLOWISH_FFMPEG ?? (linux ? "/usr/bin/ffmpeg" : "/opt/homebrew/bin/ffmpeg"),
    ffprobe: env.MAWICA_HOLOWISH_FFPROBE ?? (linux ? "/usr/bin/ffprobe" : "/opt/homebrew/bin/ffprobe"),
    prlimit: env.MAWICA_HOLOWISH_PRLIMIT ?? "/usr/bin/prlimit",
    node: env.MAWICA_HOLOWISH_NODE ?? process.execPath,
    sandbox,
  };
  for (const p of [cfg.ffmpeg, cfg.ffprobe, cfg.prlimit, cfg.node!]) if (!ABS.test(p)) throw new Error("media tool paths must be absolute");
  return cfg;
}

export function runTool(cfg: ToolConfig, tool: ToolName, args: readonly string[], limits: ToolLimits, opts: { cwd: string; signal?: AbortSignal }): Promise<ToolResult> {
  const bin = tool === "ffmpeg" ? cfg.ffmpeg : tool === "ffprobe" ? cfg.ffprobe : cfg.node ?? process.execPath;
  if (!ABS.test(bin)) return Promise.reject(new ToolError("SPAWN"));
  const [cmd, argv] = cfg.sandbox === "prlimit"
    ? [cfg.prlimit, [
        `--as=${limits.addressSpaceBytes}`, `--cpu=${limits.cpuSeconds}`, `--fsize=${limits.maxFileBytes}`,
        `--nofile=${limits.maxOpenFiles}`, "--core=0", "--", bin, ...args]]
    : [bin, [...args]];
  const started = Date.now();
  return new Promise<ToolResult>((resolve, reject) => {
    if (opts.signal?.aborted) return reject(new ToolError("ABORTED"));
    let child: ChildProcessByStdio<null, Readable, Readable>;
    try {
      child = spawn(cmd, argv, {
        cwd: opts.cwd,
        env: { PATH: "/usr/bin:/bin", LC_ALL: "C" } as unknown as NodeJS.ProcessEnv,
        stdio: ["ignore", "pipe", "pipe"],
        detached: true, // own process group: the whole tree is killed together
        windowsHide: true,
      });
    } catch {
      return reject(new ToolError("SPAWN"));
    }
    const out: Buffer[] = [];
    let outBytes = 0;
    let err = "";
    let failure: ToolFailure | null = null;
    const kill = (why: ToolFailure) => {
      if (failure) return;
      failure = why;
      try { if (child.pid) process.kill(-child.pid, "SIGKILL"); } catch { /* already gone */ }
    };
    const timer = setTimeout(() => kill("TIMEOUT"), limits.timeoutMs);
    const onAbort = () => kill("ABORTED");
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout.on("data", (c: Buffer) => {
      outBytes += c.length;
      if (outBytes > limits.maxStdoutBytes) kill("OUTPUT_LIMIT");
      else out.push(c);
    });
    child.stderr.on("data", (c: Buffer) => { if (err.length < limits.maxStderrBytes) err += c.toString("utf8").slice(0, limits.maxStderrBytes - err.length); });
    child.on("error", () => kill("SPAWN"));
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      if (failure) return reject(new ToolError(failure, code, signal, err));
      // SIGXCPU / SIGXFSZ / SIGKILL from the kernel limits, or an allocation failure under RLIMIT_AS.
      if (signal === "SIGXCPU" || signal === "SIGXFSZ" || signal === "SIGKILL" || signal === "SIGSEGV") return reject(new ToolError("RESOURCE_LIMIT", code, signal, err));
      if (code !== 0) return reject(new ToolError("EXIT", code, signal, err));
      resolve({ stdout: Buffer.concat(out), stderr: err, wallMs: Date.now() - started });
    });
  });
}
