import "server-only";
import { createHash } from "node:crypto";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

/**
 * Independent deletion registry (Stripe Phase 3G, backup-restoration protection). A record of every confirmed and completed account
 * deletion kept OUTSIDE the application database, so restoring a database snapshot taken before a deletion cannot silently bring the
 * account back: after any restore the registry is replayed (reapplyDeletionsFromRegistry) while customer access is locked.
 *
 * Entries hold opaque ids and the account-independent reference only (no email, no names). Append-only: an entry is never changed.
 *
 * Implementations:
 *  - fileDeletionRegistry: local development and tests (append-only JSON lines, per-line integrity hash).
 *  - PRODUCTION: an Azure Blob append blob in a SEPARATE storage account with a time-based immutability (WORM) policy, private
 *    networking, managed-identity write-only access for the app and read access for the restore job, and its own backup / geo
 *    redundancy. NOT built here (no Azure changes in Phase 3G): a production release blocker. Without a configured registry,
 *    deletions stop before data removal and escalate (they never complete silently).
 */
export type RegistryEntry = { userId: string; accountId: string; reference: string; stage: "CONFIRMED" | "COMPLETED"; at: string };
export interface DeletionRegistry {
  record(e: RegistryEntry): Promise<void>;
  /** Latest entry per user. Throws RegistryUnavailableError when the registry cannot be read or fails its integrity check. */
  entries(): Promise<RegistryEntry[]>;
}
export class RegistryUnavailableError extends Error { constructor(why: string) { super(`Deletion registry unavailable: ${why}`); } }

const lineHash = (e: RegistryEntry) => createHash("sha256").update(`${e.userId}|${e.accountId}|${e.reference}|${e.stage}|${e.at}`).digest("hex");

export function fileDeletionRegistry(file: string): DeletionRegistry {
  return {
    async record(e) {
      try {
        await mkdir(path.dirname(file), { recursive: true });
        await appendFile(file, `${JSON.stringify({ ...e, h: lineHash(e) })}\n`, { encoding: "utf8", mode: 0o600 }); // O_APPEND: whole-line writes
      } catch (err) { throw new RegistryUnavailableError((err as Error).message.slice(0, 80)); }
    },
    async entries() {
      let raw: string;
      try { raw = await readFile(file, "utf8"); } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw new RegistryUnavailableError((err as Error).message.slice(0, 80));
      }
      const latest = new Map<string, RegistryEntry>();
      for (const line of raw.split("\n").filter(Boolean)) {
        let e: RegistryEntry & { h?: string };
        try { e = JSON.parse(line); } catch { throw new RegistryUnavailableError("unreadable entry"); }
        const { h, ...entry } = e;
        if (h !== lineHash(entry)) throw new RegistryUnavailableError("integrity check failed");
        const prev = latest.get(entry.userId);
        if (!prev || prev.stage !== "COMPLETED") latest.set(entry.userId, entry);
      }
      return [...latest.values()];
    },
  };
}

/**
 * The configured registry. MAWICA_DELETION_REGISTRY_PATH names a local file (development / tests). Outside production a temp-dir file
 * is used by default. In production nothing is configured yet (Azure WORM registry not built): returns null, and deletions refuse to
 * pass the restriction step.
 */
export function configuredDeletionRegistry(): DeletionRegistry | null {
  const p = process.env.MAWICA_DELETION_REGISTRY_PATH;
  if (p) return fileDeletionRegistry(p);
  const deploy = process.env.MAWICA_DEPLOY_ENV?.trim();
  if (deploy && deploy !== "local") return null; // staging/production: never the test-only temp-file registry, even with MAWICA_ENV=local
  if (process.env.NODE_ENV === "production" && process.env.MAWICA_ENV !== "local") return null;
  return fileDeletionRegistry(path.join(tmpdir(), "mawica-deletion-registry.jsonl"));
}
