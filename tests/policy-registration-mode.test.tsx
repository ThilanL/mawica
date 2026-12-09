import { readFileSync } from "node:fs";
import path from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next/server", async (orig) => ({ ...(await orig<typeof import("next/server")>()), connection: async () => {} }));

import { RegistrationWording } from "@/components/legal/RegistrationText";

const root = path.resolve(__dirname, "..");
const page = (p: string) => readFileSync(path.join(root, p), "utf8");
const say = async () => renderToStaticMarkup(await RegistrationWording({ open: "OPEN", invite: "INVITE" }));

describe("Terms and Privacy follow MAWICA_REGISTRATION_MODE (public launch, 10 December 2026)", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("public shows the open wording; invite, unset and anything else show the invite wording", async () => {
    vi.stubEnv("MAWICA_REGISTRATION_MODE", "public");
    expect(await say()).toBe("OPEN");
    for (const mode of ["invite", "", "typo"]) {
      vi.stubEnv("MAWICA_REGISTRATION_MODE", mode);
      expect(await say()).toBe("INVITE");
    }
  });

  it("no unconditional private-beta or invite-only statement is left in Terms or Privacy; 18+ stays unconditional", () => {
    for (const p of ["src/app/(site)/terms/page.tsx", "src/app/(site)/privacy/page.tsx"]) {
      const src = page(p);
      const outside = src.replace(/<RegistrationText[^>]*\/>/g, "");
      expect(outside).not.toMatch(/private beta|invited/i);
      expect(src).toContain("<RegistrationText");
    }
    expect(page("src/app/(site)/terms/page.tsx")).toMatch(/You must be at least 18 years old to create an account/);
    expect(page("src/app/(site)/terms/page.tsx")).toContain('open="Anyone aged 18 or over can create an account with their own email address."');
    expect(page("src/app/(site)/privacy/page.tsx")).toContain('open="Accounts are for adults aged 18 or over."');
  });
});
