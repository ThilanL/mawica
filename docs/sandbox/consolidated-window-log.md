# Consolidated sandbox window log

Text-only evidence for `MAWICA-CONSOLIDATED-SANDBOX-TEST-PLAN.md`: no screenshots, no secrets, ids as suffixes only.

## 0. Pre-window Stripe Dashboard configuration (sandbox `…dpf9`)

Confirmed by the owner on 3 December 2026. Readiness report §2, steps 1–4.

| Step | Item | Recorded value |
|---|---|---|
| 1 | Key A (E2A provisioning key) | Removed; no longer usable |
| 2 | Key S `mawica-sandbox-runtime-staging (Key S)` | Created with the approved matrix:<br>• **Write:** Customers, Checkout Sessions, Subscriptions, Subscription schedules, Customer portal<br>• **Read:** Charges and Refunds (combined), Products, Prices, Invoices, Payment Intents, Disputes, Events<br>• **None:** everything else, including Test clocks and Webhook endpoints<br>Preflight `--staging-key`: first run STOP on Test Clocks (see §0.2); re-run after the approved exception **PASSED** (owner, 3 December 2026). |
| 3 | Customer portal | Saved per checklist C:<br>• payment-method update and invoice history **on**;<br>• customer information, cancellation, plan switching and pause **off**;<br>• staging privacy and terms links;<br>• no default redirect;<br>• no-code login link **off**. |
| 4 (D.1) | Payment methods | Cards enabled; other methods unchanged |
| 4 (D.2) | Adaptive Pricing | **Off** (switched off by the owner) |
| 4 (D.3) | Customer subscription emails | All five options off. Successful-payment and refund receipts not separately verified (sandbox sends no automatic receipts). |
| 4 (D.4) | Smart Retries | **On**, 8 retries within 2 weeks |
| 4 (D.4) | After the first failed renewal | Subscription left overdue (`past_due`) |
| 4 (D.4) | All retries fail: subscription | **Cancel the subscription** |
| 4 (D.4) | All retries fail: invoice | **Leave overdue** |

**Decision (3 December 2026):** the D.4 settings are kept unchanged for both windows. Mawica's mapping:

| Stripe event or status | Mawica result |
|---|---|
| `invoice.payment_failed` | GRACE (72 h from the first failure, never extended) |
| — (Mawica's own clock) | SUSPENDED after the 72 h deadline |
| `invoice.paid` | ACTIVE again for the current paid period |
| `customer.subscription.deleted` | ENDED (`BILLING_ENDED`) |
| a later payment of the overdue invoice | `PAYMENT_AFTER_SUBSCRIPTION_END` for refund review, no benefits |

**Optional observation (local window, after SUB-07):** advance the clock about 15 days past the first failure. Record that Stripe shows `canceled` and Mawica shows ENDED. Not a scored scenario.

**Purchasing:** closed. No gate open, no live payments.

## 0.1 Staging webhook endpoint and portal (Dashboard step 5, readiness step 7)

**Owner confirmation, 3 December 2026:**
- destination `mawica-staging-sandbox`;
- URL `https://staging.mawica.com/api/stripe/webhook`;
- API version `2026-11-18.endive`;
- payload style Snapshot;
- 15 events, status Active;
- signing secret not revealed.

**Read-only verification** (Stripe CLI `GET`, same day):

| Check | Result |
|---|---|
| Webhook endpoints in the sandbox | 1, id suffix `…W0i1JF` |
| Its URL, API version, status | `https://staging.mawica.com/api/stripe/webhook`, `2026-11-18.endive`, `enabled`, `livemode=false` |
| Its events | exactly the 15 of checklist §S.2 (set comparison: no missing, no extra) |
| Portal configurations | 1, id suffix `…grYeHp`, `is_default=true`, `active=true`, `livemode=false` |
| Portal features | payment-method update **on**; invoice history **on**; customer update **off**; cancel **off**; plan switching **off**; pause **off** |
| Portal login page (no-code link) | **off** |
| Portal default return URL | none (Mawica sends `return_url` per session) |
| Portal privacy / terms links | **not set** on the configuration (`null`). Links only; not a blocker. Optional fix in the Dashboard portal page. |

**Purchasing:** closed.

## 0.2 Key S test-clock read discrepancy (3 December 2026)

**Preflight `--staging-key`, first run:**
- **STOP**, on one line only: `Test Clocks: allowed (approved matrix says denied)`.
- Everything else passed: the sandbox account, the key class, all required reads, Webhook Endpoints denied, and the shared-object check.

**Dashboard (owner):** Key S → Test clocks = **None** (listed under Core). Unchanged.

**Key sourcing (code review):**
- `--staging-key` reads only `MAWICA_KEY_S` from the hidden prompt.
- `.env.local` has no such variable.
- Every probe uses a client built from that key.
- The Stripe CLI is used only for the CLI account check and the newest-Event check.
- So there is no fallback to another key.

**Stripe documentation:**
- Test Clocks is its own permission: `billing_clock_read` / `billing_clock_write`, listed under Billing.
- No implicit grant through another permission is documented.

**Read diagnostic** (`tmp/key-s-testclock-diagnostic.mts`; GET only; Key S fingerprint `sha256:cc1f3f15`):

| Request | HTTP | Expected under the matrix |
|---|---|---|
| `GET /v1/test_helpers/test_clocks` | **200**, 0 objects | 403 |
| `GET /v1/test_helpers/test_clocks/<non-existent id>` | **404** | 403 |
| `GET /v1/webhook_endpoints` (control) | 403 | 403 |
| `GET /v1/customers` (control) | 200 | 200 |
| `GET /v1/subscriptions` (control) | 200 | 200 |

**Write diagnostic:** the owner approved one POST (`tmp/key-s-testclock-write-probe.mts`, fingerprint `cc1f3f15`, account `…dpf9` confirmed).

| Request | HTTP | Request id | Result |
|---|---|---|---|
| `POST /v1/test_helpers/test_clocks/<non-existent id>/advance` | **403** | `req_dULe93X7LjzqTD` | Stripe states the `billing_clock_write` permission is missing |

- Before and after: zero test clocks.
- Nothing was created or changed.

**Conclusion:** the sandbox answers test-clock **reads** for Key S despite the Dashboard setting of None. The cause is undocumented Stripe behaviour. Test-clock **write** is conclusively **denied**.

**Owner decision (3 December 2026):** a read-only Test Clocks exception for Key S, in the staging sandbox only.
- The approved matrix is unchanged: Test Clocks read stays "denied" for Key S, and there is no Test clocks write.
- The preflight tolerates the read only, through `TOLERATED_READ`, and still stops on every other mismatch.
- Regression tests: `tests/stripe-e2-preflight.test.ts`, "Key S test-clock read exception".
- Staging guards unchanged:
  - no application code calls a test-clock endpoint (now also a test);
  - `STRIPE_TEST_CLOCK_ID` closes the staging purchase path and is refused outside the local window.

## 0.3 Staging closed deployment (readiness steps 8–10, 3 December 2026)

**Step 8 (owner):**
- Ran `infra/staging/app.sh stripe-secrets` with hidden prompts.
- Output: `Succeeded`, "stored".
- Key Vault inventory (names only, control plane) now includes `stripe-secret-key`, `stripe-webhook-secret` and `staging-purchase-allowlist`. No value was read.

**Step 9 (owner-approved):**
- `what-if 4046d07c3281` with `STRIPE_SANDBOX=yes`, `STAGING_SANDBOX_PAYMENTS=0`, `STAGING_GATES=none`. Result:
  - **Create:** `id-mawica-stg-jobs`, its ACR pull, and secret-scoped grants (the three Stripe secrets, `database-app-url` and `rate-limit-salt` for jobs);
  - **Modify:** the web app and existing role assignments;
  - no delete, nothing in the database or production.
- `identities`: Succeeded.
- `web 4046d07c3281`: Succeeded, revision `ca-mawica-stg--0000015`.
  - Same image digest `sha256:3243528f05e8…`. No application change since the image: `git diff 4046d07c3281..HEAD -- src prisma Dockerfile package*.json` is empty.
  - health 200, home 200, unknown card 404.

**Running configuration** (names and switch values only):
- `NODE_ENV=production`, `MAWICA_DEPLOY_ENV=staging`;
- `MAWICA_STAGING_SANDBOX_PAYMENTS=0`, `MAWICA_STAGING_GATES=` (empty);
- `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `MAWICA_STAGING_PURCHASE_ALLOWLIST` and `EMAIL_RECIPIENT_ALLOWLIST` are all Key Vault secret references;
- no `MAWICA_ENV`, no `STRIPE_TEST_CLOCK_ID`, no portal id yet;
- ingress public (0 IP rules).

**Step 10 safety checks, purchasing closed:**

| Check | Result |
|---|---|
| 8 billing routes, unauthenticated (`/account/membership`, checkout ×2, orders, portal, subscription, change, keep) | all **404** |
| Webhook with a random `v1` signature | **400**, logged `invalid_signature` |
| Webhook without a signature | **400**, logged `missing_signature` |
| Webhook with a 2020 timestamp | **400**, logged `invalid_signature` |
| `GET` on the webhook route | 405 |
| Genuine signed delivery | **PASS** (owner-approved, see below). |

**Purchasing:** closed.

**Key S preflight re-run (owner, 3 December 2026):** passed. Last line:

`summary: Key S is on the authoritative sandbox with the approved read permissions. Read-only: nothing was created or changed.`

**Genuine signed webhook delivery (owner-approved, 3 December 2026):**

What was done:
- Created one throwaway Checkout Session (`cs_test_…`) with the Stripe CLI:
  - `mode=payment`, the existing AUD 2.99 Premium Pass price, card only;
  - no customer, metadata `purpose=staging-webhook-signature-check`.
- Expired it immediately: `status=expired`, `payment_status=unpaid`, `livemode=false`, amount 299 AUD.
- No product, price or customer was created.
- A first create attempt was refused with 400: `payment_method_types` has been removed at `2026-09-30.endive`, request `req_QTrLWxBQyPodpc`. Nothing was created by it. Mawica's code already uses `allowed_payment_method_types`.

Results:

| Check | Result |
|---|---|
| Stripe event | `checkout.session.expired` `…2WtZJp`, `livemode=false`, `pending_webhooks=0` (delivered and acknowledged with 2xx) |
| Staging, 03:34:37 UTC | `event handled`, status `IGNORED`, outcome `NOT_MAWICA_ORDER`, attempts 1, 780 ms. The signature was verified (unsigned or forged requests are refused before this point). |
| Staging, 03:34:50 UTC | the same event delivered again → `duplicate event`, `IGNORED`/`DUPLICATE` (idempotent) |
| Orders, entitlements, credits | none. `NOT_MAWICA_ORDER` returns before any order, wallet or entitlement code and before any Stripe call (`webhook/handlers.ts`, `checkoutSession`). Only the webhook-event claim row is written. |

**Purchasing:** closed.

## 0.4 Scheduled billing jobs (readiness step 11): PASSED, 3 December 2026

**Deployment (owner):**
- Ran `jobs-what-if` then `jobs` for `4046d07c3281`, entering the alert address at a prompt (not recorded here).
- Cost approved: about AUD 5/month typical, AUD 8 pessimistic.

**Configuration (read-only check):**

| Job | Schedule | Timeout / retries | Command |
|---|---|---|---|
| `caj-mawica-stg-billing-reconcile` | `*/15 * * * *` | 600 s / 1 | `billing-reconcile.mts --scheduled` |
| `caj-mawica-stg-deletion-resume` | `*/15 * * * *` | 240 s / 1 | `billing-job.mts deletion-resume` |
| `caj-mawica-stg-finance-report` | `0 16 * * *` | 900 s / 1 | `billing-job.mts finance-report` |

- **Image:** `mawica/jobs@sha256:890e81cc2559…` (tag `4046d07c3281`).
- **Identity:** `id-mawica-stg-jobs`, with exactly 4 role assignments:
  - AcrPull on the registry;
  - Key Vault Secrets User on exactly `database-app-url`, `rate-limit-salt` and `stripe-secret-key`.
  - No webhook secret and no auth secrets.
- **Job environment:**
  - `MAWICA_DEPLOY_ENV=staging`, `NODE_ENV=production`;
  - `EMAIL_PROVIDER=none`, `EMAIL_DELIVERY_ENABLED=0`, `MAWICA_DISABLE_EXTERNAL_EMAIL=1`;
  - the Stripe key and salt are Key Vault references.
- **Alerts:**
  - `alert-mawica-stg-billing-job-failed` and `alert-mawica-stg-billing-reconcile-missed`;
  - enabled, severity 2, evaluated every 15 min;
  - action group `ag-mawica-stg-jobs` (enabled, 1 email receiver).

**First executions** (manual start, 04:26 UTC): all **Succeeded**.

| Job | Sandbox verification | Result |
|---|---|---|
| reconcile | `staging_sandbox_verification ok:true` | `SUCCEEDED` in 6.1 s; checkout orders, subscriptions and refunds each 0 checked, 0 errors; lifecycle advanced 0; `problems: {}` |
| deletion-resume | `ok:true` | `SUCCEEDED` in 1.9 s; resumed 0 |
| finance-report | `ok:true` | `SUCCEEDED` in 1.8 s; checked 0; findings `{}` |

`staging_sandbox_verification ok:true` means each job confirmed Key S on `…dpf9` and the three approved price fingerprints before it started.

## 0.5 Access restriction and payment window opened (readiness steps 12–13), 3 December 2026

**Ingress allowlist** (`ingress_rules.py`; input files kept outside the repository):
- 16 Allow rules, all `/32`:
  - `owner`: the owner's address, deliberately not recorded here;
  - `stripe-webhook-1` … `-15`: Stripe's published webhook source IPs (docs.stripe.com/ips, "Webhook notifications").
- Container Apps denies every other source.

**Window deploy:**
- **Preview first** (`what-if`): only Modify on the web app and existing role assignments; no create or delete.
- **Then** `web 4046d07c3281` with `STRIPE_SANDBOX=yes`, `STAGING_SANDBOX_PAYMENTS=1`, `STAGING_GATES=checkout,premiumPurchases,subscriptions`, `STRIPE_PORTAL_CONFIGURATION_ID=…grYeHp` and the 16 rules.
  - Result: Succeeded, revision `ca-mawica-stg--0000016`, 04:30 UTC.
- **GitHub variable:** `STAGING_IP_RESTRICTED=1` on `ThilanL/mawica` (04:30:38 UTC).

**Verification:**

| Check | Result |
|---|---|
| Runtime sandbox verification (Key S on `…dpf9`, 3 approved price fingerprints) | `staging_sandbox_verification ok:true` (04:30:52) |
| From the owner address: home, health | 200, 200 |
| From the owner address, signed out: `/account/membership` | 404 (allowlisted, verified sign-in required) |
| From the owner address, signed out: `POST /api/billing/checkout/premium-pass` | 403 (refused) |
| Forged webhook | 400 |
| From a non-allowlisted source (one-off fetch from Azure's outbound address via a manual execution of `caj-mawica-stg-finance-report` with an overridden command; job template unchanged) | **403** |
| Genuine signed delivery through the restriction (2nd throwaway session, created and immediately expired, `livemode=false`) | `event handled`, `IGNORED`/`NOT_MAWICA_ORDER`, 783 ms; redelivery `DUPLICATE` |

**Live payments:** off in code. **Production:** untouched.

**Window status:** OPEN for the allowlisted test inboxes only. Close with readiness report step 14.

## 0.6 Sandbox payment mode deployed (3 December 2026)

**Release:**
- PR ThilanL/mawica#31: CI passed, merged as `5304971adff4`.
- Images built from `main` by the staging workflow, build-only (run 47041830392). No migrations changed.

**Web app:** `app.sh web 5304971adff4` with the window settings kept.
- 16 IP rules; payments `1`; gates `checkout,premiumPurchases,subscriptions`.
- The portal id was carried forward from the live app (`…grYeHp`).
- Revision `ca-mawica-stg--0000017`, image `sha256:0e19485dbb52…`.
- health 200, home 200, unknown card 404.

**Jobs:** the three scheduled jobs were pointed at `mawica/jobs@sha256:76abe20b65b5…`, the same command as the workflow's `update_jobs`.

**Re-verification:**

| Check | Result |
|---|---|
| `staging_sandbox_verification` | `ok:true` (05:27:01, 05:27:23) |
| Signed out: membership | 404 |
| Signed out: both checkout routes | 403 |
| Forged webhook | 400 |
| Signed-out wallet page contains the sandbox banner | no |
| Non-allowlisted source (one-off Azure fetch) | **403** (05:28:10) |
| Genuine signed delivery (throwaway session, created and expired, unpaid) | `event handled`, `IGNORED`/`NOT_MAWICA_ORDER` (05:27:47) |

**Open item before PP-01:** the owner's signed-in inbox is not accepted by the purchase allowlist, so no buy button and no banner are shown. Either sign in with a step 8 inbox, or rotate the allowlist with `ROTATE_STRIPE=yes app.sh stripe-secrets`.

**Resolved (3 December 2026):**
- The allowlist was replaced with `app.sh purchase-allowlist`.
- A revision restart kept serving the cached old value. The command now re-applies the Key Vault reference and starts a new revision (`--allow1`).
- Builds before PR ThilanL/mawica#32 and ThilanL/mawica#33 prerendered `/account/membership`, the purchase return pages and `GET /api/billing/subscription` as cached 404s. The fix: `connection()` before the gate. Deployed as revision `--0000019` (16 IP rules, switch and gates unchanged).

## 0.7 First staging sandbox payments (3 December 2026, owner's allowlisted account)

Evidence is Stripe (sandbox, `livemode:false`), the staging webhook log, the scheduled reconciliation, and the owner's signed-in pages. Status words and amounts only.

### PP-01 General pass purchase: PASSED (Stripe, webhook, reconciliation)

| Check | Result |
|---|---|
| Checkout Session (created 06:48 UTC) | `complete` / `paid`, 299 AUD |
| Charge | `succeeded`, 299 AUD, not refunded |
| Webhook | `checkout.session.completed` → `PROCESSED`, outcome `PAID`, 1 attempt |
| Expired earlier sessions (same day, unpaid) | `checkout.session.expired` → `EXPIRED`; a redelivery → `DUPLICATE` |

Not yet recorded: the pass count on the signed-in wallet or `/api/wallet`. Staging access was lost when the owner's public IP changed; see the note at the end of this section.

### SUB-01 Monthly at AUD 10: PASSED (Stripe, webhook, owner's page)

| Check | Result |
|---|---|
| Checkout Session (06:40 UTC) | `complete` / `paid`, 1000 AUD, mode subscription |
| First invoice | `subscription_create`, `paid`, 1000 AUD, period 3 Dec 2026 → 3 Jan 2027 |
| Charge | `succeeded`, 1000 AUD; balance transaction `pending` (available 9 Dec), fee 65, net 935 |
| Webhooks | `customer.subscription.created` → `SYNCED`; `invoice.paid` → `NO_CHANGE`; `checkout.session.completed` → `NO_CHANGE`. All `PROCESSED` on 1 attempt, `pending_webhooks` 0 |
| Owner's membership page | "Plus (monthly)", renews 3 January 2027, sandbox banner, payment method and invoices, Switch to annual, Move to Free |
| Subscriptions on the customer | exactly 1 |

### SUB-09 Monthly → annual upgrade: PASSED (Stripe, webhook, owner's page)

| Check | Result |
|---|---|
| Proration invoice (06:51 UTC) | `subscription_update`, `paid`, total 5000 AUD |
| Invoice lines | −1000 "Unused time on Mawica Plus" (to 3 Jan 2027); +6000 "Remaining time" (to 3 Dec 2027) |
| Proration check | 6000 − 1000 = 5000: 9 minutes into a month credits the full 1000 after rounding, as the plan expects |
| Charge | `succeeded`, 5000 AUD ("Subscription update") |
| Subscription | `active`, annual price 6000/year; billing anchor kept (06:42:08 UTC); `cancel_at_period_end` false; still 1 subscription |
| Webhooks | `customer.subscription.updated` → `SYNCED`; `invoice.paid` → `NO_CHANGE`. `PROCESSED` on 1 attempt |
| Owner's membership page | "Plus (annual)", renews 3 December 2027, "Switch to monthly ($10/month, from your renewal)", Move to Free |

### V-8 reconciliation (scheduled runs, staging equivalent)

Every 15-minute run from 08:00 to 09:15 UTC: `SUCCEEDED`. The 09:15 run: subscriptions checked 1 → `NO_CHANGE`, checkout orders 0, refunds 0, lifecycle advanced 0, `problems: {}`. `staging_sandbox_verification ok:true` on every run.

### Still to record

These need staging access again, which the owner's new public IP currently blocks:
- the signed-in `/api/wallet` and wallet page: plan in force `plus`, 50 TOTAL including 5 PREMIUM for the period, the purchased pass and the welcome credit kept, no double grant after the upgrade (SUB-01 and SUB-09 entitlement rows, PP-01 "exactly one pass");
- SUB-09 `SubscriptionChange` `APPLIED`, read from the membership page state.
