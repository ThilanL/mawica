import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";

// Phase 2 remediation (docs/ops/STAGING-INCIDENT-REMEDIATION-PHASE-2.md): scheduled billing job reliability.
// On 14 December 2026 the shared db-slot lease (P2D) plus identical */15 schedules made deletion-resume skip routinely, and its 30-minute
// stale threshold (two intervals) turned one skip into BILLING_JOB_STALE, failed reconciliations and five false Sev2 alerts.
// These tests pin: staggered schedules, freshness from the last successful completion, the 50-minute deletion-resume tolerance, genuine
// stale detection, finance-report's bounded slot wait, crash and timeout recovery, duplicate prevention and the structured diagnostics.
// Deterministic simulated time: every runner call gets an injected clock (and, when it waits, an injected sleep that advances it).

const stripe = vi.hoisted(() => ({ ok: true }));
const recon = vi.hoisted(() => ({ report: null as null | Record<string, unknown> }));
vi.mock("@/modules/billing/staging-sandbox", async (importActual) => {
  const actual = await importActual<typeof import("@/modules/billing/staging-sandbox")>();
  return { ...actual, verifyStagingAccount: async (env: Record<string, string | undefined>) => actual.stagingOperationsCheck(env).ok && stripe.ok };
});
vi.mock("@/modules/billing/operations", async (importActual) => {
  const actual = await importActual<typeof import("@/modules/billing/operations")>();
  return { ...actual, runBillingReconciliation: async (opts: { now?: Date }) => recon.report ?? actual.runBillingReconciliation(opts) };
});

import { PAYMENT_GATES } from "@/modules/billing/flags";
import { jobExitCode, runBillingJob } from "@/modules/billing/job-commands";
import { BILLING_JOBS, JOB_DB_SLOT, runScheduledJob, SLOT_POLL_MS, staleJobDiagnostics, staleJobProblems, type BillingJob, type JobOutcome } from "@/modules/billing/jobs";
import { STAGING_ORIGIN } from "@/modules/billing/staging-sandbox";

const ROOT = path.resolve(__dirname, "..");
const SEC = 1000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
const T0 = new Date("2027-06-01T10:00:00.000Z"); // a reconcile schedule (minute 0)
const at = (ms: number) => new Date(T0.getTime() + ms);
const KEY = `rk_test_51UenarLaifZsdpf9${"Z".repeat(80)}`;
const STAGING = { NODE_ENV: "production", MAWICA_DEPLOY_ENV: "staging", NEXT_PUBLIC_SITE_URL: STAGING_ORIGIN, BETTER_AUTH_URL: STAGING_ORIGIN, STRIPE_SECRET_KEY: KEY } as Record<string, string | undefined>;

// Measured on staging, 7–14 December 2026 (Log Analytics, Phase 1 report §5 and Phase 2 report §2): start delay after the schedule
// p99 90 s, max 204 s; the slot is held until at most 155 s after the schedule by reconcile (retry included), 233 s by deletion-resume
// and 87 s by finance-report.
const START_DELAY = { typical: 37 * SEC, p99: 90 * SEC, max: 204 * SEC };
const HOLD_UNTIL: Record<BillingJob, number> = { reconcile: 155 * SEC, "deletion-resume": 233 * SEC, "finance-report": 87 * SEC };

const lines: string[] = [];
const log = (l: string) => { lines.push(l); };
/** The last billing_job line (Phase 3A prints a billing_monitor line after it; that line is tested in billing-monitoring.test.ts). */
const lastJobLine = () => [...lines].reverse().find((l) => JSON.parse(l).event === "billing_job")!;
const ok = (summary: Record<string, unknown> = { done: 1 }): JobOutcome => ({ ok: true, summary });
const clean = async () => { await db.$executeRaw`DELETE FROM "BillingJobRun"`; await db.$executeRaw`DELETE FROM "BillingJobLease"`; };
const tick = () => new Promise<void>((res) => setTimeout(res, 5));

/** A simulated clock: sleep(ms) advances it by ms (and yields briefly so other runs can progress). */
function simTime(start: Date) {
  let t = start.getTime();
  return { clock: () => new Date(t), sleep: async (ms: number) => { t += ms; await tick(); }, now: () => new Date(t) };
}

type RunRow = { id?: string; job: BillingJob; status: "SUCCEEDED" | "FAILED" | "SKIPPED" | "ABANDONED" | "RUNNING"; startedAt: Date; finishedAt?: Date | null; errorCode?: string | null; trigger?: string; heartbeatAt?: Date };
const rec = (r: RunRow) => db.billingJobRun.create({
  data: {
    ...(r.id ? { id: r.id } : {}), job: r.job, trigger: r.trigger ?? "scheduled", status: r.status, startedAt: r.startedAt, heartbeatAt: r.heartbeatAt ?? r.startedAt,
    finishedAt: r.status === "RUNNING" ? null : (r.finishedAt ?? r.startedAt), errorCode: r.errorCode ?? null,
  },
});
const success = (job: BillingJob, startedAt: Date, durationMs = 2 * SEC) => rec({ job, status: "SUCCEEDED", startedAt, finishedAt: new Date(startedAt.getTime() + durationMs) });
const skip = (job: BillingJob, startedAt: Date, code = "DB_SLOT_HELD") => rec({ job, status: "SKIPPED", startedAt, errorCode: code });
const stale = (now: Date) => db.$transaction((tx) => staleJobProblems(tx, now));
const diag = (now: Date) => staleJobDiagnostics(db, now);
const deletionStale = async (now: Date) => (await stale(now)).some((p) => p.ref === "deletion-resume");

beforeEach(async () => { await clean(); lines.length = 0; stripe.ok = true; recon.report = null; });
afterAll(clean); // later files run reconcileAll on this database: leave no scheduled history behind

// ---------------------------------------------------------------------------------------------------------- schedules (pure)

type Cron = { minutes: number[]; hours: number[] | "*" };
function parseCron(expr: string): Cron {
  const [m, h, dom, mon, dow] = expr.trim().split(/\s+/);
  expect([dom, mon, dow]).toEqual(["*", "*", "*"]);
  expect(m).toMatch(/^\d+(,\d+)*$/); // explicit minute lists only: no ranges or steps whose meaning is easy to misread
  return { minutes: m.split(",").map(Number), hours: h === "*" ? "*" : h.split(",").map(Number) };
}
const startsPerDay = (c: Cron) => (c.hours === "*" ? Array.from({ length: 24 }, (_, i) => i) : c.hours).flatMap((h) => c.minutes.map((m) => h * 60 + m));
const tpl = (f: string) => JSON.parse(readFileSync(path.join(ROOT, f), "utf8")) as { parameters: Record<string, { defaultValue: string }>; variables: { jobs: { name: string; cron: string; timeout: number }[] } };
const crons = (f: string) => {
  const p = tpl(f).parameters;
  return { reconcile: p.reconcileCron.defaultValue, "deletion-resume": p.deletionCron.defaultValue, "finance-report": p.financeCron.defaultValue } as Record<BillingJob, string>;
};

describe("16 / 2 / 6: schedules — staggered, frequency preserved, identical in staging and production", () => {
  const files = ["infra/staging/jobs.json", "infra/production/billing.json"];

  it("both templates use the same three schedules", () => {
    expect(crons(files[0])).toEqual({ reconcile: "0,15,30,45 * * * *", "deletion-resume": "5,20,35,50 * * * *", "finance-report": "10 16 * * *" });
    expect(crons(files[1])).toEqual(crons(files[0]));
  });

  it("business frequency is unchanged: reconcile and deletion-resume every 15 minutes, finance-report once a day", () => {
    const c = crons(files[0]);
    for (const job of ["reconcile", "deletion-resume"] as const) {
      const starts = startsPerDay(parseCron(c[job]));
      expect(starts).toHaveLength(96);
      expect(new Set(starts.slice(1).map((s, i) => s - starts[i]))).toEqual(new Set([15])); // evenly spaced
      expect(BILLING_JOBS[job].intervalMs).toBe(15 * MIN);
    }
    expect(startsPerDay(parseCron(c["finance-report"]))).toEqual([16 * 60 + 10]); // 16:10 UTC = 03:10 AEDT / 02:10 AEST (was 16:00)
    expect(BILLING_JOBS["finance-report"].intervalMs).toBe(24 * HOUR);
  });

  it("no two jobs start in the same minute, and every job's measured worst-case hold ends at least 60 s before the next job starts", () => {
    const c = crons(files[0]);
    const timeline = (Object.keys(c) as BillingJob[]).flatMap((job) => startsPerDay(parseCron(c[job])).map((min) => ({ job, at: min * MIN }))).sort((a, b) => a.at - b.at);
    expect(new Set(timeline.map((e) => e.at)).size).toBe(timeline.length);
    let tightest = Infinity;
    for (let i = 0; i < timeline.length; i++) {
      const cur = timeline[i], next = timeline[(i + 1) % timeline.length];
      const gap = (next.at - cur.at + 24 * HOUR) % (24 * HOUR);
      const margin = gap - HOLD_UNTIL[cur.job];
      tightest = Math.min(tightest, margin);
      expect(margin, `${cur.job} at minute ${cur.at / MIN} → ${next.job}`).toBeGreaterThanOrEqual(60 * SEC);
    }
    expect(tightest).toBe(5 * MIN - HOLD_UNTIL["deletion-resume"]); // 16:05 deletion-resume → 16:10 finance-report: 67 s; the wait covers the rest
  });

  it("timeouts: each job finishes within its interval; deletion-resume has room for a cold image pull; finance-report covers its slot wait", () => {
    for (const f of files) {
      const t = Object.fromEntries(tpl(f).variables.jobs.map((j) => [j.name.replace(/^caj-mawica-(stg|prd)-(billing-)?/, ""), j.timeout])) as Record<string, number>;
      expect(t.reconcile).toBeLessThan(15 * 60);
      expect(t["deletion-resume"]).toBe(600);
      expect(t["deletion-resume"]).toBeLessThan(15 * 60);
      expect(t["deletion-resume"] * SEC).toBeGreaterThanOrEqual(2 * HOLD_UNTIL["deletion-resume"]); // was 240 s; 10 Dec run hit it after a 106 s pull
      const finance = t["finance-report"] ?? t.finance;
      expect(finance * SEC).toBeGreaterThan(BILLING_JOBS["finance-report"].slotWaitMs + START_DELAY.max + HOLD_UNTIL["finance-report"]);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------- runner behaviour

describe("1 / 2 / 3 / 13: execution, simultaneous starts, contention, duplicate prevention", () => {
  it("1: a normal day of schedules runs every job once per slot with no skip, no wait and no stale problem", async () => {
    const plan: [BillingJob, number][] = [["reconcile", 0], ["deletion-resume", 5 * MIN], ["finance-report", 10 * MIN], ["reconcile", 15 * MIN], ["deletion-resume", 20 * MIN], ["reconcile", 30 * MIN]];
    for (const [job, t] of plan) {
      const startAt = at(t + START_DELAY.typical);
      const end = new Date(startAt.getTime() + 2 * SEC);
      const clock = vi.fn().mockReturnValueOnce(startAt).mockReturnValue(end);
      const r = await runScheduledJob(job, "scheduled", async () => ok(), { clock, log });
      expect(r).toMatchObject({ job, status: "SUCCEEDED", abandoned: 0 });
      expect(r.slotWaitMs).toBeUndefined();
      expect(await db.billingJobLease.count()).toBe(0);
    }
    expect(await stale(at(31 * MIN))).toEqual([]);
    expect(lines.map((l) => JSON.parse(l).status)).toEqual(Array(plan.length).fill("SUCCEEDED"));
  });

  it("2 / 3: jobs started at the same instant never use the database together; 15-minute jobs skip (DB_SLOT_HELD), finance-report waits and runs", async () => {
    let active = 0, maxActive = 0;
    const work = async () => { active++; maxActive = Math.max(maxActive, active); await new Promise((r) => setTimeout(r, 40)); active--; return ok(); };
    const sim = simTime(T0);
    const [a, b, c] = await Promise.all([
      runScheduledJob("reconcile", "scheduled", work, { clock: () => T0, log }),
      runScheduledJob("deletion-resume", "scheduled", work, { clock: () => T0, log }),
      runScheduledJob("finance-report", "scheduled", work, { clock: sim.clock, sleep: sim.sleep, log }),
    ]);
    expect(maxActive).toBe(1);
    expect(c.status).toBe("SUCCEEDED"); // the daily job is never lost to a 15-minute job
    for (const r of [a, b]) if (r.status !== "SUCCEEDED") expect(r).toMatchObject({ status: "SKIPPED", errorCode: "DB_SLOT_HELD" });
    expect([a, b].filter((r) => r.status === "SUCCEEDED").length).toBeLessThanOrEqual(1);
    expect(await db.billingJobLease.count()).toBe(0);
    const skipped = await db.billingJobRun.findMany({ where: { status: "SKIPPED" } });
    expect(skipped.every((r) => r.errorCode === "DB_SLOT_HELD" && r.durationMs === 0)).toBe(true); // contention is recorded with its reason
  });

  it("13: of many simultaneous runs of one job exactly one does the work; the others are SKIPPED (LEASE_HELD), including while finance waits", async () => {
    const work = vi.fn(async () => { await new Promise((r) => setTimeout(r, 30)); return ok(); });
    const rs = await Promise.all(Array.from({ length: 8 }, () => runScheduledJob("reconcile", "scheduled", work, { clock: () => T0, log })));
    expect(work).toHaveBeenCalledTimes(1);
    expect(rs.filter((r) => r.status === "SUCCEEDED")).toHaveLength(1);
    expect(rs.filter((r) => r.status === "SKIPPED").every((r) => r.errorCode === "LEASE_HELD" || r.errorCode === "DB_SLOT_HELD")).toBe(true);

    // finance-report waiting for the slot still holds its own lease: a second finance run cannot start beside it.
    await clean();
    await db.$executeRaw`INSERT INTO "BillingJobLease" (job, "runId", "acquiredAt", "expiresAt") VALUES (${JOB_DB_SLOT}, gen_random_uuid(), ${T0}, ${at(HOUR)})`;
    const sim = simTime(T0);
    const finance = vi.fn(async () => ok());
    const waiting = runScheduledJob("finance-report", "scheduled", finance, { clock: sim.clock, sleep: sim.sleep, log });
    await vi.waitFor(async () => expect(await db.billingJobLease.count({ where: { job: "finance-report" } })).toBe(1));
    const second = await runScheduledJob("finance-report", "scheduled", finance, { clock: sim.now, log });
    expect(second).toMatchObject({ status: "SKIPPED", errorCode: "LEASE_HELD" });
    expect(await waiting).toMatchObject({ status: "SKIPPED", errorCode: "DB_SLOT_HELD" }); // the live holder kept the slot past the wait
    expect(finance).not.toHaveBeenCalled();
  });
});

describe("16: finance-report and the shared db-slot", () => {
  it("waits for a job that is using the database, then runs (never alongside it) and reports how long it waited", async () => {
    let release!: () => void;
    const holder = runScheduledJob("deletion-resume", "scheduled", async () => { await new Promise<void>((r) => { release = r; }); return ok(); }, { clock: () => at(5 * MIN + START_DELAY.max), log }); // slot lease valid until 13:24
    await vi.waitFor(async () => expect(await db.billingJobLease.count({ where: { job: JOB_DB_SLOT } })).toBe(1));
    const sim = simTime(at(10 * MIN));
    let polls = 0;
    const r = runScheduledJob("finance-report", "scheduled", async () => ok({ checked: 3, findings: {} }), {
      clock: sim.clock, log,
      sleep: async (ms) => { await sim.sleep(ms); if (++polls === 3) release(); },
    });
    expect((await holder).status).toBe("SUCCEEDED");
    const done = await r;
    expect(done).toMatchObject({ status: "SUCCEEDED" });
    expect(done.slotWaitMs).toBeGreaterThanOrEqual(3 * SLOT_POLL_MS);
    expect(done.slotWaitMs).toBeLessThanOrEqual(BILLING_JOBS["finance-report"].slotWaitMs);
    expect(JSON.parse(lastJobLine())).toMatchObject({ job: "finance-report", status: "SUCCEEDED", slotWaitMs: done.slotWaitMs });
    expect(await db.billingJobLease.count()).toBe(0);
  });

  it("gives up after its bounded wait (6 min) when the slot stays held, records SKIPPED DB_SLOT_HELD and releases its own lease", async () => {
    await db.$executeRaw`INSERT INTO "BillingJobLease" (job, "runId", "acquiredAt", "expiresAt") VALUES (${JOB_DB_SLOT}, gen_random_uuid(), ${T0}, ${at(HOUR)})`;
    const sim = simTime(at(10 * MIN));
    const work = vi.fn(async () => ok());
    const r = await runScheduledJob("finance-report", "scheduled", work, { clock: sim.clock, sleep: sim.sleep, log });
    expect(r).toMatchObject({ status: "SKIPPED", errorCode: "DB_SLOT_HELD", slotWaitMs: BILLING_JOBS["finance-report"].slotWaitMs });
    expect(work).not.toHaveBeenCalled();
    expect(await db.billingJobLease.count({ where: { job: "finance-report" } })).toBe(0);
  });

  it("the 15-minute jobs never wait (their next schedule is minutes away); a stopped clock cannot make a waiting run loop forever", async () => {
    expect(BILLING_JOBS.reconcile.slotWaitMs).toBe(0);
    expect(BILLING_JOBS["deletion-resume"].slotWaitMs).toBe(0);
    await db.$executeRaw`INSERT INTO "BillingJobLease" (job, "runId", "acquiredAt", "expiresAt") VALUES (${JOB_DB_SLOT}, gen_random_uuid(), ${T0}, ${at(HOUR)})`;
    const sleep = vi.fn(async () => tick());
    expect(await runScheduledJob("deletion-resume", "scheduled", async () => ok(), { clock: () => T0, sleep, log })).toMatchObject({ status: "SKIPPED", errorCode: "DB_SLOT_HELD" });
    expect(sleep).not.toHaveBeenCalled();
    const frozen = await runScheduledJob("finance-report", "scheduled", async () => ok(), { clock: () => T0, sleep, log, slotPollMs: 60 * SEC });
    expect(frozen).toMatchObject({ status: "SKIPPED", errorCode: "DB_SLOT_HELD" });
    expect(sleep).toHaveBeenCalledTimes(Math.ceil(BILLING_JOBS["finance-report"].slotWaitMs / (60 * SEC)));
  });

  it("when finance-report holds the slot, a reconcile that arrives is SKIPPED once, and reconcile's 60-minute threshold tolerates that", async () => {
    await success("reconcile", at(-15 * MIN + START_DELAY.typical), 10 * SEC);
    let release!: () => void;
    const finance = runScheduledJob("finance-report", "scheduled", async () => { await new Promise<void>((r) => { release = r; }); return ok(); }, { clock: () => at(10 * MIN + START_DELAY.max), log }); // slot lease valid until 18:24
    await vi.waitFor(async () => expect(await db.billingJobLease.count({ where: { job: JOB_DB_SLOT } })).toBe(1));
    expect(await runScheduledJob("reconcile", "scheduled", async () => ok(), { clock: () => at(15 * MIN + START_DELAY.typical), log })).toMatchObject({ status: "SKIPPED", errorCode: "DB_SLOT_HELD" });
    release();
    await finance;
    expect((await stale(at(30 * MIN + START_DELAY.max))).filter((p) => p.ref.startsWith("reconcile"))).toEqual([]);
  });
});

describe("11 / 12: container timeout, crashed lease holder and recovery", () => {
  it("11: a run killed by its timeout blocks others only until its leases expire; the next run of its job closes it as ABANDONED", async () => {
    const dead = crypto.randomUUID();
    await rec({ id: dead, job: "reconcile", status: "RUNNING", startedAt: T0 });
    for (const name of ["reconcile", JOB_DB_SLOT]) {
      await db.$executeRaw`INSERT INTO "BillingJobLease" (job, "runId", "acquiredAt", "expiresAt") VALUES (${name}, ${dead}::uuid, ${T0}, ${at(BILLING_JOBS.reconcile.leaseMs)})`;
    }
    // The killed run's slot lease expires at T0 + 5 min: a job arriving before that is SKIPPED, after it the job runs.
    expect(await runScheduledJob("deletion-resume", "scheduled", async () => ok(), { clock: () => at(4 * MIN), log })).toMatchObject({ status: "SKIPPED", errorCode: "DB_SLOT_HELD" });
    expect(await runScheduledJob("deletion-resume", "scheduled", async () => ok(), { clock: () => at(5 * MIN + START_DELAY.typical), log })).toMatchObject({ status: "SUCCEEDED" });
    // The stuck row is reported once it has stopped heartbeating for twice the lease, with its diagnostics.
    const d = (await diag(at(11 * MIN))).find((x) => x.ref === "reconcile:stuck");
    expect(d).toMatchObject({ job: "reconcile", reason: "STUCK_RUN", stuckRuns: 1, lastStatus: "RUNNING", lastRunId: dead });
    const next = await runScheduledJob("reconcile", "scheduled", async () => ok(), { clock: () => at(15 * MIN + START_DELAY.typical), log });
    expect(next).toMatchObject({ status: "SUCCEEDED", abandoned: 1 });
    expect(await db.billingJobRun.findUnique({ where: { id: dead } })).toMatchObject({ status: "ABANDONED", errorCode: "LEASE_EXPIRED" });
    expect((await stale(at(16 * MIN))).filter((p) => p.ref.startsWith("reconcile"))).toEqual([]);
  });

  it("12: finance-report waiting on a crashed holder's slot takes it over when that lease expires (within its wait) and runs", async () => {
    await db.$executeRaw`INSERT INTO "BillingJobLease" (job, "runId", "acquiredAt", "expiresAt") VALUES (${JOB_DB_SLOT}, gen_random_uuid(), ${at(5 * MIN)}, ${at(10 * MIN + 5 * MIN)})`;
    const sim = simTime(at(10 * MIN));
    const r = await runScheduledJob("finance-report", "scheduled", async () => ok(), { clock: sim.clock, sleep: sim.sleep, log });
    expect(r).toMatchObject({ status: "SUCCEEDED", slotWaitMs: 5 * MIN });
    expect(await db.billingJobLease.count()).toBe(0);
  });
});

// ---------------------------------------------------------------------------------------------------------- stale detection

describe("4 / 5 / 6 / 7 / 8 / 9 / 10: BILLING_JOB_STALE", () => {
  it("thresholds: only deletion-resume changed (30 → 50 min); reconcile and finance-report are not increased", () => {
    expect(BILLING_JOBS["deletion-resume"].staleAfterMs).toBe(50 * MIN);
    expect(BILLING_JOBS.reconcile.staleAfterMs).toBe(60 * MIN);
    expect(BILLING_JOBS["finance-report"].staleAfterMs).toBe(26 * HOUR);
    // 50 min: more than two intervals plus the worst start delay (one skip always tolerated) and under four intervals (a stop is caught).
    const d = BILLING_JOBS["deletion-resume"];
    expect(d.staleAfterMs).toBeGreaterThan(2 * d.intervalMs + START_DELAY.max + HOLD_UNTIL["deletion-resume"]);
    expect(d.staleAfterMs).toBeLessThan(4 * d.intervalMs);
  });

  it("4: the 14 December pattern — one skipped deletion-resume run — is no longer stale (it was, at 30.0 min, under the old threshold)", async () => {
    // Exact shape of 14 Dec 11:00: success started 10:30:33 (finished 10:30:35), skips at 10:45:34 and 11:00:42, reconcile at 11:00:36.
    await success("deletion-resume", at(30 * MIN + 33 * SEC), 2 * SEC);
    await skip("deletion-resume", at(45 * MIN + 34 * SEC));
    const check = at(60 * MIN + 36 * SEC);
    expect(await diag(check)).toEqual([]);
    expect(await deletionStale(check)).toBe(false);
    const age = check.getTime() - at(30 * MIN + 35 * SEC).getTime();
    expect(age).toBeGreaterThan(30 * MIN - 60 * SEC); // ≈ 30 min: the old 30-min threshold sat right on this value
    expect(age).toBeLessThan(BILLING_JOBS["deletion-resume"].staleAfterMs);
  });

  it("6: with one skip, no combination of start delays (typical, p99, max) at either end makes deletion-resume stale", async () => {
    const delays = Object.values(START_DELAY);
    for (const lastDelay of delays) {
      for (const checkDelay of delays) {
        await clean();
        const lastSuccessStart = at(5 * MIN + lastDelay); // :05 schedule
        await success("deletion-resume", lastSuccessStart, 30 * SEC);
        await skip("deletion-resume", at(20 * MIN + checkDelay)); // :20 lost to contention
        // Every reconciliation until the :35 run succeeds (it may start as late as :35 + max delay): :15, :30, :45 with the delay.
        for (const recon of [15, 30, 45]) {
          if (recon === 45) await success("deletion-resume", at(35 * MIN + START_DELAY.max), 30 * SEC);
          expect(await deletionStale(at(recon * MIN + checkDelay)), `last +${lastDelay / SEC}s, reconcile :${recon} +${checkDelay / SEC}s`).toBe(false);
        }
      }
    }
  });

  it("5: two consecutive skips are still inside the tolerance at typical delays; three are stale, with skip count and contention reason", async () => {
    await success("deletion-resume", at(5 * MIN + START_DELAY.typical));
    await skip("deletion-resume", at(20 * MIN + START_DELAY.typical));
    await skip("deletion-resume", at(35 * MIN + START_DELAY.typical));
    expect(await deletionStale(at(45 * MIN + START_DELAY.typical))).toBe(false); // ~40 min since completion
    await skip("deletion-resume", at(50 * MIN + START_DELAY.typical), "LEASE_HELD");
    const check = at(60 * MIN + START_DELAY.typical); // ~55 min since completion
    const [d] = (await diag(check)).filter((x) => x.job === "deletion-resume");
    expect(d).toMatchObject({ ref: "deletion-resume", reason: "NO_RECENT_SUCCESS", consecutiveSkips: 3, contention: "LEASE_HELD", lastStatus: "SKIPPED", lastErrorCode: "LEASE_HELD", staleAfterMs: 50 * MIN, expectedIntervalMs: 15 * MIN });
    expect(d.lastSuccessAgeMs).toBe(check.getTime() - at(5 * MIN + START_DELAY.typical + 2 * SEC).getTime());
  });

  it("7: boundary — stale strictly after the threshold, measured from the last successful COMPLETION (finishedAt), not its start", async () => {
    const finished = at(0);
    await rec({ job: "deletion-resume", status: "SUCCEEDED", startedAt: at(-9 * MIN), finishedAt: finished }); // a long run: started 59 min before the check below
    expect(await deletionStale(at(50 * MIN))).toBe(false); // exactly 50 min after completion
    expect(await deletionStale(at(50 * MIN + 1))).toBe(true); // 1 ms later
    expect(await deletionStale(at(49 * MIN))).toBe(false); // 58 min after the START: an attempt-based clock would already flag this
    await clean();
    await success("reconcile", at(0), 0);
    await success("deletion-resume", at(15 * HOUR), 0);
    expect((await stale(at(60 * MIN))).map((p) => p.ref)).not.toContain("reconcile");
    expect((await stale(at(60 * MIN + 1))).map((p) => p.ref)).toContain("reconcile");
    await success("finance-report", at(0), 0);
    expect((await stale(at(26 * HOUR))).map((p) => p.ref)).not.toContain("finance-report");
    expect((await stale(at(26 * HOUR + 1))).map((p) => p.ref)).toContain("finance-report");
  });

  it("8: a deletion-resume that stops is detected by the first reconciliation after 50 min — at most ~69 min after its last completion", async () => {
    const lastDone = at(5 * MIN + START_DELAY.max + 30 * SEC);
    await rec({ job: "deletion-resume", status: "SUCCEEDED", startedAt: at(5 * MIN + START_DELAY.max), finishedAt: lastDone });
    let detectedAt: Date | null = null;
    for (let q = 1; q <= 12 && !detectedAt; q++) {
      const reconcileAt = at(q * 15 * MIN + START_DELAY.max); // reconcile runs, however late it starts
      if (await deletionStale(reconcileAt)) detectedAt = reconcileAt;
    }
    expect(detectedAt).not.toBeNull();
    const delay = detectedAt!.getTime() - lastDone.getTime();
    expect(delay).toBeGreaterThan(BILLING_JOBS["deletion-resume"].staleAfterMs);
    expect(delay).toBeLessThanOrEqual(BILLING_JOBS["deletion-resume"].staleAfterMs + 15 * MIN + START_DELAY.max);
    // never succeeded: stale once its first scheduled run is older than the threshold
    await clean();
    await skip("deletion-resume", T0);
    expect(await deletionStale(at(50 * MIN))).toBe(false);
    const [d] = await diag(at(50 * MIN + 1));
    expect(d).toMatchObject({ job: "deletion-resume", reason: "NEVER_SUCCEEDED", lastSuccessAt: null, lastSuccessAgeMs: null, consecutiveSkips: 1 });
  });

  it("9: FAILED, ABANDONED, SKIPPED and manual runs never reset freshness; only a reconcile that completed every step counts for reconcile", async () => {
    await success("deletion-resume", at(0));
    await rec({ job: "deletion-resume", status: "FAILED", startedAt: at(20 * MIN), errorCode: "EXCEPTION" });
    await rec({ job: "deletion-resume", status: "ABANDONED", startedAt: at(35 * MIN), errorCode: "LEASE_EXPIRED" });
    await skip("deletion-resume", at(45 * MIN));
    await rec({ job: "deletion-resume", trigger: "manual", status: "SUCCEEDED", startedAt: at(48 * MIN) });
    expect(await deletionStale(at(51 * MIN))).toBe(true);
    const [d] = (await diag(at(51 * MIN))).filter((x) => x.job === "deletion-resume");
    expect(d).toMatchObject({ lastStatus: "SKIPPED", consecutiveSkips: 1, contention: "DB_SLOT_HELD" });

    await clean();
    await success("reconcile", at(0));
    await rec({ job: "reconcile", status: "FAILED", startedAt: at(30 * MIN), errorCode: "STEP_FAILED" }); // a step failed: not proof
    await rec({ job: "reconcile", status: "FAILED", startedAt: at(45 * MIN), errorCode: "EXCEPTION" });
    expect((await stale(at(61 * MIN))).map((p) => p.ref)).toContain("reconcile");
    await rec({ job: "reconcile", status: "FAILED", startedAt: at(60 * MIN), errorCode: "INTEGRITY_PROBLEMS" }); // completed every step
    expect((await stale(at(61 * MIN))).map((p) => p.ref)).not.toContain("reconcile"); // never self-locking (7 December fix kept)
  });

  it("10: a failed run followed by a successful retry clears the failure; a stale job is cleared by its next successful run", async () => {
    const fail = await runScheduledJob("reconcile", "scheduled", async () => ({ ok: false, summary: {}, errorCode: "INTEGRITY_PROBLEMS" }), { clock: () => at(37 * SEC), log });
    expect(jobExitCode(fail)).toBe(1);
    expect(await db.billingJobLease.count()).toBe(0); // released: the platform retry can run at once
    const retry = await runScheduledJob("reconcile", "scheduled", async () => ok(), { clock: () => at(80 * SEC), log });
    expect(retry.status).toBe("SUCCEEDED");
    expect(jobExitCode(retry)).toBe(0);

    await success("deletion-resume", at(-60 * MIN));
    expect(await deletionStale(at(0))).toBe(true);
    const run = await runScheduledJob("deletion-resume", "scheduled", async () => ok({ resumed: 0 }), { clock: vi.fn().mockReturnValueOnce(at(5 * MIN)).mockReturnValue(at(5 * MIN + 2 * SEC)), log });
    expect(run.status).toBe("SUCCEEDED");
    expect(await deletionStale(at(15 * MIN))).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------------------- diagnostics and safety

describe("14 / 15: structured diagnostics and unchanged billing protections", () => {
  const STALE_REPORT = (problems: { check: string; ref: string }[]) => {
    const problemCounts: Record<string, number> = {};
    for (const p of problems) problemCounts[p.check] = (problemCounts[p.check] ?? 0) + 1;
    return { at: new Date().toISOString(), steps: { checkoutOrders: { checked: 0, outcomes: {}, errors: 0 }, lifecycle: { advanced: 0 } }, problems, problemCounts };
  };

  it("14: a reconcile that reports BILLING_JOB_STALE prints, per stale job, every diagnostic field and its correlation id — and still fails", async () => {
    const now = Date.now();
    const lastOk = await success("deletion-resume", new Date(now - 70 * MIN));
    await skip("deletion-resume", new Date(now - 55 * MIN));
    const lastSkip = await skip("deletion-resume", new Date(now - 40 * MIN));
    recon.report = STALE_REPORT([{ check: "BILLING_JOB_STALE", ref: "deletion-resume" }]);
    const r = await runBillingJob("reconcile", "scheduled", { env: STAGING, log });
    expect(r.exitCode).toBe(1); // diagnostics never change the verdict
    const line = JSON.parse(lastJobLine());
    expect(line).toMatchObject({ event: "billing_job", job: "reconcile", status: "FAILED", errorCode: "INTEGRITY_PROBLEMS", summary: { problems: { BILLING_JOB_STALE: 1 } } });
    const [d] = line.summary.staleJobs;
    expect(Object.keys(d).sort()).toEqual(["consecutiveSkips", "contention", "correlationId", "expectedIntervalMs", "job", "lastErrorCode", "lastRunId", "lastStatus", "lastSuccessAgeMs", "lastSuccessAt", "reason", "ref", "staleAfterMs", "stuckRuns"].sort());
    expect(d).toMatchObject({
      job: "deletion-resume", ref: "deletion-resume", reason: "NO_RECENT_SUCCESS", lastSuccessAt: lastOk.finishedAt!.toISOString(),
      staleAfterMs: 50 * MIN, expectedIntervalMs: 15 * MIN, lastStatus: "SKIPPED", lastErrorCode: "DB_SLOT_HELD", lastRunId: lastSkip.id,
      consecutiveSkips: 2, contention: "DB_SLOT_HELD", stuckRuns: 0, correlationId: line.runId,
    });
    expect(d.lastSuccessAgeMs).toBeGreaterThan(70 * MIN - 5 * SEC);
    const row = await db.billingJobRun.findUnique({ where: { id: line.runId } });
    expect(row).toMatchObject({ status: "FAILED", errorCode: "INTEGRITY_PROBLEMS", summary: { staleJobs: [expect.objectContaining({ correlationId: line.runId })] } }); // log ↔ BillingJobRun
    expect(lines.join("\n")).not.toMatch(/@|cus_|acct_|rk_(test|live)_|sk_(test|live)_|whsec_|postgres(ql)?:\/\//);
  });

  it("14: without a stale problem the line carries no staleJobs block (counts only, as before)", async () => {
    recon.report = STALE_REPORT([]);
    const r = await runBillingJob("reconcile", "scheduled", { env: STAGING, log });
    expect(r.exitCode).toBe(0);
    expect(JSON.parse(lastJobLine()).summary).toEqual({ steps: expect.any(Object), problems: {} });
  });

  it("15: other integrity problems and step failures still fail exactly as before; refusals still exit 2 before the database", async () => {
    recon.report = STALE_REPORT([{ check: "LEDGER_DRIFT", ref: "g1" }]);
    expect((await runBillingJob("reconcile", "scheduled", { env: STAGING, log })).exitCode).toBe(1);
    expect(JSON.parse(lastJobLine())).toMatchObject({ status: "FAILED", errorCode: "INTEGRITY_PROBLEMS", summary: { problems: { LEDGER_DRIFT: 1 } } });
    expect(JSON.parse(lastJobLine()).summary.staleJobs).toBeUndefined();
    recon.report = { ...STALE_REPORT([]), steps: { refunds: { failed: true } } };
    expect((await runBillingJob("reconcile", "scheduled", { env: STAGING, log })).exitCode).toBe(1);
    expect(JSON.parse(lastJobLine())).toMatchObject({ status: "FAILED", errorCode: "STEP_FAILED" });

    await clean();
    lines.length = 0;
    stripe.ok = false; // the key cannot be verified as the authoritative sandbox
    const refused = await runBillingJob("finance-report", "scheduled", { env: STAGING, log, work: async () => { throw new Error("must not run"); } });
    expect(refused.exitCode).toBe(2);
    expect(JSON.parse(lines[0])).toEqual({ event: "billing_job", job: "finance-report", trigger: "scheduled", status: "REFUSED", errorCode: "STAGING_ACCOUNT_UNVERIFIED" });
    expect(await db.billingJobRun.count()).toBe(0);
    expect(await db.billingJobLease.count()).toBe(0);
    expect(PAYMENT_GATES.livePayments).toBe(false);
  });
});
