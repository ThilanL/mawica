import "server-only";

/**
 * Notification channels (Stripe Phase 3E, P3-8). IN_APP is the only active channel and is pull-based: the customer reads the outbox in
 * their account, so it never "delivers" anything. EMAIL and PUSH are interfaces for a later, separately approved phase: they are
 * disabled in code (not by configuration) and refuse every delivery. Nothing here sends email, SMS or push, and nothing marks an intent sent.
 */
export type ChannelName = "IN_APP" | "EMAIL" | "PUSH";
export type OutboundIntent = { id: string; accountId: string; kind: string; reason: string | null };

export interface NotificationChannel {
  readonly name: ChannelName;
  readonly enabled: boolean;
  deliver(intent: OutboundIntent): Promise<void>;
}

export class ChannelDisabledError extends Error {
  constructor(public readonly channel: ChannelName) { super(`${channel} notifications are disabled`); }
}

const disabled = (name: ChannelName): NotificationChannel => ({
  name, enabled: false,
  async deliver() { throw new ChannelDisabledError(name); },
});

export const CHANNELS: Readonly<Record<ChannelName, NotificationChannel>> = Object.freeze({
  IN_APP: { name: "IN_APP", enabled: true, async deliver() { /* pull-based: rendered from the outbox in the account pages */ } },
  EMAIL: disabled("EMAIL"),
  PUSH: disabled("PUSH"),
});
