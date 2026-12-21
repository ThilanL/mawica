import "server-only";
import { createReadStream, createWriteStream } from "node:fs";
import { link, mkdir, readdir, readFile, rm, stat, unlink, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { HoloStorageError } from "./errors";
import { HOLO_AREAS, HOLO_KEY_RE, HOLO_PREFIX_RE, type HoloArea } from "./paths";
import { byteCap } from "./stream-cap";
import type { CommitResult, HoloStore, ObjectHead, StoredObject } from "./store";

/**
 * Local filesystem store: DEVELOPMENT AND TESTS ONLY (configuredHoloStore refuses it outside the local environment).
 *
 * Layout under `root`: <area>/<key> for committed objects (+ <key>.meta.json), and .blocks/<area>/<key>/<hex(blockId)> for staged blocks.
 * Create-only semantics use link(2), which fails with EEXIST when the target exists: a committed object is never overwritten. Commit
 * streams the blocks into a temporary file, so memory stays bounded whatever the object size.
 */
export function filesystemHoloStore(root: string): HoloStore {
  const base = path.resolve(root);
  const areaDir = (area: HoloArea) => {
    if (!HOLO_AREAS.includes(area)) throw new HoloStorageError("area");
    return path.join(base, area);
  };
  const objectPath = (area: HoloArea, key: string) => {
    if (!HOLO_KEY_RE.test(key)) throw new HoloStorageError("key");
    return path.join(areaDir(area), key);
  };
  const blocksDir = (area: HoloArea, key: string) => {
    if (!HOLO_KEY_RE.test(key)) throw new HoloStorageError("key");
    return path.join(base, ".blocks", area, key);
  };
  const blockFile = (area: HoloArea, key: string, blockId: string) => {
    if (!/^[A-Za-z0-9+/=]{4,88}$/.test(blockId)) throw new HoloStorageError("block id");
    return path.join(blocksDir(area, key), Buffer.from(blockId, "utf8").toString("hex"));
  };

  async function createOnly(target: string, write: (tmp: string) => Promise<void>, metadata: Record<string, string>, contentType: string): Promise<CommitResult> {
    await mkdir(path.dirname(target), { recursive: true });
    const tmp = path.join(path.dirname(target), `.tmp-${randomUUID()}`);
    try {
      await write(tmp);
      await writeFile(`${tmp}.meta.json`, JSON.stringify({ contentType, metadata }), { mode: 0o600 });
      try {
        await link(tmp, target);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "EEXIST") return "exists";
        throw e;
      }
      await rm(`${target}.meta.json`, { force: true });
      await link(`${tmp}.meta.json`, `${target}.meta.json`);
      return "created";
    } finally {
      await unlink(tmp).catch(() => {});
      await unlink(`${tmp}.meta.json`).catch(() => {});
    }
  }

  const wrap = async <T>(op: string, fn: () => Promise<T>): Promise<T> => {
    try { return await fn(); } catch (e) { if (e instanceof HoloStorageError) throw e; throw new HoloStorageError(op); }
  };

  return {
    kind: "filesystem",
    putBlock: (area, key, blockId, data) => wrap("put block", async () => {
      const f = blockFile(area, key, blockId);
      await mkdir(path.dirname(f), { recursive: true });
      await writeFile(f, data, { mode: 0o600 });
    }),
    commitBlocks: (area, key, blockIds, o) => wrap("commit", async () => {
      const target = objectPath(area, key);
      const files = blockIds.map((b) => blockFile(area, key, b));
      if (await stat(target).then(() => true, () => false)) return "exists" as const; // precondition first, as Azure answers 412
      for (const f of files) await stat(f).catch(() => { throw new HoloStorageError("commit", 400); }); // a missing block is refused, as Azure does
      const r = await createOnly(target, async (tmp) => {
        const out = createWriteStream(tmp, { mode: 0o600 });
        for (const f of files) await pipeline(createReadStream(f), out, { end: false });
        await new Promise<void>((res, rej) => out.end((err?: Error | null) => (err ? rej(err) : res())));
      }, o.metadata, o.contentType);
      if (r === "created") await rm(blocksDir(area, key), { recursive: true, force: true }); // committed: staged blocks are discarded
      return r;
    }),
    putObject: (area, key, data, o) => wrap("put", async () => createOnly(objectPath(area, key), (tmp) => writeFile(tmp, data, { mode: 0o600 }), o.metadata, o.contentType)),
    head: (area, key) => wrap("head", async (): Promise<ObjectHead | null> => {
      const p = objectPath(area, key);
      try {
        const s = await stat(p);
        const meta = JSON.parse(await readFile(`${p}.meta.json`, "utf8")) as { metadata?: Record<string, string> };
        return { size: s.size, metadata: meta.metadata ?? {} };
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw e;
      }
    }),
    download: (area, key, destPath, o) => wrap("download", async (): Promise<ObjectHead> => {
      const p = objectPath(area, key);
      let s;
      try { s = await stat(p); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") throw new HoloStorageError("download", 404); throw e; }
      if (s.size > o.maxBytes) throw new HoloStorageError("download", 413);
      const meta = JSON.parse(await readFile(`${p}.meta.json`, "utf8")) as { metadata?: Record<string, string> };
      await pipeline(createReadStream(p), byteCap(o.maxBytes), createWriteStream(destPath, { mode: 0o600, flags: "wx" }));
      return { size: s.size, metadata: meta.metadata ?? {} };
    }),
    readRange: (area, key, range, o) => wrap("read", async (): Promise<ReadableStream<Uint8Array> | null> => {
      if (area !== "published") throw new HoloStorageError("area");
      const p = objectPath(area, key);
      let s;
      try { s = await stat(p); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return null; throw e; }
      if (s.size !== o.expectedSize) throw new HoloStorageError("read", 409);
      if (!Number.isInteger(range.start) || !Number.isInteger(range.end) || range.start < 0 || range.end < range.start || range.end >= s.size) throw new HoloStorageError("read", 416);
      const stream = createReadStream(p, { start: range.start, end: range.end, highWaterMark: 64 * 1024, signal: o.signal });
      return Readable.toWeb(stream) as unknown as ReadableStream<Uint8Array>;
    }),
    list: (area, prefix) => wrap("list", async (): Promise<StoredObject[]> => {
      if (prefix !== "" && !HOLO_PREFIX_RE.test(prefix)) throw new HoloStorageError("prefix");
      const dir = areaDir(area);
      const out: StoredObject[] = [];
      async function walk(d: string, rel: string) {
        let entries;
        try { entries = await readdir(d, { withFileTypes: true }); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return; throw e; }
        for (const ent of entries) {
          const r = rel ? `${rel}/${ent.name}` : ent.name;
          if (ent.isDirectory()) await walk(path.join(d, ent.name), r);
          else if (!ent.name.endsWith(".meta.json") && HOLO_KEY_RE.test(r) && r.startsWith(prefix)) {
            const s = await stat(path.join(d, ent.name));
            out.push({ key: r, size: s.size, lastModified: s.mtime });
          }
        }
      }
      await walk(prefix ? path.join(dir, prefix) : dir, prefix ? prefix.slice(0, -1) : "");
      return out.sort((a, b) => a.key.localeCompare(b.key));
    }),
    deletePrefix: (area, prefix) => wrap("delete", async () => {
      if (!HOLO_PREFIX_RE.test(prefix)) throw new HoloStorageError("prefix");
      const existing = await countObjects(area, prefix);
      await rm(path.join(areaDir(area), prefix), { recursive: true, force: true });
      await rm(path.join(base, ".blocks", area, prefix), { recursive: true, force: true });
      return existing;
    }),
  };

  async function countObjects(area: HoloArea, prefix: string): Promise<number> {
    let n = 0;
    async function walk(d: string) {
      let entries;
      try { entries = await readdir(d, { withFileTypes: true }); } catch { return; }
      for (const ent of entries) {
        if (ent.isDirectory()) await walk(path.join(d, ent.name));
        else if (!ent.name.endsWith(".meta.json") && !ent.name.startsWith(".tmp-")) n++;
      }
    }
    await walk(path.join(areaDir(area), prefix));
    return n;
  }
}
