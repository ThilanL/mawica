import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";

// Staging readiness C-3, C-5, C-6, C-7: scheduled billing jobs. The runner is exercised against the test database with injected work
// (no Stripe call). Environment checks are pure. Scripts are run only with values they must refuse (exit 2 before any DB/Stripe use).

const stripe = vi.hoisted(() => ({ ok: true }));
vi.mock("@/modules/billing/staging-sandbox", async (importActual) => {
  const actual = await importActual<typeof import("@/modules/billing/staging-sandbox")>();
  return { ...actual, verifyStagingAccount: async (env: Record<string, string | undefined>) => actual.stagingOperationsCheck(env).ok && stripe.ok };
});

import { jobEnvironmentCheck, jobExitCode, runBillingJob, verifyJobEnvironment } from "@/modules/billing/job-commands";
import { acquireJobLease, BILLING_JOBS, JOB_DB_SLOT, heartbeatJob, isBillingJob, JOB_HISTORY_KEEP_MS, releaseJobLease, runScheduledJob, staleJobProblems, type JobOutcome } from "@/modules/billing/jobs";
import { reconcileAll } from "@/modules/billing/integrity";
import { STAGING_ORIGIN } from "@/modules/billing/staging-sandbox";

const ROOT = path.resolve(__dirname, "..");
const read = (f: string) => readFileSync(path.join(ROOT, f), "utf8");
const T0 = new Date("2027-05-01T00:00:00.000Z");
const at = (ms: number) => new Date(T0.getTime() + ms);
const MIN = 60_000;
const KEY = `rk_test_51UenarLaifZsdpf9${"Z".repeat(80)}`;
const LOCAL = { NODE_ENV: "development", STRIPE_SECRET_KEY: `rk_test_${"Z".repeat(40)}` } as Record<string, string | undefined>;
const STAGING = { NODE_ENV: "production", MAWICA_DEPLOY_ENV: "staging", NEXT_PUBLIC_SITE_URL: STAGING_ORIGIN, BETTER_AUTH_URL: STAGING_ORIGIN, STRIPE_SECRET_KEY: KEY } as Record<string, string | undefined>;
const ok = (summary: Record<string, unknown> = { done: 1 }): JobOutcome => ({ ok: true, summary });
const lines: string[] = [];
const log = (l: string) => { lines.push(l); };
const clean = async () => { await db.$executeRaw`DELETE FROM "BillingJobRun"`; await db.$executeRaw`DELETE FROM "BillingJobLease"`; };
const runs = () => db.billingJobRun.findMany({ orderBy: { startedAt: "asc" } });

beforeEach(async () => { await clean(); lines.length = 0; stripe.ok = true; });
afterAll(clean); // later files run reconcileAll on this database: leave no scheduled history behind

describe("C-6 database lease", () => {
  it("is taken atomically: of many concurrent attempts exactly one wins; it can be taken again only after release or expiry", async () => {
    const ids = Array.from({ length: 8 }, () => crypto.randomUUID());
    const won = await Promise.all(ids.map((id) => acquireJobLease("reconcile", id, T0)));
    expect(won.filter(Boolean)).toHaveLength(1);
    const holder = ids[won.indexOf(true)];
    expect(await acquireJobLease("reconcile", crypto.randomUUID(), at(BILLING_JOBS.reconcile.leaseMs - 1))).toBe(false);
    expect(await acquireJobLease("deletion-resume", crypto.randomUUID(), T0)).toBe(true); // leases are per job
    expect(await heartbeatJob("reconcile", holder, at(4 * MIN))).toBe(true); // extends to 4 + 5 minutes
    expect(await acquireJobLease("reconcile", crypto.randomUUID(), at(6 * MIN))).toBe(false);
    expect(await acquireJobLease("reconcile", crypto.randomUUID(), at(9 * MIN))).toBe(true); // expired: taken over
    expect(await heartbeatJob("reconcile", holder, at(9 * MIN))).toBe(false); // the old holder learns it lost the lease
    await releaseJobLease("reconcile", holder); // releasing a lease you no longer hold changes nothing
    expect(await acquireJobLease("reconcile", crypto.randomUUID(), at(10 * MIN))).toBe(false);
  });

  it("the database refuses unknown jobs and inconsistent rows", async () => {
    await expect(db.$executeRaw`INSERT INTO "BillingJobLease" (job, "runId", "acquiredAt", "expiresAt") VALUES ('drop-tables', gen_random_uuid(), now(), now() + interval '1 minute')`).rejects.toThrow();
    await expect(db.billingJobRun.create({ data: { job: "reconcile", trigger: "cron", status: "RUNNING", startedAt: T0, heartbeatAt: T0 } })).rejects.toThrow();
    await expect(db.billingJobRun.create({ data: { job: "reconcile", trigger: "scheduled", status: "SUCCEEDED", startedAt: T0, heartbeatAt: T0 } })).rejects.toThrow(); // finished needs finishedAt
  });
});

describe("C-6 / C-7 runner: history, overlap, failure, retry, stuck recovery", () => {
  it("records a successful run with start, finish, duration and counts, prints one JSON line and releases the lease", async () => {
    const clock = vi.fn().mockReturnValueOnce(T0).mockReturnValue(at(1234));
    const r = await runScheduledJob("reconcile", "scheduled", async () => ok({ steps: { lifecycle: { advanced: 0 } }, problems: {} }), { clock, log });
    expect(r).toMatchObject({ event: "billing_job", job: "reconcile", trigger: "scheduled", status: "SUCCEEDED", durationMs: 1234, abandoned: 0 });
    expect(jobExitCode(r)).toBe(0);
    const [row] = await runs();
    expect(row).toMatchObject({ id: r.runId, status: "SUCCEEDED", startedAt: T0, finishedAt: at(1234), durationMs: 1234, errorCode: null, summary: { steps: { lifecycle: { advanced: 0 } }, problems: {} } });
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0])).toMatchObject({ event: "billing_job", status: "SUCCEEDED", runId: r.runId });
    expect(await db.billingJobLease.count()).toBe(0);
  });

  it("an overlapping run is SKIPPED (exit 0) and never runs its work", async () => {
    let release!: () => void;
    const slow = new Promise<void>((res) => { release = res; });
    const work = vi.fn(async () => { await slow; return ok(); });
    const first = runScheduledJob("reconcile", "scheduled", work, { clock: () => T0, log });
    await vi.waitFor(async () => expect(await db.billingJobLease.count({ where: { job: "reconcile" } })).toBe(1));
    const second = await runScheduledJob("reconcile", "scheduled", work, { clock: () => at(MIN), log });
    expect(second).toMatchObject({ status: "SKIPPED", errorCode: "LEASE_HELD" });
    expect(jobExitCode(second)).toBe(0);
    release();
    expect((await first).status).toBe("SUCCEEDED");
    expect(work).toHaveBeenCalledTimes(1);
    expect((await runs()).map((x) => x.status).sort()).toEqual(["SKIPPED", "SUCCEEDED"]);
  });

  it("P2D: only one billing job at a time holds the shared database slot; another job is SKIPPED (DB_SLOT_HELD) and its lease is given back", async () => {
    let release!: () => void;
    const slow = new Promise<void>((res) => { release = res; });
    const first = runScheduledJob("reconcile", "scheduled", async () => { await slow; return ok(); }, { clock: () => T0, log });
    await vi.waitFor(async () => expect(await db.billingJobLease.count({ where: { job: JOB_DB_SLOT } })).toBe(1));
    const other = vi.fn(async () => ok());
    const second = await runScheduledJob("deletion-resume", "scheduled", other, { clock: () => at(MIN), log });
    expect(second).toMatchObject({ status: "SKIPPED", errorCode: "DB_SLOT_HELD" });
    expect(other).not.toHaveBeenCalled();
    expect(await db.billingJobLease.count({ where: { job: "deletion-resume" } })).toBe(0); // given back: the next schedule can run it
    release();
    expect((await first).status).toBe("SUCCEEDED");
    expect(await db.billingJobLease.count()).toBe(0);
    expect((await runScheduledJob("deletion-resume", "scheduled", other, { clock: () => at(2 * MIN), log })).status).toBe("SUCCEEDED");
  });

  it("a failure is recorded as FAILED with a code only (never the error text), exits 1, and releases the lease so a retry runs at once", async () => {
    const r = await runScheduledJob("finance-report", "scheduled", async () => { throw new Error("cus_secret@example.test acct_123 rk_test_leak"); }, { clock: () => T0, log });
    expect(r).toMatchObject({ status: "FAILED", errorCode: "EXCEPTION" });
    expect(jobExitCode(r)).toBe(1);
    expect(lines.join("\n")).not.toMatch(/cus_secret|acct_123|rk_test_leak|example\.test/);
    expect(JSON.stringify(await runs())).not.toMatch(/cus_secret|acct_123|rk_test_leak/);
    const retry = await runScheduledJob("finance-report", "scheduled", async () => ok(), { clock: () => at(1000), log });
    expect(retry.status).toBe("SUCCEEDED");
  });

  it("work that reports a problem fails with its code", async () => {
    const r = await runScheduledJob("reconcile", "scheduled", async () => ({ ok: false, summary: { problems: { LEDGER_DRIFT: 1 } }, errorCode: "INTEGRITY_PROBLEMS" }), { clock: () => T0, log });
    expect(r).toMatchObject({ status: "FAILED", errorCode: "INTEGRITY_PROBLEMS", summary: { problems: { LEDGER_DRIFT: 1 } } });
  });

  it("recovers a stuck run: once its lease expires, the next run takes over and closes it as ABANDONED", async () => {
    const stuck = crypto.randomUUID();
    await db.billingJobRun.create({ data: { id: stuck, job: "reconcile", trigger: "scheduled", status: "RUNNING", startedAt: T0, heartbeatAt: T0 } });
    expect(await acquireJobLease("reconcile", stuck, T0)).toBe(true); // the killed run's lease, never released
    const early = await runScheduledJob("reconcile", "scheduled", async () => ok(), { clock: () => at(2 * MIN), log });
    expect(early.status).toBe("SKIPPED"); // still within the lease: assume it is alive
    const later = await runScheduledJob("reconcile", "scheduled", async () => ok(), { clock: () => at(15 * MIN), log });
    expect(later).toMatchObject({ status: "SUCCEEDED", abandoned: 1 });
    expect(await db.billingJobRun.findUnique({ where: { id: stuck } })).toMatchObject({ status: "ABANDONED", errorCode: "LEASE_EXPIRED", finishedAt: at(15 * MIN), durationMs: 15 * MIN });
  });

  it("a run that loses its lease while working is marked FAILED (LEASE_LOST)", async () => {
    const r = await runScheduledJob("deletion-resume", "scheduled", async () => {
      await db.$executeRaw`UPDATE "BillingJobLease" SET "runId" = gen_random_uuid() WHERE job = 'deletion-resume'`; // another run took over
      await new Promise((res) => setTimeout(res, 120));
      return ok();
    }, { log, heartbeatMs: 30 });
    expect(r).toMatchObject({ status: "FAILED", errorCode: "LEASE_LOST" });
  });

  it("heartbeats while working (lease and run heartbeat move forward)", async () => {
    let seen: Date | null = null;
    await runScheduledJob("reconcile", "manual", async () => {
      const before = (await db.billingJobLease.findFirst({ where: { job: "reconcile" } }))!.expiresAt;
      await new Promise((res) => setTimeout(res, 150));
      seen = (await db.billingJobLease.findFirst({ where: { job: "reconcile" } }))!.expiresAt;
      expect(seen.getTime()).toBeGreaterThan(before.getTime());
      return ok();
    }, { log, heartbeatMs: 30 });
    expect(seen).not.toBeNull();
  });

  it("prunes completed history older than 90 days, keeps failures and abandoned runs", async () => {
    const old = at(-JOB_HISTORY_KEEP_MS - MIN);
    for (const status of ["SUCCEEDED", "SKIPPED", "FAILED", "ABANDONED"] as const) {
      await db.billingJobRun.create({ data: { job: "reconcile", trigger: "scheduled", status, startedAt: old, heartbeatAt: old, finishedAt: old } });
    }
    await runScheduledJob("reconcile", "scheduled", async () => ok(), { clock: () => T0, log });
    expect((await runs()).map((x) => x.status).sort()).toEqual(["ABANDONED", "FAILED", "SUCCEEDED"]);
  });
});

describe("C-7 BILLING_JOB_STALE integrity check", () => {
  const add = (job: string, trigger: string, status: "SUCCEEDED" | "RUNNING" | "FAILED", startedAt: Date, heartbeatAt = startedAt, errorCode: string | null = null) =>
    db.billingJobRun.create({ data: { job, trigger, status, startedAt, heartbeatAt, finishedAt: status === "RUNNING" ? null : startedAt, errorCode } });
  const check = (now: Date) => db.$transaction((tx) => staleJobProblems(tx, now));

  it("reports nothing without scheduled runs (local and test databases), or with manual runs only", async () => {
    expect(await check(T0)).toEqual([]);
    await add("reconcile", "manual", "FAILED", at(-48 * 60 * MIN));
    expect(await check(T0)).toEqual([]);
  });

  it("reports a job whose last scheduled success is too old, and a run that stopped heartbeating", async () => {
    await add("reconcile", "scheduled", "SUCCEEDED", at(-30 * MIN));
    await add("deletion-resume", "scheduled", "SUCCEEDED", at(-51 * MIN)); // Phase 2: deletion-resume is stale after 50 min (was 30)
    await add("finance-report", "scheduled", "SUCCEEDED", at(-25 * 60 * MIN));
    expect(await check(T0)).toEqual([{ check: "BILLING_JOB_STALE", ref: "deletion-resume" }]);
    await add("reconcile", "scheduled", "RUNNING", at(-11 * MIN));
    expect(await check(T0)).toContainEqual({ check: "BILLING_JOB_STALE", ref: "reconcile:stuck" });
  });

  it("a job that has never succeeded is stale only once its first scheduled run is that old (no alarm on the very first run)", async () => {
    await add("reconcile", "scheduled", "RUNNING", T0);
    expect(await check(at(MIN))).toEqual([]);
    expect(await check(at(61 * MIN))).toContainEqual({ check: "BILLING_JOB_STALE", ref: "reconcile" });
  });

  it("reconcile is never locked by its own failures: a finished FAILED reconcile run counts as alive; other jobs still need a success", async () => {
    await add("reconcile", "scheduled", "SUCCEEDED", at(-6 * 60 * MIN)); // before a platform gap
    await add("reconcile", "scheduled", "FAILED", at(-15 * MIN), undefined, "INTEGRITY_PROBLEMS"); // first run after the gap (completed every step, reported its own staleness)
    await add("deletion-resume", "scheduled", "SUCCEEDED", at(-10 * MIN));
    await add("finance-report", "scheduled", "SUCCEEDED", at(-60 * MIN));
    expect(await check(T0)).toEqual([]);
    await add("deletion-resume", "scheduled", "FAILED", at(-5 * MIN)); // a failed deletion-resume run is NOT proof of health
    expect(await check(at(45 * MIN))).toContainEqual({ check: "BILLING_JOB_STALE", ref: "deletion-resume" });
  });

  it("is part of the reconciliation's integrity checks", async () => {
    await add("finance-report", "scheduled", "FAILED", at(-27 * 60 * MIN));
    const problems = await db.$transaction((tx) => reconcileAll(tx, T0), { timeout: 60_000 });
    expect(problems).toContainEqual({ check: "BILLING_JOB_STALE", ref: "finance-report" });
  });
});

describe("C-3 / C-5 job environments", () => {
  it("local: allowed outside a production build; Stripe jobs need the restricted sandbox key, deletion resume does not", () => {
    expect(jobEnvironmentCheck("reconcile", LOCAL)).toEqual({ ok: true, deploy: "local" });
    expect(jobEnvironmentCheck("reconcile", { ...LOCAL, MAWICA_DEPLOY_ENV: "local" })).toEqual({ ok: true, deploy: "local" });
    expect(jobEnvironmentCheck("finance-report", { ...LOCAL, STRIPE_SECRET_KEY: "sk_test_" + "Z".repeat(40) })).toMatchObject({ ok: false, code: "LOCAL_KEY" });
    expect(jobEnvironmentCheck("deletion-resume", { NODE_ENV: "development" })).toEqual({ ok: true, deploy: "local" });
    expect(jobEnvironmentCheck("reconcile", { ...LOCAL, NODE_ENV: "production" })).toMatchObject({ ok: false, code: "PRODUCTION_BUILD" });
  });

  it("staging: the staging operations conditions and the verified authoritative account (the purchase switch is not needed)", async () => {
    for (const job of ["reconcile", "finance-report", "deletion-resume"] as const) {
      expect(await verifyJobEnvironment(job, STAGING)).toEqual({ ok: true, deploy: "staging" });
    }
    expect(jobEnvironmentCheck("reconcile", { ...STAGING, NEXT_PUBLIC_SITE_URL: "https://mawica.com" })).toMatchObject({ ok: false, code: "STAGING_HOST" });
    expect(jobEnvironmentCheck("reconcile", { ...STAGING, STRIPE_SECRET_KEY: `rk_test_51AbCdEfGhIjKlMnOp${"Z".repeat(80)}` })).toMatchObject({ ok: false, code: "STAGING_ACCOUNT" });
    expect(jobEnvironmentCheck("deletion-resume", { ...STAGING, MAWICA_ENV: "local" })).toMatchObject({ ok: false, code: "STAGING_TEST_ONLY_SWITCH" });
    stripe.ok = false;
    expect(await verifyJobEnvironment("reconcile", STAGING)).toMatchObject({ ok: false, code: "STAGING_ACCOUNT_UNVERIFIED" });
  });

  it("anything else is refused; production (P2B) is refused unless every production billing condition holds", () => {
    for (const deploy of ["prod", "Staging", "preview"]) {
      expect(jobEnvironmentCheck("reconcile", { ...STAGING, MAWICA_DEPLOY_ENV: deploy })).toMatchObject({ ok: false, code: "ENVIRONMENT_NOT_APPROVED" });
    }
    // The staging settings in production: wrong host first; live payments are off in code, so production can never pass today.
    expect(jobEnvironmentCheck("reconcile", { ...STAGING, MAWICA_DEPLOY_ENV: "production" })).toMatchObject({ ok: false, code: "PRODUCTION_HOST" });
    const prodHost = { ...STAGING, MAWICA_DEPLOY_ENV: "production", NEXT_PUBLIC_SITE_URL: "https://www.mawica.com", BETTER_AUTH_URL: "https://www.mawica.com" };
    expect(jobEnvironmentCheck("reconcile", prodHost)).toMatchObject({ ok: false, code: "PRODUCTION_KEY" }); // a sandbox key in production
  });

  it("a refused job exits 2 before touching the database, and says why in one line", async () => {
    const r = await runBillingJob("reconcile", "scheduled", { env: { ...STAGING, MAWICA_DEPLOY_ENV: "production" }, log, work: async () => { throw new Error("must not run"); } });
    expect(r.exitCode).toBe(2);
    expect(JSON.parse(lines[0])).toEqual({ event: "billing_job", job: "reconcile", trigger: "scheduled", status: "REFUSED", errorCode: "PRODUCTION_HOST" });
    expect(await db.billingJobRun.count()).toBe(0);
  });

  it("an accepted job runs under the lease with history (injected work: no Stripe call)", async () => {
    const r = await runBillingJob("deletion-resume", "manual", { env: STAGING, log, work: async () => ok({ resumed: 0 }) });
    expect(r.exitCode).toBe(0);
    expect(await runs()).toMatchObject([{ job: "deletion-resume", trigger: "manual", status: "SUCCEEDED", summary: { resumed: 0 } }]);
  });

  it("job names are a closed set", () => {
    expect(["reconcile", "finance-report", "deletion-resume"].every(isBillingJob)).toBe(true);
    for (const bad of ["", "__proto__", "constructor", "toString", "Reconcile"]) expect(isBillingJob(bad)).toBe(false);
  });
});

describe("C-3 scripts: scheduled entry points refuse early", () => {
  const run = (script: string, args: string[], env: Record<string, string>) => {
    try {
      execFileSync(path.join(ROOT, "node_modules/.bin/tsx"), ["--conditions=react-server", script, ...args], { cwd: ROOT, env: { ...process.env, ...env }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 });
      return { code: 0, out: "", err: "" };
    } catch (e) {
      const x = e as { status: number; stdout: string; stderr: string };
      return { code: x.status, out: x.stdout, err: x.stderr };
    }
  };
  it("billing:reconcile --scheduled cannot be combined with --local or --now; refuses production", () => {
    expect(run("scripts/billing-reconcile.mts", ["--scheduled", "--local"], {})).toMatchObject({ code: 2, err: expect.stringContaining("cannot be combined") });
    expect(run("scripts/billing-reconcile.mts", ["--scheduled", "--now", "2027-01-01T00:00:00Z"], {})).toMatchObject({ code: 2 });
    const prod = run("scripts/billing-reconcile.mts", ["--scheduled"], { MAWICA_DEPLOY_ENV: "production", NODE_ENV: "production" });
    expect(prod.code).toBe(2);
    expect(prod.out).toMatch(/"status":"REFUSED","errorCode":"PRODUCTION_[A-Z_]+"/); // P2B: production needs every live condition
  });
  it("billing:job rejects unknown jobs and extra arguments; refuses a staging environment that fails the conditions", () => {
    expect(run("scripts/billing-job.mts", ["drop"], {})).toMatchObject({ code: 2, err: expect.stringContaining("usage") });
    expect(run("scripts/billing-job.mts", ["reconcile", "--now", "x"], {})).toMatchObject({ code: 2, err: expect.stringContaining("usage") });
    const r = run("scripts/billing-job.mts", ["deletion-resume"], { MAWICA_DEPLOY_ENV: "staging", NODE_ENV: "production", NEXT_PUBLIC_SITE_URL: "https://mawica.com", BETTER_AUTH_URL: "https://mawica.com", STRIPE_SECRET_KEY: KEY });
    expect(r.code).toBe(2);
    expect(r.out).toContain('"errorCode":"STAGING_HOST"');
  });
  it("the scheduled commands print only the runner's JSON lines (counts and codes)", () => {
    const reconcile = read("scripts/billing-reconcile.mts");
    expect(reconcile.match(/console\.log\(/g)).toHaveLength(1); // the existing local summary only
    expect(reconcile).toContain('runBillingJob("reconcile", "scheduled")');
    const job = read("scripts/billing-job.mts");
    expect(job).not.toMatch(/console\.log\(/);
    expect(read("package.json")).toContain('"billing:job": "tsx --conditions=react-server scripts/billing-job.mts"');
  });
});
