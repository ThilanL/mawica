# Mawica Billing: Staging Deployment Plan (T3) and Scheduled Operations (T4)

**Status:** C-1–C-3 and C-5–C-7 **implemented** and I-1–I-6 **prepared as infrastructure-as-code** (3 December 2026; C-4 not implemented). Nothing has been deployed, pushed, merged or changed in Azure. What was built, the permissions, cost, secrets, sequence and rollback: `MAWICA-STAGING-READINESS-IMPLEMENTATION-REPORT.md` (it supersedes §3, §4, §7 and §10 where they differ).
**Target:** `https://staging.mawica.com`, as Stripe **sandbox** acceptance for Free, Premium Pass and Plus. Production is out of scope: no production infrastructure exists.

---

## 1. Current staging architecture (as found in the repository)

| Area | Today | Source |
|---|---|---|
| Hosting | Azure Container Apps `ca-mawica-stg` (resource group `rg-mawica-staging-aue`, Australia East), environment `cae-mawica-stg`. 0.5 vCPU / 1 GiB, **scale 0–1**. | `infra/staging/app.json` L192, L200 |
| Database | PostgreSQL 17 Flexible Server B1ms (Southeast Asia: B1ms was unavailable in Australia East), private VNet only, roles `mawica_app` / `mawica_migrator` | `infra/staging/main.json`, `sql/roles.sql`, `docs/azure-staging-trial.md` |
| Secrets | Key Vault `kv-mawica-stg-urw2b`, read through managed identity. Present: `database-app-url`, `database-migrate-url`, `better-auth-secret`, `welcome-pepper`, `rate-limit-salt`, optional `resend-api-key` / `email-recipient-allowlist`. **No Stripe secrets.** | `app.json` L188 |
| Deploy | `.github/workflows/deploy-staging.yml`: `workflow_dispatch` only, **`main` only**, `staging` GitHub environment with the owner as required reviewer, OIDC to Azure, ACR `acrmawicastgurw2b`. Images `web` and `migrate`, deployed by digest. Optional migration job `caj-mawica-stg-migrate` runs first; the app is not updated if it fails. Smoke tests follow. | workflow L18–140 |
| Migrations | Manual Container Apps job running `prisma migrate deploy` (Dockerfile `migrate` stage). 22 migrations, none destructive; one rename (`delivery_engine`). Append-only and no-TRUNCATE triggers on the ledger, passes, lifecycle and refund tables. | `Dockerfile` L42–45, `prisma/migrations` |
| Environment identity | `NODE_ENV=production` (Dockerfile and `app.json`). **`MAWICA_DEPLOY_ENV` is not set anywhere**, although `purchase-gate.ts` expects staging to set it. `MAWICA_NOINDEX=1` at build time. | agent assessment |
| Email | `EMAIL_PROVIDER=none`, `MAWICA_DISABLE_EXTERNAL_EMAIL=1`, `EMAIL_DELIVERY_ENABLED=0`. Resend is possible only with `MAWICA_EMAIL_ALLOWLIST_REQUIRED=1`. | `app.json` L21–24 |
| Access | **No restriction**: no IP rules, no basic auth. Only noindex (`X-Robots-Tag`, robots disallow, empty sitemap). | `app.json`, `src/proxy.ts` |
| Jobs and scheduler | **None.** Only two manual jobs (roles, migrate). The delivery worker is CLI-only and refuses `NODE_ENV=production` without a flag. No job history table. No singleton lock. | `scripts/delivery-worker.mts`, runbook §1 |
| Cost guard | AUD 55 stop (budget AUD 60) | `docs/azure-cost-protection.md` |

**What blocks billing on staging today:**
1. The runtime guard (`purchaseRuntimeAllowed`) refuses whenever `NODE_ENV=production`, so staging can never sell. **This is correct and must stay true for production.**
2. The purchasing gates are code constants. Turning them on would need a commit with `true` on `main`. CI on `main` runs the suite, which asserts every gate is off, so such a commit fails CI. That is also correct.
3. There are no Stripe secrets or portal id in Key Vault or `app.json`.
4. Test users cannot sign in, because email is off.
5. The branch is 11 commits ahead of `main`. It needs migrations `20261204…e2b_premium_checkout`, `20261205…e2c_subscription_checkout`, `20261206…e2d_subscription_management` and `20261207…e2e_billing_disputes` (all additive).

---

## 2. Design: an explicitly authorised staging sandbox mode

**Principle:** the code constants stay `false` on every branch. Staging purchasing is turned on by **environment** only, and only where every independent condition holds. Production can never meet them, because they are tied to the staging identity, the staging host and a sandbox key on the authoritative sandbox. `livePayments` can never be enabled by environment.

### 2.1 New conditions (code change C-1, to be implemented after approval)

`purchaseRuntimeAllowed()` keeps its local rule unchanged. It gains a second, separate path: `stagingSandboxAllowed(env)`. That path is true only if **all** of the following hold:

| # | Condition | Defends against |
|---|---|---|
| 1 | `MAWICA_DEPLOY_ENV === "staging"` exactly | a production or unknown environment |
| 2 | `MAWICA_STAGING_SANDBOX_PAYMENTS === "1"` | accidental activation (default off; the switch for the test window) |
| 3 | `STRIPE_SECRET_KEY` is `rk_test_…` and its embedded account (the same key-prefix rule as `scripts/stripe-sandbox.mts` `checkKeyAccount`) equals the authoritative sandbox `acct_…dpf9`, compiled into the code | a full-access, live or wrong-account key |
| 4 | `NEXT_PUBLIC_SITE_URL` host is exactly `staging.mawica.com` | the same image being run on a production host |
| 5 | `PAYMENT_GATES.livePayments === false` (code constant) | live payments |
| 6 | The catalogue lookup returns the E2A-recorded sandbox price ids, verified once per process and failing closed | a key on another account with look-alike lookup keys |

**Gates.** A new `effectiveGate(name)` returns `PAYMENT_GATES[name] || (stagingSandboxAllowed() && MAWICA_STAGING_GATES includes name)`.
- `MAWICA_STAGING_GATES` is a comma list limited to `checkout`, `premiumPurchases` and `subscriptions`.
- Any other name, including `livePayments`, `corporate`, `unlimited`, `event` and promotions, is refused at parse time.
- `premiumCheckoutOpen` and `subscriptionCheckoutOpen` use `effectiveGate`. Every route already depends on those two functions.

**Purchase allowlist (C-2).** While staging sandbox mode is on, Checkout, change and portal routes also require the signed-in email to be in `MAWICA_STAGING_PURCHASE_ALLOWLIST` (a Key Vault secret, `example.test`-style or the owner's own test inboxes). Anyone else gets 404.

**Scripts (C-3).** `scripts/billing-reconcile.mts` and `e2b-sweep.mts` accept `MAWICA_DEPLOY_ENV=staging` only when `stagingSandboxAllowed()` is true, or in `--local` mode. Production stays refused.

**Tests (all must pass before deployment):**
- `stagingSandboxAllowed` is false for each condition removed one at a time.
- It is false for `MAWICA_DEPLOY_ENV` set to `production`, `local`, empty, mixed case or padded.
- The local rule is unchanged.
- `livePayments` cannot be enabled by environment.
- The committed constants are still all `false`.
- The production smoke check (§5.3) refuses.

### 2.2 Not chosen: a staging branch with gates set to true
That would need the deploy workflow to build from a non-`main` branch and to bypass the "gates off" CI assertions. It also leaves a gates-on commit that could be merged. It is rejected.

---

## 3. Infrastructure changes (prepared; owner-run with `app.sh`; nothing applied)

| # | Change | File | Note |
|---|---|---|---|
| I-1 | Set `MAWICA_DEPLOY_ENV=staging` on the web app and on every job | `app.json` | Fixes the gap found. Without the flags in I-3 it has no effect on purchasing. |
| I-2 | New Key Vault secret refs: `stripe-secret-key` (Key S), `stripe-webhook-secret`, `staging-purchase-allowlist` | `app.json` secrets, `kv_secrets.py` | Values entered by the owner with hidden input (§6) |
| I-3 | New env: `STRIPE_PORTAL_CONFIGURATION_ID` (value), `MAWICA_STAGING_SANDBOX_PAYMENTS` (parameter, default `0`), `MAWICA_STAGING_GATES` (parameter, default empty) | `app.json` parameters, `web_params.py` | Defaults keep everything closed |
| I-4 | Ingress IP restrictions during payment testing: allow the owner's IP plus Stripe's published webhook IPs; deny everything else | `app.json` `ingress.ipSecurityRestrictions` | No cost. Removed after the window. The Stripe IP list is copied from Stripe's docs on the day. |
| I-5 | Scheduled jobs (T4, §10) | `app.json`, `Dockerfile` | Within the consumption free grant; needs approval |
| I-6 | Email for sign-in: `emailProvider=resend`, `emailAllowlistRequired=1`, allowlist = owner test inboxes only | existing `app.sh email-secrets` | Existing mechanism. The alternative is C-4. |

**Alternative to I-6 (C-4):** a staging-only sign-in code display on the server log, readable through `az containerapp logs`. **Not recommended**, because it puts OTPs into logs. Prefer I-6.

---

## 4. Deployment sequence (when approved)

1. **Merge:** open a PR from `feature/stripe-e2-sandbox-integration` to `main`, after C-1 to C-3 are implemented and validated (full suite ×3, build, secret scan). CI must be green. **Push, PR and merge each need your approval.**
2. **Infra what-if:** `infra/staging/app.sh what-if` with I-1 to I-3 (and I-5 if approved). Review the diff: only the listed settings change.
3. **Key Vault values:** §6.
4. **Deploy with migrations:** GitHub Actions → Deploy staging → `mode=deploy`, `run_migrations=true` (owner approves the `staging` environment). The migration job applies the four billing migrations; on failure the app is not updated.
5. **Smoke tests, gates closed:** the workflow's smoke tests, plus all of these:
   - `POST /api/billing/checkout/premium-pass` → 404;
   - `POST /api/billing/checkout/subscription` → 404;
   - `/account/membership` → 404;
   - a webhook test event from the Dashboard → recorded with signature verified;
   - a tampered request → 400.
6. **Read-only staging preflight (C-3):** run `billing:reconcile -- --local` as a one-off job execution → exit 0.
7. **Open the window:** I-4 IP restriction on, then `MAWICA_STAGING_SANDBOX_PAYMENTS=1` and `MAWICA_STAGING_GATES=checkout,premiumPurchases,subscriptions` (new revision).
8. **Acceptance:** run the staging subset (§8).
9. **Close:** `MAWICA_STAGING_SANDBOX_PAYMENTS=0` and empty gates (new revision; the routes return 404 within seconds). Remove I-4 only after closing, if wanted.

---

## 5. Safety properties and how each is met

| Requirement | Met by |
|---|---|
| Explicit staging identity | `MAWICA_DEPLOY_ENV=staging` (I-1), required exactly by C-1 #1 |
| Restricted test credentials only | C-1 #3; Key S in Key Vault; checklist §B.2 matrix without test clocks |
| Verified authoritative sandbox account | C-1 #3 (key prefix) and #6 (price ids) |
| No live-mode payments | `livePayments` constant; C-1 #5; every adapter already refuses `livemode: true` objects |
| Isolated staging database | the existing private staging Postgres; no production database exists; staging data is test data only |
| Dedicated webhook endpoint and secret | checklist §S.2; secret in Key Vault (§6) |
| Secure secret storage | Key Vault and managed identity; values entered with hidden input; never in GitHub, images or logs |
| Controlled gate activation | two env switches (I-3), default off, changed only by a new revision the owner starts |
| Restricted access during testing | I-4 IP restriction, C-2 purchase allowlist, I-6 email allowlist |
| No production customer data | none exists; staging test users are `example.test` or owner inboxes |
| No real customer notifications | `EMAIL_DELIVERY_ENABLED=0`, `MAWICA_DISABLE_EXTERNAL_EMAIL=1`; Stripe customer emails off (checklist D.3); Stripe customers hold no email (D-2) |
| Safe rollback | §7 |
| No promotion of sandbox gates to production | code constants stay `false` (CI-enforced); env switches require the staging identity, the staging host and a sandbox key; production provisioning (future) must set `MAWICA_DEPLOY_ENV=production`; the production checklist must assert that no `MAWICA_STAGING_*` variable is present |

### 5.3 Production guard (future, recorded now)
- The production deployment, when designed, starts with a smoke check that calls the purchase routes and expects 404 until production gates are approved.
- Its Key Vault must never contain `stripe-secret-key` with an `rk_test_` value.
- Production gets freshly generated `WELCOME_PEPPER`, `RATE_LIMIT_SALT` and `BETTER_AUTH_SECRET` (owner checklist F.2).

---

## 6. Staging secrets (owner-run; hidden input; nothing printed)

**6.1 Store Key S, the webhook signing secret and the purchase allowlist.** Signed in as the owner, with the subscription checked as in `app.sh`. One secret per run.

```bash
read -rs "V?value (input hidden): "; echo; printf %s "$V" | az keyvault secret set --vault-name kv-mawica-stg-urw2b --name stripe-secret-key --file /dev/stdin --encoding utf-8 --query "attributes.updated" -o tsv; unset V
```

Repeat with `--name stripe-webhook-secret` (the endpoint's `whsec_…`) and `--name staging-purchase-allowlist` (comma-separated test emails).

**6.2 Check the shape without revealing the value:**

```bash
az keyvault secret show --vault-name kv-mawica-stg-urw2b --name stripe-secret-key --query value -o tsv | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{s=s.trim();console.log(/^rk_test_/.test(s)?"rk_test_ restricted sandbox key: OK":"STOP: not an rk_test_ key")})'
```

**6.3 Restart:** `infra/staging/app.sh web <tag>`. Container Apps re-reads Key Vault references on a new revision.

**6.4 Signing-secret verification:**
1. Dashboard → the staging endpoint → **Send test event** (`checkout.session.completed`). Expect a 200 response in the endpoint's delivery log.
2. In staging, the event is recorded as unsupported or unmatched; nothing is applied.
3. A local `curl` with a wrong signature gets 400.

---

## 7. Rollback

| Situation | Action | Effect |
|---|---|---|
| Stop purchasing now | `MAWICA_STAGING_SANDBOX_PAYMENTS=0` (new revision) | Routes 404. Webhooks keep processing, so paid sessions still settle (D-3). |
| Bad release | Activate the previous Container Apps revision | Migrations are additive; the old code ignores the new tables |
| Credential concern | Expire Key S in the Dashboard; disable the webhook endpoint | Billing fails closed; entitlements already granted stay |
| Data concern | Freeze; no manual edits; follow runbook §10 and §13 | Ledger is append-only (triggers) |
| Database restore | Runbook §13, with `MAWICA_RESTORE_LOCK=1` | |

---

## 8. Staging acceptance subset (after the local window passes)

**Tests to repeat on staging** (test plan ids):

| Id | What it proves |
|---|---|
| ST-01 (PP-01) | Pass purchase end to end through the real staging webhook endpoint |
| ST-02 (PP-10) | Forged webhook returns 400 on staging |
| ST-03 (SUB-01) | Monthly subscription |
| ST-04 (SUB-09) | Upgrade, with verified settlement |
| ST-05 (SUB-11/12) | Cancel and keep |
| ST-06 (POR-01..04) | Customer portal |
| ST-07 (RF-01) | Pass refund (through the one-off job execution of P-5, if approved for staging) |
| ST-08 (SEC-01) | Cross-account access |
| ST-09 (SEC-10) | Scheduler: two consecutive scheduled runs, a deliberate overlap skipped, history rows written, a failure alert received |
| ST-10 (SEC-11) | Gates closed: everything returns 404 |

**Not repeated on staging:** test clocks (the staging key has no Test clocks permission), destructive deletion scenarios, and outage drills.

---

## 9. Database and migration assessment

- **Pending for staging:** 4 additive migrations (`e2b_premium_checkout`, `e2c_subscription_checkout`, `e2d_subscription_management`, `e2e_billing_disputes`).
  - New tables and columns, triggers and checks only.
  - No drops, no renames, no backfills of customer data.
  - Applied by the existing migration job.
  - Before the deploy, confirm staging is at `main`'s last migration: owner-run `app.sh status`, or the migrate job log.
- **Triggers:** the append-only and no-TRUNCATE triggers mean staging test data cannot be bulk-reset.
  - That is intended.
  - Staging test accounts are closed with the normal deletion flow.
  - A full reset would be a database re-create, which needs separate approval.
- **Backups:** the Flexible Server's default automatic backup (7 days) applies. Point-in-time restore is an open release-gate item (`docs/release-gates.md` §A).

---

## 10. T4: scheduled billing operations

### 10.1 Design (uses the existing Container Apps environment; no new paid service)

**Jobs.** Container Apps **scheduled jobs** in `cae-mawica-stg`, each running one command from a new `jobs` image target. The target is like `migrate`: it holds the app source, `tsx` and `scripts/`, and is built by the same workflow.

| Job | Command | Cron (UTC) | Timeout | Notes |
|---|---|---|---|---|
| `caj-mawica-stg-billing-reconcile` | `npm run billing:reconcile -- --scheduled` | `*/15 * * * *` | 600 s | All steps: payments, subscriptions, refunds, lifecycle, integrity |
| `caj-mawica-stg-billing-finance` | `npm run billing:sweep -- finance-report --scheduled` | `0 16 * * *` (02:00–03:00 AEST/AEDT) | 900 s | Nightly Stripe ↔ ledger report |
| `caj-mawica-stg-deletion-resume` | (C-5) `resumeDeletions` entry point | `*/15 * * * *` (owner decision 3 December 2026) | 300 s | Runbook §1 job, not billing-only; included so deletion cancellation is not manual |

**Job settings.** Each job uses `parallelism: 1`, `replicaCompletionCount: 1`, `replicaRetryLimit: 0` (the next run retries), 0.25 vCPU / 0.5 GiB, the same managed identity and Key Vault refs as the web app, and `MAWICA_DEPLOY_ENV=staging`.

**Cost.** Consumption billing. About 96 runs a day × about 60 s × 0.25 vCPU ≈ 43,000 vCPU-seconds a month, within the per-subscription monthly free grant (180,000 vCPU-s), which is shared with the scale-to-zero web app. Usage is measured after the first week. The cost guard (AUD 55) already switches jobs to manual. **It is still a new Azure resource, so it needs your approval.**

### 10.2 Concurrent execution protection (C-6)
- `runBillingReconciliation` takes a session-level `pg_try_advisory_lock(<fixed billing-ops key>)` on a dedicated connection.
  - If it is not acquired, the run ends with outcome `SKIPPED_LOCKED` and exit 0.
  - The lock is released in `finally`, and automatically if the connection drops.
- Overlap is also limited at the platform level: `parallelism: 1`, and a 600 s timeout, shorter than the 900 s interval, so a run is stopped before the next one starts. The lock covers manual runs started alongside the schedule.
- Every step is already idempotent and uses the same row locks as webhooks, so a webhook arriving mid-run is safe (proven by E2F tests).

### 10.3 Job execution history (C-7, additive migration)
- Table `BillingJobRun` with columns `id`, `job`, `startedAt`, `finishedAt`, `outcome` (`OK` | `PROBLEMS` | `STEP_FAILED` | `SKIPPED_LOCKED` | `CRASHED`), `steps` (jsonb, counts only), `problemCounts` (jsonb), `host`.
- It contains no ids, amounts or customer data.
- Rows are kept 90 days, by the existing retention planner as a new non-financial category.
- Container Apps also keeps its own execution history, and console logs go to the existing Log Analytics workspace.

### 10.4 Failure alerts
- **Primary:** an Azure Monitor **metric alert** on the jobs' failed executions (exit 1 means problems or a failed step; a crash is also a failure), emailing the owner. It costs cents a month and needs your approval.
- **Staleness:** a new integrity check `BILLING_JOB_STALE` raises a problem when the last `OK`/`PROBLEMS` run is older than 1 hour. It appears on the next successful run, and in the nightly report.
- **No new paid service:** no Logic Apps, no paging service.

### 10.5 Scheduled-mode guard (C-3 extension)
- `--scheduled` is accepted only with `MAWICA_DEPLOY_ENV=staging` and the staging sandbox conditions, or locally.
- When `MAWICA_STAGING_SANDBOX_PAYMENTS=0`, the job still runs the Stripe **read** steps, and writes only what verified state requires (for example, settling a paid session). That keeps operations running after the window closes, exactly like webhooks.
- Production remains refused until production is designed and approved.

### 10.6 Implementation and validation
- **Code:** C-3, C-5, C-6 and C-7, each with tests: lock contention, history row per run, the scheduled guard matrix, and staleness detection.
- **Infra:** I-5.
- **Validation:** full suite ×3, then a staging what-if, then ST-09.

---

## 11. Approvals requested (in this order)

1. The checklist decisions D-1 to D-4, and the prepared local changes P-0 to P-6, for the local window.
2. The local sandbox window itself (owner present).
3. After it passes: the code changes C-1 to C-3, C-5 to C-7 (C-4 is not recommended), implemented and validated locally.
4. Push, PR and merge to `main` (CI green).
5. The infra changes I-1 to I-6 (`app.sh what-if` reviewed first) and the alert rule.
6. The staging deployment with migrations, then the staging window (§4 step 7 onwards).
