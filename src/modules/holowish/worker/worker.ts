import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, open, rm } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import { HoloStorageError } from "../errors";
import { holowishProcessingOpen, type HoloEnv } from "../flags";
import { attemptPrefix, processingKey, quarantineKey } from "../paths";
import type { HoloStore } from "../store";
import { claimNext, finaliseNormalised, heartbeat, LeaseLost, rejectMedia, retryOrFail, WORKER_POLICY, type ClaimedJob, type WorkerPolicy } from "./jobs";
import { normalise, NormaliseRejected, type NormalisedFacts } from "./normalise";
import { NORMALISE_LIMITS } from "./policy";
import { probeFile, ProbeRejected, validateSource } from "./probe";
import { ToolError, type ToolConfig, type ToolLimits } from "./tools";

/**
 * The HoloWish processing worker (HW4-B3): a separate process (scripts/holowish-worker.mts, its own container image), never the web app.
 *
 * One attempt:  claim (fence) -> heartbeat loop -> download the quarantined source into a private temp dir (exact declared size, matching
 * generation) -> FFprobe + policy -> FFmpeg normalisation + verification -> create-only upload of the intermediate under
 * processing/<mediaId>/<attemptId>/normalised.mp4 -> fenced finalisation (stage NORMALISED). The media stays PROCESSING: segmentation and
 * renditions (HW4-B4) must still run before anything can be READY.
 *
 * Failure handling: unacceptable media -> REJECTED (terminal, blobs queued for deletion); transient failures (storage, timeouts, resource
 * limits, unexpected errors) -> retry with backoff, FAILED after the last attempt; a lost lease (expired, superseded, cancelled, account
 * deleted) -> abort the tools immediately, write nothing to the database, and remove this attempt's own outputs (best effort; the deletion
 * sweep and the reconciler catch anything left). Logs carry outcome codes and timings only: never ids of people, file names, tags or tool
 * output.
 */
export type WorkerContext = {
  store: HoloStore;
  tools: ToolConfig;
  workerId?: string;
  tmpRoot?: string;
  policy?: WorkerPolicy;
  limits?: { probe?: ToolLimits; normalise?: ToolLimits };
  env?: HoloEnv;
  /** Process only this media item (operator re-run of one item, and tests). */
  mediaId?: string;
  /** Test-only fault injection points (never wired by the CLI). */
  hooks?: { afterUpload?: (job: ClaimedJob) => Promise<void> | void; beforeFinalise?: (job: ClaimedJob) => Promise<void> | void };
  log?: (line: Record<string, unknown>) => void;
};

export type Outcome =
  | { outcome: "normalised"; mediaId: string; facts: NormalisedFacts }
  | { outcome: "rejected"; mediaId: string; code: string }
  | { outcome: "retry" | "failed"; mediaId: string; code: string }
  | { outcome: "lost"; mediaId: string }
  | { outcome: "exhausted"; mediaId: string };

export const newWorkerId = () => `${hostname().replace(/[^A-Za-z0-9.-]/g, "").slice(0, 40) || "worker"}:${process.pid}:${randomUUID().slice(0, 8)}`;

/** Claims and processes at most one job. null when processing is closed or nothing is due. */
export async function processNext(ctx: WorkerContext): Promise<Outcome | null> {
  if (!holowishProcessingOpen(ctx.env)) return null;
  const policy = ctx.policy ?? WORKER_POLICY;
  const workerId = ctx.workerId ?? newWorkerId();
  const claim = await claimNext(workerId, policy, { mediaId: ctx.mediaId });
  if (!claim) return null;
  if (claim.kind === "exhausted") {
    ctx.log?.({ outcome: "exhausted" });
    return { outcome: "exhausted", mediaId: claim.mediaId };
  }
  const out = await runAttempt(ctx, claim.job, policy);
  ctx.log?.({ outcome: out.outcome, ...("code" in out ? { code: out.code } : {}), attempt: claim.job.attemptCount, ...("facts" in out ? { ms: out.facts.toolMs } : {}) });
  return out;
}

async function runAttempt(ctx: WorkerContext, job: ClaimedJob, policy: WorkerPolicy): Promise<Outcome> {
  const abort = new AbortController();
  const lost = { value: false };
  const beat = setInterval(() => {
    void heartbeat(job, policy).then((ok) => { if (!ok) { lost.value = true; abort.abort(); } });
  }, policy.heartbeatMs);
  const ceiling = setTimeout(() => abort.abort(), policy.attemptTimeoutMs);
  const dir = await mkdtemp(path.join(ctx.tmpRoot ?? tmpdir(), "holo-job-")); // mode 0700
  const toolCtx = { cwd: dir, signal: abort.signal };
  const t: NormalisedFacts["toolMs"] = { probe: 0, normalise: 0, verify: 0 };
  const lostLease = async (): Promise<Outcome> => {
    await ctx.store.deletePrefix("processing", attemptPrefix(job.mediaId, job.attemptId)).catch(() => {});
    return { outcome: "lost", mediaId: job.mediaId };
  };
  try {
    // 1. Source: the exact quarantined generation, exactly the declared size.
    const src = path.join(dir, "source");
    let head;
    try {
      head = await ctx.store.download("quarantine", quarantineKey(job.mediaId, job.generation), src, { maxBytes: job.declaredByteSize });
    } catch (e) {
      if (e instanceof HoloStorageError && e.status === 413) return await reject(job, "SIZE_MISMATCH");
      throw e;
    }
    if (head.size !== job.declaredByteSize) return await reject(job, "SIZE_MISMATCH");
    if (head.metadata.generation !== job.generation || head.metadata.mediaid !== job.mediaId) throw new SourceInconsistent();

    // 2. Probe and policy.
    const p0 = Date.now();
    const facts = await probeFile(ctx.tools, src, { ...toolCtx, limits: ctx.limits?.probe });
    t.probe = Date.now() - p0;
    const code = validateSource(facts, { tier: job.tier, declaredContentType: job.declaredContentType });
    if (code) return await reject(job, code);

    // 3. Normalise and verify.
    const out = path.join(dir, "normalised.mp4");
    const n = await normalise(ctx.tools, src, out, facts, { tier: job.tier, ...toolCtx, limits: ctx.limits?.normalise ?? NORMALISE_LIMITS });
    t.normalise = n.normaliseMs;
    t.verify = n.verifyMs;
    if (abort.signal.aborted) return lost.value ? await lostLease() : await transient(job, "PROCESSING_TIMEOUT", policy);

    // 4. Create-only upload under this attempt's own prefix.
    const key = processingKey(job.mediaId, job.attemptId, "normalised.mp4");
    await uploadFile(ctx.store, "processing", key, out, { contentType: "video/mp4", metadata: { mediaid: job.mediaId, attempt: job.attemptId, sha256: n.sha256 } }, abort.signal);
    await ctx.hooks?.afterUpload?.(job);

    const result: NormalisedFacts = {
      key, attemptId: job.attemptId, sha256: n.sha256, byteSize: n.byteSize, width: n.width, height: n.height, durationMs: n.durationMs, fps: n.fps, hasAudio: n.hasAudio,
      source: { container: facts.container, videoCodec: facts.video!.codec, audioCodec: facts.audio?.codec ?? null, width: facts.video!.width, height: facts.video!.height, rotation: facts.video!.rotation, durationMs: facts.durationMs, trimmed: facts.durationMs > n.durationMs + 100 },
      toolMs: t,
    };
    // 5. Fenced finalisation.
    await ctx.hooks?.beforeFinalise?.(job);
    if (lost.value) return await lostLease();
    await finaliseNormalised(job, result);
    return { outcome: "normalised", mediaId: job.mediaId, facts: result };
  } catch (e) {
    if (e instanceof LeaseLost || lost.value) return await lostLease();
    if (e instanceof ProbeRejected || e instanceof NormaliseRejected) return await reject(job, e.code).catch(async (x) => { if (x instanceof LeaseLost) return lostLease(); throw x; });
    const code = e instanceof ToolError
      ? (e.kind === "TIMEOUT" || e.kind === "ABORTED" ? "PROCESSING_TIMEOUT" : e.kind === "RESOURCE_LIMIT" || e.kind === "OUTPUT_LIMIT" ? "RESOURCE_LIMIT" : "TOOL_FAILURE")
      : e instanceof HoloStorageError ? "STORAGE_UNAVAILABLE"
      : e instanceof SourceInconsistent ? "SOURCE_INCONSISTENT"
      : "INTERNAL";
    return await transient(job, code, policy).catch(async (x) => { if (x instanceof LeaseLost) return lostLease(); throw x; });
  } finally {
    clearInterval(beat);
    clearTimeout(ceiling);
    await rm(dir, { recursive: true, force: true });
  }
}

class SourceInconsistent extends Error {}

async function reject(job: ClaimedJob, code: string): Promise<Outcome> {
  await rejectMedia(job, code);
  return { outcome: "rejected", mediaId: job.mediaId, code };
}

async function transient(job: ClaimedJob, code: string, policy: WorkerPolicy): Promise<Outcome> {
  const r = await retryOrFail(job, code, policy);
  return { outcome: r, mediaId: job.mediaId, code };
}

/** Bounded-memory, create-only upload of a local file as 4 MiB blocks. */
export async function uploadFile(store: HoloStore, area: "processing" | "published", key: string, file: string, o: { contentType: string; metadata: Record<string, string> }, signal?: AbortSignal): Promise<void> {
  const fh = await open(file, "r");
  const ids: string[] = [];
  try {
    const buf = Buffer.allocUnsafe(4 * 1024 * 1024);
    for (let i = 0; ; i++) {
      if (signal?.aborted) throw new LeaseLost();
      const { bytesRead } = await fh.read(buf, 0, buf.length, null);
      if (bytesRead === 0) break;
      const data = buf.subarray(0, bytesRead);
      const id = Buffer.from(`blk-${String(i).padStart(6, "0")}`).toString("base64");
      await store.putBlock(area, key, id, data, createHash("md5").update(data).digest("base64"));
      ids.push(id);
    }
  } finally {
    await fh.close();
  }
  const r = await store.commitBlocks(area, key, ids, o);
  if (r === "exists") {
    const h = await store.head(area, key);
    if (!h || h.metadata.sha256 !== o.metadata.sha256) throw new HoloStorageError("commit", 409);
  }
}

export type RunSummary = { processed: number; byOutcome: Record<string, number> };

/** drain: process until nothing is due (or maxJobs), then return. loop: keep polling until the signal aborts. */
export async function runWorker(ctx: WorkerContext, o: { mode: "drain" | "loop"; maxJobs?: number; idleMs?: number; signal?: AbortSignal }): Promise<RunSummary> {
  const workerId = ctx.workerId ?? newWorkerId();
  const sum: RunSummary = { processed: 0, byOutcome: {} };
  while (!o.signal?.aborted && sum.processed < (o.maxJobs ?? Infinity)) {
    const r = await processNext({ ...ctx, workerId });
    if (!r) {
      if (o.mode === "drain") break;
      await new Promise((res) => setTimeout(res, o.idleMs ?? 5000));
      continue;
    }
    sum.processed++;
    sum.byOutcome[r.outcome] = (sum.byOutcome[r.outcome] ?? 0) + 1;
  }
  return sum;
}

