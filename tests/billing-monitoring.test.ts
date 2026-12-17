import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";

// Phase 3A (owner-approved 17 December 2026): billing job alert classification and severity, and the structured "billing_monitor"
// event (docs/ops/PHASE-3A-MONITORING-CLASSIFICATION-REPORT.md). These tests pin:
//  - each condition class (integrity, expected and unexpected refusals, recoverable, repeated and retried failures, contention,
//    persistent skips, configuration, Stripe and database connectivity, routine success) and its severity;
//  - the event schema (fields, sanitisation, platform execution id, versions);
//  - that classification is additive: statuses, exit codes, history rows and billing_job lines are exactly as before, and nothing
//    genuine can be suppressed (FAILED never below Sev2, unknown codes Sev1, Sev0–Sev2 always notify, monitoring errors are inert).
// Deterministic: injected clocks, fake work, a faked sandbox verification; the database is the isolated local test database.

const stripe = vi.hoisted(() => ({ ok: true, cause: null as null | string }));
vi.mock("@/modules/billing/staging-sandbox", async (importActual) => {
  const actual = await importActual<typeof import("@/modules/billing/staging-sandbox")>();
  return {
    ...actual,
    verifyStagingAccount: async (env: Record<string, string | undefined>) => actual.stagingOperationsCheck(env).ok && stripe.ok,
    stagingVerificationCause: () => (stripe.ok ? null : stripe.cause),
  };
});

import { runBillingJob } from "@/modules/billing/job-commands";
import { BILLING_JOBS, JOB_DB_SLOT, jobHistoryContext, type BillingJob, type JobOutcome } from "@/modules/billing/jobs";
import { classifyRun, errorCause, monitorEvent, notifies, PERSISTENT_FAILURES, PROBLEM_CLASSES, problemClass, refusalClass, summaryInputs, type ClassifyInput, type HistoryContext, type MonitorEvent } from "@/modules/billing/monitoring";
import { STAGING_ORIGIN } from "@/modules/billing/staging-sandbox";

const ROOT = path.resolve(__dirname, "..");
const SEC = 1000;
const MIN = 60 * SEC;
const T0 = new Date("2027-07-01T10:00:00.000Z");
const at = (ms: number) => new Date(T0.getTime() + ms);
const KEY = `rk_test_51UenarLaifZsdpf9${"Z".repeat(80)}`;
const STAGING = { NODE_ENV: "production", MAWICA_DEPLOY_ENV: "staging", NEXT_PUBLIC_SITE_URL: STAGING_ORIGIN, BETTER_AUTH_URL: STAGING_ORIGIN, STRIPE_SECRET_KEY: KEY, CONTAINER_APP_JOB_EXECUTION_NAME: "caj-mawica-stg-billing-reconcile-29960000" } as Record<string, string | undefined>;

const lines: string[] = [];
const log = (l: string) => { lines.push(l); };
const monitor = (): MonitorEvent => JSON.parse([...lines].reverse().find((l) => JSON.parse(l).event === "billing_monitor")!);
const jobLine = () => JSON.parse([...lines].reverse().find((l) => JSON.parse(l).event === "billing_job")!);
const clean = async () => { await db.$executeRaw`DELETE FROM "BillingJobRun"`; await db.$executeRaw`DELETE FROM "BillingJobLease"`; };
const rec = (job: BillingJob, startedAt: Date, status: "SUCCEEDED" | "FAILED" | "SKIPPED" | "ABANDONED", errorCode: string | null = null, durationMs = 2 * SEC) =>
  db.billingJobRun.create({ data: { job, trigger: "scheduled", status, startedAt, heartbeatAt: startedAt, finishedAt: new Date(startedAt.getTime() + durationMs), errorCode } });

/** Runs a job at a simulated time through the real command path (environment check, lease, history, both log lines). */
async function run(job: BillingJob, when: Date, outcome: JobOutcome | (() => never), env = STAGING) {
  vi.setSystemTime(when);
  return runBillingJob(job, "scheduled", { env, log, work: async () => (typeof outcome === "function" ? outcome() : outcome) });
}
const fakeStripeError = (type: string) => Object.assign(new Error("secret-looking message pi_123 cus_456 someone@example.com"), { type });

beforeEach(async () => { await clean(); lines.length = 0; stripe.ok = true; stripe.cause = null; vi.useFakeTimers({ toFake: ["Date"] }); });
afterAll(async () => { vi.useRealTimers(); await clean(); });

const H = (over: Partial<HistoryContext> = {}): HistoryContext => ({ consecutiveFailures: 0, consecutiveSkips: 0, previousStatus: "SUCCEEDED", previousErrorCode: null, previousStartedAgoMs: 15 * MIN, lastSuccessAgeMs: 15 * MIN, ...over });
const C = (over: Partial<ClassifyInput>): ClassifyInput => ({ job: "reconcile", intervalMs: BILLING_JOBS.reconcile.intervalMs, staleAfterMs: BILLING_JOBS.reconcile.staleAfterMs, outcome: "SUCCEEDED", history: H(), ...over });

// ----------------------------------------------------------------------------------------------------- 1. genuine integrity failures

describe("1. genuine integrity failures are classified by financial impact", () => {
  it("a duplicated purchase grant is a Sev0 financial incident; the run still FAILS and exits 1 exactly as before", async () => {
    const r = await run("reconcile", T0, { ok: false, summary: { steps: {}, problems: { DUPLICATE_PURCHASE_GRANT: 1 } }, errorCode: "INTEGRITY_PROBLEMS" });
    expect(r.exitCode).toBe(1);
    expect(jobLine()).toMatchObject({ event: "billing_job", status: "FAILED", errorCode: "INTEGRITY_PROBLEMS" });
    expect(monitor()).toMatchObject({ eventType: "FINANCIAL_INCONSISTENCY", severity: "Sev0", notify: true, problemCodes: ["DUPLICATE_PURCHASE_GRANT"], outcome: "FAILED" });
  });
  it("ledger drift is Sev1; an open dispute alone is a Sev2 finance matter, not an inconsistency; the worst code wins", () => {
    expect(classifyRun(C({ outcome: "FAILED", errorCode: "INTEGRITY_PROBLEMS", problemCounts: { LEDGER_DRIFT: 2 } }))).toMatchObject({ eventType: "FINANCIAL_INCONSISTENCY", severity: 1 });
    expect(classifyRun(C({ outcome: "FAILED", errorCode: "INTEGRITY_PROBLEMS", problemCounts: { DISPUTE_OPEN: 1 } }))).toMatchObject({ eventType: "FINANCIAL_MATTER_OPEN", severity: 2, notify: true });
    const mixed = classifyRun(C({ outcome: "FAILED", errorCode: "INTEGRITY_PROBLEMS", problemCounts: { DISPUTE_OPEN: 1, REFUND_STALE_AWAITING_PROVIDER: 1, CHECKOUT_PAYMENT_MISMATCH: 1 } }));
    expect(mixed).toMatchObject({ eventType: "FINANCIAL_INCONSISTENCY", severity: 0 });
    expect(mixed.problemCodes).toEqual(["CHECKOUT_PAYMENT_MISMATCH", "DISPUTE_OPEN", "REFUND_STALE_AWAITING_PROVIDER"]);
    expect(mixed.reasons).toHaveLength(3); // every code is reported, not only the headline
  });
  it("finance-report findings: a live-mode object outside production is Sev0, an amount mismatch Sev1, an unreadable charge Sev2 Stripe connectivity", () => {
    const f = (findings: Record<string, number>) => classifyRun(C({ job: "finance-report", intervalMs: BILLING_JOBS["finance-report"].intervalMs, staleAfterMs: BILLING_JOBS["finance-report"].staleAfterMs, outcome: "FAILED", errorCode: "FINANCE_FINDINGS", findings }));
    expect(f({ LIVE_MODE: 1 })).toMatchObject({ severity: 0, eventType: "FINANCIAL_INCONSISTENCY" });
    expect(f({ AMOUNT_MISMATCH: 1 })).toMatchObject({ severity: 1 });
    expect(f({ UNREADABLE: 3 })).toMatchObject({ severity: 2, eventType: "STRIPE_CONNECTIVITY" });
  });
  it("a stale job (missed successful completion) is Sev2, and Sev1 once it has lasted over twice its threshold or never succeeded", () => {
    const stale = (s: object) => classifyRun(C({ outcome: "FAILED", errorCode: "INTEGRITY_PROBLEMS", problemCounts: { BILLING_JOB_STALE: 1 }, staleJobs: [s] }));
    expect(stale({ job: "deletion-resume", reason: "NO_RECENT_SUCCESS", lastSuccessAgeMs: 55 * MIN, staleAfterMs: 50 * MIN })).toMatchObject({ eventType: "MISSED_COMPLETION", severity: 2 });
    expect(stale({ job: "deletion-resume", reason: "NO_RECENT_SUCCESS", lastSuccessAgeMs: 101 * MIN, staleAfterMs: 50 * MIN })).toMatchObject({ eventType: "MISSED_COMPLETION", severity: 1 });
    expect(stale({ job: "finance-report", reason: "NEVER_SUCCEEDED", lastSuccessAgeMs: null, staleAfterMs: 26 * 60 * MIN })).toMatchObject({ severity: 1 });
  });
});

// ----------------------------------------------------------------------------------------------------- 2. / 3. refusals

describe("2. expected safety refusals and 3. unexpected refusals", () => {
  it("production refusing while live payments are off in code (release gate E4 not passed) is an expected safety refusal: Sev3, no notification", () => {
    expect(refusalClass("PRODUCTION_LIVE_PAYMENTS_OFF", null, false)).toEqual({ type: "EXPECTED_SAFETY_REFUSAL", severity: 3 });
    const c = classifyRun(C({ outcome: "REFUSED", errorCode: "PRODUCTION_LIVE_PAYMENTS_OFF", livePaymentsOn: false, history: null }));
    expect(c).toMatchObject({ eventType: "EXPECTED_SAFETY_REFUSAL", severity: 3, notify: false });
    // the code string is the one job-commands produces from readiness.ts: pinned so a rename cannot silently make it "unexpected"
    expect(readFileSync(path.join(ROOT, "src/modules/billing/readiness.ts"), "utf8")).toMatch(/"LIVE_PAYMENTS_OFF"/);
    expect(readFileSync(path.join(ROOT, "src/modules/billing/job-commands.ts"), "utf8")).toContain("code: `PRODUCTION_${prod.reason}`");
  });
  it("the same code is NOT expected once live payments are on (that refusal would then mean something else is wrong)", () => {
    expect(refusalClass("PRODUCTION_LIVE_PAYMENTS_OFF", null, true)).toEqual({ type: "CONFIGURATION_MISMATCH", severity: 1 });
  });
  it("staging, approved to run: an unverifiable sandbox account is Sev1 configuration when Stripe answered, Sev2 connectivity when unreachable; exit 2 and no database rows either way", async () => {
    stripe.ok = false; stripe.cause = "MISMATCH";
    let r = await run("finance-report", T0, () => { throw new Error("must not run"); });
    expect(r.exitCode).toBe(2);
    expect(lines[0]).toBe(JSON.stringify({ event: "billing_job", job: "finance-report", trigger: "scheduled", status: "REFUSED", errorCode: "STAGING_ACCOUNT_UNVERIFIED" })); // unchanged line
    expect(monitor()).toMatchObject({ eventType: "CONFIGURATION_MISMATCH", severity: "Sev1", notify: true, outcome: "REFUSED", errorCause: null, problemCodes: ["STAGING_ACCOUNT_UNVERIFIED"] });
    expect(monitor().details.reasons.join(" ")).toContain("UNEXPECTED_REFUSAL");
    lines.length = 0; stripe.cause = "STRIPE_CONNECTION";
    r = await run("finance-report", T0, () => { throw new Error("must not run"); });
    expect(r.exitCode).toBe(2);
    expect(monitor()).toMatchObject({ eventType: "STRIPE_CONNECTIVITY", severity: "Sev2", errorCause: "STRIPE_CONNECTION", recovery: { status: "NOT_APPLICABLE" } });
    expect(await db.billingJobRun.count()).toBe(0);
    expect(await db.billingJobLease.count()).toBe(0);
  });
});

// ----------------------------------------------------------------------------------------------------- 4.–6. failures, retries

describe("4. single recoverable failures, 5. repeated failures and 6. successful retries", () => {
  it("one Stripe connection failure: Sev2 Stripe connectivity, recovery ONGOING, 1 of 3 before persistent; the message is never used", async () => {
    const r = await run("reconcile", T0, () => { throw fakeStripeError("StripeConnectionError"); });
    expect(r.exitCode).toBe(1);
    expect(jobLine()).toMatchObject({ status: "FAILED", errorCode: "EXCEPTION", errorCause: "STRIPE_CONNECTION" });
    expect(monitor()).toMatchObject({ eventType: "STRIPE_CONNECTIVITY", severity: "Sev2", notify: true, errorCause: "STRIPE_CONNECTION", recovery: { status: "ONGOING", consecutiveFailures: 1 }, retry: { isRetry: false, basis: "history" } });
    expect(lines.join("\n")).not.toMatch(/secret-looking|pi_123|cus_456|example\.com/);
  });
  it(`${PERSISTENT_FAILURES} consecutive failures (skips in between do not reset the count) become Sev1 persistent`, async () => {
    await rec("reconcile", at(-60 * MIN), "SUCCEEDED");
    await rec("reconcile", at(-30 * MIN), "FAILED", "EXCEPTION");
    await rec("reconcile", at(-20 * MIN), "SKIPPED", "DB_SLOT_HELD");
    await rec("reconcile", at(-15 * MIN), "FAILED", "EXCEPTION");
    const r = await run("reconcile", T0, () => { throw Object.assign(new Error("x"), { name: "PrismaClientKnownRequestError", code: "P1001" }); });
    expect(r.exitCode).toBe(1);
    expect(monitor()).toMatchObject({ eventType: "DATABASE_CONNECTIVITY", severity: "Sev1", recovery: { status: "ONGOING", consecutiveFailures: 3 } });
    expect(monitor().details.reasons.join(" ")).toContain("persistent (3 consecutive failures)");
  });
  it("no success for over twice the stale threshold is persistent even with fewer failures on record", () => {
    expect(classifyRun(C({ outcome: "FAILED", errorCode: "EXCEPTION", errorCause: "UNKNOWN", history: H({ consecutiveFailures: 0, lastSuccessAgeMs: 2 * BILLING_JOBS.reconcile.staleAfterMs + 1 }) }))).toMatchObject({ severity: 1, eventType: "EXECUTION_FAILURE" });
  });
  it("a platform retry that succeeds (~40 s after the failure) is RECOVERED at Sev3: visible, not a new notification", async () => {
    await rec("reconcile", at(-15 * MIN), "SUCCEEDED");
    await run("reconcile", T0, () => { throw fakeStripeError("StripeConnectionError"); });
    lines.length = 0;
    const r = await run("reconcile", at(40 * SEC), { ok: true, summary: { steps: {}, problems: {} } });
    expect(r.exitCode).toBe(0);
    expect(monitor()).toMatchObject({ eventType: "RECOVERED", severity: "Sev3", notify: false, retry: { isRetry: true }, recovery: { status: "RECOVERED", consecutiveFailures: 1 } });
  });
  it("a success at the next schedule after a failure is also RECOVERED, but not a retry", () => {
    const c = classifyRun(C({ outcome: "SUCCEEDED", history: H({ consecutiveFailures: 2, previousStatus: "FAILED", previousStartedAgoMs: 15 * MIN }) }));
    expect(c).toMatchObject({ eventType: "RECOVERED", severity: 3, retry: { isRetry: false }, recovery: { status: "RECOVERED", consecutiveFailures: 2 } });
  });
});

// ----------------------------------------------------------------------------------------------------- 7. / 8. contention and skips

describe("7. database lease contention and 8. persistent skipped executions", () => {
  it("one routine db-slot skip of a 15-minute job with a recent success: Sev3 contention, no notification, exit 0", async () => {
    await rec("deletion-resume", at(-15 * MIN), "SUCCEEDED");
    await db.billingJobLease.create({ data: { job: JOB_DB_SLOT, runId: "00000000-0000-4000-8000-000000000001", acquiredAt: T0, expiresAt: at(4 * MIN) } });
    const r = await run("deletion-resume", at(30 * SEC), { ok: true, summary: { resumed: 0 } });
    expect(r.exitCode).toBe(0);
    expect(jobLine()).toMatchObject({ status: "SKIPPED", errorCode: "DB_SLOT_HELD" });
    expect(monitor()).toMatchObject({ eventType: "LEASE_CONTENTION", severity: "Sev3", notify: false, outcome: "SKIPPED", problemCodes: ["DB_SLOT_HELD"], recovery: { consecutiveSkips: 1 } });
  });
  it("a skip that leaves no success inside the stale threshold at the next schedule is Sev2 REPEATED_SKIPS", async () => {
    await rec("deletion-resume", at(-40 * MIN), "SUCCEEDED");
    await rec("deletion-resume", at(-30 * MIN), "SKIPPED", "DB_SLOT_HELD");
    await rec("deletion-resume", at(-15 * MIN), "SKIPPED", "DB_SLOT_HELD");
    await db.billingJobLease.create({ data: { job: JOB_DB_SLOT, runId: "00000000-0000-4000-8000-000000000002", acquiredAt: T0, expiresAt: at(4 * MIN) } });
    await run("deletion-resume", at(30 * SEC), { ok: true, summary: { resumed: 0 } });
    expect(monitor()).toMatchObject({ eventType: "REPEATED_SKIPS", severity: "Sev2", notify: true, recovery: { status: "ONGOING", consecutiveSkips: 3 } });
  });
  it("any skip of the daily finance report is Sev2 (a skip means no report for a day); with history unavailable it is still Sev2", () => {
    const fin = { job: "finance-report" as const, intervalMs: BILLING_JOBS["finance-report"].intervalMs, staleAfterMs: BILLING_JOBS["finance-report"].staleAfterMs, outcome: "SKIPPED" as const, errorCode: "DB_SLOT_HELD" };
    expect(classifyRun(C({ ...fin, history: H({ lastSuccessAgeMs: 24 * 60 * MIN }) }))).toMatchObject({ eventType: "REPEATED_SKIPS", severity: 2 });
    expect(classifyRun(C({ ...fin, history: null }))).toMatchObject({ eventType: "REPEATED_SKIPS", severity: 2 });
    // and a 15-minute job with no history is not assumed at risk, but stays visible (Sev3)
    expect(classifyRun(C({ outcome: "SKIPPED", errorCode: "LEASE_HELD", history: null }))).toMatchObject({ eventType: "LEASE_CONTENTION", severity: 3 });
  });
});

// ----------------------------------------------------------------------------------------------------- 9. / 10. configuration, connectivity

describe("9. incorrect environment configuration and 10. Stripe and database connectivity", () => {
  it("a staging deployment with the wrong host is refused (exit 2) and classified Sev1 configuration mismatch", async () => {
    const r = await run("reconcile", T0, () => { throw new Error("must not run"); }, { ...STAGING, BETTER_AUTH_URL: "https://example.invalid" });
    expect(r.exitCode).toBe(2);
    expect(monitor()).toMatchObject({ eventType: "CONFIGURATION_MISMATCH", severity: "Sev1", problemCodes: ["STAGING_HOST"], environment: "staging" });
  });
  it("Stripe authentication or a missing key is configuration (Sev1); the catalogue/seed disagreement is configuration (Sev1)", () => {
    expect(classifyRun(C({ outcome: "FAILED", errorCode: "STEP_FAILED", failedSteps: { subscriptions: "STRIPE_AUTH" } }))).toMatchObject({ eventType: "CONFIGURATION_MISMATCH", severity: 1 });
    expect(classifyRun(C({ outcome: "FAILED", errorCode: "EXCEPTION", errorCause: "STRIPE_UNCONFIGURED" }))).toMatchObject({ eventType: "CONFIGURATION_MISMATCH", severity: 1 });
    expect(classifyRun(C({ outcome: "FAILED", errorCode: "INTEGRITY_PROBLEMS", problemCounts: { PLAN_CATALOGUE_MISMATCH: 1 } }))).toMatchObject({ eventType: "CONFIGURATION_MISMATCH", severity: 1 });
  });
  it("errorCause reads only an error's type, name and code: Stripe, Prisma, PostgreSQL and network errors are told apart", () => {
    expect(errorCause(fakeStripeError("StripeConnectionError"))).toBe("STRIPE_CONNECTION");
    expect(errorCause(fakeStripeError("StripeRateLimitError"))).toBe("STRIPE_RATE_LIMIT");
    expect(errorCause(fakeStripeError("StripeAuthenticationError"))).toBe("STRIPE_AUTH");
    expect(errorCause(fakeStripeError("StripePermissionError"))).toBe("STRIPE_AUTH");
    expect(errorCause(fakeStripeError("StripeAPIError"))).toBe("STRIPE_API");
    expect(errorCause(fakeStripeError("StripeInvalidRequestError"))).toBe("STRIPE_API");
    expect(errorCause(Object.assign(new Error("x"), { name: "StripeUnavailableError" }))).toBe("STRIPE_UNCONFIGURED");
    expect(errorCause(Object.assign(new Error("x"), { name: "PrismaClientInitializationError" }))).toBe("DATABASE_UNAVAILABLE");
    for (const code of ["P1001", "P1002", "P1008", "P1017", "P2024"]) expect(errorCause(Object.assign(new Error("x"), { name: "PrismaClientKnownRequestError", code }))).toBe("DATABASE_UNAVAILABLE");
    expect(errorCause(Object.assign(new Error("x"), { name: "PrismaClientKnownRequestError", code: "P2002" }))).toBe("DATABASE_QUERY");
    for (const code of ["08006", "57P01", "53300"]) expect(errorCause(Object.assign(new Error("x"), { code }))).toBe("DATABASE_UNAVAILABLE");
    expect(errorCause(Object.assign(new Error("x"), { code: "ECONNREFUSED" }))).toBe("NETWORK");
    expect(errorCause(new Error("database connection refused: ECONNREFUSED stripe"))).toBe("UNKNOWN"); // the message is never parsed
    expect(errorCause("boom")).toBe("UNKNOWN");
    expect(errorCause(null)).toBe("UNKNOWN");
  });
  it("a reconcile step that failed on the database is DATABASE_CONNECTIVITY; on Stripe, STRIPE_CONNECTIVITY; both at once report both", () => {
    const c = classifyRun(C({ outcome: "FAILED", errorCode: "STEP_FAILED", failedSteps: { refunds: "STRIPE_CONNECTION", integrity: "DATABASE_UNAVAILABLE" } }));
    expect(c.severity).toBe(2);
    expect(c.eventType).toBe("DATABASE_CONNECTIVITY"); // ranked first among equals: nothing can be reconciled without the database
    expect(c.reasons.join(" ")).toContain("STRIPE_CONNECTIVITY");
  });
  it("the runner itself failing (database unreachable before the run is recorded) is reported, history unknown, persistence never assumed low", () => {
    const ev = monitorEvent({ ...C({ outcome: "ERROR", errorCause: "DATABASE_UNAVAILABLE", history: null }), now: T0, env: STAGING, correlationId: null });
    expect(ev).toMatchObject({ eventType: "DATABASE_CONNECTIVITY", severity: "Sev2", notify: true, recovery: { status: "UNKNOWN", consecutiveFailures: null }, retry: { basis: "unavailable" } });
    expect(ev.details.reasons.join(" ")).toContain("history unavailable");
  });
  it("reconcile steps now carry a sanitised cause on failure (additive key; operations.ts)", () => {
    const src = readFileSync(path.join(ROOT, "src/modules/billing/operations.ts"), "utf8");
    expect(src).toContain("steps[name] = { failed: true, cause: errorCause(e) }");
    expect(src).toContain("steps.integrity = { failed: true, cause: errorCause(e) }");
    expect(summaryInputs({ steps: { refunds: { failed: true, cause: "STRIPE_CONNECTION" }, subscriptions: { checked: 2, errors: 1, outcomes: {} }, old: { failed: true } } })).toEqual({
      problemCounts: undefined, findings: undefined, failedSteps: { refunds: "STRIPE_CONNECTION", old: null }, stepErrors: { subscriptions: 1 },
    });
  });
});

// ----------------------------------------------------------------------------------------------------- 11. normal execution

describe("11. successful normal execution", () => {
  it("is Sev4 RUN_SUCCEEDED, no notification; the billing_job line is unchanged (no errorCause, same fields)", async () => {
    await rec("deletion-resume", at(-15 * MIN), "SUCCEEDED");
    const r = await run("deletion-resume", T0, { ok: true, summary: { resumed: 0 } });
    expect(r.exitCode).toBe(0);
    expect(Object.keys(jobLine()).sort()).toEqual(["abandoned", "durationMs", "event", "finishedAt", "job", "runId", "startedAt", "status", "summary", "trigger"]);
    expect(monitor()).toMatchObject({ eventType: "RUN_SUCCEEDED", severity: "Sev4", notify: false, outcome: "SUCCEEDED", correlationId: jobLine().runId, recovery: { status: "NOT_APPLICABLE", consecutiveFailures: 0 } });
    expect(lines).toHaveLength(2); // exactly one billing_job and one billing_monitor line per run
  });
});

// ----------------------------------------------------------------------------------------------------- 12. severity assignment

describe("12. correct severity assignment", () => {
  const read = (f: string) => readFileSync(path.join(ROOT, f), "utf8");
  it("every integrity check, reconciler problem and finance finding in the code is deliberately classified (none falls to the fail-safe default)", () => {
    const integrity = read("src/modules/billing/integrity.ts");
    const checks = [...integrity.slice(integrity.indexOf("const CHECKS"), integrity.indexOf("};", integrity.indexOf("const CHECKS"))).matchAll(/^\s{2}([A-Z_]+):/gm)].map((m) => m[1]);
    expect(checks.length).toBeGreaterThan(20);
    const union = (file: string, type: string, prefix: string) => [...(read(file).match(new RegExp(`export type ${type} = [^;]+`))![0].matchAll(/"([A-Z_]+)"/g))].map((m) => prefix + m[1]);
    const lifecycle = [...integrity.matchAll(/d\.problem === "([A-Z_]+)"/g)].map((m) => `LIFECYCLE_${m[1]}`);
    const codes = [
      ...checks, "LEDGER_DRIFT", "NOTIFICATION_SENT_EXTERNALLY", "PLAN_CATALOGUE_MISMATCH", "BILLING_JOB_STALE", ...lifecycle,
      ...union("src/modules/wallet/passes.ts", "PassDrift", "PASS_").filter((c) => c !== "PASS_"),
      ...union("src/modules/billing/refunds.ts", "RefundDrift", "REFUND_"),
      ...union("src/modules/billing/finance.ts", "FinancialFinding", "FINDING_"),
    ];
    const unclassified = codes.filter((c) => !(c in PROBLEM_CLASSES));
    expect(unclassified).toEqual([]);
    expect(lifecycle.length).toBe(4);
  });
  it("representative severities (the matrix in the Phase 3A report)", () => {
    const cases: [Partial<ClassifyInput>, number, string][] = [
      [{ outcome: "SUCCEEDED" }, 4, "RUN_SUCCEEDED"],
      [{ outcome: "SUCCEEDED", history: H({ consecutiveFailures: 1 }) }, 3, "RECOVERED"],
      [{ outcome: "SKIPPED", errorCode: "DB_SLOT_HELD" }, 3, "LEASE_CONTENTION"],
      [{ outcome: "REFUSED", errorCode: "PRODUCTION_LIVE_PAYMENTS_OFF" }, 3, "EXPECTED_SAFETY_REFUSAL"],
      [{ outcome: "FAILED", errorCode: "EXCEPTION", errorCause: "STRIPE_CONNECTION" }, 2, "STRIPE_CONNECTIVITY"],
      [{ outcome: "FAILED", errorCode: "EXCEPTION", errorCause: "DATABASE_UNAVAILABLE" }, 2, "DATABASE_CONNECTIVITY"],
      [{ outcome: "FAILED", errorCode: "LEASE_LOST" }, 2, "EXECUTION_FAILURE"],
      [{ outcome: "FAILED", errorCode: "INTEGRITY_PROBLEMS", problemCounts: { REFUND_SUBMISSION_UNCONFIRMED: 1 } }, 2, "INTEGRITY_FAILURE"],
      [{ outcome: "FAILED", errorCode: "INTEGRITY_PROBLEMS", problemCounts: { DELIVERY_STUCK_PROCESSING: 1 } }, 2, "INTEGRITY_FAILURE"],
      [{ outcome: "REFUSED", errorCode: "STAGING_KEY" }, 1, "CONFIGURATION_MISMATCH"],
      [{ outcome: "REFUSED", errorCode: "LIVE_PAYMENTS" }, 1, "CONFIGURATION_MISMATCH"],
      [{ outcome: "FAILED", errorCode: "INTEGRITY_PROBLEMS", problemCounts: { CHECKOUT_PAID_NOT_FULFILLED: 1 } }, 1, "FINANCIAL_INCONSISTENCY"],
      [{ outcome: "FAILED", errorCode: "INTEGRITY_PROBLEMS", problemCounts: { SUBSCRIPTION_CHECKOUT_OWNER_MISMATCH: 1 } }, 0, "FINANCIAL_INCONSISTENCY"],
      [{ outcome: "FAILED", errorCode: "INTEGRITY_PROBLEMS", problemCounts: { DELETED_USER_PRESENT: 1 } }, 0, "FINANCIAL_INCONSISTENCY"],
    ];
    for (const [input, severity, type] of cases) expect(classifyRun(C(input)), JSON.stringify(input)).toMatchObject({ severity, eventType: type });
  });
  it("the 14 December 2026 pattern (one routine skip, then BILLING_JOB_STALE at exactly the threshold) is no longer reported as an integrity failure", () => {
    // Phase 2 removed the false stale itself; if a genuine stale occurs, monitoring now names it a missed completion, not financial
    const c = classifyRun(C({ outcome: "FAILED", errorCode: "INTEGRITY_PROBLEMS", problemCounts: { BILLING_JOB_STALE: 1 }, staleJobs: [{ job: "deletion-resume", reason: "NO_RECENT_SUCCESS", lastSuccessAgeMs: 51 * MIN, staleAfterMs: 50 * MIN, consecutiveSkips: 2, contention: "DB_SLOT_HELD" }] }));
    expect(c).toMatchObject({ eventType: "MISSED_COMPLETION", severity: 2 });
    expect(c.eventType).not.toBe("FINANCIAL_INCONSISTENCY");
  });
});

describe("12b. PG2D dispute integrity checks (owner-approved severities, 17 Dec 2026)", () => {
  it("DISPUTE_REVIEW_REQUIRED is a Sev2 open finance matter; DISPUTE_PASS_MISMATCH is a Sev1 financial inconsistency; a Sev0 code alongside still wins", () => {
    expect(problemClass("DISPUTE_REVIEW_REQUIRED")).toEqual({ type: "FINANCIAL_MATTER_OPEN", severity: 2 });
    expect(problemClass("DISPUTE_PASS_MISMATCH")).toEqual({ type: "FINANCIAL_INCONSISTENCY", severity: 1 });
    expect(classifyRun(C({ outcome: "FAILED", errorCode: "INTEGRITY_PROBLEMS", problemCounts: { DISPUTE_REVIEW_REQUIRED: 1 } }))).toMatchObject({ eventType: "FINANCIAL_MATTER_OPEN", severity: 2, notify: true });
    expect(classifyRun(C({ outcome: "FAILED", errorCode: "INTEGRITY_PROBLEMS", problemCounts: { DISPUTE_PASS_MISMATCH: 1, DISPUTE_REVIEW_REQUIRED: 1 } }))).toMatchObject({ eventType: "FINANCIAL_INCONSISTENCY", severity: 1 });
    expect(classifyRun(C({ outcome: "FAILED", errorCode: "INTEGRITY_PROBLEMS", problemCounts: { DISPUTE_PASS_MISMATCH: 1, DUPLICATE_REFUND_EFFECT: 1 } }))).toMatchObject({ eventType: "FINANCIAL_INCONSISTENCY", severity: 0 });
  });
});

// ----------------------------------------------------------------------------------------------------- 13. event output

describe("13. structured event output", () => {
  it("has exactly the schema's fields; the platform execution id and validated versions are copied; nothing else from the environment", () => {
    const ev = monitorEvent({ ...C({ outcome: "FAILED", errorCode: "INTEGRITY_PROBLEMS", problemCounts: { LEDGER_DRIFT: 1 } }), now: T0, correlationId: "1b4e28ba-2fa1-4d2b-883f-0016d3cca427", durationMs: 9300,
      env: { ...STAGING, MAWICA_RELEASE_SHA: "ca6f790d2fc6", MAWICA_APP_RELEASE_SHA: "1f60d2cd7ba6dff4f5c9352cf252bbab56bef208", STRIPE_SECRET_KEY: KEY } });
    expect(Object.keys(ev).sort()).toEqual(["appVersion", "correlationId", "details", "environment", "errorCause", "errorCode", "event", "eventType", "executionId", "job", "jobsVersion", "notify", "outcome", "problemCodes", "recovery", "retry", "schemaVersion", "service", "severity", "timestamp"]);
    expect(ev).toMatchObject({ event: "billing_monitor", schemaVersion: 1, timestamp: T0.toISOString(), environment: "staging", service: "billing-jobs", job: "reconcile", executionId: "caj-mawica-stg-billing-reconcile-29960000", correlationId: "1b4e28ba-2fa1-4d2b-883f-0016d3cca427", jobsVersion: "ca6f790d2fc6", appVersion: "1f60d2cd7ba6dff4f5c9352cf252bbab56bef208", details: { problemCounts: { LEDGER_DRIFT: 1 }, durationMs: 9300 } });
    expect(JSON.stringify(ev)).not.toContain(KEY.slice(0, 20));
  });
  it("drops malformed execution ids and versions (no injection into the log), and an unknown environment is 'unknown'", () => {
    const ev = monitorEvent({ ...C({}), now: T0, correlationId: null, env: { MAWICA_DEPLOY_ENV: "qa", CONTAINER_APP_JOB_EXECUTION_NAME: "bad name\n\"x\"", MAWICA_RELEASE_SHA: "main; rm -rf", MAWICA_APP_RELEASE_SHA: "" } });
    expect(ev).toMatchObject({ environment: "unknown", executionId: null, jobsVersion: null, appVersion: null });
  });
  it("never carries problem references, customer data or raw payloads: stale details keep only names, reasons, ages and counts", () => {
    const ev = monitorEvent({ ...C({ outcome: "FAILED", errorCode: "INTEGRITY_PROBLEMS", problemCounts: { BILLING_JOB_STALE: 1 },
      staleJobs: [{ job: "deletion-resume", reason: "NO_RECENT_SUCCESS", lastSuccessAgeMs: 55 * MIN, staleAfterMs: 50 * MIN, consecutiveSkips: 1, contention: "DB_SLOT_HELD", ref: ["acct", "secret"].join("_"), lastRunId: "00000000-0000-4000-8000-00000000abcd", email: "someone@example.com" } as never] }), now: T0, correlationId: null, env: STAGING });
    const s = JSON.stringify(ev);
    expect(s).not.toMatch(new RegExp(["acct", "secret"].join("_") + String.raw`|abcd|example\.com|"ref"|lastRunId`));
    expect(ev.details.staleJobs).toEqual([{ job: "deletion-resume", reason: "NO_RECENT_SUCCESS", lastSuccessAgeMs: 55 * MIN, staleAfterMs: 50 * MIN, consecutiveSkips: 1, contention: "DB_SLOT_HELD" }]);
  });
  it("jobHistoryContext reads counts, statuses and times only, excludes the current run and RUNNING rows", async () => {
    await rec("reconcile", at(-50 * MIN), "SUCCEEDED");
    await rec("reconcile", at(-45 * MIN), "FAILED", "EXCEPTION");
    await rec("reconcile", at(-30 * MIN), "ABANDONED", "LEASE_EXPIRED");
    await rec("reconcile", at(-15 * MIN), "SKIPPED", "DB_SLOT_HELD");
    await db.billingJobRun.create({ data: { job: "reconcile", trigger: "scheduled", status: "RUNNING", startedAt: at(-1 * MIN), heartbeatAt: at(-1 * MIN) } });
    const h = await jobHistoryContext(db, "reconcile", null, T0);
    expect(h).toEqual({ consecutiveFailures: 2, consecutiveSkips: 1, previousStatus: "SKIPPED", previousErrorCode: "DB_SLOT_HELD", previousStartedAgoMs: 15 * MIN, lastSuccessAgeMs: 50 * MIN - 2 * SEC });
  });
});

// ----------------------------------------------------------------------------------------------------- 14. no accidental suppression

describe("14. protection against accidental suppression of genuine incidents", () => {
  const ERROR_CODES = ["INTEGRITY_PROBLEMS", "STEP_FAILED", "FINANCE_FINDINGS", "EXCEPTION", "LEASE_LOST", "FAILED", "SOMETHING_NEW", undefined];
  it("a FAILED run is never below Sev2 and always notifies, whatever its code, cause, problems or history", () => {
    for (const errorCode of ERROR_CODES) for (const history of [null, H(), H({ consecutiveFailures: 0, lastSuccessAgeMs: 1 })]) for (const problemCounts of [undefined, {}, { DISPUTE_OPEN: 1 }] as (Record<string, number> | undefined)[]) {
      const c = classifyRun(C({ outcome: "FAILED", errorCode, history, problemCounts }));
      expect(c.severity, JSON.stringify({ errorCode, history, problemCounts })).toBeLessThanOrEqual(2);
      expect(c.notify).toBe(true);
    }
  });
  it("an unclassified problem code is fail-safe Sev1 (never ignored); an unknown refusal code is Sev1", () => {
    expect(problemClass("A_BRAND_NEW_CHECK")).toEqual({ type: "FINANCIAL_INCONSISTENCY", severity: 1 });
    const c = classifyRun(C({ outcome: "FAILED", errorCode: "INTEGRITY_PROBLEMS", problemCounts: { A_BRAND_NEW_CHECK: 1 } }));
    expect(c).toMatchObject({ severity: 1, notify: true });
    expect(c.reasons.join(" ")).toContain("unclassified code: fail-safe Sev1");
    expect(classifyRun(C({ outcome: "REFUSED", errorCode: "SOME_FUTURE_REFUSAL", history: null }))).toMatchObject({ severity: 1, notify: true });
  });
  it("a successful run that still reports a problem is classified by the problem, not as routine success", () => {
    expect(classifyRun(C({ outcome: "SUCCEEDED", problemCounts: { LEDGER_DRIFT: 1 } }))).toMatchObject({ severity: 1, notify: true });
  });
  it("Sev0–Sev2 always notify, Sev3–Sev4 never; only expected refusals, contention and successes may be Sev3/4", () => {
    expect([0, 1, 2, 3, 4].map((s) => notifies(s as 0))).toEqual([true, true, true, false, false]);
    expect(Object.values(PROBLEM_CLASSES).every((v) => v.severity <= 2)).toBe(true); // no integrity problem or finding is ever Sev3/4
  });
  it("monitoring failures are inert: a throwing history read leaves the status, exit code and billing_job line unchanged (persistence reported unknown)", async () => {
    vi.setSystemTime(T0);
    const r = await runBillingJob("reconcile", "scheduled", { env: STAGING, log, history: async () => { throw new Error("db down"); }, work: async () => ({ ok: false, summary: { steps: {}, problems: { LEDGER_DRIFT: 1 } }, errorCode: "INTEGRITY_PROBLEMS" }) });
    expect(r.exitCode).toBe(1);
    expect(jobLine()).toMatchObject({ status: "FAILED", errorCode: "INTEGRITY_PROBLEMS" });
    expect(lines.filter((l) => JSON.parse(l).event === "billing_job")).toHaveLength(1);
    expect(monitor()).toMatchObject({ eventType: "FINANCIAL_INCONSISTENCY", severity: "Sev1", recovery: { status: "UNKNOWN", consecutiveFailures: null } });
  });
  it("a history read that returns null (unreachable database) still produces the event with recovery UNKNOWN", async () => {
    vi.setSystemTime(T0);
    await runBillingJob("reconcile", "scheduled", { env: STAGING, log, history: async () => null, work: async () => ({ ok: false, summary: { steps: { refunds: { failed: true, cause: "DATABASE_UNAVAILABLE" } }, problems: {} }, errorCode: "STEP_FAILED" }) });
    expect(monitor()).toMatchObject({ eventType: "DATABASE_CONNECTIVITY", severity: "Sev2", recovery: { status: "UNKNOWN" }, retry: { basis: "unavailable" } });
  });
  it("the existing Azure Monitor rules still match every FAILED and REFUSED billing_job line (Phase 3A does not change the live rules)", () => {
    const jobs = JSON.parse(readFileSync(path.join(ROOT, "infra/staging/jobs.json"), "utf8"));
    expect(jobs.variables.failedQuery).toContain(`Log_s has '"event":"billing_job"'`);
    expect(jobs.variables.failedQuery).toContain(`'"status":"FAILED"'`);
    expect(jobs.variables.failedQuery).toContain(`'"status":"REFUSED"'`);
    // the monitor line never contains the billing_job marker, so the rule can neither double-count nor be satisfied by it
    const ev = JSON.stringify(monitorEvent({ ...C({ outcome: "FAILED", errorCode: "EXCEPTION" }), now: T0, correlationId: null, env: STAGING }));
    expect(ev).not.toContain(`"event":"billing_job"`);
    expect(ev).not.toContain(`"status":"FAILED"`);
  });
});
