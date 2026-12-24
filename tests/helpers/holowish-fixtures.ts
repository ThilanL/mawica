import { randomUUID } from "node:crypto";
import { db } from "@/lib/db";
import { HOLO_CONSENT } from "@/modules/holowish/consent";
import { chunkCountFor, HOLO_LIMITS } from "@/modules/holowish/limits";
import { grantPremiumPasses } from "@/modules/wallet/passes";
import { ensureWallet } from "@/modules/wallet/wallet";

/**
 * HW7 fixtures (local test database only; no Stripe call). A HoloWish upload now needs a paid entitlement, so processing and publishing
 * tests give their user one verified, sandbox-mode AUD 2.99 Premium pass, created exactly the way the verified webhook grants it.
 */
export async function entitleWithPass(user: { id: string; email?: string }, now = new Date()): Promise<{ accountId: string; orderId: string }> {
  const email = user.email ?? (await db.user.findUniqueOrThrow({ where: { id: user.id }, select: { email: true } })).email;
  const acc = await db.$transaction((tx) => ensureWallet(tx, { id: user.id, email, emailVerified: true }, now));
  const order = await db.billingOrder.create({ data: { accountId: acc.id, kind: "PREMIUM_PASS", catalogueCode: "premium_card", amountTotal: 299, status: "PAID", idempotencyKey: `hw7${randomUUID().replace(/-/g, "")}`.slice(0, 40), requestHash: "h", livemode: false } });
  await db.$transaction((tx) => grantPremiumPasses(tx, { orderId: order.id, paidAt: now, actor: { type: "SYSTEM", id: "vitest" } }));
  return { accountId: acc.id, orderId: order.id };
}

/**
 * A Standard HoloWish upload as it was written BEFORE HW7 retired the Standard tier (new Standard uploads are refused). Same columns the
 * upload service writes; the rest of the pipeline (chunks, completion, worker) runs through the real code. Used only to prove that media
 * and cards that already exist keep working.
 */
export async function legacyStandardUpload(user: { id: string }, o: { byteSize: number; contentType?: "video/mp4" | "video/quicktime" | "video/webm"; now?: Date }): Promise<{ id: string }> {
  return seededUpload(user, { ...o, tier: "STANDARD" });
}

/**
 * An upload row seeded directly (same columns as the upload service). For STANDARD: legacy media from before HW7. For PREMIUM: media
 * uploaded while the account was eligible, so publish-time rules can be tested on their own (eligibility at publication is re-decided
 * by the wallet engine, independently of the upload-time check).
 */
export async function seededUpload(user: { id: string }, o: { byteSize: number; tier: "STANDARD" | "PREMIUM"; contentType?: "video/mp4" | "video/quicktime" | "video/webm"; now?: Date }): Promise<{ id: string }> {
  const now = o.now ?? new Date();
  const row = await db.cardMedia.create({
    data: {
      ownerId: user.id, kind: "HOLO_VIDEO", holoStatus: "UPLOADING", holoTier: o.tier, uploadGeneration: randomUUID(),
      initKey: randomUUID().replace(/-/g, ""), initRequestHash: "a".repeat(64), declaredContentType: o.contentType ?? "video/mp4",
      declaredByteSize: o.byteSize, chunkCount: chunkCountFor(o.byteSize), consentVersion: HOLO_CONSENT.version, consentAt: now,
      statusChangedAt: now, expiresAt: new Date(now.getTime() + HOLO_LIMITS.unattachedTtlHours * 3_600_000),
    },
    select: { id: true },
  });
  return row;
}
