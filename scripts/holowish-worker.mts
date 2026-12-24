// HoloWish isolated processing worker (HW4-B3, render stage HW4-B4: set MAWICA_HOLOWISH_MODELS to the absolute pinned-model directory). A separate process and container image; never part of the Next.js web app.
//   npx tsx --conditions=react-server scripts/holowish-worker.mts once     claim and process at most one job, then exit
//   npx tsx --conditions=react-server scripts/holowish-worker.mts drain    process until nothing is due, then exit (Container Apps Job)
//   npx tsx --conditions=react-server scripts/holowish-worker.mts loop     keep polling; SIGINT/SIGTERM stop claiming, the in-flight job finishes
//   npx tsx --conditions=react-server scripts/holowish-worker.mts selftest media sandbox self-test on synthetic media (no database, no storage)
// Options: --max-jobs N  --idle-ms N
// Runs only while MAWICA_HOLOWISH_PROCESSING=on (the same fail-closed gate as the web app: an unknown or missing MAWICA_DEPLOY_ENV in a
// production build counts as production). In production it also needs the open private pilot and claims that one account's jobs only
// (src/modules/holowish/pilot-config.ts). It needs a configured store. Logs outcome codes and timings only.
try { process.loadEnvFile(".env.local"); } catch { /* real environment */ }
process.env.MAWICA_PROCESS_KIND ??= "worker";
const args = process.argv.slice(2);
const mode = args[0] ?? "once";
const opt = (name: string) => { const i = args.indexOf(`--${name}`); return i >= 0 ? Number(args[i + 1]) : undefined; };
if (!["once", "drain", "loop", "selftest"].includes(mode)) { console.error("usage: holowish-worker.mts once|drain|loop|selftest [--max-jobs n] [--idle-ms n]"); process.exit(2); }
if (mode === "selftest") {
  const { configuredTools } = await import("../src/modules/holowish/worker/tools");
  const { mediaSelfTest } = await import("../src/modules/holowish/worker/selftest");
  const r = await mediaSelfTest(configuredTools(), { modelsDir: process.env.MAWICA_HOLOWISH_MODELS });
  console.log(JSON.stringify({ selftest: r }));
  process.exit(r.ok ? 0 : 1);
}

const { holowishProcessingOpen } = await import("../src/modules/holowish/flags");
const { configuredHoloStore } = await import("../src/modules/holowish/store-config");
const { configuredTools } = await import("../src/modules/holowish/worker/tools");
const { newWorkerId, runWorker } = await import("../src/modules/holowish/worker/worker");
const { db } = await import("../src/lib/db");

if (!holowishProcessingOpen()) { console.error("HoloWish processing is closed in this environment (MAWICA_HOLOWISH_PROCESSING)."); process.exit(2); }
const store = configuredHoloStore();
if (!store) { console.error("No HoloWish store is configured for this environment."); process.exit(2); }
let tools;
try { tools = configuredTools(); } catch (e) { console.error((e as Error).message); process.exit(2); }

const workerId = newWorkerId();
const stop = new AbortController();
for (const s of ["SIGINT", "SIGTERM"] as const) process.on(s, () => stop.abort());
const log = (o: Record<string, unknown>) => console.log(JSON.stringify({ worker: workerId, ...o }));
try {
  const sum = await runWorker(
    { store, tools, workerId, tmpRoot: process.env.MAWICA_HOLOWISH_TMP, modelsDir: process.env.MAWICA_HOLOWISH_MODELS, log },
    { mode: mode === "loop" ? "loop" : "drain", maxJobs: mode === "once" ? 1 : opt("max-jobs"), idleMs: opt("idle-ms"), signal: stop.signal },
  );
  log({ summary: sum });
} catch {
  console.error(JSON.stringify({ worker: workerId, error: "failed" }));
  process.exitCode = 1;
} finally {
  await db.$disconnect();
}
