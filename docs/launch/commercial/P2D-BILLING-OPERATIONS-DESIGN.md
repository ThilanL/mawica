# P2D: production billing operations — design (WP-J, WP-R, WP-M)

**Status (2026-12-10, corrected):** code and tests are on branch `claude/p2d-billing-ops-857438`. The infrastructure is **prepared as files only**:
- `infra/production/billing.json`
- `infra/production/pg-entra-operators.*`
- the billing modes in `prod.sh`
- `BILLING-WHAT-IF.md`

**Nothing is deployed, migrated or changed in Azure** without owner approval.

This revision corrects two defects in the previous one:
- **§1.3:** the connection budget ignored the active rollback revision.
- **§2.1:** operator attribution was not bound to an authenticated human.

The branch is rebased on P2B (`f973dd7`, `feature/p2b-live-mode`): the operator commands and the jobs use P2B's mode and readiness rules (§1.2, §2.2, §7).

## 1. Jobs (WP-J)

### 1.1 Jobs

Production reuses the staging design: `infra/staging/jobs.json`, the per-job lease (C-6), `BillingJobRun` history (C-7) and the staleness check. The template is `infra/production/billing.json`.

| Job | Command | Schedule (once `enableSchedules=true`) | Purpose |
|---|---|---|---|
| `caj-mawica-prd-billing-reconcile` | `billing:job reconcile` | `*/15` | Runs in order: checkout orders → **payment recovery (new, §3)** → subscriptions (round robin) → changes → orphan schedules → refunds → lifecycle clock → integrity |
| `caj-mawica-prd-deletion-resume` | `billing:job deletion-resume` | `5,20,35,50` (offset 5 min from reconcile at `0,15,30,45`; Phase 2 remediation, docs/ops/STAGING-INCIDENT-REMEDIATION-PHASE-2.md) | Resumes deletions that are waiting on billing cancellation |
| `caj-mawica-prd-billing-finance` | `billing:job finance-report` | daily 16:10 UTC (between deletion-resume :05 and reconcile :15; waits up to 6 min for the db-slot) | Counts and sums only |
| `caj-mawica-prd-billing-ops` | `ops.mts billing …` (manual only) | — | Operator billing commands (§2) |

Changes from the earlier draft:
- **The separate stale-check job is dropped.** It cost a connection and a schedule. The *reconcile-missed* log alert (§4) covers the same failure from outside the database: it fires when no reconcile run is logged in 45 minutes.
- **Schedules ship OFF.** Every job is created as `Manual` until the owner sets `SCHEDULES=yes`.

### 1.2 Mode gate

P2B's `job-commands.ts` accepts `production` only on the shared production readiness (`productionEnvironmentCheck`, then `verifyProductionAccount` against Stripe). The purchase kill switch is **not** a precondition. Reconciliation, recovery and refunds must keep running while `MAWICA_NEW_PURCHASES` is closed, and the tests cover that.

### 1.3 Connection budget (role `mawica_app`, CONNECTION LIMIT 25; the tier and the limit stay as they are)

**Correction.** The old table counted 3 web replicas × 5 = 15, plus jobs, for 22/25. It missed that Container Apps keeps the **previous revision active, with its own replicas**, during a rollout or a rollback window.

- With the old figures, the worst case was 22 + 15 = **37/25**.
- Even a rollback revision with one replica (+5) gives **27/25**.

**Code controls (implemented in `src/lib/db-pool.ts` and used by `src/lib/db.ts`):**

| Control | Value | Where |
|---|---|---|
| Pool ceiling per process, set by `MAWICA_PROCESS_KIND` | web 3, job 2, ops 2, worker 1 | `POOL_CEILING`. Clamped whenever `MAWICA_DEPLOY_ENV` is `staging` or `production`, so a larger `DATABASE_POOL_MAX` (such as the current `'5'` in `app.json`) cannot exceed it. `DATABASE_POOL_MAX` no longer defaults to 10. |
| Process kind | `web` unless set. Each script sets its own: `billing-job`, `billing-reconcile` and `e2b-sweep` → job; `ops` → ops; `delivery-worker` → worker | Scripts set `MAWICA_PROCESS_KIND ??=` before they import the database. Unknown values throw. |
| Session `statement_timeout` | web and worker 15 s; job and ops 30 s | Passed as libpq `-c` options at connect time. This tightens the role default of 30 s. |
| Session `idle_in_transaction_session_timeout` | 45 s for every kind | Same mechanism. A stuck transaction cannot hold a slot for long. |
| One billing job at a time | Shared `db-slot` lease in `BillingJobLease` (migration `20261211100000_p2d_job_db_slot`) | `runScheduledJob` takes the job lease, then the slot. If the slot is held, the run is recorded as `SKIPPED/DB_SLOT_HELD`. Heartbeats extend both leases, and both are released together. |
| No pooled connection held across a Stripe call | — | Recovery fetches from Stripe **outside** the transaction, then locks and re-verifies inside it. Refund submission does the same since D5 was resolved (§7). |

**Operating rules (for the owner, enforced through IaC and the runbooks):**
1. After a successful cut-over, set the previous web revision to **0 replicas, inactive**. A rollback re-activates it and deactivates the faulty revision.
2. **At most two web revisions** have replicas at any moment. Web `maxReplicas` stays at **3**.
3. Only one manual operator job runs at a time (unchanged).

**Budget with these controls:**

| Scenario | Web | Jobs (slot) | Ops | Total / 25 |
|---|---|---|---|---|
| Normal operation (1 revision × 3 replicas × 3) | 9 | 2 | — | **11** |
| + a manual ops run | 9 | 2 | 2 | **13** |
| Candidate deployment or active rollback revision (2 × 3 × 3) | 18 | 2 | 2 | **22** |
| Scheduled jobs overlap (reconcile, deletion-resume and finance due together) | — | still 2 (`db-slot`) | — | **22** worst case |
| Peak traffic | capped at `maxReplicas` 3 per revision, whatever the load | | | **22** |
| Stripe latency or retries | adds no connections: pools have a fixed size, so slow calls make requests queue or time out (15 s) instead of opening connections | | | **22** |
| Headroom for the migrator, `psql` break-glass and Azure monitoring | | | | **3** |

The alert *DB connections > 20 for 10 min* (§4) fires before the cap is reached.

**IaC follow-up (owner; not done here):** `infra/production/app.json` still sets the web `DATABASE_POOL_MAX` to `'5'`. That is safe today because the code clamps it to 3. Lower it to `'3'` in the next app IaC change; existing tests pin the current value.

## 2. Operator billing commands (WP-R, O-8)

### 2.1 Authenticated operator attribution (replaces the shared managed identity plus `--operator <handle>`)

**Correction.** The ops job's managed identity is shared, so its `oid` identifies the *job*, not a person. A `--operator` string supplied by the caller authenticates no one.

**Now: mode `entra-token` (implemented in `src/modules/ops/operator-auth.ts`)**
1. `prod.sh billing <tag> -- …` runs `az account get-access-token --tenant <tid> --resource <audience>` **as the signed-in human**.
2. `ops_override.py` passes that token to the job execution as `MAWICA_OPERATOR_TOKEN`. It refuses to do so for any job without `MAWICA_OPERATORS`, so the general ops job never receives a token.
3. Inside the job, every `billing …` command first verifies the token:
   - RS256 signature, checked against the tenant's JWKS;
   - `tid` and `iss` match the tenant, and `aud` matches the configured audience (default `https://ossrdbms-aad.database.windows.net`);
   - `appid` is the Azure CLI client;
   - it is a delegated user token (`scp`), not an app-only token;
   - `amr` contains `mfa`;
   - `exp` and `nbf` are valid, and `iat` is no more than 2 h old.
4. The token's `oid` must be in `MAWICA_OPERATORS`, a JSON registry of `{oid, handle, roles}` set through IaC (`operatorRegistry`). The registry is empty by default, so nobody is an operator until the owner adds someone. An optional `--operator` must match the registered handle.
5. Roles come **only** from the registry:
   - `FINANCE`: request, approve, reject, cancel, recover and the read commands.
   - `OWNER`: everything, including `refund submit`.

   No role is accepted from arguments.
6. Each `AuditLog.meta` row records `operator` (the handle), `operatorOid`, `evidence: "entra-token"` and `tokenId` (`uti` or `jti`). It never stores an email address or the token. The actor reference is `op:<handle>:<oid>`.

Test-only key injection (`MAWICA_OPERATOR_TEST_JWKS`) and the MFA bypass are honoured **only** when the ops environment is `test`.

**Later (prepared, not applied):**
- **L1:** a dedicated Entra app registration as the token audience, so that a database token is not reused for operator authentication. This comes before L2.
- **L2:** mode `pg-session`. Operators connect to PostgreSQL with Entra authentication, set up by `infra/production/pg-entra-operators.json` and `.sql`:
  - an Entra group admin;
  - `pgaadauth_create_principal_with_oid`;
  - `GRANT mawica_app`;
  - CONNECTION LIMIT 2 and the same timeouts.

  Attribution is then `session_user`, which the database itself authenticated. `mawica_app` and `mawica_migrator` are refused as operator principals.

### 2.2 Commands (`prod.sh billing <tag> -- billing …`)

Every command authenticates first. Mutations are **dry runs by default**: to run one, add `--execute` together with `--confirm <token>`, where the token restates the amount and the target. Each mutation writes an `AuditLog` row.

| Command | Role | Confirmation |
|---|---|---|
| `billing refund request --order <id> \| --payment <id> --basis <basis> [--amount <cents>] --reason <text>`. The 14-day voluntary basis uses `requestPassRefund`; any other basis uses `openExceptionalRefund`, which needs evidence. | FINANCE | `<cents>@order\|payment:<id8>` |
| `billing refund approve --refund <id> --reason <text> [--evidence <ref>] [--coverage keep\|end]` | FINANCE | `<cents>@refund:<id8>` |
| `billing refund reject` / `cancel --refund <id> --reason <text>` | FINANCE | `reject@refund:<id8>` / `cancel@refund:<id8>` |
| `billing refund submit --refund <id>` (`submitRefund`, with the Phase 3F idempotency key) | **OWNER** | `<cents>@refund:<id8>` |
| `billing refund show --refund <id>` / `list [--status]` | FINANCE | read-only; the charge id is masked |
| `billing disputes list [--open]` | FINANCE | read-only; no card data |
| `billing finance report [--since] [--until] [--stripe]` | FINANCE | read-only; counts and sums |
| `billing payments recover [--since ≤ 90 days] [--account <wallet>]` | FINANCE | `<n>x<totalCents>@recover:<hash8>`, a hash of the exact plan |
| `billing reconcile`: one pass through `runScheduledJob("reconcile","manual")`, so the leases apply | FINANCE | `reconcile` |
| `billing mode show` | FINANCE | read-only: the deployment's mode, the database's `BillingEnvironment` row, and P2B's set-live plan |
| `billing mode set-live --reason <text>` (P2B `mode-admin.ts`: production only, every shared condition, all billing tables empty, then locked) | **OWNER** | `live@<live account id>`, offered only after Stripe has confirmed that account |

Request keys are deterministic (`ops-<digest>`), so repeating a command is idempotent. Every command works while `MAWICA_NEW_PURCHASES` is closed, and the tests cover that.

The environment comes from `billing-environment.ts`, an adapter over P2B. It is disabled when any of these holds:
- the deployment is unknown;
- `--env` and the deployment disagree;
- the database's mode row differs from the deployment's mode (a production database before set-live);
- the production readiness or Stripe's account confirmation fails.

`billing mode …` is the only command that skips this check, because it exists to make a production database live. P2B's audit row (`billing.mode_set_live`) records the operator as `op:<handle>:<oid>`, and P2D adds `billing.mode_set_live_operator` with the token evidence.

## 3. Missing-webhook recovery (Premium Pass, Release A)

Implemented in `src/modules/billing/checkout/recovery.ts`. It runs in two places:
- as a step of every reconcile pass, covering a 48 h window and at most 300 sessions;
- through `billing payments recover`, covering up to 90 days.

**Input:**
- Completed Stripe sessions in `payment` mode that are `paid` and carry `mawica_order_id`. The listing call, `listCompletedCheckoutSessions`, is the only new Stripe call, and it is a read.
- Local `PAID` orders without a pass on an open wallet.

**Classification:**

| Class | Meaning | Action |
|---|---|---|
| `SETTLE` | The order already has this session id | Settle |
| `ADOPT_AND_SETTLE` | The order is `PENDING` or `EXPIRED` with no session id | Set the session id by compare-and-swap from `NULL`, then settle |
| `PAID_SESSION_NO_ORDER` | A paid session with no matching order | Report only |
| `DUPLICATE_PAID_SESSION` | A second paid session for the same order | Report only, for refund |
| Already fulfilled | — | Nothing to do |

**Exactly once:**
1. The session is re-fetched **outside** the transaction.
2. Inside one transaction, `lockStripeObject(session)` serialises recovery with the webhook.
3. Settlement goes through `applyCheckoutSession`, the existing fulfilment path, with every §8 verification.
4. The pass grant's unique key is the final guard.
5. An adoption that fails verification is rolled back, so the order does not keep a foreign session id.

**Tests:**
- A webhook and a recovery running concurrently grant exactly one pass.
- An unrecorded session is adopted (`PAID_AFTER_EXPIRED`).
- A tampered adoption is rolled back.
- A duplicate paid session is reported.
- The step runs inside the scheduled reconcile.

**Subscription reconciliation (Release B):** the P2C round-robin subscription sweep stays as it is. Its production hardening, including recovery of missed subscription checkouts, is **not** in this branch (§8).

## 4. Alerts (WP-M, O-11), prepared in `billing.json`

There are 13 rules (8 log-query rules and 5 database metric rules), all sent to the action group `ag-mawica-prd`.

| Alert | Signal | Threshold | Severity |
|---|---|---|---|
| Webhook processing failures | `stripe.webhook outcome=FAILED` | ≥ 1 in 15 min | 2 |
| Signature-failure spike | webhook 400 with `reason=signature` | ≥ 10 in 15 min | 2 |
| Billing job failed | `billing_job` FAILED | ≥ 1 | 1 |
| Reconcile missed (created only when schedules are on) | no reconcile `billing_job` line | in a 45 min window, checked every 15 min | 1 |
| Reconciliation discrepancies | `problems` not empty | any | 2 |
| Open disputes | `DISPUTE_OPEN` | any (daily) | 2 |
| Stalled refunds | refunds checked > 0 | in ≥ 4 runs within 1 h | 2 |
| Checkout failure spike | billing 5xx, `UNAVAILABLE` or `PROVIDER_*` | ≥ 5 in 15 min | 2 |
| DB connections | `active_connections` | > 20 for 10 min | 2 |
| DB CPU credits | `cpu_credits_remaining` | < 30 | 2 |
| DB memory | `memory_percent` | > 85 % for 15 min | 2 |
| DB storage | `storage_percent` | > 70 % (and a second rule at > 85 %) | 3 (> 85 %: 1) |

## 5. Objective DB upgrade thresholds (O-11)

These are unchanged. Recommend resizing from B1ms to B2s, **with owner approval**, when **any** of these holds over a rolling 7 days:
- `active_connections` p95 > 18;
- CPU credits fall below 30 during business hours;
- `memory_percent` p95 > 80 %;
- billing-job p95 duration > 5 min;
- webhook p95 > 3 s.

Also resize before any marketing push expected to more than double sign-ups.

Resizing does **not** raise the role limit of 25. The budget in §1.3 holds without a resize.

## 6. What-If procedure (owner; nothing is applied by Claude)

The full procedure is in `infra/production/BILLING-WHAT-IF.md`.

Before starting, all of these must be true:
- the `db-slot` migration is applied;
- P2B is merged;
- the P3 live key is in Key Vault;
- purchases are closed.

Steps:
1. Set the operator registry.
2. Run `infra/production/prod.sh billing-what-if <tag>`. It should show only `Create` operations.
3. Run `APPROVED=yes … billing-deploy` with schedules off.
4. Run the manual checks through `prod.sh billing`.
5. Turn schedules on with `SCHEDULES=yes`.

## 7. Merge notes and open items

- **P2B merged in:** this branch is rebased on `f973dd7`. The placeholder is gone; `billing-environment.ts` adapts P2B's `mode.ts` and `readiness.ts`, and `billing mode set-live` wires up `mode-admin.ts`. This branch does not edit `mode.ts`, `readiness.ts`, `mode-admin.ts` or `purchase-gate.ts`.
- **Gateway surface:** `stripe-gateway.ts` gains one read, `checkout.sessions.list`. The allowlist test in `tests/e2b-b1.test.ts` is updated to match.
- **D5 (resolved):** `submitRefund` no longer calls Stripe inside a transaction. It works in three steps:
  1. Record the intent: APPROVED → AWAITING_PROVIDER, with no provider ref yet. From this point the refund can no longer be cancelled.
  2. Call the provider with no transaction open, using the deterministic idempotency key.
  3. Record the provider ref exactly once.

  If a submission is interrupted, submitting again resumes it with the same key, so there is no second refund. The verified refund event also adopts the ref, and reconciliation reports `SUBMISSION_UNCONFIRMED` after 15 minutes. Tests cover a timeout after Stripe applied the refund, a connection error before Stripe received it, resume idempotency, and no row lock being held during the provider call.
- **Production migration:** `20261211100000_p2d_job_db_slot` only widens a CHECK constraint, and it runs after P2B's `20261211090000_p2b_billing_mode_consistency`. It must be applied before the jobs run.

## 8. Effort remaining

| Item | Release | Remaining |
|---|---|---|
| Merge with P2B (done on this branch); merging the branches into the release line | A | 0.25 d |
| Owner actions: registry oids, migration, What-If and apply, the rollback-revision deactivation rule | A | 0.5 d (owner) |
| Subscription reconciliation hardening and missed-subscription-checkout recovery | B | 1.5–2 d |
| L1 dedicated audience, then L2 PG Entra operators | after B | 1 d + owner |
| `app.json` web pool `'5'` → `'3'` | next app IaC change | 0.25 d |
