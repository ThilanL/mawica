// OL-30: a restored database never serves deleted accounts' content. (1) While MAWICA_RESTORE_LOCK=1 the public card page (proxy),
// the card QR code and card photos answer a neutral 503 (noindex, no-store, no lookup). (2) The operator CLI's `restore check`
// (read-only) and `restore replay` (dry run → --execute --confirm, only with the lock on, fail-safe on an unreadable registry) replay
// the deletion registry onto the restored database. Test database + file registry only; no Azure.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import sharp from "sharp";
import { NextRequest } from "next/server";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { ensureWallet } from "@/modules/wallet/wallet";
import { publishOwnedCard } from "@/modules/wallet/publish";
import { uploadPhoto } from "@/modules/media/service";
import { fileDeletionRegistry } from "@/modules/account/registry";
import { restoreLockActive, restoreLockedResponse } from "@/modules/account/restore-lock";
import { runOps } from "@/modules/ops/cli";
import { proxy } from "@/proxy";
import { GET as qrRoute } from "@/app/(card)/c/[slug]/qr.png/route";
import { GET as mediaRoute } from "@/app/api/media/[id]/route";

const T0 = new Date("2027-10-01T00:00:00.000Z");
const ENV = { ...process.env, MAWICA_DEPLOY_ENV: "test", MAWICA_OPERATOR: "ops-vitest" } as Record<string, string | undefined>;
const LOCKED = { ...ENV, MAWICA_RESTORE_LOCK: "1" };
const users: string[] = [];
let dir = "";
let regFile = "";
let k = 0;
const key = () => `ol30key_${Date.now().toString(36)}_${(++k).toString(36)}`.padEnd(20, "x");
const ref = () => `MWC-${crypto.randomUUID().replace(/-/g, "").slice(0, 4).toUpperCase()}-${crypto.randomUUID().replace(/-/g, "").slice(0, 4).toUpperCase()}`;

async function ops(args: string[], env = ENV) {
  const out: string[] = [], err: string[] = [];
  const code = await runOps(args, env, { out: (l) => out.push(l), err: (l) => err.push(l), now: () => T0 });
  const text = out.join("\n");
  const json = <T,>(): T => { const i = text.indexOf("\n{"); let depth = 0, j = i + 1; for (; j < text.length; j++) { const c = text[j]; if (c === "{" || c === "[") depth++; else if (c === "}" || c === "]") { depth--; if (!depth) break; } } return JSON.parse(text.slice(i + 1, j + 1)) as T; };
  return { code, text, err: err.join("\n"), all: `${text}\n${err.join("\n")}`, json };
}
const tokenIn = (text: string) => /--confirm (\S+)/.exec(text)?.[1] ?? "";
type Check = { database: string; restoreLock: string; userRowsPresent: number; walletsOpen: number; markersMissing: number; needsReplay: number; registeredButMissingFromRegistry: number; references: string[]; registry: { entries: number; integrity: string } };

async function person(o: { wallet?: boolean } = {}) {
  const id = crypto.randomUUID();
  const email = `ol30.${id.slice(0, 8)}@ol30.example.test`;
  await db.user.create({ data: { id, name: "", email, emailVerified: true } });
  users.push(id);
  await db.profile.create({ data: { userId: id, displayName: "Fixture", termsAcceptedAt: T0 } });
  const u = { id, email, emailVerified: true };
  const acc = o.wallet === false ? null : await db.$transaction((tx) => ensureWallet(tx, u, T0));
  return { u, acc };
}
/** A published card with a photo, as the restored snapshot would still hold it. */
async function cardWithPhoto(u: { id: string; email: string; emailVerified: boolean }) {
  const bytes = await sharp({ create: { width: 320, height: 240, channels: 3, background: { r: 200, g: 120, b: 160 } } }).jpeg().toBuffer();
  const m = await uploadPhoto(u, { contentType: "image/jpeg", bytes, ip: `198.51.100.${(++k % 200) + 1}` });
  const r = await publishOwnedCard({ templateKey: "lumis-wish-cinema" as never, recipientName: "Rae", senderName: "Sam", message: "Restored secret text", musicTrackId: "none" as never, mediaId: m.id }, u, { idempotencyKey: key(), now: T0 });
  return { slug: (r as { slug: string }).slug, mediaId: m.id };
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "ol30-reg-"));
  regFile = join(dir, "registry.jsonl");
  // The registry mirrors every deletion this (shared) test database already registered, as the production registry would.
  const reg = fileDeletionRegistry(regFile);
  for (const d of await db.accountDeletion.findMany({ where: { registeredAt: { not: null } }, select: { userId: true, accountId: true, reference: true, completedAt: true } })) {
    await reg.record({ userId: d.userId, accountId: d.accountId, reference: d.reference, stage: "COMPLETED", at: (d.completedAt ?? T0).toISOString() });
  }
  process.env.MAWICA_DELETION_REGISTRY_PATH = regFile;
});
afterEach(() => { delete process.env.MAWICA_RESTORE_LOCK; process.env.MAWICA_DELETION_REGISTRY_PATH = regFile; });
afterAll(async () => {
  delete process.env.MAWICA_DELETION_REGISTRY_PATH;
  await db.scheduledDelivery.deleteMany({ where: { ownerId: { in: users } } });
  await db.$disconnect();
});

describe("restore lock: public card content is not served (OL-30)", () => {
  it("card page (proxy), QR code and photo: 200 normally, a neutral 503 (noindex, no-store) under the lock, without any lookup", async () => {
    const p = await person();
    const { slug, mediaId } = await cardWithPhoto(p.u);
    expect((await proxy(new NextRequest(`http://t/c/${slug}`))).status).toBe(200); // NextResponse.next()
    expect((await qrRoute(new Request(`http://t/c/${slug}/qr.png`), { params: Promise.resolve({ slug }) })).status).toBe(200);
    expect((await mediaRoute(new Request(`http://t/api/media/${mediaId}`), { params: Promise.resolve({ id: mediaId }) })).status).toBe(200);

    process.env.MAWICA_RESTORE_LOCK = "1";
    expect(restoreLockActive()).toBe(true);
    const responses = [
      await proxy(new NextRequest(`http://t/c/${slug}`)),
      await proxy(new NextRequest("http://t/c/doesnotexist")), // same answer: says nothing about whether a card exists
      await qrRoute(new Request(`http://t/c/${slug}/qr.png?download=1`), { params: Promise.resolve({ slug }) }),
      await mediaRoute(new Request(`http://t/api/media/${mediaId}`), { params: Promise.resolve({ id: mediaId }) }),
      await mediaRoute(new Request(`http://t/api/media/${mediaId}`, { headers: { cookie: "mawica.session_token=x.y" } }), { params: Promise.resolve({ id: mediaId }) }),
    ];
    const bodies = new Set<string>();
    for (const r of responses) {
      expect(r.status).toBe(503);
      expect(r.headers.get("x-robots-tag")).toBe("noindex");
      expect(r.headers.get("cache-control")).toBe("no-store");
      expect(r.headers.get("content-type")).toBe("text/html; charset=utf-8");
      expect(r.headers.get("content-disposition")).toBeNull();
      const body = await r.text();
      expect(body).toContain('<meta name="robots" content="noindex">');
      expect(body).not.toMatch(/Rae|Sam|Restored secret text|qr|card/i);
      bodies.add(body);
    }
    expect(bodies.size).toBe(1);
    delete process.env.MAWICA_RESTORE_LOCK;
    expect((await qrRoute(new Request(`http://t/c/${slug}/qr.png`), { params: Promise.resolve({ slug }) })).status).toBe(200); // lock off: back
  });

  it("only the exact value 1 turns the lock on; the card page itself refuses before its lookup (defence in depth)", async () => {
    for (const v of ["0", "true", "yes", " 1", ""]) { process.env.MAWICA_RESTORE_LOCK = v; expect(restoreLockActive()).toBe(false); }
    expect(restoreLockedResponse().status).toBe(503);
    const page = readFileSync("src/app/(card)/c/[slug]/page.tsx", "utf8");
    expect(page.indexOf("if (restoreLockActive()) notFound();")).toBeGreaterThan(0);
    expect(page.indexOf("if (restoreLockActive()) notFound();")).toBeLessThan(page.indexOf("await getPublishedCard(slug)"));
    const px = readFileSync("src/proxy.ts", "utf8");
    expect(px.indexOf("if (restoreLockActive()) return restoreLockedResponse();")).toBeLessThan(px.indexOf("await getPublishedCard(slug)"));
  });
});

describe("ops restore check / restore replay (OL-30)", () => {
  it("check reports the restored account, replay refuses without the lock, then replays it and check is clean", async () => {
    // The "restored" database still holds an account that was deleted after the snapshot: only the registry knows.
    const p = await person();
    const { slug, mediaId } = await cardWithPhoto(p.u);
    await db.session.create({ data: { userId: p.u.id, token: `t_${crypto.randomUUID()}`, expiresAt: new Date(T0.getTime() + 86_400_000) } });
    const reference = ref();
    await fileDeletionRegistry(regFile).record({ userId: p.u.id, accountId: p.acc!.id, reference, stage: "COMPLETED", at: T0.toISOString() });
    // A second deleted account whose user row came back WITHOUT its wallet (the wallet is created right after sign-up).
    const q = await person({ wallet: false });
    const qRef = ref();
    await fileDeletionRegistry(regFile).record({ userId: q.u.id, accountId: crypto.randomUUID(), reference: qRef, stage: "CONFIRMED", at: T0.toISOString() });

    const check = await ops(["--env", "test", "restore", "check"]);
    expect(check.code).toBe(4);
    expect(check.text).toContain("NOT CLEAN");
    const c = check.json<Check>();
    // The server host name (an IP is redacted here; production prints psql-mawica-prd-<x>.postgres.database.azure.com).
    expect(c).toMatchObject({ database: "<ip>", restoreLock: "off", registry: { integrity: "ok" }, registeredButMissingFromRegistry: 0 });
    expect(c.userRowsPresent).toBe(2);
    expect(c.walletsOpen).toBe(1);
    expect(c.needsReplay).toBe(2);
    expect(c.references.sort()).toEqual([reference, qRef].sort());
    expect(check.all).not.toContain(p.u.email);
    expect(check.all).not.toContain("Restored secret text");
    expect(check.all).toContain("OPS_DONE exit=4");
    expect((await ops(["--env", "test", "restore", "check", "--execute", "--confirm", "x"])).code).toBe(2); // read-only

    // Replay refuses without MAWICA_RESTORE_LOCK=1 on the job, dry run and execute alike; nothing changes.
    for (const args of [["restore", "replay"], ["restore", "replay", "--execute", "--confirm", "RESTORE-0000000000"]]) {
      const r = await ops(["--env", "test", ...args]);
      expect(r.code).toBe(2);
      expect(r.err).toContain("MAWICA_RESTORE_LOCK=1");
    }
    expect(await db.user.findUnique({ where: { id: p.u.id } })).not.toBeNull();

    const dry = await ops(["--env", "test", "restore", "replay"], LOCKED);
    expect(dry.code).toBe(0);
    expect(dry.text).toContain("mode=DRY-RUN");
    const token = tokenIn(dry.text);
    expect(token).toMatch(/^RESTORE-[0-9A-F]{10}$/);
    expect(await db.user.findUnique({ where: { id: p.u.id } })).not.toBeNull(); // dry run changes nothing
    expect((await ops(["--env", "test", "restore", "replay", "--execute", "--confirm", "RESTORE-0000000000"], LOCKED)).code).toBe(3);

    const run = await ops(["--env", "test", "restore", "replay", "--execute", "--confirm", token], LOCKED);
    expect(run.code).toBe(0);
    expect(run.text).toContain("CLEAN: restore check = 0.");
    expect(run.text).toContain("OPS_DONE exit=0");
    expect(await db.user.findUnique({ where: { id: p.u.id } })).toBeNull();
    expect(await db.user.findUnique({ where: { id: q.u.id } })).toBeNull(); // removed even without a wallet
    expect(await db.session.count({ where: { userId: p.u.id } })).toBe(0);
    expect(await db.cardMedia.findUnique({ where: { id: mediaId } })).toBeNull();
    expect(await db.card.findUniqueOrThrow({ where: { slug } })).toMatchObject({ status: "REMOVED", message: "" });
    expect((await db.creditAccount.findUniqueOrThrow({ where: { id: p.acc!.id } })).closedAt).not.toBeNull();
    expect(await db.accountDeletion.findFirstOrThrow({ where: { accountId: p.acc!.id } })).toMatchObject({ status: "COMPLETED", reference });
    expect(await db.auditLog.count({ where: { action: "ops.restore_replayed", meta: { path: ["operator"], equals: "ops-vitest" } } })).toBeGreaterThanOrEqual(1);

    const after = await ops(["--env", "test", "restore", "check"], LOCKED);
    expect(after.code).toBe(0);
    expect(after.json<Check>()).toMatchObject({ restoreLock: "on", userRowsPresent: 0, needsReplay: 0, registeredButMissingFromRegistry: 0 });
    expect(after.text).toContain("CLEAN: every recorded deletion is applied");
    const again = await ops(["--env", "test", "restore", "replay"], LOCKED);
    expect(again.code).toBe(0);
    expect(again.text).toContain("Nothing to replay");
  });

  it("fails safe: an unreadable or tampered registry, no registry, or a registry missing registered deletions changes nothing", async () => {
    const p = await person();
    const reference = ref();
    const corrupt = join(dir, "corrupt.jsonl");
    writeFileSync(corrupt, `${readFileSync(regFile, "utf8")}{not json\n`);
    const tampered = join(dir, "tampered.jsonl");
    await fileDeletionRegistry(tampered).record({ userId: p.u.id, accountId: p.acc!.id, reference, stage: "COMPLETED", at: T0.toISOString() });
    writeFileSync(tampered, readFileSync(tampered, "utf8").replace(reference, ref())); // integrity hash no longer matches
    for (const file of [corrupt, tampered]) {
      process.env.MAWICA_DELETION_REGISTRY_PATH = file;
      const check = await ops(["--env", "test", "restore", "check"], LOCKED);
      expect(check.code).toBe(4);
      expect(check.err).toMatch(/BLOCKED: Deletion registry unavailable: (unreadable entry|integrity check failed); nothing was changed, keep the restore lock on/);
      const run = await ops(["--env", "test", "restore", "replay", "--execute", "--confirm", "RESTORE-0000000000"], LOCKED);
      expect(run.code).toBe(4);
      expect(run.all).toContain("OPS_DONE exit=4");
      expect(await db.user.findUnique({ where: { id: p.u.id } })).not.toBeNull();
    }

    // No registry configured (staging/production without the blob URL): refused, nothing changed.
    delete process.env.MAWICA_DELETION_REGISTRY_PATH;
    const prevDeploy = process.env.MAWICA_DEPLOY_ENV;
    process.env.MAWICA_DEPLOY_ENV = "staging";
    try {
      const r = await ops(["--env", "test", "restore", "replay"], LOCKED);
      expect(r.code).toBe(4);
      expect(r.err).toContain("no deletion registry is configured");
    } finally { if (prevDeploy === undefined) delete process.env.MAWICA_DEPLOY_ENV; else process.env.MAWICA_DEPLOY_ENV = prevDeploy; }

    // The wrong (or an incomplete) registry: the database holds registered deletions the registry does not → blocked, never "clean".
    process.env.MAWICA_DELETION_REGISTRY_PATH = join(dir, "empty.jsonl");
    const check = await ops(["--env", "test", "restore", "check"], LOCKED);
    expect(check.code).toBe(4);
    expect(check.json<Check>().registeredButMissingFromRegistry).toBeGreaterThan(0);
    expect(check.text).toContain("missing from the registry");
    const dry = await ops(["--env", "test", "restore", "replay"], LOCKED);
    expect(dry.code).toBe(4);
    expect(dry.text).toContain("BLOCKED");
    expect(tokenIn(dry.text)).toBe("");
    expect(await db.user.findUnique({ where: { id: p.u.id } })).not.toBeNull();
  });
});

describe("production wiring for the restore lock (app.json, prod.sh, ops_override.py)", () => {
  const app = JSON.parse(readFileSync("infra/production/app.json", "utf8"));
  const sh = readFileSync("infra/production/prod.sh", "utf8");
  it("the web app gets MAWICA_RESTORE_LOCK=1 only from restoreLock=1; prod.sh carries the live value forward and never clears it by omission", () => {
    expect(app.parameters.restoreLock).toMatchObject({ defaultValue: "0", allowedValues: ["0", "1"] });
    expect(JSON.stringify(app.resources)).toContain("if(equals(parameters('restoreLock'), '1'), createArray(createObject('name', 'MAWICA_RESTORE_LOCK', 'value', '1')), createArray())");
    expect(sh).toContain("l: properties.template.containers[0].env[?name=='MAWICA_RESTORE_LOCK'].value | [0]");
    expect(sh).toContain(`rlock="\${RESTORE_LOCK:-$(printf '%s' "$live"`);
    expect(sh).toContain('echo "STOP: could not read the live app; set RESTORE_LOCK=0 or RESTORE_LOCK=1 explicitly"');
    expect(sh).toContain('restoreLock="$rlock"');
    expect(sh).toContain('python3 -I "$HERE/ops_override.py" "$b64" "$img" "${RESTORE_LOCK:-0}" "${RESTORE_DB_SECRET:-}"');
  });

  it("prod.sh web (az stand-in): the live lock is carried forward, only RESTORE_LOCK=0 clears it, an unreadable live app stops", () => {
    const web = (app: Record<string, unknown> | undefined, extra: Record<string, string> = {}) => {
      const d = mkdtempSync(join(tmpdir(), "ol30-web-"));
      const state = join(d, "state.json");
      writeFileSync(state, JSON.stringify({ secrets: ["database-url", "better-auth-secret", "welcome-pepper", "rate-limit-salt", "resend-api-key", "pg-app-password", "pg-migrate-password", "database-app-url", "database-migrate-url"], grant_delay: -5, ...(app ? { app } : {}) }));
      const r = spawnSync("bash", [resolve("infra/production/prod.sh"), "web", "ce9f4ca7c0bd"], { encoding: "utf8", env: { ...process.env, PATH: `${resolve("tests/fixtures/prod-az-stub")}:${process.env.PATH}`, HOME: d, STUB_STATE: state, AZURE_CONFIG_DIR: join(d, "az"), PROD_SUBSCRIPTION: "11111111-2222-3333-4444-555555555555", OWNER_CIDR: "20.53.1.7/32", APPROVED: "yes", EMAIL_FROM_AUTH: "no-reply@mail.mawica.com", ...extra } });
      return { status: r.status, out: `${r.stdout}${r.stderr}`, app: (JSON.parse(readFileSync(state, "utf8")) as { app?: { lock?: string } }).app };
    };
    const live = { rules: 1, cidrs: [{ name: "owner", cidr: "20.53.1.7/32" }], from: "no-reply@mail.mawica.com", revision: 3 };
    expect(web(undefined)).toMatchObject({ status: 0, app: { lock: "0" } }); // first deployment: no live app, lock off
    const kept = web({ ...live, lock: "1" });
    expect(kept).toMatchObject({ status: 0, app: { lock: "1" } }); // an unrelated run keeps the lock
    expect(kept.out).toContain("restore lock ON");
    expect(web({ ...live, lock: "1" }, { RESTORE_LOCK: "0" })).toMatchObject({ status: 0, app: { lock: "0" } });
    expect(web({ ...live, lock: "0" }, { RESTORE_LOCK: "1" })).toMatchObject({ status: 0, app: { lock: "1" } });
    expect(web({ ...live, lock: "1" }, { RESTORE_LOCK: "yes" }).status).toBe(1);
  });

  it("ops_override.py: RESTORE_LOCK=1 adds the lock to one execution; the restored database secret is refused without the lock", () => {
    const job = JSON.stringify({ name: "ops", image: `acrx.azurecr.io/mawica/jobs@sha256:${"a".repeat(64)}`, command: ["node_modules/.bin/tsx", "--conditions=react-server", "scripts/ops.mts"], env: [{ name: "MAWICA_DEPLOY_ENV", value: "production" }, { name: "DATABASE_URL", secretRef: "database-app-url" }] });
    const run = (...a: string[]) => spawnSync("python3", ["-I", "infra/production/ops_override.py", "@b64:abc", ...a], { input: job, encoding: "utf8" });
    const envOf = (r: ReturnType<typeof run>) => JSON.parse(r.stdout).containers[0].env as { name: string; value?: string; secretRef?: string }[];
    expect(envOf(run()).find((e) => e.name === "MAWICA_RESTORE_LOCK")).toBeUndefined();
    expect(envOf(run("", "0", "")).find((e) => e.name === "MAWICA_RESTORE_LOCK")).toBeUndefined();
    const locked = envOf(run("", "1", "database-restore-url"));
    expect(locked).toContainEqual({ name: "MAWICA_RESTORE_LOCK", value: "1" });
    expect(locked).toContainEqual({ name: "DATABASE_URL", secretRef: "database-restore-url" });
    expect(locked.filter((e) => e.name === "DATABASE_URL")).toHaveLength(1);
    expect(run("", "0", "database-restore-url").status).toBe(1); // a restored database only with the lock
    expect(run("", "1", "database-app-url-x").status).toBe(1); // only the documented secret name
    expect(run("", "yes").status).toBe(1);
  });
});
