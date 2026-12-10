import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

// P2E: the free journey (sign up, create a card, send it) must render IDENTICALLY while every payment gate is closed, which is the
// committed state. Text only (no screenshots): each step is rendered to static markup and (1) pinned by a snapshot, so any change to
// the free journey's markup shows up in review, (2) rendered again with every runtime purchase setting switched "on", which must change
// nothing because the code gates stay closed, and (3) searched for any paid wording or control.

const session = vi.hoisted(() => ({ user: null as null | { id: string; email: string; emailVerified: boolean } }));
vi.mock("@/modules/auth/session", () => ({ getSessionUser: async () => session.user, getRequestUser: async () => session.user }));
vi.mock("next/server", async (importActual) => ({ ...(await importActual<typeof import("next/server")>()), connection: async () => undefined }));
vi.mock("next/navigation", async (importActual) => ({ ...(await importActual<typeof import("next/navigation")>()), useRouter: () => ({ push: () => {}, replace: () => {}, refresh: () => {} }) }));

import SignInPage from "@/app/(site)/sign-in/page";
import CreatePage from "@/app/(site)/create/page";
import WalletPage from "@/app/(site)/account/wallet/page";
import MembershipPage from "@/app/(site)/account/membership/page";
import SuccessPage from "@/app/(site)/account/purchase/success/page";
import { SignInForm } from "@/components/auth/SignInForm";
import { CreateWizard, Published, StandardPublish } from "@/components/create/CreateWizard";
import { PlusOffer, PurchaseHelp, WalletView } from "@/components/wallet/WalletView";
import { PAYMENT_GATES } from "@/modules/billing/flags";
import { premiumBillingAvailable, premiumCheckoutOpen, subscriptionCheckoutOpen, subscriptionManagementOpen } from "@/modules/billing/purchase-gate";
import { SCHEDULING_GATES } from "@/modules/scheduling/flags";

const USER = { id: "5d0e8f8e-3c11-4c52-9b7d-0b6b0b2f7a10", email: "free@example.test", emailVerified: true };
const html = (el: unknown) => renderToStaticMarkup(el as React.ReactElement);
const noop = () => {};
const thrown = async (p: Promise<unknown>) => { try { await p; return null; } catch (e) { return String((e as { digest?: string }).digest ?? e); } };
function findProp(node: unknown, prop: string, out: unknown[] = []): unknown[] {
  if (Array.isArray(node)) { for (const c of node) findProp(c, prop, out); return out; }
  if (!node || typeof node !== "object" || !("props" in node)) return out;
  const props = (node as { props: Record<string, unknown> }).props;
  if (prop in props) out.push(props[prop]);
  findProp(props.children, prop, out);
  return out;
}

/** Every runtime switch an operator could flip. None of them may open anything while the code gates are closed. */
const ALL_RUNTIME_ON = { MAWICA_NEW_PURCHASES: "open", MAWICA_DEPLOY_ENV: "local", NODE_ENV: "development", STRIPE_SECRET_KEY: "rk_test_" + "x".repeat(24) };

/** The free journey, step by step: sign up (sign-in page and form), create (the wizard and the member publish step), send (share). */
async function freeJourney(): Promise<Record<string, string>> {
  session.user = USER;
  const wallet = (await WalletPage()) as React.ReactElement;
  return {
    signUpPage: html(SignInPage()),
    signUpForm: html(<SignInForm />),
    createPage: html(CreatePage()),
    createWizard: html(<CreateWizard />),
    publishWithCardsLeft: html(<StandardPublish member={{ state: "member", cards: 7, premium: 1, passes: 0, monthsAhead: 0 }} busy={false} onEdit={noop} onPublish={noop} onSignIn={noop} />),
    publishOutOfCards: html(<StandardPublish member={{ state: "member", cards: 0, premium: 0, passes: 0, monthsAhead: 0 }} busy={false} onEdit={noop} onPublish={noop} onSignIn={noop} />),
    publishAsGuest: html(<StandardPublish member={{ state: "guest" }} busy={false} onEdit={noop} onPublish={noop} onSignIn={noop} />),
    send: html(<Published slug="free-card-0001" url="https://www.mawica.com/c/free-card-0001" recipient="Ana" premiumRemaining={1} onAnother={noop} />),
    walletPage: html(wallet),
    walletProps: JSON.stringify({ purchaseEnabled: findProp(wallet, "purchaseEnabled"), plusAvailable: findProp(wallet, "plusAvailable"), purchasePaused: findProp(wallet, "purchasePaused") }),
  };
}

afterEach(() => { vi.unstubAllEnvs(); session.user = null; });

describe("P2E free journey with every gate closed (committed state)", () => {
  it("every payment and scheduling code gate is closed, so every derived gate is closed", () => {
    for (const [name, on] of Object.entries(PAYMENT_GATES)) expect([name, on]).toEqual([name, false]);
    expect(SCHEDULING_GATES.newSchedules).toBe(false);
    for (const [k, v] of Object.entries(ALL_RUNTIME_ON)) vi.stubEnv(k, v);
    expect([premiumCheckoutOpen(), premiumBillingAvailable(), subscriptionCheckoutOpen(), subscriptionManagementOpen()]).toEqual([false, false, false, false]);
  });

  it("renders exactly as pinned (sign up, create, send)", async () => {
    const steps = await freeJourney();
    for (const [step, markup] of Object.entries(steps)) expect(markup, step).toMatchSnapshot(step);
  });

  it("renders identically when every runtime purchase setting is switched on: the closed code gates win", async () => {
    const closed = await freeJourney();
    for (const [k, v] of Object.entries(ALL_RUNTIME_ON)) vi.stubEnv(k, v);
    expect(await freeJourney()).toEqual(closed);
  });

  it("shows no price, purchase, membership, pause or payment wording anywhere in the journey", async () => {
    const steps = await freeJourney();
    for (const [step, markup] of Object.entries(steps)) {
      if (step === "walletProps") continue; // prop names, checked below
      const text = markup.replace(/<[^>]+>/g, " ");
      expect(text, step).not.toMatch(/AUD|A\$|\$\d|GST|Stripe|premium pass|Buy |Plus\b|subscri|membership|paused|checkout|receipt|coming later|coming soon/i);
    }
    expect(JSON.parse(steps.walletProps)).toEqual({ purchaseEnabled: [false], plusAvailable: [false], purchasePaused: [false] });
  });

  it("the wallet's paid sections render nothing for a free member", () => {
    expect(html(<PlusOffer plusAvailable={false} />)).toBe("");
    expect(html(<PurchaseHelp show={false} />)).toBe("");
    expect(html(<WalletView />)).toBe(html(<WalletView purchaseEnabled={false} plusAvailable={false} purchasePaused={false} />));
  });

  it("every paid page stays a 404 for a signed-in free member", async () => {
    session.user = USER;
    expect(await thrown(MembershipPage({ searchParams: Promise.resolve({}) }))).toMatch(/404/);
    expect(await thrown(SuccessPage({ searchParams: Promise.resolve({ order: "3f2b8c1e-4d5a-4b6c-8d7e-9f0a1b2c3d4e" }) }))).toMatch(/404/);
  });
});
