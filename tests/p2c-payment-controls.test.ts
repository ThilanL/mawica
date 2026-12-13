import { describe, expect, it, vi } from "vitest";

// P2C (owner decisions O-3, O-5, 10 December 2026): the purchase kill switch and the split between purchase availability and
// subscription management. Pure environment logic: the code gates are opened here by a test-only mock of the constants, exactly as
// the owner's local sandbox window would open them; nothing is committed open.
vi.mock("@/modules/billing/flags", async (importActual) => {
  const actual = await importActual<typeof import("@/modules/billing/flags")>();
  return { ...actual, PAYMENT_GATES: Object.freeze({ ...actual.PAYMENT_GATES, checkout: true, premiumPurchases: true, subscriptions: true }) };
});

import { readFileSync } from "node:fs";
import path from "node:path";
import {
  NEW_PURCHASES_SWITCH, newPurchasesOpen, premiumBillingAvailable, premiumCheckoutOpen, subscriptionCheckoutOpen, subscriptionManagementOpen,
} from "@/modules/billing/purchase-gate";

const WINDOW = { STRIPE_SECRET_KEY: `rk_test_${"Z".repeat(40)}`, NODE_ENV: "development" } as Record<string, string | undefined>;
const read = (f: string) => readFileSync(path.resolve(__dirname, "..", f), "utf8");

describe("the kill switch", () => {
  it("opens only on exactly \"open\"; unset, empty, closed or anything malformed is closed (fail closed)", () => {
    expect(NEW_PURCHASES_SWITCH).toBe("MAWICA_NEW_PURCHASES");
    expect(newPurchasesOpen({ MAWICA_NEW_PURCHASES: "open" })).toBe(true);
    for (const v of [undefined, "", "closed", "OPEN", "Open", " open", "open ", "1", "true", "yes", "on", "open,closed"]) {
      expect(newPurchasesOpen({ MAWICA_NEW_PURCHASES: v })).toBe(false);
    }
  });

  it("closed: no new purchase of any kind, but management and in-flight order status stay available", () => {
    const closed = { ...WINDOW, MAWICA_NEW_PURCHASES: "closed" };
    expect(premiumCheckoutOpen(closed)).toBe(false);
    expect(subscriptionCheckoutOpen(closed)).toBe(false);
    expect(premiumBillingAvailable(closed)).toBe(true);
    expect(subscriptionManagementOpen(closed)).toBe(true);
    const unset = { ...WINDOW };
    expect(premiumCheckoutOpen(unset)).toBe(false);
    expect(subscriptionManagementOpen(unset)).toBe(true);
  });

  it("open: new purchases follow the environment's billing path; the switch alone never opens anything", () => {
    const open = { ...WINDOW, MAWICA_NEW_PURCHASES: "open" };
    expect(premiumCheckoutOpen(open)).toBe(true);
    expect(subscriptionCheckoutOpen(open)).toBe(true);
    // No restricted sandbox key, a production build, or a deployed environment: the runtime guard still refuses, switch or not.
    for (const env of [{ MAWICA_NEW_PURCHASES: "open" }, { ...open, NODE_ENV: "production" }, { ...open, MAWICA_DEPLOY_ENV: "production" }, { ...open, STRIPE_SECRET_KEY: `sk_test_${"Z".repeat(40)}` }]) {
      expect(premiumCheckoutOpen(env)).toBe(false);
      expect(subscriptionCheckoutOpen(env)).toBe(false);
      expect(subscriptionManagementOpen(env)).toBe(false);
      expect(premiumBillingAvailable(env)).toBe(false);
    }
  });
});

describe("routes and pages use the right gate", () => {
  it("only the two checkout routes are new purchases; every other subscription route uses the management gate", () => {
    expect(read("src/app/api/billing/checkout/premium-pass/route.ts")).toMatch(/newPurchase: true/);
    expect(read("src/app/api/billing/checkout/subscription/route.ts")).toMatch(/gate: subscriptionManagementOpen, newPurchase: true/);
    for (const f of ["subscription/route.ts", "subscription/keep/route.ts", "subscription/change/route.ts", "subscription/change/[id]/route.ts", "portal/route.ts"]) {
      const src = read(`src/app/api/billing/${f}`);
      expect(src).toMatch(/gate: subscriptionManagementOpen \}/);
      expect(src).not.toMatch(/subscriptionCheckoutOpen|newPurchase/);
    }
    // The order status route keeps the default gate (premium billing path), so an in-flight payment can be followed while paused.
    expect(read("src/app/api/billing/orders/[id]/route.ts")).not.toMatch(/newPurchase|gate:/);
    expect(read("src/modules/billing/http.ts")).toMatch(/opts\.gate \?\? premiumBillingAvailable/);
  });

  it("the membership page exists while management is open and hides new-charge actions while purchases are paused", () => {
    const page = read("src/app/(site)/account/membership/page.tsx");
    expect(page).toMatch(/if \(!subscriptionManagementOpen\(\)\) notFound\(\);/);
    expect(page).toMatch(/purchasesOpen=\{subscriptionCheckoutOpen\(\)\}/);
    expect(read("src/app/(site)/account/purchase/guard.ts")).toMatch(/if \(!premiumBillingAvailable\(\)\) notFound\(\);/);
  });

  it("webhooks, reconciliation, refunds and account deletion never read the kill switch", () => {
    const files = ["src/app/api/stripe/webhook/route.ts", "src/modules/billing/webhook/process.ts", "src/modules/billing/webhook/handlers.ts",
      "src/modules/billing/operations.ts", "src/modules/billing/checkout/fulfil.ts", "src/modules/billing/checkout/sweep.ts",
      "src/modules/billing/subscriptions/sweep.ts", "src/modules/billing/subscriptions/adapter.ts", "src/modules/billing/finance.ts",
      "src/modules/billing/refunds.ts", "src/modules/account/deletion.ts"];
    for (const f of files) expect(read(f)).not.toMatch(/newPurchasesOpen|premiumCheckoutOpen|subscriptionCheckoutOpen|MAWICA_NEW_PURCHASES/);
  });
});
