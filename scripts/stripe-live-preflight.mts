/**
 * P3 production-key preflight (Premium Pass RC). READ-ONLY: GET requests only; nothing is created, changed or deleted.
 *
 * Checks the restricted LIVE key the production app will use: key form (rk_live_ only), authenticated account identity
 * (GET /v1/account: id, AU, aud, charges/payouts, capabilities, outstanding requirements), the configured live prices of the
 * requested products (amount, currency, type, interval, lookup key, product, livemode) and the read permissions the app needs.
 * Logic and check codes: src/modules/billing/preflight.ts. Exit 0 only if every required check passes (1 fail, 2 usage, 3 unknown).
 *
 * The key is read ONLY from a hidden prompt (or STRIPE_SECRET_KEY with --from-env), never from argv, and is never printed, logged
 * or written anywhere. The output is safe to paste into a ticket. This script does not read .env.local.
 *
 *   MAWICA_STRIPE_LIVE_ACCOUNT=acct_… MAWICA_STRIPE_LIVE_PRICE_IDS=premium_card=price_… \
 *     npx tsx scripts/stripe-live-preflight.mts --production-key --products premium
 */
import { createPreflightStripe, readerFromStripe, runPreflight } from "../src/modules/billing/preflight.ts";

/** Reads a line from the terminal without echoing it. Refuses when stdin is not a terminal (no piping keys through files). */
function promptHidden(question: string): Promise<string> {
  const stdin = process.stdin;
  if (!stdin.isTTY || typeof stdin.setRawMode !== "function") return Promise.reject(new Error("no terminal"));
  return new Promise((resolve, reject) => {
    let value = "";
    process.stderr.write(question);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    const done = (fn: () => void) => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.removeListener("data", onData);
      process.stderr.write("\n");
      fn();
    };
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n" || ch === "\u0004") return done(() => resolve(value));
        if (ch === "\u0003") return done(() => reject(new Error("cancelled")));
        if (ch === "\u007f" || ch === "\b") value = value.slice(0, -1);
        else if (ch >= " ") value += ch;
      }
    };
    stdin.on("data", onData);
  });
}

const code = await runPreflight({
  argv: process.argv.slice(2),
  env: process.env,
  promptKey: () => promptHidden("Restricted live key (rk_live_…, input hidden): "),
  makeReader: (key) => readerFromStripe(createPreflightStripe(key)),
  out: (s) => console.log(s),
  err: (s) => console.error(s),
});
process.exit(code);
