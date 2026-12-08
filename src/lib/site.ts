import { BETA_NOINDEX } from "@/modules/beta/indexing";

/** Public site origin used for canonical URLs, OG tags, sitemap. Set NEXT_PUBLIC_SITE_URL per environment. */
export const SITE_URL = (process.env.NEXT_PUBLIC_SITE_URL ?? "http://localhost:3000").replace(/\/$/, "");
export const SITE_NAME = "mawica.";
/**
 * The closed beta (BETA_NOINDEX) and staging builds (MAWICA_NOINDEX=1 at build time) are not indexed.
 * robots.txt, the sitemap and page metadata are generated during `next build`, and next.config headers are compiled into the build.
 */
export const isNoindex = (env: Record<string, string | undefined> = process.env) => BETA_NOINDEX || env.MAWICA_NOINDEX === "1";
export const SITE_DESCRIPTION = "Create beautiful, personalised, magical Christmas and New Year greeting cards for free, and share them with a link, WhatsApp or QR code.";
