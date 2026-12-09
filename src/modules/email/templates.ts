import type { OutboundEmail } from "./types";

/** The code is in the body only, never the subject: subjects show in lock screens, logs and provider dashboards. */
export function authCodeEmail(to: string, otp: string, expiresInMinutes: number): OutboundEmail {
  return {
    to,
    subject: "Your mawica. sign-in code",
    text: `Your mawica. sign-in code is ${otp}.\n\nIt expires in ${expiresInMinutes} minutes. If you did not ask for it, you can ignore this email; nobody can sign in without the code.\n`,
  };
}

export type ModerationReportFacts = { slug: string; reason: string; openReports: number; at: Date };

/**
 * OL-06 new-report notice to Mawica's moderators. Deliberately minimal: card slug, reason CATEGORY (enum), open-report count, time and
 * the read-only operator command. Never the card text, the reporter's free-text details, any hash, IP or email address.
 */
export function moderationReportEmail(to: string, f: ModerationReportFacts): OutboundEmail {
  const when = f.at.toISOString();
  return {
    to,
    subject: `mawica. moderation: new report (${f.reason})`,
    text: [
      "A card was reported on mawica.",
      "",
      `Card: ${f.slug}`,
      `Reason category: ${f.reason}`,
      `Open reports on this card: ${f.openReports}`,
      `Reported at (UTC): ${when}`,
      "",
      "Review it (read-only) with:",
      `infra/production/prod.sh ops -- reports show --card ${f.slug}`,
      "",
      "At most one notice is sent per card per hour, and a few per hour in total. Everything open:",
      "infra/production/prod.sh ops -- reports list",
      "Follow docs/launch/moderation-workflow.md. Do not forward this email outside the moderation team.",
      "",
    ].join("\n"),
  };
}
