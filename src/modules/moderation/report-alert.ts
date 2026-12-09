import type { ModerationReportFacts } from "@/modules/email/templates";
import type { SendOutcome } from "@/modules/email/types";

/**
 * OL-06: tell the moderators that a card was reported, so a report no longer notifies nobody.
 *
 * - Off unless MODERATION_NOTIFY_EMAIL is set (one plain address, e.g. hello@mawica.com; configuration, not a secret).
 * - The email carries only: card slug, reason category, number of open reports on the card, time, and the operator command
 *   (templates.ts moderationReportEmail). No card content, reporter details/hash, IP or email address.
 * - Rate-limited with the RateLimit table: at most one notice per card per hour and NOTIFY_CAPS.globalPerHour in total, so a report
 *   flood cannot spam the mailbox or eat the provider capacity that sign-in codes share.
 * - Never throws: a failure here must never fail the report request. Log lines carry outcome codes only.
 */
export const NOTIFY_CAPS = { perCardPerHour: 1, globalPerHour: 10 } as const;

export type AlertOutcome = "sent" | "not_configured" | "misconfigured" | "card_suppressed" | "global_suppressed" | "send_failed" | "error";

export type ReportAlertInput = { cardId: string; slug: string; reason: string; at: Date };

export type ReportAlertDeps = {
  /** Raw MODERATION_NOTIFY_EMAIL value. */
  target: string | undefined;
  limiter: (key: string, limit: number, windowSeconds: number) => Promise<{ allowed: boolean }>;
  countOpenReports: (cardId: string) => Promise<number>;
  send: (to: string, facts: ModerationReportFacts) => Promise<SendOutcome>;
  log?: (l: { event: "moderation.alert"; outcome: AlertOutcome; reason?: string }) => void;
};

const ADDRESS = /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/;

/** undefined = not configured; null = set but not one plain address (never sends; never echoes the value). */
export function moderationNotifyTarget(raw: string | undefined): string | null | undefined {
  const v = raw?.trim();
  if (!v) return undefined;
  return ADDRESS.test(v) ? v.toLowerCase() : null;
}

const defaultLog: NonNullable<ReportAlertDeps["log"]> = (l) => console.info(JSON.stringify(l));

export async function notifyModeratorsOfReport(input: ReportAlertInput, deps: ReportAlertDeps): Promise<AlertOutcome> {
  const log = deps.log ?? defaultLog;
  const done = (outcome: AlertOutcome, extra: { reason?: string } = {}) => {
    try { log({ event: "moderation.alert", outcome, ...extra }); } catch { /* logging must not break the report path either */ }
    return outcome;
  };
  try {
    const to = moderationNotifyTarget(deps.target);
    if (to === undefined) return "not_configured"; // silent: the default, nothing changes until configured
    if (to === null) return done("misconfigured");
    // Per-card first, so repeat reports on one card never consume the global budget.
    if (!(await deps.limiter(`mod-alert:card:${input.slug}`, NOTIFY_CAPS.perCardPerHour, 3600)).allowed) return done("card_suppressed");
    if (!(await deps.limiter("mod-alert:global", NOTIFY_CAPS.globalPerHour, 3600)).allowed) return done("global_suppressed");
    const openReports = await deps.countOpenReports(input.cardId);
    const r = await deps.send(to, { slug: input.slug, reason: input.reason, openReports, at: input.at });
    return r.ok ? done("sent") : done("send_failed", { reason: r.reason });
  } catch {
    return done("error"); // error text could contain anything: dropped
  }
}
