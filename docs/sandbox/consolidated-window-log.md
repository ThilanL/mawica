# Consolidated sandbox window log

Text-only evidence for `MAWICA-CONSOLIDATED-SANDBOX-TEST-PLAN.md`: no screenshots, no secrets, ids as suffixes only.

## 0. Pre-window Stripe Dashboard configuration (sandbox `…dpf9`)

Confirmed by the owner on 3 December 2026. Readiness report §2, steps 1–4.

| Step | Item | Recorded value |
|---|---|---|
| 1 | Key A (E2A provisioning key) | Removed; no longer usable |
| 2 | Key S `mawica-sandbox-runtime-staging (Key S)` | Created with the approved matrix:<br>• **Write:** Customers, Checkout Sessions, Subscriptions, Subscription schedules, Customer portal<br>• **Read:** Charges and Refunds (combined), Products, Prices, Invoices, Payment Intents, Disputes, Events<br>• **None:** everything else, including Test clocks and Webhook endpoints<br>Preflight `--staging-key`: pending. |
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
