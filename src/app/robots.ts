import type { MetadataRoute } from "next";
import { connection } from "next/server";
import { SITE_URL } from "@/lib/site";
import { isNoindex, PRIVATE_PATHS } from "@/modules/release";

// Read per request: the release setting (MAWICA_RELEASE) is a runtime variable, so robots.txt follows the deployed release, not the build.
// Closed beta and staging: disallow everything and advertise no sitemap. Public release: the marketing pages (and the assets they need to
// render) are crawlable; cards, account, sign-in, the lab and the API are not.
export default async function robots(): Promise<MetadataRoute.Robots> {
  await connection();
  if (isNoindex()) return { rules: [{ userAgent: "*", disallow: "/" }] };
  return { rules: [{ userAgent: "*", allow: "/", disallow: PRIVATE_PATHS.map((p) => (p === "/c" ? "/c/" : p)) }], sitemap: `${SITE_URL}/sitemap.xml` };
}
