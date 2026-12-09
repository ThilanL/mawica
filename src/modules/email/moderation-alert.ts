import "server-only";
import { env } from "@/lib/env";
import { hit } from "@/modules/security/rate-limit";
import { createEmailService, type EmailService } from "./service";
import { moderationReportEmail, type ModerationReportFacts } from "./templates";
import type { SendOutcome } from "./types";

let service: EmailService | undefined;
/**
 * Same provider, sender (EMAIL_FROM_AUTH on mail.mawica.com), kill switch, staging recipient allowlist and global provider caps as
 * sign-in codes (the limiter keys are per transport, so both purposes share them). A separate instance only so the local outbox labels
 * the line with its own purpose. Config problems are already logged once by the sign-in service.
 *
 * Like sign-in codes, and unlike card delivery, this does NOT read EMAIL_DELIVERY_ENABLED: that switch governs customer card delivery
 * (modules/delivery), while this is an operational notice to Mawica's own mailbox.
 */
function getService(): EmailService {
  service ??= createEmailService({ ...env, NODE_ENV: process.env.NODE_ENV, MAWICA_DEPLOY_ENV: process.env.MAWICA_DEPLOY_ENV }, { limiter: hit, outboxMeta: () => ({ purpose: "moderation-alert" }) });
  return service;
}

/** Never throws (the service catches transport errors); callers still guard, because a report must never fail on this. */
export async function sendModerationAlert(to: string, facts: ModerationReportFacts): Promise<SendOutcome> {
  return getService().send("moderation-alert", moderationReportEmail(to, facts));
}
