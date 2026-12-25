import { NextResponse } from "next/server";
import { env } from "@/lib/env";
import { createCardSchema } from "@/modules/cards/schema";
import { isAllowedOrigin, parseOrigins } from "@/modules/auth/request";
import { MediaError } from "@/modules/media/validate";
import type { SharePreviewInput } from "@/modules/share-preview/schema";
import { clientIp, hashFor } from "@/modules/security/client-hash";
import { hit } from "@/modules/security/rate-limit";

const GLOBAL = { limit: 2000, windowSeconds: 86400 };
const ATTEMPTS = { limit: 60, windowSeconds: 3600 };
const MAX_BODY = 4096;
/** Same origin list as scheduling, media and profile mutations (BETTER_AUTH_URL / site URL + AUTH_TRUSTED_ORIGINS). */
const allowedOrigins = parseOrigins(env.BETTER_AUTH_URL ?? env.NEXT_PUBLIC_SITE_URL, env.AUTH_TRUSTED_ORIGINS);

const noStore = { "Cache-Control": "no-store" };
const tooMany = (retryAfter: number) =>
  NextResponse.json({ error: "Too many cards created. Please try again later." }, { status: 429, headers: { "Retry-After": String(retryAfter) } });
const signInRequired = () =>
  NextResponse.json({ error: "Sign in to publish a card. Previews are always free.", code: "SIGN_IN_REQUIRED" }, { status: 401, headers: noStore });

/**
 * Publishes a new card for the signed-in account only. Guests may still preview in the create wizard; this route never
 * creates an ownerless card. Session, Origin and Idempotency-Key are required; ownership and credits come from the wallet
 * engine (loaded only after a session is confirmed).
 */
export async function POST(request: Request) {
  if (!isAllowedOrigin(request.headers, allowedOrigins)) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }
  if (!request.headers.get("content-type")?.includes("application/json")) {
    return NextResponse.json({ error: "Unsupported content type" }, { status: 415 });
  }
  const raw = await request.text();
  if (raw.length > MAX_BODY) return NextResponse.json({ error: "Request too large" }, { status: 413 });

  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const ip = clientIp(request.headers);
  // Cheap guard against request floods (counts every attempt, including invalid ones).
  const attempts = await hit(hashFor("attempt", ip), ATTEMPTS.limit, ATTEMPTS.windowSeconds);
  if (!attempts.allowed) return tooMany(attempts.retryAfterSeconds);

  const parsed = createCardSchema.safeParse(body);
  if (!parsed.success) {
    const errors: Record<string, string> = {};
    for (const issue of parsed.error.issues) errors[String(issue.path[0] ?? "form")] ??= issue.message;
    return NextResponse.json({ errors }, { status: 400 });
  }
  // Honeypot: pretend success so bots learn nothing, but store nothing and spend no quota.
  if (parsed.data.website) return NextResponse.json({ slug: "bot", url: env.NEXT_PUBLIC_SITE_URL }, { status: 201 });

  // Fail closed: missing, expired, invalid or unreadable sessions never fall through to an anonymous insert.
  let user: { id: string; email: string; emailVerified: boolean } | null = null;
  try {
    const { getRequestUser } = await import("@/modules/auth/session");
    user = await getRequestUser(request);
  } catch {
    console.error("session check unavailable; refusing publish"); // generic: no identifiers in logs
    return signInRequired();
  }
  if (!user) return signInRequired();
  // HW8-B / HW8-C pilot: on staging HoloWish publishing is for allowlisted testers only, in production for the private pilot account only;
  // anyone else gets exactly the gated-template answer.
  const { isHoloWishTemplateKey } = await import("@/modules/templates/registry");
  if (isHoloWishTemplateKey(parsed.data.templateKey)) {
    const { holowishTesterAllowed } = await import("@/modules/holowish/flags");
    if (!holowishTesterAllowed(user)) return NextResponse.json({ errors: { templateKey: "This card isn't available. Please choose another card." }, code: "GATED" }, { status: 400, headers: noStore });
  }

  return publishSignedIn(request, user, parsed.data);
}

/** Wallet-metered, account-owned publishing. Quotas are enforced here on the server, in the same transaction as the card insert. */
async function publishSignedIn(request: Request, user: { id: string; email: string; emailVerified: boolean }, data: { templateKey: string; recipientName: string; senderName: string; message: string; musicTrackId: string; mediaId?: string; sharePreview?: SharePreviewInput }) {
  const { publishOwnedCard, IDEMPOTENCY_KEY_RE } = await import("@/modules/wallet/publish");
  const { InsufficientCreditsError, IdempotencyKeyReuseError } = await import("@/modules/wallet/engine");
  const { AccountSuspendedError } = await import("@/modules/account/suspension");
  const { SharePreviewError } = await import("@/modules/share-preview/service");
  const { TemplateUnavailableError } = await import("@/modules/templates/availability");
  const headerKey = request.headers.get("idempotency-key");
  if (!headerKey || !IDEMPOTENCY_KEY_RE.test(headerKey)) {
    return NextResponse.json({ error: "A valid Idempotency-Key header is required." }, { status: 400 });
  }
  // Per account (not per IP: households and offices share addresses). The monthly allowance is the real limit; this only stops floods.
  const [perUser, global] = await Promise.all([hit(hashFor("publish-user", user.id), 120, 3600), hit("publish:global", GLOBAL.limit, GLOBAL.windowSeconds)]);
  const blocked = [perUser, global].find((r) => !r.allowed);
  if (blocked) return tooMany(blocked.retryAfterSeconds);
  const { isHoloWishTemplateKey } = await import("@/modules/templates/registry");
  if (isHoloWishTemplateKey(data.templateKey)) {
    const { holowishPilotAllowed } = await import("@/modules/holowish/flags");
    if (holowishPilotAllowed(user)) return publishPilot(request, user, data, headerKey);
  }
  try {
    const out = await publishOwnedCard(data as Parameters<typeof publishOwnedCard>[0], user, { idempotencyKey: headerKey });
    return NextResponse.json({ slug: out.slug, url: `${env.NEXT_PUBLIC_SITE_URL}/c/${out.slug}`, owned: true, remaining: out.remaining, premiumRemaining: out.premiumRemaining }, { status: out.replay ? 200 : 201, headers: noStore });
  } catch (e) {
    if (e instanceof InsufficientCreditsError && e.policy === "PAID_PREMIUM") {
      // HW7: HoloWish accepts paid entitlements only. Nothing was reserved or consumed (the transaction rolled back).
      const { HOLOWISH_ENTITLEMENT_MESSAGE } = await import("@/modules/holowish/copy");
      return NextResponse.json({ error: HOLOWISH_ENTITLEMENT_MESSAGE, code: "HOLOWISH_PREMIUM_REQUIRED" }, { status: 402, headers: noStore });
    }
    if (e instanceof InsufficientCreditsError) {
      let resetsAt: string | null = null;
      try { const { walletSummary } = await import("@/modules/wallet/wallet"); resetsAt = (await walletSummary(user)).period.nextReset; } catch { /* message still works without the date */ }
      return NextResponse.json({ error: e.unit === "PREMIUM" ? "You don't have a premium credit available." : "You've used all your cards for this month.", code: e.unit === "PREMIUM" ? "INSUFFICIENT_PREMIUM_CREDITS" : "INSUFFICIENT_CREDITS", resetsAt }, { status: 402, headers: noStore });
    }
    if (e instanceof IdempotencyKeyReuseError) return NextResponse.json({ error: "That request key was already used for a different card.", code: "IDEMPOTENCY_KEY_REUSED" }, { status: 422 });
    if (e instanceof MediaError) return NextResponse.json({ error: e.message, code: e.code }, { status: e.status, headers: noStore });
    if (e instanceof SharePreviewError) return NextResponse.json({ errors: { sharePreview: e.message }, code: e.code }, { status: 400, headers: noStore });
    if (e instanceof TemplateUnavailableError) return NextResponse.json({ errors: { templateKey: "This card isn't available. Please choose another card." }, code: e.code }, { status: 400, headers: noStore });
    if (e instanceof AccountSuspendedError) return NextResponse.json({ error: "This account is suspended.", code: e.code }, { status: 403, headers: noStore });
    console.error("signed-in publish failed"); // generic on purpose
    return NextResponse.json({ error: "Something went wrong. Please try again." }, { status: 500 });
  }
}

/**
 * HoloWish private production pilot (HW8-C, temporary): the one pilot account publishes without a payment. Its own module and record
 * (src/modules/holowish/pilot.ts); passes and billing are never read or written, and the only wallet credit it can use is the account's own
 * complimentary allowance, if it has one.
 */
async function publishPilot(request: Request, user: { id: string; email: string; emailVerified: boolean }, data: { templateKey: string; recipientName: string; senderName: string; message: string; mediaId?: string }, idempotencyKey: string) {
  const { publishPilotCard, PilotClosedError, PilotKeyReuseError, PilotLimitError } = await import("@/modules/holowish/pilot");
  const { AccountSuspendedError } = await import("@/modules/account/suspension");
  try {
    const out = await publishPilotCard(data, user, { idempotencyKey, ipHash: hashFor("audit", clientIp(request.headers)) });
    return NextResponse.json({ slug: out.slug, url: `${env.NEXT_PUBLIC_SITE_URL}/c/${out.slug}`, owned: true }, { status: out.replay ? 200 : 201, headers: noStore });
  } catch (e) {
    if (e instanceof PilotLimitError) return NextResponse.json({ error: e.message, code: "HOLOWISH_PILOT_LIMIT" }, { status: 429, headers: noStore });
    if (e instanceof PilotKeyReuseError) return NextResponse.json({ error: "That request key was already used for a different card.", code: "IDEMPOTENCY_KEY_REUSED" }, { status: 422, headers: noStore });
    if (e instanceof PilotClosedError) return NextResponse.json({ errors: { templateKey: "This card isn't available. Please choose another card." }, code: "GATED" }, { status: 400, headers: noStore });
    if (e instanceof MediaError) return NextResponse.json({ error: e.message, code: e.code }, { status: e.status, headers: noStore });
    if (e instanceof AccountSuspendedError) return NextResponse.json({ error: "This account is suspended.", code: e.code }, { status: 403, headers: noStore });
    console.error("holowish pilot publish failed"); // generic on purpose
    return NextResponse.json({ error: "Something went wrong. Please try again." }, { status: 500, headers: noStore });
  }
}
