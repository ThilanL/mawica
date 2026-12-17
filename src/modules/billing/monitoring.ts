/**
 * Phase 3A (owner-approved 17 December 2026): classification and severity of scheduled billing job outcomes, and the structured
 * monitoring event ("billing_monitor") printed beside each run's existing "billing_job" line.
 *
 * Additive only. This module never changes a run's status, exit code, lease, history row or any safety guard: a FAILED run still exits
 * 1 and a REFUSED run still exits 2, so the existing Azure Monitor rule keeps firing exactly as before. It adds a classification so the
 * Phase 3B alert rules can tell a genuine financial incident from routine contention, and it never downgrades what it does not know:
 * an unknown problem code, error code or refusal is classified at Sev1 (fail safe), never ignored.
 *
 * Severity model (docs/ops/PHASE-3A-MONITORING-CLASSIFICATION-REPORT.md §4):
 *   Sev0  confirmed critical financial integrity or security incident (money or value moved wrongly, cross-account or ownership
 *         mismatch, financial record loss, deleted personal data still present, live-mode objects outside production)
 *   Sev1  persistent billing failure, major configuration failure, financial inconsistency, significant processing interruption
 *   Sev2  actionable operational failure or unexpected refusal requiring investigation
 *   Sev3  recoverable condition, expected contention or expected safety refusal: visible, no immediate notification
 *   Sev4  routine successful execution and diagnostic information
 * Severity follows impact, persistence (consecutive failures, skips and the age of the last success) and recovery, not the mere presence
 * of an error string. Nothing here reads customer data: problem references (record ids) are never included, only codes and counts.
 */
import type { BillingJob } from "./jobs";

export const MONITOR_SCHEMA_VERSION = 1;
export type Severity = 0 | 1 | 2 | 3 | 4;
export type Outcome = "SUCCEEDED" | "FAILED" | "SKIPPED" | "REFUSED" | "ERROR";
export type EventType =
  | "RUN_SUCCEEDED"
  | "RECOVERED"
  | "FINANCIAL_INCONSISTENCY"
  | "INTEGRITY_FAILURE"
  | "FINANCIAL_MATTER_OPEN"
  | "MISSED_COMPLETION"
  | "LEASE_CONTENTION"
  | "REPEATED_SKIPS"
  | "EXPECTED_SAFETY_REFUSAL"
  | "UNEXPECTED_REFUSAL"
  | "CONFIGURATION_MISMATCH"
  | "STRIPE_CONNECTIVITY"
  | "DATABASE_CONNECTIVITY"
  | "EXECUTION_FAILURE";

/** A sanitised error category. Never derived from, or carrying, an error message. */
export type ErrorCause = "STRIPE_CONNECTION" | "STRIPE_RATE_LIMIT" | "STRIPE_AUTH" | "STRIPE_API" | "STRIPE_UNCONFIGURED" | "DATABASE_UNAVAILABLE" | "DATABASE_QUERY" | "NETWORK" | "UNKNOWN";

const STRIPE_TYPES: Record<string, ErrorCause> = {
  StripeConnectionError: "STRIPE_CONNECTION",
  StripeRateLimitError: "STRIPE_RATE_LIMIT",
  StripeAuthenticationError: "STRIPE_AUTH",
  StripePermissionError: "STRIPE_AUTH",
};
/** Prisma connection-level codes: cannot reach, timed out, closed, pool exhausted. */
const PRISMA_UNAVAILABLE = new Set(["P1001", "P1002", "P1008", "P1017", "P2024"]);
/** PostgreSQL SQLSTATE classes 08 (connection) and 57P (operator intervention), and 53300 (too many connections). */
const PG_UNAVAILABLE = /^(08\d{3}|57P0[1-3]|53300)$/;
const NET_CODES = new Set(["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "EPIPE"]);

/** Reduces any thrown value to a category by its type and code only (never its message, which may hold data). */
export function errorCause(e: unknown): ErrorCause {
  if (!e || typeof e !== "object") return "UNKNOWN";
  const o = e as { type?: unknown; name?: unknown; code?: unknown; constructor?: { name?: string } };
  const type = typeof o.type === "string" ? o.type : "";
  const name = typeof o.name === "string" ? o.name : (o.constructor?.name ?? "");
  const code = typeof o.code === "string" ? o.code : "";
  if (type in STRIPE_TYPES) return STRIPE_TYPES[type];
  if (type.startsWith("Stripe") || name.startsWith("Stripe")) return name === "StripeUnavailableError" ? "STRIPE_UNCONFIGURED" : "STRIPE_API";
  if (name === "PrismaClientInitializationError" || name === "PrismaClientRustPanicError") return "DATABASE_UNAVAILABLE";
  if (name.startsWith("PrismaClient")) return PRISMA_UNAVAILABLE.has(code) ? "DATABASE_UNAVAILABLE" : "DATABASE_QUERY";
  if (PG_UNAVAILABLE.test(code)) return "DATABASE_UNAVAILABLE";
  if (NET_CODES.has(code)) return "NETWORK";
  return "UNKNOWN";
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Problem codes (integrity checks, src/modules/billing/integrity.ts; finance findings, src/modules/billing/finance.ts)
// ---------------------------------------------------------------------------------------------------------------------------------

type ProblemClass = { type: EventType; severity: Severity };
const P = (type: EventType, severity: Severity): ProblemClass => ({ type, severity });

/** Sev0: value moved wrongly, cross-account or ownership mismatch, record loss, privacy, live objects outside production. */
const CRITICAL = P("FINANCIAL_INCONSISTENCY", 0);
/** Sev1: a financial or entitlement inconsistency that needs correction but is not (yet) shown to have moved value wrongly. */
const FINANCIAL = P("FINANCIAL_INCONSISTENCY", 1);
/** Sev2: an operational integrity problem (overdue processing, queue anomalies, housekeeping). */
const OPERATIONAL = P("INTEGRITY_FAILURE", 2);

export const PROBLEM_CLASSES: Record<string, ProblemClass> = {
  // value duplicated or moved without payment
  DUPLICATE_PURCHASE_GRANT: CRITICAL,
  DUPLICATE_REFUND_EFFECT: CRITICAL,
  DUPLICATE_REDEMPTION: CRITICAL,
  CHECKOUT_UNPAID_WITH_EFFECTS: CRITICAL,
  CHECKOUT_PAYMENT_MISMATCH: CRITICAL,
  REFUND_OVER_ORIGINAL_PAYMENT: CRITICAL,
  UNAUTHORISED_UNLIMITED_USAGE: CRITICAL,
  // cross-account, ownership and record loss
  LEDGER_ACCOUNT_MISMATCH: CRITICAL,
  RESERVATION_ACCOUNT_MISMATCH: CRITICAL,
  SUBSCRIPTION_CHECKOUT_OWNER_MISMATCH: CRITICAL,
  FINANCIAL_RECORD_LOSS: CRITICAL,
  // privacy: a completed deletion whose user record still exists
  DELETED_USER_PRESENT: CRITICAL,
  // finance report: a live-mode Stripe object recorded outside its mode (environment mixing)
  FINDING_LIVE_MODE: CRITICAL,

  // customer paid without receiving value, balances or states that disagree
  CHECKOUT_PAID_NOT_FULFILLED: FINANCIAL,
  LOST_PURCHASED_PASS: FINANCIAL,
  UNINTENDED_FORFEITURE: FINANCIAL,
  DUPLICATE_WELCOME_GIFT: FINANCIAL,
  LEDGER_DRIFT: FINANCIAL,
  PASS_BALANCE_MISMATCH: FINANCIAL,
  PASS_MISSING_PASS_ROW: FINANCIAL,
  PASS_RESERVATION_MISMATCH: FINANCIAL,
  REFUND_PASS_STATE_MISMATCH: FINANCIAL,
  REFUND_PAYMENT_REFUNDED_MISMATCH: FINANCIAL,
  REFUND_CLOSED_WALLET_OPEN_REFUND_UNRECORDED: FINANCIAL,
  LIFECYCLE_ALLOWANCE_BEYOND_COVERAGE: FINANCIAL,
  LIFECYCLE_PAID_GRANT_WHILE_NOT_PAID: FINANCIAL,
  INVALID_SUBSCRIPTION_STATE: FINANCIAL,
  SUBSCRIPTION_CHECKOUT_UNLINKED: FINANCIAL,
  // PG2D: a pass's dispute state disagrees with its dispute (held for a closed dispute, clawed back for one not lost): an entitlement
  // inconsistency. Sev1; it is Sev0 only with verified evidence of a wrong financial movement, which the Sev0 checks report themselves.
  DISPUTE_PASS_MISMATCH: FINANCIAL,
  DELETION_WALLET_OPEN: FINANCIAL,
  FINDING_AMOUNT_MISMATCH: FINANCIAL,
  FINDING_REFUNDED_AMOUNT_MISMATCH: FINANCIAL,
  FINDING_UNTRACKED_REFUND: FINANCIAL,
  FINDING_DISPUTE_NOT_RECORDED: FINANCIAL,
  // configuration: the database seed and the code catalogue disagree on entitlements
  PLAN_CATALOGUE_MISMATCH: P("CONFIGURATION_MISMATCH", 1),

  // operational integrity
  LIFECYCLE_CHANGE_PLAN_MISMATCH: OPERATIONAL,
  LIFECYCLE_SETTLED_CHANGE_NOT_APPLIED: OPERATIONAL,
  REFUND_STALE_AWAITING_PROVIDER: OPERATIONAL,
  REFUND_SUBMISSION_UNCONFIRMED: OPERATIONAL,
  HELD_ON_CLOSED_WALLET: OPERATIONAL,
  ORPHAN_HELD_RESERVATION: OPERATIONAL,
  DELETION_NOT_REGISTERED: OPERATIONAL,
  NOTIFICATION_SENT_EXTERNALLY: OPERATIONAL,
  OPEN_MATTER_WITHOUT_CONTACT_PURPOSE: OPERATIONAL,
  // a finance matter Stripe has opened (a dispute): needs a human, is not an inconsistency
  DISPUTE_OPEN: P("FINANCIAL_MATTER_OPEN", 2),
  // PG2D: a dispute whose entitlement effect the approved policy does not define needs a staff decision; nothing automatic happened
  DISPUTE_REVIEW_REQUIRED: P("FINANCIAL_MATTER_OPEN", 2),
  // the finance report could not read a charge from Stripe
  FINDING_UNREADABLE: P("STRIPE_CONNECTIVITY", 2),
  // handled by the stale-job rule below (persistence-aware); listed so it is never "unknown"
  BILLING_JOB_STALE: P("MISSED_COMPLETION", 2),
};

/** A problem code nobody classified yet: never ignored, never downgraded. */
const UNKNOWN_PROBLEM = P("FINANCIAL_INCONSISTENCY", 1);

export function problemClass(code: string): ProblemClass {
  if (code in PROBLEM_CLASSES) return PROBLEM_CLASSES[code];
  if (code.startsWith("DELIVERY_")) return OPERATIONAL; // scheduled-delivery queue anomalies
  return UNKNOWN_PROBLEM;
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Refusals (src/modules/billing/job-commands.ts)
// ---------------------------------------------------------------------------------------------------------------------------------

/**
 * A refusal is EXPECTED only where the platform is deliberately closed: production while live payments are off in code (release gate
 * E4 not passed), the refusal that protects production until the owner opens it. Every staging or local refusal is unexpected: staging
 * is approved to run these jobs, so a refusal there means it cannot run at all.
 */
export function refusalClass(code: string, cause: ErrorCause | null, livePaymentsOn: boolean): ProblemClass {
  if (code === "PRODUCTION_LIVE_PAYMENTS_OFF" && !livePaymentsOn) return P("EXPECTED_SAFETY_REFUSAL", 3);
  if (code === "STAGING_ACCOUNT_UNVERIFIED" || code === "PRODUCTION_ACCOUNT_UNVERIFIED") {
    // Stripe unreachable: transient connectivity. Anything else (a different account, wrong prices, bad key): configuration.
    if (cause === "STRIPE_CONNECTION" || cause === "STRIPE_RATE_LIMIT" || cause === "STRIPE_API" || cause === "NETWORK") return P("STRIPE_CONNECTIVITY", 2);
    return P("CONFIGURATION_MISMATCH", 1);
  }
  // live payments on outside production, wrong host, key, account, test-only switch, environment not approved: the job cannot run
  return P("CONFIGURATION_MISMATCH", 1);
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Classification
// ---------------------------------------------------------------------------------------------------------------------------------

/** What the run's own history says (read-only, src/modules/billing/jobs.ts jobHistoryContext), excluding the run being classified. */
export type HistoryContext = {
  /** FAILED or ABANDONED runs since the last SUCCEEDED, newest first, ignoring SKIPPED runs. */
  consecutiveFailures: number;
  /** SKIPPED runs since the last attempt that was not skipped. */
  consecutiveSkips: number;
  previousStatus: string | null;
  previousErrorCode: string | null;
  /** How long before this run the previous attempt started. */
  previousStartedAgoMs: number | null;
  /** Age of the last SUCCEEDED completion at this run's start; null when never. */
  lastSuccessAgeMs: number | null;
};

export type StaleSummary = { job?: string; reason?: string; lastSuccessAgeMs?: number | null; staleAfterMs?: number; consecutiveSkips?: number; contention?: string | null };

export type ClassifyInput = {
  job: BillingJob;
  intervalMs: number;
  staleAfterMs: number;
  outcome: Outcome;
  errorCode?: string | null;
  errorCause?: ErrorCause | null;
  /** Integrity problem counts by check (reconcile). */
  problemCounts?: Record<string, number>;
  /** Finance report findings by kind. */
  findings?: Record<string, number>;
  /** Failed reconcile steps with their cause, and steps that completed with per-item errors. */
  failedSteps?: Record<string, ErrorCause | null>;
  stepErrors?: Record<string, number>;
  staleJobs?: StaleSummary[] | null;
  livePaymentsOn?: boolean;
  /** null: history unavailable (database unreachable, or not read): persistence is then never assumed to be low. */
  history: HistoryContext | null;
};

export type RetryStatus = { isRetry: boolean; basis: "history" | "unavailable" };
export type RecoveryStatus = { status: "NOT_APPLICABLE" | "RECOVERED" | "ONGOING" | "UNKNOWN"; consecutiveFailures: number | null; consecutiveSkips: number | null; lastSuccessAgeMs: number | null };
export type Classification = { eventType: EventType; severity: Severity; notify: boolean; problemCodes: string[]; retry: RetryStatus; recovery: RecoveryStatus; reasons: string[] };

/** Consecutive failures (including the current one) at which a failure counts as persistent: three runs, about 45 min at 15-minute jobs. */
export const PERSISTENT_FAILURES = 3;

/** Notification threshold: Sev0–Sev2 notify, Sev3 and Sev4 are recorded for visibility only. */
export const notifies = (s: Severity) => s <= 2;

const isStripeCause = (c: ErrorCause | null | undefined) => !!c && c.startsWith("STRIPE_") && c !== "STRIPE_AUTH" && c !== "STRIPE_UNCONFIGURED";
const isDbCause = (c: ErrorCause | null | undefined) => c === "DATABASE_UNAVAILABLE";

function failureClass(cause: ErrorCause | null | undefined): ProblemClass {
  if (cause === "STRIPE_AUTH" || cause === "STRIPE_UNCONFIGURED") return P("CONFIGURATION_MISMATCH", 1);
  if (isStripeCause(cause)) return P("STRIPE_CONNECTIVITY", 2);
  if (isDbCause(cause)) return P("DATABASE_CONNECTIVITY", 2);
  return P("EXECUTION_FAILURE", 2);
}

/** Order used to pick the headline event type when several classes share the top severity. */
const TYPE_RANK: EventType[] = [
  "FINANCIAL_INCONSISTENCY", "CONFIGURATION_MISMATCH", "MISSED_COMPLETION", "DATABASE_CONNECTIVITY", "STRIPE_CONNECTIVITY", "EXECUTION_FAILURE",
  "INTEGRITY_FAILURE", "FINANCIAL_MATTER_OPEN", "UNEXPECTED_REFUSAL", "REPEATED_SKIPS", "EXPECTED_SAFETY_REFUSAL", "LEASE_CONTENTION", "RECOVERED", "RUN_SUCCEEDED",
];

function pick(classes: (ProblemClass & { why: string })[]): { type: EventType; severity: Severity; reasons: string[] } {
  const severity = Math.min(...classes.map((c) => c.severity)) as Severity;
  const top = classes.filter((c) => c.severity === severity).sort((a, b) => TYPE_RANK.indexOf(a.type) - TYPE_RANK.indexOf(b.type));
  return { type: top[0].type, severity, reasons: classes.map((c) => `Sev${c.severity} ${c.type}: ${c.why}`) };
}

/** Raises a single failure to Sev1 when it has persisted: PERSISTENT_FAILURES consecutive failures, or no success for twice the threshold. */
function persistence(base: Severity, failuresInclThis: number | null, lastSuccessAgeMs: number | null, staleAfterMs: number): { severity: Severity; why: string } {
  if (base <= 1) return { severity: base, why: "" };
  if (failuresInclThis !== null && failuresInclThis >= PERSISTENT_FAILURES) return { severity: 1, why: `persistent (${failuresInclThis} consecutive failures)` };
  if (lastSuccessAgeMs !== null && lastSuccessAgeMs > 2 * staleAfterMs) return { severity: 1, why: "persistent (no success for over twice the stale threshold)" };
  return { severity: base, why: failuresInclThis === null ? "history unavailable: persistence not assessed" : `failure ${failuresInclThis} of ${PERSISTENT_FAILURES} before persistent` };
}

export function classifyRun(i: ClassifyInput): Classification {
  const h = i.history;
  const retry: RetryStatus = h
    ? { isRetry: (h.previousStatus === "FAILED" || h.previousStatus === "ABANDONED") && h.previousStartedAgoMs !== null && h.previousStartedAgoMs < i.intervalMs, basis: "history" }
    : { isRetry: false, basis: "unavailable" };
  const problemCodes = [
    ...Object.keys(i.problemCounts ?? {}).filter((k) => (i.problemCounts?.[k] ?? 0) > 0),
    ...Object.keys(i.findings ?? {}).filter((k) => (i.findings?.[k] ?? 0) > 0).map((k) => `FINDING_${k}`),
  ].sort();
  const classes: (ProblemClass & { why: string })[] = [];

  // 1. Refusals: the job never started.
  if (i.outcome === "REFUSED") {
    const c = refusalClass(i.errorCode ?? "", i.errorCause ?? null, !!i.livePaymentsOn);
    classes.push({ ...c, why: `refused ${i.errorCode ?? "(no code)"}${i.errorCause ? ` (${i.errorCause})` : ""}` });
    if (c.type !== "EXPECTED_SAFETY_REFUSAL") classes.push({ type: "UNEXPECTED_REFUSAL", severity: c.severity, why: "the job is approved to run here but was refused" });
    const p = pick(classes);
    return { eventType: p.type, severity: p.severity, notify: notifies(p.severity), problemCodes: [i.errorCode ?? "REFUSED"], retry, recovery: { status: "NOT_APPLICABLE", consecutiveFailures: h?.consecutiveFailures ?? null, consecutiveSkips: h?.consecutiveSkips ?? null, lastSuccessAgeMs: h?.lastSuccessAgeMs ?? null }, reasons: p.reasons };
  }

  // 2. Skips: another run holds the job lease or the shared db-slot. Severity by what the skip costs: will the job still succeed
  //    before its stale threshold? One routine skip of a 15-minute job: Sev3. A skip that leaves no success inside the threshold at the
  //    next schedule (repeated skips, or any skip of the daily finance report): Sev2.
  if (i.outcome === "SKIPPED") {
    const skips = h ? h.consecutiveSkips + 1 : null;
    const atRisk = h ? (h.lastSuccessAgeMs === null || h.lastSuccessAgeMs + i.intervalMs >= i.staleAfterMs) : i.intervalMs >= i.staleAfterMs / 2;
    if (atRisk) classes.push({ type: "REPEATED_SKIPS", severity: 2, why: `${skips ?? "?"} consecutive skip(s) (${i.errorCode}); the next schedule would exceed the stale threshold without a success` });
    else classes.push({ type: "LEASE_CONTENTION", severity: 3, why: `${skips ?? "?"} consecutive skip(s) (${i.errorCode}); recoverable at the next schedule` });
    const p = pick(classes);
    return { eventType: p.type, severity: p.severity, notify: notifies(p.severity), problemCodes: [i.errorCode ?? "SKIPPED"], retry, recovery: { status: atRisk ? "ONGOING" : "NOT_APPLICABLE", consecutiveFailures: h?.consecutiveFailures ?? null, consecutiveSkips: skips, lastSuccessAgeMs: h?.lastSuccessAgeMs ?? null }, reasons: p.reasons };
  }

  // 3. Problems and findings reported by a completed (or partly completed) run: classified by content, whatever the status.
  for (const code of problemCodes) {
    if (code === "BILLING_JOB_STALE") continue; // persistence-aware rule below
    const c = problemClass(code);
    classes.push({ ...c, why: `${code}${code in PROBLEM_CLASSES || code.startsWith("DELIVERY_") ? "" : " (unclassified code: fail-safe Sev1)"}` });
  }
  if (problemCodes.includes("BILLING_JOB_STALE")) {
    const stale = (i.staleJobs ?? []).filter((s) => s && typeof s === "object");
    const persistent = stale.some((s) => s.reason === "NEVER_SUCCEEDED" || (typeof s.lastSuccessAgeMs === "number" && typeof s.staleAfterMs === "number" && s.lastSuccessAgeMs > 2 * s.staleAfterMs));
    const names = stale.map((s) => s.job).filter(Boolean).join(",") || "unknown job";
    classes.push({ type: "MISSED_COMPLETION", severity: persistent ? 1 : 2, why: `no successful completion within the threshold: ${names}${persistent ? " (persistent: over twice the threshold or never succeeded)" : ""}` });
  }

  const failedThis = i.outcome === "FAILED" || i.outcome === "ERROR";
  const failuresInclThis = h ? h.consecutiveFailures + (failedThis ? 1 : 0) : null;

  // 4. Execution-level failures: failed steps, per-item step errors, exceptions, lost lease, runner errors.
  for (const [step, cause] of Object.entries(i.failedSteps ?? {})) {
    const c = failureClass(cause);
    const per = persistence(c.severity, failuresInclThis, h?.lastSuccessAgeMs ?? null, i.staleAfterMs);
    classes.push({ type: c.type, severity: per.severity, why: `step ${step} failed${cause ? ` (${cause})` : ""}${per.why ? `; ${per.why}` : ""}` });
  }
  for (const [step, n] of Object.entries(i.stepErrors ?? {})) {
    if (n > 0) {
      const per = persistence(2, failuresInclThis, h?.lastSuccessAgeMs ?? null, i.staleAfterMs);
      classes.push({ type: "EXECUTION_FAILURE", severity: per.severity, why: `step ${step} completed with ${n} item error(s)${per.why ? `; ${per.why}` : ""}` });
    }
  }
  if (failedThis && (i.errorCode === "EXCEPTION" || i.errorCode === "LEASE_LOST" || i.outcome === "ERROR" || !i.errorCode || !["INTEGRITY_PROBLEMS", "STEP_FAILED", "FINANCE_FINDINGS"].includes(i.errorCode))) {
    const c = i.errorCode === "LEASE_LOST" ? P("EXECUTION_FAILURE", 2) : failureClass(i.errorCause);
    const per = persistence(c.severity, failuresInclThis, h?.lastSuccessAgeMs ?? null, i.staleAfterMs);
    classes.push({ type: c.type, severity: per.severity, why: `${i.outcome === "ERROR" ? "runner error" : `run failed ${i.errorCode ?? "(no code)"}`}${i.errorCause ? ` (${i.errorCause})` : ""}${per.why ? `; ${per.why}` : ""}` });
  }
  // A FAILED run must never classify below Sev2: if nothing above explained it (e.g. STEP_FAILED without step detail), say so.
  if (failedThis && !classes.some((c) => c.severity <= 2)) {
    const per = persistence(2, failuresInclThis, h?.lastSuccessAgeMs ?? null, i.staleAfterMs);
    classes.push({ type: "EXECUTION_FAILURE", severity: per.severity, why: `run failed ${i.errorCode ?? "(no code)"} without a classified cause${per.why ? `; ${per.why}` : ""}` });
  }

  // 5. Success: routine, or a recovery after failures.
  const recovered = i.outcome === "SUCCEEDED" && !!h && h.consecutiveFailures > 0;
  if (i.outcome === "SUCCEEDED" && classes.length === 0) {
    classes.push(recovered
      ? { type: "RECOVERED", severity: 3, why: `succeeded after ${h!.consecutiveFailures} failure(s)${retry.isRetry ? " (successful retry)" : ""}` }
      : { type: "RUN_SUCCEEDED", severity: 4, why: "routine successful execution" });
  }
  const p = pick(classes);
  const recovery: RecoveryStatus = {
    status: i.outcome === "SUCCEEDED" ? (recovered ? "RECOVERED" : "NOT_APPLICABLE") : h ? "ONGOING" : "UNKNOWN",
    consecutiveFailures: failuresInclThis,
    consecutiveSkips: h ? 0 : null,
    lastSuccessAgeMs: h?.lastSuccessAgeMs ?? null,
  };
  return { eventType: p.type, severity: p.severity, notify: notifies(p.severity), problemCodes, retry, recovery, reasons: p.reasons };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// The structured event
// ---------------------------------------------------------------------------------------------------------------------------------

type Env = Record<string, string | undefined>;
const SHA = /^[0-9a-f]{7,40}$/;
const EXEC = /^[a-z0-9][a-z0-9-]{0,62}$/;
const cleanSha = (v: string | undefined) => (v && SHA.test(v.trim()) ? v.trim() : null);

export type MonitorEvent = {
  event: "billing_monitor";
  schemaVersion: typeof MONITOR_SCHEMA_VERSION;
  timestamp: string;
  environment: "local" | "staging" | "production" | "unknown";
  service: "billing-jobs";
  job: BillingJob;
  executionId: string | null;
  correlationId: string | null;
  eventType: EventType;
  severity: `Sev${Severity}`;
  notify: boolean;
  problemCodes: string[];
  outcome: Outcome;
  errorCode: string | null;
  errorCause: ErrorCause | null;
  retry: RetryStatus;
  recovery: RecoveryStatus;
  appVersion: string | null;
  jobsVersion: string | null;
  details: { reasons: string[]; problemCounts?: Record<string, number>; findings?: Record<string, number>; failedSteps?: Record<string, ErrorCause | null>; stepErrors?: Record<string, number>; staleJobs?: StaleSummary[]; durationMs?: number; slotWaitMs?: number };
};

/**
 * Builds the event. Versions come from the deployment (MAWICA_RELEASE_SHA: this image's commit; MAWICA_APP_RELEASE_SHA: the web app's
 * commit the deployment paired it with) and are null until the deploy workflow sets them (Phase 3F). The execution id is the platform's
 * (Container Apps sets CONTAINER_APP_JOB_EXECUTION_NAME). Only validated shapes are copied; details hold codes, counts, job names and ages.
 */
export function monitorEvent(input: ClassifyInput & { now: Date; env: Env; correlationId: string | null; durationMs?: number; slotWaitMs?: number }, c: Classification = classifyRun(input)): MonitorEvent {
  const deploy = input.env.MAWICA_DEPLOY_ENV?.trim() || "local";
  const exec = input.env.CONTAINER_APP_JOB_EXECUTION_NAME?.trim() ?? "";
  const stale = (input.staleJobs ?? []).filter((s) => s && typeof s === "object").map((s) => ({
    job: s.job, reason: s.reason, lastSuccessAgeMs: s.lastSuccessAgeMs ?? null, staleAfterMs: s.staleAfterMs, consecutiveSkips: s.consecutiveSkips, contention: s.contention ?? null,
  }));
  return {
    event: "billing_monitor",
    schemaVersion: MONITOR_SCHEMA_VERSION,
    timestamp: input.now.toISOString(),
    environment: deploy === "local" || deploy === "staging" || deploy === "production" ? deploy : "unknown",
    service: "billing-jobs",
    job: input.job,
    executionId: EXEC.test(exec) ? exec : null,
    correlationId: input.correlationId,
    eventType: c.eventType,
    severity: `Sev${c.severity}`,
    notify: c.notify,
    problemCodes: c.problemCodes,
    outcome: input.outcome,
    errorCode: input.errorCode ?? null,
    errorCause: input.errorCause ?? null,
    retry: c.retry,
    recovery: c.recovery,
    appVersion: cleanSha(input.env.MAWICA_APP_RELEASE_SHA),
    jobsVersion: cleanSha(input.env.MAWICA_RELEASE_SHA),
    details: {
      reasons: c.reasons,
      ...(input.problemCounts && Object.keys(input.problemCounts).length ? { problemCounts: input.problemCounts } : {}),
      ...(input.findings && Object.keys(input.findings).length ? { findings: input.findings } : {}),
      ...(input.failedSteps && Object.keys(input.failedSteps).length ? { failedSteps: input.failedSteps } : {}),
      ...(input.stepErrors && Object.values(input.stepErrors).some((n) => n > 0) ? { stepErrors: input.stepErrors } : {}),
      ...(stale.length ? { staleJobs: stale } : {}),
      ...(input.durationMs !== undefined ? { durationMs: input.durationMs } : {}),
      ...(input.slotWaitMs ? { slotWaitMs: input.slotWaitMs } : {}),
    },
  };
}

/** Reads the classification inputs out of a run's summary (the shapes jobWork produces). Unknown shapes are ignored, never thrown on. */
export function summaryInputs(summary: Record<string, unknown> | undefined): Pick<ClassifyInput, "problemCounts" | "findings" | "failedSteps" | "stepErrors" | "staleJobs"> {
  const out: Pick<ClassifyInput, "problemCounts" | "findings" | "failedSteps" | "stepErrors" | "staleJobs"> = {};
  if (!summary) return out;
  const nums = (v: unknown): Record<string, number> | undefined => {
    if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
    const r: Record<string, number> = {};
    for (const [k, n] of Object.entries(v)) if (typeof n === "number" && Number.isFinite(n)) r[k] = n;
    return r;
  };
  out.problemCounts = nums(summary.problems);
  out.findings = nums(summary.findings);
  const steps = summary.steps;
  if (steps && typeof steps === "object" && !Array.isArray(steps)) {
    for (const [name, s] of Object.entries(steps as Record<string, unknown>)) {
      if (!s || typeof s !== "object") continue;
      const st = s as { failed?: unknown; cause?: unknown; errors?: unknown };
      if (st.failed === true) (out.failedSteps ??= {})[name] = typeof st.cause === "string" ? (st.cause as ErrorCause) : null;
      else if (typeof st.errors === "number" && st.errors > 0) (out.stepErrors ??= {})[name] = st.errors;
    }
  }
  if (Array.isArray(summary.staleJobs)) out.staleJobs = summary.staleJobs as StaleSummary[];
  return out;
}
