// E2B B5 scenarios S7 and S9: re-delivers ONE real sandbox event to the LOCAL webhook endpoint, to prove duplicate handling (S7) and
// signature enforcement (S9). Reads the event with the runtime key (Events: Read) and signs locally with STRIPE_WEBHOOK_SECRET, exactly
// as Stripe would on a redelivery. Never creates or changes anything at Stripe. Prints the HTTP status and body only.
//   npx tsx --conditions=react-server scripts/e2b-b5-webhook-replay.mts --event evt_... --mode resend     expect 200, duplicate
//   ... --mode tamper     expect 400 (payload changed after signing)      ... --mode unsigned   expect 400 (no signature)
//   ... --mode livemode   (P-6, consolidated window SEC-04) the same event re-signed locally as a LIVE-mode event under a derived id
//                         (<id>livemodecheck), so the signature is valid and only the mode is wrong: expect 200 with the event recorded
//                         IGNORED / LIVE_MODE and no effect. Sent only to the local endpoint, like every mode.
import Stripe from "stripe";
try { process.loadEnvFile(".env.local"); } catch { /* exported environment */ }
const arg = (n: string) => { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : undefined; };
const id = arg("event") ?? "", mode = arg("mode") ?? "resend";
if (!/^evt_[A-Za-z0-9]+$/.test(id) || !["resend", "tamper", "unsigned", "livemode"].includes(mode)) { console.error("usage: e2b-b5-webhook-replay.mts --event evt_... --mode resend|tamper|unsigned|livemode"); process.exit(2); }
const key = process.env.STRIPE_SECRET_KEY?.trim() ?? "", secret = process.env.STRIPE_WEBHOOK_SECRET?.trim() ?? "";
if (!/^rk_test_[A-Za-z0-9]{16,255}$/.test(key)) { console.error("Refusing: STRIPE_SECRET_KEY must be a restricted sandbox key"); process.exit(2); }
const target = arg("url") ?? "http://localhost:3000/api/stripe/webhook";
if (!["localhost", "127.0.0.1"].includes(new URL(target).hostname)) { console.error("Refusing: local endpoint only"); process.exit(2); }

const stripe = new Stripe(key, { apiVersion: "2026-11-18.endive", maxNetworkRetries: 1 });
const event = await stripe.events.retrieve(id);
if (event.livemode) { console.error("Refusing: live event"); process.exit(2); }
const sent = mode === "livemode"
  ? { ...event, id: `${event.id}livemodecheck`, livemode: true, data: { ...event.data, object: { ...(event.data.object as unknown as Record<string, unknown>), livemode: true } } }
  : event;
const payload = JSON.stringify(sent);
const headers: Record<string, string> = { "content-type": "application/json" };
if (mode !== "unsigned") headers["stripe-signature"] = Stripe.webhooks.generateTestHeaderString({ payload, secret });
const body = mode === "tamper" ? payload.replace('"livemode":false', '"livemode":false,"mawica_tampered":true') : payload;
const res = await fetch(target, { method: "POST", headers, body });
console.log(JSON.stringify({ mode, type: event.type, status: res.status, body: (await res.text()).slice(0, 200) }));
