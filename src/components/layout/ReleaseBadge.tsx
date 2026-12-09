import { connection } from "next/server";
import { releaseMode } from "@/modules/release";

/**
 * The "Beta" label next to the logo, shown only while the release setting (MAWICA_RELEASE, a runtime variable) is the closed beta.
 * Read per request, so it streams into the prerendered header (wrapped in Suspense by the site layout; nothing is shown before it resolves).
 */
export async function ReleaseBadge() {
  await connection();
  if (releaseMode() === "public") return null;
  return <span className="rounded-full border border-midnight/15 px-2 py-0.5 text-[0.65rem] font-semibold uppercase tracking-[0.14em] text-midnight/60">Beta</span>;
}
