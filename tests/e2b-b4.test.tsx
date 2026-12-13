import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// E2B phase B4: purchase return pages and the gated "Buy a premium pass" entry points. Text-only checks (no screenshots): server pages
// are called directly and their output rendered to static markup; the browser purchase helper runs against a stubbed fetch and storage.

const session = vi.hoisted(() => ({ user: null as null | { id: string; email: string; emailVerified: boolean } }));
vi.mock("@/modules/auth/session", () => ({ getSessionUser: async () => session.user, getRequestUser: async () => session.user }));
vi.mock("next/server", async (importActual) => ({ ...(await importActual<typeof import("next/server")>()), connection: async () => undefined })); // pages await connection() (request time only)
vi.mock("next/navigation", async (importActual) => ({ ...(await importActual<typeof import("next/navigation")>()), useRouter: () => ({ push: () => {}, replace: () => {}, refresh: () => {} }) }));
const gate = vi.hoisted(() => ({ forceOpen: false }));
vi.mock("@/modules/billing/purchase-gate", async (importActual) => {
  const actual = await importActual<typeof import("@/modules/billing/purchase-gate")>();
  return {
    ...actual,
    premiumCheckoutOpen: () => gate.forceOpen || actual.premiumCheckoutOpen(),
    premiumBillingAvailable: () => gate.forceOpen || actual.premiumBillingAvailable(),
    newPurchasesOpen: () => gate.forceOpen || actual.newPurchasesOpen(),
  };
});

import SuccessPage from "@/app/(site)/account/purchase/success/page";
import CancelledPage from "@/app/(site)/account/purchase/cancelled/page";
import WalletPage from "@/app/(site)/account/wallet/page";
import CreatePage from "@/app/(site)/create/page";
import { BuyPremiumPass } from "@/components/billing/BuyPremiumPass";
import { PurchaseCancelled, PurchaseSuccess, cancelledViewFor } from "@/components/billing/PurchaseResult";
import { PASS_PRICE_LABEL, PURCHASE_KEY, isStripeCheckoutUrl, readAttempt, startPremiumPurchase } from "@/components/billing/purchase";
import { CreateWizard } from "@/components/create/CreateWizard";
import { premiumPublishSource } from "@/components/billing/premium-source";
import { PassesLine } from "@/components/wallet/WalletView";
import { SchedulePanel } from "@/components/schedule/SchedulePanel";
import { CATALOGUE } from "@/modules/billing/catalogue";
import { PAYMENT_GATES } from "@/modules/billing/flags";

const ORDER = "3f2b8c1e-4d5a-4b6c-8d7e-9f0a1b2c3d4e";
const USER = { id: "7c9e6679-7425-40de-944b-e07fc1f90ae7", email: "b4@example.test", emailVerified: true };
const params = (o: Record<string, string>) => Promise.resolve(o);
const html = (el: unknown) => renderToStaticMarkup(el as React.ReactElement);
/** next/navigation throws for notFound() and redirect(); the digest says which. */
const thrown = async (p: Promise<unknown>) => { try { await p; return null; } catch (e) { return String((e as { digest?: string }).digest ?? e); } };

/** Every value of `prop` in a React element tree (walks props.children only; no rendering). */
function findProp(node: unknown, prop: string, out: unknown[] = []): unknown[] {
  if (Array.isArray(node)) { for (const c of node) findProp(c, prop, out); return out; }
  if (!node || typeof node !== "object" || !("props" in node)) return out;
  const props = (node as { props: Record<string, unknown> }).props;
  if (prop in props) out.push(props[prop]);
  findProp(props.children, prop, out);
  return out;
}

beforeEach(() => { session.user = null; gate.forceOpen = false; });

describe("committed state: purchasing is closed everywhere", () => {
  it("both gates are off", () => {
    expect(PAYMENT_GATES.checkout).toBe(false);
    expect(PAYMENT_GATES.premiumPurchases).toBe(false);
  });
  it("the success and cancelled pages are 404 to everyone, signed in or not", async () => {
    for (const user of [null, USER]) {
      session.user = user;
      expect(await thrown(SuccessPage({ searchParams: params({ order: ORDER }) }))).toMatch(/404/);
      expect(await thrown(CancelledPage({ searchParams: params({ order: ORDER }) }))).toMatch(/404/);
    }
  });
  it("the wallet and create pages pass purchaseEnabled=false, so no buy button can render", async () => {
    session.user = USER;
    const wallet = (await WalletPage()) as React.ReactElement;
    expect(findProp(wallet, "purchaseEnabled")).toEqual([false]);
    expect(((CreatePage() as React.ReactElement).props as { purchaseEnabled: boolean }).purchaseEnabled).toBe(false);
    expect(html(<CreateWizard />)).not.toMatch(/Buy a premium pass/);
  });
});

describe("with the gate open (test seam)", () => {
  beforeEach(() => { gate.forceOpen = true; });
  it("a malformed or missing order id is 404; a visitor is sent to sign in and brought back", async () => {
    session.user = USER;
    expect(await thrown(SuccessPage({ searchParams: params({ order: "not-a-uuid" }) }))).toMatch(/404/);
    expect(await thrown(SuccessPage({ searchParams: params({}) }))).toMatch(/404/);
    session.user = null;
    const r = await thrown(SuccessPage({ searchParams: params({ order: ORDER }) }));
    expect(r).toMatch(/NEXT_REDIRECT/);
    expect(r).toContain(`/sign-in?next=${encodeURIComponent(`/account/purchase/success?order=${ORDER}`)}`);
  });
  it("the success page starts by confirming, and never claims a pass before the status API says so", async () => {
    session.user = USER;
    const out = html(await SuccessPage({ searchParams: params({ order: ORDER }) }));
    expect(out).toContain("Confirming your payment…");
    expect(out).not.toMatch(/added|pass is set aside/i);
  });
  it("the cancelled page makes no payment claim until it has checked the verified order status", async () => {
    session.user = USER;
    const out = html(await CancelledPage({ searchParams: params({ order: ORDER }) }));
    expect(out).toContain("Checkout cancelled");
    expect(out).toContain("Checking this order…");
    expect(out).not.toMatch(/No payment was taken|Nothing was charged|already paid/);
  });
  it("the create and wallet pages enable the purchase offer", async () => {
    expect(((CreatePage() as React.ReactElement).props as { purchaseEnabled: boolean }).purchaseEnabled).toBe(true);
    session.user = USER;
    expect(findProp(await WalletPage(), "purchaseEnabled")).toEqual([true]);
  });
});

describe("wording (text only)", () => {
  it("the buy button shows the final AUD price from the catalogue and makes no 'free' claim", () => {
    const cents = CATALOGUE.find((e) => e.code === "premium_card")!.amountCents;
    expect(PASS_PRICE_LABEL).toBe(`AUD ${(cents / 100).toFixed(2)}`);
    const out = html(<BuyPremiumPass body={{ purpose: "general" }} />);
    expect(out).toContain("Buy a premium pass (AUD 2.99)");
    expect(out).toContain("Paid securely with Stripe.");
    for (const f of ["BuyPremiumPass.tsx", "PurchaseResult.tsx", "purchase.ts"]) expect(read(`src/components/billing/${f}`)).not.toMatch(/\bfree\b/i);
  });
  it("initial renders of the result views", () => {
    expect(html(<PurchaseSuccess orderId={ORDER} />)).toContain("This usually takes a few seconds.");
    expect(html(<PurchaseCancelled orderId={ORDER} />)).toContain("Checking this order…");
  });
  it("the cancelled page's message follows only the verified order status", () => {
    expect(cancelledViewFor({ status: "PENDING" })).toBe("pending"); // "No payment has been confirmed", never "no payment was taken"
    for (const st of ["EXPIRED", "FAILED"]) expect(cancelledViewFor({ status: st })).toBe("closed");
    for (const st of ["PAID", "PARTIALLY_REFUNDED", "REFUNDED", "DISPUTED"]) expect(cancelledViewFor({ status: st })).toBe("paid");
    for (const st of ["missing", "error"] as const) expect(cancelledViewFor(st)).toBe("unknown");
    expect(cancelledViewFor({ status: "SOMETHING_NEW" })).toBe("unknown");
    const src = read("src/components/billing/PurchaseResult.tsx");
    const block = (k: string) => src.slice(src.indexOf(`{view.kind === "${k}" && <>`), src.indexOf("</>}", src.indexOf(`{view.kind === "${k}" && <>`)));
    const cancelled = src.slice(src.indexOf("export function PurchaseCancelled"));
    const cblock = (k: string) => cancelled.slice(cancelled.indexOf(`{view.kind === "${k}" && <>`), cancelled.indexOf("</>}", cancelled.indexOf(`{view.kind === "${k}" && <>`)));
    expect(cblock("pending")).toContain("No payment has been confirmed for this order.");
    expect(cblock("pending")).not.toContain("No payment was taken");
    expect(cblock("closed")).toContain("No payment was taken");
    expect(cblock("paid")).toContain("already paid");
    expect(cblock("unknown")).toContain("couldn&rsquo;t check this order");
    expect(block("paid")).toContain("Publish that card without changes to use it.");
  });
  it("after a paid card purchase, editing the card explains the reservation and offers the paid version back (policy unchanged)", () => {
    const wiz = read("src/components/create/CreateWizard.tsx");
    expect(wiz).toMatch(/return !!o\?\.passGranted && o\.status === "PAID";/); // guidance only for a verified, granted purchase
    expect(wiz).toContain("Publish it without changes to use the pass. If you change it, the pass stays set aside for the original version until 7 days after purchase, then works for any premium card.");
    expect(wiz).toContain("so the pass can&rsquo;t be used for this version");
    expect(wiz).toMatch(/Go back to the version you paid for/);
    expect(wiz).toMatch(/idemKey\.current = reserved && unchangedSincePurchase\(\) \? reserved\.key : null;/);
    // the engine rules are untouched: no wallet or pass code in the wizard
    expect(wiz).not.toMatch(/@\/modules\/wallet|intentRef|releaseEarmark/);
  });
});

describe("bought passes are visible and usable in the UI (display only; the engine decides spending)", () => {
  it("publish source follows the engine's spend order: this card's pass, then allowance, then a pass for any card", () => {
    expect(premiumPublishSource({ cards: 5, premium: 1, passes: 1 }, true)).toBe("this-card-pass");
    expect(premiumPublishSource({ cards: 5, premium: 1, passes: 1 }, false)).toBe("allowance");
    expect(premiumPublishSource({ cards: 0, premium: 1, passes: 1 }, false)).toBe("pass"); // a pass needs no card credit
    expect(premiumPublishSource({ cards: 5, premium: 0, passes: 2 }, false)).toBe("pass");
    expect(premiumPublishSource({ cards: 5, premium: 0, passes: 0 }, false)).toBe("none");
    expect(premiumPublishSource({ cards: 0, premium: 1, passes: 0 }, false)).toBe("none");
  });
  it("the schedule panel counts passes and sends this card's purchase key so its earmarked pass is used", () => {
    const card = { templateKey: "lumis-wish", recipientName: "R", senderName: "S", message: "m", musicTrackId: "x" };
    const out = (p: Partial<Parameters<typeof SchedulePanel>[0]>) => html(<SchedulePanel card={card} premium cards={0} premiumCredits={0} monthsAhead={1} onEditCard={() => {}} {...p} />);
    expect(out({})).toContain("no premium credits or passes left");
    expect(out({ passes: 1 })).toContain("Scheduling reserves <strong>1 premium pass</strong>");
    expect(out({ passes: 1 })).not.toContain("role=\"alert\"");
    expect(out({ reservedKey: "k".repeat(20) })).toContain("the premium pass you bought for this card");
    expect(out({ cards: 3, premiumCredits: 1 })).toContain("1 card and 1 premium credit");
    expect(read("src/components/schedule/SchedulePanel.tsx")).toContain("idem.current ??= reservedKey ?? crypto.randomUUID();");
  });
  it("the wallet lists bought passes and says which are set aside for a card", () => {
    expect(html(<PassesLine passes={0} forAnyCard={0} />)).toBe("");
    expect(html(<PassesLine passes={1} forAnyCard={1} />)).toContain("1 premium pass</strong> you bought");
    expect(html(<PassesLine passes={1} forAnyCard={0} />)).toContain("set aside for the card you were making");
    expect(html(<PassesLine passes={3} forAnyCard={1} />)).toContain("2 are set aside");
  });
  it("with nothing left, the publish step offers a card purchase only behind purchaseEnabled, with the key saved in the draft", () => {
    const wiz = read("src/components/create/CreateWizard.tsx");
    expect(wiz).toMatch(/buy=\{purchaseEnabled && !needPass \? <BuyPremiumPass body=\{\(\) => \(\{ purpose: "card", publishKey: \(idemKey\.current \?\?= crypto\.randomUUID\(\)\) \}\)\} beforeLeave=\{\(\) => saveDraft\(idemKey\.current \?\? undefined\)\} \/> : !purchaseEnabled && purchasePaused \? <PurchasesPausedNote \/> : null\}/);
    expect(wiz).toMatch(/none \? \(buy \?\? <Button disabled>No premium credit available<\/Button>\)/);
    expect(wiz).toContain("passes: j.wallet.premium.passesForAnyCard ?? 0");
    const buy = read("src/components/billing/BuyPremiumPass.tsx");
    expect(buy.indexOf("typeof body === \"function\" ? body() : body")).toBeLessThan(buy.indexOf("beforeLeave?.()")); // key chosen before the draft is saved
  });
});

const read = (p: string) => readFileSync(path.resolve(__dirname, "..", p), "utf8");

describe("entry points are gated in the components", () => {
  it("the wallet buy button and the publish-flow offer render only behind purchaseEnabled", () => {
    expect(read("src/components/wallet/WalletView.tsx")).toMatch(/\{purchaseEnabled && <div[^>]*><BuyPremiumPass body=\{\{ purpose: "general" \}\}/);
    const wiz = read("src/components/create/CreateWizard.tsx");
    expect(wiz).toMatch(/\{purchaseEnabled && needPass && step === "preview" && \(/);
    expect(wiz).toMatch(/if \(purchaseEnabled && idemKey\.current\) setNeedPass\(idemKey\.current\)/);
    expect(wiz).toMatch(/body=\{\{ purpose: "card", publishKey: needPass \}\}/);
    // the draft saved before Checkout carries the publish key, and restoring it reuses that key (so the earmarked pass is used)
    expect(wiz).toMatch(/beforeLeave=\{\(\) => saveDraft\(needPass\)\}/);
    expect(wiz).toMatch(/idemKey\.current = d\.publishKey;/);
  });
  it("browser billing code imports no server, billing, pricing or Stripe module", () => {
    for (const f of readdirSync(path.resolve(__dirname, "../src/components/billing"))) {
      expect(read(`src/components/billing/${f}`)).not.toMatch(/@\/modules\/|@\/lib\/|from "stripe"|price_|rk_|sk_/);
    }
  });
});

describe("browser purchase helper", () => {
  const store = new Map<string, string>();
  const navigate = vi.fn<(u: string) => void>();
  let responses: { status: number; body: unknown }[];
  const sent: { key: string | null; body: unknown }[] = [];
  beforeEach(() => {
    store.clear(); navigate.mockReset(); sent.length = 0; responses = [];
    vi.stubGlobal("window", { sessionStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v), removeItem: (k: string) => store.delete(k) } });
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      sent.push({ key: new Headers(init.headers).get("Idempotency-Key"), body: JSON.parse(String(init.body)) });
      const r = responses.shift()!;
      return new Response(JSON.stringify(r.body), { status: r.status });
    });
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  it("accepts only https://checkout.stripe.com", () => {
    expect(isStripeCheckoutUrl("https://checkout.stripe.com/c/pay/cs_test_x")).toBe(true);
    for (const bad of ["http://checkout.stripe.com/c", "https://checkout.stripe.com.evil.example/c", "https://evil.example/c", "https://u:p@checkout.stripe.com/c", "javascript:alert(1)", "", null, 5]) {
      expect(isStripeCheckoutUrl(bad)).toBe(false);
    }
  });
  it("navigates to Checkout and remembers the attempt for resume", async () => {
    responses = [{ status: 201, body: { orderId: ORDER, checkoutUrl: "https://checkout.stripe.com/c/pay/cs_test_x" } }];
    expect(await startPremiumPurchase({ purpose: "card", publishKey: "k".repeat(20) }, { navigate })).toBeNull();
    expect(navigate).toHaveBeenCalledWith("https://checkout.stripe.com/c/pay/cs_test_x");
    expect(sent[0].body).toEqual({ purpose: "card", publishKey: "k".repeat(20) });
    expect(sent[0].key).toMatch(/^[A-Za-z0-9_-]{16,64}$/);
    expect(readAttempt()).toEqual({ orderId: ORDER, key: sent[0].key, body: { purpose: "card", publishKey: "k".repeat(20) } });
    expect(JSON.parse(store.get(PURCHASE_KEY)!)).not.toHaveProperty("checkoutUrl");
  });
  it("refuses to navigate anywhere but Stripe even if the server said so", async () => {
    responses = [{ status: 201, body: { orderId: ORDER, checkoutUrl: "https://evil.example/pay" } }];
    expect(await startPremiumPurchase({ purpose: "general" }, { navigate })).toBe("Purchases are temporarily unavailable.");
    expect(navigate).not.toHaveBeenCalled();
  });
  it("resume reuses the same key and body; an ended order starts once more with a new key", async () => {
    responses = [{ status: 409, body: { code: "ORDER_CLOSED", error: "This purchase has ended. Please start again." } }, { status: 201, body: { orderId: ORDER, checkoutUrl: "https://checkout.stripe.com/c/pay/cs_test_y" } }];
    const resume = { orderId: ORDER, key: "r".repeat(24), body: { purpose: "general" as const } };
    expect(await startPremiumPurchase(resume.body, { resume, navigate })).toBeNull();
    expect(sent.map((s) => s.key)[0]).toBe("r".repeat(24));
    expect(sent[1].key).not.toBe("r".repeat(24));
    expect(sent).toHaveLength(2);
    expect(navigate).toHaveBeenCalledOnce();
  });
  it("shows the server's short message for refusals, and plain messages otherwise", async () => {
    responses = [{ status: 409, body: { code: "TOO_MANY_PENDING_ORDERS", error: "You have unfinished purchases. Complete or wait for them to expire first." } }];
    expect(await startPremiumPurchase({ purpose: "general" }, { navigate })).toMatch(/unfinished purchases/);
    responses = [{ status: 404, body: { error: "Not found" } }];
    expect(await startPremiumPurchase({ purpose: "general" }, { navigate })).toBe("Premium passes can't be bought right now.");
    responses = [{ status: 500, body: {} }];
    expect(await startPremiumPurchase({ purpose: "general" }, { navigate })).toBe("Something went wrong. Please try again.");
    expect(navigate).not.toHaveBeenCalled();
  });
});
