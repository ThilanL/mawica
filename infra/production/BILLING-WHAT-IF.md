# Production billing operations: what-if and apply procedure (P2D)

**Status:** prepared only. Nothing in this procedure has been run. Every step is performed by the owner, in the owner's own terminal,
after explicit approval. Claude does not run any of it.

**Files:**

| File | What it creates or changes |
|---|---|
| `infra/production/billing.json` | Adds resources only: identity `id-mawica-prd-billing` (AcrPull, per-secret Key Vault reads); scheduled jobs `caj-mawica-prd-billing-reconcile`, `caj-mawica-prd-deletion-resume`, `caj-mawica-prd-billing-finance`; manual job `caj-mawica-prd-billing-ops` (the billing CLI, the only operator surface with the Stripe key); 8 log alerts and 5 PostgreSQL metric alerts to `ag-mawica-prd` |
| `infra/production/prod.sh` | New modes `billing-what-if`, `billing-deploy`, `billing [<tag>] -- <args>` |
| `infra/production/ops_override.py` | Passes the operator's own access token to the billing operator job only |
| `infra/production/pg-entra-operators.json`, `.sql` | Later step L2 only (PostgreSQL Entra authentication) |

## Preconditions (all must hold before step 2)

1. P2B is merged: `billingMode()` reports production as live and verified. Until then every production billing command and job refuses
   (`PRODUCTION_MODE_PENDING_P2B`, `ENVIRONMENT_NOT_APPROVED`).
2. P2D is merged into the same release, and the release's jobs image is in the production registry (`<tag>`).
3. The production migration containing `20261211100000_p2d_job_db_slot` is applied (separately approved `prod.sh migrate <tag>`).
4. P3 has stored the restricted live key in Key Vault as `stripe-secret-key`. Without it the template creates no grant for that
   secret and the jobs cannot read it: what-if shows this.
5. The web app runs a release with the P2D pool ceilings (web pool 3 per replica, clamped in code), and the rollback revision is
   **deactivated** (0 replicas), not merely at 0 % traffic (P2D design §1.3).
6. Purchases are closed: `MAWICA_NEW_PURCHASES` is not `open`. Jobs and refunds do not need it open.

## Step 1. Operator registry (owner)

The registry lists the Entra **object ids** allowed to run billing operations. No email, no UPN.

```bash
az login --tenant 82fd894e-62c7-4fc9-9773-4dc2ae8b2ee8
az ad signed-in-user show --query id -o tsv
```

Build the value, for example `[{"oid":"<your object id>","handle":"owner","roles":["OWNER","FINANCE"]}]`. Keep it to the owner
for Release A. Add a FINANCE-only person later by the same procedure.

## Step 2. What-if (read-only)

```bash
STRIPE_LIVE_ACCOUNT=acct_… OPERATOR_REGISTRY='[{"oid":"<oid>","handle":"owner","roles":["OWNER","FINANCE"]}]' PROD_SUBSCRIPTION=<id> infra/production/prod.sh billing-what-if <tag>
```

**Key Vault secrets (PG2B).** Every billing job references `database-app-url`, `rate-limit-salt`, `welcome-pepper` and
`stripe-secret-key` (billing.json `secretNames`). `billing-what-if` and `billing-deploy` stop before any validation, what-if or
deployment unless all of them exist, so the billing jobs are deployed only after P3 has stored the live key (`prod.sh stripe-secret`).
The check lists secret names through the management API only; no value is read.

**Live account (PG2A).** `billing.json` requires `stripeLiveAccount`; every billing job and the billing operator job get it as
`MAWICA_STRIPE_LIVE_ACCOUNT` and refuse to run without it (`ACCOUNT_CONFIG`). `prod.sh` takes `STRIPE_LIVE_ACCOUNT`, or carries the web
app's live billing account forward when it is not given, and stops when both exist and differ. It has no default and accepts no `none`.
The value is the live account id (configuration, not a secret); it enables nothing by itself.

**Expected output:** ARM validation passed, then **only `Create` changes**:
- 1 user-assigned identity;
- 1 AcrPull role assignment;
- 4 Key Vault secret-scoped role assignments (one per secret the jobs reference);
- 4 Container Apps jobs;
- 13 alerts.

**Stop if** the what-if shows any `Modify` or `Delete`, any change to `ca-mawica-prd`, `caj-mawica-prd-ops`, the database, the Key
Vault itself or the network.

## Step 3. Apply, schedules off (owner approval)

```bash
APPROVED=yes STRIPE_LIVE_ACCOUNT=acct_… OPERATOR_REGISTRY='[...]' PROD_SUBSCRIPTION=<id> infra/production/prod.sh billing-deploy <tag>
```

The three billing jobs are created with a **Manual** trigger. The reconcile-missed alert is not created yet.

## Step 4. First manual checks

1. `prod.sh billing -- billing refund list` must print the authenticated operator (`evidence: entra-token`) and `No refunds.`
2. `prod.sh billing -- billing finance report` must print counts only.
3. `prod.sh billing -- billing payments recover` must print a dry run with `toSettle: 0`.
4. Start each scheduled job once by hand:
   ```bash
   az containerapp job start -g rg-mawica-prod-aue -n caj-mawica-prd-billing-reconcile
   ```
   Each one must log one `billing_job` line with `SUCCEEDED`.
5. Watch the PostgreSQL `active_connections` metric while a job and one operator command run. It must stay well under 20.

## Step 5. Schedules on (owner approval)

```bash
APPROVED=yes SCHEDULES=yes STRIPE_LIVE_ACCOUNT=acct_… OPERATOR_REGISTRY='[...]' PROD_SUBSCRIPTION=<id> infra/production/prod.sh billing-deploy <tag>
```

After one hour:
- `BillingJobRun` shows `SUCCEEDED` runs for reconcile and deletion-resume;
- runs that met the shared slot show `SKIPPED` with `DB_SLOT_HELD` (normal);
- no alert fired.

## Rollback

| Situation | Action |
|---|---|
| A job misbehaves | `az containerapp job update -g rg-mawica-prod-aue -n <job> --trigger-type Manual` |
| Remove everything | `az deployment group` cannot delete resources. Delete the four jobs, the identity and the 13 alerts by name with `az resource delete`. None holds data; history stays in `BillingJobRun` and `AuditLog`. |
| Close purchases | The kill switch (P2C) is separate and does not stop jobs, refunds or recovery. That is intended. |

## Later steps (each separately approved; not needed for Release A)

### L1. Dedicated operator token audience

Register an Entra application "Mawica Operator CLI" with one delegated scope (`operations`), assigned to the owner only:

```bash
az ad app create --display-name "Mawica Operator CLI" --sign-in-audience AzureADMyOrg
```

Then:
1. Expose the scope and pre-authorise the Azure CLI client `04b07795-8ddb-461a-bbee-02f9e1bf7b46`.
2. Set `operatorTokenAudience=api://<app id>` (template parameter) and `OPERATOR_TOKEN_AUDIENCE=api://<app id>` for `prod.sh billing`.

After this, a token handed to the billing job is useless anywhere else. **Do L1 before L2.**

### L2. PostgreSQL Entra authentication (`session_user` is the human)

1. `az postgres flexible-server update -g rg-mawica-prod-aue -n <psql-mawica-prd-…> --microsoft-entra-auth Enabled --password-auth Enabled`.
   Password authentication stays on for the application roles.
2. Deploy `pg-entra-operators.json` with the object id of the group `mawica-pg-admins` (owner only).
3. As a member of that group, run `pg-entra-operators.sql` once per operator.
4. Set `MAWICA_OPERATOR_AUTH=pg-session` and the registry's `pgPrincipal` for each operator.

The billing job then connects with the operator's own login (the operator's Entra token as the password, supplied per execution like
today's token). The CLI refuses `mawica_app` and `mawica_migrator` as `session_user`. Operator sessions use their own
`CONNECTION LIMIT 2`, outside the application role's 25.
