// E2B B5: prints the newest local sign-in code for one @example.test sandbox user from the LOCAL dev outbox (.local-mail/outbox.jsonl).
// Development only; the outbox never exists in production. For the owner's own terminal.
//   npx tsx scripts/e2b-b5-otp.mts --email mawica-b5-buyer@example.test
import { readFileSync } from "node:fs";
const i = process.argv.indexOf("--email");
const email = (i >= 0 ? process.argv[i + 1] : "")?.trim().toLowerCase();
if (!/^[a-z0-9.+-]+@example\.test$/.test(email)) { console.error("usage: e2b-b5-otp.mts --email <...@example.test>"); process.exit(2); }
const lines = (() => { try { return readFileSync(process.env.MAIL_LOCAL_OUTBOX ?? ".local-mail/outbox.jsonl", "utf8").trim().split("\n"); } catch { return []; } })();
const last = lines.map((l) => { try { return JSON.parse(l) as { to?: string; otp?: string; at?: string }; } catch { return {}; } }).filter((m) => m.to?.toLowerCase() === email && m.otp).at(-1);
console.log(last ? `code ${last.otp} (sent ${last.at})` : "no code found for that address yet");
