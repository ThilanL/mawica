# Mawica Staging Readiness: Implementation and Infrastructure Report

**Date:** 3 December 2026
**Branch:** `feature/stripe-e2-sandbox-integration` (local commit only; nothing pushed, merged or deployed)
**Approval:** "APPROVED — Complete Mawica Staging Readiness Implementation" (§1–§4; §5 arrived truncated after "Local sandbox purchasing", so the tests cover everything §1–§4 require)
**Companion documents:** `MAWICA-BILLING-STAGING-DEPLOYMENT-PLAN.md` (design, T3/T4), `MAWICA-BILLING-OWNER-ACTION-CHECKLIST.md`, `MAWICA-BILLING-OPERATIONAL-RUNBOOK.md`

Nothing in this phase touched Azure, Stripe or an email provider:
- no Azure resources created or changed;
- no Stripe objects, payments or credential changes;
- every committed payment gate is still `false`.

Evidence is text only.

---

## 1. What was implemented

### 1.1 Staging application code

| Item | Where | What it does |
|---|---|---|
| **C-1** staging sandbox purchase guard | `src/modules/billing/staging-sandbox.ts`, `purchase-gate.ts` | Opens purchasing only when **all eight** conditions hold (table below). Missing, malformed or inconsistent configuration keeps it closed. The local path (`purchaseRuntimeAllowed`) is unchanged, and the two paths can never both apply. |
| **C-2** test-user allowlist | `staging-sandbox.ts` (`stagingUserAllowed`), `http.ts`, billing pages | In staging, every billing route and page also requires an **email-verified** address on `MAWICA_STAGING_PURCHASE_ALLOWLIST`. Everyone else gets the same 404 as a closed gate. Outside staging there is no allowlist (local behaviour unchanged). |
| **C-3** scripts accept staging | `scripts/billing-reconcile.mts --scheduled`, new `scripts/billing-job.mts`, `src/modules/billing/job-commands.ts` | Scheduled runs are allowed in two places only: locally, and in staging under the staging operations conditions plus the verified account. The purchase switch is not required, so reconciliation keeps running while purchasing is closed. Production and anything else are refused (exit 2). |
| **C-4** | — | **Not implemented**, as instructed. |
| **C-5** deletion resume entry point | `npm run billing:job -- deletion-resume` | Runs `resumeDeletions(now)` under the job runner. |
| **C-6** concurrency lock, stuck recovery | `src/modules/billing/jobs.ts`, table `BillingJobLease` | See §1.3. |
| **C-7** history and staleness | table `BillingJobRun`, `staleJobProblems` in `integrity.ts`, one JSON line per run | See §1.3. |

**The eight C-1 conditions.** Purchasing opens only when every one of these holds:
1. `MAWICA_DEPLOY_ENV` is exactly `staging`.
2. `NEXT_PUBLIC_SITE_URL` and `BETTER_AUTH_URL` are both exactly `https://staging.mawica.com`.
3. The key is a restricted sandbox key (`rk_test_`) whose embedded account is the authoritative sandbox, `acct_1UenarLaifZsdpf9`.
4. Live payments are off, and no test-only switch is set (`MAWICA_ENV`, `STRIPE_TEST_CLOCK_ID`).
5. **The account is verified against Stripe.** The key must see exactly the three E2A sandbox price ids.
   - This is a read-only lookup by lookup key.
   - A success is cached for 6 h, a failure for 5 min.
   - The log line is `{"event":"staging_sandbox_verification","ok":…}` with no ids.
6. `MAWICA_STAGING_SANDBOX_PAYMENTS` is exactly `1`.
7. `MAWICA_STAGING_GATES` is a non-empty subset of `checkout,premiumPurchases,subscriptions`.
8. The allowlist is valid.

The guard never reads request headers. Host, `X-Forwarded-*` and custom headers cannot open the gate or pass the allowlist. Origin is still checked, and it can only refuse a request.

**Build-time detail (C-2).** `/create` is normally prerendered. A staging build (`MAWICA_DEPLOY_ENV=staging` build argument) renders its purchase option per request, inside `<Suspense>` with `connection()`. Production and local builds are unchanged.

### 1.2 Staging authentication and access (§3)

| Requirement | How it is met |
|---|---|
| Access restricted during payment testing | **I-4** ingress allowlist: owner and test users plus Stripe's webhook IPs. `web_params.py` refuses `STAGING_SANDBOX_PAYMENTS=1` unless the allowlist is non-empty. The **C-2** allowlist applies inside the app as well. |
| Stripe webhooks reachable, verified independently | Stripe's published webhook IPs are part of the ingress rules (`ingress_rules.py` refuses an empty list). The webhook route is untouched: signature verification on every event, no session and no allowlist. |
| Auth emails only to approved test recipients | `resolveAllowlist`: in staging the recipient allowlist is **mandatory in code**, whatever `MAWICA_EMAIL_ALLOWLIST_REQUIRED` says. Missing or invalid means nobody receives email. `app.sh`/`web_params.py` already enforce the same for Resend (I-6). |
| Production customers never receive staging notifications | The allowlist runs before any transport. Greeting delivery (`emailDeliveryEnabled`) is forced off in staging. The jobs run with `EMAIL_PROVIDER=none`. |
| No production customer data copied into staging | No code path or script copies data. The staging database is its own server, and there is no production database yet. The runbook rule stands: staging data is created by test users only. |
| Test-only auth features cannot run in production | The local outbox (readable codes) is refused whenever `MAWICA_DEPLOY_ENV` is set to anything but `local`, even with `MAWICA_ENV=local`. The temp-file deletion registry is refused the same way. Test clocks are refused outside the local sandbox (P-3) and close the staging path. |
| Staging key cannot use test clocks | Key S has Test Clocks **None** in the Dashboard and no Test clocks write in the approved matrix. The Stripe sandbox still answers test-clock **reads** for Key S (list 200, unknown id 404). The one approved diagnostic POST was refused with **403** `billing_clock_write` (`req_dULe93X7LjzqTD`); nothing was created. The owner approved a read-only exception for Key S on 3 December 2026 (`TOLERATED_READ` in `scripts/stripe-sandbox.mts`; regression tests in `tests/stripe-e2-preflight.test.ts`). Independent guards are unchanged: no application code calls a test-clock endpoint; `STRIPE_TEST_CLOCK_ID` closes the staging purchase path and is refused outside the local window. |

### 1.3 Scheduled billing operations (§2)

| Requirement | Implementation |
|---|---|
| Database-backed concurrency protection | Lease per job in `BillingJobLease`, taken atomically with `INSERT … ON CONFLICT … DO UPDATE … WHERE expiresAt <= now`. Of concurrent attempts, exactly one wins (tested with 8). An overlapping run is recorded as **SKIPPED** and exits 0. |
| Execution history | `BillingJobRun`: one row per run with job, trigger (`scheduled`/`manual`), status, `startedAt`, `heartbeatAt`, `finishedAt`, `durationMs`, `errorCode` and a counts-only summary. Database CHECKs restrict the job names and triggers and require consistent finished/duration values. |
| Start and completion timestamps | `startedAt` and `finishedAt` are written by the runner. `heartbeatAt` is updated every 60 s while running. |
| Success and failure status | `RUNNING` → `SUCCEEDED` or `FAILED`; also `SKIPPED` and `ABANDONED`. Exit codes: 0 for succeeded or skipped, 1 for failed, 2 for refused. |
| Safe retry | The lease is released on success and on failure, so `replicaRetryLimit: 1` or the next schedule runs at once. Every step is idempotent: E2F reconciliation, the read-only finance report, and deletion resume. |
| Stuck-job recovery | A killed or timed-out run stops heartbeating. When its lease expires (5 min), the next run takes the lease and closes every other `RUNNING` row as **ABANDONED** (`LEASE_EXPIRED`). A run whose lease is taken while it works ends **FAILED** (`LEASE_LOST`). |
| Structured diagnostics | One JSON line per run: `{"event":"billing_job", job, trigger, runId, status, startedAt, finishedAt, durationMs, abandoned, errorCode?, summary}`. It holds counts and codes only. Error text is never printed or stored; an exception becomes `EXCEPTION`. |
| Failure alert integration | Non-zero exit gives a failed Container Apps execution. **Log alert 1:** a `FAILED`/`REFUSED` line. **Log alert 2:** no reconciliation line for 45 min. Both go to the owner's action group. **Integrity check:** `BILLING_JOB_STALE` when a scheduled job's last success is older than 60 min (reconcile), 30 min (deletion) or 26 h (finance), or when a run stopped heartbeating. It applies only once scheduled runs exist. |
| Idempotent reconciliation | The existing `billing:reconcile` command is reused unchanged. `--scheduled` wraps the same `runBillingReconciliation` in the runner. History older than 90 days is pruned (SUCCEEDED and SKIPPED only; FAILED and ABANDONED are kept). |

**Deviations from the plan (all more conservative):**
- **C-5** is a mode of `billing:job`, not a separate script.
- **e2b-sweep.mts** stays local-only. Its finance-report mode is covered by `billing:job finance-report`, which is staging-aware, so there is only one guarded staging path.
- **Deletion job timeout** is 240 s, not 300 s, to stay inside its 5-minute interval.
- **I-5** is in a separate `infra/staging/jobs.json`, so the jobs can be created or removed without redeploying the web app. Their identity and grants live in `app.json`.
- **Alerts** are log-based on the job's own JSON line, rather than a platform metric. This keeps them precise and testable.

---

## 2. Proposed infrastructure changes (prepared locally; **not applied**)

| Id | Change | Files |
|---|---|---|
| I-1 | `MAWICA_DEPLOY_ENV=staging` on the web app (always) and on every billing job. Also passed as a **build argument** for the staging web image. | `app.json`, `jobs.json`, `Dockerfile`, `deploy-staging.yml` |
| I-2 | Key Vault references `stripe-secret-key`, `stripe-webhook-secret`, `staging-purchase-allowlist`. They are wired only when `stripeSandbox=true`, and `web_params.py` requires all three secrets to exist. Owner-only `app.sh stripe-secrets` uses hidden prompts and validates that the key is a restricted key of the authoritative sandbox. `stripe-secrets.json` uses secureString parameters. | `app.json`, `app.sh`, `stripe-secrets.json`, `web_params.py` |
| I-3 | Parameters `stagingSandboxPayments` (default `0`), `stagingGates` (default empty) and `stripePortalConfigurationId` (default empty). All are carried forward from the live app on every redeploy, so they can never be silently dropped or re-opened. | `app.json`, `web_params.py`, `app.sh` |
| I-4 | `ingressAllowCidrs` becomes `ipSecurityRestrictions` (Allow rules; empty means public). `ingress_rules.py` builds the list from a people file and Stripe's webhook IPs, which the owner copies from Stripe's documentation on the day. It refuses rules that are too wide or duplicated, and empty lists. While restricted, the workflow smoke test expects a 403 from the runner (`STAGING_IP_RESTRICTED=1`). | `app.json`, `ingress_rules.py`, `web_params.py`, `deploy-staging.yml` |
| I-5 | Three scheduled jobs and two log alerts with an action group. Identity `id-mawica-stg-jobs` (AcrPull plus secret-scoped grants: `database-app-url`, `rate-limit-salt`, `stripe-secret-key`). Dockerfile target `jobs`. The workflow builds and pushes `mawica/jobs`, and with `update_jobs` it updates their image. The GitHub deploy identity gets Contributor on these three jobs only. | `jobs.json`, `app.json`, `Dockerfile`, `deploy-staging.yml`, `app.sh jobs`/`jobs-what-if` |
| I-6 | Resend with recipient allowlist. The mechanism already existed (`app.sh email-secrets`). The code now also makes the allowlist mandatory whenever `MAWICA_DEPLOY_ENV=staging`. | `email/config.ts` |

**The three I-5 jobs.** Each runs at 0.25 vCPU / 0.5 GiB with parallelism 1 and retry 1:

| Job | Schedule (UTC) | Timeout | Command |
|---|---|---|---|
| `caj-mawica-stg-billing-reconcile` | `*/15 * * * *` | 600 s | `billing-reconcile.mts --scheduled` |
| `caj-mawica-stg-deletion-resume` | `*/15 * * * *` | 240 s | `billing-job.mts deletion-resume` |
| `caj-mawica-stg-finance-report` | `0 16 * * *` | 900 s | `billing-job.mts finance-report` |

The jobs are **not** tagged `costguard=essential`. When the budget trips, the existing cost guard switches them to Manual together with stopping the web app, and the missed-run alert then reports it.

---

## 3. Required Azure permissions

| Who | Scope | Permission | Why |
|---|---|---|---|
| Owner (runs `app.sh`) | `rg-mawica-staging-aue` | **Contributor** | Create and update the container app, three jobs, identity, action group, scheduled query rules and Key Vault secrets via ARM (control plane) |
| Owner | `rg-mawica-staging-aue` | **Role Based Access Control Administrator** (or User Access Administrator / Owner) | New role assignments: AcrPull for `id-mawica-stg-jobs`; Key Vault Secrets User on individual secrets; Contributor for `id-mawica-stg-github` on the three jobs |
| Owner | Log Analytics `log-mawica-stg` | Log Analytics Reader (included in Contributor) | `app.sh job-log` |
| Subscription | — | Resource providers `Microsoft.App`, `Microsoft.Insights`, `Microsoft.OperationalInsights` registered | Jobs and alerts. The first and third are already in use; check `Microsoft.Insights`. |
| `id-mawica-stg-jobs` (new) | ACR; 3 Key Vault secrets | AcrPull; Key Vault Secrets User (per secret) | Pull the jobs image; read `database-app-url`, `rate-limit-salt`, `stripe-secret-key` |
| `id-mawica-stg-app` (existing) | 3 new secrets | Key Vault Secrets User (per secret) | Stripe key, webhook secret, purchase allowlist |
| `id-mawica-stg-github` (existing) | the 3 jobs | Contributor | `update_jobs` in the deploy workflow |

**No Key Vault data-plane access is needed by anyone.** Secrets are written through ARM deployments with secureString parameters, as `email-secrets` already does.

---

## 4. Estimated monthly cost (no free grant assumed)

**Pricing assumptions.** Container Apps consumption list prices at the time of writing, in USD:
- active vCPU: 0.000024 per vCPU-second;
- memory: 0.000003 per GiB-second.

Australia East may be slightly higher, so **check these in the Azure pricing calculator before approval.** AUD conversion uses 1 USD ≈ 1.55 AUD.

**Runs per month (30 days):**
- reconcile: 2,880;
- deletion: 2,880 (every 15 minutes, owner decision 3 December 2026; was 8,640 at every 5 minutes);
- finance: 30;
- total: **5,790 executions**.

| Item | Typical (45 s per run) | Pessimistic (90 s per run) |
|---|---|---|
| vCPU (0.25 × seconds) | 65,138 vCPU-s → USD 1.56 | 130,275 vCPU-s → USD 3.13 |
| Memory (0.5 GiB × seconds) | 130,275 GiB-s → USD 0.39 | 260,550 GiB-s → USD 0.78 |
| 2 log alert rules (15-min frequency) | ~USD 1.00 | ~USD 1.00 |
| Action group email | USD 0 (within the free email allowance) | USD 0 |
| Log Analytics ingestion (~10–60 MB) | < USD 0.20 | < USD 0.20 |
| ACR (one more repository; Basic includes 10 GB) | USD 0 unless storage passes 10 GB | USD 0 |
| **Total** | **≈ USD 3.2 ≈ AUD 5 / month** | **≈ USD 5.1 ≈ AUD 8 / month** |

**Free grant.** If the subscription's monthly Container Apps grant (180,000 vCPU-s and 360,000 GiB-s) is not used up by the web app, the job compute could be AUD 0. **This is not assumed.** The web app (0.5 vCPU, scale 0–1) draws on the same grant.

**Where the cost is.** Reconcile and deletion resume (both every 15 min) are about half the compute each.

**Budget.** The budget is AUD 60; the cost guard trips at AUD 55. Before turning the schedules on, check the month's spend so far.

**Deletion cadence (decided).** Every 15 minutes (`deletionCron` default `*/15 * * * *`). Deletion retries start up to 15 minutes later than at `*/5`; the policy's minimum backoff is 5 minutes.

---

## 5. Environment variables

**Web app (`ca-mawica-stg`), new:**

| Variable | Source | Default |
|---|---|---|
| `MAWICA_DEPLOY_ENV` | value `staging` | always set |
| `STRIPE_SECRET_KEY` | KV `stripe-secret-key` | only with `stripeSandbox=true` |
| `STRIPE_WEBHOOK_SECRET` | KV `stripe-webhook-secret` | same |
| `MAWICA_STAGING_PURCHASE_ALLOWLIST` | KV `staging-purchase-allowlist` | same |
| `MAWICA_STAGING_SANDBOX_PAYMENTS` | parameter | `0` |
| `MAWICA_STAGING_GATES` | parameter | empty |
| `STRIPE_PORTAL_CONFIGURATION_ID` | parameter | unset |

**Web image build arguments:**
- `NEXT_PUBLIC_SITE_URL` (existing);
- `MAWICA_NOINDEX=1` (existing);
- `MAWICA_DEPLOY_ENV=staging` (new; scoped to the build `RUN`, never baked into an `ENV`).

**Jobs (all three):**
- `NODE_ENV=production`;
- `MAWICA_DEPLOY_ENV=staging`;
- `NEXT_PUBLIC_SITE_URL` and `BETTER_AUTH_URL`, both `https://staging.mawica.com` (the only allowed value);
- `DATABASE_URL` (KV `database-app-url`);
- `DATABASE_POOL_MAX=2`;
- `RATE_LIMIT_SALT` (KV `rate-limit-salt`);
- `STRIPE_SECRET_KEY` (KV `stripe-secret-key`);
- `EMAIL_PROVIDER=none`;
- `MAWICA_DISABLE_EXTERNAL_EMAIL=1`;
- `EMAIL_DELIVERY_ENABLED=0`.

The jobs never get the purchase switch, gates or allowlist.

**Must never be set in staging:**
- `MAWICA_ENV`;
- `STRIPE_TEST_CLOCK_ID`;
- `MAWICA_DELETION_REGISTRY_PATH`.

The first two close the staging path.

**GitHub repository variable (new):** `STAGING_IP_RESTRICTED` (`1` while the ingress allowlist is on).

## 6. Key Vault secret names

**New (owner-entered with hidden prompts):**

| Secret | Created by | Read by |
|---|---|---|
| `stripe-secret-key` (Key S) | `app.sh stripe-secrets` | app, jobs |
| `stripe-webhook-secret` | `app.sh stripe-secrets` | app |
| `staging-purchase-allowlist` | `app.sh stripe-secrets` | app |

**Existing, newly granted to the jobs identity:**
- `database-app-url`;
- `rate-limit-salt`.

**Existing, unchanged:**
- `database-url`, `database-migrate-url`;
- `pg-app-password`, `pg-migrate-password`;
- `better-auth-secret`, `welcome-pepper` (never rotated);
- `resend-api-key`, `email-recipient-allowlist` (I-6).

---

## 7. Deployment sequence (each step needs your approval; nothing has been run)

**Prepare (no Azure changes):**
1. **Push and PR, then merge to `main`** after CI is green.
2. **Build-only workflow run.** Produces three images:
   - `web`, built with `MAWICA_DEPLOY_ENV=staging`;
   - `migrate`;
   - `jobs`.

**Stripe and secrets:**

3. **Stripe sandbox (owner, Dashboard).**
   - Create Key S if not yet done. It needs the read and write permissions from the checklist matrix, without Test Clocks and with Charges and Refunds at Read.
   - Create the staging webhook endpoint `https://staging.mawica.com/api/stripe/webhook` with the E2 event list. Its signing secret is the `whsec_…` value.
   - Optional: create a Customer Portal configuration (`bpc_…`).
   - *These are Stripe object changes, so they need your separate go-ahead.*
4. **Secrets (owner terminal):**
   - `infra/staging/app.sh stripe-secrets`;
   - optional, for sign-in email: `app.sh email-secrets`.
5. **Identities and grants:** `infra/staging/app.sh identities`. Creates `id-mawica-stg-jobs` with its AcrPull, and the secret-scoped grants for the secrets that now exist.

**Migrate and deploy the web app (purchasing still closed):**

6. **Preview:** `STRIPE_SANDBOX=yes infra/staging/app.sh what-if <tag>`. Expect only:
   - new env and secret entries;
   - `MAWICA_DEPLOY_ENV`;
   - the image.
7. **Migrate:** `infra/staging/app.sh migrate`. Applies e2b–e2e and `20261208090000_billing_job_runs`; all additive.
8. **Web app:** `STRIPE_SANDBOX=yes infra/staging/app.sh web <tag>`. Purchasing stays closed (switch `0`). The app verifies the sandbox account only once a purchase surface is opened.

**Scheduled jobs:**

9. **Preview:** `infra/staging/app.sh jobs-what-if <tag>`.
10. **Create:** `infra/staging/app.sh jobs <tag>`. Asks for the alert address.
11. **Check the first runs:**
    - `app.sh job-log caj-mawica-stg-billing-reconcile <execution>`;
    - BillingJobRun rows (counts, read-only).

**Payment-testing window:**

12. **Open:**
    - `INGRESS_RULES="$(python3 -I infra/staging/ingress_rules.py people.txt stripe-webhook-ips.txt)" STAGING_SANDBOX_PAYMENTS=1 STAGING_GATES=checkout,premiumPurchases,subscriptions infra/staging/app.sh web <tag>`;
    - set `STAGING_IP_RESTRICTED=1`.
13. **Close:**
    - `STAGING_SANDBOX_PAYMENTS=0 STAGING_GATES=none infra/staging/app.sh web <tag>`;
    - then, if wanted, `INGRESS_RULES=public` and set `STAGING_IP_RESTRICTED` back to `0`.

## 8. Rollback

| What | How | Effect |
|---|---|---|
| Stop purchasing at once | `STAGING_SANDBOX_PAYMENTS=0 STAGING_GATES=none app.sh web <tag>` | New revision; billing routes and pages return 404. Webhooks and jobs keep reconciling. |
| Remove Stripe from staging | `STRIPE_SANDBOX=no app.sh web <tag>` | Key, webhook secret and allowlist references removed. The webhook route answers 503 and the jobs refuse (`STAGING_KEY`). |
| Pause the jobs | `az containerapp job update -g rg-mawica-staging-aue -n <job> --trigger-type Manual` (or the cost guard) | No further runs. History stays. A held lease expires by itself within 5 min. |
| Remove the jobs and alerts | Delete the three jobs, two scheduled query rules and the action group (owner) | Tables stay. They are additive and ignored by older code. |
| Re-open public access | `INGRESS_RULES=public app.sh web <tag>` | Refused while payments are on, by design. |
| Previous application version | Deploy the previous image tag (`app.sh web <old tag>` or the workflow) | Previous code keeps purchasing closed in any deployed environment. Migration `20261208090000` is additive, so no down-migration is needed. |
| Key Vault secrets | Keep (disable only with an approved change) | Removing a referenced secret would stop new revisions from starting. |

E1 rollback capability is unaffected: the code gates and `purchaseRuntimeAllowed` are unchanged.

## 9. Validation results (local, text only)

Final run on a fresh test database, `mawica_test_stgval2_20261203`. An earlier run on `mawica_test_stgval_20261203` found one type error in a new test; it was fixed and everything was re-run from the start.

### 9.1 Results

| Check | Result |
|---|---|
| Migrations on the fresh database (including `20261208090000_billing_job_runs`) | exit 0 |
| Full suite, three runs | **1152/1152** ×3 (1057 before; 95 new: staging-sandbox 49, staging-jobs 23, staging-infra 23) |
| TypeScript (app and tests) | clean |
| TypeScript (`billing-job.mts`, `billing-reconcile.mts`, temporary config, removed afterwards) | clean |
| ESLint `src tests scripts` | 0 errors (2 existing warnings) |
| `prisma validate`; `migrate diff` schema vs database | valid; empty |
| `next build` (production) | exit 0 |
| Client-bundle secret scan | 132 files, 0 Stripe keys, secrets or configured values |
| `git diff --check` | clean |

Four existing tests pin exact templates or page code, so they were updated deliberately:
- `custom-domain`: new env, secrets, ingress, grants;
- `noindex`: the build argument;
- `e3-membership`: the account link condition;
- `billing-config`: the allowed staging helper imports.

No assertion was loosened beyond the new, intended surface.

### 9.2 Infrastructure validation (local only, no `az` calls)

All of the following ran locally and passed:
- **JSON:** every `infra/staging/*.json` parses.
- **Python:** `web_params.py`, `ingress_rules.py` and `kv_secrets.py` parse.
- **Shell:** `bash -n infra/staging/app.sh`.
- **Workflow YAML:** parses.

`tests/staging-infra.test.ts` also checks:
- the `app.json` env, secret and ingress expressions;
- the `jobs.json` jobs, schedules, timeouts, secrets, identity and alerts;
- `web_params.py` billing rules and carry-forward;
- every `ingress_rules.py` refusal;
- the Dockerfile `jobs` target;
- the workflow image and smoke-test changes.

`what-if` was **not** run: it needs an Azure sign-in and was not approved.

## 10. Open decisions for you

1. **Deletion cadence:** decided 3 December 2026: every 15 minutes (≈ AUD 5/month typical, ≈ AUD 8 pessimistic, all three jobs).
2. **Alert address** for the job alerts. You are asked for it at `app.sh jobs`; it is never committed.
3. **Stripe Dashboard actions in step 3.** Key S, the staging webhook endpoint and the optional portal configuration are Stripe object changes and need your explicit go-ahead.
