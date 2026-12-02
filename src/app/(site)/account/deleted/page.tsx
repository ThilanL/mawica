import type { Metadata } from "next";
import { DeletionStatus } from "@/components/account/DeleteAccount";

export const metadata: Metadata = { title: "Account deleted | mawica.", robots: { index: false } };

/** Phase 3F: deletion request status, shown right after confirmation. No lookup: the reference stays in the browser tab only. */
export default function DeletedPage() {
  return (
    <main className="bg-[linear-gradient(180deg,#fff8f4,#f3ebfb)] px-5 pb-24 pt-10 sm:pt-14">
      <div className="mx-auto w-full max-w-xl"><DeletionStatus /></div>
    </main>
  );
}
