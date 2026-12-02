import type { Metadata } from "next";
import { PurchaseCancelled } from "@/components/billing/PurchaseResult";
import { purchasePageOrder, shell } from "../guard";

export const metadata: Metadata = { title: "Checkout cancelled | mawica.", robots: { index: false, follow: false } };
// Reads the session at request time; never cached or prerendered.
export const instant = false;

/** "Back" from Stripe Checkout. The order stays PENDING until its session expires; "Try again" resumes it while it is open. */
export default async function PurchaseCancelledPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const orderId = await purchasePageOrder(searchParams, "cancelled");
  return (
    <main className={shell}>
      <div className="mx-auto w-full max-w-xl"><PurchaseCancelled orderId={orderId} /></div>
    </main>
  );
}
