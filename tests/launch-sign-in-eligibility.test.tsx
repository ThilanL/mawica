import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { SignInForm } from "@/components/auth/SignInForm";

// Minimum age 13; 13-17 need a parent's or guardian's agreement. The sign-in form asks before a code is sent (the auth route refuses
// a send without it: tests/auth-email.test.ts). Text-only checks.
describe("sign-in eligibility confirmation", () => {
  it("shows a required, unticked eligibility and agreement checkbox, and the send button starts disabled", () => {
    const html = renderToStaticMarkup(<SignInForm />);
    const box = html.match(/<input id="eligible"[^>]*>/)?.[0] ?? "";
    expect(box).toMatch(/type="checkbox"/);
    expect(box).toMatch(/required=""/);
    expect(box).not.toMatch(/checked/);
    expect(html).toContain("I’m 13 or older (if under 18, a parent or guardian has agreed), and I agree to the ");
    expect(html).toContain('href="/terms"');
    expect(html).toContain('href="/privacy"');
    expect(html).toMatch(/<button type="submit" disabled=""[^>]*>Send me a code<\/button>/);
    expect(html).toContain('<label for="eligible"');
  });
  it("sends the confirmation with the code request and refuses locally without it", () => {
    const src = readFileSync("src/components/auth/SignInForm.tsx", "utf8");
    expect(src).toContain('{ email: email.trim(), type: "sign-in", eligibilityConfirmed: true }');
    expect(src).toMatch(/if \(!eligible\) \{ setError\(/);
    const route = readFileSync("src/app/api/auth/[...all]/route.ts", "utf8");
    expect(route).toContain('if (body.eligibilityConfirmed !== true) return json({ error: ELIGIBILITY_REQUIRED, code: "ELIGIBILITY_REQUIRED" }, 400);');
    expect(route.indexOf("ELIGIBILITY_REQUIRED, code")).toBeLessThan(route.indexOf('hit(hashFor("otp-send-email"')); // before any rate-limit hit or email
  });
});
