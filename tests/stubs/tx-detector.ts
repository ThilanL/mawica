import { db } from "@/lib/db";
import type { StripeGateway } from "@/modules/billing/stripe-gateway";

/**
 * P2C (D5) test helper: detects a database transaction held open while Stripe is called. Every gateway call first counts the other
 * connections to the test database that sit "idle in transaction" (a transaction is open and waiting on the application, as it would
 * be while awaiting a Stripe response). Test files run one at a time, so any such connection is this test's own.
 */
export async function openTransactions(): Promise<number> {
  const [r] = await db.$queryRaw<{ n: number }[]>`
    SELECT count(*)::int AS n FROM pg_stat_activity
     WHERE datname = current_database() AND pid <> pg_backend_pid() AND state IN ('idle in transaction', 'idle in transaction (aborted)')`;
  return r.n;
}

export type GatewayCall = { method: string; openTransactions: number };

/** Wraps a (fake) gateway: each call records its method and how many transactions were open at that moment. */
export function transactionGuardedGateway(gateway: StripeGateway, calls: GatewayCall[]): StripeGateway {
  return new Proxy(gateway, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== "function") return value;
      return async (...args: unknown[]) => {
        calls.push({ method: String(prop), openTransactions: await openTransactions() });
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
}

/** The calls that happened while a transaction was open (should be none). */
export const callsInsideTransactions = (calls: GatewayCall[]) => calls.filter((c) => c.openTransactions > 0).map((c) => c.method);
