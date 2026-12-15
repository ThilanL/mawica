# Premium Pass RC: infrastructure commands and approval gates

Status, 14 Dec 2026: **PREPARED, NOTHING APPLIED.** These are owner commands. Claude has run none of them, has not run `az`, has not read a secret, and has changed nothing in Azure or Stripe.

**Branch:** `feature/premium-pass-rc`. **Templates:** `infra/production/app.json`, `billing-secret.json`, `prod.sh`; `infra/staging/app.json`, `web_params.py`, `app.sh`.

**Tests:**
- `tests/production-live-billing-infra.test.ts`
- `tests/production-readiness.test.ts`
- `tests/staging-infra.test.ts`
- `tests/custom-domain.test.ts`

## Gates used below

| Gate | Who approves | What it covers |
|---|---|---|
| **G0** | none (read-only) | Previews, `status` and what-if. Nothing changes. |
| **G1 staging** | owner | Changes to staging: deploy, migrate, open or close the sandbox window. |
| **G2 merge** | owner | Merging the RC into `main`. Both image builds run from `main` only (`deploy-staging.yml` and `deploy-production.yml` check `github.ref == 'refs/heads/main'`). |
| **G3 production free** | owner | Production migration, deployment of the RC image with live billing **absent**, promote, retire. |
| **G4 P3 live setup** | owner | Live Stripe resources, live secrets in Key Vault, the billing jobs, live billing wired with the switch **closed**. Needs the `PAYMENT_GATES.livePayments` code change, which is a separate reviewed commit. |
| **G5 controlled live** | owner | Opening the switch for the allowlist only (live acceptance with real money, refunded). |
| **G6 public activation** | owner | Opening the switch to everyone. |

**External dependency.** Stripe has an outstanding "Account information" requirement, reported 14 Dec. It is not visible in the Dashboard, and a specialist has been requested. G4 and later wait for it to be cleared, because `verifyProductionAccount` refuses an account without `charges_enabled`. G0–G3 do not depend on it.

## What the templates now do

**Production web app, live billing (optional).** There are four new `app.json` inputs: `stripeLiveAccount`, `stripeLivePriceIds`, `stripePortalConfigurationId` and `newPurchases`.
- Live billing is wired only when an account id is given **and** `stripe-secret-key` and `stripe-webhook-secret` both exist in Key Vault.
- When it is not wired, the env and secret lists are identical to the free-only template. `tests/production-live-billing-infra.test.ts` checks this for four free-only parameter sets, including one where the live secrets already exist for the jobs.
- The key, the webhook secret and the allowlist are Key Vault references only.
- Each one gets its own secret-scoped grant for `id-mawica-prd-app` (`billingSecretGrants`), created only when live billing is configured.

**`prod.sh web` and `app-what-if` inputs.** All of these carry forward from the live app:
- `STRIPE_LIVE_ACCOUNT=acct_…|none`
- `STRIPE_LIVE_PRICE_IDS=premium_card=price_…[,plus_month=…,plus_year=…]|none`
  - `premium_card` alone gives Premium Pass only.
  - Plus needs both Plus prices.
- `STRIPE_PORTAL_CONFIGURATION_ID=bpc_…|none` (Plus only)
- `PURCHASES=open|closed` (default `closed`)
- `PURCHASE_AUDIENCE=everyone`. `PURCHASES=open` stops unless the `purchase-allowlist` secret exists or this is given.

**New `prod.sh` modes:**
- `stripe-secret`: takes an `rk_live_…` key only, at a hidden prompt.
- `stripe-webhook-secret`: takes a `whsec_…` secret only, at a hidden prompt.
- `purchase-allowlist`: reads a local file of up to 50 addresses; the addresses are not printed.
- `retire <revision>`: takes a revision out of service. It refuses the revision that is serving traffic.
- `reactivate <revision>`: brings a retired revision back and waits until it is Healthy.

**Staging.** `NEW_PURCHASES=open|closed`, default `closed`, carried forward. It is wired with the Stripe sandbox only, and `open` needs `STAGING_SANDBOX_PAYMENTS=1`. On the RC, staging checkout needs the switch open as well as the staging gates: without `NEW_PURCHASES=open`, staging acceptance cannot buy anything.

## 1. Staging: deploy the RC with the window closed (G2, then G1)

1. **G2:** merge the RC into `main` (PR review). Production is not touched: its workflow is manual.
2. **G0:** GitHub → Actions → `deploy-staging` → Run workflow on `main`, mode `build-only`. Note the 12-character tag it prints (`<tag>`).
3. Preview:
   ```bash
   infra/staging/app.sh what-if <tag>
   ```
4. **G1:** the staging migration applies the four RC migrations. They were rehearsed on 14 Dec on a copy of the production schema (23 migrations, then 4); see `MAWICA-P2-IMPLEMENTATION-TRACKER.md`.
   ```bash
   infra/staging/app.sh migrate
   ```
5. **G1:** deploy the web app. With nothing given, the live sandbox wiring carries forward and `MAWICA_NEW_PURCHASES=closed`.
   ```bash
   infra/staging/app.sh web <tag>
   ```
6. **G1, if the scheduled billing jobs exist:**
   ```bash
   infra/staging/app.sh jobs <tag>
   ```
7. **G0:** check that it is running.
   ```bash
   infra/staging/app.sh status
   ```

## 2. Staging: open the sandbox window for Premium Pass acceptance, then close it (G1)

1. Build the ingress rules from local files (people + Stripe webhook IPs; do not commit them):
   ```bash
   RULES="$(python3 -I infra/staging/ingress_rules.py people.txt stripe-webhook-ips.txt)"
   ```
2. **G1 open:**
   ```bash
   STRIPE_SANDBOX=yes STAGING_SANDBOX_PAYMENTS=1 STAGING_GATES=checkout,premiumPurchases NEW_PURCHASES=open INGRESS_RULES="$RULES" infra/staging/app.sh web <tag>
   ```
3. Run the 28 Premium Pass scenarios (`ACCEPTANCE-BY-RELEASE.md`, RC run sheet).
4. **Kill-switch test (G1 emergency close; window stays open):**
   ```bash
   NEW_PURCHASES=closed infra/staging/app.sh web <tag>
   ```
   New checkouts stop and existing passes keep working. Re-open with `NEW_PURCHASES=open`.
5. **G1 close:** close the switch in the same run. Closing the window while the switch is carried forward as open is refused.
   ```bash
   STAGING_SANDBOX_PAYMENTS=0 NEW_PURCHASES=closed STAGING_GATES=none INGRESS_RULES=public infra/staging/app.sh web <tag>
   ```

For Plus (Release B), the same commands apply with `STAGING_GATES=checkout,subscriptions` (or all three) and `STRIPE_PORTAL_CONFIGURATION_ID=bpc_…`.

## 3. Production: migration and free-only cut-over to the RC image (G3)

Live billing is **absent** in this step: same env as today, free-only.

0. **G3, connection budget (§8), before anything else:** retire the older rollback revision, so that only the serving free-only revision and the new RC revision hold connections during the cut-over. On 10 Dec that was `--0000004`, with `--0000005` serving. Check with `status` first.
   ```bash
   PROD_SUBSCRIPTION=<id> APPROVED=yes infra/production/prod.sh retire ca-mawica-prd--0000004
   ```
1. **G0:** GitHub → Actions → `deploy-production` → `main`, mode `build-only`. Note `<tag>`.
2. Preview:
   ```bash
   PROD_SUBSCRIPTION=<id> infra/production/prod.sh app-what-if <tag>
   ```
   The env list must not change. Any `STRIPE_*`, `MAWICA_NEW_PURCHASES` or `MAWICA_PURCHASE_ALLOWLIST` in the preview means STOP.
3. **G3:** run the migration (expand-only; removes the 8 sandbox CHECKs, adds the `BillingEnvironment` row in test mode and the triggers; the billing tables are empty in production).
   ```bash
   PROD_SUBSCRIPTION=<id> APPROVED=yes infra/production/prod.sh migrate <tag>
   ```
4. **G3:** deploy the web app. The usual `BETA`/`PUBLIC` flags are unchanged; the new revision starts at 0%.
   ```bash
   PROD_SUBSCRIPTION=<id> APPROVED=yes infra/production/prod.sh web <tag>
   ```
5. **G3:** after the smoke test on the revision URL:
   ```bash
   PROD_SUBSCRIPTION=<id> APPROVED=yes infra/production/prod.sh promote <new-revision>
   ```
6. **G3:** after verification. This is the connection budget step (§8).
   ```bash
   PROD_SUBSCRIPTION=<id> APPROVED=yes infra/production/prod.sh retire <previous-revision>
   ```

## 4. Production: live secrets in Key Vault (G4; the owner types the values)

1. Hidden prompt; only `rk_live_…` is accepted:
   ```bash
   PROD_SUBSCRIPTION=<id> infra/production/prod.sh stripe-secret
   ```
2. Hidden prompt; only `whsec_…` is accepted:
   ```bash
   PROD_SUBSCRIPTION=<id> infra/production/prod.sh stripe-webhook-secret
   ```
3. A local file with the acceptance buyers only. Do not commit it.
   ```bash
   PURCHASE_ALLOWLIST_FILE=<path> PROD_SUBSCRIPTION=<id> infra/production/prod.sh purchase-allowlist
   ```

`ROTATE_STRIPE=yes` replaces an existing key or webhook secret. None of these modes prints a value.

## 5. Production: billing jobs, then live billing with the switch closed (G4)

**Precondition:** an image with `PAYMENT_GATES.livePayments` on, built from `main` (a separate reviewed commit). Until then the app reports `LIVE_PAYMENTS_OFF` and stays free-only, whatever is configured.

1. Billing jobs:
   - **G0:**
     ```bash
     PROD_SUBSCRIPTION=<id> STRIPE_LIVE_ACCOUNT=acct_… infra/production/prod.sh billing-what-if <tag>
     ```
   - **G4:**
     ```bash
     PROD_SUBSCRIPTION=<id> APPROVED=yes STRIPE_LIVE_ACCOUNT=acct_… OPERATOR_REGISTRY=<json> infra/production/prod.sh billing-deploy <tag>
     ```
   - `STRIPE_LIVE_ACCOUNT` is required (the jobs verify it; PG2A). Once the web app has live billing it is carried forward from there, and a different value stops the run.
   - Add `SCHEDULES=yes` only after the reconcile dry run.
   - See `infra/production/BILLING-WHAT-IF.md`.
2. Live preflight, read-only:
   ```bash
   PROD_SUBSCRIPTION=<id> infra/production/prod.sh billing <tag> -- billing mode show
   ```
3. **G0:**
   ```bash
   PROD_SUBSCRIPTION=<id> STRIPE_LIVE_ACCOUNT=acct_… STRIPE_LIVE_PRICE_IDS=premium_card=price_… infra/production/prod.sh app-what-if <tag>
   ```
4. **G4:** live billing wired with the switch closed. The run prints `products: Premium Pass only` and `PURCHASES: closed`.
   ```bash
   PROD_SUBSCRIPTION=<id> APPROVED=yes STRIPE_LIVE_ACCOUNT=acct_… STRIPE_LIVE_PRICE_IDS=premium_card=price_… infra/production/prod.sh web <tag>
   ```
   Then `promote` and `retire` as in §3.
5. **G4:** set the database to live. This runs once, needs empty billing tables, and locks the row.
   ```bash
   PROD_SUBSCRIPTION=<id> infra/production/prod.sh billing <tag> -- billing mode set-live
   ```

## 6. Production: open, then close, the switch (G5 / G6)

The values carry forward, so only the switch is given.

- **G5, controlled live acceptance (allowlist only):**
  ```bash
  PROD_SUBSCRIPTION=<id> APPROVED=yes PURCHASES=open infra/production/prod.sh web <tag>
  ```
  The run prints `PURCHASES: OPEN for the addresses in purchase-allowlist only`. Promote the new revision, run the live acceptance, then refund (operator CLI).
- **Emergency close (any time):**
  ```bash
  PROD_SUBSCRIPTION=<id> APPROVED=yes PURCHASES=closed infra/production/prod.sh web <tag>
  ```
  Then promote. Existing customers keep access and management.
- **G6, public activation:**
  1. The owner deletes the `purchase-allowlist` secret in Key Vault (a separate, approved step).
  2. Run:
     ```bash
     PROD_SUBSCRIPTION=<id> APPROVED=yes PURCHASES=open PURCHASE_AUDIENCE=everyone infra/production/prod.sh web <tag>
     ```
  3. Promote.

  With the allowlist secret still present, `PURCHASE_AUDIENCE=everyone` is refused.

## 7. Live-compatible rollback

**Rule.** After live billing is wired, never roll back to a revision without it. A free-only or sandbox-era revision has no Stripe key or webhook secret. Customers who paid would lose their purchase surfaces, and webhooks would be refused.

**Preparation.** Do this every time a live-billing revision is promoted:
- The previous revision is the one `promote` names, and it is retired (§3, step 6).
- It must itself be a live-billing revision. The first live-billing revision is the exception; for it, the rollback is the emergency close above, not a revision rollback.
- `prod.sh` carries every billing setting forward. A revision deployed by `web` without billing inputs therefore keeps the live configuration, unless someone passes `STRIPE_LIVE_ACCOUNT=none`. Never pass `none` once live.

**Rollback steps (G3 each):**
1. Reactivate the previous revision; this waits for Healthy and moves no traffic:
   ```bash
   PROD_SUBSCRIPTION=<id> APPROVED=yes infra/production/prod.sh reactivate <previous>
   ```
2. Move traffic back:
   ```bash
   PROD_SUBSCRIPTION=<id> APPROVED=yes infra/production/prod.sh promote <previous>
   ```
3. Retire the faulty revision:
   ```bash
   PROD_SUBSCRIPTION=<id> APPROVED=yes infra/production/prod.sh retire <faulty>
   ```

**If the fault is in purchasing itself:** close the switch first (§6), then decide whether a rollback is needed. The database stays live either way: a rollback never changes `BillingEnvironment`.

**Rollback of the free-only cut-over (§3):** the previous revision is the current free-only image (`390cb3a`). It has no billing configuration to lose, so step 1–3 apply as written.

## 8. Connection budget (role `mawica_app`, limit 25; P2D §1.3)

| Moment | Web connections | Jobs / ops | Total |
|---|---|---|---|
| Normal (one RC revision; 3 replicas × pool 3, clamped in code) | 9 | 2 + 2 | 13 |
| Candidate at 0% or rollback window (two RC revisions) | 18 | 2 + 2 | 22 |
| **First cut-over from `390cb3a`:** the old image has no pool clamp (`DATABASE_POOL_MAX` 5); 3 × 5 + 3 × 3 | 24 | billing jobs not deployed yet; **no ops run** | 24 |
| Same, if the older rollback revision `--0000004` (pool 5, at least 1 replica) were still active | 29 | — | **29: over the limit** (hence §3 step 0) |

**How this was verified (14 Dec, from the templates and code):**
- **Role limit:** `infra/staging/sql/roles.sql:28` sets `mawica_app` to `CONNECTION LIMIT 25`, and production applies the same file.
- **Who uses `mawica_app`:** the production web app (`DATABASE_POOL_MAX` `'5'`, at most 3 replicas, at least 1) and the ops job (pool `'2'`). The migration and roles jobs use their own roles.
- **The RC caps pools in code:** `src/lib/db-pool.ts` `POOL_CEILING` is web 3, job 2, ops 2, worker 1.
- **These are ceilings, not usage.** Pools open connections on demand, so real use at today's traffic is far below the figures.

**Measure before promoting (G0, read-only):** check the server's live `active_connections` metric for the last hour, and promote only if it is well below 25:
```bash
az monitor metrics list --resource <postgres server resource id> --metric active_connections --interval PT1M --aggregation Maximum --offset 1h
```

So:
- Retire the previous revision as soon as the new one is verified.
- Never have three web revisions active.
- Run no manual operator job during the first cut-over window.
- Deploy the billing jobs (§5) only after the old image is retired.

`DATABASE_POOL_MAX` stays `'5'` in `app.json` because the code clamps web to 3; changing it would change the free-only env list. Lowering it is a cosmetic follow-up.
