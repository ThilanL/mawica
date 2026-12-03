import type { Metadata } from "next";
import { connection } from "next/server";
import { Suspense } from "react";
import { CreateWizard } from "@/components/create/CreateWizard";
import { getSessionUser } from "@/modules/auth/session";
import { SandboxModeBanner } from "@/components/billing/SandboxModeBanner";
import { premiumCheckoutOpen, prepareStagingSandbox, stagingSandboxModeFor, stagingUserAllowed } from "@/modules/billing/purchase-gate";

export const metadata: Metadata = { title: "Create a card | mawica.", description: "Choose a card, add a name and a message, then share it by link, WhatsApp or QR code.", alternates: { canonical: "/create" } };

export default function CreatePage() {
  // E2B: false in committed code (gates off), so the wizard never offers a purchase. Outside staging the page stays prerendered.
  if (process.env.MAWICA_DEPLOY_ENV !== "staging") return <CreateWizard purchaseEnabled={premiumCheckoutOpen()} />;
  // C-2: staging (MAWICA_DEPLOY_ENV=staging at build AND run time) decides per request, for allowlisted test users only.
  return (
    <Suspense fallback={<CreateWizard purchaseEnabled={false} />}>
      <StagingCreate />
    </Suspense>
  );
}

async function StagingCreate() {
  await connection();
  await prepareStagingSandbox();
  const user = premiumCheckoutOpen() ? await getSessionUser() : null;
  const wizard = <CreateWizard purchaseEnabled={premiumCheckoutOpen() && stagingUserAllowed(user)} />;
  if (!stagingSandboxModeFor(user)) return wizard;
  return <><div className="mx-auto w-full max-w-3xl px-5 pt-6"><SandboxModeBanner /></div>{wizard}</>;
}
