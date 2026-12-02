import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";

// Phase 3F routes as different signed-in users (session helpers mocked, same approach as tests/scheduling-routes.test.ts).
const session = vi.hoisted(() => ({ user: null as null | { id: string; email: string; emailVerified: boolean } }));
vi.mock("@/modules/auth/session", () => ({
  getRequestUser: async () => session.user, getSessionUser: async () => session.user,
  getRequestSession: async () => (session.user ? { user: session.user, createdAt: new Date() } : null),
}));

import { GET, POST } from "@/app/api/account/deletion/route";
import { ensureWallet } from "@/modules/wallet/wallet";

const ORIGIN = "http://localhost:3000";
async function mkUser() {
  const id = crypto.randomUUID();
  const u = { id, email: `${id}@del-routes.example.test`, emailVerified: false };
  await db.user.create({ data: { id, name: "", email: u.email, emailVerified: false } });
  await db.$transaction((tx) => ensureWallet(tx, u, new Date()));
  return u;
}
const req = (method: string, body?: unknown, origin: string | null = ORIGIN) => new Request("http://t/api/account/deletion", {
  method, headers: { "x-forwarded-for": "1.1.1.1, 198.51.100.52", cookie: "mawica.session_token=x.y", ...(origin ? { origin } : {}), ...(body ? { "content-type": "application/json", "idempotency-key": crypto.randomUUID().replace(/-/g, "") } : {}) },
  body: body ? JSON.stringify(body) : undefined,
});

beforeEach(async () => { await db.rateLimit.deleteMany(); session.user = null; });
afterAll(async () => { await db.rateLimit.deleteMany(); await db.$disconnect(); });

describe("account deletion routes", () => {
  it("summary needs a session and only ever describes the signed-in account", async () => {
    expect((await GET(req("GET"))).status).toBe(401);
    const a = await mkUser();
    session.user = a;
    const res = await GET(req("GET"));
    expect(res.status).toBe(200);
    const j = await res.json();
    expect(j.available).toBe(false);
    expect(j.summary).toMatchObject({ passes: { available: 0 }, membership: null, deletion: null });
  });
  it("confirmation is gated off until production review (and still needs our origin and a session)", async () => {
    expect((await POST(req("POST", { confirmation: "DELETE" }))).status).toBe(401);
    const a = await mkUser();
    session.user = a;
    expect((await POST(req("POST", { confirmation: "DELETE" }, "https://evil.example"))).status).toBe(403);
    const r = await POST(req("POST", { confirmation: "DELETE", acknowledgeForfeiture: true }));
    expect(r.status).toBe(403);
    expect((await r.json()).code).toBe("DELETION_NOT_YET_AVAILABLE");
    expect(await db.accountDeletion.count({ where: { userId: a.id } })).toBe(0);
    expect(await db.user.findUnique({ where: { id: a.id } })).not.toBeNull();
  });
});
