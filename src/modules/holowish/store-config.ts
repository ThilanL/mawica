import "server-only";
import { tmpdir } from "node:os";
import path from "node:path";
import { holowishEnvironment, type HoloEnv } from "./flags";
import type { HoloStore } from "./store";
import { azureBlobHoloStore } from "./store-azure";
import { filesystemHoloStore } from "./store-fs";

/**
 * The configured HoloWish store, or null (fail closed: callers answer STORAGE_UNAVAILABLE).
 *  - MAWICA_HOLOWISH_STORAGE_ACCOUNT (an account NAME) selects Azure Blob with the managed identity. No key, connection string or SAS is
 *    ever read: there is no configuration for one.
 *  - Otherwise, in the LOCAL environment only, a filesystem store under MAWICA_HOLOWISH_FS_ROOT (default: <tmp>/mawica-holowish).
 *  - Staging or production without an account: null.
 */
export function configuredHoloStore(env: HoloEnv = process.env): HoloStore | null {
  const account = env.MAWICA_HOLOWISH_STORAGE_ACCOUNT?.trim();
  if (account) {
    try { return azureBlobHoloStore({ account }); } catch { return null; }
  }
  if (holowishEnvironment(env) !== "local") return null;
  return filesystemHoloStore(env.MAWICA_HOLOWISH_FS_ROOT?.trim() || path.join(tmpdir(), "mawica-holowish"));
}
