/**
 * P2D (WP-R, O-8): `ops … billing <command>` — the owner-operated, audited billing CLI (refunds, disputes, finance report, payment
 * recovery, a manual reconciliation pass). Called by cli.ts after the environment guard. Rules on top of the operator CLI's:
 *  - EVERY billing command (read-only ones included) first authenticates the human operator (operator-auth.ts). --operator, when given
 *    (prod.sh always adds it), must equal the authenticated operator's registered handle.
 *  - Mutations are dry runs unless `--execute --confirm <amount@kind:id>`: the dry run prints the exact confirmation, which names the
 *    amount in cents and the target, so the operator types what money moves and where.
 *  - The billing environment must be known and verified (billing-environment.ts, over P2B's mode.ts and readiness.ts). The only
 *    exception is `billing mode show|set-live`, which exists to make a production database live and applies P2B's own rules.
 *  - Exit codes as cli.ts: 0 ok, 2 refused, 3 confirmation mismatch, 4 blocked / not found / not finished.
 */
import type { JwksFetcher } from "./operator-auth";
import { OpsRefusal } from "./guard";
import type { BillingEnvironmentPort } from "./billing-environment";
import type { ModeAdmin } from "./billing";

export const BILLING_USAGE = `  billing refund request --order <id> | --payment <id> --basis VOLUNTARY_14_DAY|STATUTORY|DUPLICATE_PAYMENT|DEFECTIVE_SERVICE
                         [--amount <cents>] --reason <text> [--execute --confirm <cents>@order|payment:<id8>]
  billing refund approve --refund <id> --reason <text> [--evidence <ref>] [--coverage keep|end] [--execute --confirm <cents>@refund:<id8>]
  billing refund reject  --refund <id> --reason <text> [--execute --confirm reject@refund:<id8>]
  billing refund cancel  --refund <id> --reason <text> [--execute --confirm cancel@refund:<id8>]
  billing refund submit  --refund <id> [--execute --confirm <cents>@refund:<id8>]      OWNER; sends the refund to Stripe
  billing refund show    --refund <id>                                                  read-only
  billing refund list    [--status open|all|<STATUS>] [--limit <n>]                     read-only
  billing disputes list  [--open] [--limit <n>]                                         read-only
  billing finance report [--since <YYYY-MM-DD>] [--until <YYYY-MM-DD>] [--stripe]       read-only (counts and sums)
  billing payments recover [--since <YYYY-MM-DD|ISO>] [--account <wallet id>] [--execute --confirm <n>x<cents>@recover:<hash>]
  billing reconcile      [--execute --confirm reconcile]                                one reconciliation pass (the scheduled job's work)
  billing mode show                                                                     read-only: deployment and database billing mode
  billing mode set-live  --reason <text> [--execute --confirm live@<live account id>]   OWNER; production only, once (P2B rules, then locked)
  (every billing command authenticates the operator: MAWICA_OPERATOR_TOKEN, verified against Entra; see docs P2D §2)`;

export type BillingCliDeps = { environment?: BillingEnvironmentPort; fetchJwks?: JwksFetcher; sessionUser?: () => Promise<string>; modeAdmin?: ModeAdmin };
type Ctx = {
  words: string[]; flags: Record<string, string | true>; env: Record<string, string | undefined>; opsEnv: "production" | "staging" | "test";
  now: () => Date; out: (x: unknown) => void; deps: BillingCliDeps;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TEXT = /^[^\n]{3,200}$/;

function coded(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

/** Returns the exit code (0 or 4); throws OpsRefusal (2) or a coded error (3/4) like the rest of the CLI. */
export async function runBillingCommand(c: Ctx): Promise<number> {
  const { flags, out } = c;
  const execute = flags.execute === true;
  const str = (k: string, re: RegExp, what: string): string => {
    const v = flags[k];
    if (typeof v !== "string" || !re.test(v)) throw new OpsRefusal(`Refusing: --${k} ${what} is required`);
    return v;
  };
  const opt = (k: string, re: RegExp, what: string): string | undefined => (flags[k] === undefined ? undefined : str(k, re, what));
  const sub = c.words.slice(1, 3).join(" ");
  const readOnly = ["refund show", "refund list", "disputes list", "finance report", "mode show"].includes(sub);
  if (readOnly && execute) throw new OpsRefusal(`Refusing: billing ${sub} is read-only`);

  // 1. Who is operating (proof, not a typed handle).
  const { authenticateOperator } = await import("./operator-auth");
  const op = await authenticateOperator(c.env, {
    now: c.now(), opsEnv: c.opsEnv, fetchJwks: c.deps.fetchJwks,
    // pg-session evidence: the database's own record of who signed in (Entra database authentication, later step L2).
    sessionUser: c.deps.sessionUser ?? (async () => {
      const { db } = await import("@/lib/db");
      const [r] = await db.$queryRaw<{ u: string }[]>`SELECT session_user::text AS u`;
      return r?.u ?? "";
    }),
    claimedHandle: typeof flags.operator === "string" ? flags.operator : undefined,
  });
  const S = await import("./billing");
  const confirm = () => str("confirm", /^[A-Za-z0-9@:x._-]{3,80}$/, "<confirmation printed by the dry run>");
  const reason = () => str("reason", TEXT, "<3-200 characters, no personal data>");
  const run = async <T>(f: () => Promise<T>): Promise<T> => {
    try { return await f(); } catch (e) {
      if (e instanceof S.BillingOpsError) throw e.code === "NOT_AUTHORISED" ? new OpsRefusal(`Refusing: ${e.message}`) : coded(e.code === "MALFORMED" ? "MALFORMED" : e.code, e.message);
      if (e instanceof S.RefundRejectedError) throw coded("BLOCKED", `${e.code}: ${e.message}`);
      throw e;
    }
  };

  // Billing mode (P2B mode-admin): before the environment check, because a production database is sandbox until set-live.
  if (sub === "mode show" || sub === "mode set-live") {
    out({ operator: op.handle, roles: op.roles, evidence: op.evidence });
    const admin = c.deps.modeAdmin ?? (await S.defaultModeAdmin());
    if (sub === "mode set-live" && !op.roles.includes("OWNER")) throw new OpsRefusal("Refusing: this command needs the OWNER role");
    const why = sub === "mode set-live" ? reason() : undefined;
    const p = await S.previewSetLive(c.env, admin);
    out({ database: p.database, deploymentMode: p.expected, plan: p.plan, accountVerified: p.accountVerified, ...(p.why ? { blocked: p.why } : {}) });
    if (sub === "mode show") return 0;
    if (!p.allowed) { out(`BLOCKED: ${p.why}`); return 4; }
    if (!execute) { out(`To execute (irreversible: this database becomes live and is locked): billing mode set-live --reason "${why}" --execute --confirm ${p.confirm}`); return 0; }
    out(await run(() => S.executeSetLive({ op, confirm: confirm(), reason: why!, env: c.env, admin })));
    return 0;
  }

  // 2. Is this environment's billing known and verified.
  const { billingEnvironment } = await import("./billing-environment");
  const status = await (c.deps.environment ?? billingEnvironment).status(c.opsEnv, c.env);
  if (status.mode === "disabled") throw new OpsRefusal(`Refusing: billing operations are not available in this environment (${status.reason})`);
  const needStripe = () => { if (!status.stripe) throw new OpsRefusal(`Refusing: Stripe is not configured and verified here (${status.reason})`); };
  out({ operator: op.handle, roles: op.roles, evidence: op.evidence, billingMode: status.mode });

  const refundId = () => str("refund", UUID, "<refund id>");

  switch (sub) {
    case "refund request": {
      const order = opt("order", UUID, "<order id>"), payment = opt("payment", UUID, "<payment id>");
      if (!!order === !!payment) throw new OpsRefusal("Refusing: exactly one of --order <id> or --payment <id>");
      const basis = str("basis", new RegExp(`^(${S.REFUND_BASES.join("|")})$`), S.REFUND_BASES.join("|")) as (typeof S.REFUND_BASES)[number];
      const amount = opt("amount", /^[1-9][0-9]{0,6}$/, "<cents>");
      const input = { target: order ? { kind: "order" as const, id: order } : { kind: "payment" as const, id: payment! }, basis, amountMinor: amount ? Number(amount) : undefined, reason: reason() };
      if (!execute) {
        const p = await run(() => S.previewRefundRequest(input));
        out({ ...p, requestKey: undefined });
        out(`To execute: billing refund request --${input.target.kind} ${input.target.id} --basis ${basis}${amount ? ` --amount ${amount}` : ""} --reason "${input.reason}" --execute --confirm ${p.confirm}`);
        return 0;
      }
      out(await run(() => S.executeRefundRequest({ ...input, op, confirm: confirm(), now: c.now() })));
      return 0;
    }
    case "refund approve":
    case "refund reject":
    case "refund cancel":
    case "refund submit": {
      const decision = c.words[2] as "approve" | "reject" | "cancel" | "submit";
      const id = refundId();
      const why = decision === "submit" ? undefined : reason();
      const evidence = decision === "approve" ? opt("evidence", /^[^\n]{2,200}$/, "<evidence reference>") : undefined;
      const cov = decision === "approve" ? opt("coverage", /^(keep|end)$/, "keep|end") : undefined;
      if (decision === "submit") needStripe();
      if (!execute) {
        const p = await run(() => S.previewDecision(decision, id));
        out({ refund: p.refund, decision, ...(cov ? { coverage: cov } : {}), allowed: p.allowed, ...(p.why ? { blocked: p.why } : {}) });
        if (!p.allowed) { out(`BLOCKED: ${p.why}`); return 4; }
        if (decision === "approve" && p.refund.basis !== "VOLUNTARY_14_DAY" && !evidence) out("NOTE: an exceptional refund needs --evidence <ref> to be approved.");
        out(`To execute: billing refund ${decision} --refund ${id}${why ? ` --reason "${why}"` : ""}${evidence ? ` --evidence "${evidence}"` : ""}${cov ? ` --coverage ${cov}` : ""} --execute --confirm ${p.confirm}`);
        return 0;
      }
      const v = await run(() => S.executeDecision({ decision, refundId: id, op, confirm: confirm(), now: c.now(), reason: why, evidenceRef: evidence, coverage: cov === "end" ? "END_COVERAGE_NOW" : cov === "keep" ? "KEEP_COVERAGE" : undefined }));
      out(v);
      if (decision === "submit") out("Submitted. It completes only on Stripe's verified refund (webhook or the reconcile job): check with billing refund show.");
      return 0;
    }
    case "refund show": {
      const d = await run(() => S.refundDetail(refundId()));
      if (!d) { out("No such refund."); return 4; }
      out(d);
      return 0;
    }
    case "refund list": {
      const st = typeof flags.status === "string" ? flags.status : "open";
      if (!/^(open|all|REQUESTED|UNDER_REVIEW|APPROVED|REJECTED|AWAITING_PROVIDER|REFUNDED|FAILED|CANCELLED)$/.test(st)) throw new OpsRefusal("Refusing: --status open|all|<RefundStatus>");
      const rows = await S.listRefundsForOps(st, Number(typeof flags.limit === "string" ? flags.limit : 50) || 50);
      out(rows.length ? rows : "No refunds.");
      return 0;
    }
    case "disputes list": {
      const rows = await S.listDisputes({ openOnly: flags.open === true, limit: Number(typeof flags.limit === "string" ? flags.limit : 50) || 50 });
      out(rows.length ? rows : "No disputes.");
      return 0;
    }
    case "finance report": {
      const day = (k: string) => { const v = opt(k, /^\d{4}-\d{2}-\d{2}$/, "<YYYY-MM-DD>"); return v ? new Date(`${v}T00:00:00Z`) : undefined; };
      const until = day("until") ?? c.now();
      const since = day("since") ?? new Date(until.getTime() - 30 * 86_400_000);
      if (flags.stripe === true) needStripe();
      out(await S.financeReport({ since, until, stripe: flags.stripe === true }));
      return 0;
    }
    case "payments recover": {
      needStripe();
      const raw = opt("since", /^\d{4}-\d{2}-\d{2}(T[0-9:.]+Z)?$/, "<YYYY-MM-DD or ISO time>");
      const since = raw ? new Date(raw.length === 10 ? `${raw}T00:00:00Z` : raw) : new Date(c.now().getTime() - 48 * 3_600_000);
      if (Number.isNaN(since.getTime()) || since.getTime() < c.now().getTime() - 90 * 86_400_000) throw new OpsRefusal("Refusing: --since must be a valid time within the last 90 days");
      const accountId = opt("account", UUID, "<wallet id>");
      const scope = accountId ? ` --account ${accountId}` : "";
      if (!execute) {
        const p = await S.previewRecovery({ since, now: c.now(), accountId });
        out({ since: p.plan.since, scanned: p.plan.scanned, truncated: p.plan.truncated, toSettle: p.actionable, totalMinor: p.totalMinor, problems: p.problems, items: p.plan.items });
        if (p.problems) out(`ATTENTION: ${p.problems} paid session(s) cannot be settled automatically (see problem). Each is a finance decision (usually a DUPLICATE_PAYMENT refund).`);
        if (p.actionable) out(`To execute: billing payments recover --since ${since.toISOString()}${scope} --execute --confirm ${p.confirm}`);
        else out("Nothing to settle.");
        return 0;
      }
      const r = await run(() => S.executeRecovery({ since, now: c.now(), accountId, op, confirm: confirm() }));
      out(r);
      return r.errors > 0 ? 4 : 0;
    }
    case "reconcile": {
      needStripe();
      if (!execute) { out("Dry run. To execute one full reconciliation pass (the reconcile job's work, under its lease): billing reconcile --execute --confirm reconcile"); return 0; }
      if (confirm() !== "reconcile") throw coded("CONFIRM_MISMATCH", "Confirmation mismatch: confirm with the word reconcile.");
      const { runScheduledJob } = await import("@/modules/billing/jobs");
      const { jobWork } = await import("@/modules/billing/job-commands");
      const r = await runScheduledJob("reconcile", "manual", (now, ctx) => jobWork("reconcile", now, ctx), { log: () => undefined });
      const { db } = await import("@/lib/db");
      await db.auditLog.create({ data: { action: "billing.reconcile_manual", meta: { operator: op.handle, operatorOid: op.oid, evidence: op.evidence, tokenId: op.tokenId, status: r.status, errorCode: r.errorCode ?? null } } });
      out({ status: r.status, errorCode: r.errorCode, summary: r.summary });
      return r.status === "FAILED" ? 4 : 0;
    }
    default:
      out(BILLING_USAGE);
      throw new OpsRefusal(`Refusing: unknown billing command "${sub.replace(/[^\w -]/g, "")}"`);
  }
}
