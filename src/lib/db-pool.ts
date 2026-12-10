/**
 * P2D (WP-J, owner correction of 10 December 2026): the connection budget of the runtime role `mawica_app` (CONNECTION LIMIT 25 on
 * Azure B1ms) is enforced in code, per process kind, not only by deployment parameters. Pure (no server-only import): scripts and
 * tests read it before anything connects.
 *
 *  - Every process declares its kind with MAWICA_PROCESS_KIND (web | job | ops | worker). Unset means "web" (the Next.js server).
 *    The CLIs set their own kind before they import the database module (scripts/billing-job.mts, scripts/ops.mts, ...).
 *  - In a DEPLOYED environment (MAWICA_DEPLOY_ENV staging or production) the pool can never exceed the kind's ceiling. A larger
 *    DATABASE_POOL_MAX (for example the historical web value 5) is clamped down; a smaller one is honoured. Locally the configured
 *    value (default 10, the pg default) applies unchanged, so the test suite's concurrency tests keep their behaviour.
 *  - Every connection carries server-side limits that are never laxer than the role's (statement_timeout 30 s,
 *    idle_in_transaction_session_timeout 60 s, infra/staging/sql/roles.sql): a statement or an abandoned transaction can never hold a
 *    connection longer than these, whatever the application does. idle_in_transaction is above the longest Stripe call made inside a
 *    transaction today (15 s write timeout, D5) so it never cuts a legitimate call; it reclaims a connection whose process hung.
 * Budget and the deployment rules that go with it: docs/launch/commercial/P2D-BILLING-OPERATIONS-DESIGN.md §1.
 */

export const PROCESS_KINDS = ["web", "job", "ops", "worker"] as const;
export type ProcessKind = (typeof PROCESS_KINDS)[number];

/** Per-process pool ceilings in deployed environments (see the budget table in the P2D design). */
export const POOL_CEILING: Readonly<Record<ProcessKind, number>> = Object.freeze({ web: 3, job: 2, ops: 2, worker: 1 });

/** Server-side limits per kind, in milliseconds. Web statements are short; jobs and the operator run the integrity checks. */
export const SESSION_LIMITS: Readonly<Record<ProcessKind, { statementMs: number; idleInTransactionMs: number }>> = Object.freeze({
  web: { statementMs: 15_000, idleInTransactionMs: 45_000 },
  job: { statementMs: 30_000, idleInTransactionMs: 45_000 },
  ops: { statementMs: 30_000, idleInTransactionMs: 45_000 },
  worker: { statementMs: 15_000, idleInTransactionMs: 45_000 },
});

const LOCAL_DEFAULT_POOL = 10;
type Env = Record<string, string | undefined>;

/** The process kind; an unknown value is refused rather than guessed (a typo must not silently get the web pool). */
export function processKind(env: Env = process.env): ProcessKind {
  const raw = env.MAWICA_PROCESS_KIND?.trim();
  if (!raw) return "web";
  if ((PROCESS_KINDS as readonly string[]).includes(raw)) return raw as ProcessKind;
  throw new Error("MAWICA_PROCESS_KIND must be web, job, ops or worker");
}

export function isDeployed(env: Env = process.env): boolean {
  const d = env.MAWICA_DEPLOY_ENV?.trim();
  return d === "staging" || d === "production";
}

/** The pool size for this process: configured (DATABASE_POOL_MAX) or default, clamped to the kind's ceiling when deployed. */
export function poolMaxFor(configured: number | undefined, env: Env = process.env): number {
  const kind = processKind(env);
  if (!isDeployed(env)) return configured ?? LOCAL_DEFAULT_POOL;
  return Math.min(configured ?? POOL_CEILING[kind], POOL_CEILING[kind]);
}

/** libpq `options` for every connection: UTC (see db.ts) plus the kind's server-side statement and idle-in-transaction limits. */
export function sessionOptionsFor(env: Env = process.env): string {
  const l = SESSION_LIMITS[processKind(env)];
  return `-c timezone=UTC -c statement_timeout=${l.statementMs} -c idle_in_transaction_session_timeout=${l.idleInTransactionMs}`;
}
