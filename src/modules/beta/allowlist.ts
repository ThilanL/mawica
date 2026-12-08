import { normalizeEmail } from "@/modules/auth/request";

/**
 * Closed-beta registration. Production sends a sign-in code only to addresses on MAWICA_BETA_ALLOWLIST
 * (comma-separated). The list is not committed. A missing, empty or malformed list refuses everyone.
 * Outside production an unset list allows local and staging tests; a list that is set is enforced.
 */
export type BetaRegistration = "allow" | "deny" | "closed";

export function parseBetaAllowlist(raw: string | undefined): Set<string> | null {
  if (raw === undefined) return null;
  const parts = raw.split(",").map((s) => s.trim()).filter(Boolean);
  if (parts.length === 0) return null;
  const out = new Set<string>();
  for (const part of parts) {
    const email = normalizeEmail(part);
    if (!email) return null;
    out.add(email);
  }
  return out;
}

export function betaRegistration(email: string, env: Record<string, string | undefined> = process.env): BetaRegistration {
  const list = parseBetaAllowlist(env.MAWICA_BETA_ALLOWLIST);
  const production = env.MAWICA_DEPLOY_ENV?.trim() === "production";
  if (!list) return production || env.MAWICA_BETA_ALLOWLIST !== undefined ? "closed" : "allow";
  const normalized = normalizeEmail(email);
  return normalized && list.has(normalized) ? "allow" : "deny";
}

/** An existing session may be used only while that address is still invited. A closed list allows nobody. */
export function betaSessionAllowed(email: string, env: Record<string, string | undefined> = process.env): boolean {
  return betaRegistration(email, env) === "allow";
}
