import "server-only";
import { db } from "@/lib/db";
import { holowishProcessingOpen } from "./flags";

/**
 * Processing wake-up notifications (HW4-B2 prepares the outbox; the Azure queue notifier and the worker arrive in HW4-B3).
 *
 * The HoloProcessingJob row is the source of truth and doubles as a transactional outbox: it is created in the completion transaction with
 * notifiedAt NULL. After the commit the web process tries to send a wake-up; only a confirmed send sets notifiedAt. If the send fails, or the
 * process dies first, notifyPendingJobs re-sends every job still unconfirmed after a short delay. A duplicate wake-up is harmless: the worker
 * claims jobs through the database lease, never from the message itself.
 */
export interface HoloJobNotifier {
  notify(mediaId: string): Promise<void>;
}

/** No queue is configured in HW4-B2: completed uploads wait QUARANTINED, with their outbox entry, until HW4-B3. */
export function configuredHoloNotifier(): HoloJobNotifier | null {
  return null;
}

export async function notifyJob(notifier: HoloJobNotifier, mediaId: string, now: Date = new Date()): Promise<boolean> {
  try {
    await notifier.notify(mediaId);
  } catch {
    return false;
  }
  await db.holoProcessingJob.updateMany({ where: { mediaId, notifiedAt: null }, data: { notifiedAt: now } });
  return true;
}

/** Re-sends unconfirmed wake-ups older than `olderThanMs`. Does nothing while processing is closed. */
export async function notifyPendingJobs(notifier: HoloJobNotifier | null, opts: { now?: Date; olderThanMs?: number; limit?: number } = {}): Promise<{ sent: number; failed: number }> {
  if (!notifier || !holowishProcessingOpen()) return { sent: 0, failed: 0 };
  const now = opts.now ?? new Date();
  const due = await db.holoProcessingJob.findMany({
    where: { notifiedAt: null, createdAt: { lt: new Date(now.getTime() - (opts.olderThanMs ?? 30_000)) } },
    orderBy: { createdAt: "asc" },
    take: opts.limit ?? 100,
    select: { mediaId: true },
  });
  let sent = 0, failed = 0;
  for (const j of due) {
    if (await notifyJob(notifier, j.mediaId, now)) sent++;
    else failed++;
  }
  return { sent, failed };
}
