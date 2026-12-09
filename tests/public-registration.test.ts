import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { db } from "@/lib/db";
import { registrationMode } from "@/modules/registration/mode";
import { betaRegistration, betaSessionAllowed } from "@/modules/beta/allowlist";
import { checkTurnstile, turnstileRequired, turnstileSiteKey, TURNSTILE_ACTION, TURNSTILE_VERIFY_URL } from "@/modules/security/turnstile";
import { ipPrefix } from "@/modules/security/ip-prefix";
import { ensureWallet, legacyWelcomeHash, welcomeHash, welcomeIdentity } from "@/modules/wallet/wallet";
import { balances, type Tx } from "@/modules/wallet/engine";

const PROD = { MAWICA_DEPLOY_ENV: "production" };
const KEYS = { TURNSTILE_SITE_KEY: "site-key-test", TURNSTILE_SECRET_KEY: "secret-key-test" };

describe("registration mode (explicit, fail closed)", () => {
  it("defaults to invite; only the exact word 'public' opens registration; anything else is invalid", () => {
    expect(registrationMode({})).toBe("invite");
    expect(registrationMode({ MAWICA_REGISTRATION_MODE: "" })).toBe("invite");
    expect(registrationMode({ MAWICA_REGISTRATION_MODE: "invite" })).toBe("invite");
    expect(registrationMode({ MAWICA_REGISTRATION_MODE: " public " })).toBe("public");
    for (const v of ["Public", "open", "yes", "1", "true", "publicc"]) expect(registrationMode({ MAWICA_REGISTRATION_MODE: v })).toBe("invalid");
  });

  it("production invite mode is unchanged: no list = closed, listed = allow, others = deny", () => {
    expect(betaRegistration("a@example.test", PROD)).toBe("closed");
    const env = { ...PROD, MAWICA_BETA_ALLOWLIST: "a@example.test" };
    expect(betaRegistration("A@Example.test", env)).toBe("allow");
    expect(betaRegistration("b@example.test", env)).toBe("deny");
  });

  it("public mode allows every valid address, with or without an allowlist, and keeps existing beta sessions valid", () => {
    for (const env of [{ ...PROD, MAWICA_REGISTRATION_MODE: "public" }, { ...PROD, MAWICA_REGISTRATION_MODE: "public", MAWICA_BETA_ALLOWLIST: "a@example.test" }]) {
      expect(betaRegistration("anyone@example.test", env)).toBe("allow");
      expect(betaRegistration("a@example.test", env)).toBe("allow");
      expect(betaSessionAllowed("a@example.test", env)).toBe(true);
      expect(betaRegistration("not-an-email", env)).toBe("deny");
    }
  });

  it("an invalid mode refuses everyone, including invited addresses and existing sessions", () => {
    const env = { ...PROD, MAWICA_REGISTRATION_MODE: "open", MAWICA_BETA_ALLOWLIST: "a@example.test" };
    expect(betaRegistration("a@example.test", env)).toBe("closed");
    expect(betaSessionAllowed("a@example.test", env)).toBe(false);
  });
});

describe("Turnstile verification (server side, fail closed)", () => {
  const answer = (body: unknown, status = 200) => vi.fn(async () => new Response(JSON.stringify(body), { status }));
  const ok = { success: true, action: TURNSTILE_ACTION, hostname: "www.mawica.com" };

  it("is required in production public mode (and when forced), not otherwise", () => {
    expect(turnstileRequired({ ...PROD, MAWICA_REGISTRATION_MODE: "public" })).toBe(true);
    expect(turnstileRequired({ ...PROD })).toBe(false);
    expect(turnstileRequired({ MAWICA_REGISTRATION_MODE: "public" })).toBe(false);
    expect(turnstileRequired({ MAWICA_TURNSTILE_REQUIRED: "1" })).toBe(true);
  });

  it("required but unconfigured = unavailable; unconfigured and optional = skip; the site key is shown only when both keys exist", async () => {
    expect(await checkTurnstile("t", "1.2.3.4", { env: { ...PROD, MAWICA_REGISTRATION_MODE: "public", TURNSTILE_SITE_KEY: "only-site" } })).toBe("unavailable");
    expect(await checkTurnstile(undefined, "1.2.3.4", { env: {} })).toBe("skip");
    expect(turnstileSiteKey({ TURNSTILE_SITE_KEY: "s" })).toBeNull();
    expect(turnstileSiteKey(KEYS)).toBe("site-key-test");
  });

  it("passes only a successful answer for the right action and, in production, the right hostname; sends secret, token and IP", async () => {
    const f = answer(ok);
    const env = { ...PROD, ...KEYS, BETTER_AUTH_URL: "https://www.mawica.com" };
    expect(await checkTurnstile("tok", "203.0.113.9", { env, fetchImpl: f as unknown as typeof fetch })).toBe("pass");
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(TURNSTILE_VERIFY_URL);
    const sent = new URLSearchParams(init.body as URLSearchParams);
    expect([sent.get("secret"), sent.get("response"), sent.get("remoteip")]).toEqual(["secret-key-test", "tok", "203.0.113.9"]);
    expect(await checkTurnstile("tok", "203.0.113.9", { env, fetchImpl: answer({ ...ok, hostname: "evil.example" }) as unknown as typeof fetch })).toBe("fail");
    expect(await checkTurnstile("tok", "203.0.113.9", { env, fetchImpl: answer({ ...ok, action: "other" }) as unknown as typeof fetch })).toBe("fail");
    expect(await checkTurnstile("tok", "203.0.113.9", { env, fetchImpl: answer({ success: false, "error-codes": ["invalid-input-response"] }) as unknown as typeof fetch })).toBe("fail");
    expect(await checkTurnstile("tok", "203.0.113.9", { env, fetchImpl: answer(ok, 500) as unknown as typeof fetch })).toBe("fail");
  });

  it("fails on a missing, wrong-type or oversized token without calling Cloudflare, and on a network error or timeout", async () => {
    const f = answer(ok);
    for (const t of [undefined, "", 42, "x".repeat(2049)]) expect(await checkTurnstile(t, "1.2.3.4", { env: KEYS, fetchImpl: f as unknown as typeof fetch })).toBe("fail");
    expect(f).not.toHaveBeenCalled();
    const boom = vi.fn(async () => { throw new Error("network"); });
    expect(await checkTurnstile("tok", "1.2.3.4", { env: KEYS, fetchImpl: boom as unknown as typeof fetch })).toBe("fail");
    const hang = vi.fn((_u: string, init: RequestInit) => new Promise<Response>((_r, reject) => init.signal?.addEventListener("abort", () => reject(new Error("aborted")))));
    expect(await checkTurnstile("tok", "1.2.3.4", { env: KEYS, fetchImpl: hang as unknown as typeof fetch, timeoutMs: 20 })).toBe("fail");
  });
});

describe("network prefix for the subnet send limit", () => {
  it("maps IPv4 to /24 and IPv6 (including compressed and IPv4-mapped forms) to /48", () => {
    expect(ipPrefix("203.0.113.77")).toBe("203.0.113.0/24");
    expect(ipPrefix("2001:db8:abcd:12::1")).toBe("2001:db8:abcd::/48");
    expect(ipPrefix("2001:0db8:0000:0042::1")).toBe("2001:db8:0::/48");
    expect(ipPrefix("2001:db8::1")).toBe("2001:db8:0::/48");
    expect(ipPrefix("::ffff:198.51.100.4")).toBe("198.51.100.0/24");
    expect(ipPrefix("unknown")).toBe("unknown");
  });
});

describe("welcome credit identity (one gift per mailbox)", () => {
  it("drops +tags everywhere, and dots plus googlemail for Gmail only", () => {
    expect(welcomeIdentity("Jane.Doe+cards@Gmail.com")).toBe("janedoe@gmail.com");
    expect(welcomeIdentity("j.a.n.e.doe@googlemail.com")).toBe("janedoe@gmail.com");
    expect(welcomeIdentity("jane.doe+x@example.com")).toBe("jane.doe@example.com");
    expect(welcomeIdentity("+tag@example.com")).toBe("+tag@example.com");
    expect(welcomeHash("a.b+1@gmail.com")).toBe(welcomeHash("ab@gmail.com"));
    expect(welcomeHash("plain@example.com")).toBe(legacyWelcomeHash("plain@example.com")); // unchanged for ordinary addresses
  });

  const users: string[] = [];
  const accounts: string[] = [];
  const hashes: string[] = [];
  const run = <T,>(fn: (tx: Tx) => Promise<T>) => db.$transaction(fn, { timeout: 30000, maxWait: 30000 });
  const now = new Date("2026-12-09T00:00:00Z");
  async function open(email: string) {
    const id = crypto.randomUUID();
    await db.user.create({ data: { id, name: "", email, emailVerified: true } });
    users.push(id); hashes.push(welcomeHash(email), legacyWelcomeHash(email));
    const acc = await run((tx) => ensureWallet(tx, { id, email, emailVerified: true }, now));
    accounts.push(acc.id);
    return (await run((tx) => balances(tx, acc.id, now))).premiumFromWelcome;
  }
  afterAll(async () => {
    await db.$transaction(async (tx) => {
      await tx.$executeRaw`SET LOCAL mawica.ledger_purge = 'on'`;
      await tx.$executeRaw`DELETE FROM "LedgerEntry" WHERE "accountId" = ANY(${accounts}::uuid[])`;
      await tx.$executeRaw`DELETE FROM "CreditGrant" WHERE "accountId" = ANY(${accounts}::uuid[])`;
      await tx.$executeRaw`DELETE FROM "CreditAccount" WHERE id = ANY(${accounts}::uuid[])`;
      await tx.$executeRaw`DELETE FROM "WelcomeGrantTombstone" WHERE "emailHash" = ANY(${hashes})`;
    });
    await db.user.deleteMany({ where: { id: { in: users } } });
  });

  it("a +alias or dotted Gmail variant of an existing account gets no second welcome credit", async () => {
    const base = `wr${Date.now()}`;
    expect(await open(`${base}@gmail.com`)).toBe(1);
    expect(await open(`${base.slice(0, 2)}.${base.slice(2)}+promo@gmail.com`)).toBe(0);
    expect(await open(`${base}@example.test`)).toBe(1); // a different mailbox
    expect(await open(`${base}+x@example.test`)).toBe(0);
  });

  it("a claim recorded before canonicalisation (plain-address hash) still blocks the alias's gift", async () => {
    const email = `legacy${Date.now()}+old@example.test`;
    await db.$executeRaw`INSERT INTO "WelcomeGrantTombstone" ("emailHash") VALUES (${legacyWelcomeHash(email)})`;
    expect(await open(email)).toBe(0);
  });
});

// ---- the real route (Better Auth + database), public mode and the bot check
const stamp = Date.now();
let n = 0;
const fresh = () => ({ email: `pr${++n}+${stamp}@public-reg.example.test`, ip: `10.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}.${n}` });
const send = async (email: string, ip: string, extra: Record<string, unknown> = {}) => {
  const { POST } = await import("@/app/api/auth/[...all]/route");
  return POST(new Request("http://localhost:3000/api/auth/email-otp/send-verification-otp", { method: "POST", headers: { "content-type": "application/json", origin: "http://localhost:3000", "x-forwarded-for": ip }, body: JSON.stringify({ email, type: "sign-in", eligibilityConfirmed: true, ...extra }) }));
};
const verify = async (email: string, otp: string, ip: string) => {
  const { POST } = await import("@/app/api/auth/[...all]/route");
  return POST(new Request("http://localhost:3000/api/auth/sign-in/email-otp", { method: "POST", headers: { "content-type": "application/json", origin: "http://localhost:3000", "x-forwarded-for": ip }, body: JSON.stringify({ email, otp }) }));
};
const stored = (email: string) => db.verification.count({ where: { identifier: `sign-in-otp-${email}` } });
const outbox = () => path.join(mkdtempSync(path.join(tmpdir(), "pr-")), "o.jsonl");
const codeFrom = (file: string) => JSON.parse(readFileSync(file, "utf8").trim().split("\n").at(-1)!).otp as string;

describe("public registration through the real auth route", () => {
  beforeEach(async () => { vi.resetModules(); await db.$executeRaw`DELETE FROM "RateLimit" WHERE key LIKE 'email-send:%'`; });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
  afterAll(async () => {
    await db.verification.deleteMany({ where: { identifier: { contains: `+${stamp}@public-reg.example.test` } } });
    await db.user.deleteMany({ where: { email: { endsWith: `+${stamp}@public-reg.example.test` } } });
    await db.$disconnect();
  });

  it("public mode: a new, uninvited address gets a code and an account, even when an allowlist is still set", async () => {
    const p = fresh();
    const file = outbox();
    vi.stubEnv("MAIL_LOCAL_OUTBOX", file);
    vi.stubEnv("MAWICA_BETA_ALLOWLIST", "someone-else@example.test");
    vi.stubEnv("MAWICA_REGISTRATION_MODE", "public");
    expect((await send(p.email, p.ip)).status).toBe(200);
    expect(await stored(p.email)).toBe(1);
    expect((await verify(p.email, codeFrom(file), p.ip)).status).toBe(200);
    expect(await db.user.count({ where: { email: p.email } })).toBe(1);
  });

  it("production public mode without Turnstile keys sends nothing (503), so the bot check cannot be skipped by mistake", async () => {
    const p = fresh();
    vi.stubEnv("MAWICA_DEPLOY_ENV", "production");
    vi.stubEnv("MAWICA_REGISTRATION_MODE", "public");
    vi.stubEnv("TURNSTILE_SITE_KEY", "");
    vi.stubEnv("TURNSTILE_SECRET_KEY", "");
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    expect((await send(p.email, p.ip, { turnstileToken: "anything" })).status).toBe(503);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(await stored(p.email)).toBe(0);
    expect(await db.user.count({ where: { email: p.email } })).toBe(0);
  });

  it("with the check configured: a failed or missing token is a 400 CHALLENGE_FAILED with no code; a passing token sends", async () => {
    const file = outbox();
    vi.stubEnv("MAIL_LOCAL_OUTBOX", file);
    vi.stubEnv("MAWICA_REGISTRATION_MODE", "public");
    vi.stubEnv("MAWICA_TURNSTILE_REQUIRED", "1");
    vi.stubEnv("TURNSTILE_SITE_KEY", KEYS.TURNSTILE_SITE_KEY);
    vi.stubEnv("TURNSTILE_SECRET_KEY", KEYS.TURNSTILE_SECRET_KEY);
    let verdict = false;
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ success: verdict, action: TURNSTILE_ACTION, hostname: "localhost" }))));
    const a = fresh();
    const missing = await send(a.email, a.ip);
    expect(missing.status).toBe(400);
    expect(await missing.json()).toMatchObject({ code: "CHALLENGE_FAILED" });
    expect((await send(a.email, a.ip, { turnstileToken: "bad" })).status).toBe(400);
    expect(await stored(a.email)).toBe(0);
    expect(existsSync(file)).toBe(false);
    verdict = true;
    expect((await send(a.email, a.ip, { turnstileToken: "good" })).status).toBe(200);
    expect(await stored(a.email)).toBe(1);
  });

  it("an invalid mode refuses sends with the generic 503", async () => {
    const p = fresh();
    vi.stubEnv("MAWICA_REGISTRATION_MODE", "open");
    expect((await send(p.email, p.ip)).status).toBe(503);
    expect(await stored(p.email)).toBe(0);
  });

  it("many addresses from one /24 are throttled by the subnet bucket even when each IP stays under its own limit", async () => {
    vi.stubEnv("MAIL_LOCAL_OUTBOX", outbox());
    const net = `198.51.${100 + (stamp % 100)}`;
    const statuses: number[] = [];
    for (let i = 1; i <= 61; i++) statuses.push((await send(`sub${i}+${stamp}@public-reg.example.test`, `${net}.${i}`)).status);
    expect(statuses.slice(0, 60).every((s) => s === 200)).toBe(true);
    expect(statuses[60]).toBe(429);
  });
});

describe("sign-in form rendering", () => {
  it("shows the security check and keeps sending disabled until it passes when a site key is given; neutral copy in public mode", async () => {
    const { renderToStaticMarkup } = await import("react-dom/server");
    const { createElement } = await import("react");
    const { SignInForm } = await import("@/components/auth/SignInForm");
    const pub = renderToStaticMarkup(createElement(SignInForm, { inviteOnly: false, turnstileSiteKey: "site-key-test" }));
    expect(pub).toContain('aria-label="Security check"');
    expect(pub).toMatch(/<button type="submit" disabled=""/);
    expect(pub).toContain("We&rsquo;ll email you a one-time code.".replace("&rsquo;", "’"));
    expect(pub).not.toContain("invited to the beta");
    const invite = renderToStaticMarkup(createElement(SignInForm, { inviteOnly: true, turnstileSiteKey: null }));
    expect(invite).not.toContain("Security check");
    expect(invite).toContain("invited to the beta");
  });

  it("the sign-in page reads the mode and the site key per request, never at build time", () => {
    const page = readFileSync("src/app/(site)/sign-in/page.tsx", "utf8");
    expect(page).toMatch(/await connection\(\);\s*return <SignInForm inviteOnly=\{registrationMode\(\) !== "public"\} turnstileSiteKey=\{turnstileSiteKey\(\)\} \/>/);
    expect(readFileSync("src/components/auth/TurnstileWidget.tsx", "utf8")).toContain('const ACTION = "send-code"');
  });
});

describe("production wiring for registration and Turnstile (app.json, prod.sh)", () => {
  const app = JSON.parse(readFileSync("infra/production/app.json", "utf8"));
  const sh = readFileSync("infra/production/prod.sh", "utf8");
  const secretTpl = JSON.parse(readFileSync("infra/production/turnstile-secret.json", "utf8"));
  const webApp = JSON.stringify(app.resources);

  it("registration defaults to invite and accepts only invite or public; the site key defaults to empty", () => {
    expect(app.parameters.registrationMode).toMatchObject({ defaultValue: "invite", allowedValues: ["invite", "public"] });
    expect(app.parameters.turnstileSiteKey.defaultValue).toBe("");
    expect(webApp).toContain("createObject('name', 'MAWICA_REGISTRATION_MODE', 'value', parameters('registrationMode'))");
  });

  it("the Turnstile secret comes from Key Vault, is read by the web app identity only, and is wired only with a site key", () => {
    expect(app.variables.secretGrants.filter((g: { secret: string }) => g.secret === "turnstile-secret-key")).toEqual([{ identity: "id-mawica-prd-app", secret: "turnstile-secret-key" }]);
    expect(webApp).toContain("if(contains(parameters('existingSecrets'), 'turnstile-secret-key'), createArray(createObject('name', 'turnstile-secret-key'");
    expect(webApp).toContain("if(and(contains(parameters('existingSecrets'), 'turnstile-secret-key'), not(empty(parameters('turnstileSiteKey')))), createArray(createObject('name', 'TURNSTILE_SITE_KEY', 'value', parameters('turnstileSiteKey')), createObject('name', 'TURNSTILE_SECRET_KEY', 'secretRef', 'turnstile-secret-key'))");
    expect(secretTpl.parameters.turnstileSecretKey.type).toBe("secureString");
    expect(JSON.stringify(secretTpl)).not.toMatch(/outputs/);
  });

  it("prod.sh: hidden prompt for the secret, carry-forward of the live mode, and public only with Turnstile and public ingress", () => {
    expect(sh).toContain('read -r -s -p "Cloudflare Turnstile SECRET key (hidden): " k');
    expect(sh).toContain("ROTATE_TURNSTILE=yes to replace");
    expect(sh).toContain(`reg="\${REGISTRATION:-$(printf '%s' "$live"`);
    expect(sh).toContain('[[ "$reg" == invite || "$reg" == public ]] || { echo "STOP: REGISTRATION must be invite or public"');
    expect(sh).toContain('echo "STOP: REGISTRATION=public is allowed only with PUBLIC=yes (the official launch)"'); // OL-05: only the launch run
    expect(sh).toContain('[[ "$ts_ready" == true && -n "$tsk" ]] || { echo "STOP: REGISTRATION=public needs the Turnstile secret');
    expect(sh).toContain('registrationMode="$reg" releaseMode="$rel" turnstileSiteKey="$tsk"');
  });
});
