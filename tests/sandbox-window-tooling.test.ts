import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { PAYMENT_GATES } from "@/modules/billing/flags";
import { sandboxTestClockId, TestClockRefusedError } from "@/modules/billing/purchase-gate";
import { isSandboxDatabase, SANDBOX_DB } from "../scripts/sandbox-db.mjs";

// Consolidated sandbox window tooling (owner-approved 3 December 2026: D-1–D-4, P-0–P-6). Every tool is local-only, sandbox-database-only
// and fails closed. Guards are checked by running the scripts with values that must be refused (they exit before any database or
// Stripe call) and by reading their source. No real key, Stripe call or sandbox database is used here.

const ROOT = path.resolve(__dirname, "..");
const read = (f: string) => readFileSync(path.join(ROOT, f), "utf8");
const FAKE_KEY = `rk_test_${"Z".repeat(40)}`; // obviously fake, shaped like a restricted sandbox key
const local = { STRIPE_SECRET_KEY: FAKE_KEY, NODE_ENV: "development" } as Record<string, string>;
const OTHER_DB = "postgresql://u:p@127.0.0.1:5433/mawica_test";

/** Runs a script with tsx and returns its exit code and stderr (never stdout of a real run: these calls are refused early). */
function run(script: string, args: string[], env: Record<string, string>) {
  try {
    execFileSync(path.join(ROOT, "node_modules/.bin/tsx"), ["--conditions=react-server", script, ...args], { cwd: ROOT, env: { ...process.env, ...env }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 });
    return { code: 0, err: "" };
  } catch (e) {
    const x = e as { status: number; stderr: string };
    return { code: x.status, err: x.stderr };
  }
}

describe("P-3 test clock binding (sandbox only, fail closed)", () => {
  it("is off unless set, honoured only in the local sandbox, and refused everywhere else", () => {
    expect(sandboxTestClockId({ ...local })).toBeNull();
    expect(sandboxTestClockId({ ...local, STRIPE_TEST_CLOCK_ID: "  " })).toBeNull();
    expect(sandboxTestClockId({ ...local, STRIPE_TEST_CLOCK_ID: "clock_1AbCdEfGhIjK" })).toBe("clock_1AbCdEfGhIjK");
    expect(sandboxTestClockId({ ...local, MAWICA_DEPLOY_ENV: "local", STRIPE_TEST_CLOCK_ID: "clock_1AbCdEfGhIjK" })).toBe("clock_1AbCdEfGhIjK");
    const refused: Record<string, string>[] = [
      { ...local, NODE_ENV: "production" },
      { ...local, MAWICA_DEPLOY_ENV: "staging" },
      { ...local, MAWICA_DEPLOY_ENV: "production" },
      { ...local, STRIPE_SECRET_KEY: "sk_test_" + "Z".repeat(40) },
      { ...local, STRIPE_SECRET_KEY: "rk_live_" + "Z".repeat(40) },
      { ...local, STRIPE_SECRET_KEY: "" },
    ];
    for (const env of refused) expect(() => sandboxTestClockId({ ...env, STRIPE_TEST_CLOCK_ID: "clock_1AbCdEfGhIjK" })).toThrow(TestClockRefusedError);
    for (const bad of ["clock_", "clock_short", "cus_1AbCdEfGhIjK", "clock_1AbCdEf;drop", "CLOCK_1AbCdEfGhIjK"]) {
      expect(() => sandboxTestClockId({ ...local, STRIPE_TEST_CLOCK_ID: bad })).toThrow(TestClockRefusedError);
    }
  });

  it("only new customers get the clock, through the one customer-creation call; nothing else reads it", () => {
    const gw = read("src/modules/billing/stripe-gateway.ts");
    expect(gw).toMatch(/const testClock = sandboxTestClockId\(\);\s*return client\(\)\.customers\.create\(\s*\{ description: "Mawica wallet", metadata: \{ mawica_account_id: accountId \}, \.\.\.\(email \? \{ email \} : \{\}\), \.\.\.\(testClock \? \{ test_clock: testClock \} : \{\}\) \}/);
    expect(gw.match(/test_clock/g)).toHaveLength(1);
    expect(gw.match(/sandboxTestClockId\(\)/g)).toHaveLength(1); // the one call
  });

  it("live payments and every committed gate stay off", () => {
    expect(Object.values(PAYMENT_GATES).every((v) => v === false)).toBe(true);
  });
});

describe("sandbox database identity", () => {
  it("accepts only the loopback sandbox database on 5433", () => {
    expect(isSandboxDatabase(`postgresql://u:p@127.0.0.1:5433/${SANDBOX_DB}`)).toBe(true);
    expect(isSandboxDatabase(`postgresql://u:p@localhost:5433/${SANDBOX_DB}?schema=public`)).toBe(true);
    for (const u of [undefined, "", "nonsense", OTHER_DB, `postgresql://u:p@db.example.test:5433/${SANDBOX_DB}`, `postgresql://u:p@127.0.0.1:5432/${SANDBOX_DB}`, `postgresql://u:p@127.0.0.1:5433/${SANDBOX_DB}_x`]) {
      expect(isSandboxDatabase(u)).toBe(false);
    }
  });
});

describe("P-4 billing:reconcile --now", () => {
  it("is refused without --local, with a malformed time, and off the sandbox database", () => {
    const base = { DATABASE_URL: OTHER_DB, STRIPE_SECRET_KEY: FAKE_KEY };
    expect(run("scripts/billing-reconcile.mts", ["--now", "2027-01-02T00:05:00Z"], base)).toMatchObject({ code: 2, err: expect.stringContaining("only with --local") });
    expect(run("scripts/billing-reconcile.mts", ["--local", "--now", "tomorrow"], base)).toMatchObject({ code: 2, err: expect.stringContaining("ISO time") });
    expect(run("scripts/billing-reconcile.mts", ["--local", "--now", "2027-01-02T00:05:00"], base)).toMatchObject({ code: 2, err: expect.stringContaining("ISO time") }); // no zone
    expect(run("scripts/billing-reconcile.mts", ["--local", "--now", "2027-01-02T00:05:00Z"], base)).toMatchObject({ code: 2, err: expect.stringContaining("sandbox database") });
  });
  it("passes the time to the local steps only", () => {
    const src = read("scripts/billing-reconcile.mts");
    expect(src).toContain("runBillingReconciliation({ stripe: !local, now })");
    expect(src.match(/console\.log\(/g)).toHaveLength(1); // counts only
  });
});

describe("P-5 sandbox refund script", () => {
  it("refuses any database but the sandbox, and any deployed environment", () => {
    expect(run("scripts/sandbox-refund.mts", ["list", "--email", "x@example.test"], { DATABASE_URL: OTHER_DB })).toMatchObject({ code: 2, err: expect.stringContaining("not the sandbox database") });
    expect(run("scripts/sandbox-refund.mts", ["list", "--email", "x@example.test"], { DATABASE_URL: OTHER_DB, MAWICA_DEPLOY_ENV: "staging" })).toMatchObject({ code: 2, err: expect.stringContaining("local sandbox window only") });
  });
  it("uses only the product's refund services; its one Stripe write is the approved-refund submission, behind the runtime guard", () => {
    const src = read("scripts/sandbox-refund.mts");
    expect(src).not.toMatch(/from "stripe"|new Stripe|\.refunds\.create|stripeGateway|getStripe/);
    expect(src).not.toMatch(/\b(INSERT|UPDATE|DELETE)\s/); // read-only queries; every change goes through the services
    expect(src).toMatch(/if \(!purchaseRuntimeAllowed\(\)\) fail\([^)]*\);\s*const \{ submitApprovedRefundToStripe \}/);
    expect(src).toContain('const STAFF = { type: "STAFF", id: "owner-sandbox", role: "FINANCE" } as const;');
  });
});

describe("P-6 live-mode replay", () => {
  it("re-signs under a derived id, marks event and object live, and still sends only to a local endpoint", () => {
    const src = read("scripts/e2b-b5-webhook-replay.mts");
    expect(src).toContain('id: `${event.id}livemodecheck`, livemode: true');
    expect(src).toMatch(/object: \{ \.\.\.\(event\.data\.object as unknown as Record<string, unknown>\), livemode: true \}/);
    expect(src).toContain('if (!["localhost", "127.0.0.1"].includes(new URL(target).hostname))');
    expect(src).toContain('if (event.livemode) { console.error("Refusing: live event"); process.exit(2); }');
  });
});

describe("P-1 runtime preflight", () => {
  it("checks the runtime key against Key C by default, Key B only on request, and Key S only from the owner's hidden input", () => {
    const src = read("scripts/stripe-key-preflight.mts");
    expect(src).toContain('const runtimeName: Name = process.argv.includes("--as") && asArg === "Key B" ? "Key B" : "Key C";');
    expect(src).toContain('{ "Key S": process.env.MAWICA_KEY_S?.trim() ?? "" }');
    expect(src).toMatch(/billingPortal\.configurations\.list\(\{ limit: 1 \}\)/);
    expect(src).toMatch(/testHelpers\.testClocks\.list\(\{ limit: 1 \}\)/);
  });
});
