/**
 * Which card templates may be CHOSEN or PUBLISHED right now. Rendering is separate: every registered key stays renderable
 * (registry.ts RENDERABLE_TEMPLATE_KEYS), so an existing card link never breaks when a video card is held, archived or out of season.
 *
 * The six scene cards and the premium cards are always available (unchanged behaviour). A STANDARD video card is available only when:
 *   - its status is "available" (held and archived cards are refused, even if a request names the key directly);
 *   - today (UTC) is inside its season window, if it has one (e.g. a card with "2027" in the artwork);
 *   - its commercial-use rights are verified, OR the build is not a public one (local development, tests, the noindex staging
 *     build, or an explicit localhost-only preview). Production builds fail closed: unverified media is never offered or published.
 *
 * Enforced on the server in publishOwnedCard and createSchedule (TemplateUnavailableError). The UI only receives the resulting list.
 */
import { holowishPublishingOpen } from "@/modules/holowish/flags";
import { isAnyTemplateKey, isHoloWishTemplateKey, isRetiredHoloWishKey, isVideoTemplateKey } from "./registry";
import { videoCardData } from "./video-catalogue.data";
import type { VideoCardData } from "./video-types";

export type AvailabilityContext = { now: Date; allowUnverifiedMedia: boolean };
export type UnavailableReason = "UNKNOWN" | "HELD" | "ARCHIVED" | "OUT_OF_SEASON" | "RIGHTS_UNVERIFIED" | "GATED" | "RETIRED";

type Env = Partial<Record<"NODE_ENV" | "MAWICA_DEPLOY_ENV" | "MAWICA_PREVIEW_UNVERIFIED_MEDIA" | "NEXT_PUBLIC_SITE_URL", string>>;

/**
 * Unverified media is allowed outside public builds only. A public build is NODE_ENV=production and not the staging build.
 * MAWICA_PREVIEW_UNVERIFIED_MEDIA=1 is honoured only when the site URL is http://localhost (a local production build for
 * performance checks); production containers always have their real https site URL, so it can never open the gate there.
 */
export function allowsUnverifiedMedia(env: Env = process.env as Env): boolean {
  if (env.NODE_ENV !== "production") return true;
  if (env.MAWICA_DEPLOY_ENV === "staging") return true;
  return env.MAWICA_PREVIEW_UNVERIFIED_MEDIA === "1" && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\/?$/.test(env.NEXT_PUBLIC_SITE_URL ?? "") && env.MAWICA_DEPLOY_ENV !== "production";
}

export function availabilityContext(now: Date = new Date(), env?: Env): AvailabilityContext {
  return { now, allowUnverifiedMedia: allowsUnverifiedMedia(env) };
}

export function videoCardAvailability(v: VideoCardData, ctx: AvailabilityContext): { ok: true } | { ok: false; reason: UnavailableReason } {
  if (v.status === "held") return { ok: false, reason: "HELD" };
  if (v.status !== "available") return { ok: false, reason: "ARCHIVED" };
  const today = ctx.now.toISOString().slice(0, 10);
  if (v.season?.availableFrom && today < v.season.availableFrom) return { ok: false, reason: "OUT_OF_SEASON" };
  if (v.season?.availableUntil && today > v.season.availableUntil) return { ok: false, reason: "OUT_OF_SEASON" };
  if (v.rights.status !== "verified" && !ctx.allowUnverifiedMedia) return { ok: false, reason: "RIGHTS_UNVERIFIED" };
  return { ok: true };
}

/**
 * Video card keys a page may OFFER, decided without the clock (status and the rights gate), in catalogue order. Pages are prerendered,
 * and reading the current time while prerendering is not allowed (Cache Components), so season windows are applied in the browser
 * after hydration (catalogue-filters.ts entryInSeason) and, authoritatively, on the server when a card is published or scheduled.
 */
export function offeredVideoKeys(allowUnverified: boolean = allowsUnverifiedMedia()): string[] {
  return (Object.values(videoCardData) as VideoCardData[])
    .filter((v) => v.status === "available" && (v.rights.status === "verified" || allowUnverified))
    .sort((a, b) => a.order - b.order || a.key.localeCompare(b.key))
    .map((v) => v.key);
}

export function templateAvailability(key: string, ctx: AvailabilityContext): { ok: true } | { ok: false; reason: UnavailableReason } {
  // HoloWish (HW4-B5): only where its publishing gate is open (explicitly enabled local test environments); refused everywhere else.
  if (isRetiredHoloWishKey(key)) return { ok: false, reason: "RETIRED" }; // HW7: Standard HoloWish is never published again (existing cards stay)
  if (isHoloWishTemplateKey(key)) return holowishPublishingOpen() ? { ok: true } : { ok: false, reason: "GATED" };
  if (!isAnyTemplateKey(key)) return { ok: false, reason: "UNKNOWN" };
  if (!isVideoTemplateKey(key)) return { ok: true };
  return videoCardAvailability(videoCardData[key], ctx);
}

export const isSelectableTemplateKey = (key: string, ctx: AvailabilityContext) => templateAvailability(key, ctx).ok;

/** Video card keys that may be chosen now, in catalogue order. */
export function selectableVideoKeys(ctx: AvailabilityContext): string[] {
  return (Object.values(videoCardData) as VideoCardData[])
    .filter((v) => videoCardAvailability(v, ctx).ok)
    .sort((a, b) => a.order - b.order || a.key.localeCompare(b.key))
    .map((v) => v.key);
}

export class TemplateUnavailableError extends Error {
  readonly code = "TEMPLATE_UNAVAILABLE";
  constructor(readonly reason: UnavailableReason) {
    super("This card isn't available.");
  }
}

/** Server-side guard for every new publish or schedule. Never trusts the client's list. */
export function assertTemplatePublishable(key: string, ctx: AvailabilityContext = availabilityContext()): void {
  const a = templateAvailability(key, ctx);
  if (!a.ok) throw new TemplateUnavailableError(a.reason);
}

export const VIDEO_MEDIA_PREFIX = "/art/cards/video/";

/**
 * Media files (video, light rendition, poster, link-preview picture) a build may SERVE. Narrower than "selectable": archived and out-of-season cards keep
 * their files, so cards already sent go on playing. Held cards are never served in any build (nothing can publish them), and
 * rights-unverified cards are not served in public builds. Only paths the current catalogue references are listed, so stray, old
 * or guessed files under the prefix are never served either. Clock-free (used by the proxy and by the image build).
 */
export function servableVideoMediaPaths(allowUnverified: boolean = allowsUnverifiedMedia()): Set<string> {
  const out = new Set<string>();
  for (const v of Object.values(videoCardData) as VideoCardData[]) {
    if (v.status === "held") continue;
    if (v.rights.status !== "verified" && !allowUnverified) continue;
    out.add(v.asset.video.src);
    out.add(v.asset.poster.src);
    if (v.asset.light) out.add(v.asset.light.src);
    if (v.asset.share) out.add(v.asset.share.src);
  }
  return out;
}

let servableCache: { allow: boolean; paths: Set<string> } | null = null;

/** True when `pathname` is under the video media prefix and must NOT be served by this build (the proxy answers 404). */
export function isBlockedVideoMediaPath(pathname: string, allowUnverified: boolean = allowsUnverifiedMedia()): boolean {
  if (!pathname.startsWith(VIDEO_MEDIA_PREFIX)) return false;
  let decoded: string;
  try { decoded = decodeURIComponent(pathname); } catch { return true; }
  if (decoded.includes("..") || decoded.includes("\\") || decoded.includes("//")) return true;
  if (!servableCache || servableCache.allow !== allowUnverified) servableCache = { allow: allowUnverified, paths: servableVideoMediaPaths(allowUnverified) };
  return !servableCache.paths.has(decoded);
}
