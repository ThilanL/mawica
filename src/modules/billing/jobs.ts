import "server-only";
import { randomUUID } from "node:crypto";
import { db } from "@/lib/db";
import type { Prisma } from "@/generated/prisma/client";
import { errorCause, type ErrorCause, type HistoryContext } from "@/modules/billing/monitoring";

/**
 * C-6 / C-7 (staging readiness, owner-approved 3 December 2026): the runner for scheduled billing jobs.
 *
 *  - Concurrency: a database lease per job (BillingJobLease), taken atomically only when free or expired. A run that cannot take it
 *    is recorded as SKIPPED and exits successfully: an overlapping schedule is normal, not a failure.
 *  - History: every run is a BillingJobRun row (RUNNING → SUCCEEDED | FAILED), with start, heartbeat and finish times and a summary of
 *    counts only.
 *  - Stuck-job recovery: the holder heartbeats (extends the lease). A run that is killed or times out stops heartbeating; once its
 *    lease expires the next run takes the lease and closes every other RUNNING row of that job as ABANDONED (LEASE_EXPIRED).
 *  - Safe retry: the lease is released when a run ends (success or failure), so the platform's retry (replicaRetryLimit) or the next
 *    schedule can run at once; every job step is idempotent (reconciliation, finance report, deletion resume).
 *  - Diagnostics and alerting: one structured JSON line per run (event "billing_job") and a non-zero exit code on failure, which the
 *    Container Apps job records as a failed execution (the Azure Monitor alert, infra/staging/jobs.json). The reconciliation's
 *    integrity checks add BILLING_JOB_STALE when a scheduled job has stopped succeeding (staleJobProblems); the reconcile line then
 *    carries staleJobs diagnostics (staleJobDiagnostics).
 * Nothing here reads or prints customer data, ids, amounts or secrets; errors are reduced to a code.
 */

/**
 * Per job: lease length, expected schedule interval (infra/staging/jobs.json, infra/production/billing.json), the age of the last
 * successful completion after which BILLING_JOB_STALE is reported, and how long a run may wait for the shared db-slot before it is
 * SKIPPED (DB_SLOT_HELD).
 *
 * Phase 2 remediation (docs/ops/STAGING-INCIDENT-REMEDIATION-PHASE-2.md):
 *  - deletion-resume 30 → 50 min. 30 min was exactly two 15-minute intervals, so ONE routine db-slot skip plus seconds of start
 *    jitter reported the job as stale (14 December 2026, five false Sev2 alerts). 50 min tolerates one missed schedule with about
 *    20 minutes of margin (start delay up to 204 s observed). A job that stops is reported at the first reconciliation after 50 min,
 *    i.e. at most ~69 min after its last successful completion. The other thresholds are unchanged.
 *  - finance-report waits up to 6 min for the db-slot (polling): it runs once a day, so a single skip would leave no report for 24 h and
 *    make every reconciliation fail BILLING_JOB_STALE for the next ~22 h. 6 min covers the longest observed hold by another job
 *    (~4 min) and the 5-min expiry of a crashed holder's slot. The 15-minute jobs never wait: their next schedule is soon.
 */
export const BILLING_JOBS = {
  reconcile: { leaseMs: 5 * 60_000, intervalMs: 15 * 60_000, staleAfterMs: 60 * 60_000, slotWaitMs: 0 },
  "finance-report": { leaseMs: 5 * 60_000, intervalMs: 24 * 60 * 60_000, staleAfterMs: 26 * 60 * 60_000, slotWaitMs: 6 * 60_000 },
  "deletion-resume": { leaseMs: 5 * 60_000, intervalMs: 15 * 60_000, staleAfterMs: 50 * 60_000, slotWaitMs: 0 },
} as const;
/** How often a run waiting for the db-slot tries again. */
export const SLOT_POLL_MS = 15_000;
export type BillingJob = keyof typeof BILLING_JOBS;
export type JobTrigger = "scheduled" | "manual";
export type JobStatus = "SUCCEEDED" | "FAILED" | "SKIPPED";
/** Completed history older than this is pruned by the runner itself (FAILED and ABANDONED rows are kept for review). */
export const JOB_HISTORY_KEEP_MS = 90 * 86_400_000;

export type JobOutcome = { ok: boolean; summary: Record<string, unknown>; errorCode?: string; errorCause?: ErrorCause };
export type JobResult = { event: "billing_job"; job: BillingJob; trigger: JobTrigger; runId: string; status: JobStatus; startedAt: string; finishedAt: string; durationMs: number; abandoned: number; errorCode?: string; errorCause?: ErrorCause; slotWaitMs?: number; summary?: Record<string, unknown> };
/** Passed to a job's work: the run's id, used as the correlation id of anything the work reports. */
export type JobContext = { runId: string };

export function isBillingJob(name: string): name is BillingJob {
  return Object.prototype.hasOwnProperty.call(BILLING_JOBS, name);
}

/**
 * P2D (connection budget): the shared lease every billing job must ALSO hold while it works, so at most one billing job (pool 2) uses
 * the database at a time whatever the schedules do. A run that cannot take it is SKIPPED (DB_SLOT_HELD) like an overlapping run.
 */
export const JOB_DB_SLOT = "db-slot";
type LeaseName = BillingJob | typeof JOB_DB_SLOT;

/** Takes a lease if it is free or expired. Atomic: two runners can never both receive true. */
async function acquireLease(name: LeaseName, runId: string, now: Date, leaseMs: number): Promise<boolean> {
  const expires = new Date(now.getTime() + leaseMs);
  const rows = await db.$queryRaw<{ runId: string }[]>`
    INSERT INTO "BillingJobLease" (job, "runId", "acquiredAt", "expiresAt") VALUES (${name}, ${runId}::uuid, ${now}, ${expires})
    ON CONFLICT (job) DO UPDATE SET "runId" = EXCLUDED."runId", "acquiredAt" = EXCLUDED."acquiredAt", "expiresAt" = EXCLUDED."expiresAt"
     WHERE "BillingJobLease"."expiresAt" <= EXCLUDED."acquiredAt"
    RETURNING "runId"::text AS "runId"`;
  return rows.length === 1 && rows[0].runId === runId;
}

/** Takes the job's lease if it is free or expired. Atomic: two runners can never both receive true. */
export async function acquireJobLease(job: BillingJob, runId: string, now: Date, leaseMs: number = BILLING_JOBS[job].leaseMs): Promise<boolean> {
  return acquireLease(job, runId, now, leaseMs);
}

/** Extends the lease (and the shared slot, if this run holds it) and the run's heartbeat. False when the job lease is no longer this run's. */
export async function heartbeatJob(job: BillingJob, runId: string, now: Date, leaseMs: number = BILLING_JOBS[job].leaseMs): Promise<boolean> {
  const n = await db.$executeRaw`UPDATE "BillingJobLease" SET "expiresAt" = ${new Date(now.getTime() + leaseMs)} WHERE job = ${job} AND "runId" = ${runId}::uuid`;
  await db.$executeRaw`UPDATE "BillingJobLease" SET "expiresAt" = ${new Date(now.getTime() + leaseMs)} WHERE job = ${JOB_DB_SLOT} AND "runId" = ${runId}::uuid`;
  await db.$executeRaw`UPDATE "BillingJobRun" SET "heartbeatAt" = ${now} WHERE id = ${runId}::uuid AND status = 'RUNNING'`;
  return n === 1;
}

/** Releases the lease (and the shared slot) only if this run still holds them. */
export async function releaseJobLease(job: BillingJob, runId: string): Promise<void> {
  await db.$executeRaw`DELETE FROM "BillingJobLease" WHERE job IN (${job}, ${JOB_DB_SLOT}) AND "runId" = ${runId}::uuid`;
}

/** Called by the lease holder: every other RUNNING row of the job belongs to a run whose lease expired. */
async function abandonStuckRuns(job: BillingJob, runId: string, now: Date): Promise<number> {
  return db.$executeRaw`
    UPDATE "BillingJobRun" SET status = 'ABANDONED', "finishedAt" = ${now}, "errorCode" = 'LEASE_EXPIRED',
           "durationMs" = GREATEST(0, (EXTRACT(EPOCH FROM (${now}::timestamptz - "startedAt")) * 1000)::int)
     WHERE job = ${job} AND status = 'RUNNING' AND id <> ${runId}::uuid`;
}

type RunDeps = { clock?: () => Date; heartbeatMs?: number; leaseMs?: number; log?: (line: string) => void; slotWaitMs?: number; slotPollMs?: number; sleep?: (ms: number) => Promise<void> };

/**
 * Runs one job under its lease and records it. Never throws for a job failure: the result says FAILED (with a code) and the caller
 * exits non-zero. A database failure before the run is recorded does throw (the scheduler records the failed execution).
 */
export async function runScheduledJob(job: BillingJob, trigger: JobTrigger, work: (now: Date, ctx: JobContext) => Promise<JobOutcome>, deps: RunDeps = {}): Promise<JobResult> {
  const clock = deps.clock ?? (() => new Date());
  const leaseMs = deps.leaseMs ?? BILLING_JOBS[job].leaseMs;
  const log = deps.log ?? ((line: string) => console.log(line));
  const runId = randomUUID();
  const started = clock();
  const finish = (r: Omit<JobResult, "event" | "job" | "trigger" | "runId" | "startedAt" | "finishedAt" | "durationMs">, end: Date): JobResult => {
    const out: JobResult = { event: "billing_job", job, trigger, runId, startedAt: started.toISOString(), finishedAt: end.toISOString(), durationMs: Math.max(0, end.getTime() - started.getTime()), ...r };
    log(JSON.stringify(out));
    return out;
  };

  if (!(await acquireJobLease(job, runId, started, leaseMs))) {
    await db.billingJobRun.create({ data: { id: runId, job, trigger, status: "SKIPPED", startedAt: started, heartbeatAt: started, finishedAt: started, durationMs: 0, errorCode: "LEASE_HELD" } });
    return finish({ status: "SKIPPED", abandoned: 0, errorCode: "LEASE_HELD" }, started);
  }
  // The shared db-slot. A job with a slot wait (finance-report) polls for it while keeping its own lease alive; it never runs without it.
  const slotWaitMs = deps.slotWaitMs ?? BILLING_JOBS[job].slotWaitMs;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((res) => setTimeout(res, ms)));
  let slot = await acquireLease(JOB_DB_SLOT, runId, started, leaseMs);
  let waited = 0;
  let jobLeaseLost = false;
  const pollMs = deps.slotPollMs ?? SLOT_POLL_MS;
  const maxPolls = slotWaitMs > 0 ? Math.ceil(slotWaitMs / pollMs) : 0; // bounded by count too, so a stopped clock cannot loop forever
  for (let poll = 0; !slot && poll < maxPolls && waited < slotWaitMs; poll++) {
    await sleep(pollMs);
    const t = clock();
    waited = Math.max(0, t.getTime() - started.getTime());
    if (!(await heartbeatJob(job, runId, t, leaseMs))) { jobLeaseLost = true; break; } // another run of this job took over
    slot = await acquireLease(JOB_DB_SLOT, runId, t, leaseMs);
  }
  if (!slot) {
    // Another billing job is using the database: give the job lease back at once and let the next schedule run it.
    const code = jobLeaseLost ? "LEASE_HELD" : "DB_SLOT_HELD";
    await releaseJobLease(job, runId);
    await db.billingJobRun.create({ data: { id: runId, job, trigger, status: "SKIPPED", startedAt: started, heartbeatAt: started, finishedAt: started, durationMs: 0, errorCode: code } });
    return finish({ status: "SKIPPED", abandoned: 0, errorCode: code, ...(waited > 0 ? { slotWaitMs: waited } : {}) }, started);
  }

  let abandoned = 0;
  let leaseLost = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  let outcome: JobOutcome;
  try {
    await db.billingJobRun.create({ data: { id: runId, job, trigger, status: "RUNNING", startedAt: started, heartbeatAt: started } });
    abandoned = await abandonStuckRuns(job, runId, started);
    timer = setInterval(() => {
      heartbeatJob(job, runId, clock(), leaseMs).then((held) => { if (!held) leaseLost = true; }, () => { /* the next beat retries */ });
    }, deps.heartbeatMs ?? 60_000);
    timer.unref?.();
    try {
      outcome = await work(started, { runId });
    } catch (e) {
      // the message may hold data: reduced to a code, plus (Phase 3A) a cause category from the error's type and code only
      outcome = { ok: false, summary: {}, errorCode: "EXCEPTION", errorCause: errorCause(e) };
    }
  } finally {
    if (timer) clearInterval(timer);
  }
  if (leaseLost) outcome = { ...outcome, ok: false, errorCode: outcome.errorCode ?? "LEASE_LOST" };
  const end = clock();
  const status: JobStatus = outcome.ok ? "SUCCEEDED" : "FAILED";
  const errorCode = outcome.ok ? undefined : (outcome.errorCode ?? "FAILED");
  try {
    await db.billingJobRun.update({
      where: { id: runId },
      data: { status, finishedAt: end, heartbeatAt: end, durationMs: Math.max(0, end.getTime() - started.getTime()), errorCode: errorCode ?? null, summary: outcome.summary as Prisma.InputJsonValue },
    });
    await db.$executeRaw`DELETE FROM "BillingJobRun" WHERE job = ${job} AND status IN ('SUCCEEDED','SKIPPED') AND "startedAt" < ${new Date(end.getTime() - JOB_HISTORY_KEEP_MS)}`;
  } finally {
    await releaseJobLease(job, runId);
  }
  return finish({ status, abandoned, ...(errorCode ? { errorCode } : {}), ...(!outcome.ok && outcome.errorCause ? { errorCause: outcome.errorCause } : {}), ...(waited > 0 ? { slotWaitMs: waited } : {}), summary: outcome.summary }, end);
}

type Tx = Prisma.TransactionClient;

/**
 * Integrity check BILLING_JOB_STALE (read-only). Applies only to jobs that have run on a schedule at least once, so local and test
 * databases (manual runs or none) never report it.
 *
 * Freshness is measured from the last successful COMPLETION (finishedAt), never from an attempt:
 *  - SKIPPED runs (LEASE_HELD, DB_SLOT_HELD) do not reset it;
 *  - FAILED and ABANDONED runs do not reset it; REFUSED runs never reach the database;
 *  - one exception keeps reconcile from locking itself (7 December 2026: after a 6-hour platform gap every run reported "reconcile is
 *    stale", failed, and so stayed stale forever). Reconcile is the job that runs this check, so a reconcile run that COMPLETED every
 *    step and failed only on integrity problems (errorCode INTEGRITY_PROBLEMS) proves reconciliation is running. A reconcile that failed
 *    a step (STEP_FAILED), threw (EXCEPTION) or was abandoned does not. Reconcile failures are reported by the job-failed alert, and a
 *    reconcile that stops running by the reconcile-missed alert.
 * A job is stale when that completion is older than its staleAfterMs (strictly), when it has never succeeded and its first scheduled
 * run is that old, or (ref "<job>:stuck") when a RUNNING row has stopped heartbeating for more than twice the lease.
 */
export type StaleJobDiagnostic = {
  job: BillingJob;
  /** The problem reference reported by the integrity check ("<job>" or "<job>:stuck"). */
  ref: string;
  reason: "NO_RECENT_SUCCESS" | "NEVER_SUCCEEDED" | "STUCK_RUN";
  lastSuccessAt: string | null;
  lastSuccessAgeMs: number | null;
  staleAfterMs: number;
  expectedIntervalMs: number;
  lastStatus: string | null;
  lastErrorCode: string | null;
  lastRunId: string | null;
  consecutiveSkips: number;
  /** Error code of the most recent skip in the current run of skips (DB_SLOT_HELD or LEASE_HELD), else null. */
  contention: string | null;
  stuckRuns: number;
};

type QueryClient = Pick<Tx, "$queryRaw">;

/** The stale jobs with the facts an operator needs (job names, times, statuses and run ids only: no customer data). */
export async function staleJobDiagnostics(tx: QueryClient, now: Date): Promise<StaleJobDiagnostic[]> {
  const rows = await tx.$queryRaw<{ job: string; first: Date; lastOk: Date | null; stuck: bigint; lastStatus: string | null; lastErrorCode: string | null; lastRunId: string | null; skips: bigint; contention: string | null }[]>`
    WITH s AS (SELECT * FROM "BillingJobRun" WHERE "trigger" = 'scheduled'),
    agg AS (
      SELECT job, MIN("startedAt") AS first,
             MAX("finishedAt") FILTER (WHERE status = 'SUCCEEDED' OR (job = 'reconcile' AND status = 'FAILED' AND "errorCode" = 'INTEGRITY_PROBLEMS')) AS "lastOk",
             COUNT(*) FILTER (WHERE status = 'RUNNING' AND "heartbeatAt" < ${new Date(now.getTime() - 2 * 5 * 60_000)}) AS stuck,
             MAX("startedAt") FILTER (WHERE status <> 'SKIPPED') AS "lastAttempt"
        FROM s GROUP BY job),
    last AS (SELECT DISTINCT ON (job) job, status::text AS status, "errorCode", id::text AS id FROM s ORDER BY job, "startedAt" DESC, id DESC),
    skips AS (
      SELECT a.job, COUNT(x.id) AS skips,
             (ARRAY_AGG(x."errorCode" ORDER BY x."startedAt" DESC) FILTER (WHERE x.id IS NOT NULL))[1] AS contention
        FROM agg a LEFT JOIN s x ON x.job = a.job AND x.status = 'SKIPPED' AND (a."lastAttempt" IS NULL OR x."startedAt" > a."lastAttempt")
       GROUP BY a.job)
    SELECT a.job, a.first, a."lastOk", a.stuck, l.status AS "lastStatus", l."errorCode" AS "lastErrorCode", l.id AS "lastRunId",
           k.skips, k.contention
      FROM agg a JOIN last l USING (job) JOIN skips k USING (job)`;
  const out: StaleJobDiagnostic[] = [];
  for (const r of rows) {
    if (!isBillingJob(r.job)) continue;
    const cfg = BILLING_JOBS[r.job];
    const skips = Number(r.skips);
    const base = {
      job: r.job,
      lastSuccessAt: r.lastOk ? r.lastOk.toISOString() : null,
      lastSuccessAgeMs: r.lastOk ? Math.max(0, now.getTime() - r.lastOk.getTime()) : null,
      staleAfterMs: cfg.staleAfterMs,
      expectedIntervalMs: cfg.intervalMs,
      lastStatus: r.lastStatus,
      lastErrorCode: r.lastErrorCode,
      lastRunId: r.lastRunId,
      consecutiveSkips: skips,
      contention: skips > 0 ? r.contention : null,
      stuckRuns: Number(r.stuck),
    };
    const since = r.lastOk ?? r.first; // a job that has never succeeded is stale once its first scheduled run is that old
    if (now.getTime() - since.getTime() > cfg.staleAfterMs) out.push({ ...base, ref: r.job, reason: r.lastOk ? "NO_RECENT_SUCCESS" : "NEVER_SUCCEEDED" });
    if (Number(r.stuck) > 0) out.push({ ...base, ref: `${r.job}:stuck`, reason: "STUCK_RUN" });
  }
  return out;
}

export async function staleJobProblems(tx: QueryClient, now: Date): Promise<{ check: "BILLING_JOB_STALE"; ref: string }[]> {
  return (await staleJobDiagnostics(tx, now)).map((d) => ({ check: "BILLING_JOB_STALE" as const, ref: d.ref }));
}

/**
 * Phase 3A: what a run's own history says, for monitoring severity (src/modules/billing/monitoring.ts). Read-only: one indexed query
 * over this job's recent rows, excluding the run being classified. Counts only; no summaries, ids or customer data are read.
 *  - consecutiveFailures: FAILED or ABANDONED runs since the last SUCCEEDED, skipping over SKIPPED rows (a skip neither recovers nor
 *    fails);
 *  - consecutiveSkips: SKIPPED rows since the last attempt that was not skipped;
 *  - previous status, error code and how long before `now` it started (retry detection);
 *  - age of the last SUCCEEDED completion at `now` (null when none in the window read).
 * Reads the newest HISTORY_WINDOW rows, enough for any streak that matters (persistence is reached at 3 failures).
 */
export const HISTORY_WINDOW = 50;
export async function jobHistoryContext(tx: Pick<Tx, "$queryRaw">, job: BillingJob, excludeRunId: string | null, now: Date): Promise<HistoryContext> {
  const rows = await tx.$queryRaw<{ status: string; errorCode: string | null; startedAt: Date; finishedAt: Date | null }[]>`
    SELECT status::text AS status, "errorCode", "startedAt", "finishedAt" FROM "BillingJobRun"
     WHERE job = ${job} AND status <> 'RUNNING' AND (${excludeRunId}::uuid IS NULL OR id <> ${excludeRunId}::uuid) AND "startedAt" <= ${now}
     ORDER BY "startedAt" DESC LIMIT ${HISTORY_WINDOW}`;
  let consecutiveFailures = 0, consecutiveSkips = 0, skipsCounting = true, lastSuccess: Date | null = null;
  for (const r of rows) {
    if (r.status === "SKIPPED") { if (skipsCounting) consecutiveSkips++; continue; }
    skipsCounting = false;
    if (r.status === "SUCCEEDED") { lastSuccess = r.finishedAt ?? r.startedAt; break; }
    if (r.status === "FAILED" || r.status === "ABANDONED") consecutiveFailures++;
  }
  const prev = rows[0];
  return {
    consecutiveFailures,
    consecutiveSkips,
    previousStatus: prev?.status ?? null,
    previousErrorCode: prev?.errorCode ?? null,
    previousStartedAgoMs: prev ? Math.max(0, now.getTime() - prev.startedAt.getTime()) : null,
    lastSuccessAgeMs: lastSuccess ? Math.max(0, now.getTime() - lastSuccess.getTime()) : null,
  };
}
