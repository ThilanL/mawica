import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { db } from "@/lib/db";
import {
  checkTurnstile, turnstileEnabled, turnstileRequired, turnstileSiteKey, TURNSTILE_ACTION, type TurnstileLog,
} from "@/modules/security/turnstile";

// Turnstile deferral (owner decision, 10 Dec 2026): TURNSTILE_ENABLED is a server-only switch. Exactly "0" turns the check off;
// everything else keeps it on and fail closed. No request field, header or cookie can change it.

const PROD = { MAWICA_DEPLOY_ENV: "production" };
const KEYS = { TURNSTILE_SITE_KEY: "site-key-test", TURNSTILE_SECRET_KEY: "secret-key-test" };
const PUBLIC_PROD = { ...PROD, MAWICA_REGISTRATION_MODE: "public", BETTER_AUTH_URL: "https://www.mawica.com" };
const answer = (body: unknown, status = 200) => vi.fn(async () => new Response(JSON.stringify(body), { status }));

describe("TURNSTILE_ENABLED: the server switch", () => {
  it("is on unless the setting is exactly 0 (a missing or mistyped value never weakens the check)", () => {
    expect(turnstileEnabled({})).toBe(true);
    for (const v of ["1", "", "true", "false", "off", "no", "00", "O", "disabled"]) expect(turnstileEnabled({ TURNSTILE_ENABLED: v })).toBe(true);
    expect(turnstileEnabled({ TURNSTILE_ENABLED: "0" })).toBe(false);
    expect(turnstileEnabled({ TURNSTILE_ENABLED: " 0 " })).toBe(false);
  });

  it("disabled: not required (even in production public mode or when forced), no widget, no Cloudflare call", async () => {
    const env = { ...PUBLIC_PROD, ...KEYS, MAWICA_TURNSTILE_REQUIRED: "1", TURNSTILE_ENABLED: "0" };
    expect(turnstileRequired(env)).toBe(false);
    expect(turnstileSiteKey(env)).toBeNull();
    const f = answer({ success: false });
    const logs: TurnstileLog[] = [];
    expect(await checkTurnstile(undefined, "203.0.113.9", { env, fetchImpl: f as unknown as typeof fetch, log: (l) => logs.push(l) })).toBe("disabled");
    expect(f).not.toHaveBeenCalled();
    expect(logs).toEqual([{ event: "turnstile.verify", outcome: "disabled", reason: "disabled" }]);
  });

  it("enabled (default): unchanged and fail closed; public production without keys is unavailable, never skipped", async () => {
    expect(turnstileRequired(PUBLIC_PROD)).toBe(true);
    expect(turnstileSiteKey({ ...KEYS })).toBe("site-key-test");
    expect(turnstileSiteKey({ ...KEYS, TURNSTILE_ENABLED: "1" })).toBe("site-key-test");
    expect(await checkTurnstile("tok", "1.2.3.4", { env: PUBLIC_PROD, log: () => {} })).toBe("unavailable");
    expect(await checkTurnstile("tok", "1.2.3.4", { env: { ...PUBLIC_PROD, TURNSTILE_ENABLED: "yes" }, log: () => {} })).toBe("unavailable");
  });

  it("enabled: a Cloudflare error, an HTTP error, a timeout or a network error is a fail, never an automatic bypass", async () => {
    const env = { ...PUBLIC_PROD, ...KEYS };
    const quiet = { log: () => {} };
    for (const codes of [["invalid-input-secret"], ["internal-error"], ["timeout-or-duplicate"], []])
      expect(await checkTurnstile("tok", "1.2.3.4", { env, fetchImpl: answer({ success: false, "error-codes": codes }) as unknown as typeof fetch, ...quiet })).toBe("fail");
    expect(await checkTurnstile("tok", "1.2.3.4", { env, fetchImpl: answer({}, 503) as unknown as typeof fetch, ...quiet })).toBe("fail");
    const boom = vi.fn(async () => { throw new Error("network"); });
    expect(await checkTurnstile("tok", "1.2.3.4", { env, fetchImpl: boom as unknown as typeof fetch, ...quiet })).toBe("fail");
  });
});

describe("turnstile.verify diagnostic (fixed codes only)", () => {
  const env = { ...PUBLIC_PROD, ...KEYS };
  const TOKEN = "TOKEN-VALUE-abc123";
  const IP = "203.0.113.77";
  async function run(body: unknown, status = 200) {
    const logs: TurnstileLog[] = [];
    const decision = await checkTurnstile(TOKEN, IP, { env, fetchImpl: answer(body, status) as unknown as typeof fetch, log: (l) => logs.push(l) });
    return { decision, logs, text: JSON.stringify(logs) };
  }

  it("records the reason and Cloudflare's error codes", async () => {
    expect((await run({ success: false, "error-codes": ["invalid-input-secret"] })).logs[0]).toMatchObject({ outcome: "fail", reason: "not_success", errorCodes: ["invalid-input-secret"] });
    expect((await run({ success: true, action: "other", hostname: "www.mawica.com" })).logs[0]).toMatchObject({ outcome: "fail", reason: "action" });
    expect((await run({ success: true, action: TURNSTILE_ACTION, hostname: "evil.example" })).logs[0]).toMatchObject({ outcome: "fail", reason: "hostname" });
    expect((await run({}, 500)).logs[0]).toMatchObject({ outcome: "fail", reason: "http" });
    expect((await run({ success: true, action: TURNSTILE_ACTION, hostname: "www.mawica.com" })).logs[0]).toMatchObject({ outcome: "pass", reason: "ok" });
    const logs: TurnstileLog[] = [];
    await checkTurnstile("", IP, { env, log: (l) => logs.push(l) });
    expect(logs[0]).toMatchObject({ outcome: "fail", reason: "token_shape" });
  });

  it("never logs the token, the secret, the IP, the returned hostname or unexpected error-code text", async () => {
    const r = await run({ success: false, hostname: "attacker.example", "error-codes": ["invalid-input-response", "contains spaces <x>", "a@b.example", 42] });
    expect(r.logs[0].errorCodes).toEqual(["invalid-input-response"]);
    for (const secret of [TOKEN, IP, KEYS.TURNSTILE_SECRET_KEY, "attacker.example", "a@b.example", "spaces"]) expect(r.text).not.toContain(secret);
    expect(Object.keys(r.logs[0]).sort()).toEqual(["errorCodes", "event", "ms", "outcome", "reason"]);
  });
});

// ---- the real auth route (Better Auth + database)
const stamp = Date.now();
let n = 0;
const fresh = () => ({ email: `ts${++n}+${stamp}@turnstile-switch.example.test`, ip: `10.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}.${n}` });
const send = async (email: string, ip: string, extra: Record<string, unknown> = {}, headers: Record<string, string> = {}) => {
  const { POST } = await import("@/app/api/auth/[...all]/route");
  return POST(new Request("http://localhost:3000/api/auth/email-otp/send-verification-otp", {
    method: "POST",
    headers: { "content-type": "application/json", origin: "http://localhost:3000", "x-forwarded-for": ip, ...headers },
    body: JSON.stringify({ email, type: "sign-in", eligibilityConfirmed: true, ...extra }),
  }));
};
const stored = (email: string) => db.verification.count({ where: { identifier: `sign-in-otp-${email}` } });
const outbox = () => path.join(mkdtempSync(path.join(tmpdir(), "ts-")), "o.jsonl");

describe("the auth route with Turnstile disabled or enabled", () => {
  beforeEach(async () => { vi.resetModules(); await db.$executeRaw`DELETE FROM "RateLimit" WHERE key LIKE 'email-send:%'`; });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
  afterAll(async () => {
    await db.verification.deleteMany({ where: { identifier: { contains: `+${stamp}@turnstile-switch.example.test` } } });
    await db.user.deleteMany({ where: { email: { endsWith: `+${stamp}@turnstile-switch.example.test` } } });
    await db.$disconnect();
  });

  const publicMode = () => {
    vi.stubEnv("MAIL_LOCAL_OUTBOX", outbox());
    vi.stubEnv("MAWICA_REGISTRATION_MODE", "public");
    vi.stubEnv("MAWICA_TURNSTILE_REQUIRED", "1"); // stands in for production public mode (hostname checks stay off in tests)
    vi.stubEnv("TURNSTILE_SITE_KEY", KEYS.TURNSTILE_SITE_KEY);
    vi.stubEnv("TURNSTILE_SECRET_KEY", KEYS.TURNSTILE_SECRET_KEY);
  };

  it("disabled: a code is sent without a token and Cloudflare is never called", async () => {
    publicMode();
    vi.stubEnv("TURNSTILE_ENABLED", "0");
    const f = vi.fn();
    vi.stubGlobal("fetch", f);
    const p = fresh();
    expect((await send(p.email, p.ip)).status).toBe(200);
    expect(await stored(p.email)).toBe(1);
    expect(f).not.toHaveBeenCalled();
  });

  it("disabled: every other control still applies (18+ confirmation, per-address limit)", async () => {
    publicMode();
    vi.stubEnv("TURNSTILE_ENABLED", "0");
    vi.stubGlobal("fetch", vi.fn());
    const p = fresh();
    const noAge = await send(p.email, p.ip, { eligibilityConfirmed: undefined });
    expect(noAge.status).toBe(400);
    expect(await noAge.json()).toMatchObject({ code: "ELIGIBILITY_REQUIRED" });
    const codes: number[] = [];
    for (let i = 0; i < 6; i++) codes.push((await send(p.email, `${p.ip.split(".").slice(0, 3).join(".")}.${200 + i}`)).status);
    expect(codes.slice(0, 5).every((c) => c === 200)).toBe(true);
    expect(codes[5]).toBe(429); // 5 sends an hour per address, whatever the IP
  });

  it("enabled: the request cannot switch the check off (body fields, headers or cookies are ignored)", async () => {
    publicMode();
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ success: false, "error-codes": ["invalid-input-response"] }))));
    const p = fresh();
    const r = await send(p.email, p.ip,
      { turnstileToken: "forged", turnstileEnabled: false, TURNSTILE_ENABLED: "0", turnstile: "off" },
      { "x-turnstile-enabled": "0", "turnstile-enabled": "0", cookie: "TURNSTILE_ENABLED=0; turnstile=off" });
    expect(r.status).toBe(400);
    expect(await r.json()).toMatchObject({ code: "CHALLENGE_FAILED" });
    expect(await stored(p.email)).toBe(0);
  });

  it("enabled: a missing token or a Cloudflare error refuses the send (400), with no code stored", async () => {
    publicMode();
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ success: false, "error-codes": ["internal-error"] }))));
    const p = fresh();
    expect((await send(p.email, p.ip)).status).toBe(400);
    expect((await send(p.email, p.ip, { turnstileToken: "t" })).status).toBe(400);
    expect(await stored(p.email)).toBe(0);
  });

  it("disabled in invite mode: an uninvited address still gets the neutral answer and no code", async () => {
    vi.stubEnv("MAIL_LOCAL_OUTBOX", outbox());
    vi.stubEnv("MAWICA_DEPLOY_ENV", "production");
    vi.stubEnv("MAWICA_REGISTRATION_MODE", "invite");
    vi.stubEnv("MAWICA_BETA_ALLOWLIST", "someone-else@example.test");
    vi.stubEnv("TURNSTILE_ENABLED", "0");
    vi.stubGlobal("fetch", vi.fn());
    const p = fresh();
    const r = await send(p.email, p.ip);
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ success: true });
    expect(await stored(p.email)).toBe(0);
  });

  it("the sign-in form hides the widget when disabled (no site key reaches the page)", () => {
    const page = readFileSync(path.resolve(__dirname, "../src/app/(site)/sign-in/page.tsx"), "utf8");
    expect(page).toContain("turnstileSiteKey={turnstileSiteKey()}"); // the page asks the server module, which returns null when disabled
    expect(turnstileSiteKey({ ...KEYS, TURNSTILE_ENABLED: "0" })).toBeNull();
  });
});
