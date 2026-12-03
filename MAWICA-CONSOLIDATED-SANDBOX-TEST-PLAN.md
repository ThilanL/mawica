# Mawica: Consolidated Stripe Sandbox Test Plan (T2)

**Status:** ready to run once the owner actions are done; tooling P-0–P-6 implemented (3 December 2026). No scenario has been run. No real Stripe payment has been made. All purchasing gates are `false` in the committed code.
**Baseline:** `feature/stripe-e2-sandbox-integration` at `a22fc4a`. 1046/1046 tests passed ×3 (fake Stripe only).
**Scope:** Free, Premium Pass (AUD 2.99), Plus monthly (AUD 10.00), Plus annual (AUD 60.00). Corporate, Unlimited, Event and promo codes are out of scope and must stay unofferable throughout.
**Count:** **55 scenarios**, plus the CLK-00 test-clock dry run, which makes no payment.
- PP 13;
- SUB 16, including SUB-09b and SUB-10b;
- POR 5;
- RF 8;
- DSP 1;
- FIN 1;
- SEC 11.

**Where (owner decision, 3 December 2026, staging-first):**
- **Staging, first:** the 36 scenarios marked S in §3.1 run on `staging.mawica.com`.
- **Local:** the 18 marked L run in one consolidated local window: test clocks, failed renewals, grace, suspension, recovery, Mawica-issued refunds, account closure, and anything the staging guard refuses.
- **Automated only:** SEC-03.
- **No relaxation:** the staging guard is never relaxed to make a scenario possible there.
**Evidence:** text only, no screenshots. Every scenario records the command outputs named in its "Verify" line in the window log `docs/sandbox/consolidated-window-log.md` (created at the window; ids may be shown as suffixes; no secrets).

Earlier plan: `STRIPE-E2B-B5-SANDBOX-TEST-PLAN.md` (S1–S13) is folded into the Premium Pass group below. Its scenario details (exact clicks) still apply.

---

## 1. Preconditions (all must be true before the first payment)

### 1.1 Owner actions done
- `MAWICA-BILLING-OWNER-ACTION-CHECKLIST.md` blocks A to H are complete.
- The preflight (G.5) passes with exit 0.
- Decisions D-1 to D-4 are recorded.

### 1.2 Prepared changes (owner-approved 3 December 2026; implemented and validated before the window, see the master plan §7)

| # | Where it is now |
|---|---|
| P-0 | `MAWICA-SANDBOX-GATE-FLIP.patch` (untracked, repository root). Expected "gates off" failures with it applied are listed in §1.4. |
| P-1 | `scripts/stripe-sandbox.mts` (Key C and Key S matrices), `scripts/stripe-key-preflight.mts` (`--runtime` checks Key C; `--as "Key B"` for rollback; `--staging-key` for Key S) |
| P-2 | `scripts/e2b-b5-status.mts` now also reports subscription checkouts, subscriptions, plan changes, all payments, refunds and disputes. The env script keeps its name (`scripts/e2b-b5-env.sh`); both use `scripts/sandbox-db.mts`. |
| P-3 | `sandboxTestClockId` in `src/modules/billing/purchase-gate.ts`, used by the gateway's customer creation. Fails closed outside the local sandbox. |
| P-4 | `npm run billing:reconcile -- --local --now <ISO with zone>` (sandbox database only) |
| P-5 | `scripts/sandbox-refund.mts` (`list`, `pass`, `exceptional`, `approve`, `reject`, `submit`) |
| P-6 | `scripts/e2b-b5-webhook-replay.mts --mode livemode` |

Original descriptions:

| # | Change | Needed for | Size |
|---|---|---|---|
| P-0 | New gate-flip patch `MAWICA-SANDBOX-GATE-FLIP.patch` (untracked): `checkout`, `premiumPurchases`, `subscriptions` → `true`, each marked TEMPORARY. `livePayments` and the rest stay `false`. Re-measure the expected "gates off" test failures with the patch applied (in a separate worktree). | every purchase scenario | small |
| P-1 | Preflight matrix: add Key C (and Key S) with the checklist §B.2 matrix (`scripts/stripe-sandbox.mts`, `APPROVED_READ_ACCESS`, `APPROVED_WRITE`). Add a read probe for the portal configuration. | G.5 | small |
| P-2 | Generalise `scripts/e2b-b5-env.sh` and `scripts/e2b-b5-status.mts` into `sandbox-env.sh` / `sandbox-status.mts`. Add subscription, plan change, checkout, payment, refund, dispute and finance-matter sections. Read-only; same database refusal. | verification | medium |
| P-3 | Sandbox-only test clock support. When `STRIPE_TEST_CLOCK_ID` is set **and** the runtime guard allows purchasing **and** `MAWICA_DEPLOY_ENV` is unset or `local`, `createCustomer` passes `test_clock`. It is refused in any other environment, with a unit test proving that. | renewal, failure and grace scenarios (D-3) | small |
| P-4 | `npm run billing:reconcile -- --local --now <ISO>`: the lifecycle clock and integrity checks at a supplied time. Allowed only on the sandbox database (name check) and never with Stripe steps. | grace → suspension and period-end scenarios | small |
| P-5 | `scripts/sandbox-refund.mts`: staff refund operations for the window (open a pass refund or an exceptional subscription refund, approve with a reason and evidence reference, submit to Stripe). Local-only, sandbox database only, FINANCE actor named `owner-sandbox`. There is no staff UI yet (E2E residual risk). | refund scenarios | small |
| P-6 | `scripts/e2b-b5-webhook-replay.mts --mode livemode`: re-signs a real sandbox event locally with `livemode: true`. It is sent only to the local endpoint. | SEC-04 | small |

### 1.3 Terminals

| Terminal | Command |
|---|---|
| 1, app | `source scripts/e2b-b5-env.sh && npm run dev` |
| 2, listener (all 15 handled events) | `stripe listen --events checkout.session.completed,checkout.session.async_payment_succeeded,checkout.session.async_payment_failed,checkout.session.expired,customer.subscription.created,customer.subscription.updated,customer.subscription.deleted,invoice.paid,invoice.payment_failed,charge.refunded,refund.created,refund.updated,charge.dispute.created,charge.dispute.updated,charge.dispute.closed --forward-to localhost:3000/api/stripe/webhook` |
| 3, verification | `source scripts/e2b-b5-env.sh` once, then the §3 queries and the status script |

### 1.4 Gate activation and closing
- **Open:** `git apply MAWICA-SANDBOX-GATE-FLIP.patch`. Confirm with `git diff src/modules/billing/flags.ts`: exactly three gates `true`, `livePayments: false`.
- **Close:** `git apply -R MAWICA-SANDBOX-GATE-FLIP.patch`. The diff must then be empty.
- Close at the end of the window, at any STOP (§5), and before scenario SEC-11.
- **Expected suite state while the patch is applied** (measured 3 December 2026 in a separate worktree on a fresh database): **24 tests fail by design**, every one asserting that the committed gates are off or that routes answer 404 while closed. Do not "fix" them.
  - Measured: 23 failed, 1023 passed of 1046.
  - The 24th is the new `sandbox-window-tooling` gate assertion, which was not in that worktree.

  | Test file | Failing |
  |---|---|
  | billing-config | 2 |
  | e2b-b1 | 1 |
  | e2b-b2 | 3 |
  | e2b-b3 (the D-3 test) | 1 |
  | e2b-b4 | 3 |
  | e2c-subscriptions | 1 |
  | e2d-subscription-management | 1 |
  | e2f-operations | 1 |
  | e3-membership | 2 |
  | membership-allowances | 1 |
  | phase3-reconciliation | 1 |
  | premium-passes | 1 |
  | refunds-account-deletion | 1 |
  | scheduled-delivery-protection | 1 |
  | stripe-e2-preflight | 1 |
  | subscription-lifecycle | 1 |
  | subscription-switching | 1 |
  | sandbox-window-tooling | 1 |
- The old `STRIPE-E2B-B5-GATE-FLIP.patch` is superseded (it lacks `subscriptions`). It is kept untouched as an untracked file.

### 1.5 Test cards

Stripe's published test numbers. Any future expiry, any CVC, any postcode.

| Purpose | Card |
|---|---|
| success | 4242 4242 4242 4242 |
| generic decline | 4000 0000 0000 0002 |
| insufficient funds | 4000 0000 0000 9995 |
| 3D Secure required | 4000 0025 0000 3155 |
| attaches, then fails on later charges (renewal failure) | 4000 0000 0000 0341 |
| refund fails after succeeding | 4000 0000 0000 5126 |
| dispute (fraudulent) | 4000 0000 0000 0259 |

---

## 2. Test clock approach (only with D-3 and P-3)

**Clocks.** One clock per lifecycle user, created in the Dashboard (**Billing → Subscriptions → Test clocks**). Each starts frozen at the current real time:

| Clock | User |
|---|---|
| `mawica-month` | `mawica-sbx-month` |
| `mawica-year` | `mawica-sbx-year` |
| `mawica-fail` | `mawica-sbx-fail` |

**Binding a user to a clock:**
1. Before the user's **first** Checkout, restart Terminal 1 with `STRIPE_TEST_CLOCK_ID=clock_… npm run dev` for that user only.
2. The first Checkout creates the wallet's Stripe customer on the clock.
3. Restart without the variable before the next user.

A customer cannot be moved to a clock later.

**Advancing.** Advance from the clock page ("Advance time"). Stripe then emits the renewal events in sequence; the listener forwards them.

**Mawica's clock is real time.** Stripe objects carry the clock's (future) times, and Mawica stores them as given. Two deadlines are evaluated by Mawica against its own clock: the grace deadline and "renewal unverified". Those use P-4 with `--now` set past the relevant date.

**CLK-00 dry run, done first (no payment).** Bind `mawica-sbx-month` to its clock, open Checkout, and stop at the payment page.
- Pass: the session's customer shows the clock in the Dashboard, and `SubscriptionCheckout` is `OPEN`.
- If the customer is not on the clock, STOP the clock scenarios. The rest of the window continues; renewal scenarios fall back to the automated coverage and are marked "not sandbox-verified".

**Known uncertainty, to be measured and not assumed:** whether Mawica's ordering and staleness checks (`lastStripeEventAt`) and the renewal adapter accept periods far ahead of real time. SUB-04 is the first scenario that shows it. Any `MISMATCH`, `STALE` or `DEFERRED` outcome on a clock event is a STOP for the clock scenarios, and is recorded as a finding.

---

## 3. Verification commands (read-only)

Run in Terminal 3 after `source scripts/e2b-b5-env.sh`.
- `sq` runs a read-only query against the sandbox database. The connection string is passed from the environment and never echoed.
- Replace `<email>` with the scenario's user.

```bash
sq() { /opt/homebrew/opt/postgresql@17/bin/psql -X -A -F ' | ' -v ON_ERROR_STOP=1 -d "${DATABASE_URL%%\?*}" -c "BEGIN READ ONLY; $1; ROLLBACK"; }; acct() { /opt/homebrew/opt/postgresql@17/bin/psql -X -At -d "${DATABASE_URL%%\?*}" -c "select a.id from \"CreditAccount\" a join \"user\" u on u.id=a.\"userId\" where u.email='$1'"; }
```

| # | What | Command |
|---|---|---|
| V-1 | Wallet, credits, passes, orders, payments, events, ledger, reconciliation (Premium Pass) | `npx tsx --conditions=react-server scripts/e2b-b5-status.mts --email <email>` |
| V-2 | Subscription | `sq "select \"planKey\",interval,\"catalogueCode\",\"stripeStatus\",\"entitlementState\",\"paidThrough\",\"cancelAtPeriodEnd\",\"graceEndsAt\",\"endedReason\",right(\"stripeSubscriptionId\",6) sub from \"BillingSubscription\" where \"accountId\"='$(acct <email>)' order by \"createdAt\""` |
| V-3 | Plan changes | `sq "select kind,status,\"toInterval\",\"effectiveMode\",\"settlementKind\",\"settlementAmountMinor\",\"providerSubmittedAt\" is not null submitted,\"failureReason\" from \"SubscriptionChange\" where \"accountId\"='$(acct <email>)' order by \"createdAt\""` |
| V-4 | Subscription checkouts | `sq "select status,\"statusReason\",\"catalogueCode\",\"amountTotal\",currency from \"SubscriptionCheckout\" where \"accountId\"='$(acct <email>)' order by \"createdAt\""` |
| V-5 | Payments, refunds, disputes | `sq "select amount,\"amountRefunded\",currency,disputed,\"stripeInvoiceId\" is not null inv from \"BillingPayment\" where \"accountId\"='$(acct <email>)'; select subject,status,\"amountMinor\",\"entitlementDecision\",\"failureReason\" from \"RefundRequest\" where \"accountId\"='$(acct <email>)'; select status,amount,\"closedAt\" from \"BillingDispute\" where \"accountId\"='$(acct <email>)'"` |
| V-6 | Plan in force and allowance | the wallet page text (`/account/wallet`), or `GET /api/wallet` in the signed-in browser tab (plan key and remaining credits). The status script's `credits now` line shows the raw grants. Note: `CreditAccount.planKey` is the stored base plan and stays `free` while a subscription is active, so it is **not** the plan in force. |
| V-7 | Stripe events (last 20) | `sq "select type,status,outcome,attempts,\"processedAt\" from \"StripeEvent\" order by \"receivedAt\" desc limit 20"` |
| V-8 | Whole-system reconciliation | `npm run billing:reconcile -- --local`: counts only; exit 0 means no integrity problem |
| V-9 | Stripe ↔ ledger finance report | `npm run billing:sweep -- finance-report` |
| V-10 | Stripe side | Dashboard: the customer (search `mawica_account_id` metadata), its subscription, invoices, payments, refunds and disputes. Record status words, not ids. |

**Baseline at the start, and after every group:** V-8 exit 0, and V-9 with no findings (except findings the scenario expects).

**On staging** the database is private, so V-1 to V-9 are replaced by the following. Verify every entitlement step on the page and `/api/wallet` before moving on.

| Local | Staging equivalent |
|---|---|
| V-1, V-2, V-4, V-6 (entitlements) | `/account/wallet`, `/account/membership` and `GET /api/wallet` in the signed-in tab: plan in force, credits, passes |
| V-7 (events) | the staging endpoint's delivery log in the Dashboard (status 200 per event) |
| V-8 (integrity) | a manual run of `caj-mawica-stg-billing-reconcile` (`az containerapp job start`), then `app.sh job-log`: integrity counts only |
| V-9 (finance report) | a manual run of `caj-mawica-stg-finance-report`, then `app.sh job-log` |
| V-10 (Stripe side) | unchanged |

### 3.1 Environment per scenario (55, plus CLK-00)

Legend:
- **S:** staging.
- **L:** local window.
- **A:** automated tests only.
- **S → L:** started on staging, completed locally.

**Why a scenario is local:** one of these, given in the table.
- **(c)** Test clocks: Key S has none, and `STRIPE_TEST_CLOCK_ID` closes the staging path.
- **(r)** Staff refund tool P-5 is local-only.
- **(d)** The deletion registry is off in deployed environments.
- **(o)** Local-only operator tooling (P-4, P-6, swapping in an invalid key).

| Group | S (staging) | L (local) | A |
|---|---|---|---|
| Premium Pass (13) | PP-01, PP-02, PP-03, PP-04, PP-05, PP-06, PP-07 (the session expires by itself after 31 min), PP-08, PP-09 (Dashboard or CLI resend to the staging endpoint), PP-10, PP-11 (disable the staging endpoint, buy, re-enable; the reconcile job settles it), PP-13 | PP-12 (d) | |
| Plus (16) | SUB-01, SUB-02, SUB-03, SUB-09, SUB-09b, SUB-10 (request and schedule only; S → L), SUB-10b, SUB-11, SUB-12, SUB-14 | SUB-04 (c), SUB-05 (c), SUB-06 (c), SUB-07 (c, o), SUB-08 (c), SUB-13 (c); SUB-10 taking effect at renewal (c) | |
| Portal (5) | POR-01, POR-02, POR-03, POR-04, POR-05 | | |
| Refunds, closure, disputes (10) | DSP-01, FIN-01 (both jobs, run manually) | RF-01 (r), RF-02 (r), RF-03 (r), RF-04 (r), RF-05 (r), RF-06 (r), RF-07 (d), RF-08 (d) | |
| Security and operations (11) | SEC-01, SEC-02, SEC-05 (its PP-09 part; S → L for SUB-04 and RF-03), SEC-06, SEC-08 (two manual reconcile runs), SEC-10, SEC-11 | SEC-04 (o), SEC-07 (o), SEC-09 (o) | SEC-03 |
| **Total 55** | **36** | **18** | **1** |

CLK-00 is local and opens the local window.

**Staging order (owner priority):**
1. PP-01;
2. PP-02, PP-03;
3. PP-04 to PP-08;
4. SUB-01, SUB-03, SUB-14;
5. SUB-02;
6. POR-01 to POR-05;
7. SUB-09, SUB-09b, SUB-10, SUB-10b;
8. SUB-11, SUB-12;
9. wallet and entitlement checks after every step;
10. PP-09 to PP-11, DSP-01, SEC-01, SEC-02, SEC-05, SEC-06, SEC-08, SEC-10, FIN-01;
11. PP-13 and SEC-11 last.

### 3.2 Local and staging sharing one sandbox: why they cannot interfere

Both environments use `acct_…dpf9`. Every event reaches both:
- the staging endpoint;
- the local `stripe listen`, which forwards the whole account.

Isolation comes from each database, not from Stripe. Checked in the code on 3 December 2026:

- **Webhooks act only on objects the receiving database created.**
  - Checkout events need a local `BillingOrder` or `SubscriptionCheckout` with that session id. Otherwise the outcome is `NOT_MAWICA_ORDER`, with no Stripe call.
  - Subscription and invoice events need a local `BillingSubscription` or `SubscriptionCheckout` for that subscription. Otherwise they are deferred, with no effect.
  - Refund and dispute events need a charge recorded locally (`isOurCharge`). Otherwise they are deferred.
  - Ownership checks need the customer in the local `BillingCustomer` table.

  The other environment's events are therefore recorded as `IGNORED` or `DEFERRED_PHASE2` and never change orders, subscriptions or entitlements. Expect such rows in V-7 and in the staging delivery log; they are not findings.
- **Idempotency keys cannot collide.** Every key is built from a database-generated random UUID (`BillingOrder`, `SubscriptionCheckout`, `SubscriptionChange`, `RefundRequest`, `CreditAccount`) or from a Stripe object id. Neither environment can receive the other's object from Stripe's idempotency cache.
- **No account-wide listing.**
  - The app lists only prices, by lookup key.
  - Reconcile, sweep and the finance report retrieve only ids recorded in their own database.
  - A Dashboard refund or dispute on the other environment's charge is invisible to this one.
- **Separate test customers.**
  - Staging uses the owner's allowlisted real test inboxes.
  - Local uses `mawica-sbx-*@example.test`.
  - Stripe customers carry no email, only `mawica_account_id`, which is a UUID from their own database.

  In the Dashboard, find a customer by that metadata value, taken from the environment's own account page or logs.
- **Operational rule.** Run local operator commands (`billing:reconcile --local`, `sandbox-refund.mts`, webhook replays) only against the local sandbox database. They refuse anything else. Never point a local key or listener at the staging endpoint.

---

## 4. Scenario matrix

Format per scenario: **Start**, **Do**, **Stripe**, **Mawica**, **Entitlement**, **Verify**, **Accept**. "Free user" means a new verified user: TOTAL 10 a month, PREMIUM 1 welcome gift.

### 4.1 Premium Pass (B5 S1–S13 consolidated)

**PP-01 General pass purchase** (B5 S1)
- **Start:** `sbx-pass`, Free, welcome credit used (B5 P1).
- **Do:** Wallet → "Buy a premium pass (AUD 2.99)" → 4242.
- **Stripe:** Checkout Session `complete` / `paid`; PaymentIntent succeeded, 299 AUD.
- **Mawica:** order `PAID`, one `BillingPayment` 299; event `checkout.session.completed` `PROCESSED`/`FULFILLED`.
- **Entitlement:** +1 general premium pass; TOTAL unchanged.
- **Verify:** V-1, V-7, V-8.
- **Accept:** exactly one pass; the success page reaches "paid" only after the webhook; V-8 exit 0.

**PP-02 Card-specific purchase** (B5 S2)
- **Start:** `sbx-pass` with a draft premium card and no premium credit.
- **Do:** publish → "Buy and publish" → 4242.
- **Stripe:** as PP-01.
- **Mawica:** order `PAID`, purpose card.
- **Entitlement:** pass earmarked to that card's publish key; publishing consumes it (ledger RESERVE then COMMIT).
- **Verify:** V-1.
- **Accept:** the earmarked pass is used for that card and no other.

**PP-03 Scheduled-card use**
- **Start:** `sbx-pass` holding one general pass.
- **Do:** schedule a premium card 1 hour ahead; then cancel the schedule; then schedule again and let it publish (delivery worker `npm run delivery:worker -- once` after the time).
- **Stripe:** none.
- **Mawica:** reservation on schedule; release on cancel; commit on publish.
- **Entitlement:** pass reserved → released → reserved → committed.
- **Verify:** V-1 ledger by kind.
- **Accept:** the ledger nets to exactly one pass consumed.

**PP-04 Declined, then success in the same session** (B5 S3)
- **Do:** 4000 0000 0000 0002, then 4242 in the same session.
- **Stripe:** one PaymentIntent with a failed attempt, then succeeded.
- **Mawica:** a single order, `PAID` once.
- **Entitlement:** +1 pass.
- **Accept:** no failure is recorded as a paid fact; one pass.

**PP-05 3D Secure fail, then complete** (B5 S4)
- **Do:** 4000 0025 0000 3155; fail the challenge, retry, complete it.
- **Accept:** as PP-04.

**PP-06 Cancel, then resume the same order** (B5 S5)
- **Do:** "Back" on Checkout → cancelled page → "Try again".
- **Stripe:** same session reused while open.
- **Mawica:** same order id; `PENDING` until paid.
- **Accept:** the cancelled page shows no payment claim before the status check; one order, not two.

**PP-07 Expired session** (B5 S6)
- **Do:** start Checkout, abandon it. Expire it with `npm run billing:sweep -- expire-open` (a sandbox write on Mawica's own open sessions).
- **Stripe:** session `expired`.
- **Mawica:** order `EXPIRED`; event `checkout.session.expired` processed.
- **Entitlement:** none.
- **Accept:** no pass; the pending-order cap is freed.

**PP-08 Duplicate Checkout requests** (B5 S11)
- **Do:** two parallel `POST /api/billing/checkout/premium-pass` with the same `Idempotency-Key` (browser console `fetch` ×2), then the same key with a different body.
- **Mawica:** one order, both calls return the same session; the different body gives 409 `IDEMPOTENCY_KEY_REUSED`.
- **Accept:** one order and one Stripe session.

**PP-09 Duplicate and out-of-order webhooks** (B5 S7, extended)
- **Do:**
  - `stripe events resend <evt_id>` for the PP-01 completed event (a sandbox write of a delivery only);
  - for a subscription: resend `invoice.paid` **before** `checkout.session.completed` (resend the older event after the newer).
- **Mawica:** the duplicate is `PROCESSED` with outcome `DUPLICATE` or already-processed; the out-of-order event is applied once, in order (or deferred, then applied by the sweep).
- **Entitlement:** unchanged by duplicates.
- **Accept:** pass count and allowance unchanged; V-8 exit 0.

**PP-10 Forged and unsigned webhooks** (B5 S9)
- **Do:** `npx tsx --conditions=react-server scripts/e2b-b5-webhook-replay.mts --event <PP-01 evt> --mode tamper`, then the same with `--mode unsigned`.
- **Accept:** each gets 400; no new `StripeEvent` row; no entitlement change.

**PP-11 Missed-webhook recovery** (B5 S8)
- **Do:** stop Terminal 2, buy a pass with 4242, start the listener again. Wait 5 minutes (sweep minimum age), then run `npm run billing:reconcile`.
- **Mawica:** the `checkoutOrders` step reports `FULFILLED: 1`.
- **Entitlement:** +1 pass, once.
- **Accept:** a later replay of the missed event (`stripe events resend`) changes nothing.

**PP-12 Payment after account closure** (B5 S12)
- **Do:** `sbx-closure` starts Checkout and keeps the tab open; deletes the account in another tab; then pays in the Checkout tab.
- **Mawica:** order paid after closure → `PAID_AFTER_CLOSURE` finance matter; no pass granted to the closed wallet.
- **Accept:** a `FinancialResolution` is open; no credit on a closed wallet; the refund follows RF-06.

**PP-13 Payment after the gates close** (B5 S13, run last in the group)
- **Do:** open Checkout, close the gates (§1.4), then pay.
- **Mawica:** a verified payment is still honoured (D-3): pass granted.
- **Accept:** a paid customer is never left without the pass; new purchases now get 404.

### 4.2 Plus subscriptions

**SUB-01 Monthly at AUD 10**
- **Start:** `sbx-month` (clock-bound per §2), Free.
- **Do:** Account → Membership → Plus "Monthly" → 4242.
- **Stripe:** subscription `active`, price `mawica_plus_month_aud_v1`, first invoice paid 1000 AUD.
- **Mawica:**
  - `SubscriptionCheckout` `COMPLETED`;
  - `BillingSubscription` `ACTIVE`, interval MONTH, `paidThrough` equal to the invoice period end;
  - the membership page shows "Plus (monthly) · Renews on <date>".
- **Entitlement:**
  - wallet plan `plus`: TOTAL 50, PREMIUM 5 for the period;
  - unused Free usage is carried per P3-3: the spent Free count reduces the Plus total;
  - the welcome gift is not re-granted.
- **Verify:** V-2, V-4, V-6, V-7.
- **Accept:** Plus only after `invoice.paid`/`checkout.session.completed` processing; one subscription.

**SUB-02 Annual at AUD 60**
- As SUB-01 with `sbx-year` and "Annual".
- **Stripe:** 6000 AUD.
- **Mawica:** interval YEAR, `paidThrough` +1 year.
- **Entitlement:** a monthly allowance of 50/5 within the annual term (allowance period monthly).

**SUB-03 Initial entitlement allocation**
- **Do:** after SUB-01, use 3 sends including 1 premium.
- **Accept:** the remaining allowance shows 47 TOTAL and 4 PREMIUM (or the P3-3 carried values); the ledger shows GRANT, then RESERVE/COMMIT.

**SUB-04 Monthly renewal** (clock)
- **Do:** advance `mawica-month` past the period end (+1 month and 1 hour).
- **Stripe:** renewal invoice paid; the subscription period advances.
- **Mawica:**
  - `invoice.paid` → `SYNCED`;
  - lifecycle event RENEWED;
  - `paidThrough` = new period end;
  - one new `BillingPayment` (1000).
- **Entitlement:** new period allowance 50/5; the previous period's unused allowance expires (ledger EXPIRE).
- **Verify:** V-2, V-5, V-6, V-7, V-9.
- **Accept:** exactly one renewal grant; finance report clean.

**SUB-05 Annual renewal** (clock)
- **Do:** advance `mawica-year` by 1 month. Then advance past the 1-year end (≤ 2 intervals per advance, per Stripe's limit; repeat).
- **Accept:**
  - monthly allowance grants inside the term, without a payment;
  - one 6000 payment at the renewal;
  - `paidThrough` +1 year.

**SUB-06 Failed renewal → grace** (clock)
- **Start:** `sbx-fail` subscribed monthly with card 0341. The card attaches, and the first payment succeeds because Checkout charges it once; it fails on later off-session charges.
- **Do:** advance the clock past the period end.
- **Stripe:** renewal invoice `open`, payment failed; subscription `past_due`.
- **Mawica:**
  - `invoice.payment_failed` → state GRACE;
  - `graceEndsAt` = grace start + 72 h;
  - the membership page shows the "update your payment method by <date>" notice and the button.
- **Entitlement:** Plus benefits continue during grace (P3-12); scheduled deliveries continue.
- **Accept:** GRACE is reached from the verified event only. Record Stripe's retry behaviour (checklist D.4).

**SUB-07 Suspension** (P-4)
- **Do:** `npm run billing:reconcile -- --local --now <graceEndsAt + 1 minute>`.
- **Mawica:** state SUSPENDED; scheduled Plus deliveries are paused (3E); the membership page shows the "paused" notice.
- **Entitlement:** Free benefits only.
- **Accept:** no Stripe call is made by `--local`; the state follows the clock only.

**SUB-08 Recovery**
- **Do:** Membership → "Update payment method" (Portal) → add 4242 → pay the open invoice (Portal or Dashboard "retry").
- **Stripe:** invoice paid; subscription `active`.
- **Mawica:** `invoice.paid` → ACTIVE; grace fields cleared.
- **Entitlement:** Plus restored for the paid period; paused deliveries resume if their time is still ahead; overdue ones wait for the customer.
- **Accept:** never granted retroactively for the suspended interval.

**SUB-09 Monthly → annual upgrade (proration, verified settlement)**
- **Start:** `sbx-month` ACTIVE.
- **Do:** Membership → "Switch to annual".
- **Stripe:** subscription item price swapped to annual; proration invoice created and paid immediately (always_invoice), with an amount equal to 6000 minus the unused monthly credit.
- **Mawica:**
  - change `AWAITING_SETTLEMENT` → `APPLIED` on `invoice.paid`;
  - `settlementKind` CHARGE;
  - `settlementAmountMinor` = invoice total;
  - interval YEAR;
  - anchor moved as declared.
- **Entitlement:** allowance continues per P3-5 (`carryTotal`/`carryPremium` recorded); no double grant.
- **Verify:** V-3, V-2, V-5, V-9.
- **Accept:** nothing changes before the invoice is paid; the amount recorded equals Stripe's invoice total exactly.

**SUB-09b Upgrade payment declined**
- As SUB-09, after attaching 0341 as default (Portal).
- **Stripe:** proration invoice payment fails; with `pending_if_incomplete` the subscription stays monthly.
- **Mawica:** change `FAILED`; still monthly ACTIVE.
- **Accept:** a new request is allowed afterwards.

**SUB-10 Annual → monthly downgrade at renewal** (clock)
- **Start:** `sbx-year` ACTIVE.
- **Do:** "Switch to monthly"; then advance the clock past the annual period end.
- **Stripe:** a subscription schedule with 2 phases (current annual, then monthly), metadata `mawica_change_id`; at renewal it moves to the monthly price and is released.
- **Mawica:** change `SCHEDULED` → `APPLIED` on the renewal `invoice.paid` at 1000; interval MONTH.
- **Accept:** annual coverage is untouched until the end of the term; no proration charge or credit.

**SUB-10b Withdraw a scheduled change**
- **Do:** repeat the SUB-10 request, then "Cancel this change".
- **Stripe:** schedule released.
- **Mawica:** change `CANCELLED`.
- **Accept:** the next `billing:reconcile` reports no `SCHEDULE_RELEASED` (nothing left behind).

**SUB-11 Cancellation at renewal (move to Free)**
- **Do:** Membership → "Move to Free" → confirm.
- **Stripe:** `cancel_at_period_end=true`.
- **Mawica:** state CANCEL_SCHEDULED; page "Plus ends on <date>"; "Keep Plus" shown.
- **Entitlement:** Plus until `paidThrough`.
- **Accept:** no immediate change in benefits.

**SUB-12 Cancellation reversal**
- **Do:** "Keep Plus".
- **Stripe:** `cancel_at_period_end=false`.
- **Mawica:** ACTIVE again; the TO_FREE change `CANCELLED`.
- **Accept:** renewal proceeds normally (re-check with SUB-04 advance if on a clock).

**SUB-13 Return to Free** (clock)
- **Do:** SUB-11 again, then advance past the period end.
- **Stripe:** subscription `canceled`.
- **Mawica:** `customer.subscription.deleted` → ENDED; TO_FREE change `APPLIED`; wallet plan `free`.
- **Entitlement:** Free allowance from the next period; bought premium passes are kept.
- **Accept:** no further invoice; Membership shows Free and the plans.

**SUB-14 Subscribe when already subscribed**
- **Do:** a second Checkout POST while ACTIVE (browser console).
- **Accept:** 409 `ALREADY_SUBSCRIBED`; no Stripe session created.

### 4.3 Customer portal

**POR-01 Authenticated access**
- **Do:** signed in as `sbx-month` → "Payment method and invoices".
- **Stripe:** a portal session for that customer with configuration `bpc_…`.
- **Accept:** navigation goes to `billing.stripe.com` only. Signed out → 401. Another user cannot obtain a session for this customer (the route takes no customer id).

**POR-02 Payment method management**
- **Do:** add 4242 and set it as default; remove the old card.
- **Mawica:** no state change (`customer.updated` is not a handled event).
- **Accept:** the next renewal uses the new card (SUB-04/08).

**POR-03 Invoice access**
- **Accept:** the invoice list shows only this customer's invoices, with the AUD amounts of SUB-01/04/09.

**POR-04 Return to Mawica**
- **Do:** "Return to mawica".
- **Accept:** lands on `/account/membership` and shows the current state.

**POR-05 No unapproved plan changes**
- **Accept:**
  - the Portal offers no plan switch, no pause, and per D-2 no cancel;
  - if cancel is ON (D-2 alternative): cancelling shows "at period end" only, and Mawica shows CANCEL_SCHEDULED exactly as in SUB-11.

### 4.4 Refunds, account closure, disputes (P-5 for staff steps)

**RF-01 Eligible unused Premium Pass refund**
- **Start:** `sbx-refund` bought a pass and has not used it.
- **Do:** `npx tsx --conditions=react-server scripts/sandbox-refund.mts list --email mawica-sbx-refund@example.test`, then `… pass --email … --pass <id>`, `… approve --refund <id>`, `… submit --refund <id>`.
- **Stripe:** refund 299 `succeeded` with metadata `mawica_refund_id`.
- **Mawica:** request `REFUNDED`; payment `amountRefunded` 299; order `REFUNDED`.
- **Entitlement:** the pass is removed (REFUND ledger).
- **Accept:** finance report clean.

**RF-02 Ineligible refund** (used or expired pass)
- **Do:** request a refund on the pass consumed in PP-03.
- **Accept:** refused before any Stripe call, with the policy reason; no `refunds.create` in the Dashboard log.

**RF-03 Duplicate refund requests**
- **Do:** the same request key twice, then a second request for the same pass.
- **Accept:** the first replays; the second is refused (one open refund per pass); one Stripe refund.

**RF-04 Lost refund webhook**
- **Do:** stop the listener, submit an approved refund, restart the listener, then `npm run billing:sweep -- refunds` (or `billing:reconcile`).
- **Accept:** request `REFUNDED` via the sweep (`REFUND_APPLIED: 1`); a later replay is `REFUND_DUPLICATE`.

**RF-05 Refund failure**
- **Do:** a pass bought with 4000 0000 0000 5126, then refunded.
- **Stripe:** refund `failed`.
- **Mawica:** request `FAILED`.
- **Entitlement:** the pass returns to the customer (open account).
- **Accept:** never marked refunded.

**RF-06 Subscription refund, END_COVERAGE_NOW**
- **Do:** an exceptional refund on the SUB-02 first payment with END_COVERAGE_NOW.
- **Mawica:** on the verified refund, the subscription is ENDED (REFUNDED); the next `billing:reconcile` cancels it at Stripe once (`REFUND_END_CANCEL_ENSURED`).
- **Accept:** one cancel in the Stripe log.

**RF-07 Account deletion with an active subscription**
- **Start:** `sbx-closure` on Plus monthly.
- **Do:** delete the account.
- **Stripe:** subscription cancelled immediately (no proration, no final invoice).
- **Mawica:** verified end → deletion completes; personal data removed; financial records kept.
- **Accept:** no further invoice; the account cannot sign in.

**RF-08 Payment after account closure** (subscription variant)
- **Do:** if possible, retry a pending invoice for the deleted customer from the Dashboard.
- **Accept:** a `PAID_AFTER_CLOSURE` matter opens; no entitlement is granted.

**DSP-01 Dispute handling**
- **Do:** buy a pass with 4000 0000 0000 0259.
- **Stripe:** dispute `needs_response`.
- **Mawica:** `BillingDispute` open; payment `disputed`; `DISPUTE_OPEN` in V-8.
- **Entitlement:** unchanged.
- **Next:** in the Dashboard, submit evidence "winning_evidence" (test mode) → `won` → `charge.dispute.closed`.
- **Accept:** the dispute is closed and V-8 has no `DISPUTE_OPEN` for it.

**FIN-01 Financial reconciliation**
- **Do:** at the end of the window, run V-9 and V-8.
- **Accept:** no findings except those deliberately created (none expected); exit 0. Record the counts.

### 4.5 Security and operations

**SEC-01 Customer and order ownership**
- **Do:** as `sbx-other`, GET another user's `/api/billing/orders/<id>` and `/api/billing/subscription?checkout=<their id>`, and DELETE their change id.
- **Accept:** 404 / not reported / 404.

**SEC-02 Cross-account Portal**
- **Accept:** no route accepts a customer id (code review plus POR-01); the session's customer is always the caller's own.

**SEC-03 Incorrect amounts and currencies**
- **Do:** none (cannot be produced safely in Stripe).
- **Accept:** covered by automated tests (`AMOUNT_MISMATCH`, `LINE_ITEMS_MISMATCH`, catalogue price checks). Recorded as "automated only".

**SEC-04 Live-mode event rejection**
- **Do:** `npx tsx --conditions=react-server scripts/e2b-b5-webhook-replay.mts --event <evt> --mode livemode`. This re-signs the event locally with `livemode: true`, so the signature is valid and only the mode is wrong.
- **Accept:** HTTP 200 with the event recorded `IGNORED` / `LIVE_MODE` (V-7, id ending `livemodecheck`), and no entitlement, order or subscription change.

**SEC-05 Duplicate entitlement prevention**
- Covered by PP-09, SUB-04 (resend `invoice.paid`) and RF-03.
- **Accept:** counts unchanged after every duplicate.

**SEC-06 Concurrent event processing**
- **Do:** `stripe events resend` the same event 5 times in quick succession (a loop in Terminal 3).
- **Accept:** one effect; `attempts` reflects the retries; no 500s in Terminal 1.

**SEC-07 Stripe outage recovery**
- **Do:**
  1. In a copy of the env, temporarily point at an invalid restricted key (owner-typed `rk_test_invalid`) and run `npm run billing:reconcile`.
  2. Then restore the key.
- **Accept:** the Stripe steps report errors; lifecycle and integrity still run; exit 1; nothing is taken from any customer; the next normal run is clean.

**SEC-08 Reconciliation idempotency**
- **Do:** run `npm run billing:reconcile` twice in a row after FIN-01.
- **Accept:** the second run reports no writes (`SYNCED`/`UNCHANGED` only); the Dashboard request log shows only GETs.

**SEC-09 Lifecycle clock**
- **Do:** run P-4 with `--now` at a CANCEL_SCHEDULED subscription's `paidThrough`.
- **Accept:** RENEWAL_UNVERIFIED or ENDED exactly as the verified Stripe state says; never earlier.

**SEC-10 Scheduler behaviour**
- Not in the local window (no scheduler). Staging acceptance ST-09 covers it after T4 is built.

**SEC-11 Gates closed again** (end of window)
- **Do:** reverse the flip (§1.4).
- **Accept:**
  - every purchase, membership and portal route returns 404;
  - `/account/membership` returns 404;
  - no buy buttons;
  - the full suite on a fresh test database is green.

---

## 5. STOP conditions (any one ends the window: close the gates, then investigate)

- Any payment or entitlement change in **live mode**, or an object on an account other than `…dpf9`.
- An entitlement granted without a verified fact, or granted twice.
- V-8 reports `LEDGER_DRIFT`, `DUPLICATE_*`, `PASS_*` or `OWNER_MISMATCH`.
- An amount recorded by Mawica differs from Stripe's.
- A secret value appears in any output.
- A Stripe write that the scenario did not call for appears in the Dashboard request log.
- Any 500 from a billing route that is not a deliberate outage (SEC-07).

---

## 6. Exit criteria for "real sandbox: passed"

1. Every scenario is either passed or explicitly marked "automated only" with its reason (SEC-03, possibly SEC-04, and clock scenarios if CLK-00 fails).
2. FIN-01 is clean.
3. The gates are closed and the suite is green.
4. The window log is committed as text.

Then, and only then, does the master plan's "Real sandbox" column change to ✅ for the phases covered.
