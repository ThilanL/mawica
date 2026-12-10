/**
 * Mawica operator CLI (B12): account lookup and deletion, moderation, retention. Dry run unless `--execute --confirm <token>`.
 *   Production: runs inside the caj-mawica-prd-ops Container Apps job (jobs image), started by the owner with
 *     PROD_SUBSCRIPTION=<id> infra/production/prod.sh ops <tag> -- reports list
 *   Local (test database only):  MAWICA_DEPLOY_ENV=test npm run ops -- --env test reports list
 * Full guide: docs/launch/operator-runbook.md. Guards (src/modules/ops/guard.ts) run before anything connects to the database.
 */
import { assertOpsEnvironment, OpsRefusal } from "../src/modules/ops/guard";

const argv = process.argv.slice(2);
// Local runs read .env.local (never in the jobs image, which has no such file and whose settings come from the job).
if (process.env.MAWICA_DEPLOY_ENV === "test") { try { process.loadEnvFile(".env.local"); } catch { /* exported environment */ } }
// P2D connection budget: the operator's pool ceiling (2) and session limits (src/lib/db-pool.ts). Set before the database module loads.
process.env.MAWICA_PROCESS_KIND ??= "ops";
// Fail before importing anything that reads the environment or opens a database pool (src/lib/env.ts, src/lib/db.ts).
const { decodeArgv, parseArgs, runOps } = await import("../src/modules/ops/cli");
let code: number;
try {
  const { words, flags } = parseArgs(decodeArgv(argv));
  if (!(flags.help || words.length === 0 || words[0] === "help")) assertOpsEnvironment(typeof flags.env === "string" ? flags.env : undefined, process.env);
  code = await runOps(argv, process.env, { out: (l) => console.log(l), err: (l) => console.error(l) });
} catch (e) {
  console.error(e instanceof OpsRefusal ? e.message : "ERROR: unexpected");
  console.log(`OPS_DONE exit=${e instanceof OpsRefusal ? e.exitCode : 1}`);
  code = e instanceof OpsRefusal ? e.exitCode : 1;
}
try { const { db } = await import("../src/lib/db"); await db.$disconnect(); } catch { /* never connected */ }
process.exit(code);
