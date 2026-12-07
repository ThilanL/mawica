/**
 * B12 operator CLI guards (pure; no database, no server-only import, so they run BEFORE anything connects).
 *
 * The operator names the environment explicitly (--env production|staging|test) and it must equal MAWICA_DEPLOY_ENV of the process
 * (production: set on the caj-mawica-prd-ops job). The database URL must then belong to that environment: production and staging only
 * their own Azure PostgreSQL server (psql-mawica-prd-* / psql-mawica-stg-*), test only the isolated local cluster (db-guard.ts).
 */
import { assertMawicaDatabaseUrl } from "@/lib/db-guard";

export const OPS_ENVS = ["production", "staging", "test"] as const;
export type OpsEnv = (typeof OPS_ENVS)[number];
export class OpsRefusal extends Error {
  constructor(message: string, public readonly exitCode = 2) { super(message); }
}

const HOSTS: Record<Exclude<OpsEnv, "test">, RegExp> = {
  production: /^psql-mawica-prd-[a-z0-9]{1,13}\.postgres\.database\.azure\.com$/,
  staging: /^psql-mawica-stg-[a-z0-9]{1,13}\.postgres\.database\.azure\.com$/,
};
const LOCAL = ["localhost", "127.0.0.1", "::1", "[::1]"];

export function assertOpsEnvironment(requested: string | undefined, env: Record<string, string | undefined>): OpsEnv {
  if (!requested || !(OPS_ENVS as readonly string[]).includes(requested)) throw new OpsRefusal("Refusing: --env production|staging|test is required");
  const e = requested as OpsEnv;
  const deploy = env.MAWICA_DEPLOY_ENV?.trim();
  if (deploy !== e) throw new OpsRefusal(`Refusing: --env ${e} does not match this process (MAWICA_DEPLOY_ENV=${deploy ? deploy.replace(/[^\w-]/g, "").slice(0, 20) : "unset"})`);
  const raw = env.DATABASE_URL;
  if (!raw) throw new OpsRefusal("Refusing: DATABASE_URL is not set");
  try { assertMawicaDatabaseUrl(raw, env.NODE_ENV); } catch (err) { throw new OpsRefusal(`Refusing: ${(err as Error).message}`); }
  const host = new URL(raw).hostname;
  if (e === "test") {
    if (!LOCAL.includes(host)) throw new OpsRefusal("Refusing: --env test needs the local Mawica cluster");
  } else {
    if (env.NODE_ENV !== "production") throw new OpsRefusal(`Refusing: --env ${e} needs NODE_ENV=production`);
    if (!HOSTS[e].test(host)) throw new OpsRefusal(`Refusing: the database is not the ${e} server`);
  }
  return e;
}

/** Operator reference recorded in audit entries: an opaque staff handle (e.g. "owner", "ops-tl"), never an email. */
export function operatorId(raw: string | undefined): string {
  const v = raw?.trim() ?? "";
  if (!/^[A-Za-z0-9._-]{2,40}$/.test(v)) throw new OpsRefusal("Refusing: --operator <handle> (or MAWICA_OPERATOR) is required: 2-40 letters, digits, . _ - (never an email)");
  return v;
}

/** Masks an email for display: t***@gmail.com. */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf("@");
  if (at < 1) return "***";
  return `${email[0]}***@${email.slice(at + 1)}`;
}

/** Last line of defence for anything printed: no email address, no IPv4 address. */
export function redact(line: string): string {
  return line.replace(/[^\s@<>"',;:()]+@[^\s@<>"',;:()]+\.[A-Za-z]{2,}/g, (m) => (/^[^*]\*\*\*@/.test(m) ? m : "<email>")).replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, "<ip>");
}
