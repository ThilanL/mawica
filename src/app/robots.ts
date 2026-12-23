import type { MetadataRoute } from "next";
import { connection } from "next/server";
import { SITE_URL } from "@/lib/site";
import { isNoindex, PRIVATE_PATHS } from "@/modules/release";
import { sharePreviewsEnabled } from "@/modules/share-preview/flags";

// Read per request: the release setting (MAWICA_RELEASE) is a runtime variable, so robots.txt follows the deployed release, not the build.
// Closed beta and staging: disallow everything and advertise no sitemap. Public release: the marketing pages (and the assets they need to
// render) are crawlable; cards, account, sign-in, the lab and the API are not.
/**
 * Link-preview crawlers: they fetch a page only because somebody shared its link, to draw the preview in the chat. They may read card
 * pages in the public release, and in the beta or on staging only while sharing previews are switched on (otherwise nothing there could be
 * tried in a real app); search engines still may not, and every card page keeps its noindex header and robots metadata.
 * A crawler obeys only the group that names it, so this group repeats the other private paths.
 */
export const PREVIEW_CRAWLERS = ["facebookexternalhit", "Facebot", "WhatsApp", "Twitterbot", "LinkedInBot", "TelegramBot", "Slackbot", "Slackbot-LinkExpanding", "Discordbot", "SkypeUriPreview"];

export default async function robots(): Promise<MetadataRoute.Robots> {
  await connection();
  if (isNoindex()) {
    const closed = { userAgent: "*", disallow: "/" };
    return { rules: sharePreviewsEnabled() ? [closed, { userAgent: PREVIEW_CRAWLERS, allow: ["/c/", "/opengraph-image"], disallow: "/" }] : [closed] };
  }
  return {
    rules: [
      { userAgent: "*", allow: "/", disallow: PRIVATE_PATHS.map((p) => (p === "/c" ? "/c/" : p)) },
      { userAgent: PREVIEW_CRAWLERS, allow: ["/", "/c/"], disallow: PRIVATE_PATHS.filter((p) => p !== "/c") },
    ],
    sitemap: `${SITE_URL}/sitemap.xml`,
  };
}
