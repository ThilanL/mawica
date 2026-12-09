import type { MetadataRoute } from "next";
import { connection } from "next/server";
import { SITE_URL } from "@/lib/site";
import { isNoindex, MARKETING_PATHS } from "@/modules/release";

// Read per request (MAWICA_RELEASE is a runtime variable). Closed beta and staging list nothing; the public release lists the marketing pages.
export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  await connection();
  if (isNoindex()) return [];
  return MARKETING_PATHS.map((p) => ({ url: `${SITE_URL}${p === "/" ? "" : p}`, changeFrequency: p === "/" ? "weekly" : "monthly" }));
}
