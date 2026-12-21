// HoloWish storage maintenance (HW4-B2). Command-line only: there is no HTTP endpoint that can trigger it.
//   npx tsx --conditions=react-server scripts/holowish-maintenance.mts purge-expired     delete unattached HoloWish media past expiresAt (tombstones are written)
//   npx tsx --conditions=react-server scripts/holowish-maintenance.mts sweep             delete blobs for due tombstones (two passes each), retry failures
//   npx tsx --conditions=react-server scripts/holowish-maintenance.mts reconcile         delete blobs of media rows that no longer exist (6 h grace)
//   npx tsx --conditions=react-server scripts/holowish-maintenance.mts purge-tombstones  remove completed tombstones older than 90 days
//   npx tsx --conditions=react-server scripts/holowish-maintenance.mts routine           purge-expired, then sweep, then purge-tombstones (scheduled job)
// Refuses NODE_ENV=production without --allow-production (no production HoloWish storage exists in HW4-B2). Logs counts only.
try { process.loadEnvFile(".env.local"); } catch { /* real environment */ }
process.env.MAWICA_PROCESS_KIND ??= "worker";
const args = process.argv.slice(2);
const mode = args[0];
const MODES = ["purge-expired", "sweep", "reconcile", "purge-tombstones", "routine"];
if (!mode || !MODES.includes(mode)) { console.error(`usage: holowish-maintenance.mts ${MODES.join("|")} [--allow-production]`); process.exit(2); }
if (process.env.NODE_ENV === "production" && !args.includes("--allow-production")) { console.error("Refusing to run with NODE_ENV=production without --allow-production."); process.exit(2); }

const { purgeExpiredHoloMedia, sweepHoloTombstones, reconcileOrphanBlobs, purgeCompletedTombstones } = await import("../src/modules/holowish/cleanup");
const { configuredHoloStore } = await import("../src/modules/holowish/store-config");
const { db } = await import("../src/lib/db");

try {
  if (mode === "routine") {
    const store = configuredHoloStore();
    if (!store) { console.error("No HoloWish store is configured for this environment."); process.exitCode = 2; }
    else {
      const expired = await purgeExpiredHoloMedia();
      const sweep = await sweepHoloTombstones(store);
      const tombstonesPurged = await purgeCompletedTombstones();
      console.log(JSON.stringify({ mode, expired, ...sweep, tombstonesPurged }));
      if (sweep.failed) process.exitCode = 1;
    }
  } else if (mode === "purge-expired") console.log(JSON.stringify({ mode, deleted: await purgeExpiredHoloMedia() }));
  else if (mode === "purge-tombstones") console.log(JSON.stringify({ mode, deleted: await purgeCompletedTombstones() }));
  else {
    const store = configuredHoloStore();
    if (!store) { console.error("No HoloWish store is configured for this environment."); process.exitCode = 2; }
    else if (mode === "sweep") console.log(JSON.stringify({ mode, ...(await sweepHoloTombstones(store)) }));
    else console.log(JSON.stringify({ mode, ...(await reconcileOrphanBlobs(store)) }));
  }
} catch {
  console.error(JSON.stringify({ mode, error: "failed" })); // generic: no identifiers or storage details
  process.exitCode = 1;
} finally {
  await db.$disconnect();
}
