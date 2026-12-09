/**
 * Who may register and sign in. One explicit switch, read at request time (no rebuild needed to change it):
 *  - MAWICA_REGISTRATION_MODE unset or "invite": today's invite-only beta (MAWICA_BETA_ALLOWLIST decides; production fails closed).
 *  - "public": anyone may register; the allowlist is ignored (kept in Key Vault for a rollback to invite mode).
 *  - anything else: a typo must never open registration, so the mode is "invalid" and everyone is refused.
 * Existing accounts and published cards are the same in every mode; only who may get a code and keep a session changes.
 */
export type RegistrationMode = "invite" | "public" | "invalid";

export function registrationMode(env: Record<string, string | undefined> = process.env): RegistrationMode {
  const raw = env.MAWICA_REGISTRATION_MODE;
  if (raw === undefined || raw.trim() === "" || raw.trim() === "invite") return "invite";
  return raw.trim() === "public" ? "public" : "invalid";
}
