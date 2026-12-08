import type { MetadataRoute } from "next";
import { isNoindex, SITE_URL } from "@/lib/site";

// Closed beta and staging (MAWICA_NOINDEX=1): disallow everything and advertise no sitemap.
// A later public build, with the beta flag off, allows public pages and keeps cards and the API out of the index.
export default function robots(): MetadataRoute.Robots {
  if (isNoindex()) return { rules: [{ userAgent: "*", disallow: "/" }] };
  return { rules: [{ userAgent: "*", allow: "/", disallow: ["/c/", "/api/", "/lab/", "/account", "/sign-in"] }], sitemap: `${SITE_URL}/sitemap.xml` };
}
