/**
 * B12 operator CLI (scripts/ops.mts; production: the caj-mawica-prd-ops job, started by `infra/production/prod.sh ops`).
 * Every command is a DRY RUN unless `--execute --confirm <token>` is given, where the token is printed by the dry run. One target per
 * invocation. Guards run before anything connects (guard.ts). Output never contains a full email, an IP address or card text (unless
 * `--show-content`, for review only). Exit codes: 0 ok, 1 unexpected error, 2 refused / usage, 3 confirmation mismatch, 4 blocked or
 * not finished (see output).
 */
import { assertOpsEnvironment, OpsRefusal, operatorId, redact } from "./guard";
import { BILLING_USAGE, type BillingCliDeps } from "./billing-cli";

/** `billing` holds the test seams of the billing commands (signing keys, billing environment); production passes nothing. */
export type OpsIo = { out: (line: string) => void; err: (line: string) => void; now?: () => Date; billing?: BillingCliDeps };

export const USAGE = `Mawica operator CLI (dry run unless --execute --confirm <token>)
  ops --env production|staging|test [--operator <handle>] <command>
  account lookup --email-sha256 <hex>            (test only: --email <address>)   read-only
  account delete --user <id> --verified-by email-reply|signed-in-request [--acknowledge-forfeiture] [--execute --confirm <token>]
  account status --reference <MWC-XXXX-XXXX>                                         read-only
  account resume --reference <MWC-XXXX-XXXX> [--execute --confirm <reference>]
  account suspend --user <id> --reason <text> [--execute --confirm <token>]
  account unsuspend --user <id> [--execute --confirm <token>]
  allowance show --user <id>                                                         read-only
  allowance grant --user <id> --cards <1-100 per month> --holowish yes|no --reason <text> [--execute --confirm <token>]
  allowance revoke --user <id> --reason <text> [--execute --confirm <token>]
  reports list [--status open|resolved|all] [--limit <n>]                            read-only
  reports show --card <slug> [--show-content]                                        read-only (content: review only)
  reports resolve --card <slug> --decision REMOVED|NO_ACTION|ACCOUNT_SUSPENDED|ESCALATED [--execute --confirm <slug>]
  card remove --card <slug> --reason <text> [--execute --confirm <slug>]
  retention plan --category EXPIRED_SESSION|EXPIRED_VERIFICATION|UNCLAIMED_MEDIA|RETIRED_CARD_MEDIA|CONTENT_REPORT|RATE_LIMIT|AUTH_RATE_LIMIT|APPLICATION_LOG
  retention execute --run <runId> [--execute --confirm <planHash>]
  retention report                                                                   read-only
  restore check                                  read-only: registry integrity vs this database (exit 4 until clean)
  restore replay [--execute --confirm <token>]   only with MAWICA_RESTORE_LOCK=1 on the job (after a database restore)
${BILLING_USAGE}`;

const BOOLEAN = new Set(["execute", "show-content", "acknowledge-forfeiture", "help", "open", "stripe"]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SLUG = /^[A-Za-z0-9_-]{4,16}$/;
const REFERENCE = /^MWC-[0-9A-Z]{4}-[0-9A-Z]{4}$/;

/** `@b64:<base64url of a JSON string array>` is how prod.sh passes arguments through `az containerapp job start --args` intact. */
export function decodeArgv(argv: string[]): string[] {
  if (argv.length === 1 && argv[0].startsWith("@b64:")) {
    let v: unknown;
    try { v = JSON.parse(Buffer.from(argv[0].slice(5), "base64url").toString("utf8")); } catch { throw new OpsRefusal("Refusing: unreadable @b64 arguments"); }
    if (!Array.isArray(v) || !v.every((x) => typeof x === "string") || v.length > 40) throw new OpsRefusal("Refusing: unreadable @b64 arguments");
    return v;
  }
  return argv;
}

export function parseArgs(argv: string[]): { words: string[]; flags: Record<string, string | true> } {
  const words: string[] = [], flags: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const k = a.slice(2);
      if (BOOLEAN.has(k)) { flags[k] = true; continue; }
      const v = argv[i + 1];
      if (v === undefined || v.startsWith("--")) throw new OpsRefusal(`Refusing: --${k} needs a value`);
      if (k in flags) throw new OpsRefusal(`Refusing: --${k} given twice (one target per invocation)`);
      flags[k] = v; i++;
    } else words.push(a);
  }
  return { words, flags };
}

/** The database server this execution uses (host name only: confirms which server a restore step ran against). */
const dbHost = (env: Record<string, string | undefined>) => { try { return new URL(env.DATABASE_URL ?? "").hostname; } catch { return "unknown"; } };

export async function runOps(rawArgv: string[], env: Record<string, string | undefined>, io: OpsIo): Promise<number> {
  const out = (x: unknown) => io.out(redact(typeof x === "string" ? x : JSON.stringify(x, null, 2)));
  const now = io.now ?? (() => new Date());
  let code = 0;
  try {
    const { words, flags } = parseArgs(decodeArgv(rawArgv));
    // OPS_DONE also after help: prod.sh waits (up to 10 minutes) for this line in the job log.
    if (flags.help || words.length === 0 || words[0] === "help") { out(USAGE); io.out("OPS_DONE exit=0"); return 0; }
    const opsEnv = assertOpsEnvironment(typeof flags.env === "string" ? flags.env : undefined, env);
    const str = (k: string, re?: RegExp, what?: string): string => {
      const v = flags[k];
      if (typeof v !== "string" || (re && !re.test(v))) throw new OpsRefusal(`Refusing: --${k} ${what ?? "<value>"} is required`);
      return v;
    };
    const execute = flags.execute === true;
    const operator = () => operatorId(typeof flags.operator === "string" ? flags.operator : env.MAWICA_OPERATOR);
    const confirm = () => { if (!execute) throw new Error("unreachable"); return str("confirm", /^.{1,80}$/, "<token from the dry run>"); };
    const cmd = words.slice(0, 2).join(" ");
    out(`OPS env=${opsEnv} command="${cmd}" mode=${execute ? "EXECUTE" : "DRY-RUN"}`);
    if (execute && typeof flags.confirm !== "string") throw new OpsRefusal("Refusing: --execute needs --confirm <token from the dry run>");
    const S = await import("./service");
    const reason = () => { const r = str("reason", /^[^\n]{3,120}$/, "<3-120 characters, no personal data>"); return r; };

    if (words[0] === "billing") {
      // P2D: the billing commands authenticate the operator themselves (operator-auth.ts) and carry their own confirmations.
      const { runBillingCommand } = await import("./billing-cli");
      code = await runBillingCommand({ words, flags, env, opsEnv, now, out, deps: io.billing ?? {} });
      io.out(`OPS_DONE exit=${code}`);
      return code;
    }

    switch (cmd) {
      case "account lookup": {
        if (execute) throw new OpsRefusal("Refusing: lookup is read-only");
        let userId: string | null;
        if (typeof flags.email === "string") {
          if (opsEnv !== "test") throw new OpsRefusal("Refusing: a raw --email is not accepted here (it would be stored in the job execution); use --email-sha256 (prod.sh ops asks for the address at a hidden prompt)");
          userId = await S.findUserId({ email: flags.email });
        } else userId = await S.findUserId({ emailSha256: str("email-sha256", /^[0-9a-f]{64}$/, "<sha256 hex of the lower-cased email>") });
        const look = userId ? await S.lookupAccount(userId) : null;
        if (!look) { out("No account with that email."); code = 4; break; }
        out(look);
        break;
      }
      case "account delete": {
        const userId = str("user", UUID, "<user id from account lookup>");
        const verifiedBy = str("verified-by", /^(email-reply|signed-in-request)$/, "email-reply|signed-in-request") as "email-reply" | "signed-in-request";
        if (!execute) {
          const p = await S.previewDeletion(userId, now());
          if (!p) { out("No such account (already deleted? use: account status / account resume --reference <MWC-...>)."); code = 4; break; }
          out(p);
          if (p.blockers.length) { out(`BLOCKED: ${p.blockers.join("; ")}`); code = 4; break; }
          out(`To execute: account delete --user ${userId} --verified-by ${verifiedBy}${p.forfeitablePasses ? " --acknowledge-forfeiture" : ""} --execute --confirm ${p.confirmToken}`);
          break;
        }
        const r = await S.executeDeletion({ userId, confirm: confirm(), operator: operator(), verifiedBy, acknowledgeForfeiture: flags["acknowledge-forfeiture"] === true, now: now() });
        out(r);
        if (r.status !== "COMPLETED") { out(`NOT FINISHED: deletion ${r.reference} is ${r.status}. Check: account status --reference ${r.reference}; re-run: account resume --reference ${r.reference}`); code = 4; }
        break;
      }
      case "account status": {
        const s = await S.deletionStatus(str("reference", REFERENCE, "<MWC-XXXX-XXXX>"));
        if (!s) { out("No such deletion reference."); code = 4; break; }
        out(s);
        break;
      }
      case "account resume": {
        const reference = str("reference", REFERENCE, "<MWC-XXXX-XXXX>");
        if (!execute) {
          const s = await S.deletionStatus(reference);
          if (!s) { out("No such deletion reference."); code = 4; break; }
          out(s);
          if (s.status !== "COMPLETED") out(`To resume: account resume --reference ${reference} --execute --confirm ${reference}`);
          break;
        }
        if (confirm() !== reference) { out("Confirmation mismatch: confirm with the reference."); code = 3; break; }
        const r = await S.resumeDeletion({ reference, operator: operator(), now: now() });
        out(r);
        if (r.status !== "COMPLETED") code = 4;
        break;
      }
      case "account suspend":
      case "account unsuspend": {
        const userId = str("user", UUID, "<user id from account lookup>");
        const suspend = cmd === "account suspend";
        const why = suspend ? reason() : "";
        if (!execute) {
          const look = await S.lookupAccount(userId);
          if (!look) { out("No such account."); code = 4; break; }
          out({ userId, maskedEmail: look.maskedEmail, suspended: look.suspended, activeSessions: look.activeSessions, effect: suspend ? "revoke every session; block sign-in, publishing and scheduling; hold scheduled deliveries" : "allow sign-in, publishing and scheduled deliveries again" });
          out(`To execute: ${cmd} --user ${userId}${suspend ? ` --reason "${why}"` : ""} --execute --confirm ${suspend ? S.suspendToken(userId) : S.unsuspendToken(userId)}`);
          break;
        }
        const r = suspend ? await S.suspend({ userId, reason: why, confirm: confirm(), operator: operator(), now: now() }) : await S.unsuspend({ userId, confirm: confirm(), operator: operator(), now: now() });
        out(r);
        break;
      }
      case "allowance show": {
        if (execute) throw new OpsRefusal("Refusing: allowance show is read-only");
        const v = await S.allowanceView(str("user", UUID, "<user id from account lookup>"), now());
        if (!v) { out("No such account."); code = 4; break; }
        out(v);
        break;
      }
      case "allowance grant": {
        const userId = str("user", UUID, "<user id from account lookup>");
        const monthlyCards = Number(str("cards", /^([1-9][0-9]?|100)$/, "<1-100>"));
        const includesHoloWish = str("holowish", /^(yes|no)$/, "yes|no") === "yes";
        const why = reason();
        if (!execute) {
          const v = await S.allowanceView(userId, now());
          if (!v) { out("No such account."); code = 4; break; }
          out({ ...v, proposed: { monthlyCards, includesHoloWish, effect: "complimentary cards of any type each wallet month, used before plan credits and purchased passes; no rollover; no payment, order, plan or administrator right" } });
          const blocked = !v.emailVerified ? "the address is not verified" : v.history.some((h) => !h.revokedAt) ? "an allowance is already active (revoke it first)" : null;
          if (blocked) { out(`BLOCKED: ${blocked}`); code = 4; break; }
          out(`To execute: allowance grant --user ${userId} --cards ${monthlyCards} --holowish ${includesHoloWish ? "yes" : "no"} --reason "${why}" --execute --confirm ${S.allowanceGrantToken(userId, monthlyCards, includesHoloWish)}`);
          break;
        }
        await S.grantComplimentary({ userId, monthlyCards, includesHoloWish, reason: why, confirm: confirm(), operator: operator(), now: now() });
        out((await S.allowanceView(userId, now()))!);
        break;
      }
      case "allowance revoke": {
        const userId = str("user", UUID, "<user id from account lookup>");
        const why = reason();
        if (!execute) {
          const v = await S.allowanceView(userId, now());
          if (!v) { out("No such account."); code = 4; break; }
          out({ ...v, effect: "withdraws the unused cards now; normal entitlement rules apply to the next card; published and scheduled cards are kept" });
          if (!v.history.some((h) => !h.revokedAt)) { out("BLOCKED: no active allowance"); code = 4; break; }
          out(`To execute: allowance revoke --user ${userId} --reason "${why}" --execute --confirm ${S.allowanceRevokeToken(userId)}`);
          break;
        }
        out({ withdrawn: (await S.revokeComplimentary({ userId, reason: why, confirm: confirm(), operator: operator(), now: now() })).withdrawn });
        out((await S.allowanceView(userId, now()))!);
        break;
      }
      case "reports list": {
        if (execute) throw new OpsRefusal("Refusing: reports list is read-only");
        const status = (typeof flags.status === "string" ? flags.status : "open") as "open" | "resolved" | "all";
        if (!["open", "resolved", "all"].includes(status)) throw new OpsRefusal("Refusing: --status open|resolved|all");
        const rows = await S.listReports(status, Number(typeof flags.limit === "string" ? flags.limit : 50) || 50);
        out(rows.length ? rows : "No reports.");
        break;
      }
      case "reports show": {
        if (execute) throw new OpsRefusal("Refusing: reports show is read-only");
        const d = await S.showReports(str("card", SLUG, "<slug>"), { showContent: flags["show-content"] === true });
        if (!d) { out("No such card."); code = 4; break; }
        if (d.content) out("NOTE: --show-content prints the card text for moderation review only. Do not copy it anywhere.");
        out(d);
        break;
      }
      case "reports resolve": {
        const slug = str("card", SLUG, "<slug>");
        const decision = str("decision", /^(REMOVED|NO_ACTION|ACCOUNT_SUSPENDED|ESCALATED)$/, "REMOVED|NO_ACTION|ACCOUNT_SUSPENDED|ESCALATED") as (typeof S.REPORT_DECISIONS)[number];
        if (!execute) {
          const d = await S.showReports(slug, { showContent: false });
          if (!d) { out("No such card."); code = 4; break; }
          out({ card: slug, openReports: d.reports.filter((r) => !r.resolvedAt).length, decision });
          out(`To execute: reports resolve --card ${slug} --decision ${decision} --execute --confirm ${slug}`);
          break;
        }
        out(await S.resolveReports({ slug, decision, confirm: confirm(), operator: operator(), now: now() }));
        break;
      }
      case "card remove": {
        const slug = str("card", SLUG, "<slug>");
        const why = reason();
        if (!execute) {
          const d = await S.showReports(slug, { showContent: false });
          if (!d) { out("No such card."); code = 4; break; }
          out({ card: d.card, effect: d.card.status === "PUBLISHED" ? "the share link stops working (status REMOVED); text and photo are kept until retention / account deletion" : `nothing: the card is ${d.card.status}` });
          if (d.card.status === "PUBLISHED") out(`To execute: card remove --card ${slug} --reason "${why}" --execute --confirm ${slug}`);
          break;
        }
        const r = await S.removeCard({ slug, reason: why, confirm: confirm(), operator: operator(), now: now() });
        out(r);
        if (!r.removed) code = 4;
        break;
      }
      case "retention plan": {
        if (execute) throw new OpsRefusal("Refusing: retention plan is the dry run; use retention execute --run <runId>");
        const category = str("category", new RegExp(`^(${S.OPS_RETENTION_CATEGORIES.join("|")})$`), S.OPS_RETENTION_CATEGORIES.join("|")) as (typeof S.OPS_RETENTION_CATEGORIES)[number];
        const p = await S.planRetention(category, now(), operator());
        out(p);
        if (p.candidates === 0) out("Nothing to delete.");
        else if (p.overCap) { out(`BLOCKED: ${p.candidates} rows exceed the per-run cap of ${S.CAPS.retentionRows}; engineering review required.`); code = 4; }
        else out(`To execute (within 24 h): retention execute --run ${p.runId} --execute --confirm ${p.planHash}`);
        break;
      }
      case "retention execute": {
        const runId = str("run", UUID, "<runId from retention plan>");
        if (!execute) { out("Dry run: retention execute only runs with --execute --confirm <planHash> printed by retention plan."); break; }
        const r = await S.executeRetention({ runId, confirm: confirm(), operator: operator(), now: now() });
        out(r);
        if (r.outcome !== "DELETED") code = r.outcome === "REFUSED_PLAN_MISMATCH" ? 3 : 4;
        break;
      }
      case "retention report": {
        if (execute) throw new OpsRefusal("Refusing: retention report is read-only");
        out(await S.retentionReport(now()));
        break;
      }
      case "restore check": {
        if (execute) throw new OpsRefusal("Refusing: restore check is read-only");
        const c = await S.restoreCheck();
        out({ database: dbHost(env), restoreLock: env.MAWICA_RESTORE_LOCK === "1" ? "on" : "off", ...c, confirmToken: undefined });
        if (c.registeredButMissingFromRegistry > 0) { out(`NOT CLEAN: ${c.registeredButMissingFromRegistry} registered deletion(s) are missing from the registry (wrong or incomplete registry): escalate, keep the restore lock on`); code = 4; }
        else if (c.needsReplay > 0) { out(`NOT CLEAN: ${c.needsReplay} recorded deletion(s) are present again (${c.userRowsPresent} user row(s)). Keep the restore lock on and run: restore replay`); code = 4; }
        else out("CLEAN: every recorded deletion is applied to this database (0 user rows present again).");
        break;
      }
      case "restore replay": {
        if (env.MAWICA_RESTORE_LOCK !== "1") throw new OpsRefusal("Refusing: restore replay needs MAWICA_RESTORE_LOCK=1 on this job (customer access locked); see the restore procedure in docs/launch/operator-runbook.md");
        if (!execute) {
          const c = await S.restoreCheck();
          out({ database: dbHost(env), ...c, confirmToken: undefined });
          if (c.registeredButMissingFromRegistry > 0) { out(`BLOCKED: ${c.registeredButMissingFromRegistry} registered deletion(s) are missing from the registry (wrong or incomplete registry): escalate to engineering`); code = 4; break; }
          if (c.needsReplay === 0) out("Nothing to replay: restore check is already clean.");
          else out(`To execute: restore replay --execute --confirm ${c.confirmToken}`);
          break;
        }
        const r = await S.restoreReplay({ confirm: confirm(), operator: operator(), now: now(), restoreLock: true });
        const after = r.after;
        out({ database: dbHost(env), reapplied: r.reapplied, subscriptionsToReconcile: r.subscriptionsToReconcile, after: { ...after, confirmToken: undefined } });
        if (after.needsReplay > 0 || after.registeredButMissingFromRegistry > 0) { out("NOT CLEAN after the replay: keep the restore lock on and escalate to engineering."); code = 4; }
        else out(`CLEAN: restore check = 0.${r.subscriptionsToReconcile.length ? ` Reconcile ${r.subscriptionsToReconcile.length} subscription(s) with the provider before clearing the lock.` : ""} Keep the restore lock on until the runbook says to clear it.`);
        break;
      }
      default:
        out(USAGE);
        throw new OpsRefusal(`Refusing: unknown command "${cmd.replace(/[^\w -]/g, "")}"`);
    }
  } catch (e) {
    const coded = e instanceof Error && "code" in e && typeof (e as { code: unknown }).code === "string" ? (e as Error & { code: string }) : null;
    if (e instanceof OpsRefusal) { io.err(redact(e.message)); code = e.exitCode; }
    else if (coded?.code === "CONFIRM_MISMATCH") { io.err(redact(coded.message)); code = 3; }
    else if (coded && ["NOT_FOUND", "BLOCKED", "CAP_EXCEEDED", "FORFEITURE_NOT_ACKNOWLEDGED", "MALFORMED"].includes(coded.code)) { io.err(redact(`${coded.code}: ${coded.message}`)); code = 4; }
    else { io.err(`ERROR: ${redact(e instanceof Error ? `${e.name}: ${e.message}` : "unexpected").slice(0, 300)}`); code = 1; }
  }
  io.out(`OPS_DONE exit=${code}`);
  return code;
}
