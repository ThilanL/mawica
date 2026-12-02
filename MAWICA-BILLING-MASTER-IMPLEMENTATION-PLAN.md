# Mawica Billing: Master Implementation Plan

**Owner-approved strategy (2 December 2026): implementation first, then one consolidated Stripe sandbox test.** Each phase is built, tested automatically, validated and committed locally, then the next phase starts. Real Stripe testing happens once, together with the owner, after implementation is complete. Staging is the intended acceptance environment.

**Branch:** `feature/stripe-e2-sandbox-integration` (local; not pushed).
**Authoritative sandbox:** `acct_…dpf9` (AU, AUD).
**Policy sources:**
- `STRIPE-PHASE-1B-DECISIONS.md` (rev. 3/4);
- `STRIPE-PHASE-3-ENTITLEMENTS-PLAN.md` §8 (P3-1 to P3-12);
- `STRIPE-E2B-IMPLEMENTATION-PLAN.md` (D-1 to D-7).

## 1. Status

There are five separate statuses. "Implemented" never implies any later column.

| Area | Implemented | Automated tests | Real sandbox | Staging acceptance | Production ready |
|---|---|---|---|---|---|
| E1 foundations (webhook verify, ledger, gates) | ✅ (PR #28) | ✅ | n/a | ⏳ | ❌ |
| Phase 3 entitlement engines (passes, allowances, lifecycle, switching, delivery protection, refunds, deletion) | ✅ (PR #29) | ✅ | n/a (simulated adapters) | ⏳ | ❌ |
| E2A catalogue (premium card, Plus monthly and annual) | ✅ 6e357e7 | ✅ | ✅ provisioned and read-verified | ⏳ | ❌ |
| E2B premium pass checkout (B1–B4, 896e599) | ✅ | ✅ 984/984 ×3 | ⏳ **pending**: no real payment has been made | ⏳ | ❌ |
| E2C Plus subscriptions (monthly and annual) | ✅ (see §7) | ✅ 1000/1000 ×3 | ⏳ **pending** | ⏳ | ❌ |
| E2D lifecycle, Customer Portal, renewals, cancellations, switching | ⏳ | ⏳ | ⏳ | ⏳ | ❌ |
| E2E refunds, account deletion, financial reconciliation (real adapters) | ⏳ | ⏳ | ⏳ | ⏳ | ❌ |
| E2F integration and operational recovery | ⏳ | ⏳ | ⏳ | ⏳ | ❌ |
| E3 customer-facing billing experience | ⏳ | ⏳ | ⏳ | ⏳ | ❌ |
| Corporate / Unlimited / Event | blocked on decisions (§4) | | | | |

Legend: ✅ done · ⏳ not yet · ❌ not ready.

## 2. Safety rules (apply to every phase)

**Gates and environments:**
- All purchasing gates stay off. `livePayments` stays off.
- The D-1 runtime guard stays. Purchasing needs both code gates, an `rk_test_` key, a non-production `NODE_ENV`, and `MAWICA_DEPLOY_ENV` unset or `local`. It is never weakened.
- No staging or production deployment. No push or merge without approval.

**Stripe and credentials:**
- No Stripe object, payment or credential change without approval. Automated tests use the gateway test seam or fake adapters.
- `.env.local` still holds the **E1 key**. Last modified 2 Dec 14:33; Key B has not been swapped in. E1 rollback is intact.

**Records and evidence:**
- Text-only evidence. No secret values in output.
- No AI attribution in commits.
- Preserve both stashes and all unrelated untracked files.

## 3. Outstanding manual actions (owner)

These must be done before the consolidated sandbox window:

| # | Action | Status |
|---|---|---|
| M1 | Confirm in the Dashboard that **Key A** is expired or revoked | outstanding (owner-stated, not API-verifiable) |
| M2 | **RATE_LIMIT_SALT / WELCOME_PEPPER exposure.** On 2 December both values were printed into a development session's tool output. They were never written to a file, commit or report. | outstanding; see the steps below |
| M3 | Swap Key B into `.env.local` (procedure in `STRIPE-E2B-B5-SANDBOX-TEST-PLAN.md` §3) | at the window |
| M4 | Customer Portal configuration in the sandbox (a Stripe object: features, allowed price switches, cancel at period end) | needs approval at E2D |
| M5 | Plus prices: already provisioned (E2A). Corporate, Unlimited and Event prices are **not** provisioned. | separate authorisation |

**M2 steps:**
- **`RATE_LIMIT_SALT`:** rotate locally. The only effect is that rate-limit buckets reset. The owner enters the new value with hidden input; a command can be provided.
- **`WELCOME_PEPPER`:** **do not rotate** without an approved migration. Rotating it unlinks the welcome-gift tombstones, so deleted users could claim the welcome credit again.
  - The exposed value is a **local development value**.
  - The recommended resolution is to confirm that staging and production get **their own independently generated peppers** at provisioning, never this one.
  - Then record the local value as dev-only. No local migration is needed.

## 4. Decision blockers (not invented; reported)

| Blocker | Source | What it blocks | What is prepared meanwhile |
|---|---|---|---|
| Q6 Unlimited fair-use thresholds and terms | 1B §0.1 | Unlimited activation | The engine already supports `unlimited`. Checkout and lifecycle reuse the Plus path behind a fake adapter once prices exist. |
| Q3, Q4, Q5, Q10 Corporate seats, roles, branding, personal wallets, invoice payment | 1B §0.1 | Corporate beyond a single-owner subscription | The progressive allocation (`allocation.ts`) is implemented and tested. Corporate switching is deferred (P3-5). |
| Q17 Event invitations vs wallet sends, Free users buying, validity | 1B §0.1 | Event | Nothing beyond the catalogue entry; Event is Phase 6. |
| Q9 Promotion codes | 1B §0.1 | Promotions | Implemented as **none**: `allow_promotion_codes` is never set. No trials (approved D9). |
| Q7 GST price display, Q12 statement descriptor | 1B §0.1 | Live mode only | n/a |

## 5. Phase designs

### E2C: Plus subscriptions (monthly and annual)

**Reuse:**
- the B1 gateway, prices and customers modules;
- the B2 checkout pattern (gate, Origin, rate limit, Idempotency-Key, server-side price, D-6 caps);
- B3 webhook processing (signature, StripeEvent dedupe, per-object advisory lock);
- Phase 3C `applyBillingFact`, the only path that changes the subscription lifecycle and allowances.

**New pieces:**
1. **`checkout/subscription.ts`:** creates a `mode: "subscription"` Checkout Session for `plus_month` or `plus_year`.
   - Gate: `checkout` AND `subscriptions` AND the runtime guard.
   - It is refused when the account already has a non-ENDED subscription. Switching is E2D.
   - It is refused for a closed wallet, a deletion in progress or the restore lock.
   - Card only. Adaptive Pricing off. No promotion codes. Metadata goes on the session and on the subscription (`subscription_data.metadata`).
2. **Subscription adapter `subscriptions/adapter.ts`:** turns re-fetched Stripe objects into `VerifiedBillingFact`s. Webhook payloads are never trusted.
   - **Record creation:** the local `BillingSubscription` row (PENDING) is created the first time the subscription is seen, from `checkout.session.completed` or the subscription or invoice events, in any order.
     - Ownership comes from the object graph: subscription → Customer → `BillingCustomer` → wallet.
     - Metadata is only a cross-check.
     - The price is resolved by lookup key to a catalogue code, and only Plus is accepted in E2C.
   - **Event to fact mapping:**

     | Stripe event | Fact |
     |---|---|
     | `invoice.paid` (`subscription_create` / `subscription_cycle`) | `PAYMENT_SUCCEEDED` (coverage = the invoice line's period) |
     | `invoice.payment_failed` | `PAYMENT_FAILED` (the period start of the failed invoice) |
     | `customer.subscription.updated` | `cancel_at_period_end` toggles map to `CANCELLATION_SCHEDULED` / `REVOKED` |
     | `customer.subscription.deleted` | `SUBSCRIPTION_ENDED` |

     A subscription `incomplete_expired` becomes `SUBSCRIPTION_ENDED` (`INITIAL_PAYMENT_FAILED`).
   - Fact ids are deterministic from the Stripe ids, so duplicates and replays are no-ops.
3. **Webhook handlers** for the subscription and invoice events, plus a **subscription reconciliation sweep**: re-fetch every non-ENDED subscription and replay its latest facts. This is the missed-webhook recovery.
4. **Routes:**
   - `POST /api/billing/checkout/subscription` `{plan:"plus", interval:"month"|"year"}`;
   - `GET /api/billing/subscription` (own status only).

   Both return 404 while gated.

### E2D: lifecycle, Customer Portal, renewals, cancellation, switching
- **Portal:** `POST /api/billing/portal` creates a Portal session for the caller's own Customer (gated) and returns a `billing.stripe.com` URL only. The Portal **configuration** is a Stripe object (M4), so code takes its id from env and fails closed when it is missing.
- **Renewals, grace, suspension, recovery and cancel-at-period-end:** already in `applyBillingFact` and `advanceLifecycle`; the adapter feeds them.
- **Switching:** Phase 3D `requestSubscriptionChange` and `settleChange` exist. E2D adds the real adapter:
  - an immediate upgrade (monthly→annual, or a tier up) uses `subscriptions.update` with `proration_behavior: "always_invoice"`;
  - the settlement fact comes from the proration invoice;
  - downgrades and annual→monthly use a subscription schedule at period end.

  This needs the Plus price only. Unlimited switching waits on Q6.
- **Simulated cancellation adapter → real** (`subscriptions.update cancel_at_period_end`, or immediate cancel for account deletion).

### E2E: refunds, account deletion, financial reconciliation
- **Real `RefundProviderAdapter`:** `refunds.create` with an idempotency key per RefundRequest. `charge.refunded` and `refund.updated` become `RefundOutcomeFact`s.
- **Real `CancellationAdapter`** in the deletion flow.
- **Dispute events** (`charge.dispute.*`): recorded as finance matters; nothing is automatic.
- **Reconciliation:** compare Stripe payments, refunds and subscriptions with local records (read-only report).

### E2F: integration and operational recovery
- One `billing:reconcile` command running the checkout sweep, the subscription sweep, `sweepLifecycle` and integrity checks, with counts only.
- Webhook failure replay; runbooks (key rotation, gate close, webhook secret rotation, stuck orders).
- An end-to-end test with the gateway seam over every flow.

### E3: customer-facing billing experience
- A membership page (plans, current state, renew date, grace and suspension banners, cancel-scheduled notice, Portal entry).
- Pricing comparison wired to the catalogue.
- Purchase result pages for subscriptions.
- Everything is gated, and the copy is checked against policy.

## 6. Consolidated sandbox test plan (master)

The test is executed together with the owner after E3, following the procedures in `STRIPE-E2B-B5-SANDBOX-TEST-PLAN.md` (§3 key swap, §4 environment, §5 gate flip and reversal, §7 STOP conditions). The gate flip for the window must also enable `subscriptions` once E2C lands.

| Group | Scenarios | Source |
|---|---|---|
| Premium pass payments | S1–S13 (general, card-specific, decline, 3DS, cancel and resume, expiry, duplicate webhook, missed webhook, forged webhook, access control, concurrency, payment after closure, payment after gate close) | B5 plan §6 |
| Monthly and annual subscriptions | Plus monthly and annual purchase; activation; allowances 50/5; Free usage carried (P3-3) | to be added at E2C |
| Renewals | Test clock advance → `invoice.paid` → RENEWED, new period allowances | E2C/E2D |
| Failed payments and grace | 4000 0000 0000 0341 renewal failure → GRACE 72 h; recovery; SUSPENDED after the deadline | E2D |
| Upgrades and downgrades | monthly→annual immediate with proration; annual→monthly at term end | E2D |
| Cancellation and reactivation | Portal cancel at period end → CANCEL_SCHEDULED; revoke; end → Free | E2D |
| Refunds | pass voluntary refund; statutory; subscription refund with KEEP or END coverage; refund failure | E2E |
| Account deletion | with an active subscription → cancellation confirmed → deletion completes; payment after closure | E2E |
| Duplicates and webhooks | resend, tamper, unsigned, out of order (invoice before checkout) | all |
| Entitlement accuracy | ledger and reconciliation zero-drift after every scenario | all |
| Missed-webhook recovery | listener off → sweeps | E2B/E2C |
| Customer Portal | session, return URL, payment-method update | E2D |
| Corporate / Unlimited / Event | only once their decisions and prices exist | §4 |
| Security and access control | other users' orders and subscriptions 404; gates closed → 404; Origin; rate limits | all |

## 7. Progress log

### 2 December 2026: E2B completed in code (896e599)
- Added: purchased-pass visibility (wallet), the publish and schedule flows following the engine spend order (`premiumPublishSource`), the card-purchase offer at publish, the verified cancellation status, card-reservation guidance, and B5 tooling.
- Suite: 984/984 ×3 (`mawica_test_e2b5_20261202`).
- Checks: TypeScript, ESLint (src/tests/scripts 0 errors), Prisma, build, secret scan 0, whitespace all clean.
- **Real Stripe API compatibility and the payment scenarios are pending the consolidated test.**

### 2 December 2026: E2C Plus subscriptions implemented (automated tests only)

**Migration `20261205090000_e2c_subscription_checkout`** (additive: one enum, one table). It adds `SubscriptionCheckout` attempts:
- sandbox-only CHECK;
- immutable identity, price and amount; write-once session and subscription ids; forward-only status (trigger);
- one OPEN attempt per wallet (partial unique index).

It was applied to a fresh database (`mawica_test_e2c_20261202`); `prisma migrate diff` is empty.

**Service `checkout/subscription.ts`:**
- Gated by `subscriptionCheckoutOpen()` (checkout AND subscriptions AND the runtime guard).
- Server-resolved Plus price (`plus_month`/`plus_year` now map to product `mawica_plus`; Corporate, Unlimited and Event still fail closed).
- Session parameters: `mode: "subscription"`, card only, Adaptive Pricing off, no promotion codes, no trial, metadata on the session and on `subscription_data`.
- Refuses a wallet with a membership that has not ENDED.
- The same key, or the same plan while a session is open, resumes that session. A different interval expires the open session first.
- Idempotent under concurrency: 20 concurrent requests make 1 attempt and 1 session.

**Adapter `subscriptions/adapter.ts`:**
- Re-fetched subscriptions and invoices become Phase 3C `VerifiedBillingFact`s, applied through the new `applyBillingFactTx`. This is the same rules engine, run inside the caller's transaction; there is no behaviour change.
- Mirroring requires a Mawica attempt plus object-graph ownership (customer → wallet), the exact price and the exact invoice amount.
- Fact ids are derived from Stripe ids, so duplicates are no-ops.
- Proration invoices are left for E2D.

**Webhooks:** `customer.subscription.*`, `invoice.paid` and `invoice.payment_failed` go to the adapter, as do subscription-mode `checkout.session.*`. Events that aren't Mawica's keep the unchanged Phase 2 deferred behaviour.

**Sweep:** `npm run billing:sweep -- subscriptions` handles open attempts and every subscription that has not ENDED.

**Integrity:**
- `SUBSCRIPTION_CHECKOUT_UNLINKED`: a second paid subscription is never absorbed silently.
- `SUBSCRIPTION_CHECKOUT_OWNER_MISMATCH`.

**Routes (404 while gated):**
- `POST /api/billing/checkout/subscription`;
- `GET /api/billing/subscription`: own state only, plus one of the caller's own attempts.

**Tests:** `tests/e2c-subscriptions.test.ts` (16), covering:
- gates closed;
- exact session parameters;
- resume, replace and concurrency;
- activation with Plus 50/5 allowances;
- every delivery order, and duplicates;
- renewal, failure → 72 h grace → recovery;
- cancellation scheduled and revoked; ended;
- initial payment failure;
- refusals: foreign subscription, ownership, price, amount;
- sweep recovery;
- a second subscription reported;
- boundaries.

Existing inventory tests were narrowed to name exactly the new files: billing-config, phase3-reconciliation, wallet planKey, and e2b-b1 (purchasable codes and gateway surface).

**Residual risks (to prove in the consolidated sandbox test):**
- Stripe acceptance of `adaptive_pricing` and `allowed_payment_method_types` in subscription mode.
- The exact invoice and line shape (`parent.subscription_details`, `pricing.price_details`).
- Whether a Portal cancellation sets `cancel_at` or `cancel_at_period_end`. Both are handled.
- **Webhook transaction time:** an invoice event can make up to three Stripe reads inside the 15 s webhook transaction. A timeout rolls back safely, and Stripe retries.
- **Failure time from the sweep:** a failure first seen by the sweep (not the webhook) uses the sweep's time as the failure time. That is a later grace start; it never shortens grace.
- **E2D dependency:** `SUBSCRIPTION_CHECKOUT_OWNER_MISMATCH` compares prices, so E2D plan changes must account for it.
