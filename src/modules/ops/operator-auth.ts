/**
 * P2D (WP-R, owner correction of 10 December 2026): who is operating, proven by authenticated evidence, not by a handle the caller
 * types. Every billing financial command (refund request/approve/reject/cancel/submit, payment recovery) needs an AuthenticatedOperator.
 *
 * Evidence accepted (MAWICA_OPERATOR_AUTH):
 *  - "entra-token" (default; implementable now, no infrastructure change): the operator's OWN Microsoft Entra access token, obtained on
 *    the operator's machine by `az account get-access-token` (prod.sh does this) and handed to this execution in MAWICA_OPERATOR_TOKEN.
 *    It is verified here, not trusted: RS256 signature against the tenant's published signing keys, issuer and tenant, audience
 *    (default: Azure Database for PostgreSQL, a resource Mawica does not expose to Entra sign-in today, so the token opens nothing),
 *    the Azure CLI client id, a delegated USER token (never an application token), MFA in `amr`, not expired, issued within two
 *    hours. The token's `oid` must be on the operator registry (MAWICA_OPERATORS, set by IaC with owner approval), which gives the
 *    handle and the roles. The managed identity of the job proves nothing about the human and is not used for attribution.
 *  - "pg-session" (prepared, needs the infrastructure step in infra/production/pg-entra-operators.json): the database itself
 *    authenticated the human (Azure Database for PostgreSQL Entra authentication, the operator's own token as password), so
 *    `session_user` is the operator's principal, which must match a registry entry's pgPrincipal and never the application role.
 * The handle a caller passes with --operator is only a cross-check: it must equal the authenticated operator's registered handle.
 * Nothing here prints or stores the token. Audit rows record the handle, the Entra object id, the evidence kind and the token's
 * unique identifier (`uti`, which Entra sign-in logs also record), never an email or a UPN.
 */
import { createHash, createPublicKey, verify, type JsonWebKey } from "node:crypto";
import { OpsRefusal } from "./guard";

export const OPERATOR_ROLES = ["OWNER", "FINANCE"] as const;
export type OperatorRole = (typeof OPERATOR_ROLES)[number];
export type OperatorEntry = { oid: string; handle: string; roles: OperatorRole[]; pgPrincipal?: string };
export type OperatorEvidence = "entra-token" | "pg-session";
export type AuthenticatedOperator = {
  handle: string; roles: OperatorRole[]; evidence: OperatorEvidence;
  /** Entra object id of the human (opaque directory id). */
  oid: string;
  /** Entra unique token identifier (correlates with the tenant's sign-in logs); null for pg-session. */
  tokenId: string | null;
};

/** The Azure CLI's public client id: the token must come from `az account get-access-token`, not from an arbitrary application. */
export const AZURE_CLI_CLIENT_ID = "04b07795-8ddb-461a-bbee-02f9e1bf7b46";
export const DEFAULT_TOKEN_AUDIENCE = "https://ossrdbms-aad.database.windows.net";
export const TOKEN_MAX_AGE_MS = 2 * 60 * 60_000;
const SKEW_MS = 2 * 60_000;
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HANDLE = /^[A-Za-z0-9._-]{2,40}$/;

export class OperatorAuthError extends OpsRefusal {
  constructor(public readonly code: string, message: string) { super(`Refusing (operator authentication, ${code}): ${message}`); }
}

type Env = Record<string, string | undefined>;
export type Jwk = JsonWebKey & { kid?: string; kty?: string; use?: string };
export type JwksFetcher = (tenantId: string) => Promise<Jwk[]>;

/** MAWICA_OPERATORS: a JSON array of {oid, handle, roles[], pgPrincipal?}. Malformed = nobody is an operator (fail closed). */
export function parseOperatorRegistry(raw: string | undefined): OperatorEntry[] {
  if (!raw?.trim()) return [];
  let v: unknown;
  try { v = JSON.parse(raw); } catch { throw new OperatorAuthError("REGISTRY", "MAWICA_OPERATORS is not valid JSON"); }
  if (!Array.isArray(v) || v.length > 10) throw new OperatorAuthError("REGISTRY", "MAWICA_OPERATORS must be a JSON array of at most 10 entries");
  const out: OperatorEntry[] = [];
  for (const e of v) {
    const o = e as Partial<OperatorEntry>;
    if (typeof o?.oid !== "string" || !GUID.test(o.oid.toLowerCase()) || typeof o.handle !== "string" || !HANDLE.test(o.handle)
      || !Array.isArray(o.roles) || o.roles.length === 0 || !o.roles.every((r) => (OPERATOR_ROLES as readonly string[]).includes(r))
      || (o.pgPrincipal !== undefined && (typeof o.pgPrincipal !== "string" || !/^[^\s"';]{3,128}$/.test(o.pgPrincipal)))) {
      throw new OperatorAuthError("REGISTRY", "MAWICA_OPERATORS has a malformed entry (oid GUID, handle, roles OWNER|FINANCE)");
    }
    out.push({ oid: o.oid.toLowerCase(), handle: o.handle, roles: [...new Set(o.roles)], ...(o.pgPrincipal ? { pgPrincipal: o.pgPrincipal } : {}) });
  }
  if (new Set(out.map((e) => e.oid)).size !== out.length || new Set(out.map((e) => e.handle)).size !== out.length) throw new OperatorAuthError("REGISTRY", "MAWICA_OPERATORS has duplicate entries");
  return out;
}

const b64json = (part: string): Record<string, unknown> => {
  try { const v = JSON.parse(Buffer.from(part, "base64url").toString("utf8")); if (v && typeof v === "object" && !Array.isArray(v)) return v; } catch { /* below */ }
  throw new OperatorAuthError("TOKEN_MALFORMED", "the operator token is not a JWT");
};

export type TokenCheck = { tenantId: string; audience: string; clientIds: string[]; requireMfa: boolean; now: Date; keys: Jwk[] };
export type VerifiedClaims = { oid: string; tid: string; uti: string | null; exp: number };

/** Verifies an Entra access token (pure apart from crypto). Throws OperatorAuthError with a code; never echoes the token. */
export function verifyEntraAccessToken(token: string, c: TokenCheck): VerifiedClaims {
  const parts = token.trim().split(".");
  if (parts.length !== 3 || token.length > 8000) throw new OperatorAuthError("TOKEN_MALFORMED", "the operator token is not a JWT");
  const header = b64json(parts[0]);
  const p = b64json(parts[1]);
  if (header.alg !== "RS256" || typeof header.kid !== "string") throw new OperatorAuthError("TOKEN_ALG", "only RS256 tokens with a key id are accepted");
  const jwk = c.keys.find((k) => k.kid === header.kid && (k.kty ?? "RSA") === "RSA");
  if (!jwk) throw new OperatorAuthError("TOKEN_KEY", "the token is not signed by a current key of the tenant");
  let ok = false;
  try {
    const pub = { kty: "RSA", n: jwk.n, e: jwk.e };
    ok = verify("RSA-SHA256", Buffer.from(`${parts[0]}.${parts[1]}`), createPublicKey({ key: pub as JsonWebKey, format: "jwk" }), Buffer.from(parts[2], "base64url"));
  } catch { ok = false; }
  if (!ok) throw new OperatorAuthError("TOKEN_SIGNATURE", "the token signature is not valid");

  const tid = String(p.tid ?? "");
  if (tid !== c.tenantId) throw new OperatorAuthError("TOKEN_TENANT", "the token is from another tenant");
  if (p.iss !== `https://sts.windows.net/${tid}/` && p.iss !== `https://login.microsoftonline.com/${tid}/v2.0`) throw new OperatorAuthError("TOKEN_ISSUER", "unexpected token issuer");
  const aud = Array.isArray(p.aud) ? p.aud : [p.aud];
  if (!aud.includes(c.audience) && !aud.includes(`${c.audience}/`)) throw new OperatorAuthError("TOKEN_AUDIENCE", "the token is for another audience");
  const client = String(p.appid ?? p.azp ?? "");
  if (!c.clientIds.includes(client)) throw new OperatorAuthError("TOKEN_CLIENT", "the token was not issued to the Azure CLI");
  if (p.idtyp === "app" || typeof p.scp !== "string" || !p.scp) throw new OperatorAuthError("TOKEN_NOT_USER", "only a signed-in person's delegated token is accepted");
  if (c.requireMfa && !(Array.isArray(p.amr) && p.amr.includes("mfa"))) throw new OperatorAuthError("TOKEN_MFA", "the sign-in behind the token did not use multi-factor authentication");
  const now = c.now.getTime();
  const exp = Number(p.exp) * 1000, nbf = Number(p.nbf ?? p.iat) * 1000, iat = Number(p.iat) * 1000;
  if (!Number.isFinite(exp) || exp <= now) throw new OperatorAuthError("TOKEN_EXPIRED", "the token has expired: sign in again (az login) and re-run");
  if (!Number.isFinite(nbf) || nbf > now + SKEW_MS || !Number.isFinite(iat) || iat > now + SKEW_MS) throw new OperatorAuthError("TOKEN_NOT_YET_VALID", "the token is not valid yet");
  if (now - iat > TOKEN_MAX_AGE_MS) throw new OperatorAuthError("TOKEN_TOO_OLD", "the token was issued more than two hours ago: run az account get-access-token again");
  const oid = String(p.oid ?? "").toLowerCase();
  if (!GUID.test(oid)) throw new OperatorAuthError("TOKEN_NO_OID", "the token names no directory object");
  return { oid, tid, uti: typeof p.uti === "string" ? p.uti.slice(0, 64) : null, exp: Number(p.exp) };
}

/** The tenant's published signing keys (Entra discovery). 5 s limit; any problem refuses. */
export const fetchEntraJwks: JwksFetcher = async (tenantId) => {
  const res = await fetch(`https://login.microsoftonline.com/${encodeURIComponent(tenantId)}/discovery/v2.0/keys`, { signal: AbortSignal.timeout(5_000) });
  if (!res.ok) throw new OperatorAuthError("JWKS", "the tenant's signing keys could not be read");
  const body = (await res.json()) as { keys?: Jwk[] };
  if (!Array.isArray(body.keys)) throw new OperatorAuthError("JWKS", "the tenant's signing keys could not be read");
  return body.keys;
};

export type AuthDeps = { now: Date; opsEnv: "production" | "staging" | "test"; fetchJwks?: JwksFetcher; sessionUser?: () => Promise<string>; claimedHandle?: string };

/** Authenticates the human operator for a financial command. Throws OperatorAuthError (exit 2) on anything short of proof. */
export async function authenticateOperator(env: Env, deps: AuthDeps): Promise<AuthenticatedOperator> {
  const registry = parseOperatorRegistry(env.MAWICA_OPERATORS);
  if (registry.length === 0) throw new OperatorAuthError("NO_OPERATORS", "MAWICA_OPERATORS is empty: no one is authorised for billing operations here");
  const mode = env.MAWICA_OPERATOR_AUTH?.trim() || "entra-token";
  let entry: OperatorEntry | undefined;
  let tokenId: string | null = null;
  if (mode === "entra-token") {
    const tenantId = env.MAWICA_ENTRA_TENANT_ID?.trim().toLowerCase() ?? "";
    if (!GUID.test(tenantId)) throw new OperatorAuthError("NO_TENANT", "MAWICA_ENTRA_TENANT_ID is not set");
    const token = env.MAWICA_OPERATOR_TOKEN;
    if (!token) throw new OperatorAuthError("NO_TOKEN", "no operator token (prod.sh passes your own az access token; run az login first)");
    let keys: Jwk[];
    if (deps.opsEnv === "test" && env.MAWICA_OPERATOR_TEST_JWKS) {
      try { keys = JSON.parse(env.MAWICA_OPERATOR_TEST_JWKS).keys; } catch { throw new OperatorAuthError("JWKS", "MAWICA_OPERATOR_TEST_JWKS is not valid JSON"); }
    } else {
      if (env.MAWICA_OPERATOR_TEST_JWKS) throw new OperatorAuthError("TEST_KEYS", "test signing keys are accepted only with --env test");
      keys = await (deps.fetchJwks ?? fetchEntraJwks)(tenantId);
    }
    const clientIds = (env.MAWICA_OPERATOR_CLIENT_IDS?.split(",").map((s) => s.trim()).filter(Boolean)) ?? [AZURE_CLI_CLIENT_ID];
    // MFA can be relaxed only for local tests; deployed environments always require it.
    const requireMfa = !(deps.opsEnv === "test" && env.MAWICA_OPERATOR_REQUIRE_MFA === "0");
    const claims = verifyEntraAccessToken(token, { tenantId, audience: env.MAWICA_OPERATOR_TOKEN_AUDIENCE?.trim() || DEFAULT_TOKEN_AUDIENCE, clientIds, requireMfa, now: deps.now, keys });
    entry = registry.find((e) => e.oid === claims.oid);
    tokenId = claims.uti;
    if (!entry) throw new OperatorAuthError("NOT_AN_OPERATOR", "the signed-in person is not on the operator registry");
  } else if (mode === "pg-session") {
    if (!deps.sessionUser) throw new OperatorAuthError("NO_SESSION", "pg-session evidence needs the database session");
    const who = await deps.sessionUser();
    if (!who || who === "mawica_app" || who === "mawica_migrator") throw new OperatorAuthError("APP_ROLE", "connected as an application role, not as a person (pg-session needs Entra database sign-in)");
    entry = registry.find((e) => e.pgPrincipal === who);
    if (!entry) throw new OperatorAuthError("NOT_AN_OPERATOR", "the database principal is not on the operator registry");
  } else {
    throw new OperatorAuthError("MODE", "MAWICA_OPERATOR_AUTH must be entra-token or pg-session");
  }
  if (deps.claimedHandle !== undefined && deps.claimedHandle !== entry.handle) throw new OperatorAuthError("HANDLE_MISMATCH", "--operator does not match the authenticated operator");
  return { handle: entry.handle, roles: entry.roles, evidence: mode, oid: entry.oid, tokenId };
}

export function hasRole(op: AuthenticatedOperator, ...roles: OperatorRole[]): boolean {
  return roles.some((r) => op.roles.includes(r));
}

/** The audit/actor reference for refund records (RefundActor.id, at most 80 characters): handle plus Entra object id. */
export function actorRef(op: AuthenticatedOperator): string {
  return `op:${op.handle}:${op.oid}`.slice(0, 80);
}

/** Short, stable digest used in confirmation tokens. */
export const digest = (...parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
