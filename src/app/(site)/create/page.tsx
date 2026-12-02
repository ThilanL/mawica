import type { Metadata } from "next";
import { CreateWizard } from "@/components/create/CreateWizard";
import { premiumCheckoutOpen } from "@/modules/billing/purchase-gate";

export const metadata: Metadata = { title: "Create a card | mawica.", description: "Choose a card, add a name and a message, then share it by link, WhatsApp or QR code.", alternates: { canonical: "/create" } };

export default function CreatePage() {
  // E2B: false in committed code (gates off), so the wizard never offers a purchase.
  return <CreateWizard purchaseEnabled={premiumCheckoutOpen()} />;
}
