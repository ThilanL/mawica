import "server-only";
import { PAYMENT_GATES } from "@/modules/billing/flags";
import { BILLING_JOBS, runScheduledJob, type BillingJob, type JobOutcome, type JobResult, type JobTrigger } from "@/modules/billing/jobs";
import { purchaseRuntimeAllowed } from "@/modules/billing/purchase-gate";
import { stagingOperationsCheck, verifyStagingAccount } from "@/modules/billing/staging-sandbox";

/**
 * C-3 / C-5: the environments a billing job may run in, and the work each job does. Used by scripts/billing-reconcile.mts
 * (--scheduled) and scripts/billing-job.mts (the Container Apps job entry point, infra/staging/jobs.json).
 *
 *  - local   (MAWICA_DEPLOY_ENV unset or "local"): not a production build; jobs that call Stripe need the local sandbox runtime guard
 *            (restricted sandbox key, live payments off). Unchanged local behaviour.
 *  - staging (MAWICA_DEPLOY_ENV "staging"): the staging operations conditions (staging-sandbox.ts 1–4: staging host, restricted key
 *            of the authoritative sandbox, live payments off, no test-only switch) AND the authoritative-account verification. The
 *            purchase switch is NOT required: reconciliation and deletion must keep running while purchasing is closed.
 *  - anything else (production included): refused. Scheduled billing jobs in production need their own approval (release gate E4).
 * The checks read only the process's own environment; a refused job exits 2 before touching the database.
 */

type Env = Record<string, string | undefined>;
export type JobEnvCheck = { ok: true; deploy: "local" | "staging" } | { ok: false; code: string; message: string };

const NEEDS_STRIPE_LOCALLY: Record<BillingJob, boolean> = { reconcile: true, "finance-report": true, "deletion-resume": false };

/** Synchronous part (no Stripe call). */
export function jobEnvironmentCheck(job: BillingJob, env: Env = process.env): JobEnvCheck {
  if (PAYMENT_GATES.livePayments) return { ok: false, code: "LIVE_PAYMENTS", message: "Refusing: live payments are on." };
  const deploy = env.MAWICA_DEPLOY_ENV?.trim() || "local";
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
  if (!(await verifyStagingAccount(env))) return { ok: false, code: "STAGING_ACCOUNT_UNVERIFIED", message: "Refusing: the Stripe key could not be verified as the authoritative sandbox." };
  return c;
}

/** The work of each job. Summaries hold counts only. */
export async function jobWork(job: BillingJob, now: Date): Promise<JobOutcome> {
  if (job === "reconcile") {
    const { runBillingReconciliation } = await import("@/modules/billing/operations");
    const r = await runBillingReconciliation({ now });
    const failed = Object.values(r.steps).some((s) => "failed" in s || ("errors" in s && s.errors > 0));
    return { ok: !failed && r.problems.length === 0, summary: { steps: r.steps, problems: r.problemCounts }, ...(failed ? { errorCode: "STEP_FAILED" } : r.problems.length ? { errorCode: "INTEGRITY_PROBLEMS" } : {}) };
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

/** Exit code for a job result: 0 succeeded or skipped (another run holds the lease), 1 failed. Refusals exit 2 (before any run). */
export function jobExitCode(r: JobResult): 0 | 1 {
  return r.status === "FAILED" ? 1 : 0;
}

/** Checks the environment, then runs the job under its lease with history. Returns the exit code. */
export async function runBillingJob(job: BillingJob, trigger: JobTrigger, opts: { env?: Env; log?: (line: string) => void; work?: typeof jobWork } = {}): Promise<{ exitCode: 0 | 1 | 2; result?: JobResult; refusal?: JobEnvCheck }> {
  const log = opts.log ?? ((line: string) => process.stdout.write(`${line}\n`));
  const check = await verifyJobEnvironment(job, opts.env ?? process.env);
  if (!check.ok) {
    log(JSON.stringify({ event: "billing_job", job, trigger, status: "REFUSED", errorCode: check.code }));
    return { exitCode: 2, refusal: check };
  }
  const work = opts.work ?? jobWork;
  const result = await runScheduledJob(job, trigger, (now) => work(job, now), { log, leaseMs: BILLING_JOBS[job].leaseMs });
  return { exitCode: jobExitCode(result), result };
}
