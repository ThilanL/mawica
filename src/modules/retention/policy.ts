/**
 * Record retention policy (Stripe Phase 3F, P3-7). PROPOSED Australian business defaults, configurable here, for accountant and legal
 * review BEFORE production activation. Seven years is a conservative operational choice, not a claim that Australian law always requires
 * it: the ATO generally requires most business records to be kept for five years (with exceptions that require longer).
 *
 * A deadline is calculated from the record's own legally relevant date (the transaction, the settlement, the end of the subscription,
 * the record's creation), never simply from the account deletion date. Active legal holds, disputes, unresolved refunds and open financial
 * matters always prevail over any deadline.
 */
export const RETENTION_POLICY_STATUS = "PROPOSED: requires accountant and legal review before production activation" as const;

/** Automatic purging of FINANCIAL records is disabled in code (not by configuration). Enabling it is a reviewed code change. */
export const FINANCIAL_PURGE_ENABLED = false as const;

export type RetentionCategory =
  | "FINANCIAL_TRANSACTION" | "FINANCIAL_LEDGER" | "FINANCIAL_AUDIT" | "SUBSCRIPTION_HISTORY"
  | "APPLICATION_LOG" | "NOTIFICATION" | "EXPIRED_SESSION" | "RESOLUTION_CONTACT" | "BACKUP" | "PROFILE_AND_RECIPIENTS"
  // B12 operator retention (scripts/ops.mts retention): operational rows with no financial meaning.
  | "EXPIRED_VERIFICATION" | "UNCLAIMED_MEDIA" | "RETIRED_CARD_MEDIA" | "CONTENT_REPORT" | "RATE_LIMIT" | "AUTH_RATE_LIMIT";

type Period = { years: number } | { days: number } | "IMMEDIATE" | "ON_DELETION" | "UNTIL_RESOLVED";
export type RetentionRule = { period: Period; anchor: string; financial: boolean; records: string; executable: "NEVER_AUTOMATIC" | "CLEANUP_SERVICE" | "INFRASTRUCTURE" | "DELETION_WORKFLOW" };

export const RETENTION_POLICY: Readonly<Record<RetentionCategory, RetentionRule>> = Object.freeze({
  FINANCIAL_TRANSACTION: { period: { years: 7 }, anchor: "payment / order / refund settlement date", financial: true, records: "BillingOrder, BillingPayment, RefundRequest, FinancialResolution (financial fields)", executable: "NEVER_AUTOMATIC" },
  FINANCIAL_LEDGER: { period: { years: 7 }, anchor: "ledger entry date (minimum; longer if another obligation applies)", financial: true, records: "CreditGrant, CreditReservation, LedgerEntry, PremiumPass", executable: "NEVER_AUTOMATIC" },
  FINANCIAL_AUDIT: { period: { years: 7 }, anchor: "event date", financial: true, records: "FinancialAuditEvent, AuditLog billing.* operator actions, PremiumPassEvent, RefundEvent, SubscriptionLifecycleEvent, SubscriptionChange, AccountDeletion, RetentionRun", executable: "NEVER_AUTOMATIC" },
  SUBSCRIPTION_HISTORY: { period: { years: 7 }, anchor: "subscription end date (or last change)", financial: true, records: "BillingSubscription, BillingCustomer, StripeEvent", executable: "NEVER_AUTOMATIC" },
  APPLICATION_LOG: { period: { days: 90 }, anchor: "log entry date", financial: false, records: "AuditLog (actions other than account.* and billing.*), application logs", executable: "CLEANUP_SERVICE" },
  NOTIFICATION: { period: { days: 90 }, anchor: "notification date", financial: false, records: "NotificationIntent (in-app, never sent externally)", executable: "CLEANUP_SERVICE" },
  EXPIRED_SESSION: { period: "IMMEDIATE", anchor: "session expiry; revoked immediately on deletion", financial: false, records: "session (incl. IP address and user agent)", executable: "CLEANUP_SERVICE" },
  EXPIRED_VERIFICATION: { period: "IMMEDIATE", anchor: "one-time code expiry", financial: false, records: "verification", executable: "CLEANUP_SERVICE" },
  UNCLAIMED_MEDIA: { period: { days: 1 }, anchor: "upload time (a photo no card claimed)", financial: false, records: "CardMedia + CardMediaBlob without a card; HoloWish media (any status) without a card, whose private blobs are then deleted through HoloMediaTombstone", executable: "CLEANUP_SERVICE" },
  RETIRED_CARD_MEDIA: { period: { days: 1 }, anchor: "card removal, or cancellation of its schedule", financial: false, records: "CardMedia + CardMediaBlob of REMOVED / CANCELLED cards (HoloWish blobs via HoloMediaTombstone); published media otherwise lives as long as its card, with no automatic expiry", executable: "CLEANUP_SERVICE" },
  CONTENT_REPORT: { period: { days: 90 }, anchor: "report resolution (open reports are never purged automatically)", financial: false, records: "Report (resolved)", executable: "CLEANUP_SERVICE" },
  RATE_LIMIT: { period: { days: 1 }, anchor: "counter window expiry", financial: false, records: "RateLimit (keyed hashes)", executable: "CLEANUP_SERVICE" },
  // Better Auth's own sign-in limiter (src/lib/auth.ts rateLimit, storage "database"): `key` holds the RAW client IP and the sign-in path.
  // Its windows are 60 seconds, so a week is ample for abuse investigation (privacy page, "Security and abuse prevention"). Better Auth
  // 1.7.x also prunes rows older than its longest window, but only opportunistically (when some key's window renews), so in a quiet
  // period nothing would delete them: this category is the guarantee.
  AUTH_RATE_LIMIT: { period: { days: 7 }, anchor: "last request the row records (lastRequest, epoch milliseconds)", financial: false, records: "authRateLimit (raw IP address + sign-in path, count, last request)", executable: "CLEANUP_SERVICE" },
  RESOLUTION_CONTACT: { period: "UNTIL_RESOLVED", anchor: "resolution of the matter, hard deadline 2 years", financial: false, records: "FinancialResolution.contactEmail", executable: "CLEANUP_SERVICE" },
  BACKUP: { period: { days: 30 }, anchor: "backup creation (target)", financial: false, records: "database backups", executable: "INFRASTRUCTURE" },
  PROFILE_AND_RECIPIENTS: { period: "ON_DELETION", anchor: "completed account deletion", financial: false, records: "user, profile, settings, recipients, personal media, card text", executable: "DELETION_WORKFLOW" },
});

/** Calendar arithmetic in UTC with month-end clamping (29 Feb + 1 year = 28 Feb). */
function addYearsUTC(d: Date, years: number): Date {
  const y = d.getUTCFullYear() + years, m = d.getUTCMonth();
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m, Math.min(d.getUTCDate(), last), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCMilliseconds()));
}

/** The date from which a record may be removed (null: not time-based). `anchor` is the record's own relevant date. */
export function retentionDeadline(category: RetentionCategory, anchor: Date): Date | null {
  const p = RETENTION_POLICY[category].period;
  if (typeof p === "string") return p === "IMMEDIATE" ? anchor : null;
  return "years" in p ? addYearsUTC(anchor, p.years) : new Date(anchor.getTime() + p.days * 86_400_000);
}

/** Records with an anchor strictly before this cutoff are past their deadline at `now`. */
export function cutoffFor(category: RetentionCategory, now: Date): Date | null {
  const p = RETENTION_POLICY[category].period;
  // UNTIL_RESOLVED rows carry their own hard deadline (e.g. contactRetainUntil), compared with `now` (Phase 3G, F4).
  if (typeof p === "string") return p === "IMMEDIATE" || p === "UNTIL_RESOLVED" ? now : null;
  return "years" in p ? addYearsUTC(now, -p.years) : new Date(now.getTime() - p.days * 86_400_000);
}
