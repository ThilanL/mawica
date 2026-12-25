// B12 production operator path (scripts/ops.mts → src/modules/ops). Runs the CLI entry (runOps) against the test database with a
// file deletion registry; no Azure, no Stripe, no email. Fixtures use their own users, cards and (for retention) dates in 1999 so the
// global candidate sets of other test files never interfere.
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { ensureWallet } from "@/modules/wallet/wallet";
import { publishOwnedCard } from "@/modules/wallet/publish";
import { createSchedule } from "@/modules/scheduling/service";
import { claimDue, releaseClaim } from "@/modules/delivery/queue";
import { AccountSuspendedError, isSuspendedUser } from "@/modules/account/suspension";
import { requestAccountDeletion, DeletionRejectedError } from "@/modules/account/deletion";
import { assertOpsEnvironment, maskEmail, OpsRefusal, operatorId, redact } from "@/modules/ops/guard";
import { decodeArgv, runOps } from "@/modules/ops/cli";
import { OPS_RETENTION_CATEGORIES } from "@/modules/ops/service";
import { executeRetentionCleanup, planRetentionCleanup, storedPlan } from "@/modules/retention/cleanup";
import { RETENTION_POLICY } from "@/modules/retention/policy";

const T0 = new Date("2027-09-01T00:00:00.000Z");
const DAY = 86_400_000;
const ENV = { ...process.env, MAWICA_DEPLOY_ENV: "test", MAWICA_OPERATOR: "ops-vitest" } as Record<string, string | undefined>;
const users: string[] = [];
let regFile = "";
let k = 0;
const key = () => `opskey_${Date.now().toString(36)}_${(++k).toString(36)}`.padEnd(20, "x");
const slug = () => `op${Math.random().toString(36).slice(2, 12)}`;

async function ops(args: string[], now = T0, env = ENV) {
  const out: string[] = [], err: string[] = [];
  const code = await runOps(args, env, { out: (l) => out.push(l), err: (l) => err.push(l), now: () => now });
  const text = out.join("\n");
  const json = <T,>(): T => { const s = text.indexOf("\n{"), a = text.indexOf("\n["); const i = [s, a].filter((x) => x >= 0).sort((x, y) => x - y)[0]; let depth = 0, j = i + 1; for (; j < text.length; j++) { const c = text[j]; if (c === "{" || c === "[") depth++; else if (c === "}" || c === "]") { depth--; if (!depth) break; } } return JSON.parse(text.slice(i + 1, j + 1)) as T; };
  return { code, text, err: err.join("\n"), all: `${text}\n${err.join("\n")}`, json };
}
const tokenIn = (text: string) => /--confirm (\S+)/.exec(text)?.[1] ?? "";

async function person(o: { verified?: boolean } = {}) {
  const id = crypto.randomUUID();
  const email = `Ops.${id.slice(0, 8)}@ops.example.test`.toLowerCase();
  await db.user.create({ data: { id, name: "", email, emailVerified: o.verified ?? true } });
  users.push(id);
  await db.profile.create({ data: { userId: id, displayName: "Fixture", termsAcceptedAt: T0 } });
  const acc = await db.$transaction((tx) => ensureWallet(tx, { id, email, emailVerified: o.verified ?? true }, T0));
  return { u: { id, email, emailVerified: o.verified ?? true }, acc };
}
type P = Awaited<ReturnType<typeof person>>;
const session = (p: P) => db.session.create({ data: { userId: p.u.id, token: `t_${crypto.randomUUID()}`, expiresAt: new Date(T0.getTime() + 14 * DAY), ipAddress: "203.0.113.9" } });
const publish = (p: P, message = "Secret message text") => publishOwnedCard({ templateKey: "snow-globe", recipientName: "Rae", senderName: "Sam", message, musicTrackId: "snowlight-on-the-sleigh-path" }, p.u, { idempotencyKey: key(), now: T0 });
const schedule = (p: P, localDate = "2027-09-10") => createSchedule({ templateKey: "snow-globe", recipientName: "Leo", senderName: "Sam", message: "Soon", musicTrackId: "snowlight-on-the-sleigh-path", saveRecipient: true, channel: "LINK", schedule: { localDate, localTime: "09:00", timeZone: "UTC" } } as never, p.u, { idempotencyKey: key(), now: T0 });

beforeAll(() => {
  regFile = join(mkdtempSync(join(tmpdir(), "ops-reg-")), "registry.jsonl");
  process.env.MAWICA_DELETION_REGISTRY_PATH = regFile; // configuredDeletionRegistry() → this file (the service reads process.env)
});
afterAll(async () => {
  delete process.env.MAWICA_DELETION_REGISTRY_PATH;
  await db.scheduledDelivery.deleteMany({ where: { ownerId: { in: users } } }); // the delivery queue is global: leave none behind
  await db.$disconnect();
});

describe("guards (before any database connection)", () => {
  const url = (h: string, port = "5432") => `postgresql://u:p@${h}:${port}/mawica`;
  it("--env must be explicit and equal MAWICA_DEPLOY_ENV; the database must belong to that environment", () => {
    vi.stubEnv("MAWICA_PG_PORT", undefined); // the default cluster port (5433), whatever cluster this run itself uses
    try {
      const prd = "psql-mawica-prd-ab12c.postgres.database.azure.com", stg = "psql-mawica-stg-ab12c.postgres.database.azure.com";
      expect(() => assertOpsEnvironment(undefined, { MAWICA_DEPLOY_ENV: "production" })).toThrow(/--env production\|staging\|test is required/);
      expect(() => assertOpsEnvironment("prod", { MAWICA_DEPLOY_ENV: "production" })).toThrow(OpsRefusal);
      expect(() => assertOpsEnvironment("production", { MAWICA_DEPLOY_ENV: "staging", NODE_ENV: "production", DATABASE_URL: url(prd) })).toThrow(/does not match/);
      expect(() => assertOpsEnvironment("production", { NODE_ENV: "production", DATABASE_URL: url(prd) })).toThrow(/MAWICA_DEPLOY_ENV=unset/);
      expect(assertOpsEnvironment("production", { MAWICA_DEPLOY_ENV: "production", NODE_ENV: "production", DATABASE_URL: url(prd) })).toBe("production");
      expect(() => assertOpsEnvironment("production", { MAWICA_DEPLOY_ENV: "production", NODE_ENV: "production", DATABASE_URL: url(stg) })).toThrow(/not the production server/);
      expect(() => assertOpsEnvironment("staging", { MAWICA_DEPLOY_ENV: "staging", NODE_ENV: "production", DATABASE_URL: url(prd) })).toThrow(/not the staging server/);
      expect(() => assertOpsEnvironment("production", { MAWICA_DEPLOY_ENV: "production", NODE_ENV: "test", DATABASE_URL: url(prd) })).toThrow(/Refusing/);
      expect(() => assertOpsEnvironment("production", { MAWICA_DEPLOY_ENV: "production", NODE_ENV: "production", DATABASE_URL: url("localhost", "5433") })).toThrow(/not the production server/);
      expect(() => assertOpsEnvironment("test", { MAWICA_DEPLOY_ENV: "test", DATABASE_URL: url("localhost", "5432") })).toThrow(/Never the shared Postgres/);
      expect(() => assertOpsEnvironment("test", { MAWICA_DEPLOY_ENV: "test", NODE_ENV: "production", DATABASE_URL: url(prd) })).toThrow(/needs the local Mawica cluster/);
      expect(assertOpsEnvironment("test", { MAWICA_DEPLOY_ENV: "test", DATABASE_URL: url("127.0.0.1", "5433") })).toBe("test");
    } finally { vi.unstubAllEnvs(); }
  });
  it("operator handles are never emails; emails and IPs are masked in output; prod.sh's @b64 argument form round-trips", () => {
    expect(operatorId("owner")).toBe("owner");
    for (const bad of [undefined, "", "a", "x@y.com", "has space"]) expect(() => operatorId(bad)).toThrow(OpsRefusal);
    expect(maskEmail("thilan@gmail.com")).toBe("t***@gmail.com");
    expect(redact('mail jane.doe@example.com ip 203.0.113.9 kept "t***@gmail.com"')).toBe('mail <email> ip <ip> kept "t***@gmail.com"');
    const args = ["reports", "resolve", "--card", "abc123", "--decision", "NO_ACTION", "--execute", "--confirm", "abc123"];
    expect(decodeArgv([`@b64:${Buffer.from(JSON.stringify(args)).toString("base64url")}`])).toEqual(args);
    expect(() => decodeArgv(["@b64:%%%"])).toThrow(OpsRefusal);
  });
  it("help through the exact production payload prints the usage and OPS_DONE exit=0 (prod.sh waits for that line)", async () => {
    // The payload prod.sh produced for `ops -- help` in the failed execution caj-mawica-prd-ops-2tpoyez (9 Dec 2026).
    const r = await ops(["@b64:WyItLWVudiIsICJwcm9kdWN0aW9uIiwgIi0tb3BlcmF0b3IiLCAib3duZXIiLCAiaGVscCJd"], T0, { ...ENV, MAWICA_DEPLOY_ENV: "production" });
    expect(r.code).toBe(0);
    expect(r.text).toContain("Mawica operator CLI");
    expect(r.text.trim().split("\n").at(-1)).toBe("OPS_DONE exit=0");
  });

  it("refusals exit non-zero before touching the database", async () => {
    expect((await ops(["reports", "list"])).code).toBe(2); // no --env
    expect((await ops(["--env", "production", "reports", "list"])).code).toBe(2);
    expect((await ops(["--env", "test", "reports", "list"], T0, { ...ENV, MAWICA_DEPLOY_ENV: "production" })).code).toBe(2);
    const r = await ops(["--env", "test", "card", "remove", "--card", "abcdef", "--reason", "spam", "--execute"]);
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/--execute needs --confirm/);
    expect((await ops(["--env", "test", "nonsense", "cmd"])).code).toBe(2);
    expect((await ops(["--env", "test", "card", "remove", "--card", "a", "--card", "b"])).code).toBe(2); // one target per invocation
  });
});

describe("account lookup (read-only)", () => {
  it("by email (test only) and by sha256: opaque id, masked email, counts; never the email or card text", async () => {
    const p = await person();
    await session(p);
    await publish(p, "Very private words");
    await schedule(p);
    const r = await ops(["--env", "test", "account", "lookup", "--email", p.u.email.toUpperCase()]);
    expect(r.code).toBe(0);
    const look = r.json<{ userId: string; maskedEmail: string; cards: Record<string, number>; schedules: Record<string, number>; wallet: { welcomeCreditGranted: boolean }; activeSessions: number; suspended: boolean }>();
    expect(look).toMatchObject({ userId: p.u.id, maskedEmail: `o***@ops.example.test`, cards: { PUBLISHED: 1, SCHEDULED: 1 }, schedules: { SCHEDULED: 1 }, wallet: { welcomeCreditGranted: true }, activeSessions: 1, suspended: false });
    expect(r.all).not.toContain(p.u.email);
    expect(r.all).not.toMatch(/Very private words|203\.0\.113\.9/);
    const h = createHash("sha256").update(p.u.email).digest("hex");
    expect((await ops(["--env", "test", "account", "lookup", "--email-sha256", h])).json<{ userId: string }>().userId).toBe(p.u.id);
    expect((await ops(["--env", "test", "account", "lookup", "--email-sha256", "0".repeat(64)])).code).toBe(4);
  });
  it("outside test a raw --email is refused (it would be stored in the Azure job execution)", async () => {
    const r = await ops(["--env", "production", "account", "lookup", "--email", "a@b.co"], T0, { ...ENV, MAWICA_DEPLOY_ENV: "production", NODE_ENV: "production", DATABASE_URL: "postgresql://u:p@psql-mawica-prd-ab12c.postgres.database.azure.com:5432/mawica" });
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/use --email-sha256/);
  });
});

describe("account delete: dry run, explicit confirmation, the existing deletion workflow, resumable", () => {
  it("previews, refuses without attestation / token / operator, then deletes through requestAccountDeletion and is idempotent", async () => {
    const p = await person();
    await session(p);
    const c = await publish(p);
    const s = await schedule(p);
    const res = await db.scheduledDelivery.findUniqueOrThrow({ where: { id: s.schedule.id }, select: { reservationId: true } });
    expect((await ops(["--env", "test", "account", "delete", "--user", p.u.id])).code).toBe(2); // --verified-by required
    const dry = await ops(["--env", "test", "account", "delete", "--user", p.u.id, "--verified-by", "email-reply"]);
    expect(dry.code).toBe(0);
    const prev = dry.json<{ registry: string; scheduled: { cancelledAndReleased: number }; removed: { publishedLinksDisabled: number }; retained: string[]; blockers: string[] }>();
    expect(prev).toMatchObject({ registry: "configured", scheduled: { cancelledAndReleased: 1 }, removed: { publishedLinksDisabled: 1 }, blockers: [] });
    expect(prev.retained.join(" ")).toMatch(/WelcomeGrantTombstone/);
    const tok = tokenIn(dry.text);
    expect(tok).toMatch(/^DELETE-[0-9A-F]{10}$/);
    expect(await db.user.count({ where: { id: p.u.id } })).toBe(1); // the dry run changed nothing
    expect((await ops(["--env", "test", "account", "delete", "--user", p.u.id, "--verified-by", "email-reply", "--execute", "--confirm", "DELETE-0000000000"])).code).toBe(3);
    expect((await ops(["--env", "test", "account", "delete", "--user", p.u.id, "--verified-by", "email-reply", "--execute", "--confirm", tok], T0, { ...ENV, MAWICA_OPERATOR: "" })).code).toBe(2);
    expect(await db.user.count({ where: { id: p.u.id } })).toBe(1);

    const run = await ops(["--env", "test", "--operator", "owner", "account", "delete", "--user", p.u.id, "--verified-by", "email-reply", "--execute", "--confirm", tok]);
    expect(run.code).toBe(0);
    const out = run.json<{ reference: string; status: string }>();
    expect(out.status).toBe("COMPLETED");
    expect(await db.user.count({ where: { id: p.u.id } })).toBe(0);
    expect(await db.session.count({ where: { userId: p.u.id } })).toBe(0);
    const card = await db.card.findFirstOrThrow({ where: { slug: c.slug } });
    expect(card).toMatchObject({ status: "REMOVED", message: "", recipientName: "", senderName: "" });
    expect((await db.scheduledDelivery.findUnique({ where: { id: s.schedule.id } }))).toBeNull(); // cancelled, then removed with the user
    expect((await db.creditReservation.findUniqueOrThrow({ where: { id: res.reservationId } })).status).toBe("RELEASED");
    expect((await db.creditAccount.findUniqueOrThrow({ where: { id: p.acc.id } })).closedAt).not.toBeNull();
    const reg = readFileSync(regFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.userId === p.u.id);
    expect(reg.map((e) => e.stage)).toEqual(["CONFIRMED", "COMPLETED"]);
    expect(JSON.stringify(reg)).not.toContain(p.u.email);
    const audit = await db.auditLog.findMany({ where: { OR: [{ action: "ops.account_deletion_executed", meta: { path: ["reference"], equals: out.reference } }, { action: "account.deletion_confirmed", meta: { path: ["operator"], equals: "owner" } }] } });
    expect(audit.map((a) => a.action).sort()).toEqual(expect.arrayContaining(["account.deletion_confirmed", "ops.account_deletion_executed"]));
    expect(JSON.stringify(audit.map((a) => a.meta))).not.toContain("@");
    expect(audit.find((a) => a.action === "account.deletion_confirmed")?.meta).toMatchObject({ via: "operator", verifiedBy: "email-reply" });

    // Re-running never double-deletes: the account is gone; the reference resumes as a no-op.
    expect((await ops(["--env", "test", "--operator", "owner", "account", "delete", "--user", p.u.id, "--verified-by", "email-reply", "--execute", "--confirm", tok])).code).toBe(4);
    const again = await ops(["--env", "test", "--operator", "owner", "account", "resume", "--reference", out.reference, "--execute", "--confirm", out.reference]);
    expect(again.json<{ status: string; resumed: boolean }>()).toMatchObject({ status: "COMPLETED", resumed: false });
    expect((await ops(["--env", "test", "account", "status", "--reference", out.reference])).json<{ status: string }>().status).toBe("COMPLETED");
  });

  it("a registry outage stops before data removal (account restricted, data kept); re-running resumes to completion", async () => {
    const p = await person();
    await session(p);
    await publish(p);
    const tok = tokenIn((await ops(["--env", "test", "account", "delete", "--user", p.u.id, "--verified-by", "signed-in-request"])).text);
    process.env.MAWICA_DELETION_REGISTRY_PATH = "/dev/null/not-a-dir/registry.jsonl"; // unwritable
    try {
      const r = await ops(["--env", "test", "account", "delete", "--user", p.u.id, "--verified-by", "signed-in-request", "--execute", "--confirm", tok]);
      expect(r.code).toBe(4);
      const out = r.json<{ reference: string; status: string }>();
      expect(out.status).toBe("RETRY_REQUIRED");
      expect(await db.user.count({ where: { id: p.u.id } })).toBe(1); // personal data still there
      expect(await db.session.count({ where: { userId: p.u.id } })).toBe(0); // but access revoked
      process.env.MAWICA_DELETION_REGISTRY_PATH = regFile;
      // The same `account delete` now previews the open deletion (new token) and resumes it instead of starting another.
      const dry2 = await ops(["--env", "test", "account", "delete", "--user", p.u.id, "--verified-by", "signed-in-request"]);
      expect(dry2.json<{ openDeletion: { reference: string } }>().openDeletion.reference).toBe(out.reference);
      const r2 = await ops(["--env", "test", "account", "delete", "--user", p.u.id, "--verified-by", "signed-in-request", "--execute", "--confirm", tokenIn(dry2.text)]);
      expect(r2.json<{ reference: string; status: string; resumed: boolean }>()).toEqual({ reference: out.reference, status: "COMPLETED", resumed: true });
      expect(await db.user.count({ where: { id: p.u.id } })).toBe(0);
      expect(await db.accountDeletion.count({ where: { accountId: p.acc.id } })).toBe(1);
    } finally { process.env.MAWICA_DELETION_REGISTRY_PATH = regFile; }
  });

  it("refuses without a configured registry (nothing restricted), and the workflow itself still requires a valid attestation", async () => {
    const p = await person();
    await session(p);
    const prevDeploy = process.env.MAWICA_DEPLOY_ENV;
    delete process.env.MAWICA_DELETION_REGISTRY_PATH;
    process.env.MAWICA_DEPLOY_ENV = "production"; // configuredDeletionRegistry() → null (production default, fail closed)
    try {
      const dry = await ops(["--env", "test", "account", "delete", "--user", p.u.id, "--verified-by", "email-reply"]);
      expect(dry.code).toBe(4);
      expect(dry.text).toMatch(/BLOCKED: no deletion registry is configured/);
    } finally { process.env.MAWICA_DELETION_REGISTRY_PATH = regFile; if (prevDeploy === undefined) delete process.env.MAWICA_DEPLOY_ENV; else process.env.MAWICA_DEPLOY_ENV = prevDeploy; }
    expect(await db.session.count({ where: { userId: p.u.id } })).toBe(1);
    expect((await db.creditAccount.findUniqueOrThrow({ where: { id: p.acc.id } })).closedAt).toBeNull();
    const bad = await requestAccountDeletion({ user: p.u, authenticatedAt: new Date(0), requestKey: key(), confirmation: "DELETE", acknowledgeForfeiture: true, now: T0, operator: { id: "x@y.z", verifiedBy: "email-reply" } }).catch((e) => e);
    expect(bad).toBeInstanceOf(DeletionRejectedError);
    const stale = await requestAccountDeletion({ user: p.u, authenticatedAt: new Date(0), requestKey: key(), confirmation: "DELETE", acknowledgeForfeiture: true, now: T0 }).catch((e) => e);
    expect((stale as DeletionRejectedError).code).toBe("RECENT_AUTH_REQUIRED"); // customer path unchanged
  });
});

describe("account suspension", () => {
  it("revokes sessions, blocks sign-in, publishing, scheduling and delivery; unsuspend restores them", async () => {
    const p = await person();
    await session(p);
    const s = await schedule(p, "2027-09-05");
    const dry = await ops(["--env", "test", "account", "suspend", "--user", p.u.id, "--reason", "repeated harassment reports"]);
    expect(dry.code).toBe(0);
    expect(await isSuspendedUser(p.u.id)).toBe(false);
    const tok = tokenIn(dry.text);
    expect(tok).toMatch(/^SUSPEND-/);
    expect((await ops(["--env", "test", "account", "suspend", "--user", p.u.id, "--reason", "repeated harassment reports", "--execute", "--confirm", tok])).code).toBe(0);
    expect(await isSuspendedUser(p.u.id)).toBe(true);
    expect(await db.session.count({ where: { userId: p.u.id } })).toBe(0);
    await expect(publish(p)).rejects.toBeInstanceOf(AccountSuspendedError);
    await expect(schedule(p, "2027-09-20")).rejects.toBeInstanceOf(AccountSuspendedError);
    const { auth } = await import("@/lib/auth");
    const before = auth.options.databaseHooks!.session!.create!.before! as (s: { userId: string }) => Promise<unknown>;
    expect(await before({ userId: p.u.id })).toBe(false); // no new session (sign-in)
    // The worker never claims a suspended owner's due card (it waits, unchanged).
    const due = new Date("2027-09-05T09:00:00.000Z");
    const claims = await claimDue("w-ops-test", new Date(due.getTime() + 60_000), { limit: 500, leaseMs: 60_000 });
    try { expect(claims.map((c) => c.deliveryId)).not.toContain(s.schedule.id); } finally { for (const c of claims) await releaseClaim(c, due); }
    expect((await db.scheduledDelivery.findUniqueOrThrow({ where: { id: s.schedule.id } })).status).toBe("SCHEDULED");

    const un = await ops(["--env", "test", "account", "unsuspend", "--user", p.u.id]);
    expect((await ops(["--env", "test", "account", "unsuspend", "--user", p.u.id, "--execute", "--confirm", tokenIn(un.text)])).code).toBe(0);
    expect(await isSuspendedUser(p.u.id)).toBe(false);
    expect(await before({ userId: p.u.id })).toBeUndefined();
    await expect(publish(p)).resolves.toMatchObject({ replay: false });
    const acts = await db.auditLog.findMany({ where: { action: { in: ["moderation.account_suspended", "moderation.account_unsuspended"] }, meta: { path: ["subject"], equals: p.u.id } } });
    expect(acts.map((a) => a.action).sort()).toEqual(["moderation.account_suspended", "moderation.account_unsuspended"]);
    expect(acts.every((a) => (a.meta as { operator: string }).operator === "ops-vitest")).toBe(true);
  });
});

describe("moderation: reports, card removal, resolution", () => {
  it("lists grouped reports without reporter data, shows details without content unless asked, removes and resolves with audit", async () => {
    const p = await person();
    const c = await publish(p, "Card words under review");
    const card = await db.card.findFirstOrThrow({ where: { slug: c.slug } });
    await db.report.createMany({ data: [
      { cardId: card.id, reason: "HARASSMENT", details: "reporter wrote jane@example.com and a very long explanation ".repeat(3).slice(0, 290), reporterHash: "f".repeat(64) },
      { cardId: card.id, reason: "SPAM", reporterHash: "e".repeat(64) },
    ] });
    const list = await ops(["--env", "test", "reports", "list", "--limit", "200"]);
    const g = list.json<{ slug: string; open: number; reasons: Record<string, number> }[]>().find((x) => x.slug === c.slug);
    expect(g).toMatchObject({ open: 2, reasons: { HARASSMENT: 1, SPAM: 1 } });
    expect(list.all).not.toMatch(/f{64}|e{64}|reporterHash/);
    const show = await ops(["--env", "test", "reports", "show", "--card", c.slug]);
    expect(show.text).not.toContain("Card words under review");
    expect(show.text).not.toContain("jane@example.com");
    expect(show.json<{ card: { template: string; status: string } }>().card).toMatchObject({ template: "snow-globe", status: "PUBLISHED" });
    expect((await ops(["--env", "test", "reports", "show", "--card", c.slug, "--show-content"])).text).toContain("Card words under review");

    const dry = await ops(["--env", "test", "card", "remove", "--card", c.slug, "--reason", "harassment"]);
    expect(dry.code).toBe(0);
    expect((await db.card.findUniqueOrThrow({ where: { id: card.id } })).status).toBe("PUBLISHED");
    expect((await ops(["--env", "test", "card", "remove", "--card", c.slug, "--reason", "harassment", "--execute", "--confirm", "wrong"])).code).toBe(3);
    expect((await ops(["--env", "test", "card", "remove", "--card", c.slug, "--reason", "harassment", "--execute", "--confirm", c.slug])).code).toBe(0);
    expect(await db.card.findUniqueOrThrow({ where: { id: card.id } })).toMatchObject({ status: "REMOVED", removedReason: "moderation: harassment" });
    expect((await ops(["--env", "test", "card", "remove", "--card", c.slug, "--reason", "harassment", "--execute", "--confirm", c.slug])).code).toBe(4); // already removed

    expect((await ops(["--env", "test", "reports", "resolve", "--card", c.slug, "--decision", "REMOVED", "--execute", "--confirm", c.slug])).json<{ resolved: number }>().resolved).toBe(2);
    expect(await db.report.count({ where: { cardId: card.id, resolvedAt: null } })).toBe(0);
    expect((await db.report.findFirstOrThrow({ where: { cardId: card.id } }))).toMatchObject({ resolution: "REMOVED", resolvedBy: "ops-vitest" });
    const audit = await db.auditLog.findMany({ where: { action: { in: ["moderation.card_removed", "moderation.reports_resolved"] }, meta: { path: ["card"], equals: c.slug } } });
    expect(audit.map((a) => a.action).sort()).toEqual(["moderation.card_removed", "moderation.reports_resolved"]);
  });
});

describe("retention (dry run → stored plan → execute with the plan hash)", () => {
  const NOW = new Date("2000-01-01T00:00:00.000Z"); // fixtures are dated 1999: no other test's rows are candidates
  const OLD = new Date("1999-03-01T00:00:00.000Z");
  const plan = async (category: string, now = NOW) => {
    const r = await ops(["--env", "test", "retention", "plan", "--category", category], now);
    expect(r.code).toBe(0);
    return { r, p: r.json<{ runId: string; planHash: string; candidates: number }>() };
  };
  const exec = (p: { runId: string; planHash: string }, now = NOW) => ops(["--env", "test", "retention", "execute", "--run", p.runId, "--execute", "--confirm", p.planHash], now);

  it("expired sessions and verification codes, unclaimed and retired photos, resolved reports, rate-limit rows", async () => {
    const p = await person();
    const sess = await db.session.create({ data: { userId: p.u.id, token: `t_${crypto.randomUUID()}`, expiresAt: OLD } });
    const ver = await db.verification.create({ data: { identifier: `ops-test-${crypto.randomUUID()}`, value: "x", expiresAt: OLD } });
    const orphan = await db.cardMedia.create({ data: { ownerId: p.u.id, contentType: "image/webp", width: 64, height: 64, byteSize: 3, sha256: "0".repeat(64), createdAt: OLD } });
    await db.cardMediaBlob.create({ data: { mediaId: orphan.id, data: new Uint8Array([1]) } });
    const removed = await db.card.create({ data: { slug: slug(), templateKey: "snow-globe", recipientName: "", senderName: "", message: "", status: "REMOVED", removedAt: OLD, ownerId: p.u.id } });
    const retired = await db.cardMedia.create({ data: { ownerId: p.u.id, cardId: removed.id, contentType: "image/webp", width: 64, height: 64, byteSize: 3, sha256: "0".repeat(64), createdAt: OLD } });
    const live = await db.card.create({ data: { slug: slug(), templateKey: "snow-globe", recipientName: "a", senderName: "b", message: "c", ownerId: p.u.id } });
    const kept = await db.cardMedia.create({ data: { ownerId: p.u.id, cardId: live.id, contentType: "image/webp", width: 64, height: 64, byteSize: 3, sha256: "0".repeat(64), createdAt: OLD } });
    const resolvedOld = await db.report.create({ data: { cardId: live.id, reason: "SPAM", reporterHash: "a".repeat(64), createdAt: OLD, resolvedAt: OLD, resolution: "NO_ACTION", resolvedBy: "x" } });
    const openOld = await db.report.create({ data: { cardId: live.id, reason: "SPAM", reporterHash: "b".repeat(64), createdAt: OLD } });
    const rl = await db.rateLimit.create({ data: { key: `ops-test-${crypto.randomUUID().slice(0, 20)}`, count: 1, windowStart: OLD, expiresAt: OLD } });

    for (const [category, gone] of [
      ["EXPIRED_SESSION", () => db.session.count({ where: { id: sess.id } })],
      ["EXPIRED_VERIFICATION", () => db.verification.count({ where: { id: ver.id } })],
      ["UNCLAIMED_MEDIA", () => db.cardMediaBlob.count({ where: { mediaId: orphan.id } })],
      ["RETIRED_CARD_MEDIA", () => db.cardMedia.count({ where: { id: retired.id } })],
      ["CONTENT_REPORT", () => db.report.count({ where: { id: resolvedOld.id } })],
      ["RATE_LIMIT", () => db.rateLimit.count({ where: { key: rl.key } })],
    ] as const) {
      const { p: pl } = await plan(category);
      expect(pl.candidates).toBeGreaterThanOrEqual(1);
      expect(await gone()).toBe(1); // the dry run deleted nothing
      const r = await exec(pl);
      expect(r.code, `${category}: ${r.all}`).toBe(0);
      expect(r.json<{ outcome: string }>().outcome).toBe("DELETED");
      expect(await gone()).toBe(0);
    }
    expect(await db.cardMedia.count({ where: { id: kept.id } })).toBe(1); // a live card's photo stays
    expect(await db.report.count({ where: { id: openOld.id } })).toBe(1); // an open report is never purged automatically
    expect(await db.retentionRun.count({ where: { actorId: "ops:ops-vitest", mode: "EXECUTE", outcome: "DELETED" } })).toBeGreaterThanOrEqual(6);
  });

  it("refuses a wrong hash or a plan whose candidates changed; caps stay in force; report-only facts", async () => {
    const mk = () => db.rateLimit.create({ data: { key: `ops-test-${crypto.randomUUID().slice(0, 20)}`, count: 1, windowStart: OLD, expiresAt: OLD } });
    const a = await mk();
    const { p: pl } = await plan("RATE_LIMIT");
    expect((await exec({ ...pl, planHash: "0".repeat(64) })).code).toBe(3);
    const b = await mk(); // appeared after the dry run
    const r = await exec(pl);
    expect(r.code).toBe(3);
    expect(r.json<{ outcome: string }>().outcome).toBe("REFUSED_PLAN_MISMATCH");
    expect(await db.rateLimit.count({ where: { key: { in: [a.key, b.key] } } })).toBe(2);
    const { p: again } = await plan("RATE_LIMIT");
    expect((await exec(again, new Date(NOW.getTime() + 25 * 3_600_000))).code).toBe(3); // a dry run older than a day is stale
    const { p: fresh } = await plan("RATE_LIMIT");
    expect((await exec(fresh)).code).toBe(0);
    expect((await ops(["--env", "test", "retention", "plan", "--category", "FINANCIAL_TRANSACTION"])).code).toBe(2); // not an operator category
    const rep = await ops(["--env", "test", "retention", "report"]);
    expect(rep.json<{ expiredCards: string; deletedAccountRecords: { policy: string } }>()).toMatchObject({ expiredCards: expect.stringMatching(/^not applicable/), deletedAccountRecords: { policy: expect.stringMatching(/never purged/) } });
  });

  it("AUTH_RATE_LIMIT: Better Auth limiter rows (raw IP in key) older than 7 days by lastRequest (epoch ms) are planned and deleted", async () => {
    expect(RETENTION_POLICY.AUTH_RATE_LIMIT).toMatchObject({ period: { days: 7 }, financial: false, executable: "CLEANUP_SERVICE" });
    expect(OPS_RETENTION_CATEGORIES).toContain("AUTH_RATE_LIMIT");
    const ms = (d: Date) => BigInt(d.getTime());
    const row = (lastRequest: bigint) => db.authRateLimit.create({ data: { key: `198.51.100.${++k % 250}/sign-in/email-otp#${crypto.randomUUID()}`, count: 3, lastRequest } });
    const expired = await row(ms(OLD));
    const justExpired = await row(ms(NOW) - BigInt(7 * DAY) - BigInt(1));
    const boundary = await row(ms(NOW) - BigInt(7 * DAY)); // exactly 7 days: not yet past the cutoff
    const recent = await row(ms(NOW) - BigInt(DAY));
    const ids = [expired, justExpired, boundary, recent].map((r) => r.id);
    const count = () => db.authRateLimit.count({ where: { id: { in: ids } } });

    const { r, p: pl } = await plan("AUTH_RATE_LIMIT");
    expect(r.text).toContain("AUTH_RATE_LIMIT");
    expect(pl.candidates).toBeGreaterThanOrEqual(2);
    const candidates = (await storedPlan(pl.runId))!.candidateIds;
    expect(candidates).toEqual(expect.arrayContaining([expired.id, justExpired.id]));
    expect(candidates).not.toContain(boundary.id);
    expect(candidates).not.toContain(recent.id);
    expect(await count()).toBe(4); // the dry run deleted nothing

    const x = await exec(pl);
    expect(x.code, x.all).toBe(0);
    expect(x.json<{ outcome: string; deleted: number }>()).toMatchObject({ outcome: "DELETED", deleted: pl.candidates });
    expect((await db.authRateLimit.findMany({ where: { id: { in: ids } }, select: { id: true } })).map((r) => r.id).sort()).toEqual([boundary.id, recent.id].sort());
    await db.authRateLimit.deleteMany({ where: { id: { in: ids } } });
  });

  it("AUTH_RATE_LIMIT: a row used again after the dry run is kept at execution", async () => {
    const row = await db.authRateLimit.create({ data: { key: `203.0.113.77/sign-in/email-otp#${crypto.randomUUID()}`, count: 1, lastRequest: BigInt(OLD.getTime()) } });
    const pl = await planRetentionCleanup("AUTH_RATE_LIMIT", NOW, { type: "STAFF", id: "ops:ops-vitest" });
    expect(pl.candidateIds).toContain(row.id);
    await db.authRateLimit.update({ where: { id: row.id }, data: { lastRequest: BigInt(NOW.getTime()) } }); // a new sign-in attempt
    const r = await executeRetentionCleanup({ plan: pl, confirmPlanHash: pl.planHash, actor: { type: "STAFF", id: "ops:ops-vitest" }, now: NOW });
    expect(r.outcome).toBe("DELETED");
    expect(await db.authRateLimit.count({ where: { id: row.id } })).toBe(1);
    await db.authRateLimit.delete({ where: { id: row.id } });
  });

  it("APPLICATION_LOG: AuditLog rows older than 90 days are deleted through the CLI; account.* rows and recent rows are kept", async () => {
    expect(RETENTION_POLICY.APPLICATION_LOG).toMatchObject({ period: { days: 90 }, financial: false, executable: "CLEANUP_SERVICE" });
    expect(OPS_RETENTION_CATEGORIES).toContain("APPLICATION_LOG");
    const marker = crypto.randomUUID();
    const log = (action: string, createdAt: Date) => db.auditLog.create({ data: { action, createdAt, meta: { marker } } });
    const oldOps = await log("ops.retention_executed", OLD);
    const oldModeration = await log("moderation.card_removed", OLD);
    const oldAccount = await log("account.deletion_requested", OLD);
    const oldAccount2 = await log("account.suspended", OLD);
    const recent = await log("moderation.card_removed", new Date(NOW.getTime() - 30 * DAY));
    const boundary = await log("moderation.card_removed", new Date(NOW.getTime() - 90 * DAY)); // exactly 90 days: kept
    const mine = () => db.auditLog.findMany({ where: { meta: { path: ["marker"], equals: marker } }, select: { id: true } });

    const { p: pl } = await plan("APPLICATION_LOG");
    expect(pl.candidates).toBeGreaterThanOrEqual(2);
    const candidates = (await storedPlan(pl.runId))!.candidateIds;
    expect(candidates).toEqual(expect.arrayContaining([oldOps.id, oldModeration.id].map(String)));
    for (const kept of [oldAccount, oldAccount2, recent, boundary]) expect(candidates).not.toContain(String(kept.id));
    expect(await mine()).toHaveLength(6); // the dry run deleted nothing

    const x = await exec(pl);
    expect(x.code, x.all).toBe(0);
    expect(x.json<{ outcome: string }>().outcome).toBe("DELETED");
    expect((await mine()).map((r) => r.id).sort()).toEqual([oldAccount.id, oldAccount2.id, recent.id, boundary.id].sort());
    await db.auditLog.deleteMany({ where: { id: { in: [oldAccount.id, oldAccount2.id, recent.id, boundary.id] } } });
  });

  it("the CLI accepts the new categories and still refuses non-operator ones", async () => {
    const help = await ops(["--env", "test", "help"]);
    expect(help.all).toMatch(/AUTH_RATE_LIMIT\|APPLICATION_LOG/);
    for (const category of ["AUTH_RATE_LIMIT", "APPLICATION_LOG"]) expect((await ops(["--env", "test", "retention", "plan", "--category", category], NOW)).code).toBe(0);
    for (const category of ["NOTIFICATION", "FINANCIAL_AUDIT", "auth_rate_limit"]) expect((await ops(["--env", "test", "retention", "plan", "--category", category], NOW)).code).toBe(2);
  });
});
