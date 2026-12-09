import "server-only";
import { after } from "next/server";
import { db } from "@/lib/db";
import { sendModerationAlert } from "@/modules/email/moderation-alert";
import { hit } from "@/modules/security/rate-limit";
import { notifyModeratorsOfReport, type ReportAlertInput } from "./report-alert";

/**
 * Called by POST /api/cards/[slug]/report after the report row is stored. The notice is sent with `after()`, i.e. once the response
 * has been sent, so a slow or failing provider never delays or fails the reporter's request. Nothing at all happens (no rate-limit
 * row, no query) while MODERATION_NOTIFY_EMAIL is unset. Read from process.env at call time (configuration, not a secret).
 */
export function scheduleReportAlert(input: ReportAlertInput): void {
  const target = process.env.MODERATION_NOTIFY_EMAIL;
  if (!target?.trim()) return;
  const run = async () => {
    await notifyModeratorsOfReport(input, {
      target,
      limiter: hit,
      countOpenReports: (cardId) => db.report.count({ where: { cardId, resolvedAt: null } }),
      send: sendModerationAlert,
    });
  };
  try {
    after(run);
  } catch {
    void run(); // outside a request scope (scripts): still notify, still never throw (run() never rejects)
  }
}
