import "server-only";
import { z } from "zod";
import { db } from "@/lib/db";
import { env } from "@/lib/env";
import type { SessionUser } from "@/modules/billing/customers";
import { CatalogueUnavailableError, resolveCataloguePrice } from "@/modules/billing/prices";
import { stripeGateway } from "@/modules/billing/stripe-gateway";
import { cancelSubscriptionChange, requestSubscriptionChange, SwitchRejectedError, type ChangeView } from "@/modules/billing/switching";
import { ProviderSubmissionError, releaseOrphanSchedule, revokeCancellation, submitChange } from "@/modules/billing/subscriptions/provider";
import { assertWalletOpen } from "@/modules/wallet/engine";
import { newPurchasesOpen } from "@/modules/billing/purchase-gate";
import { billingLivemode } from "@/modules/billing/mode";
import { modeMatches } from "@/modules/billing/mode";

/**
 * E2D customer-facing subscription management for the caller's OWN membership (sandbox, gated by the routes):
 *  - change plan: Plus monthly ↔ Plus annual, or move to Free (cancel at the end of the paid period);
 *  - cancel a change that has not been sent for payment yet;
 *  - keep the membership (revoke a scheduled cancellation);
 *  - open the Stripe Customer Portal (payment method, invoices) with the owner-approved configuration.
 * Ownership always comes from the session; ids in requests are only ever matched against the caller's own rows. Nothing here
 * grants or removes access: the verified provider facts do (Phase 3C/3D through the E2C adapter).
 */

export const planChangeSchema = z.union([
  z.object({ plan: z.literal("plus"), interval: z.enum(["month", "year"]) }).strict(),
  z.object({ plan: z.literal("free") }).strict(),
]);
export type PlanChangeInput = z.infer<typeof planChangeSchema>;

export type SubscriptionManageErrorCode =
  | "NO_SUBSCRIPTION" | "NOT_FOUND" | "NO_CHANGE" | "CANCELLATION_SCHEDULED" | "CHANGE_IN_PROGRESS" | "NOT_ALLOWED_IN_STATE" | "UNSUPPORTED"
  | "KEY_REUSED" | "INVALID_IDEMPOTENCY_KEY" | "CATALOGUE_UNAVAILABLE" | "PROVIDER_UNAVAILABLE" | "NOT_CANCELLING" | "PORTAL_UNAVAILABLE"
  | "NO_BILLING_ACCOUNT" | "PROVIDER_RESPONSE_INVALID" | "PURCHASES_PAUSED";

const STATUS: Record<SubscriptionManageErrorCode, number> = {
  NO_SUBSCRIPTION: 404, NOT_FOUND: 404, NO_CHANGE: 409, CANCELLATION_SCHEDULED: 409, CHANGE_IN_PROGRESS: 409, NOT_ALLOWED_IN_STATE: 409, UNSUPPORTED: 422,
  KEY_REUSED: 422, INVALID_IDEMPOTENCY_KEY: 400, CATALOGUE_UNAVAILABLE: 503, PROVIDER_UNAVAILABLE: 503, NOT_CANCELLING: 409, PORTAL_UNAVAILABLE: 503,
  NO_BILLING_ACCOUNT: 404, PROVIDER_RESPONSE_INVALID: 502, PURCHASES_PAUSED: 503,
};

export class SubscriptionManageError extends Error {
  readonly status: number;
  constructor(readonly code: SubscriptionManageErrorCode) { super(code); this.status = STATUS[code]; }
}

/** The request key doubles as the Phase 3D change key (8–80 chars there; the shared Idempotency-Key format is stricter). */
export const CHANGE_KEY_RE = /^[A-Za-z0-9_-]{16,64}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

type OwnSub = { id: string; accountId: string; ref: string; cancelAtPeriodEnd: boolean; interval: string };
type OpenRow = { id: string; kind: string; status: string; effectiveMode: string; requestKey: string; toPlan: string; toInterval: string; providerSubmittedAt: Date | null };

async function ownSubscription(userId: string): Promise<OwnSub | null> {
  const [s] = await db.$queryRaw<OwnSub[]>`
    SELECT s.id::text, s."accountId"::text AS "accountId", s."stripeSubscriptionId" AS ref, s."cancelAtPeriodEnd", s.interval::text AS interval
      FROM "BillingSubscription" s JOIN "CreditAccount" a ON a.id = s."accountId"
     WHERE a."userId" = ${userId}::uuid AND s.livemode = ${billingLivemode()} AND s."entitlementState" <> 'ENDED'
     ORDER BY (s."entitlementState" IN ('PENDING','ACTIVE','GRACE')) DESC, s."updatedAt" DESC LIMIT 1`;
  return s ?? null;
}

async function openChangeOf(subscriptionId: string): Promise<OpenRow | null> {
  const [c] = await db.$queryRaw<OpenRow[]>`
    SELECT id::text, kind::text AS kind, status::text AS status, "effectiveMode", "requestKey", "toPlan", "toInterval"::text AS "toInterval", "providerSubmittedAt"
      FROM "SubscriptionChange" WHERE "subscriptionId" = ${subscriptionId}::uuid AND status IN ('REQUESTED','AWAITING_SETTLEMENT','SCHEDULED')`;
  return c ?? null;
}

function mapSwitch(e: unknown): never {
  if (e instanceof SwitchRejectedError) {
    const map: Record<SwitchRejectedError["code"], SubscriptionManageErrorCode> = {
      NOT_FOUND: "NOT_FOUND", OWNERSHIP: "NOT_FOUND", LIVE_MODE: "NOT_FOUND", NOT_ALLOWED_IN_STATE: "NOT_ALLOWED_IN_STATE", UNSUPPORTED: "UNSUPPORTED",
      NO_CHANGE: "NO_CHANGE", KEY_REUSED: "KEY_REUSED", MALFORMED: "INVALID_IDEMPOTENCY_KEY",
    };
    throw new SubscriptionManageError(map[e.code]);
  }
  throw e;
}

async function submitOrExplain(changeId: string, now: Date): Promise<void> {
  try { await submitChange(changeId, now); } catch (e) {
    if (e instanceof ProviderSubmissionError && e.code === "NOT_SUPPORTED") throw new SubscriptionManageError("UNSUPPORTED");
    // The change stays open and unsubmitted: retrying with the same key (or the sweep) checks Stripe's state and finishes it.
    throw new SubscriptionManageError("PROVIDER_UNAVAILABLE");
  }
}

export type PlanChangeResult = { change: ChangeView; submitted: boolean; replay: boolean };

/** Requests a plan change for the caller's own membership and sends it to Stripe. Idempotent per Idempotency-Key. */
export async function requestPlanChange(user: SessionUser, input: PlanChangeInput, opts: { idempotencyKey: string; now?: Date; upgradesOpen?: () => boolean }): Promise<PlanChangeResult> {
  const now = opts.now ?? new Date();
  if (!CHANGE_KEY_RE.test(opts.idempotencyKey)) throw new SubscriptionManageError("INVALID_IDEMPOTENCY_KEY");
  const s = await ownSubscription(user.id);
  if (!s) throw new SubscriptionManageError("NO_SUBSCRIPTION");
  const target = input.plan === "free" ? { plan: "free" as const } : { plan: "plus" as const, interval: input.interval === "year" ? "YEAR" as const : "MONTH" as const };

  const [prior] = await db.$queryRaw<{ id: string }[]>`SELECT id::text FROM "SubscriptionChange" WHERE "subscriptionId" = ${s.id}::uuid AND "requestKey" = ${opts.idempotencyKey}`;
  if (!prior) {
    if (s.cancelAtPeriodEnd) throw new SubscriptionManageError("CANCELLATION_SCHEDULED"); // keep the membership first, then change it
    const open = await openChangeOf(s.id);
    // A change already sent to Stripe that is waiting for payment or confirmation cannot be replaced (Stripe would still act on it).
    if (open?.providerSubmittedAt && (open.effectiveMode === "IMMEDIATE" || open.kind === "TO_FREE")) throw new SubscriptionManageError("CHANGE_IN_PROGRESS");
    // P2C (O-5): monthly → annual charges the prorated difference today, so it is a NEW purchase and the kill switch applies. Moving to
    // Free and annual → monthly (at renewal) charge nothing now and stay available. A retry of a change recorded earlier is not blocked.
    const upgrade = input.plan === "plus" && input.interval === "year" && s.interval !== "YEAR";
    if (upgrade && !(opts.upgradesOpen ?? newPurchasesOpen)()) throw new SubscriptionManageError("PURCHASES_PAUSED");
  }
  let priceId: string | null = null;
  if (input.plan === "plus") {
    try { priceId = (await resolveCataloguePrice(input.interval === "year" ? "plus_year" : "plus_month", now.getTime())).priceId; } catch (e) {
      if (e instanceof CatalogueUnavailableError) throw new SubscriptionManageError("CATALOGUE_UNAVAILABLE");
      throw e;
    }
  }
  const change = await requestSubscriptionChange({ accountId: s.accountId, subscriptionId: s.id, target, requestKey: opts.idempotencyKey, now }).catch(mapSwitch);
  if (priceId) await db.$executeRaw`UPDATE "SubscriptionChange" SET "targetPriceId" = ${priceId}, "updatedAt" = now() WHERE id = ${change.id}::uuid AND "targetPriceId" IS NULL AND status IN ('REQUESTED','AWAITING_SETTLEMENT','SCHEDULED')`;
  let submitted = false;
  if (change.status === "AWAITING_SETTLEMENT" || change.status === "SCHEDULED") {
    await submitOrExplain(change.id, now);
    submitted = true;
  }
  return { change, submitted, replay: Boolean(prior) };
}

/** Cancels the caller's own change before it takes effect. A change already sent for payment or cancellation cannot be withdrawn here. */
export async function cancelPlanChange(user: SessionUser, changeId: string, now = new Date()): Promise<ChangeView> {
  if (!UUID_RE.test(changeId)) throw new SubscriptionManageError("NOT_FOUND");
  const [c] = await db.$queryRaw<(OpenRow & { accountId: string; ref: string; providerRef: string | null })[]>`
    SELECT c.id::text, c.kind::text AS kind, c.status::text AS status, c."effectiveMode", c."requestKey", c."toPlan", c."toInterval"::text AS "toInterval", c."providerSubmittedAt",
           c."accountId"::text AS "accountId", s."stripeSubscriptionId" AS ref, c."providerRef"
      FROM "SubscriptionChange" c JOIN "BillingSubscription" s ON s.id = c."subscriptionId" JOIN "CreditAccount" a ON a.id = c."accountId"
     WHERE c.id = ${changeId}::uuid AND a."userId" = ${user.id}::uuid`;
  if (!c) throw new SubscriptionManageError("NOT_FOUND");
  const open = ["REQUESTED", "AWAITING_SETTLEMENT", "SCHEDULED"].includes(c.status);
  if (open && c.providerSubmittedAt && c.kind === "TO_FREE") throw new SubscriptionManageError("CANCELLATION_SCHEDULED"); // use "keep membership"
  if (open && c.providerSubmittedAt && c.effectiveMode === "IMMEDIATE") throw new SubscriptionManageError("CHANGE_IN_PROGRESS");
  const view = await cancelSubscriptionChange({ accountId: c.accountId, changeId: c.id, now }).catch(mapSwitch);
  if (open && c.providerRef) {
    // Best effort now; the subscription sweep releases any schedule no open change needs, so a failure here is recovered.
    await releaseOrphanSchedule(c.ref).catch(() => undefined);
  }
  return view;
}

/** Keeps the caller's membership: revokes a scheduled cancellation at Stripe. Confirmed by the verified CANCELLATION_REVOKED fact. */
export async function keepMembership(user: SessionUser, now = new Date()): Promise<{ status: "REVOKE_REQUESTED" }> {
  const s = await ownSubscription(user.id);
  if (!s) throw new SubscriptionManageError("NO_SUBSCRIPTION");
  const open = await openChangeOf(s.id);
  const pendingFree = open?.kind === "TO_FREE" && Boolean(open.providerSubmittedAt);
  if (!s.cancelAtPeriodEnd && !pendingFree) throw new SubscriptionManageError("NOT_CANCELLING");
  await db.$transaction((tx) => assertWalletOpen(tx, s.accountId));
  try { await revokeCancellation(s.ref, s.id); } catch { throw new SubscriptionManageError("PROVIDER_UNAVAILABLE"); }
  // Stripe never confirmed the cancellation (its webhook may still be on the way): the unconfirmed request is withdrawn locally, so a
  // late "cancellation scheduled" re-fetch (which now shows no cancellation) changes nothing.
  if (open?.kind === "TO_FREE" && open.status === "AWAITING_SETTLEMENT") await cancelSubscriptionChange({ accountId: s.accountId, changeId: open.id, now }).catch(mapSwitch);
  return { status: "REVOKE_REQUESTED" }; // also when Stripe had already revoked it: the verified fact follows
}

/**
 * Customer Portal session for the caller's own Stripe customer. The Portal configuration is a Stripe object the owner approves and
 * creates (master plan M4); without it (or with anything but a bpc_ id) the Portal is unavailable. Returns a billing.stripe.com URL only.
 */
export async function createOwnPortalSession(user: SessionUser, opts: { siteUrl?: string; configurationId?: string | undefined } = {}): Promise<{ url: string }> {
  const configuration = opts.configurationId === undefined ? process.env.STRIPE_PORTAL_CONFIGURATION_ID : opts.configurationId;
  if (!configuration || !/^bpc_[A-Za-z0-9]{8,64}$/.test(configuration)) throw new SubscriptionManageError("PORTAL_UNAVAILABLE");
  const customer = await db.$transaction(async (tx) => {
    const [c] = await tx.$queryRaw<{ accountId: string; ref: string; refType: string; livemode: boolean }[]>`
      SELECT bc."accountId"::text AS "accountId", bc."stripeCustomerRef" AS ref, bc."refType"::text AS "refType", bc.livemode
        FROM "BillingCustomer" bc JOIN "CreditAccount" a ON a.id = bc."accountId" WHERE a."userId" = ${user.id}::uuid`;
    if (!c || !modeMatches(c.livemode) || c.refType !== "CUSTOMER" || !c.ref.startsWith("cus_")) throw new SubscriptionManageError("NO_BILLING_ACCOUNT");
    await assertWalletOpen(tx, c.accountId);
    return c;
  });
  const siteUrl = (opts.siteUrl ?? env.NEXT_PUBLIC_SITE_URL).replace(/\/$/, "");
  let session;
  try {
    session = await stripeGateway().createPortalSession({ customer: customer.ref, configuration, return_url: `${siteUrl}/account/membership` });
  } catch { throw new SubscriptionManageError("PROVIDER_UNAVAILABLE"); }
  if (!modeMatches(session.livemode) || session.customer !== customer.ref || typeof session.url !== "string" || !session.url.startsWith("https://billing.stripe.com/")) {
    throw new SubscriptionManageError("PROVIDER_RESPONSE_INVALID");
  }
  return { url: session.url };
}

/** Read-only: the caller's open change, for the membership status response. */
export async function ownOpenChange(userId: string): Promise<{ id: string; kind: string; status: string; toPlan: string; toInterval: string; effectiveMode: string; submitted: boolean } | null> {
  const s = await ownSubscription(userId);
  if (!s) return null;
  const c = await openChangeOf(s.id);
  return c ? { id: c.id, kind: c.kind, status: c.status, toPlan: c.toPlan, toInterval: c.toInterval === "YEAR" ? "year" : "month", effectiveMode: c.effectiveMode, submitted: Boolean(c.providerSubmittedAt) } : null;
}
