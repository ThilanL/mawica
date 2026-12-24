import type { Metadata } from "next";
import { connection } from "next/server";
import { Suspense } from "react";
import { CreateWizard } from "@/components/create/CreateWizard";
import { getSessionUser } from "@/modules/auth/session";
import { SandboxModeBanner } from "@/components/billing/SandboxModeBanner";
import { offeredVideoKeys } from "@/modules/templates/availability";
import { holowishPublishingOpen, holowishTesterAllowed, holowishUploadsOpen } from "@/modules/holowish/flags";
import { premiumBillingAvailable, premiumCheckoutOpen, prepareStagingSandbox, stagingSandboxModeFor, stagingUserAllowed } from "@/modules/billing/purchase-gate";

export const metadata: Metadata = { title: "Create a card | mawica.", description: "Choose a card, add a name and a message, then share it by link, WhatsApp or QR code.", alternates: { canonical: "/create" } };

/**
 * Decided on the server: held cards and (in public builds) unverified media rights never reach the page. Season windows are applied in
 * the browser (the page is prerendered and has no clock) and again on publish.
 */
const videoKeys = () => offeredVideoKeys();
/**
 * HW4-B5 / HW8-B: HoloWish is offered only where uploads AND publishing are open (explicitly enabled local test environments, and staging
 * for allowlisted testers only; never production: the private pilot account is told by its own session answer instead). Publishing is asked
 * first: it is always closed in production, so this prerendered page never reaches the pilot's end-date clock.
 */
const holowish = () => holowishPublishingOpen() && holowishUploadsOpen();

export default function CreatePage() {
  // E2B: false in committed code (gates off), so the wizard never offers a purchase. Outside staging the page stays prerendered.
  // P2C/P2E: purchasePaused (billing path configured, kill switch closed) is also false in committed code.
  if (process.env.MAWICA_DEPLOY_ENV !== "staging") return <CreateWizard purchaseEnabled={premiumCheckoutOpen()} purchasePaused={premiumBillingAvailable() && !premiumCheckoutOpen()} videoKeys={videoKeys()} holowish={holowish()} />;
  // C-2: staging (MAWICA_DEPLOY_ENV=staging at build AND run time) decides per request, for allowlisted test users only.
  return (
    <Suspense fallback={<CreateWizard purchaseEnabled={false} videoKeys={videoKeys()} />}>
      <StagingCreate />
    </Suspense>
  );
}

async function StagingCreate() {
  await connection();
  await prepareStagingSandbox();
  // HW8-B: the session is also read when HoloWish could be offered, so that only allowlisted staging testers ever see it.
  const user = premiumBillingAvailable() || holowish() ? await getSessionUser() : null;
  const allowed = stagingUserAllowed(user);
  const wizard = <CreateWizard purchaseEnabled={premiumCheckoutOpen() && allowed} purchasePaused={premiumBillingAvailable() && !premiumCheckoutOpen() && allowed} videoKeys={videoKeys()} holowish={holowish() && holowishTesterAllowed(user)} />;
  if (!stagingSandboxModeFor(user)) return wizard;
  return <><div className="mx-auto w-full max-w-3xl px-5 pt-6"><SandboxModeBanner /></div>{wizard}</>;
}
