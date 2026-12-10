import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// E3: the customer-facing membership page. Text-only checks (no screenshots): server pages are called directly and rendered to static
// markup; the browser helper runs against a stubbed fetch and storage; the view's wording is checked through its pure describer.

const session = vi.hoisted(() => ({ user: null as null | { id: string; email: string; emailVerified: boolean } }));
vi.mock("next/server", async (importActual) => ({ ...(await importActual<typeof import("next/server")>()), connection: async () => undefined })); // pages await connection() (request time only)
vi.mock("@/modules/auth/session", () => ({ getSessionUser: async () => session.user, getRequestUser: async () => session.user }));
const gate = vi.hoisted(() => ({ forceOpen: false }));
vi.mock("@/modules/billing/purchase-gate", async (importActual) => {
  const actual = await importActual<typeof import("@/modules/billing/purchase-gate")>();
  return {
    ...actual,
    subscriptionCheckoutOpen: () => gate.forceOpen || actual.subscriptionCheckoutOpen(),
    subscriptionManagementOpen: () => gate.forceOpen || actual.subscriptionManagementOpen(),
    newPurchasesOpen: () => gate.forceOpen || actual.newPurchasesOpen(),
  };
});

import MembershipPage from "@/app/(site)/account/membership/page";
import { MembershipView, describeMembership } from "@/components/billing/MembershipView";
import { SUBSCRIBE_KEY, isStripePortalUrl, keepMembership, openBillingPortal, requestChange, startSubscription, withdrawChange, type MembershipStatus } from "@/components/billing/membership";
import { CATALOGUE } from "@/modules/billing/catalogue";
import { PAYMENT_GATES } from "@/modules/billing/flags";
import { membershipOffer } from "@/modules/billing/membership-offer";

const USER = { id: "7c9e6679-7425-40de-944b-e07fc1f90ae7", email: "e3@example.test", emailVerified: true };
const CHECKOUT = "3f2b8c1e-4d5a-4b6c-8d7e-9f0a1b2c3d4e";
const params = (o: Record<string, string>) => Promise.resolve(o);
const html = (el: unknown) => renderToStaticMarkup(el as React.ReactElement);
const thrown = async (p: Promise<unknown>) => { try { await p; return null; } catch (e) { return String((e as { digest?: string }).digest ?? e); } };
const read = (f: string) => readFileSync(path.resolve(__dirname, "..", f), "utf8");
/** Every value of `prop` in a React element tree (walks props.children only; no rendering). */
function findProp(node: unknown, prop: string, out: unknown[] = []): unknown[] {
  if (Array.isArray(node)) { for (const c of node) findProp(c, prop, out); return out; }
  if (!node || typeof node !== "object" || !("props" in node)) return out;
  const props = (node as { props: Record<string, unknown> }).props;
  if (prop in props) out.push(props[prop]);
  findProp(props.children, prop, out);
  return out;
}
const sub = (o: Partial<NonNullable<MembershipStatus["subscription"]>> = {}): MembershipStatus => ({
  subscription: { plan: "plus", interval: "month", state: "ACTIVE", paidThrough: "2027-01-02T00:00:00.000Z", cancelAtPeriodEnd: false, graceEndsAt: null, ...o },
  change: null,
});

beforeEach(() => { session.user = null; gate.forceOpen = false; });

describe("committed state: memberships are closed", () => {
  it("the checkout and subscriptions gates are off", () => {
    expect(PAYMENT_GATES.checkout).toBe(false);
    expect(PAYMENT_GATES.subscriptions).toBe(false);
  });
  it("the membership page is 404 to everyone, signed in or not, with or without a checkout id", async () => {
    for (const user of [null, USER]) {
      session.user = user;
      expect(await thrown(MembershipPage({ searchParams: params({}) }))).toMatch(/404/);
      expect(await thrown(MembershipPage({ searchParams: params({ checkout: CHECKOUT }) }))).toMatch(/404/);
    }
  });
  it("the account page links to the membership page only behind the gate", () => {
    const page = read("src/app/(site)/account/page.tsx");
    // C-2: behind the gate AND, in staging, only for an allowlisted test user (stagingUserAllowed is always true outside staging).
    expect(page).toContain("const membership = subscriptionManagementOpen() && stagingUserAllowed(user);");
    expect(page).toMatch(/\{membership && \(\s*<Link href="\/account\/membership"/);
  });
});

describe("gate open (sandbox window)", () => {
  it("a visitor is sent to sign in and brought back to the same checkout result", async () => {
    gate.forceOpen = true;
    expect(await thrown(MembershipPage({ searchParams: params({ checkout: CHECKOUT, cancelled: "1" }) }))).toContain(encodeURIComponent(`/account/membership?checkout=${CHECKOUT}&cancelled=1`));
    expect(await thrown(MembershipPage({ searchParams: params({ checkout: "not-a-uuid" }) }))).toContain(encodeURIComponent("/account/membership"));
  });
  it("a member gets the view with the catalogue offer; a malformed checkout id is ignored", async () => {
    gate.forceOpen = true; session.user = USER;
    const page = await MembershipPage({ searchParams: params({ checkout: "x'--" }) });
    expect(findProp(page, "checkoutId")).toEqual([null]);
    expect(findProp(page, "offer")).toEqual([membershipOffer()]);
    expect(html(<MembershipView offer={membershipOffer()} checkoutId={null} cancelled={false} />)).toContain("Checking your membership");
  });
});

describe("offer", () => {
  it("comes from the approved catalogue: Free and Plus only, AUD labels, and no other plan is named or promised (O-10)", () => {
    const o = membershipOffer();
    const month = CATALOGUE.find((e) => e.code === "plus_month")!;
    const year = CATALOGUE.find((e) => e.code === "plus_year")!;
    expect(o.plus).toMatchObject({ monthly: `AUD ${(month.amountCents / 100).toFixed(2)}`, annual: `AUD ${(year.amountCents / 100).toFixed(2)}`, annualMonths: 6, sends: 50, premium: 5 });
    expect(o.plus).toMatchObject({ monthly: "AUD 10.00", annual: "AUD 60.00" });
    expect(o.free).toEqual({ sends: 10, premium: 0 });
    expect(Object.keys(o).sort()).toEqual(["free", "plus"]);
    expect(JSON.stringify(o)).not.toMatch(/Corporate|Unlimited|Event/);
    expect(JSON.stringify(o)).not.toMatch(/price_|lookup|mawica_/);
  });
});

describe("what the member is told", () => {
  it("each state has its own text; nothing claims Plus before Stripe confirms it", () => {
    expect(describeMembership({ subscription: null, change: null })).toEqual({ plan: "Free", notices: [] });
    expect(describeMembership({ subscription: null, change: null, checkout: { status: "OPEN" } }, { cancelled: true }).notices[0].text).toMatch(/left checkout before paying/);
    expect(describeMembership({ subscription: null, change: null, checkout: { status: "EXPIRED" } }).notices[0].text).toMatch(/checkout has ended/);
    expect(describeMembership(sub({ state: "PENDING" })).notices[0].text).toMatch(/confirming your payment/);
    expect(describeMembership(sub())).toEqual({ plan: "Plus (monthly)", notices: [{ tone: "info", text: "Renews on 2 January 2027." }] });
    expect(describeMembership(sub({ state: "CANCEL_SCHEDULED", cancelAtPeriodEnd: true })).notices[0]).toEqual({ tone: "warn", text: "Plus ends on 2 January 2027. After that you're on Free." });
    expect(describeMembership(sub({ state: "GRACE", graceEndsAt: "2026-12-05T00:00:00.000Z" })).notices[0].text).toMatch(/by 5 December 2026 to keep Plus/);
    expect(describeMembership(sub({ state: "SUSPENDED" })).notices[0].text).toMatch(/paused/);
    expect(describeMembership(sub({ state: "RENEWAL_UNVERIFIED" })).notices[0].text).toMatch(/confirming your renewal/);
  });
  it("an open change is described by when it takes effect", () => {
    const base = sub({ interval: "year" });
    expect(describeMembership({ ...base, change: { id: "c", kind: "INTERVAL_CHANGE", status: "SCHEDULED", toPlan: "plus", toInterval: "month", effectiveMode: "AT_RENEWAL", submitted: true } }).notices[1].text).toMatch(/monthly billing at your next renewal on 2 January 2027/);
    expect(describeMembership({ ...sub(), change: { id: "c", kind: "INTERVAL_CHANGE", status: "AWAITING_SETTLEMENT", toPlan: "plus", toInterval: "year", effectiveMode: "IMMEDIATE", submitted: true } }).notices[1].text).toMatch(/once Stripe confirms the payment/);
  });
});

describe("browser membership helper", () => {
  const store = new Map<string, string>();
  const navigate = vi.fn<(u: string) => void>();
  let responses: { status: number; body: unknown }[];
  const sent: { url: string; method: string; key: string | null; body: unknown }[] = [];
  beforeEach(() => {
    store.clear(); navigate.mockReset(); sent.length = 0; responses = [];
    vi.stubGlobal("window", { sessionStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v), removeItem: (k: string) => store.delete(k) } });
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      sent.push({ url, method: String(init.method), key: new Headers(init.headers).get("Idempotency-Key"), body: init.body ? JSON.parse(String(init.body)) : undefined });
      const r = responses.shift()!;
      return new Response(JSON.stringify(r.body), { status: r.status });
    });
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  it("accepts only https://billing.stripe.com for the Portal", () => {
    expect(isStripePortalUrl("https://billing.stripe.com/p/session/test_x")).toBe(true);
    for (const u of ["http://billing.stripe.com/x", "https://billing.stripe.com.evil.test/x", "https://u:p@billing.stripe.com/x", "https://checkout.stripe.com/x", "javascript:alert(1)", 1]) expect(isStripePortalUrl(u)).toBe(false);
  });
  it("subscribe sends only plan and interval, navigates only to Checkout, and resumes with the same key", async () => {
    responses = [{ status: 201, body: { checkoutId: CHECKOUT, checkoutUrl: "https://checkout.stripe.com/c/pay/cs_test_x" } }, { status: 200, body: { checkoutId: CHECKOUT, checkoutUrl: "https://checkout.stripe.com/c/pay/cs_test_x" } }];
    expect(await startSubscription("year", { navigate })).toBeNull();
    expect(await startSubscription("year", { navigate })).toBeNull();
    expect(sent.map((s) => [s.url, s.method, s.body])).toEqual([["/api/billing/checkout/subscription", "POST", { plan: "plus", interval: "year" }], ["/api/billing/checkout/subscription", "POST", { plan: "plus", interval: "year" }]]);
    expect(sent[0].key).toBe(sent[1].key);
    expect(JSON.parse(store.get(SUBSCRIBE_KEY)!)).toEqual({ key: sent[0].key, interval: "year" });
    expect(navigate).toHaveBeenCalledTimes(2);
  });
  it("never navigates anywhere but Stripe; an ended checkout starts once more with a new key", async () => {
    responses = [{ status: 201, body: { checkoutUrl: "https://evil.example/pay" } }];
    expect(await startSubscription("month", { navigate })).toBe("Purchases are temporarily unavailable.");
    expect(navigate).not.toHaveBeenCalled();
    responses = [{ status: 409, body: { code: "CHECKOUT_CLOSED", error: "This checkout has ended. Please start again." } }, { status: 201, body: { checkoutUrl: "https://checkout.stripe.com/c/pay/cs_test_y" } }];
    expect(await startSubscription("month", { navigate })).toBeNull();
    expect(sent[1].key).not.toBe(sent[2].key);
    responses = [{ status: 409, body: { code: "ALREADY_SUBSCRIBED", error: "You already have a membership. Manage it from your account." } }];
    expect(await startSubscription("month", { navigate })).toBe("You already have a membership. Manage it from your account.");
  });
  it("change, withdraw, keep and Portal call their own routes and show the server's short refusal", async () => {
    responses = [{ status: 201, body: {} }, { status: 409, body: { code: "CHANGE_IN_PROGRESS", error: "A change to your membership is already being confirmed." } }, { status: 200, body: {} }, { status: 202, body: {} }, { status: 200, body: { url: "https://billing.stripe.com/p/session/test_x" } }, { status: 503, body: { code: "PORTAL_UNAVAILABLE", error: "Billing management is not available yet." } }, { status: 404, body: { error: "Not found" } }];
    expect(await requestChange({ plan: "free" }, "k".repeat(32))).toBeNull();
    expect(await requestChange({ plan: "plus", interval: "year" })).toBe("A change to your membership is already being confirmed.");
    expect(await withdrawChange(CHECKOUT)).toBeNull();
    expect(await keepMembership()).toBeNull();
    expect(await openBillingPortal({ navigate })).toBeNull();
    expect(navigate).toHaveBeenCalledWith("https://billing.stripe.com/p/session/test_x");
    expect(await openBillingPortal({ navigate })).toBe("Billing management is not available yet.");
    expect(await keepMembership()).toBe("Memberships can't be changed right now.");
    expect(sent.map((s) => `${s.method} ${s.url}`)).toEqual([
      "POST /api/billing/subscription/change", "POST /api/billing/subscription/change", `DELETE /api/billing/subscription/change/${CHECKOUT}`,
      "POST /api/billing/subscription/keep", "POST /api/billing/portal", "POST /api/billing/portal", "POST /api/billing/subscription/keep",
    ]);
    expect(sent[0]).toMatchObject({ key: "k".repeat(32), body: { plan: "free" } });
    expect(sent[1].key).toMatch(/^[0-9a-f-]{36}$/);
  });
  it("browser billing code imports no server, billing, pricing or Stripe module", () => {
    for (const f of readdirSync(path.resolve(__dirname, "../src/components/billing"))) {
      expect(read(`src/components/billing/${f}`)).not.toMatch(/@\/modules\/|@\/lib\/|from "stripe"|price_|rk_|sk_/);
    }
  });
});
