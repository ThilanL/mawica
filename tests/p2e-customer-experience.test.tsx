import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import type Stripe from "stripe";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// P2E (WP-E receipts, WP-X customer experience). Text-only checks (no screenshots): components are rendered to static markup with a
// given state; the browser helpers run against a stubbed fetch; the Stripe Customer is created through a fake gateway (no network).

const session = vi.hoisted(() => ({ user: null as null | { id: string; email: string; emailVerified: boolean } }));
vi.mock("@/modules/auth/session", () => ({ getSessionUser: async () => session.user, getRequestUser: async () => session.user }));
vi.mock("next/server", async (importActual) => ({ ...(await importActual<typeof import("next/server")>()), connection: async () => undefined }));
vi.mock("next/navigation", async (importActual) => ({ ...(await importActual<typeof import("next/navigation")>()), useRouter: () => ({ push: () => {}, replace: () => {}, refresh: () => {} }) }));
// Test seam: the configured billing path and the kill switch are set independently (the real gates stay closed in committed code).
const gate = vi.hoisted(() => ({ billing: false, open: false }));
vi.mock("@/modules/billing/purchase-gate", async (importActual) => {
  const actual = await importActual<typeof import("@/modules/billing/purchase-gate")>();
  return {
    ...actual,
    premiumBillingAvailable: () => gate.billing || actual.premiumBillingAvailable(),
    premiumCheckoutOpen: () => (gate.billing && gate.open) || actual.premiumCheckoutOpen(),
    subscriptionManagementOpen: () => gate.billing || actual.subscriptionManagementOpen(),
    subscriptionCheckoutOpen: () => (gate.billing && gate.open) || actual.subscriptionCheckoutOpen(),
  };
});

import WalletPage from "@/app/(site)/account/wallet/page";
import CreatePage from "@/app/(site)/create/page";
import MembershipPage from "@/app/(site)/account/membership/page";
import { BuyPremiumPass, PurchasesPausedNote } from "@/components/billing/BuyPremiumPass";
import { MembershipView, awaitingCheckout, type Offer } from "@/components/billing/MembershipView";
import type { MembershipStatus } from "@/components/billing/membership";
import { OrderReference, PurchaseSuccess } from "@/components/billing/PurchaseResult";
import { PASS_PRICE_LABEL, PRICE_TAX_NOTE, PURCHASES_PAUSED_MESSAGE, PURCHASES_PAUSED_NOTICE, SUPPORT_EMAIL, startPremiumPurchase } from "@/components/billing/purchase";
import { CreateWizard } from "@/components/create/CreateWizard";
import { RefundRequestInfo } from "@/components/account/DeleteAccount";
import { PlusOffer, PurchaseHelp } from "@/components/wallet/WalletView";
import { company } from "@/content/company";
import { db } from "@/lib/db";
import { customerIdempotencyKey, ensureBillingCustomer, receiptEmail } from "@/modules/billing/customers";
import { PAYMENT_GATES } from "@/modules/billing/flags";
import { purchasesPaused } from "@/modules/billing/http";
import { audLabel, membershipOffer } from "@/modules/billing/membership-offer";
import { CATALOGUE } from "@/modules/billing/catalogue";
import { __setStripeGatewayForTests, type StripeGateway } from "@/modules/billing/stripe-gateway";
import { ensureWallet } from "@/modules/wallet/wallet";
import { noSubscriptionWrites } from "./stubs/fake-stripe-subscriptions";

const ORDER = "3f2b8c1e-4d5a-4b6c-8d7e-9f0a1b2c3d4e";
const USER = { id: "0b7c6a8e-6f3e-4d2b-9a51-6c2f1e0d9a33", email: "p2e@example.test", emailVerified: true };
const html = (el: unknown) => renderToStaticMarkup(el as React.ReactElement);
const text = (el: unknown) => html(el).replace(/<[^>]+>/g, " ").replace(/&#x27;|&rsquo;|’/g, "'").replace(/\s+/g, " ");
const read = (f: string) => readFileSync(path.resolve(__dirname, "..", f), "utf8");
/** Source without comment lines (for checks about what the code does, not what its comments explain). */
const code = (src: string) => src.split("\n").filter((l) => !/^\s*(\*|\/\/|\/\*\*)/.test(l)).map((l) => l.replace(/\/\/.*$/, "")).join("\n");
function findProp(node: unknown, prop: string, out: unknown[] = []): unknown[] {
  if (Array.isArray(node)) { for (const c of node) findProp(c, prop, out); return out; }
  if (!node || typeof node !== "object" || !("props" in node)) return out;
  const props = (node as { props: Record<string, unknown> }).props;
  if (prop in props) out.push(props[prop]);
  findProp(props.children, prop, out);
  return out;
}
function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => { const p = path.join(dir, n); return statSync(p).isDirectory() ? walk(p) : [p]; });
}

beforeEach(() => { session.user = null; gate.billing = false; gate.open = false; });

describe("Release A: Premium Pass pricing copy", () => {
  it("shows AUD 2.99 from the catalogue, one-off, and 'no GST' consistent with the operator identity", () => {
    expect(PASS_PRICE_LABEL).toBe(audLabel(CATALOGUE.find((e) => e.code === "premium_card")!.amountCents));
    const out = text(<BuyPremiumPass body={{ purpose: "general" }} />);
    expect(out).toContain("Buy a premium pass (AUD 2.99)");
    expect(out).toContain("One-off payment for one premium card.");
    expect(out).toContain("No GST is charged: Mawica is not registered for GST.");
    // Same fact as the legal pages' operator identity; never a GST registration or a "tax invoice".
    expect(read("src/components/legal/Operator.tsx")).toContain("is not registered for GST.");
    expect(PRICE_TAX_NOTE).toContain(`${company.name} is not registered for GST`);
    for (const f of readdirSync(path.resolve(__dirname, "../src/components/billing"))) expect(read(`src/components/billing/${f}`)).not.toMatch(/incl(udes|uding)? GST|tax invoice|GST registered|ABN.*GST/i);
  });
});

describe("Release A: what the customer sees between payment and credit arrival", () => {
  it("while confirming: no claim that a pass was added, and a clear 'don't pay again'", () => {
    const out = text(<PurchaseSuccess orderId={ORDER} />);
    expect(out).toContain("Confirming your payment…");
    expect(out).toContain("as soon as Stripe confirms the payment, even if you close this page. Please don't pay again.");
    expect(out).not.toMatch(/added|receipt/i);
  });
  it("paid: the pass, the receipt email and the order reference with the support address", () => {
    const out = text(<PurchaseSuccess orderId={ORDER} initialView={{ kind: "paid", purpose: "general", granted: true }} />);
    expect(out).toContain("1 premium pass added");
    expect(out).toContain("Stripe emails your receipt to the address you sign in with.");
    expect(out).toContain(`Order reference: ${ORDER}`);
    expect(html(<OrderReference orderId={ORDER} />)).toContain(`href="mailto:${SUPPORT_EMAIL}"`);
    expect(SUPPORT_EMAIL).toBe(company.email);
    const paidNotGranted = text(<PurchaseSuccess orderId={ORDER} initialView={{ kind: "paid", purpose: "general", granted: false }} />);
    expect(paidNotGranted).toContain("Payment received");
    expect(paidNotGranted).toContain("Your pass will appear in your wallet in a moment.");
  });
  it("slow: still confirming, never asks for a second payment, and can check again", () => {
    const out = text(<PurchaseSuccess orderId={ORDER} initialView={{ kind: "slow" }} />);
    expect(out).toContain("Still confirming your payment");
    expect(out).toContain("There's no need to pay again.");
    expect(out).toContain("Check again");
    expect(out).toContain(`Order reference: ${ORDER}`);
  });
  it("failed and cancelled (expired) are told apart; neither claims a charge", () => {
    const failed = text(<PurchaseSuccess orderId={ORDER} initialView={{ kind: "closed", failed: true }} />);
    expect(failed).toContain("Your payment didn't go through");
    expect(failed).toContain("No pass was added and you haven't been charged.");
    const expired = text(<PurchaseSuccess orderId={ORDER} initialView={{ kind: "closed", failed: false }} />);
    expect(expired).toContain("No payment was taken");
  });
  it("the status poller treats FAILED as a failed payment and EXPIRED as an ended checkout", () => {
    const src = read("src/components/billing/PurchaseResult.tsx");
    expect(src).toContain('setView({ kind: "closed", failed: s.status === "FAILED" })');
  });
});

describe("Release A: purchases paused (kill switch closed)", () => {
  it("the server's 503 says nothing was charged and existing cards, passes and membership are unaffected", async () => {
    const res = purchasesPaused();
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.code).toBe("PURCHASES_PAUSED");
    expect(body.error).toMatch(/paused for a short while/);
    expect(body.error).toMatch(/No payment was taken/);
    expect(body.error).toMatch(/your cards, premium passes, credits and membership work as normal/);
    expect(PURCHASES_PAUSED_MESSAGE).toBe(body.error); // browser fallback and server text say the same thing
  });
  it("the browser shows that message when Checkout is refused with PURCHASES_PAUSED, and never navigates", async () => {
    const navigate = vi.fn();
    vi.stubGlobal("window", { sessionStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} } });
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ code: "PURCHASES_PAUSED" }), { status: 503 }));
    expect(await startPremiumPurchase({ purpose: "general" }, { navigate })).toBe(PURCHASES_PAUSED_MESSAGE);
    vi.stubGlobal("fetch", async () => purchasesPaused());
    expect(await startPremiumPurchase({ purpose: "general" }, { navigate })).toBe(PURCHASES_PAUSED_MESSAGE);
    expect(navigate).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
  it("the notice offers nothing to click and says what they have is unaffected", () => {
    const out = html(<PurchasesPausedNote />);
    expect(out).toContain('role="status"');
    expect(out).not.toMatch(/<button|<a /);
    expect(PURCHASES_PAUSED_NOTICE).toMatch(/Everything you already have is unaffected/);
  });
  it("wallet and create: paused notice only when the billing path is configured AND the switch is closed", async () => {
    session.user = USER;
    const props = async () => { const w = await WalletPage(); return [findProp(w, "purchaseEnabled")[0], findProp(w, "purchasePaused")[0]]; };
    const create = () => { const p = (CreatePage() as React.ReactElement).props as { purchaseEnabled: boolean; purchasePaused: boolean }; return [p.purchaseEnabled, p.purchasePaused]; };
    expect([await props(), create()]).toEqual([[false, false], [false, false]]); // committed: nothing
    gate.billing = true;
    expect([await props(), create()]).toEqual([[false, true], [false, true]]); // paused
    gate.open = true;
    expect([await props(), create()]).toEqual([[true, false], [true, false]]); // open
  });
  it("the wallet renders the notice instead of the button; the publish step shows it to a member without credit", () => {
    const wallet = read("src/components/wallet/WalletView.tsx");
    expect(wallet).toContain("{!purchaseEnabled && purchasePaused && <div className=\"mt-5\"><PurchasesPausedNote /></div>}");
    expect(read("src/components/create/CreateWizard.tsx")).toContain(": !purchaseEnabled && purchasePaused ? <PurchasesPausedNote /> : null}");
    expect(html(<CreateWizard purchasePaused />)).toBe(html(<CreateWizard />)); // first step unchanged; the notice is only at publish
  });
  it("purchase help appears only where passes can be or were bought, never on a free-only wallet", () => {
    expect(html(<PurchaseHelp show={false} />)).toBe("");
    expect(text(<PurchaseHelp show />)).toContain(`Email ${SUPPORT_EMAIL}`);
    expect(read("src/components/wallet/WalletView.tsx")).toContain("<PurchaseHelp show={purchaseEnabled || purchasePaused || (w.premium.passes ?? 0) > 0} />");
  });
  it("the refund line no longer promises a future online refund feature", () => {
    const out = text(<RefundRequestInfo />);
    expect(out).toContain("email hello@mawica.com before deleting your account");
    expect(out).not.toMatch(/go on sale|open when/);
  });
});

describe("Release B: Plus pricing and membership surfaces", () => {
  const offer: Offer = membershipOffer();
  const view = (status: MembershipStatus, o: { purchasesOpen?: boolean; checkoutId?: string | null; cancelled?: boolean } = {}) =>
    text(<MembershipView offer={offer} checkoutId={o.checkoutId ?? null} cancelled={o.cancelled ?? false} purchasesOpen={o.purchasesOpen ?? true} initialStatus={status} />);
  const plus = (o: Partial<NonNullable<MembershipStatus["subscription"]>> = {}): MembershipStatus => ({
    subscription: { plan: "plus", interval: "month", state: "ACTIVE", paidThrough: "2027-01-02T00:00:00.000Z", cancelAtPeriodEnd: false, graceEndsAt: null, ...o }, change: null,
  });
  const free: MembershipStatus = { subscription: null, change: null };

  it("monthly and annual in one AUD format with the renewal, cancellation, GST and Terms lines", () => {
    expect(offer.plus).toMatchObject({ monthly: "AUD 10.00", annual: "AUD 60.00", annualMonths: 6, sends: 50, premium: 5 });
    const out = view(free);
    expect(out).toContain("AUD 10.00 a month, or AUD 60.00 a year (the price of 6 months).");
    expect(out).toContain("Monthly, AUD 10.00");
    expect(out).toContain("Annual, AUD 60.00");
    expect(out).toContain("50 card sends a month, including 5 premium. Annual members get the same allowance each month.");
    expect(out).toContain("Plus renews automatically at the same price until you cancel.");
    expect(out).toContain("keep Plus until the end of the period you've paid for.");
    expect(out).toContain("No GST is charged: Mawica is not registered for GST.");
    expect(html(<MembershipView offer={offer} checkoutId={null} cancelled={false} initialStatus={free} />)).toContain('href="/terms"');
  });
  it("O-10: no other plan is named or promised anywhere in the app", () => {
    expect(view(free)).not.toMatch(/Corporate|Unlimited|Event|coming later/);
    const offenders = walk("src").filter((f) => /\.(tsx?|md)$/.test(f)).filter((f) => /plans are coming later|coming later\b|Corporate and Unlimited/i.test(readFileSync(f, "utf8")));
    expect(offenders).toEqual([]);
    expect(Object.keys(offer).sort()).toEqual(["free", "plus"]);
  });
  it("the wallet's Plus teaser makes no scheduling promise (scheduled delivery stays disabled)", () => {
    expect(text(<PlusOffer plusAvailable />)).not.toMatch(/schedul/i);
  });
  it("paused: no subscribe buttons, and a plain statement that the Free plan, cards and passes are unaffected", () => {
    const out = view(free, { purchasesOpen: false });
    expect(out).not.toMatch(/Monthly, AUD|Annual, AUD/);
    expect(out).toContain("New Plus memberships are paused for a short while. Your Free plan, cards and any premium passes are unaffected.");
  });
  it("O-3: cancellation and billing management stay reachable while purchases are paused", () => {
    const monthly = view(plus(), { purchasesOpen: false });
    expect(monthly).toContain("Cancel Plus (move to Free)");
    expect(monthly).toContain("Payment method and invoices");
    expect(monthly).not.toContain("Switch to annual"); // the one action that charges now
    expect(view(plus({ interval: "year" }), { purchasesOpen: false })).toContain("Switch to monthly (AUD 10.00/month, from your renewal)");
    expect(view(plus({ state: "CANCEL_SCHEDULED", cancelAtPeriodEnd: true }), { purchasesOpen: false })).toContain("Keep Plus");
    expect(view(plus({ state: "GRACE", graceEndsAt: "2026-12-20T00:00:00.000Z" }), { purchasesOpen: false })).toContain("Update payment method");
    // and the page itself follows the management gate, not the kill switch
    expect(read("src/app/(site)/account/membership/page.tsx")).toContain("if (!subscriptionManagementOpen()) notFound();");
  });
  it("the membership page renders with purchases paused (management open, switch closed)", async () => {
    session.user = USER; gate.billing = true;
    const page = await MembershipPage({ searchParams: Promise.resolve({}) });
    expect(findProp(page, "purchasesOpen")).toEqual([false]);
  });
  it("switching to annual is a two-step confirmation that says a prorated amount is charged today", () => {
    expect(view(plus())).toContain("Switch to annual (AUD 60.00/year)");
    const src = read("src/components/billing/MembershipView.tsx");
    expect(src).toContain('onClick={() => setConfirm("annual")}');
    expect(src).toContain("Confirm: switch to annual and pay today");
    expect(src).toContain("Today you pay {offer.plus.annual} less a credit for the unused part of your current month");
    expect(src.indexOf('setConfirm("annual")')).toBeLessThan(src.indexOf('change({ plan: "plus", interval: "year" })'));
  });
  it("after Plus Checkout: 'confirming' instead of the plan buttons until Stripe confirms (CX-6)", () => {
    const back = { ...free, checkout: { status: "OPEN" as const } };
    expect(awaitingCheckout(back, ORDER, false)).toBe(true);
    expect(awaitingCheckout(back, ORDER, true)).toBe(false); // the cancel return
    expect(awaitingCheckout({ ...free, checkout: { status: "EXPIRED" } }, ORDER, false)).toBe(false);
    expect(awaitingCheckout(back, null, false)).toBe(false);
    const out = view(back, { checkoutId: ORDER });
    expect(out).toContain("Confirming your payment… Plus starts as soon as Stripe confirms it. Please don't pay again.");
    expect(out).not.toMatch(/Monthly, AUD|Annual, AUD/);
    expect(view(plus({ state: "PENDING" }))).not.toMatch(/Monthly, AUD|Payment method and invoices/);
    expect(read("src/components/billing/MembershipView.tsx")).toContain("Stripe hasn&apos;t confirmed this payment yet.");
  });
});

describe("committed state: none of this is reachable in production", () => {
  it("every payment gate is closed", () => {
    for (const [name, on] of Object.entries(PAYMENT_GATES)) expect([name, on]).toEqual([name, false]);
  });
});

describe("WP-E receipts: the Stripe Customer carries the user's VERIFIED email (owner decision O-7)", () => {
  type Created = { accountId: string; email?: string; key: string };
  const created: Created[] = [];
  const gateway: StripeGateway = {
    async retrieveOwnAccount() { return { id: "acct_fake0000000000000", country: "AU", default_currency: "aud", charges_enabled: true }; }, // P2B
    async listPricesByLookupKey() { throw new Error("not used"); },
    async createCustomer({ accountId, email }, key) {
      created.push({ accountId, email, key });
      return { id: `cus_fake${created.length}${Date.now().toString(36)}`, object: "customer", livemode: false, email: email ?? null, metadata: { mawica_account_id: accountId } } as unknown as Stripe.Customer;
    },
    async createCheckoutSession() { throw new Error("not used"); },
    async retrieveCheckoutSession() { throw new Error("not used"); },
    async expireCheckoutSession() { throw new Error("not used"); },
    async retrieveSubscription() { throw new Error("not used"); },
    async retrieveInvoice() { throw new Error("not used"); },
    ...noSubscriptionWrites,
  };
  async function mkUser(emailVerified: boolean) {
    const id = crypto.randomUUID();
    const u = { id, email: `${id}@p2e.example.test`, emailVerified };
    await db.user.create({ data: { id, name: "", email: u.email, emailVerified } });
    const acc = await db.$transaction((tx) => ensureWallet(tx, u, new Date("2027-04-01T09:00:00.000Z")));
    return { u, accountId: acc.id };
  }
  beforeEach(() => { created.length = 0; __setStripeGatewayForTests(gateway); });
  afterEach(() => { __setStripeGatewayForTests(null); });
  afterAll(async () => { await db.$disconnect(); });

  it("receiptEmail: the verified sign-in email only", () => {
    expect(receiptEmail({ email: "a@b.example", emailVerified: true })).toBe("a@b.example");
    expect(receiptEmail({ email: " a@b.example ", emailVerified: true })).toBe("a@b.example");
    expect(receiptEmail({ email: "a@b.example", emailVerified: false })).toBeUndefined();
    for (const bad of ["", "nope", "a b@c.example", `${"x".repeat(250)}@b.example`]) expect(receiptEmail({ email: bad, emailVerified: true })).toBeUndefined();
  });
  it("a verified user's Customer is created with their email (same deterministic key); an unverified one without", async () => {
    const v = await mkUser(true);
    await ensureBillingCustomer(v.u);
    expect(created).toEqual([{ accountId: v.accountId, email: v.u.email, key: customerIdempotencyKey(v.accountId) }]);
    const n = await mkUser(false);
    await ensureBillingCustomer(n.u);
    expect(created[1]).toEqual({ accountId: n.accountId, email: undefined, key: customerIdempotencyKey(n.accountId) });
  });
  it("the gateway sends the email field and nothing else personal (no name, address or phone)", () => {
    const gw = read("src/modules/billing/stripe-gateway.ts");
    const call = code(gw.slice(gw.indexOf("async createCustomer("), gw.indexOf("async createCheckoutSession(")));
    expect(call).toContain("...(email ? { email } : {})");
    expect(call).not.toMatch(/\bname:|address|phone|shipping/);
  });
  it("email changes: Mawica has no change-email flow, so the address set at creation cannot go stale (documented gap if one is added)", () => {
    const route = read("src/app/api/auth/[...all]/route.ts");
    expect(route).toMatch(/change-email/);
    expect(walk("src").filter((f) => /changeEmail|updateEmail|change-email/.test(code(readFileSync(f, "utf8"))) && !f.endsWith(path.join("auth", "[...all]", "route.ts")))).toEqual([]);
  });
});
