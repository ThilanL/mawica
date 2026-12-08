import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PlusOffer } from "@/components/wallet/WalletView";

// Public launch (free-only): no paid-plan teaser or CTA is shown while purchasing is closed. Text-only checks.
describe("paid offers in free-only mode", () => {
  it("the wallet shows no Mawica Plus teaser while Plus cannot be bought", () => {
    expect(renderToStaticMarkup(<PlusOffer plusAvailable={false} />)).toBe("");
    const src = readFileSync("src/components/wallet/WalletView.tsx", "utf8");
    expect(src).not.toMatch(/Coming soon|Not available yet|let you know here when/);
    expect(src).toContain("<PlusOffer plusAvailable={plusAvailable} />");
  });
  it("when Plus is open (staging allowlist) the offer links to the membership page", () => {
    const out = renderToStaticMarkup(<PlusOffer plusAvailable />);
    expect(out).toContain("Mawica Plus");
    expect(out).toContain('href="/account/membership"');
  });
});
