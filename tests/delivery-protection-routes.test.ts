import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";

// Phase 3E routes, exercised as different signed-in users (session helper mocked, same approach as tests/scheduling-routes.test.ts).
const session = vi.hoisted(() => ({ user: null as null | { id: string; email: string; emailVerified: boolean } }));
vi.mock("@/modules/auth/session", () => ({ getRequestUser: async () => session.user, getSessionUser: async () => session.user }));
// The scheduling launch gate is off in committed code (see tests/scheduling-routes.test.ts); these tests exercise the engine opened.
vi.mock("@/modules/scheduling/flags", async (importActual) => ({ ...(await importActual<typeof import("@/modules/scheduling/flags")>()), schedulingOpen: () => true }));

import { GET as listRoute } from "@/app/api/schedules/route";
import { POST as confirmRoute } from "@/app/api/schedules/[id]/confirm/route";
import { GET as notesRoute } from "@/app/api/notifications/route";
import { POST as ackRoute } from "@/app/api/notifications/[id]/route";
import { createSchedule } from "@/modules/scheduling/service";
import { ensureWallet } from "@/modules/wallet/wallet";
import { recordInApp } from "@/modules/notifications/inapp";

const ORIGIN = "http://localhost:3000";
const as = (u: typeof session.user) => { session.user = u; };
async function mkUser() {
  const id = crypto.randomUUID();
  const u = { id, email: `${id}@protect-routes.example.test`, emailVerified: false };
  await db.user.create({ data: { id, name: "", email: u.email, emailVerified: false } });
  const acc = await db.$transaction((tx) => ensureWallet(tx, u, new Date()));
  return { u, acc };
}
function req(method: string, url: string, b?: unknown, o: { origin?: string | null } = {}) {
  const h: Record<string, string> = { "x-forwarded-for": "1.1.1.1, 198.51.100.51", cookie: "mawica.session_token=x.y" };
  if (o.origin !== null) h.origin = o.origin ?? ORIGIN;
  if (b !== undefined) h["content-type"] = "application/json";
  return new Request(url, { method, headers: h, body: b === undefined ? undefined : JSON.stringify(b) });
}
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });

beforeAll(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2027-07-01T00:00:00.000Z")); });
beforeEach(async () => { await db.rateLimit.deleteMany(); as(null); });
afterAll(async () => {
  vi.useRealTimers();
  await db.scheduledDelivery.deleteMany({ where: { card: { recipientName: "ProtectRoutes" } } }); // the delivery queue is global: leave none behind
  await db.rateLimit.deleteMany();
  await db.$disconnect();
});

async function awaitingSchedule(u: { id: string; email: string; emailVerified: boolean }) {
  const r = await createSchedule({ templateKey: "snow-globe", recipientName: "ProtectRoutes", senderName: "Sam", message: "Hi", musicTrackId: "snowlight-on-the-sleigh-path", saveRecipient: false, channel: "LINK", schedule: { localDate: "2027-07-10", localTime: "09:00", timeZone: "UTC" } } as never, u, { idempotencyKey: crypto.randomUUID(), now: new Date() });
  // Move it to "awaiting confirmation" along the legal path (paused, then overdue at release).
  await db.$executeRaw`UPDATE "ScheduledDelivery" SET status = 'PAUSED', "holdReason" = 'SUSPENDED', "lastPauseReason" = 'SUSPENDED', "pausedAt" = now(), "holdRef" = 'test' WHERE id = ${r.schedule.id}::uuid`;
  await db.$executeRaw`UPDATE "ScheduledDelivery" SET status = 'AWAITING_CONFIRMATION', "holdReason" = 'OVERDUE', "resumedAt" = now() WHERE id = ${r.schedule.id}::uuid`;
  return (await db.scheduledDelivery.findUniqueOrThrow({ where: { id: r.schedule.id } }));
}

describe("confirm route", () => {
  it("requires a session and our origin, validates the body, and hides other accounts' cards", async () => {
    const a = await mkUser(), b = await mkUser();
    const s = await awaitingSchedule(a.u);
    expect((await confirmRoute(req("POST", `http://t/api/schedules/${s.id}/confirm`, { action: "SEND_NOW", version: s.version }), ctx(s.id))).status).toBe(401);
    as(a.u);
    expect((await confirmRoute(req("POST", `http://t/api/schedules/${s.id}/confirm`, { action: "SEND_NOW", version: s.version }, { origin: "https://evil.example" }), ctx(s.id))).status).toBe(403);
    expect((await confirmRoute(req("POST", `http://t/api/schedules/${s.id}/confirm`, { action: "SEND_ALL", version: s.version }), ctx(s.id))).status).toBe(400);
    as(b.u);
    expect((await confirmRoute(req("POST", `http://t/api/schedules/${s.id}/confirm`, { action: "SEND_NOW", version: s.version }), ctx(s.id))).status).toBe(404);
    expect((await db.scheduledDelivery.findUniqueOrThrow({ where: { id: s.id } })).status).toBe("AWAITING_CONFIRMATION");
    as(a.u);
    const ok = await confirmRoute(req("POST", `http://t/api/schedules/${s.id}/confirm`, { action: "SEND_NOW", version: s.version }), ctx(s.id));
    expect(ok.status).toBe(200);
    expect((await ok.json()).schedule).toMatchObject({ status: "SCHEDULED", display: { status: "SCHEDULED", holdReason: null } });
    const list = await (await listRoute(req("GET", "http://t/api/schedules"))).json();
    expect(list.delivery).toMatchObject({ gate: "ELIGIBLE", counts: { overdue: 0 } });
  });
});

describe("notification routes", () => {
  it("list and acknowledge only the signed-in account's own notifications", async () => {
    const a = await mkUser(), b = await mkUser();
    await db.$transaction((tx) => recordInApp(tx, { accountId: a.acc.id, kind: "SCHEDULED_DELIVERIES_PAUSED", dedupeKey: `route-test:${a.acc.id}`, reason: "SUSPENDED" }));
    expect((await notesRoute(req("GET", "http://t/api/notifications"))).status).toBe(401);
    as(a.u);
    const mine = (await (await notesRoute(req("GET", "http://t/api/notifications"))).json()).notifications;
    expect(mine).toHaveLength(1);
    as(b.u);
    expect((await (await notesRoute(req("GET", "http://t/api/notifications"))).json()).notifications).toEqual([]);
    expect((await ackRoute(req("POST", `http://t/api/notifications/${mine[0].id}`), ctx(mine[0].id))).status).toBe(404);
    expect((await ackRoute(req("POST", "http://t/api/notifications/not-a-uuid"), ctx("not-a-uuid"))).status).toBe(404);
    as(a.u);
    expect((await ackRoute(req("POST", `http://t/api/notifications/${mine[0].id}`, undefined, { origin: "https://evil.example" }), ctx(mine[0].id))).status).toBe(403);
    const ack = await ackRoute(req("POST", `http://t/api/notifications/${mine[0].id}`), ctx(mine[0].id));
    expect(ack.status).toBe(200);
    expect((await db.notificationIntent.findUniqueOrThrow({ where: { id: mine[0].id } }))).toMatchObject({ sentAt: null });
  });
});
