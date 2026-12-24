// HW4-B2: the HoloWish migration applied on top of a database that already holds photo cards (built from the migrations that precede it).
// Uses the disposable migration shadow database (SHADOW_DATABASE_URL, which Prisma itself wipes on every diff); skipped without one.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";

const HOLO = "20261221090000_holowish_media";
const url = process.env.SHADOW_DATABASE_URL;
const safe = !!url && /\/mawica_test[a-z0-9_]*_shadow(\?|$)/.test(url); // never anything but a local shadow test database
const dir = path.join(process.cwd(), "prisma", "migrations");

describe.skipIf(!safe)("HoloWish migrations (HW4-B2 + HW4-B3) compatibility with existing photo cards", () => {
  const client = new pg.Client({ connectionString: url?.replace(/\?.*$/, "") });
  const q = async <T = Record<string, unknown>>(sql: string) => (await client.query(sql)).rows as T[];
  const one = async (sql: string) => Object.values((await q(sql))[0] ?? {})[0];

  beforeAll(async () => {
    await client.connect();
    await client.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    const before = readdirSync(dir).filter((d) => /^\d{14}_/.test(d) && d < HOLO).sort();
    for (const d of before) await client.query(readFileSync(path.join(dir, d, "migration.sql"), "utf8"));
    await client.query(`
      INSERT INTO "user"(id,name,email,"emailVerified","updatedAt") VALUES ('aaaaaaaa-0000-4000-8000-000000000001','','compat@example.test',true,now());
      INSERT INTO "Card"(id,slug,"templateKey","recipientName","senderName",message,"ownerId") VALUES ('bbbbbbbb-0000-4000-8000-000000000001','compatcard23','birthday','R','S','M','aaaaaaaa-0000-4000-8000-000000000001');
      INSERT INTO "CardMedia"(id,"ownerId","contentType",width,height,"byteSize",sha256,"cardId","attachedAt") VALUES
        ('cccccccc-0000-4000-8000-000000000001','aaaaaaaa-0000-4000-8000-000000000001','image/webp',1080,1350,200000,repeat('a',64),'bbbbbbbb-0000-4000-8000-000000000001',now()),
        ('cccccccc-0000-4000-8000-000000000002','aaaaaaaa-0000-4000-8000-000000000001','image/webp',640,640,50000,repeat('b',64),NULL,NULL);
      INSERT INTO "CardMediaBlob"("mediaId",data) VALUES ('cccccccc-0000-4000-8000-000000000001','\\x52494646'::bytea),('cccccccc-0000-4000-8000-000000000002','\\x52494646'::bytea);`);
    // Every HoloWish migration (HW4-B2 media, HW4-B3 worker) in order, on top of the photo data.
    for (const d of readdirSync(dir).filter((d) => /^\d{14}_/.test(d) && d >= HOLO).sort()) await client.query(readFileSync(path.join(dir, d, "migration.sql"), "utf8"));
  }, 120_000);
  afterAll(async () => {
    await client.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;").catch(() => {});
    await client.end();
  });

  it("keeps every existing photo row, blob and attachment unchanged, as IMAGE with no HoloWish data", async () => {
    expect(Number(await one(`SELECT count(*) FROM "CardMedia"`))).toBe(2);
    expect(await one(`SELECT string_agg(DISTINCT kind::text, ',') FROM "CardMedia"`)).toBe("IMAGE");
    expect(await one(`SELECT bool_and("holoStatus" IS NULL AND "uploadGeneration" IS NULL AND "consentVersion" IS NULL AND "declaredByteSize" IS NULL) FROM "CardMedia"`)).toBe(true);
    expect(Number(await one(`SELECT count(*) FROM "CardMedia" WHERE "cardId"='bbbbbbbb-0000-4000-8000-000000000001' AND width=1080 AND height=1350 AND "byteSize"=200000 AND sha256=repeat('a',64)`))).toBe(1);
    expect(Number(await one(`SELECT count(*) FROM "CardMediaBlob"`))).toBe(2);
  });

  it("existing photo operations still work and photo deletions write no tombstones", async () => {
    await q(`UPDATE "CardMedia" SET "attachedAt" = now() WHERE id='cccccccc-0000-4000-8000-000000000001'`);
    await q(`DELETE FROM "CardMedia" WHERE id='cccccccc-0000-4000-8000-000000000002'`);
    expect(Number(await one(`SELECT count(*) FROM "HoloMediaTombstone"`))).toBe(0);
  });

  it("photo rules are unchanged after the migration (old CHECKs replaced by an equivalent IMAGE-only CHECK)", async () => {
    const ins = (ct: string, w: number, size: number) => client.query(`INSERT INTO "CardMedia"(id,"ownerId","contentType",width,height,"byteSize",sha256) VALUES (gen_random_uuid(),'aaaaaaaa-0000-4000-8000-000000000001','${ct}',${w},${w},${size},repeat('c',64))`).then(() => "OK", (e: { code?: string }) => e.code);
    expect(await ins("image/webp", 100, 1000)).toBe("OK");
    expect(await ins("image/png", 100, 1000)).toBe("23514");
    expect(await ins("image/webp", 8, 1000)).toBe("23514");
    expect(await ins("image/webp", 100, 10_000_000)).toBe("23514");
    expect(await one(`SELECT string_agg(conname, ',' ORDER BY conname) FROM pg_constraint WHERE conrelid='"CardMedia"'::regclass AND contype='c'`)).toBe("CardMedia_holo_shape_check,CardMedia_image_shape_check,CardMedia_sha_check");
  });
});
