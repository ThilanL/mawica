import "server-only";
import { PAYMENT_GATES } from "@/modules/billing/flags";
import { BILLING_JOBS, runScheduledJob, type BillingJob, type JobContext, type JobOutcome, type JobResult, type JobTrigger } from "@/modules/billing/jobs";
import { purchaseRuntimeAllowed } from "@/modules/billing/purchase-gate";
import { productionEnvironmentCheck, verifyProductionAccount } from "@/modules/billing/readiness";
import { monitorEvent, summaryInputs, type ClassifyInput, type ErrorCause, type HistoryContext, type Outcome } from "@/modules/billing/monitoring";
import { stagingOperationsCheck, stagingVerificationCause, verifyStagingAccount } from "@/modules/billing/staging-sandbox";

/**
 * C-3 / C-5: the environments a billing job may run in, and the work each job does. Used by scripts/billing-reconcile.mts
 * (--scheduled) and scripts/billing-job.mts (the Container Apps job entry point, infra/staging/jobs.json).
 *
 *  - local   (MAWICA_DEPLOY_ENV unset or "local"): not a production build; jobs that call Stripe need the local sandbox runtime guard
 *            (restricted sandbox key, live payments off). Unchanged local behaviour.
 *  - staging (MAWICA_DEPLOY_ENV "staging"): the staging operations conditions (staging-sandbox.ts 1–4: staging host, restricted key
 *            of the authoritative sandbox, live payments off, no test-only switch) AND the authoritative-account verification. The
 *            purchase switch is NOT required: reconciliation and deletion must keep running while purchasing is closed.
 *  - production (P2B): the shared live readiness (readiness.ts) AND Stripe's authenticated confirmation of the live account. Deploying
 *            the production jobs still needs the owner's separate approval (P2D); this only makes the code able to run there.
 *  - anything else: refused.
 * The checks read only the process's own environment; a refused job exits 2 before touching the database.
 */

type Env = Record<string, string | undefined>;
export type JobEnvCheck = { ok: true; deploy: "local" | "staging" | "production" } | { ok: false; code: string; message: string };

const NEEDS_STRIPE_LOCALLY: Record<BillingJob, boolean> = { reconcile: true, "finance-report": true, "deletion-resume": false };

/** Synchronous part (no Stripe call). */
export function jobEnvironmentCheck(job: BillingJob, env: Env = process.env): JobEnvCheck {
  const deploy = env.MAWICA_DEPLOY_ENV?.trim() || "local";
  // P2B: production runs only on the shared live readiness (key, live account config, live payments on in code). Like staging it
  // never needs the purchase switch or any product's prices: reconciliation, refunds and deletion must keep running while sales close.
  if (deploy === "production") {
    const prod = productionEnvironmentCheck(env);
    if (!prod.ok) return { ok: false, code: `PRODUCTION_${prod.reason}`, message: `Refusing: the production billing conditions do not hold (${prod.reason}).` };
    return { ok: true, deploy: "production" };
  }
  if (PAYMENT_GATES.livePayments) return { ok: false, code: "LIVE_PAYMENTS", message: "Refusing: live payments are on outside production." };
  if (deploy === "local") {
    if (env.NODE_ENV === "production") return { ok: false, code: "PRODUCTION_BUILD", message: "Refusing: a production build is not the local sandbox; set MAWICA_DEPLOY_ENV=staging on the staging deployment." };
    if (NEEDS_STRIPE_LOCALLY[job] && !purchaseRuntimeAllowed(env)) return { ok: false, code: "LOCAL_KEY", message: "Refusing: STRIPE_SECRET_KEY is not a restricted sandbox key." };
    return { ok: true, deploy: "local" };
  }
  if (deploy === "staging") {
    const ops = stagingOperationsCheck(env);
    if (!ops.ok) return { ok: false, code: `STAGING_${ops.reason}`, message: `Refusing: the staging conditions do not hold (${ops.reason}).` };
    return { ok: true, deploy: "staging" };
  }
  return { ok: false, code: "ENVIRONMENT_NOT_APPROVED", message: "Refusing: scheduled billing jobs are approved for the local sandbox and staging only." };
}

/** Full check: in staging also verifies, against Stripe (read-only), that the key belongs to the authoritative sandbox. */
export async function verifyJobEnvironment(job: BillingJob, env: Env = process.env): Promise<JobEnvCheck> {
  const c = jobEnvironmentCheck(job, env);
  if (!c.ok || c.deploy === "local") return c;
  if (c.deploy === "production") {
    if (!(await verifyProductionAccount(env))) return { ok: false, code: "PRODUCTION_ACCOUNT_UNVERIFIED", message: "Refusing: Stripe did not confirm the configured live account for this key." };
    return c;
  }
  if (!(await verifyStagingAccount(env))) return { ok: false, code: "STAGING_ACCOUNT_UNVERIFIED", message: "Refusing: the Stripe key could not be verified as the authoritative sandbox." };
  return c;
}

/**
 * The work of each job. Summaries hold counts only, plus, when reconciliation reports BILLING_JOB_STALE, `staleJobs`: per stale job its
 * name, problem reference, last successful completion, its age, the threshold, the expected interval, the last run's status, error code
 * and id, consecutive skips and their contention reason, and `correlationId` (this reconcile run). Job names, times and run ids only.
 */
export async function jobWork(job: BillingJob, now: Date, ctx?: JobContext): Promise<JobOutcome> {
  if (job === "reconcile") {
    const { runBillingReconciliation } = await import("@/modules/billing/operations");
    const r = await runBillingReconciliation({ now });
    const failed = Object.values(r.steps).some((s) => "failed" in s || ("errors" in s && s.errors > 0));
    const summary: Record<string, unknown> = { steps: r.steps, problems: r.problemCounts };
    if (r.problemCounts.BILLING_JOB_STALE) summary.staleJobs = await staleJobsSummary(now, ctx);
    return { ok: !failed && r.problems.length === 0, summary, ...(failed ? { errorCode: "STEP_FAILED" } : r.problems.length ? { errorCode: "INTEGRITY_PROBLEMS" } : {}) };
  }
  if (job === "finance-report") {
    const { stripeFinancialReport } = await import("@/modules/billing/finance");
    const r = await stripeFinancialReport();
    const findings: Record<string, number> = {};
    for (const f of r.findings) findings[f.finding] = (findings[f.finding] ?? 0) + 1;
    return { ok: r.findings.length === 0, summary: { checked: r.checked, findings }, ...(r.findings.length ? { errorCode: "FINANCE_FINDINGS" } : {}) };
  }
  const { resumeDeletions } = await import("@/modules/account/deletion");
  return { ok: true, summary: { resumed: await resumeDeletions(now) } };
}

/** Diagnostics for the stale jobs (read-only). A failure here never changes the run's verdict: it is reported as unavailable. */
async function staleJobsSummary(now: Date, ctx?: JobContext): Promise<unknown> {
  try {
    const { db } = await import("@/lib/db");
    const { staleJobDiagnostics } = await import("@/modules/billing/jobs");
    return (await staleJobDiagnostics(db, now)).map((d) => ({ ...d, correlationId: ctx?.runId ?? null }));
  } catch {
    return { unavailable: true, correlationId: ctx?.runId ?? null };
  }
}

/** Exit code for a job result: 0 succeeded or skipped (another run holds the lease), 1 failed. Refusals exit 2 (before any run). */
export function jobExitCode(r: JobResult): 0 | 1 {
  return r.status === "FAILED" ? 1 : 0;
}

/**
 * Phase 3A: prints the run's structured monitoring event ("billing_monitor", src/modules/billing/monitoring.ts) after its billing_job
 * line. Never affects the run: any error building or printing it is swallowed, and the run's status and exit code are already decided.
 */
type MonitorDeps = { env: Env; log: (line: string) => void; history?: (job: BillingJob, runId: string | null, now: Date) => Promise<HistoryContext | null> };
async function readHistory(job: BillingJob, runId: string | null, now: Date): Promise<HistoryContext | null> {
  try {
    const { db } = await import("@/lib/db");
    const { jobHistoryContext } = await import("@/modules/billing/jobs");
    return await jobHistoryContext(db, job, runId, now);
  } catch {
    return null; // unreachable database: persistence is then reported as unknown, never as low
  }
}
async function emitMonitor(job: BillingJob, outcome: Outcome, deps: MonitorDeps, extra: Partial<ClassifyInput> & { runId?: string | null; startedAt?: string; durationMs?: number; slotWaitMs?: number; readHistory?: boolean }): Promise<void> {
  try {
    const now = extra.startedAt ? new Date(extra.startedAt) : new Date();
    let history: HistoryContext | null = null;
    if (extra.readHistory !== false) {
      try { history = await (deps.history ?? readHistory)(job, extra.runId ?? null, now); } catch { history = null; } // unknown, never low
    }
    const ev = monitorEvent({
      job, intervalMs: BILLING_JOBS[job].intervalMs, staleAfterMs: BILLING_JOBS[job].staleAfterMs, outcome, livePaymentsOn: PAYMENT_GATES.livePayments,
      history, now, env: deps.env, correlationId: extra.runId ?? null, durationMs: extra.durationMs, slotWaitMs: extra.slotWaitMs,
      errorCode: extra.errorCode ?? null, errorCause: extra.errorCause ?? null,
      problemCounts: extra.problemCounts, findings: extra.findings, failedSteps: extra.failedSteps, stepErrors: extra.stepErrors, staleJobs: extra.staleJobs,
    });
    deps.log(JSON.stringify(ev));
  } catch {
    /* monitoring must never change a billing run */
  }
}

/** Checks the environment, then runs the job under its lease with history. Returns the exit code. */
export async function runBillingJob(job: BillingJob, trigger: JobTrigger, opts: { env?: Env; log?: (line: string) => void; work?: typeof jobWork; history?: MonitorDeps["history"] } = {}): Promise<{ exitCode: 0 | 1 | 2; result?: JobResult; refusal?: JobEnvCheck }> {
  const log = opts.log ?? ((line: string) => process.stdout.write(`${line}\n`));
  const env = opts.env ?? process.env;
  const mon: MonitorDeps = { env, log, history: opts.history };
  const check = await verifyJobEnvironment(job, env);
  if (!check.ok) {
    log(JSON.stringify({ event: "billing_job", job, trigger, status: "REFUSED", errorCode: check.code }));
    const vc = check.code === "STAGING_ACCOUNT_UNVERIFIED" ? stagingVerificationCause(env) : null;
    // A refused job may be refused because its environment is wrong: its history is not read (nothing about the database is trusted).
    await emitMonitor(job, "REFUSED", mon, { errorCode: check.code, errorCause: vc && vc !== "MISMATCH" ? (vc as ErrorCause) : null, readHistory: false });
    return { exitCode: 2, refusal: check };
  }
  const work = opts.work ?? jobWork;
  let result: JobResult;
  try {
    result = await runScheduledJob(job, trigger, (now, ctx) => work(job, now, ctx), { log, leaseMs: BILLING_JOBS[job].leaseMs });
  } catch (e) {
    // The runner could not record the run (e.g. the database is unreachable). Unchanged behaviour: the error propagates and the
    // platform records a failed execution. Phase 3A adds a sanitised event first, so the cause is visible without the stack trace.
    const { errorCause } = await import("@/modules/billing/monitoring");
    await emitMonitor(job, "ERROR", mon, { errorCause: errorCause(e), readHistory: false });
    throw e;
  }
  await emitMonitor(job, result.status, mon, {
    runId: result.runId, startedAt: result.startedAt, durationMs: result.durationMs, slotWaitMs: result.slotWaitMs,
    errorCode: result.errorCode ?? null, errorCause: result.errorCause ?? null, ...summaryInputs(result.summary),
  });
  return { exitCode: jobExitCode(result), result };
}
