/**
 * The ONE release setting: MAWICA_RELEASE, a runtime environment variable of the web container (prod.sh sets it: `public` only in the
 * PUBLIC=yes launch run, `beta` otherwise). Anything other than exactly "public" is the closed beta, so a missing or mistyped value
 * fails closed (not indexed, Beta label shown).
 *
 *   beta    robots.txt disallows everything, the sitemap is empty, every response carries X-Robots-Tag noindex, the header shows "Beta".
 *   public  robots.txt allows the marketing pages only and advertises the sitemap, which lists them; cards, account, sign-in, the lab
 *           and the API stay noindex (X-Robots-Tag from next.config in every release, plus their own robots metadata); no Beta label.
 *
 * Read at request time (robots.ts, sitemap.ts, proxy.ts and the header badge), so the same image serves either release and the launch,
 * or a rollback, is one `prod.sh web` run. Staging (MAWICA_DEPLOY_ENV=staging at runtime, MAWICA_NOINDEX=1 at build) is never indexed.
 */
export type Release = "beta" | "public";
type Env = Record<string, string | undefined>;

export const releaseMode = (env: Env = process.env): Release => (env.MAWICA_RELEASE?.trim() === "public" ? "public" : "beta");

/** Not indexed at all: the closed beta, and staging whatever its release setting. */
export const isNoindex = (env: Env = process.env) =>
  releaseMode(env) !== "public" || env.MAWICA_NOINDEX === "1" || env.MAWICA_DEPLOY_ENV === "staging";

/** The marketing pages: the only pages robots.txt allows and the sitemap lists in the public release. */
export const MARKETING_PATHS = ["/", "/about", "/create", "/privacy", "/terms"] as const;

/** Never indexed, in any release: card pages, account pages, sign-in, the internal lab and the API. */
export const PRIVATE_PATHS = ["/c", "/account", "/sign-in", "/lab", "/api"] as const;
export const isPrivatePath = (pathname: string) => PRIVATE_PATHS.some((p) => pathname === p || pathname.startsWith(`${p}/`));

export const NOINDEX_HEADER = "noindex, nofollow";
/**
 * X-Robots-Tag that src/proxy.ts adds at request time, or null. The private paths always carry the header from next.config (a build-time
 * constant, the same in every release), so the proxy adds it only to the other paths, and only while the site is not indexed.
 */
export const proxyRobotsHeader = (pathname: string, env: Env = process.env) => (isNoindex(env) && !isPrivatePath(pathname) ? NOINDEX_HEADER : null);
