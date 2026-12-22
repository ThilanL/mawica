// HW8-B: HoloWish on staging is for allowlisted, email-verified testers only. Production stays refused in code, local behaviour is unchanged,
// owner-only status stays open, and the HW7 entitlement rule (paid Premium only; never the free welcome credit) still applies on staging.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { db } from "@/lib/db";
import { STAGING_ORIGIN } from "@/modules/billing/staging-sandbox";
import { HOLO_CONSENT } from "@/modules/holowish/consent";
import { HOLOWISH_GATES, HOLOWISH_STAGING_ORIGIN, holowishPublishingOpen, holowishStagingTesters, holowishTesterAllowed, holowishUploadsOpen } from "@/modules/holowish/flags";
import { ensureWallet, walletSummary } from "@/modules/wallet/wallet";
import { seededUpload } from "./helpers/holowish-fixtures";

const session = vi.hoisted(() => ({ user: null as null | { id: string; email: string; emailVerified: boolean } }));
vi.mock("@/modules/auth/session", () => ({ getRequestUser: async () => session.user, getSessionUser: async () => session.user }));
const storeRoot = mkdtempSync(path.join(tmpdir(), "holo-hw8b-test-"));
vi.hoisted(() => { process.env.MAWICA_HOLOWISH_UPLOADS = "on"; process.env.MAWICA_HOLOWISH_PUBLISHING = "on"; });
process.env.MAWICA_HOLOWISH_FS_ROOT = storeRoot;

import { POST as cardsPost } from "@/app/api/cards/route";
import { POST as initiateRoute } from "@/app/api/holowish/uploads/route";
import { GET as statusRoute } from "@/app/api/holowish/uploads/[id]/route";

const ORIGIN = "http://localhost:3000";
const TESTER = "tester.one@holo-hw8b.example.test";
const staging = { MAWICA_DEPLOY_ENV: "staging", NODE_ENV: "production", NEXT_PUBLIC_SITE_URL: HOLOWISH_STAGING_ORIGIN, MAWICA_HOLOWISH_PUBLISHING: "on", MAWICA_HOLOWISH_UPLOADS: "on" };
const key = () => randomUUID().replace(/-/g, "");
let ipN = 0;
const ip = () => `198.51.100.${(++ipN % 240) + 1}`;

async function mkUser(email: string, verified = true) {
  const id = randomUUID();
  const u = { id, email, emailVerified: verified };
  await db.user.create({ data: { id, name: "", email, emailVerified: verified } });
  await db.$transaction((tx) => ensureWallet(tx, u, new Date()));
  await walletSummary(u);
  return u;
}
const initiate = (u: typeof session.user) => {
  session.user = u;
  return initiateRoute(new Request(`${ORIGIN}/api/holowish/uploads`, { method: "POST", headers: { origin: ORIGIN, "content-type": "application/json", "idempotency-key": key(), "x-forwarded-for": ip() },
    body: JSON.stringify({ tier: "PREMIUM", contentType: "video/mp4", byteSize: 4096, consent: { version: HOLO_CONSENT.version, accepted: true } }) }));
};
const publish = (u: typeof session.user, templateKey = "holowish-premium") => {
  session.user = u;
  return cardsPost(new Request(`${ORIGIN}/api/cards`, { method: "POST", headers: { origin: ORIGIN, "content-type": "application/json", "idempotency-key": key(), "x-forwarded-for": ip() },
    body: JSON.stringify({ templateKey, recipientName: "Ava", senderName: "Sam", message: "Happy birthday", musicTrackId: "none", ...(templateKey.startsWith("holowish") ? { mediaId: randomUUID() } : {}) }) }));
};
/** Only the HoloWish decisions read process.env per call; the routes' origin and site settings were fixed at import (localhost). */
const asStagingProcess = (testers: string) => { vi.stubEnv("MAWICA_DEPLOY_ENV", "staging"); vi.stubEnv("MAWICA_HOLOWISH_STAGING_TESTERS", testers); };

beforeEach(async () => { await db.rateLimit.deleteMany(); session.user = null; vi.spyOn(console, "error").mockImplementation(() => {}); });
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });
afterAll(async () => { rmSync(storeRoot, { recursive: true, force: true }); await db.$disconnect(); });

describe("HW8-B staging tester gate (pure decisions)", () => {
  it("publishing opens on staging only with the exact staging site URL and a valid tester list; production never", () => {
    expect(HOLOWISH_GATES.publishing).toBe("local-and-staging-testers");
    expect(HOLOWISH_STAGING_ORIGIN).toBe(STAGING_ORIGIN);
    expect(holowishPublishingOpen({ ...staging, MAWICA_HOLOWISH_STAGING_TESTERS: TESTER })).toBe(true);
    expect(holowishPublishingOpen({ ...staging })).toBe(false); // no tester list
    expect(holowishPublishingOpen({ ...staging, MAWICA_HOLOWISH_STAGING_TESTERS: "not-an-email" })).toBe(false); // malformed list
    expect(holowishPublishingOpen({ ...staging, MAWICA_HOLOWISH_STAGING_TESTERS: `${TESTER},oops` })).toBe(false); // one bad entry refuses all
    expect(holowishPublishingOpen({ ...staging, MAWICA_HOLOWISH_STAGING_TESTERS: TESTER, NEXT_PUBLIC_SITE_URL: "https://mawica.com" })).toBe(false);
    expect(holowishPublishingOpen({ ...staging, MAWICA_HOLOWISH_STAGING_TESTERS: TESTER, MAWICA_HOLOWISH_PUBLISHING: "ON" })).toBe(false);
    for (const d of ["production", "prod", "", undefined]) {
      expect(holowishPublishingOpen({ ...staging, MAWICA_DEPLOY_ENV: d, MAWICA_HOLOWISH_STAGING_TESTERS: TESTER, NEXT_PUBLIC_SITE_URL: "https://mawica.com" })).toBe(false);
      expect(holowishUploadsOpen({ ...staging, MAWICA_DEPLOY_ENV: d })).toBe(false);
    }
    // Local behaviour is unchanged.
    expect(holowishPublishingOpen({ NODE_ENV: "development", MAWICA_HOLOWISH_PUBLISHING: "on", NEXT_PUBLIC_SITE_URL: "http://localhost:3020" })).toBe(true);
  });

  it("per-user: staging allows only email-verified users on the list (case-insensitive); local allows; production refuses", () => {
    const env = { ...staging, MAWICA_HOLOWISH_STAGING_TESTERS: ` ${TESTER.toUpperCase()} , second@holo-hw8b.example.test ` };
    expect(holowishStagingTesters(env)?.size).toBe(2);
    expect(holowishTesterAllowed({ email: TESTER, emailVerified: true }, env)).toBe(true);
    expect(holowishTesterAllowed({ email: TESTER, emailVerified: false }, env)).toBe(false);
    expect(holowishTesterAllowed({ email: "someone@holo-hw8b.example.test", emailVerified: true }, env)).toBe(false);
    expect(holowishTesterAllowed(null, env)).toBe(false);
    expect(holowishTesterAllowed({ email: TESTER, emailVerified: true }, { ...staging })).toBe(false); // no list
    expect(holowishTesterAllowed({ email: TESTER, emailVerified: true }, { MAWICA_DEPLOY_ENV: "production", MAWICA_HOLOWISH_STAGING_TESTERS: TESTER })).toBe(false);
    expect(holowishTesterAllowed(null, { NODE_ENV: "development" })).toBe(true);
  });
});

describe("HW8-B staging tester gate (routes)", () => {
  it("a non-tester gets 404 from upload initiation; a tester passes the gate and still meets the HW7 paid-Premium rule (welcome credit refused)", async () => {
    const outsider = await mkUser(`${randomUUID()}@holo-hw8b.example.test`);
    const tester = await mkUser(`t-${randomUUID()}@holo-hw8b.example.test`);
    asStagingProcess(tester.email);
    expect((await initiate(outsider)).status).toBe(404);
    const res = await initiate(tester);
    expect(res.status).toBe(402);
    expect((await res.json()).code).toBe("ENTITLEMENT_REQUIRED");
    expect((await walletSummary(tester)).premium.welcomeCredit).toBe(1);
  });

  it("an unverified address on the list is not a tester", async () => {
    const u = await mkUser(`u-${randomUUID()}@holo-hw8b.example.test`, false);
    asStagingProcess(u.email);
    expect((await initiate(u)).status).toBe(404);
  });

  it("HoloWish publish by a non-tester answers exactly like a gated card; other cards are unaffected by the HoloWish list", async () => {
    const outsider = await mkUser(`${randomUUID()}@holo-hw8b.example.test`);
    asStagingProcess(`t-${randomUUID()}@holo-hw8b.example.test`);
    const res = await publish(outsider);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: "GATED", errors: { templateKey: "This card isn't available. Please choose another card." } });
    const other = await publish(outsider, "special-gift"); // an ordinary free card still publishes for the same non-tester
    expect(other.status).toBe(201);
  });

  it("owner-only status stays open to a non-tester (a customer can always see their own media)", async () => {
    const owner = await mkUser(`${randomUUID()}@holo-hw8b.example.test`);
    const m = await seededUpload(owner, { byteSize: 4096, tier: "PREMIUM" });
    asStagingProcess(`t-${randomUUID()}@holo-hw8b.example.test`);
    session.user = owner;
    const res = await statusRoute(new Request(`${ORIGIN}/api/holowish/uploads/${m.id}`), { params: Promise.resolve({ id: m.id }) });
    expect(res.status).toBe(200);
  });
});
