# Mawica: Staging Stripe Sandbox Payment Readiness

**Date:** 3 December 2026.
**Deployed:** `ca-mawica-stg`, revision `--0000014`, image `mawica/web:4046d07c3281` (the PR #30 merge, built with `MAWICA_DEPLOY_ENV=staging`).
**Method:** read-only inspection.
- Azure: control plane plus Log Analytics.
- Stripe: CLI `GET` requests on the sandbox.

No secret value was read or printed, no Azure or Stripe setting was changed, and purchasing is closed.

---

## 1. Verified readiness

| # | Item | Result | Evidence |
|---|---|---|---|
| 1 | All database migrations applied | **PASS** | Migration job (today): "22 migrations found", 13 applied (`20261127100000_billing_foundations` … `20261208090000_billing_job_runs`). Repository has 22. No `42P01` error since 23:38 UTC. |
| 2 | Staging purchase guard implemented **and deployed** | **Code deployed; not active** | The image contains `staging-sandbox.ts`, but the **runtime** environment does not set `MAWICA_DEPLOY_ENV`. The deploy workflow only swaps the image, so the `app.json` changes were never applied. |
| 3 | `MAWICA_DEPLOY_ENV` configured | **FAIL** (safe) | Absent from the app's env. Purchasing is still closed, because `NODE_ENV=production` refuses the local path, and the staging path needs `staging`. Fixed by the first `app.sh web` deploy (§2 step 9). |
| 4 | Isolated database | **PASS** | `psql-mawica-stg-urw2b` (PostgreSQL 17) in `rg-mawica-staging-aue`, public network access **Disabled**, private DNS zone. App connects as `mawica_app` (`database-app-url`); grants re-checked today (`CHECKS_OK`). |
| 5 | Stripe credentials on `acct_…dpf9` | **NOT CONFIGURED** | No `stripe-secret-key`, `stripe-webhook-secret` or `staging-purchase-allowlist` in Key Vault, and no `STRIPE_*` env on the app. Key S does not exist yet. |
| 6 | No live Stripe credentials | **PASS** | No Stripe credential of any kind is configured. The code also refuses anything other than `rk_test_` keys of `…dpf9`. |
| 7 | Staging webhook endpoint and signing secret | **NOT CONFIGURED** | The sandbox has **0** webhook endpoints. |
| 8 | Three approved prices | **PASS** | Exactly 3 active prices, all `livemode=false`, matching the code's fingerprints:<br>• `mawica_premium_card_aud_v1`: 299 AUD one-off<br>• `mawica_plus_month_aud_v1`: 1000 AUD / month<br>• `mawica_plus_year_aud_v1`: 6000 AUD / year<br>Only 2 products (`mawica_premium_pass`, `mawica_plus`): no Corporate, Unlimited or Event. |
| 9 | Customer portal configuration | **NOT CONFIGURED** | The sandbox has **0** portal configurations. Without one, the Portal route answers "not available". |
| 10 | Payment access restricted to approved test users | **Code ready; not configured** | Allowlist secret missing. Ingress is **public** (0 IP rules). `web_params.py` refuses to open payments without both the purchase allowlist and the ingress allowlist. |
| 11 | `RATE_LIMIT_SALT` / `WELCOME_PEPPER` exposure | **Staging: not affected. Local: salt rotation outstanding** | The exposed values were the **local** `.env.local` values (2 December). Staging's `rate-limit-salt` and `welcome-pepper` were generated on 18 November by `infra/staging/deploy.sh` with `openssl rand`, independently of `.env.local`. A value-hash comparison (checklist F.2) is optional proof. Your account has Owner on the vault but no *Key Vault Secrets User* data role, so the check needs a temporary role grant. Local F.1 (rotate the local salt) has not been run (`.env.local` unchanged since 2 Dec 14:33). It is local-only and not a staging blocker. The pepper must not be rotated. |
| 12 | Scheduled reconciliation | **NOT DEPLOYED** | Only `caj-mawica-stg-migrate` and `-dbroles` exist. The jobs image for `4046d07c3281` is in ACR, and `Microsoft.Insights` is registered. There is no manual alternative on staging yet, because the database is private and the reconcile commands run only inside the VNet. Creating the jobs (`app.sh jobs`) also gives a manual run: `az containerapp job start`. |

**Also confirmed:**
- **Sign-in email:** Resend with `MAWICA_EMAIL_ALLOWLIST_REQUIRED=1`; greeting delivery is off.
- **Stripe CLI:** logged in to "Mawica sandbox", `acct_…dpf9`.
- **Webhook API version:** the code pins `2026-11-18.endive`. Webhook handlers re-fetch objects at that version, so the endpoint's version is not critical, but it should match.

## 2. Shortest activation sequence

Purchasing opens only at step 13, after the safety checks in step 10 pass.

### Stripe Dashboard (owner; sandbox `…dpf9` selected in the account switcher)

| Step | Action |
|---|---|
| 1 | **Key A:** confirm it is expired; expire it now if not (checklist A.1). |
| 2 | **Key S:** create restricted key `mawica-sandbox-runtime-staging (Key S)` with the checklist §B.2 matrix and **no Test clocks**:<br>• **Write:** Customers, Checkout Sessions, Subscriptions, Subscription schedules, Customer portal.<br>• **Read:** Charges and Refunds (one combined permission in the Dashboard), Products, Prices, Invoices, Payment Intents, Disputes, Events.<br>• No Refunds Write: staging only reads refunds; Mawica-issued refunds are local (owner decision 3 December 2026).<br>• Everything else **None**, including Webhook endpoints. |
| 3 | **Customer portal** (checklist C, decision D-2):<br>• payment-method update **On**;<br>• invoice history **On**;<br>• customer information updates **Off**;<br>• cancellation **Off**;<br>• plan switching **Off**;<br>• pause **Off**;<br>• privacy and terms links to `https://staging.mawica.com/privacy` and `/terms`;<br>• no-code login link **Off**. |
| 4 | **Settings check** (checklist D):<br>• Cards on;<br>• Adaptive Pricing off;<br>• customer emails off;<br>• note the Smart Retries schedule and final action. |
| 5 | **Webhook endpoint:**<br>• URL: `https://staging.mawica.com/api/stripe/webhook`<br>• API version: `2026-11-18.endive`<br>• Events: exactly the 15 events in checklist §S.2. |

### Terminal (owner, hidden input)

| Step | Action |
|---|---|
| 6 | **Key S preflight (mandatory, read-only):** `read -rs "MAWICA_KEY_S?Key S (input hidden): "; echo; MAWICA_KEY_S="$MAWICA_KEY_S" npx tsx --conditions=react-server scripts/stripe-key-preflight.mts --staging-key; unset MAWICA_KEY_S`. Pass means: `rk_test_` key on `…dpf9`, the read matrix equals Key S's (Test Clocks may show "allowed (approved read exception…)", owner-approved 3 December 2026; write verified denied), and the shared-Event check passes. This is the one mandatory local API check: the write permissions cannot be probed without writing, so they rest on step 2. |
| 7 | **Portal id:** read-only `stripe get /v1/billing_portal/configurations` (checklist G.3). I can run it and give you the `bpc_…` id. |
| 8 | **Secrets:** `infra/staging/app.sh stripe-secrets` asks, with hidden prompts, for:<br>• Key S;<br>• the endpoint's `whsec_…`;<br>• the purchase allowlist: your test inboxes, which must also be on the email allowlist and email-verified on staging. |
| 9 | **Grants and the closed deploy:**<br>• `infra/staging/app.sh identities` grants the app identity the 3 new secrets and creates `id-mawica-stg-jobs`;<br>• `STRIPE_SANDBOX=yes STAGING_SANDBOX_PAYMENTS=0 infra/staging/app.sh what-if 4046d07c3281` previews it;<br>• `STRIPE_SANDBOX=yes STAGING_SANDBOX_PAYMENTS=0 infra/staging/app.sh web 4046d07c3281` deploys it.<br>This sets `MAWICA_DEPLOY_ENV=staging` and wires the secrets, with **purchasing still closed**. |
| 10 | **Safety checks (purchasing closed):**<br>• Dashboard "Send test event": endpoint log shows 200;<br>• a forged `curl` gets 400;<br>• billing routes return 404;<br>• the app log shows no `staging_sandbox_verification` failure. |
| 11 | **Scheduled jobs:**<br>• `infra/staging/app.sh jobs-what-if 4046d07c3281`, then `jobs 4046d07c3281`;<br>• deletion cadence decided: every 15 minutes (all three jobs about AUD 5 a month typical, AUD 8 pessimistic);<br>• you confirm the alert address and the cost before anything is created;<br>• check the first reconcile run. |
| 12 | **Ingress allowlist files:**<br>• `people.txt`: `owner <your-ip>/32`, plus any tester;<br>• the Stripe webhook IPs, copied from docs.stripe.com/ips.<br>Note: the whole staging site is unreachable from other addresses while restricted. |
| 13 | **Open the window:**<br>• `INGRESS_RULES="$(python3 -I infra/staging/ingress_rules.py people.txt stripe-ips.txt)" STAGING_SANDBOX_PAYMENTS=1 STAGING_GATES=checkout,premiumPurchases,subscriptions STRIPE_PORTAL_CONFIGURATION_ID=bpc_… infra/staging/app.sh web 4046d07c3281`;<br>• set the GitHub variable `STAGING_IP_RESTRICTED=1`. |
| 14 | **Close the window:** `STAGING_SANDBOX_PAYMENTS=0 STAGING_GATES=none infra/staging/app.sh web 4046d07c3281`. |

Each Azure step (8, 9, 11, 13, 14) is an Azure change. Run it yourself, or approve it and I run the non-interactive ones. Step 8 is interactive and yours only.

## 3. Payment testing sequence

**Approved 3 December 2026: staging first.** The authoritative per-scenario list is `MAWICA-CONSOLIDATED-SANDBOX-TEST-PLAN.md` §3.1.

**Correction.** The plan has **55** scenarios plus the CLK-00 dry run:
- on staging: **36**, not 34 as first reported, because SUB-09b and SUB-10b were missed in the first count and both can run on staging;
- in the local window: **18**;
- automated only: **1**, SEC-03.

**Isolation** between local and staging webhook processing on the shared sandbox is documented in test plan §3.2. It is checked in code and needs no change.

**Staging order:**
1. PP-01 (AUD 2.99 pass);
2. PP-02, PP-03;
3. PP-04 to PP-08;
4. SUB-01 (AUD 10 monthly), SUB-03, SUB-14;
5. SUB-02 (AUD 60 annual);
6. POR-01 to POR-05;
7. SUB-09, SUB-09b, SUB-10 (scheduling only), SUB-10b;
8. SUB-11, SUB-12;
9. PP-09 to PP-11, DSP-01, SEC-01, SEC-02, SEC-05, SEC-06, SEC-08, SEC-10, FIN-01;
10. PP-13 and SEC-11 last.

Wallet and entitlement checks follow every step.

**Local window (later):**
- CLK-00;
- SUB-04 to SUB-08, SUB-13 and SUB-10's renewal effect;
- RF-01 to RF-08;
- PP-12;
- SEC-04, SEC-07, SEC-09.


**STOP conditions** are those of the test plan §5. In particular, any live-mode object, any object outside `…dpf9`, or any billing 500 closes the window (step 14).

## 4. First action

Do **Stripe Dashboard step 1**:
1. Confirm the account switcher shows **Mawica sandbox**.
2. Go to **Developers → API keys → Restricted keys**.
3. Report whether **Key A** is expired. If it is not, expire it with **Now**.
4. Do not touch the E1 key or Key B.
