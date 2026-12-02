import type { Metadata } from "next";
import { PurchaseSuccess } from "@/components/billing/PurchaseResult";
import { purchasePageOrder, shell } from "../guard";

export const metadata: Metadata = { title: "Payment | mawica.", robots: { index: false, follow: false } };
// Reads the session at request time; never cached or prerendered.
export const instant = false;

/** Stripe Checkout returns here. Never grants: it only shows the order status that the verified webhook sets. */
export default async function PurchaseSuccessPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const orderId = await purchasePageOrder(searchParams, "success");
  return (
    <main className={shell}>
      <div className="mx-auto w-full max-w-xl"><PurchaseSuccess orderId={orderId} /></div>
    </main>
  );
}
