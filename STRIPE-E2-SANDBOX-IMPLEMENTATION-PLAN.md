# Mawica: Stripe E2 sandbox implementation plan

| | |
|---|---|
| Status | **PLAN ONLY.** E2 is **not authorised**. Nothing here has been created: no Stripe products, prices, keys, customers, subscriptions, Checkout Sessions, payments or refunds. |
| Prepared | 2 December 2026, Phase 3G |
| Baseline | `feature/stripe-phase-3-entitlements` (E1 `c7a92e1` + Phase 3A–3F) + Phase 3G working tree |
| Release gates | E1 foundations (done) → **E2 sandbox payment testing (this plan)** → E3 customer-facing (sandbox) → E4 live |

## 1. Scope of the first commercial release

| Product | Catalogue code (exists) | Lookup key (exists) | Price | Stripe object |
|---|---|---|---|---|
| Free membership | none | none | 0 | none (no Stripe object) |
| Individual premium pass | `premium_card` | `mawica_premium_card_aud_v1` | AUD 2.99 one-time | Product "Premium card" + one-time Price |
| Plus monthly | `plus_month` | `mawica_plus_month_aud_v1` | AUD 10 / month | Product "Mawica Plus" + recurring monthly Price |
| Plus annual | `plus_year` | `mawica_plus_year_aud_v1` | AUD 60 / year | same Product + recurring yearly Price |

**Deferred:** Corporate, Unlimited and Event purchasing (catalogue entries stay `purchasable: false`; P3-5, fair-use terms and the event architecture are still open).

**Stripe features:** hosted Checkout, Customer Portal, classic Customer objects (decision C1), automatic tax **off**, Adaptive Pricing **off**, Managed Payments **off**, AUD only.

## 2. Sandbox catalogue provisioning (one-off, separate from runtime)
- **Who and when:** done once by the owner, or by a separately approved provisioning script, in the dedicated "Mawica sandbox" account (not shared test mode).
- **Identity:** products and prices are matched by **lookup key**, never by hard-coded ids. The app resolves prices at runtime through `lookup_keys` (read).
- **Metadata:** every price carries `metadata.mawica_catalogue_code` and `metadata.catalogue_version = v1`. The app refuses a price whose amount, currency, interval or code differs from `src/modules/billing/catalogue.ts` (startup check plus a reconciliation job).
- **Never** created from the running application. The runtime key cannot write products or prices (§3).

## 3. Restricted API key permission matrix
Two restricted keys (`rk_test_…`), never a secret key. The app already refuses `sk_` and live keys at startup (E1).

| Resource | Provisioning key (one-off, owner-held, not deployed) | Runtime key (app, Key Vault) | Why |
|---|---|---|---|
| Products, Prices | **Write** | Read | catalogue created once; app only resolves lookup keys |
| Customers | none | **Write** | classic Customer per wallet (create, update metadata) |
| Checkout Sessions | none | **Write** | hosted Checkout for passes and Plus |
| Customer Portal sessions | none | **Write** | Portal links for existing members |
| Portal configuration | **Write** | Read | configured once (§10) |
| Subscriptions | none | **Write** | cancel at period end (account deletion, refund END_COVERAGE_NOW); read state |
| Invoices | none | Read | coverage periods, proration outcomes |
| PaymentIntents, Charges | none | Read | payment verification and amounts |
| Refunds | none | **Write** | staff-approved refunds only (Phase 3F lifecycle) |
| Events | none | Read | authoritative re-fetch for reconciliation |
| Webhook endpoints | **Write** | none | endpoint registered once; signing secret to Key Vault |
| Everything else | none | none | least privilege |

**Rotation:** keys rotate on a schedule and immediately on suspicion. Webhook signing secrets are rotated with Stripe's overlap window.

## 4. Customer and ownership model
- **One Stripe Customer per wallet** (`BillingCustomer`, unique per wallet and mode, E1). Created lazily at first Checkout:
  - `metadata.mawica_account_ref` = the opaque wallet id
  - **no email in metadata**; the email is passed only as Checkout's `customer_email` prefill
- **Payment ownership validation (already built, E1 `ownership.ts`):** an incoming object's customer, `client_reference_id`, and `metadata.mawica_account_ref` / `mawica_order_id` must all agree with one wallet and one order. A mismatch is ignored and flagged; it never grants anything.
- **Deleted accounts:** a new registration gets a **new** wallet and a **new** Stripe Customer. The old Customer keeps only the opaque wallet id and is never looked up by email (Phase 3G finding: no identifier reuse).

## 5. Checkout Session architecture
- **Server-side only.** A signed-in customer asks for `{ catalogueCode }`.
- **The server:**
  1. checks the gate (`subscriptions` or `premiumPurchases`), the wallet is open, live mode is off, and the code is purchasable
  2. creates a `BillingOrder` (one-time) or reuses the pending subscription intent, using the existing idempotency key and request hash
  3. creates the Checkout Session with:
     - `mode` = `payment` or `subscription`
     - `price` resolved by lookup key
     - `client_reference_id` = order id
     - `metadata` = account ref, order id, catalogue code
     - `customer` = the mapped Customer
     - a Stripe idempotency key derived from the order
     - `success_url` and `cancel_url` back to Mawica, with **no entitlement granted on redirect**
- **Card-specific pass purchase:** the existing `intentRef` earmark gives the 7-day reservation.
- **One live subscription per wallet** (database index): Checkout for Plus is refused while one is PENDING, ACTIVE or GRACE. Changes go through the Portal, or the 3D switching service, which needs a separately approved proration flow.

## 6. Webhook → verified fact → entitlement
- **Endpoint (E1, unchanged):**
  - raw-body signature verification (capped read, 300 s tolerance)
  - live-mode and Connect events refused
  - exactly-once event claim plus a per-object advisory lock
- **E2 adds an adapter that never trusts the event payload.** For each relevant event it **re-fetches** the authoritative object (Invoice, Subscription, Checkout Session, Charge, Refund) with the read permissions and turns it into one Phase 3 verified fact:

| Stripe object / event | Verified fact | Phase 3 service |
|---|---|---|
| `checkout.session.completed` (payment) + PaymentIntent succeeded | order PAID | `grantPremiumPasses` (3A) |
| Invoice paid (`billing_reason` subscription_create / subscription_cycle) | `PAYMENT_SUCCEEDED` with the invoice's line period as coverage | `applyBillingFact` (3C) |
| Invoice payment failed | `PAYMENT_FAILED` (period start) | grace (3C) |
| Invoice payment action required / processing | `PAYMENT_PENDING` | 3C |
| Subscription `cancel_at_period_end` true / false | `CANCELLATION_SCHEDULED` / `REVOKED` | 3C, deletion billing step (3F) |
| Subscription deleted | `SUBSCRIPTION_ENDED` | 3C, deletion billing step |
| Subscription `unpaid` / reactivated | `ACCESS_SUSPENDED` / `ACCESS_RESTORED` | 3C |
| Proration invoice paid / failed (plan change) | `CHANGE_SETTLED` / `CHANGE_PAYMENT_FAILED` (amount from the invoice, integer cents, AUD) | 3D |
| Refund succeeded / failed | refund outcome fact | `applyRefundOutcome` (3F) |
| Charge dispute opened / closed | order or payment `DISPUTED` + legal-hold candidate | 3F reconciliation (handler to be built) |

- **Idempotency:**
  - Stripe event id (E1 claim)
  - fact id = event id (3C dedupe `fact:<id>`)
  - business keys (grant keys, order ids, `refundId + factId`)
- **Ordering:** by paid coverage and status-fact time (3C), never by `event.created` alone. Out-of-order and duplicate events are covered by the existing tests and are re-tested against real sandbox events in E2.
- **Closed wallets (3F/3G):** facts after deletion never grant anything. Money is recorded as `PAYMENT_AFTER_CLOSURE` for refund review.

## 7. Refund integration
- **Replace `simulatedRefundAdapter`:** `stripe.refunds.create` on the original PaymentIntent or Charge, with:
  - `amount` = the approved integer amount
  - `metadata.mawica_refund_id`
  - Stripe idempotency key = the refund id
- **Completion stays fact-driven:** `refund.updated` / `charge.refunded` are re-fetched and become `applyRefundOutcome`. Caps are already enforced by the database (order, pass and payment caps; 3G).
- **Staff approval:** stays in the (future) admin console with the FINANCE / OWNER role. There is still no customer refund route; `ACCOUNT_GATES.customerRefundRequests` stays off until E3.

## 8. Account deletion integration
- **Replace `simulatedCancellationAdapter`:** `stripe.subscriptions.update(id, { cancel_at_period_end: true })`. For a deletion, an immediate `subscriptions.cancel(id, { prorate: false, invoice_now: false })` needs an owner decision (default proposal: cancel at period end; no automatic refund).
- **Completion stays fact-driven:** the deletion billing step completes on the verified fact (3F), with escalation after 7 days and bounded data removal after 30 days (3G).
- **Customer object:** delete or redact its fields after the matter is resolved. Retention of payment records follows P3-7 after legal review.

## 9. Test strategy (sandbox only)
| Area | Method |
|---|---|
| **Payment success / failure** | test cards for success, decline, insufficient funds and 3-D Secure required; Checkout completed vs expired |
| **Renewals** | **Test clocks**: one clock per scenario customer; advance across period boundaries; assert facts and allowances |
| **Grace and recovery** | test clock plus the failing card, then a payment-method update via Portal; assert the 72 h grace from the first failure and recovery with verified coverage |
| **Missing renewal outcome** | pause webhook delivery (or drop events in a test proxy); assert Free benefits and paused schedules, then replay events |
| **Switching** | Plus monthly → annual through Portal with proration; assert `CHANGE_SETTLED` amounts match invoices; annual → monthly at renewal |
| **Cancellation** | Portal cancel at period end; revoke; end |
| **Refunds** | full, partial, cumulative, failed (test card that fails refunds); duplicate webhook replay |
| **Deletion** | active subscription, pending refund, arrears; verified cancellation |
| **Idempotency / replay** | `stripe events resend`, duplicate deliveries, out-of-order delivery through a test proxy |
| **Reconciliation** | nightly job compares Stripe (invoices, charges, refunds) with `BillingPayment` / `RefundRequest` / ledger; `reconcileAll` must stay empty |
| **Security** | signature tampering, replay outside tolerance, live-mode event, mismatched ownership, closed-wallet purchase attempts, gate bypass attempts |

All E2 tests run against the sandbox account only, with fixture customers (`@example.test`), never real customers.

## 10. Customer Portal configuration (sandbox)
- **Allowed:** update payment method, view invoices, cancel at period end (with a reason survey), switch Plus monthly ↔ annual (proration: create prorations; invoice immediately for upgrades).
- **Not allowed:** quantity changes, pausing, switching to Corporate or Unlimited, promotion codes (deferred).
- **Branding:** Mawica; return URL `/account/wallet`.

## 11. Sandbox security controls
- Runtime key in Key Vault, never in the repo or the client bundle (existing scanners in CI).
- Startup refuses `sk_` keys and live keys. The webhook refuses live-mode events.
- All purchasing gates stay code constants. E2 turns on **only** `checkout` and `premiumPurchases` / `subscriptions` **in the sandbox build**, by a reviewed change.
- Rate limits on Checkout creation. Origin checks on every mutation (existing).
- No card data ever touches Mawica (hosted Checkout and Portal only).

## 12. Emergency shutdown and rollback
| Situation | Action |
|---|---|
| Stop new purchases | revert the gate constants (code change + deploy), or block the Checkout route at the edge (Container Apps ingress rule) |
| Stop entitlement processing | disable the webhook endpoint in the sandbox Dashboard (owner) and keep events: Stripe retries for 3 days; the E1 table replays exactly once |
| Bad catalogue price | deactivate the price in the Dashboard (owner); the app's startup check refuses mismatched prices |
| Data problem | `reconcileAll`; restore runbook (`MAWICA_RESTORE_LOCK`, registry replay); never manual ledger edits |
| Rollback a release | redeploy the previous image; migrations are expand-only (Phase 3 verified), so the previous version runs on the new schema |

## 13. Release boundaries
| Gate | Contents | Exit criteria |
|---|---|---|
| **E2 sandbox testing** | provisioning (once), runtime key, Checkout, webhook adapter, refunds and cancellation adapters, test clocks, reconciliation job; purchasing visible to fixture accounts only | every §9 scenario passes; `reconcileAll` clean; security tests pass; owner review |
| **E3 customer-facing (sandbox)** | purchase UI, Portal links, online refund requests and online deletion behind gates, Terms and refund policy text, email channel decision | legal review of terms and retention (P3-7); accessibility; production blockers (§14) resolved |
| **E4 live** | live keys, live catalogue, live webhook, monitoring, on-call | owner sign-off, accountant and legal sign-off, runbook drills, backup/registry infrastructure live |

## 14. Prerequisites before E2 can start
1. Owner approval of Phase 3G and of E2 itself.
2. Owner creates the two restricted keys with the §3 matrix (the owner enters values in `.env.local` / Key Vault; never shared in chat).
3. Owner decision on immediate vs period-end Stripe cancellation for account deletion (§8).
4. Admin console (staff roles) merged or a minimal staff refund-approval surface approved, so refunds have an authorised actor in sandbox tests.

## 15. GO / NO-GO for E2
**GO to start E2 once the owner approves**, subject to the §14 prerequisites. The entitlement architecture, verified-fact interfaces, refund and deletion workflows, caps, reconciliation and gates are complete and tested locally (Phase 3G report).

**NO-GO for E3 / E4** until the production blockers in the Phase 3G report are resolved:
- independent deletion registry infrastructure
- backup policy
- legal and accounting review of retention
- staff console
- scheduled operational jobs
