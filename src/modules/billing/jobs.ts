import "server-only";
import { randomUUID } from "node:crypto";
import { db } from "@/lib/db";
import type { Prisma } from "@/generated/prisma/client";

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
 *    integrity checks add BILLING_JOB_STALE when a scheduled job has stopped succeeding (staleJobProblems).
 * Nothing here reads or prints customer data, ids, amounts or secrets; errors are reduced to a code.
 */

export const BILLING_JOBS = {
  reconcile: { leaseMs: 5 * 60_000, staleAfterMs: 60 * 60_000 },
  "finance-report": { leaseMs: 5 * 60_000, staleAfterMs: 26 * 60 * 60_000 },
  "deletion-resume": { leaseMs: 5 * 60_000, staleAfterMs: 30 * 60_000 },
} as const;
export type BillingJob = keyof typeof BILLING_JOBS;
export type JobTrigger = "scheduled" | "manual";
export type JobStatus = "SUCCEEDED" | "FAILED" | "SKIPPED";
/** Completed history older than this is pruned by the runner itself (FAILED and ABANDONED rows are kept for review). */
export const JOB_HISTORY_KEEP_MS = 90 * 86_400_000;

export type JobOutcome = { ok: boolean; summary: Record<string, unknown>; errorCode?: string };
export type JobResult = { event: "billing_job"; job: BillingJob; trigger: JobTrigger; runId: string; status: JobStatus; startedAt: string; finishedAt: string; durationMs: number; abandoned: number; errorCode?: string; summary?: Record<string, unknown> };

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

type RunDeps = { clock?: () => Date; heartbeatMs?: number; leaseMs?: number; log?: (line: string) => void };

/**
 * Runs one job under its lease and records it. Never throws for a job failure: the result says FAILED (with a code) and the caller
 * exits non-zero. A database failure before the run is recorded does throw (the scheduler records the failed execution).
 */
export async function runScheduledJob(job: BillingJob, trigger: JobTrigger, work: (now: Date) => Promise<JobOutcome>, deps: RunDeps = {}): Promise<JobResult> {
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
  if (!(await acquireLease(JOB_DB_SLOT, runId, started, leaseMs))) {
    // Another billing job is using the database: give the job lease back at once and let the next schedule run it.
    await releaseJobLease(job, runId);
    await db.billingJobRun.create({ data: { id: runId, job, trigger, status: "SKIPPED", startedAt: started, heartbeatAt: started, finishedAt: started, durationMs: 0, errorCode: "DB_SLOT_HELD" } });
    return finish({ status: "SKIPPED", abandoned: 0, errorCode: "DB_SLOT_HELD" }, started);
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
      outcome = await work(started);
    } catch {
      outcome = { ok: false, summary: {}, errorCode: "EXCEPTION" }; // the message may hold data: reduced to a code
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
  return finish({ status, abandoned, ...(errorCode ? { errorCode } : {}), summary: outcome.summary }, end);
}

type Tx = Prisma.TransactionClient;

/**
 * Integrity check BILLING_JOB_STALE (read-only). Applies only to jobs that have run on a schedule at least once, so local and test
 * databases (manual runs or none) never report it. A job is stale when its last successful scheduled run is older than its
 * staleAfterMs, or when a run has stopped heartbeating for more than twice its lease without being closed.
 * Reconcile is the job that runs this check, so for reconcile a FINISHED run (SUCCEEDED or FAILED) proves it is alive: counting only
 * successes made it self-locking (7 December 2026: after a 6-hour platform gap, every run reported "reconcile is stale", failed, and so
 * stayed stale forever). Its failures are already reported by the job-failed alert, and a reconcile that stops running by the
 * reconcile-missed alert.
 */
export async function staleJobProblems(tx: Tx, now: Date): Promise<{ check: "BILLING_JOB_STALE"; ref: string }[]> {
  const rows = await tx.$queryRaw<{ job: string; first: Date; lastOk: Date | null; stuck: bigint }[]>`
    SELECT job, MIN("startedAt") AS first,
           MAX("startedAt") FILTER (WHERE status = 'SUCCEEDED' OR (job = 'reconcile' AND status = 'FAILED')) AS "lastOk",
           COUNT(*) FILTER (WHERE status = 'RUNNING' AND "heartbeatAt" < ${new Date(now.getTime() - 2 * 5 * 60_000)}) AS stuck
      FROM "BillingJobRun" WHERE "trigger" = 'scheduled' GROUP BY job`;
  const out: { check: "BILLING_JOB_STALE"; ref: string }[] = [];
  for (const r of rows) {
    if (!isBillingJob(r.job)) continue;
    const since = r.lastOk ?? r.first; // a job that has never succeeded is stale once its first scheduled run is that old
    if (now.getTime() - since.getTime() > BILLING_JOBS[r.job].staleAfterMs) out.push({ check: "BILLING_JOB_STALE", ref: r.job });
    if (Number(r.stuck) > 0) out.push({ check: "BILLING_JOB_STALE", ref: `${r.job}:stuck` });
  }
  return out;
}
