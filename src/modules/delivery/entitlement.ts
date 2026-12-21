import "server-only";
import { Prisma } from "@/generated/prisma/client";
import { premiumEntitlementPolicy } from "@/modules/templates/registry";
import { accountRef, ensurePeriodGrants, InsufficientCreditsError, reserveCredits, settleReservation, type Tx } from "@/modules/wallet/engine";

/**
 * Approved Phase 3E reservation policy, "keep credit; recheck Unlimited":
 *  - a schedule holding a real credit or premium pass keeps it (paused or not, after recovery or a move to Free): it is already paid for;
 *  - a schedule made under Unlimited holds no credit (its reservation is only a usage record). At delivery time (and on explicit customer
 *    confirmation) it is revalidated against the CURRENT entitlements: still Unlimited → fine; otherwise a credit or pass is reserved now
 *    and replaces the usage record (declared database exception, mawica.entitlement_swap); none available → the caller holds the card
 *    as NEEDS_ENTITLEMENT. All inside the caller's transaction, behind a savepoint, so a refusal leaves nothing behind.
 */
export type Revalidation = { ok: true; reservationId: string; swapped: boolean } | { ok: false };

export async function revalidateReservation(
  tx: Tx,
  d: { deliveryId: string; cardId: string; reservationId: string; accountId: string; premium: boolean; unlimited: boolean },
  now: Date,
): Promise<Revalidation> {
  if (!d.unlimited) return { ok: true, reservationId: d.reservationId, swapped: false };
  const account = await accountRef(tx, d.accountId);
  const info = await ensurePeriodGrants(tx, account, now);
  if (info.entitlements.unlimited === true) return { ok: true, reservationId: d.reservationId, swapped: false };

  await tx.$executeRaw`SAVEPOINT entitlement_swap`;
  try {
    const key = `swap_${d.deliveryId.replace(/-/g, "")}`;
    // HW7: the replacement credit follows the card's own premium policy (read from the stored card, never from a request): a HoloWish
    // card is never re-backed by the welcome gift or unpaid plan credit. Other cards are unchanged (ANY_PREMIUM).
    const [card] = await tx.$queryRaw<{ templateKey: string }[]>`SELECT "templateKey" FROM "Card" WHERE id = ${d.cardId}::uuid`;
    const r = await reserveCredits(tx, account, { key, request: { replaces: d.reservationId }, premium: d.premium, now, premiumPolicy: card ? premiumEntitlementPolicy(card.templateKey) : "PAID_PREMIUM" }); // no card: fail closed
    const [n] = await tx.$queryRaw<{ unlimited: boolean; status: string }[]>`SELECT unlimited, status::text AS status FROM "CreditReservation" WHERE id = ${r.reservationId}::uuid`;
    if (r.replay || n.unlimited || n.status !== "HELD") throw new InsufficientCreditsError(d.premium ? "PREMIUM" : "TOTAL");
    await tx.$executeRaw`SELECT set_config('mawica.entitlement_swap', ${d.reservationId}, true)`;
    await tx.$executeRaw`UPDATE "CreditReservation" SET "cardId" = NULL WHERE id = ${d.reservationId}::uuid AND status = 'HELD'`;
    await settleReservation(tx, d.accountId, d.reservationId, "RELEASE", { now });
    await tx.$executeRaw`UPDATE "CreditReservation" SET "cardId" = ${d.cardId}::uuid WHERE id = ${r.reservationId}::uuid AND status = 'HELD'`;
    const moved = await tx.$executeRaw`UPDATE "ScheduledDelivery" SET "reservationId" = ${r.reservationId}::uuid, "supersededReservationId" = ${d.reservationId}::uuid WHERE id = ${d.deliveryId}::uuid`;
    await tx.$executeRaw`SELECT set_config('mawica.entitlement_swap', '', true)`;
    if (moved !== 1) throw new Error("schedule vanished during entitlement revalidation");
    await tx.$executeRaw`RELEASE SAVEPOINT entitlement_swap`;
    await tx.auditLog.create({ data: { action: "delivery.entitlement_reacquired", meta: { deliveryId: d.deliveryId, premium: d.premium } } });
    return { ok: true, reservationId: r.reservationId, swapped: true };
  } catch (e) {
    await tx.$executeRaw`ROLLBACK TO SAVEPOINT entitlement_swap`;
    if (e instanceof InsufficientCreditsError || (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002")) return { ok: false };
    throw e;
  }
}
