import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { betaRegistration, betaSessionAllowed, parseBetaAllowlist } from "@/modules/beta/allowlist";

const listed = "Friend@Example.com, second@example.com";

describe("closed-beta allowlist", () => {
  it("normalises addresses and rejects a blank or malformed list", () => {
    expect(parseBetaAllowlist(undefined)).toBeNull();
    expect(parseBetaAllowlist("  ")).toBeNull();
    expect(parseBetaAllowlist("friend@example.com, not-an-email")).toBeNull();
    expect([...(parseBetaAllowlist(listed) ?? [])].sort()).toEqual(["friend@example.com", "second@example.com"]);
  });

  it("production with no usable list is closed, including for an address that would otherwise match", () => {
    const prod = { MAWICA_DEPLOY_ENV: "production" };
    expect(betaRegistration("friend@example.com", prod)).toBe("closed");
    expect(betaRegistration("friend@example.com", { ...prod, MAWICA_BETA_ALLOWLIST: "" })).toBe("closed");
    expect(betaRegistration("friend@example.com", { ...prod, MAWICA_BETA_ALLOWLIST: "friend@example.com, broken" })).toBe("closed");
  });

  it("production allows only listed addresses", () => {
    const env = { MAWICA_DEPLOY_ENV: "production", MAWICA_BETA_ALLOWLIST: listed };
    expect(betaRegistration("friend@example.com", env)).toBe("allow");
    expect(betaRegistration("FRIEND@example.com", env)).toBe("allow");
    expect(betaRegistration("other@example.com", env)).toBe("deny");
  });

  it("local tests stay open until a list is set, and then the list is enforced", () => {
    expect(betaRegistration("any@example.com", {})).toBe("allow");
    expect(betaRegistration("any@example.com", { MAWICA_BETA_ALLOWLIST: listed })).toBe("deny");
    expect(betaRegistration("friend@example.com", { MAWICA_BETA_ALLOWLIST: listed })).toBe("allow");
  });

  it("an existing session is usable only while that address is still invited", () => {
    const env = { MAWICA_DEPLOY_ENV: "production", MAWICA_BETA_ALLOWLIST: listed };
    expect(betaSessionAllowed("friend@example.com", env)).toBe(true);
    expect(betaSessionAllowed("other@example.com", env)).toBe(false);
    expect(betaSessionAllowed("friend@example.com", { MAWICA_DEPLOY_ENV: "production" })).toBe(false);
    expect(betaSessionAllowed("friend@example.com", { MAWICA_DEPLOY_ENV: "production", MAWICA_BETA_ALLOWLIST: "broken" })).toBe(false);
  });

  it("a published card page does not ask for an account", () => {
    const page = readFileSync("src/app/(card)/c/[slug]/page.tsx", "utf8");
    expect(page).toContain("getPublishedCard");
    expect(page).not.toContain("getRequestUser");
    expect(page).not.toContain("getSessionUser");
    const session = readFileSync("src/modules/auth/session.ts", "utf8");
    expect(session).toContain("betaSessionAllowed(s.user.email)");
  });
});
