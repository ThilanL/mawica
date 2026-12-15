/**
 * PG2C (PS-1, owner decision D-A, 15 December 2026): the ONE refund authorisation table. Enforced inside the refund library
 * (src/modules/billing/refunds.ts), after the row lock, for every caller: the operator CLI, scripts, and any future admin console
 * or customer route. The CLI's own role check stays as an earlier, second check.
 *
 *   request (voluntary, own pass)  CUSTOMER who owns the wallet, or STAFF FINANCE/OWNER
 *   open_exceptional               STAFF FINANCE/OWNER
 *   approve                        STAFF FINANCE/OWNER (exceptional: also a reason and an evidence reference, checked by approveRefund)
 *   reject                         STAFF FINANCE/OWNER
 *   cancel                         CUSTOMER who owns the wallet (before submission), or STAFF FINANCE/OWNER
 *   submit (money leaves)          STAFF OWNER only
 *
 * SYSTEM actors are allowed for none of these (no automatic approvals: D-A). SYSTEM still records provider facts and internal
 * transitions, which are not policy actions. D-B (approver != submitter) is not enforced at launch; SEPARATION_OF_DUTIES makes it a
 * one-line change later. Pure: no database, no server-only marker.
 */
export type StaffRole = "FINANCE" | "OWNER";
export type PolicyActor = { type: "CUSTOMER" | "STAFF" | "SYSTEM"; id: string; role?: StaffRole };
export type RefundAction = "request" | "open_exceptional" | "approve" | "reject" | "cancel" | "submit";
type Rule = { customerOwner: boolean; staffRoles: readonly StaffRole[] };

export const REFUND_POLICY: Readonly<Record<RefundAction, Rule>> = Object.freeze({
  request: { customerOwner: true, staffRoles: ["FINANCE", "OWNER"] },
  open_exceptional: { customerOwner: false, staffRoles: ["FINANCE", "OWNER"] },
  approve: { customerOwner: false, staffRoles: ["FINANCE", "OWNER"] },
  reject: { customerOwner: false, staffRoles: ["FINANCE", "OWNER"] },
  cancel: { customerOwner: true, staffRoles: ["FINANCE", "OWNER"] },
  submit: { customerOwner: false, staffRoles: ["OWNER"] },
});

/** D-B: off at launch (one operator). When true, the submitter must not be the approver. */
export const SEPARATION_OF_DUTIES = false as const;

export type PolicyDecision = { allowed: true } | { allowed: false; why: string };

/**
 * Whether `actor` may take `action`. `ownsWallet` is whether a CUSTOMER actor owns the refund's wallet (the library checks it against
 * the database; never taken from the caller's word).
 */
export function refundPolicy(action: RefundAction, actor: PolicyActor, ownsWallet = false): PolicyDecision {
  const rule = REFUND_POLICY[action];
  if (!rule) return { allowed: false, why: "unknown refund action" };
  if (typeof actor?.id !== "string" || !actor.id.trim()) return { allowed: false, why: "an identified actor is required" };
  if (actor.type === "STAFF") {
    return actor.role && rule.staffRoles.includes(actor.role) ? { allowed: true } : { allowed: false, why: `${action} needs a staff role of ${rule.staffRoles.join(" or ")}` };
  }
  if (actor.type === "CUSTOMER") {
    if (!rule.customerOwner) return { allowed: false, why: `customers cannot ${action.replace("_", " ")} refunds` };
    return ownsWallet ? { allowed: true } : { allowed: false, why: "customers can act only on their own refunds" };
  }
  return { allowed: false, why: `${action} cannot be taken by an automatic (system) actor` };
}
