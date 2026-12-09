// OL-06: a card report notifies the moderators by email (off until MODERATION_NOTIFY_EMAIL is set). Unit tests use injected fakes;
// the route tests use the real route, database and RateLimit table, with `after()` captured and the email sender spied (no network).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ afterCbs: [] as (() => unknown)[], afterThrows: false, sent: [] as { to: string; facts: unknown }[] }));
vi.mock("next/server", async (importActual) => ({
  ...(await importActual<typeof import("next/server")>()),
  after: (cb: () => unknown) => { if (h.afterThrows) throw new Error("outside a request scope"); h.afterCbs.push(cb); },
}));
vi.mock("@/modules/email/moderation-alert", () => ({
  sendModerationAlert: vi.fn(async (to: string, facts: unknown) => { h.sent.push({ to, facts }); return { ok: true, provider: "fake", providerRef: "r" }; }),
}));

import { db } from "@/lib/db";
import { POST as report } from "@/app/api/cards/[slug]/report/route";
import { createCard } from "@/modules/cards/service";
import { sendModerationAlert } from "@/modules/email/moderation-alert";
import { PURPOSE_POLICY } from "@/modules/email/purposes";
import { createEmailService } from "@/modules/email/service";
import { moderationReportEmail } from "@/modules/email/templates";
import { FakeTransport } from "@/modules/email/transports/fake";
import { moderationNotifyTarget, notifyModeratorsOfReport, NOTIFY_CAPS, type ReportAlertDeps } from "@/modules/moderation/report-alert";

const AT = new Date("2026-12-09T03:04:05.000Z");
const SLUG = "abcdefghjkmn";
const input = { cardId: "00000000-0000-4000-8000-000000000001", slug: SLUG, reason: "HARASSMENT", at: AT };

function deps(over: Partial<ReportAlertDeps> = {}) {
  const logs: unknown[] = [];
  const counts = new Map<string, number>();
  const d: ReportAlertDeps & { logs: unknown[]; sends: { to: string; facts: unknown }[]; keys: string[] } = {
    target: "Hello@Mawica.com",
    limiter: async (key, limit) => { d.keys.push(key); const n = (counts.get(key) ?? 0) + 1; counts.set(key, n); return { allowed: n <= limit }; },
    countOpenReports: async () => 3,
    send: async (to, facts) => { d.sends.push({ to, facts }); return { ok: true, provider: "fake", providerRef: "r" }; },
    log: (l) => logs.push(l),
    logs, sends: [], keys: [],
    ...over,
  };
  return d;
}

describe("MODERATION_NOTIFY_EMAIL", () => {
  it("unset/blank = not configured; one plain address is accepted (lowercased); anything else is refused", () => {
    for (const v of [undefined, "", "   "]) expect(moderationNotifyTarget(v)).toBeUndefined();
    expect(moderationNotifyTarget(" Hello@Mawica.com ")).toBe("hello@mawica.com");
    for (const v of ["hello", "a@b", "a@b.com, c@d.com", "Name <a@b.com>", "a@b.com;c@d.com", "a b@c.com"]) expect(moderationNotifyTarget(v)).toBeNull();
  });
});

describe("notifyModeratorsOfReport (unit)", () => {
  it("does nothing at all while not configured: no rate-limit row, no query, no send, no log", async () => {
    const d = deps({ target: undefined, countOpenReports: vi.fn() });
    expect(await notifyModeratorsOfReport(input, d)).toBe("not_configured");
    expect(d.keys).toEqual([]); expect(d.countOpenReports).not.toHaveBeenCalled(); expect(d.sends).toEqual([]); expect(d.logs).toEqual([]);
  });

  it("a malformed address never sends and is logged as a code without the value", async () => {
    const d = deps({ target: "ops@mawica.com, other@evil.example" });
    expect(await notifyModeratorsOfReport(input, d)).toBe("misconfigured");
    expect(d.sends).toEqual([]);
    expect(JSON.stringify(d.logs)).not.toContain("@");
  });

  it("sends slug, reason category, open-report count and time to the configured address", async () => {
    const d = deps();
    expect(await notifyModeratorsOfReport(input, d)).toBe("sent");
    expect(d.sends).toEqual([{ to: "hello@mawica.com", facts: { slug: SLUG, reason: "HARASSMENT", openReports: 3, at: AT } }]);
    expect(d.logs).toEqual([{ event: "moderation.alert", outcome: "sent" }]);
  });

  it("at most one notice per card per hour; other cards still notify until the global hourly cap", async () => {
    const d = deps();
    expect(await notifyModeratorsOfReport(input, d)).toBe("sent");
    expect(await notifyModeratorsOfReport(input, d)).toBe("card_suppressed");
    const outcomes = [];
    for (let i = 0; i < NOTIFY_CAPS.globalPerHour + 2; i++) outcomes.push(await notifyModeratorsOfReport({ ...input, slug: `card${String(i).padStart(8, "x")}` }, d));
    expect(outcomes.filter((o) => o === "sent")).toHaveLength(NOTIFY_CAPS.globalPerHour - 1);
    expect(outcomes.at(-1)).toBe("global_suppressed");
    expect(d.sends).toHaveLength(NOTIFY_CAPS.globalPerHour);
    expect(d.keys.filter((k) => k === "mod-alert:global").length).toBe(NOTIFY_CAPS.globalPerHour + 3); // the per-card-suppressed repeat never touches the global budget
    expect(d.keys.every((k) => k.length <= 80)).toBe(true); // RateLimit.key is VarChar(80)
  });

  it("never throws: provider refusals, limiter/database errors and a throwing logger all resolve to an outcome code", async () => {
    expect(await notifyModeratorsOfReport(input, deps({ send: async () => ({ ok: false, reason: "rate_limited" }) }))).toBe("send_failed");
    expect(await notifyModeratorsOfReport(input, deps({ limiter: async () => { throw new Error("db down hello@mawica.com"); } }))).toBe("error");
    expect(await notifyModeratorsOfReport(input, deps({ countOpenReports: async () => { throw new Error("x"); } }))).toBe("error");
    expect(await notifyModeratorsOfReport(input, deps({ send: async () => { throw new Error("x"); }, log: () => { throw new Error("log"); } }))).toBe("error");
    const d = deps({ send: async () => { throw new Error("boom to hello@mawica.com"); } });
    await notifyModeratorsOfReport(input, d);
    expect(JSON.stringify(d.logs)).not.toContain("hello@");
  });
});

describe("moderation email content", () => {
  const m = moderationReportEmail("hello@mawica.com", { slug: SLUG, reason: "HARASSMENT", openReports: 2, at: AT });
  it("contains only slug, reason category, open-report count, time and the operator commands", () => {
    expect(m.to).toBe("hello@mawica.com");
    expect(m.subject).toBe("mawica. moderation: new report (HARASSMENT)");
    expect(m.text).toContain(`Card: ${SLUG}`);
    expect(m.text).toContain("Reason category: HARASSMENT");
    expect(m.text).toContain("Open reports on this card: 2");
    expect(m.text).toContain("Reported at (UTC): 2026-12-09T03:04:05.000Z");
    expect(m.text).toContain(`infra/production/prod.sh ops -- reports show --card ${SLUG}`);
    expect(m.text).not.toContain("--show-content");
    expect(m.html).toBeUndefined();
    // no address, IP, hash or URL to the card anywhere in the body
    expect(m.text).not.toMatch(/@|https?:|\/c\/|\b\d{1,3}(\.\d{1,3}){3}\b|[0-9a-f]{32}/);
  });
  it("is an enabled purpose that ignores EMAIL_DELIVERY_ENABLED (like sign-in codes) but obeys the staging allowlist and kill switch", async () => {
    expect(Object.entries(PURPOSE_POLICY).filter(([, p]) => p.enabled).map(([k]) => k)).toEqual(["auth-code", "moderation-alert"]);
    vi.stubEnv("EMAIL_DELIVERY_ENABLED", "0");
    const t = new FakeTransport();
    const svc = createEmailService({ DATABASE_URL: "postgresql://u:p@127.0.0.1:5433/mawica_test" }, { transport: t, log: () => {} });
    expect(await svc.send("moderation-alert", m)).toMatchObject({ ok: true });
    expect(t.outbox[0].message).toEqual(m);
    vi.unstubAllEnvs();
    const staging = createEmailService({ DATABASE_URL: "postgresql://u:p@127.0.0.1:5433/mawica_test", MAWICA_DEPLOY_ENV: "staging", EMAIL_RECIPIENT_ALLOWLIST: "tester@example.test" }, { transport: new FakeTransport(), log: () => {} });
    expect(await staging.send("moderation-alert", m)).toEqual({ ok: false, reason: "blocked" });
  });
  it("the server glue reads no delivery switch and uses the moderation-alert purpose", () => {
    const glue = readFileSync(resolve(__dirname, "../src/modules/email/moderation-alert.ts"), "utf8");
    const sched = readFileSync(resolve(__dirname, "../src/modules/moderation/schedule-report-alert.ts"), "utf8");
    expect(glue).toMatch(/\.send\("moderation-alert"/);
    expect(glue.replace(/\/\*[\s\S]*?\*\//g, "")).not.toContain("EMAIL_DELIVERY_ENABLED");
    expect(sched.replace(/\/\*[\s\S]*?\*\//g, "")).not.toContain("EMAIL_DELIVERY_ENABLED");
  });
});

describe("POST /api/cards/[slug]/report notifies the moderators (route + database)", () => {
  const body = { templateKey: "snow-globe" as const, recipientName: "Ava", senderName: "Sam", message: "Secret card text", musicTrackId: "snowlight-on-the-sleigh-path" as const, website: "" };
  const ctx = (slug: string) => ({ params: Promise.resolve({ slug }) });
  let ip = 0;
  const rep = (slug: string, b: unknown) => report(new Request(`http://t/api/cards/${slug}/report`, { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": `198.51.100.${++ip % 250}, 203.0.113.${ip % 250}` }, body: JSON.stringify(b) }), ctx(slug));
  const flush = async () => { const cbs = h.afterCbs.splice(0); for (const cb of cbs) await cb(); await new Promise((r) => setTimeout(r, 20)); };
  const mk = async () => { const { slug } = await createCard(body); const { id } = await db.card.findUniqueOrThrow({ where: { slug }, select: { id: true } }); return { slug, id }; };
  const clean = () => db.$executeRaw`DELETE FROM "RateLimit" WHERE key LIKE 'mod-alert:%' OR key LIKE 'report:%'`;

  beforeEach(async () => { h.afterCbs.length = 0; h.sent.length = 0; h.afterThrows = false; vi.mocked(sendModerationAlert).mockClear(); await db.rateLimit.deleteMany(); });
  afterEach(() => vi.unstubAllEnvs());
  afterAll(async () => { await clean(); await db.$disconnect(); });

  it("unset (the default): the report is stored and nothing is scheduled or sent", async () => {
    vi.stubEnv("MODERATION_NOTIFY_EMAIL", "");
    const { slug } = await mk();
    expect((await rep(slug, { reason: "SPAM" })).status).toBe(201);
    expect(h.afterCbs).toHaveLength(0);
    expect(await db.rateLimit.count({ where: { key: { startsWith: "mod-alert:" } } })).toBe(0);
  });

  it("configured: one notice after the response, with the open-report count; repeats on the same card within the hour are suppressed", async () => {
    vi.stubEnv("MODERATION_NOTIFY_EMAIL", "hello@mawica.com");
    vi.stubEnv("EMAIL_DELIVERY_ENABLED", "0"); // card delivery stays off; this operational notice does not depend on it
    const { slug, id } = await mk();
    const res = await rep(slug, { reason: "HARASSMENT", details: "reporter wrote this: call me on 0400 000 000, me@example.com" });
    expect(res.status).toBe(201);
    expect(h.sent).toHaveLength(0); // not before the response
    await flush();
    expect(h.sent).toHaveLength(1);
    const { to, facts } = h.sent[0] as { to: string; facts: { slug: string; reason: string; openReports: number; at: Date } };
    expect(to).toBe("hello@mawica.com");
    expect(facts).toMatchObject({ slug, reason: "HARASSMENT", openReports: 1 });
    const stored = await db.report.findFirstOrThrow({ where: { cardId: id } });
    expect(facts.at.toISOString()).toBe(stored.createdAt.toISOString());
    const text = moderationReportEmail(to, facts).text;
    for (const leak of ["Secret card text", "reporter wrote", "me@example.com", "0400", stored.reporterHash, "198.51.100", "Ava", "Sam"]) expect(text).not.toContain(leak);

    expect((await rep(slug, { reason: "SPAM" })).status).toBe(201);
    await flush();
    expect(h.sent).toHaveLength(1); // per-card cap
    await db.rateLimit.deleteMany({ where: { key: `mod-alert:card:${slug}` } }); // the hour has passed
    expect((await rep(slug, { reason: "OTHER" })).status).toBe(201);
    await flush();
    expect(h.sent).toHaveLength(2);
    expect((h.sent[1].facts as { openReports: number }).openReports).toBe(3);
    await db.report.updateMany({ where: { cardId: id }, data: { resolvedAt: new Date(), resolution: "NO_ACTION" } });
  });

  it("only OPEN reports are counted", async () => {
    vi.stubEnv("MODERATION_NOTIFY_EMAIL", "hello@mawica.com");
    const { slug, id } = await mk();
    await db.report.create({ data: { cardId: id, reason: "SPAM", reporterHash: "x".repeat(64), resolvedAt: new Date(), resolution: "NO_ACTION" } });
    await rep(slug, { reason: "SPAM" });
    await flush();
    expect((h.sent[0].facts as { openReports: number }).openReports).toBe(1);
  });

  it("a failing sender, a failing database query or a missing request scope never fails the report", async () => {
    vi.stubEnv("MODERATION_NOTIFY_EMAIL", "hello@mawica.com");
    const log = vi.spyOn(console, "info").mockImplementation(() => {});
    vi.mocked(sendModerationAlert).mockRejectedValueOnce(new Error("provider exploded for hello@mawica.com"));
    const a = await mk();
    expect((await rep(a.slug, { reason: "SPAM" })).status).toBe(201);
    await flush();
    expect(log.mock.calls.map((c) => String(c[0])).filter((l) => l.includes("moderation.alert"))).toEqual(['{"event":"moderation.alert","outcome":"error"}']);

    h.afterThrows = true; // e.g. called from a script: falls back to a detached send, still never throws
    const b = await mk();
    expect((await rep(b.slug, { reason: "SPAM" })).status).toBe(201);
    await flush();
    expect(h.sent.map((s) => (s.facts as { slug: string }).slug)).toEqual([b.slug]);

    h.afterThrows = false;
    vi.stubEnv("MODERATION_NOTIFY_EMAIL", "not-an-address");
    const c = await mk();
    expect((await rep(c.slug, { reason: "SPAM" })).status).toBe(201);
    await flush();
    expect(h.sent).toHaveLength(1);
    expect(log.mock.calls.map((x) => String(x[0])).join("\n")).not.toContain("not-an-address");
    log.mockRestore();
  });

  it("an invalid or rate-limited report never notifies", async () => {
    vi.stubEnv("MODERATION_NOTIFY_EMAIL", "hello@mawica.com");
    const { slug } = await mk();
    expect((await rep(slug, { reason: "NOPE" })).status).toBe(400);
    expect((await rep("bad", { reason: "SPAM" })).status).toBe(404);
    await flush();
    expect(h.sent).toHaveLength(0);
  });
});
