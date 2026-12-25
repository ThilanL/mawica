import "server-only";
import { createHash } from "node:crypto";
import { db } from "@/lib/db";
import { normalizeEmail } from "@/modules/auth/request";
import { deletionSummary, advanceDeletion, deletionView, DELETION_CONFIRMATION, reapplyDeletionsFromRegistry, requestAccountDeletion, type DeletionDeps, type OwnershipVerification } from "@/modules/account/deletion";
import { configuredDeletionRegistry, RegistryUnavailableError, type DeletionRegistry, type RegistryEntry } from "@/modules/account/registry";
import { suspendAccount, unsuspendAccount } from "@/modules/account/suspension";
import { grantAllowance, revokeAllowance, complimentaryState } from "@/modules/wallet/complimentary";
import { ensureWallet } from "@/modules/wallet/wallet";
import { executeRetentionCleanup, MAX_ROWS_PER_RUN, planRetentionCleanup, storedPlan, type CleanupResult } from "@/modules/retention/cleanup";
import type { RetentionCategory } from "@/modules/retention/policy";
import { maskEmail } from "./guard";

/**
 * B12 production operator path: the database side of scripts/ops.mts. Read-only lookups, previews (dry runs) and the few explicit
 * actions, each reusing the existing workflows (account deletion, retention cleanup) instead of parallel implementations. Nothing here
 * returns card text, report details beyond a truncated excerpt, full emails, IP hashes or reporter data; callers print what is returned.
 */
export const CAPS = Object.freeze({
  /** Account deletion refuses (engineering review) above these per-account footprints. */
  cards: 2000, media: 2000, schedules: 1000,
  /** Reports resolved in one invocation (one card). */
  reportsPerCard: 500,
  /** Retention rows deleted in one invocation (the cleanup service's own default cap). */
  retentionRows: MAX_ROWS_PER_RUN,
});

export const OPS_RETENTION_CATEGORIES = ["EXPIRED_SESSION", "EXPIRED_VERIFICATION", "UNCLAIMED_MEDIA", "RETIRED_CARD_MEDIA", "CONTENT_REPORT", "RATE_LIMIT", "AUTH_RATE_LIMIT", "APPLICATION_LOG"] as const satisfies readonly RetentionCategory[];
export type OpsRetentionCategory = (typeof OPS_RETENTION_CATEGORIES)[number];

export const REPORT_DECISIONS = ["REMOVED", "NO_ACTION", "ACCOUNT_SUSPENDED", "ESCALATED"] as const;
export type ReportDecision = (typeof REPORT_DECISIONS)[number];

const token = (prefix: string, ...parts: unknown[]) => `${prefix}-${createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 10).toUpperCase()}`;
const n = (v: bigint | number | null | undefined) => Number(v ?? 0);
const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

// ------------------------------------------------------------------ account lookup (read-only)

export type AccountLookup = {
  userId: string; maskedEmail: string; createdAt: string; emailVerified: boolean;
  cards: Record<string, number>; photos: number; schedules: Record<string, number>;
  wallet: { exists: boolean; closed: boolean; welcomeCreditGranted: boolean; premiumRemaining: number };
  suspended: boolean; activeSessions: number; openReportsOnCards: number;
  deletions: { reference: string; status: string; requestedAt: string }[];
};

export async function findUserId(by: { email?: string; emailSha256?: string }): Promise<string | null> {
  if (by.email) {
    const e = normalizeEmail(by.email);
    if (!e) return null;
    const [u] = await db.$queryRaw<{ id: string }[]>`SELECT id::text FROM "user" WHERE email = ${e}`;
    return u?.id ?? null;
  }
  if (by.emailSha256 && /^[0-9a-f]{64}$/.test(by.emailSha256)) {
    // sha256 of the canonical (trimmed, lower-case) email, computed on the operator's machine so the address never reaches Azure.
    const [u] = await db.$queryRaw<{ id: string }[]>`SELECT id::text FROM "user" WHERE encode(sha256(convert_to(email, 'UTF8')), 'hex') = ${by.emailSha256}`;
    return u?.id ?? null;
  }
  return null;
}

export async function lookupAccount(userId: string): Promise<AccountLookup | null> {
  const [u] = await db.$queryRaw<{ email: string; createdAt: Date; emailVerified: boolean }[]>`SELECT email, "createdAt", "emailVerified" FROM "user" WHERE id = ${userId}::uuid`;
  if (!u) return null;
  const cards = await db.$queryRaw<{ status: string; c: bigint }[]>`SELECT status::text AS status, COUNT(*) AS c FROM "Card" WHERE "ownerId" = ${userId}::uuid GROUP BY 1`;
  const scheds = await db.$queryRaw<{ status: string; c: bigint }[]>`SELECT status::text AS status, COUNT(*) AS c FROM "ScheduledDelivery" WHERE "ownerId" = ${userId}::uuid GROUP BY 1`;
  const [x] = await db.$queryRaw<{ photos: bigint; sessions: bigint; suspended: boolean; reports: bigint }[]>`
    SELECT (SELECT COUNT(*) FROM "CardMedia" WHERE "ownerId" = ${userId}::uuid) AS photos,
           (SELECT COUNT(*) FROM "session" WHERE "userId" = ${userId}::uuid AND "expiresAt" > now()) AS sessions,
           EXISTS (SELECT 1 FROM "AccountSuspension" WHERE "userId" = ${userId}::uuid) AS suspended,
           (SELECT COUNT(*) FROM "Report" r JOIN "Card" c ON c.id = r."cardId" WHERE c."ownerId" = ${userId}::uuid AND r."resolvedAt" IS NULL) AS reports`;
  const acc = await db.creditAccount.findUnique({ where: { userId }, select: { id: true, closedAt: true } });
  let welcome = false, premium = 0;
  const deletions: AccountLookup["deletions"] = [];
  if (acc) {
    const [w] = await db.$queryRaw<{ welcome: boolean; premium: bigint }[]>`
      SELECT EXISTS (SELECT 1 FROM "CreditGrant" WHERE "accountId" = ${acc.id}::uuid AND source = 'WELCOME') AS welcome,
             COALESCE((SELECT SUM(remaining) FROM "CreditGrant" WHERE "accountId" = ${acc.id}::uuid AND unit = 'PREMIUM' AND (("validTo" IS NULL) OR "validTo" > now())), 0) AS premium`;
    welcome = w.welcome; premium = n(w.premium);
    for (const d of await db.accountDeletion.findMany({ where: { accountId: acc.id }, orderBy: { requestedAt: "desc" }, select: { reference: true, status: true, requestedAt: true } })) {
      deletions.push({ reference: d.reference, status: d.status, requestedAt: d.requestedAt.toISOString() });
    }
  }
  return {
    userId, maskedEmail: maskEmail(u.email), createdAt: u.createdAt.toISOString(), emailVerified: u.emailVerified,
    cards: Object.fromEntries(cards.map((c) => [c.status, n(c.c)])), photos: n(x.photos), schedules: Object.fromEntries(scheds.map((s) => [s.status, n(s.c)])),
    wallet: { exists: !!acc, closed: !!acc?.closedAt, welcomeCreditGranted: welcome, premiumRemaining: premium },
    suspended: x.suspended, activeSessions: n(x.sessions), openReportsOnCards: n(x.reports), deletions,
  };
}

// ------------------------------------------------------------------ account deletion (preview → execute through the existing workflow)

export type DeletionPreview = {
  userId: string; maskedEmail: string; confirmToken: string; blockers: string[]; warnings: string[];
  removed: Record<string, number | string>; retained: string[]; scheduled: { cancelledAndReleased: number; paused: number; awaitingConfirmation: number };
  forfeitablePasses: number; openDeletion: { reference: string; status: string } | null; registry: "configured" | "NOT CONFIGURED";
};

export async function previewDeletion(userId: string, now: Date, deps: DeletionDeps = {}): Promise<DeletionPreview | null> {
  const look = await lookupAccount(userId);
  if (!look) return null;
  const s = await deletionSummary(userId, now);
  const [c] = await db.$queryRaw<{ cards: bigint; published: bigint; recipients: bigint; sessions: bigint; methods: bigint; schedules: bigint; activeSubs: bigint }[]>`
    SELECT (SELECT COUNT(*) FROM "Card" WHERE "ownerId" = ${userId}::uuid) AS cards,
           (SELECT COUNT(*) FROM "Card" WHERE "ownerId" = ${userId}::uuid AND status = 'PUBLISHED') AS published,
           (SELECT COUNT(*) FROM "Recipient" WHERE "ownerId" = ${userId}::uuid) AS recipients,
           (SELECT COUNT(*) FROM "session" WHERE "userId" = ${userId}::uuid) AS sessions,
           (SELECT COUNT(*) FROM "account" WHERE "userId" = ${userId}::uuid) AS methods,
           (SELECT COUNT(*) FROM "ScheduledDelivery" WHERE "ownerId" = ${userId}::uuid) AS schedules,
           (SELECT COUNT(*) FROM "BillingSubscription" b JOIN "CreditAccount" a ON a.id = b."accountId" WHERE a."userId" = ${userId}::uuid AND b."entitlementState" <> 'ENDED') AS "activeSubs"`;
  const blockers: string[] = [], warnings: string[] = [];
  if (n(c.cards) > CAPS.cards) blockers.push(`more than ${CAPS.cards} cards: engineering review required`);
  if (look.photos > CAPS.media) blockers.push(`more than ${CAPS.media} photos: engineering review required`);
  if (n(c.schedules) > CAPS.schedules) blockers.push(`more than ${CAPS.schedules} schedules: engineering review required`);
  if (n(c.activeSubs) > 0) blockers.push("an active subscription exists: billing cancellation needs the payment provider, which the operator job does not have (free-only launch); escalate to engineering");
  if (s.refunds.open > 0) warnings.push(`${s.refunds.open} open refund(s) are copied into account-independent resolution records`);
  if (s.passes.forfeitable > 0) warnings.push(`${s.passes.forfeitable} unused premium pass(es) would be given up: requires --acknowledge-forfeiture (the customer's informed confirmation)`);
  if (!look.wallet.exists) warnings.push("no wallet yet: one is created (and closed at once) so the standard deletion workflow applies");
  const registry = (deps.registry === undefined ? configuredDeletionRegistry() : deps.registry) ? "configured" : "NOT CONFIGURED";
  if (registry !== "configured") blockers.push("no deletion registry is configured (MAWICA_DELETION_REGISTRY_BLOB_URL): deletion would stop before data removal");
  const open = look.deletions.find((d) => d.status !== "COMPLETED") ?? null;
  const plan = { cards: n(c.cards), photos: look.photos, schedules: n(c.schedules), forfeitable: s.passes.forfeitable, open: open?.reference ?? null };
  return {
    userId, maskedEmail: look.maskedEmail, blockers, warnings, registry,
    confirmToken: token("DELETE", userId, plan),
    removed: {
      sessions: n(c.sessions), signInMethods: n(c.methods), profileAndSettings: "yes", savedRecipients: n(c.recipients), photos: look.photos,
      cardTextErased: n(c.cards), publishedLinksDisabled: n(c.published), pendingSignInCodes: "yes", userRow: "yes",
    },
    retained: [
      "wallet (closed, pseudonymous id only), ledger, orders, payments, passes, refunds: financial records (retention policy)",
      "AccountDeletion record: reference, status and counts only (restore safeguard)",
      "deletion registry entries (opaque ids + reference) in the WORM blob: replayed after any database restore",
      "WelcomeGrantTombstone: keyed hash of the email (no user link), so the welcome credit is never granted twice",
      "card rows with text erased (status REMOVED / CANCELLED); their reports until CONTENT_REPORT retention",
      "audit log entries (actor set to null), resolution records for open money matters (contact kept only while open)",
    ],
    scheduled: { cancelledAndReleased: s.scheduledCards.waiting, paused: s.scheduledCards.paused, awaitingConfirmation: s.scheduledCards.awaitingConfirmation },
    forfeitablePasses: s.passes.forfeitable,
    openDeletion: open ? { reference: open.reference, status: open.status } : null,
  };
}

export type DeletionOutcome = { reference: string; status: string; resumed: boolean };

/** Executes (or resumes) the deletion of ONE account through requestAccountDeletion / advanceDeletion. Idempotent: re-running resumes. */
export async function executeDeletion(input: { userId: string; confirm: string; operator: string; verifiedBy: OwnershipVerification; acknowledgeForfeiture: boolean; now: Date }, deps: DeletionDeps = {}): Promise<DeletionOutcome> {
  const p = await previewDeletion(input.userId, input.now, deps);
  if (!p) throw new OpsActionError("NOT_FOUND", "No such account (already deleted? use: account resume --reference <MWC-...>)");
  if (input.confirm !== p.confirmToken) throw new OpsActionError("CONFIRM_MISMATCH", "The confirmation token does not match the current preview (run the dry run again)");
  if (p.blockers.length) throw new OpsActionError("BLOCKED", p.blockers.join("; "));
  if (p.forfeitablePasses > 0 && !input.acknowledgeForfeiture) throw new OpsActionError("BLOCKED", "unused premium passes: --acknowledge-forfeiture is required");
  if (p.openDeletion) {
    const [d] = await db.$queryRaw<{ id: string }[]>`SELECT id::text FROM "AccountDeletion" WHERE reference = ${p.openDeletion.reference}`;
    await db.auditLog.create({ data: { action: "ops.account_deletion_resumed", meta: { operator: input.operator, reference: p.openDeletion.reference } } });
    const status = await advanceDeletion(d.id, input.now, deps);
    return { reference: p.openDeletion.reference, status, resumed: true };
  }
  const [u] = await db.$queryRaw<{ email: string; emailVerified: boolean }[]>`SELECT email, "emailVerified" FROM "user" WHERE id = ${input.userId}::uuid`;
  await db.$transaction((tx) => ensureWallet(tx, { id: input.userId, email: u.email, emailVerified: u.emailVerified }, input.now), { timeout: 15_000, maxWait: 15_000 });
  const view = await requestAccountDeletion({
    user: { id: input.userId, email: u.email }, authenticatedAt: input.now, requestKey: `ops_${input.userId.replace(/-/g, "")}`,
    confirmation: DELETION_CONFIRMATION, acknowledgeForfeiture: input.acknowledgeForfeiture, now: input.now,
    operator: { id: input.operator, verifiedBy: input.verifiedBy },
  }, deps);
  await db.auditLog.create({ data: { action: "ops.account_deletion_executed", meta: { operator: input.operator, reference: view.reference, status: view.status } } });
  return { reference: view.reference, status: view.status, resumed: false };
}

export type DeletionStatusView = { reference: string; status: string; resumeAt: string | null; attempts: number; lastError: string | null; escalationReason: string | null; requestedAt: string; completedAt: string | null; nextAttemptAt: string | null };

export async function deletionStatus(reference: string): Promise<DeletionStatusView | null> {
  const d = await db.accountDeletion.findUnique({ where: { reference }, select: { reference: true, status: true, resumeAt: true, attempts: true, lastError: true, escalationReason: true, requestedAt: true, completedAt: true, nextAttemptAt: true } });
  return d ? { ...d, requestedAt: d.requestedAt.toISOString(), completedAt: iso(d.completedAt), nextAttemptAt: iso(d.nextAttemptAt) } : null;
}

/** Resumes one unfinished deletion by reference (after a registry outage, a retry, ...). Never starts a new deletion. */
export async function resumeDeletion(input: { reference: string; operator: string; now: Date }, deps: DeletionDeps = {}): Promise<DeletionOutcome> {
  const [d] = await db.$queryRaw<{ id: string; status: string }[]>`SELECT id::text, status::text AS status FROM "AccountDeletion" WHERE reference = ${input.reference}`;
  if (!d) throw new OpsActionError("NOT_FOUND", "No such deletion reference");
  if (d.status === "COMPLETED") return { reference: input.reference, status: "COMPLETED", resumed: false };
  await db.auditLog.create({ data: { action: "ops.account_deletion_resumed", meta: { operator: input.operator, reference: input.reference } } });
  const status = await advanceDeletion(d.id, input.now, deps);
  return { reference: (await deletionView(d.id)).reference, status, resumed: true };
}

export class OpsActionError extends Error {
  constructor(public readonly code: "NOT_FOUND" | "CONFIRM_MISMATCH" | "BLOCKED" | "CAP_EXCEEDED", message: string) { super(message); }
}

// ------------------------------------------------------------------ suspension

export const suspendToken = (userId: string) => token("SUSPEND", userId);
export const unsuspendToken = (userId: string) => token("UNSUSPEND", userId);

export async function suspend(input: { userId: string; reason: string; confirm: string; operator: string; now: Date }) {
  if (input.confirm !== suspendToken(input.userId)) throw new OpsActionError("CONFIRM_MISMATCH", "The confirmation token does not match");
  if (!(await lookupAccount(input.userId))) throw new OpsActionError("NOT_FOUND", "No such account");
  return suspendAccount({ userId: input.userId, reason: input.reason, operator: input.operator, now: input.now });
}

export async function unsuspend(input: { userId: string; confirm: string; operator: string; now: Date }) {
  if (input.confirm !== unsuspendToken(input.userId)) throw new OpsActionError("CONFIRM_MISMATCH", "The confirmation token does not match");
  return unsuspendAccount({ userId: input.userId, operator: input.operator, now: input.now });
}

// ------------------------------------------------------------------ complimentary monthly allowance (wallet/complimentary.ts)

export type AllowanceView = {
  userId: string; maskedEmail: string; emailVerified: boolean; suspended: boolean;
  active: { monthlyCards: number; includesHoloWish: boolean; usedThisMonth: number; remaining: number; resetsAt: string } | null;
  history: { monthlyCards: number; includesHoloWish: boolean; reason: string; grantedBy: string; grantedAt: string; revokedAt: string | null; revokedBy: string | null; revokedReason: string | null }[];
};

/** Read-only: nothing is allocated. The wallet month starts with the wallet, so an account that never opened one shows no usage. */
export async function allowanceView(userId: string, now: Date): Promise<AllowanceView | null> {
  const look = await lookupAccount(userId);
  if (!look) return null;
  const rows = await db.complimentaryAllowance.findMany({ where: { userId }, orderBy: { grantedAt: "desc" } });
  const acc = await db.creditAccount.findUnique({ where: { userId }, select: { id: true, periodAnchor: true } });
  const s = acc ? await db.$transaction((tx) => complimentaryState(tx, acc, now)) : null;
  return {
    userId, maskedEmail: look.maskedEmail, emailVerified: look.emailVerified, suspended: look.suspended,
    active: s && { monthlyCards: s.monthlyCards, includesHoloWish: s.includesHoloWish, usedThisMonth: s.monthlyCards - s.remaining, remaining: s.remaining, resetsAt: s.period.end.toISOString() },
    history: rows.map((r) => ({ monthlyCards: r.monthlyCards, includesHoloWish: r.includesHoloWish, reason: r.reason, grantedBy: r.grantedBy, grantedAt: r.grantedAt.toISOString(), revokedAt: iso(r.revokedAt), revokedBy: r.revokedBy, revokedReason: r.revokedReason })),
  };
}

export const allowanceGrantToken = (userId: string, cards: number, holowish: boolean) => token("ALLOW", userId, cards, holowish);
export const allowanceRevokeToken = (userId: string) => token("REVOKE", userId);

export async function grantComplimentary(input: { userId: string; monthlyCards: number; includesHoloWish: boolean; reason: string; confirm: string; operator: string; now: Date }) {
  if (input.confirm !== allowanceGrantToken(input.userId, input.monthlyCards, input.includesHoloWish)) throw new OpsActionError("CONFIRM_MISMATCH", "The confirmation token does not match");
  return db.$transaction((tx) => grantAllowance(tx, input));
}

export async function revokeComplimentary(input: { userId: string; reason: string; confirm: string; operator: string; now: Date }) {
  if (input.confirm !== allowanceRevokeToken(input.userId)) throw new OpsActionError("CONFIRM_MISMATCH", "The confirmation token does not match");
  return db.$transaction((tx) => revokeAllowance(tx, input));
}

// ------------------------------------------------------------------ moderation

export type ReportGroup = { slug: string; cardStatus: string; open: number; resolved: number; reasons: Record<string, number>; first: string; last: string };

/** Reports grouped per card. No reporter data (the IP hash is never selected). */
export async function listReports(filter: "open" | "resolved" | "all", limit: number): Promise<ReportGroup[]> {
  const rows = await db.$queryRaw<{ slug: string; status: string; open: bigint; resolved: bigint; reasons: Record<string, number>; first: Date; last: Date }[]>`
    SELECT c.slug, c.status::text AS status,
           COUNT(*) FILTER (WHERE r."resolvedAt" IS NULL) AS open, COUNT(*) FILTER (WHERE r."resolvedAt" IS NOT NULL) AS resolved,
           (SELECT jsonb_object_agg(reason, k) FROM (SELECT reason::text AS reason, COUNT(*) AS k FROM "Report" x WHERE x."cardId" = c.id GROUP BY 1) q) AS reasons,
           MIN(r."createdAt") AS first, MAX(r."createdAt") AS last
      FROM "Report" r JOIN "Card" c ON c.id = r."cardId"
     GROUP BY c.id, c.slug, c.status
    HAVING ${filter} = 'all' OR (${filter} = 'open' AND COUNT(*) FILTER (WHERE r."resolvedAt" IS NULL) > 0) OR (${filter} = 'resolved' AND COUNT(*) FILTER (WHERE r."resolvedAt" IS NULL) = 0)
     ORDER BY COUNT(*) FILTER (WHERE r."resolvedAt" IS NULL) DESC, MAX(r."createdAt") DESC
     LIMIT ${Math.min(Math.max(limit, 1), 200)}`;
  return rows.map((r) => ({ slug: r.slug, cardStatus: r.status, open: n(r.open), resolved: n(r.resolved), reasons: r.reasons ?? {}, first: r.first.toISOString(), last: r.last.toISOString() }));
}

export type ReportDetail = {
  card: { slug: string; status: string; template: string; tier: string; createdAt: string; removedAt: string | null; removedReason: string | null; hasPhoto: boolean; owned: boolean; scheduled: boolean };
  reports: { reason: string; details: string | null; createdAt: string; resolvedAt: string | null; resolution: string | null }[];
  content?: { recipientName: string; senderName: string; message: string };
};

export async function showReports(slug: string, opts: { showContent: boolean }): Promise<ReportDetail | null> {
  const card = await db.card.findUnique({ where: { slug }, select: { id: true, slug: true, status: true, templateKey: true, tier: true, createdAt: true, removedAt: true, removedReason: true, ownerId: true, media: { select: { id: true } }, scheduledDelivery: { select: { id: true } }, recipientName: opts.showContent, senderName: opts.showContent, message: opts.showContent } });
  if (!card) return null;
  const reports = await db.report.findMany({ where: { cardId: card.id }, orderBy: { createdAt: "asc" }, take: 200, select: { reason: true, details: true, createdAt: true, resolvedAt: true, resolution: true } });
  return {
    card: { slug: card.slug, status: card.status, template: card.templateKey, tier: card.tier, createdAt: card.createdAt.toISOString(), removedAt: iso(card.removedAt), removedReason: card.removedReason, hasPhoto: !!card.media, owned: !!card.ownerId, scheduled: !!card.scheduledDelivery },
    reports: reports.map((r) => ({ reason: r.reason, details: r.details ? (r.details.length > 120 ? `${r.details.slice(0, 120)}…` : r.details) : null, createdAt: r.createdAt.toISOString(), resolvedAt: iso(r.resolvedAt), resolution: r.resolution })),
    ...(opts.showContent ? { content: { recipientName: card.recipientName, senderName: card.senderName, message: card.message } } : {}),
  };
}

/** Disables a published card's share link (REMOVED). One card per invocation; the confirmation is its slug. */
export async function removeCard(input: { slug: string; reason: string; confirm: string; operator: string; now: Date }): Promise<{ removed: boolean; status: string }> {
  if (input.confirm !== input.slug) throw new OpsActionError("CONFIRM_MISMATCH", "Confirm with the card's slug");
  return db.$transaction(async (tx) => {
    const [c] = await tx.$queryRaw<{ id: string; status: string }[]>`SELECT id::text, status::text AS status FROM "Card" WHERE slug = ${input.slug} FOR UPDATE`;
    if (!c) throw new OpsActionError("NOT_FOUND", "No such card");
    if (c.status !== "PUBLISHED") return { removed: false, status: c.status };
    const k = await tx.$executeRaw`UPDATE "Card" SET status = 'REMOVED', "removedAt" = ${input.now}, "removedReason" = ${`moderation: ${input.reason}`.slice(0, 200)} WHERE id = ${c.id}::uuid AND status = 'PUBLISHED'`;
    if (k !== 1) throw new OpsActionError("CAP_EXCEEDED", "unexpected row count; rolled back");
    await tx.auditLog.create({ data: { action: "moderation.card_removed", meta: { operator: input.operator, card: input.slug, reason: input.reason.slice(0, 120) } } });
    return { removed: true, status: "REMOVED" };
  });
}

/** Records a decision on every OPEN report of one card. The confirmation is the card's slug. */
export async function resolveReports(input: { slug: string; decision: ReportDecision; confirm: string; operator: string; now: Date }): Promise<{ resolved: number }> {
  if (input.confirm !== input.slug) throw new OpsActionError("CONFIRM_MISMATCH", "Confirm with the card's slug");
  return db.$transaction(async (tx) => {
    const [c] = await tx.$queryRaw<{ id: string }[]>`SELECT id::text FROM "Card" WHERE slug = ${input.slug}`;
    if (!c) throw new OpsActionError("NOT_FOUND", "No such card");
    const k = await tx.$executeRaw`UPDATE "Report" SET "resolvedAt" = ${input.now}, resolution = ${input.decision}, "resolvedBy" = ${input.operator} WHERE "cardId" = ${c.id}::uuid AND "resolvedAt" IS NULL`;
    if (k > CAPS.reportsPerCard) throw new OpsActionError("CAP_EXCEEDED", `more than ${CAPS.reportsPerCard} reports; rolled back`);
    await tx.auditLog.create({ data: { action: "moderation.reports_resolved", meta: { operator: input.operator, card: input.slug, decision: input.decision, count: k } } });
    return { resolved: k };
  });
}

// ------------------------------------------------------------------ retention

export async function planRetention(category: OpsRetentionCategory, now: Date, operator: string) {
  const plan = await planRetentionCleanup(category, now, { type: "STAFF", id: `ops:${operator}` });
  return { runId: plan.runId, category, cutoff: plan.cutoff.toISOString(), candidates: plan.candidateIds.length, excluded: plan.excluded, planHash: plan.planHash, overCap: plan.candidateIds.length > CAPS.retentionRows };
}

export async function executeRetention(input: { runId: string; confirm: string; operator: string; now: Date; maxRows?: number }): Promise<CleanupResult & { category: string; candidates: number }> {
  const plan = await storedPlan(input.runId);
  if (!plan) throw new OpsActionError("NOT_FOUND", "No such dry run (plan it again)");
  if (!(OPS_RETENTION_CATEGORIES as readonly string[]).includes(plan.category)) throw new OpsActionError("BLOCKED", `${plan.category} is not an operator retention category`);
  const r = await executeRetentionCleanup({ plan, confirmPlanHash: input.confirm, actor: { type: "STAFF", id: `ops:${input.operator}` }, now: input.now, maxRows: Math.min(input.maxRows ?? CAPS.retentionRows, CAPS.retentionRows) });
  await db.auditLog.create({ data: { action: "ops.retention_executed", meta: { operator: input.operator, category: plan.category, outcome: r.outcome, deleted: r.deleted } } });
  return { ...r, category: plan.category, candidates: plan.candidateIds.length };
}

/** Report-only facts (nothing is deleted): what the policy keeps on purpose and what needs a human decision. */
export async function retentionReport(now: Date) {
  const [r] = await db.$queryRaw<{ deletions: bigint; completed: bigint; escalated: bigint; tombstones: bigint; openOld: bigint; removed: bigint; closedWallets: bigint }[]>`
    SELECT (SELECT COUNT(*) FROM "AccountDeletion") AS deletions, (SELECT COUNT(*) FROM "AccountDeletion" WHERE status = 'COMPLETED') AS completed,
           (SELECT COUNT(*) FROM "AccountDeletion" WHERE "escalatedAt" IS NOT NULL AND status <> 'COMPLETED') AS escalated,
           (SELECT COUNT(*) FROM "WelcomeGrantTombstone") AS tombstones,
           (SELECT COUNT(*) FROM "Report" WHERE "resolvedAt" IS NULL AND "createdAt" < ${new Date(now.getTime() - 90 * 86_400_000)}) AS "openOld",
           (SELECT COUNT(*) FROM "Card" WHERE status = 'REMOVED') AS removed,
           (SELECT COUNT(*) FROM "CreditAccount" WHERE "closedAt" IS NOT NULL) AS "closedWallets"`;
  return {
    expiredCards: "not applicable: cards have no expiry in Mawica (a card stays until removed by moderation or its owner's account is deleted)",
    deletedAccountRecords: { deletions: n(r.deletions), completed: n(r.completed), escalatedOpen: n(r.escalated), closedWallets: n(r.closedWallets), welcomeTombstones: n(r.tombstones), policy: "retained (restore safeguard and financial records); never purged by the operator CLI" },
    openReportsOlderThan90Days: n(r.openOld), removedCards: n(r.removed),
  };
}

// ------------------------------------------------------------------ restore (OL-30): registry replay after a database restore

export type RestoreCheck = {
  registry: { entries: number; confirmed: number; completed: number; integrity: "ok" };
  /** Registry deletions whose user row exists again in this database (the number that must be 0 before traffic). */
  userRowsPresent: number;
  /** Registry deletions whose wallet is open again, or whose deletion marker is missing (also fixed by the replay). */
  walletsOpen: number; markersMissing: number;
  /** Registry deletions the replay would change (any of the above). */
  needsReplay: number;
  /** Deletions this database records as registered that the registry does not hold: the registry is incomplete or the wrong one. */
  registeredButMissingFromRegistry: number;
  /** Deletion references (opaque, no personal data) that need the replay; at most 50. */
  references: string[];
  confirmToken: string;
};

async function registryEntries(registry: DeletionRegistry | null | undefined): Promise<RegistryEntry[]> {
  const r = registry === undefined ? configuredDeletionRegistry() : registry;
  if (!r) throw new OpsActionError("BLOCKED", "no deletion registry is configured (MAWICA_DELETION_REGISTRY_BLOB_URL): the restore cannot be checked; keep the restore lock on");
  try { return await r.entries(); } catch (e) {
    if (e instanceof RegistryUnavailableError) throw new OpsActionError("BLOCKED", `${e.message}; nothing was changed, keep the restore lock on`);
    throw e;
  }
}

/** Read-only: verifies the registry (every line's integrity hash) and compares it with this database. Ids and counts only. */
export async function restoreCheck(deps: { registry?: DeletionRegistry | null } = {}): Promise<RestoreCheck> {
  const entries = await registryEntries(deps.registry);
  const rows = entries.length ? await db.$queryRaw<{ reference: string; user: boolean; open: boolean; marker: boolean; wallet: boolean }[]>`
    SELECT e.ref AS reference, (u.id IS NOT NULL) AS "user", (a.id IS NOT NULL AND a."closedAt" IS NULL) AS open, (a.id IS NOT NULL) AS wallet,
           EXISTS (SELECT 1 FROM "AccountDeletion" d WHERE d."accountId" = e.aid AND d.status <> 'REQUESTED') AS marker
      FROM unnest(${entries.map((e) => e.userId)}::uuid[], ${entries.map((e) => e.accountId)}::uuid[], ${entries.map((e) => e.reference)}::text[]) AS e(uid, aid, ref)
      LEFT JOIN "user" u ON u.id = e.uid LEFT JOIN "CreditAccount" a ON a.id = e.aid
     ORDER BY e.ref` : [];
  const pending = rows.filter((r) => r.user || r.open || (r.wallet && !r.marker));
  const known = new Set(entries.map((e) => e.reference));
  const registered = await db.$queryRaw<{ reference: string }[]>`SELECT reference FROM "AccountDeletion" WHERE "registeredAt" IS NOT NULL`;
  const missing = registered.filter((r) => !known.has(r.reference)).length;
  const result = {
    registry: { entries: entries.length, confirmed: entries.filter((e) => e.stage === "CONFIRMED").length, completed: entries.filter((e) => e.stage === "COMPLETED").length, integrity: "ok" as const },
    userRowsPresent: rows.filter((r) => r.user).length, walletsOpen: rows.filter((r) => r.open).length, markersMissing: rows.filter((r) => r.wallet && !r.marker).length,
    needsReplay: pending.length, registeredButMissingFromRegistry: missing, references: pending.slice(0, 50).map((r) => r.reference),
  };
  return { ...result, confirmToken: token("RESTORE", entries.length, pending.map((r) => r.reference)) };
}

export type RestoreReplayOutcome = { reapplied: number; subscriptionsToReconcile: string[]; after: RestoreCheck };

/**
 * Replays the deletion registry onto this (restored) database through reapplyDeletionsFromRegistry. Refuses unless the restore lock is
 * on in this process and the token matches the dry run. Fails safe: an unreadable registry changes nothing.
 */
export async function restoreReplay(input: { confirm: string; operator: string; now: Date; restoreLock: boolean }, deps: { registry?: DeletionRegistry | null } & DeletionDeps = {}): Promise<RestoreReplayOutcome> {
  if (!input.restoreLock) throw new OpsActionError("BLOCKED", "MAWICA_RESTORE_LOCK=1 is not set on this job: the replay only runs while customer access is locked");
  const before = await restoreCheck(deps);
  if (before.registeredButMissingFromRegistry > 0) throw new OpsActionError("BLOCKED", `${before.registeredButMissingFromRegistry} registered deletion(s) are missing from the registry (wrong or incomplete registry): escalate to engineering, keep the restore lock on`);
  if (input.confirm !== before.confirmToken) throw new OpsActionError("CONFIRM_MISMATCH", "The confirmation token does not match the current check (run the dry run again)");
  const registry = deps.registry === undefined ? configuredDeletionRegistry() : deps.registry;
  if (!registry) throw new OpsActionError("BLOCKED", "no deletion registry is configured");
  let r: { reapplied: number; subscriptionsToReconcile: string[] };
  try { r = await reapplyDeletionsFromRegistry(registry, input.now, deps); } catch (e) {
    if (e instanceof RegistryUnavailableError) throw new OpsActionError("BLOCKED", `${e.message}; nothing was changed, keep the restore lock on`);
    throw e;
  }
  await db.auditLog.create({ data: { action: "ops.restore_replayed", meta: { operator: input.operator, reapplied: r.reapplied, subscriptionsToReconcile: r.subscriptionsToReconcile.length } } });
  return { ...r, after: await restoreCheck(deps) };
}
