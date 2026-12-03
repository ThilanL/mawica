import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import Stripe from "stripe";
import { describe, expect, it } from "vitest";
import { resolveStripeApiConfig } from "@/modules/billing/config";
import { PAYMENT_GATES } from "@/modules/billing/flags";
import {
  APPROVED_READ_ACCESS,
  APPROVED_WRITE,
  AUTHORITATIVE_SANDBOX,
  checkKeyAccount,
  classifyKey,
} from "../scripts/stripe-sandbox.mjs";

// Obviously fake keys shaped like real ones. Never real credentials.
const AUTH_SEGMENT = AUTHORITATIVE_SANDBOX.slice("acct_".length);
const fakeKeyFor = (segment: string) => `rk_test_5${segment}${"Z".repeat(60)}`;
const permissionDenied = () =>
  new Stripe.errors.StripePermissionError({ type: "invalid_request_error", message: "denied", statusCode: 403 } as never);
const clientWhoseAccountReadIs = (outcome: "denied" | { id: string }) =>
  ({ accounts: { retrieveCurrent: async () => { if (outcome === "denied") throw permissionDenied(); return outcome; } } }) as unknown as Stripe;

describe("E2A authoritative sandbox", () => {
  it("is the owner-approved Mawica sandbox", () => {
    expect(AUTHORITATIVE_SANDBOX).toBe("acct_1UenarLaifZsdpf9");
  });

  it("uses the supported account read when the key may read it, and refuses another account", async () => {
    expect(await checkKeyAccount(clientWhoseAccountReadIs({ id: AUTHORITATIVE_SANDBOX }), "unused")).toMatchObject({ ok: true, method: "api" });
    expect(await checkKeyAccount(clientWhoseAccountReadIs({ id: "acct_1OtherAccountJjET" }), fakeKeyFor(AUTH_SEGMENT))).toMatchObject({ ok: false, method: "api" });
  });

  it("falls back to the key's account only when the account read is refused, and refuses a mismatch", async () => {
    expect(await checkKeyAccount(clientWhoseAccountReadIs("denied"), fakeKeyFor(AUTH_SEGMENT))).toMatchObject({ ok: true, method: "key-prefix" });
    expect(await checkKeyAccount(clientWhoseAccountReadIs("denied"), fakeKeyFor("OtherAccount0JjET"))).toMatchObject({ ok: false, method: "key-prefix" });
    expect(await checkKeyAccount(clientWhoseAccountReadIs("denied"), "rk_test_short")).toMatchObject({ ok: false });
  });

  it("never reveals more than the last 4 characters of an account", async () => {
    const r = await checkKeyAccount(clientWhoseAccountReadIs("denied"), fakeKeyFor(AUTH_SEGMENT));
    expect(r.detail).toBe("…dpf9");
  });
});

describe("E2A key classification (same rules as the app)", () => {
  it("accepts only restricted sandbox keys; refuses full-access, live and organization keys", () => {
    expect(classifyKey(fakeKeyFor(AUTH_SEGMENT))).toBe("restricted test key");
    for (const k of ["sk_test_" + "B".repeat(24), "sk_org_test_" + "C".repeat(24), "rk_live_" + "D".repeat(24), "pk_test_" + "E".repeat(24)]) {
      expect(classifyKey(k)).toMatch(/refused/);
      expect(resolveStripeApiConfig({ STRIPE_SECRET_KEY: k }).enabled).toBe(false);
    }
  });
});

describe("approved E2A permission matrix", () => {
  it("Key B may READ refunds only because Stripe combines Charges and Refunds; only the local runtime key C may write refunds", () => {
    expect(APPROVED_READ_ACCESS.Refunds).toEqual({ E1: false, "Key A": false, "Key B": true, "Key C": true, "Key S": true });
    expect(APPROVED_READ_ACCESS.Charges["Key B"]).toBe(true);
    for (const k of ["E1", "Key A", "Key B"] as const) expect(APPROVED_WRITE[k]).not.toContain("Refunds");
    expect(APPROVED_WRITE["Key C"]).toContain("Refunds");
    expect(APPROVED_WRITE["Key S"]).not.toContain("Refunds"); // staging only reads refunds; refunds.create is local-only
  });

  it("keeps every other restriction unchanged (least privilege)", () => {
    expect(APPROVED_WRITE).toEqual({
      E1: [], "Key A": ["Products", "Prices"], "Key B": ["Customers", "Checkout Sessions"],
      "Key C": ["Customers", "Checkout Sessions", "Subscriptions", "Subscription schedules", "Customer portal", "Refunds", "Test clocks"],
      "Key S": ["Customers", "Checkout Sessions", "Subscriptions", "Subscription schedules", "Customer portal"],
    });
    expect(APPROVED_READ_ACCESS.Disputes).toEqual({ E1: false, "Key A": false, "Key B": false, "Key C": true, "Key S": true });
    expect(Object.values(APPROVED_READ_ACCESS["Webhook Endpoints"]).every((v) => v === false)).toBe(true);
    const readable = (key: "E1" | "Key A" | "Key B" | "Key C" | "Key S") => Object.entries(APPROVED_READ_ACCESS).filter(([, v]) => v[key]).map(([k]) => k);
    expect(readable("E1")).toEqual(["Products", "Prices", "Events"]);
    expect(readable("Key A")).toEqual(["Products", "Prices"]);
    const runtime = ["Products", "Prices", "Events", "Customers", "Checkout Sessions", "Subscriptions", "Invoices", "Payment Intents", "Charges", "Refunds"];
    expect(readable("Key B")).toEqual(runtime);
    expect(readable("Key C")).toEqual([...runtime, "Disputes", "Portal Configurations", "Test Clocks"]);
    expect(readable("Key S")).toEqual([...runtime, "Disputes", "Portal Configurations"]); // staging never holds test clocks
  });

  it("no key may write products or prices except the provisioning key, and none may manage webhook endpoints", () => {
    for (const k of ["E1", "Key B", "Key C", "Key S"] as const) expect(APPROVED_WRITE[k].filter((w) => w === "Products" || w === "Prices")).toEqual([]);
    for (const writes of Object.values(APPROVED_WRITE)) expect(writes.join()).not.toMatch(/Webhook|Payouts|Transfers|Coupons|Promotion/);
  });
});

describe("E2A scripts and application cannot move money", () => {
  const read = (f: string) => readFileSync(path.resolve(__dirname, "..", f), "utf8");

  it("the key preflight only lists (no create, update, delete, refund or payment call)", () => {
    const src = read("scripts/stripe-key-preflight.mts");
    expect(src).not.toMatch(/\.(create|update|del|cancel|capture|confirm|pay|void|finalizeInvoice)\(/);
    expect(src.match(/\.list\(/g)?.length).toBeGreaterThanOrEqual(14);
  });

  it("the provisioning script can only create products and prices, never update, archive or delete", () => {
    const src = read("scripts/stripe-e2a-provision.mts");
    const creates = [...src.matchAll(/stripe\.(\w+)\.create\(/g)].map((m) => m[1]);
    expect(new Set(creates)).toEqual(new Set(["products", "prices"]));
    expect(src).not.toMatch(/\.(update|del|cancel)\(|refunds|customers|checkout|subscriptions|paymentIntents/);
  });

  it("no application code issues a Stripe refund or other money movement, and purchasing stays off", () => {
    const files: string[] = [];
    const walk = (d: string) => {
      for (const n of readdirSync(d)) {
        const p = path.join(d, n);
        if (statSync(p).isDirectory()) walk(p);
        else if (/\.(ts|tsx)$/.test(n)) files.push(p);
      }
    };
    walk(path.resolve(__dirname, "../src"));
    // E2E: the ONE permitted money movement is a staff-approved refund: refunds.create only in the gateway, which only finance.ts
    // calls (tests/e2b-b1.test.ts). No payouts, transfers or payment creation anywhere.
    const offenders = files.filter((f) =>
      /\.(payouts|transfers)\.create\(|paymentIntents\.(create|confirm|capture)\(/.test(readFileSync(f, "utf8"))
      || (/\.refunds\.create\(/.test(readFileSync(f, "utf8")) && !f.endsWith(path.join("billing", "stripe-gateway.ts"))),
    );
    expect(offenders).toEqual([]);
    expect(Object.values(PAYMENT_GATES).every((v) => v === false)).toBe(true);
  });
});
