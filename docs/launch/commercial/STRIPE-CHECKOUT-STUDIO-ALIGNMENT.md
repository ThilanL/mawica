# Stripe Checkout Studio alignment review

Date: 14 December 2026. Branch reviewed: `feature/premium-pass-rc` (working tree as found; other helpers were editing concurrently).
Scope: a read-only comparison of Mawica's Checkout, webhook and Customer Portal code with the owner's Checkout Studio output. No Stripe API calls were made and no Azure resources were touched. Only this file was created.

Authority for what is valid: the installed SDK `node_modules/stripe` 23.2.0 (`VERSION`; OpenAPI `v2602`). Its type declarations are at `node_modules/stripe/cjs/resources/**.d.ts` (there is no `types/` folder in this version). The API version is pinned at `src/lib/stripe.ts:9` (`STRIPE_API_VERSION = "2026-11-18.endive"`) and passed to the client at `src/lib/stripe.ts:23`. `stripe-gateway.ts` does not pin a version itself; it uses `getStripe()` (`src/modules/billing/stripe-gateway.ts:67-73`). Stripe docs were read only to explain what parameters mean.

## 0. Summary

- Both Checkout Session creations already match every Studio setting that matters: hosted page (by default), billing address `auto` (by default), no promotion codes, no phone collection, no automatic tax, AUD catalogue prices. Where Mawica differs, the difference is a deliberate control and should stay.
- Studio's `ui_mode: hosted_page` is valid in this SDK and is already the default. `'hosted'` is not a named value.
- `hosted_web_0001` and origin context `web` are real session parameters in this SDK: `integration_identifier` and `origin_context`. Both are optional, and Mawica does not need either.
- Premium Pass is independent of Plus in code, gates, readiness, data, webhooks and the Portal.
- Nothing in Mawica enforces Australian buyers today. AUD pricing and `billing_address_collection: auto` do not prove a buyer is in Australia. The recommended pre-charge control is a Dashboard Radar rule on card country, which needs no code.
- Webhooks: Mawica handles every Studio event it needs. `payment_intent.succeeded` and `setup_intent.succeeded` are not needed and should not be enabled. Mawica also needs refund, dispute, async-payment and expiry events that Studio does not list.
- Customer Portal: the code always passes an explicit `bpc_…` configuration and never relies on the default.
- **No code change is required for Release A.** One Dashboard caveat could block it: do not turn on a Stripe custom domain for Checkout or the Portal (see §6).

## 1. Checkout Session parameters

There are exactly two `checkout.sessions.create` call sites, and both go through one gateway method:

- Gateway: `src/modules/billing/stripe-gateway.ts:90-92` (`client().checkout.sessions.create(params, { idempotencyKey, timeout })`).
- Premium Pass: parameters at `src/modules/billing/checkout/premium-pass.ts:68-85`; called at `:166` with idempotency key `mawica-checkout-<orderId>` (`:63-65`).
- Plus subscription: parameters at `src/modules/billing/checkout/subscription.ts:67-83`; called at `:190` with idempotency key `mawica-sub-checkout-<checkoutId>` (`:58-60`).

Nothing else creates sessions. The other session calls are retrieve, expire and list.

Tests pin the exact parameter objects: `tests/e2b-b2.test.ts:130-140` uses `toEqual` for Premium Pass, and `tests/e2c-subscriptions.test.ts:91` uses `toMatchObject` for Plus. Any parameter added later needs those tests updated.

### 1.1 Studio settings compared with Mawica

| Studio setting | SDK validation (`cjs/resources/Checkout/Sessions.d.ts`) | Premium Pass (`premium-pass.ts`) | Plus (`subscription.ts`) | Verdict |
|---|---|---|---|---|
| API version `2026-11-18.endive` | Matches the SDK build. | `src/lib/stripe.ts:9` | same | **Aligned.** |
| `POST /v1/checkout/sessions` | `checkout.sessions.create` | `stripe-gateway.ts:91` | same | **Aligned.** |
| `ui_mode: hosted_page` | `UiMode = 'elements' \| 'embedded_page' \| 'form' \| 'hosted_page' \| OtherString` (l.3060). Its documented default is `hosted_page` (l.2406-2408). These four values arrived with the version that added `integration_identifier` (CHANGELOG l.778). **`'hosted'` is not a named value.** Because the type includes `OtherString`, TypeScript would not reject `'hosted'`; the API would. | not sent → `hosted_page` | not sent → `hosted_page` | **Aligned by default.** Adding `ui_mode: "hosted_page"` explicitly is optional and harmless. If anyone adds it, use exactly `hosted_page`, never `hosted`. Not needed. |
| `billing_address_collection: auto` | `'auto' \| 'required'` (l.2448); default `auto` (l.2170-2172). | not sent → `auto` | not sent → `auto` | **Aligned.** `required` is an option for eligibility evidence (§3), not for Release A. |
| Promotion codes disabled | `allow_promotion_codes?: boolean` (l.2156) | `allow_promotion_codes: false` (`:83`) | `false` (`:81`) | **Aligned** (and explicit). |
| Phone collection disabled | `phone_number_collection.enabled` (l.2929-2936); off when omitted | not sent | not sent | **Aligned.** **Must not add.** Mawica sends no phone number to Stripe (owner decision O-7). |
| Automatic tax disabled | `automatic_tax.enabled` (l.2428-2447); off when omitted | not sent | not sent | **Aligned** with manual tax. **Must not add** until GST is confirmed (§3.5). |
| `submit_type: auto` | `'auto' \| 'book' \| 'donate' \| 'pay' \| 'subscribe'` (l.2983). For `auto` or blank, "`pay` is used" (l.2385-2388). | `submit_type: "pay"` (`:82`) | not sent → `auto` | **Premium: differs, keep ours.** It renders the same button as `auto` in payment mode and is pinned by the `toEqual` test. **Plus: aligned.** |
| Integration identifier `hosted_web_0001` | **A real session parameter**: `integration_identifier?: string` (l.2264), "Multiple Checkout Sessions can have the same integration identifier"; echoed on the Session (l.176). Added in SDK CHANGELOG l.773. It is a free-form label for grouping or reporting. It does not change behaviour, pricing or the API version. | not sent | not sent | **Optional.** Not needed for Release A. Adding it would only label sessions with Studio's integration; it would change both tests. If wanted later, add the identical value to both builders. |
| Origin context `web` | **A real session parameter**: `origin_context?: 'mobile_app' \| 'web'` (l.2314-2316, l.2640): "Where the user is coming from. This informs the optimizations that are applied to the session." Echoed at l.217. Added in CHANGELOG l.1125. | not sent | not sent | **Optional.** Mawica purchases start on the web, so `web` would be accurate. Its effect is unspecified "optimizations". Not needed for Release A. Do not add it in the RC freeze. |
| Product catalogue: Stripe catalogue | `line_items[].price` | `line_items: [{ price: o.price.priceId, quantity: 1 }]` (`:72`); the price is resolved by lookup key (`prices.ts:90`) and verified against the configured live id (`readiness.ts:137`) | same (`:71`) | **Aligned.** Mawica uses catalogue Prices, never `price_data`. |
| Products and modes | `mode` | `mode: "payment"`, premium_card AUD 2.99 | `mode: "subscription"`, plus_month AUD 10 and plus_year AUD 60 (`catalogueCodeFor`, `:62-64`) | **Aligned.** |

### 1.2 Mawica parameters with no Studio equivalent (all kept)

| Parameter | Premium Pass | Plus | Verdict |
|---|---|---|---|
| Idempotency-Key per order or attempt | `:166` | `:190` | **Keep.** Retries can never create a second payable session. |
| `customer` (a Mawica-created `cus_…` with the verified email only) | `:73` | `:72` | **Keep.** It ties the session to the wallet. Ownership is checked again at fulfilment (`fulfil.ts:70-78`). |
| `client_reference_id` and `metadata` (`mawica_account_id`, order or attempt id, catalogue code) | `:69, :74-75` | `:68, :73-74` | **Keep.** Used for cross-checks (`premium-pass.ts:88-97`, `subscription.ts:86-95`, `fulfil.ts:72`). |
| `payment_intent_data.metadata` / `subscription_data.metadata` | `:76` | `:75` | **Keep.** The PaymentIntent cross-check is at `fulfil.ts:88-89`; webhook ownership checks are at `handlers.ts:154, 170`. |
| `allowed_payment_method_types: ["card"]` | `:77` | `:76` | **Keep** (§3.2). |
| `adaptive_pricing: { enabled: false }` | `:78` | `:77` | **Keep** (§3.1). |
| `expires_at` = now + 31 min | `:79` (`CHECKOUT_LIFETIME_MS`, `:54`) | `:78` | **Keep.** Stripe's minimum is 30 minutes (SDK l.2258-2260). |
| `success_url` / `cancel_url` to Mawica's own pages | `/account/purchase/success?order=…`, `/account/purchase/cancelled?order=…` (`:80-81`); pages at `src/app/(site)/account/purchase/{success,cancelled}/page.tsx` | `/account/membership?checkout=…` and `&cancelled=1` (`:79-80`); page at `src/app/(site)/account/membership/page.tsx` | **Keep.** Do not add generic or duplicate success pages or routes. Studio's sample URLs must not replace these. |
| Session response checks: host `checkout.stripe.com`, amount, currency, mode, customer, livemode | `:57, :88-97` | `:53, :86-95` | **Keep.** See the custom-domain caveat in §6. |
| `locale` | not sent (browser locale) | not sent | **Aligned with Studio**, which also leaves it unset. No change. |

### 1.3 Parameters not to add

- **`payment_method_types`**: this SDK no longer has it on `SessionCreateParams`. CHANGELOG l.217-218 says "Remove support for `payment_method_types` on `Checkout.SessionCreateParams`", and it now appears only on the Session object (l.242). `allowed_payment_method_types` is its replacement. **Must not add.**
- **`payment_method_configuration`** (l.2333): not used. Combined with the `["card"]` filter it would add nothing. **Do not add.**
- **`customer_email`**: cannot be combined with `customer`, which Mawica already passes. **Must not add.**
- **`customer_update`** (l.2545-2560): not needed. Billing details stay on the session and charge, and the Customer keeps only the verified email (O-7).
- **`automatic_tax`, `tax_id_collection`, `phone_number_collection`, `discounts`, `optional_items`, `consent_collection`, `custom_fields`, `managed_payments`**: none is wanted for this release.

## 2. Premium Pass independence from Plus

Premium Pass does not depend on Plus anywhere. Evidence:

- **Separate builders and checks.** `premium-pass.ts` and `subscription.ts` share only `CHECKOUT_LIFETIME_MS` (`subscription.ts:9`). Each has its own parameters, response check, idempotency prefix and error codes.
- **Separate gates.** A new premium sale needs `premiumCheckoutOpen` (`purchase-gate.ts:79-83`); a new Plus sale needs `subscriptionCheckoutOpen` (`:86-90`). Existing-subscriber management and the Portal need `subscriptionManagementOpen` (`:73-76`). The premium route never checks a Plus gate (`src/app/api/billing/checkout/premium-pass/route.ts:11-23`).
- **Separate production readiness.** `PRODUCT_CODES.premium = ["premium_card"]` and `subscriptions = ["plus_month", "plus_year"]` (`readiness.ts`, `PRODUCT_CODES`). `productionProductVerified("premium")` (`readiness.ts:137`) never reads the Plus prices. The `readiness.ts` header (item 2) says so.
- **Separate data.** Premium uses `BillingOrder` rows with kind `PREMIUM_PASS` (`premium-pass.ts:153-158`); Plus uses `SubscriptionCheckout` and `BillingSubscription` (`subscription.ts:146-149`).
- **Separate webhook routing.** Checkout events go to the subscription path only when `hasSubscriptionCheckout` matches (`handlers.ts:113`), and to the premium path only when `hasCheckoutOrder` matches (`:124`). Fulfilment insists on `mode === "payment"`, kind `PREMIUM_PASS`, amount 299 AUD and the premium lookup key (`fulfil.ts:71, 83-86`).
- **Infra.** `prod.sh:257` refuses a Portal configuration unless the Plus prices are given too, so the Portal cannot be wired for a Premium-only release.
- **Portal.** Premium Pass needs no Portal; the Portal is Plus-only (§5).

Note: every `PAYMENT_GATES` constant in `src/modules/billing/flags.ts:6-21` is `false` in this working tree. Turning them on is a separate reviewed gate-flip, outside this review.

## 3. Adaptive Pricing, payment methods and Australian eligibility

### 3.1 Adaptive Pricing

- Mawica sends `adaptive_pricing: { enabled: false }` on both session types (`premium-pass.ts:78`, `subscription.ts:77`). The SDK says it otherwise "Defaults to your dashboard setting" (l.2417). The session parameter therefore wins whatever the Dashboard says, and the Dashboard toggle is only a second layer. The owner switched it off in the sandbox on 3 December (`MAWICA-BILLING-OWNER-ACTION-CHECKLIST.md` §D, "Recorded" table).
- Leaving it off is correct. With Adaptive Pricing on, Stripe chooses a local presentment currency "based on location" and adds a 2–4% conversion fee for the customer (Stripe docs, Adaptive Pricing, hosted page). The verification code expects AUD: the session amount and currency (`premium-pass.ts:93`, `subscription.ts:91`) and the PaymentIntent and charge amounts (`fulfil.ts:83-93`).
- **Live Dashboard:** set Adaptive Pricing off in live mode too. This is belt and braces; it is not blocking because the session parameter already forces it off.

### 3.2 Payment methods (dynamic or explicit, and wallets)

- Mawica uses `allowed_payment_method_types: ["card"]`. In this SDK that is "a filter on the dynamically computed set of eligible payment methods rather than an explicit static list" (l.2157-2164). So Stripe's dynamic payment methods still apply, and the Dashboard payment-method settings decide what is eligible. Mawica then narrows the result to `card`.
- Consequences:
  - Cards must be enabled in the live Dashboard, or the session has nothing to offer.
  - Apple Pay and Google Pay are card-based wallets and stay possible when they are enabled in the Dashboard. Hosted Checkout needs no domain registration for them. Confirm they render in the live smoke test; they are not required for launch.
  - **Link is its own type (`link`) and is excluded.** BNPL, bank debits and other asynchronous methods are excluded too. That keeps `checkout.session.completed` effectively always `paid` for Premium, which is the E2B D-4 design.
- Studio's default (all dynamic methods) would let in asynchronous methods and Link. **Keep ours.** Adding `link` later is an owner choice. It has to be added in both builders and both tests, and the async events in §4 are already handled.

### 3.3 Why AUD and `billing_address_collection: auto` do not prove an Australian buyer

- **AUD currency** only says what is charged. Any card from any country can pay in AUD; the issuer converts. With Adaptive Pricing off, foreign buyers simply see AUD.
- **`billing_address_collection: auto`** lets Checkout collect only what the payment method needs. For cards that is often just country and postcode, and sometimes nothing beyond the card itself. Even `required` collects an address that the buyer types themselves; it is not verified.
- **A Mawica account** is not location-bound. Sign-in asks only for confirmation of age and terms (`src/app/api/auth/[...all]/route.ts:24, 74`; `SignInForm.tsx:34-57`). There is no IP or geo check.
- **The Stripe account checks** are about Mawica's own account, not the buyer. `readiness.ts:115` checks that the Stripe account is `country === "AU"` and `default_currency === "aud"`.

### 3.4 What Mawica enforces today

- **No buyer-country rule anywhere in code.** A search of `src/` for `country`, `customer_details`, `billing_details` and `card.country` finds no billing logic beyond `readiness.ts:115`. Fulfilment (`fulfil.ts:81-98`) checks amount, currency, line items, PaymentIntent and charge, but no country.
- `MAWICA-COUNTRY-LAUNCH-ELIGIBILITY.md` (the copies in `mawica-web` and `mawica-rc-premium` are identical) is a legal and marketing review. It recommends "market now: Australia" (§1) and a possible terms clause saying the service is aimed at Australian users. It defines no technical control.
- The terms preserve Australian Consumer Law rights and mention buyers outside Australia (`src/app/(site)/terms/page.tsx:189-193`). Selling to non-Australians is therefore not prohibited by the terms.

### 3.5 Options

| Option | Where | Blocks before charge? | Notes |
|---|---|---|---|
| A. Adaptive Pricing off (done) | code + Dashboard | n/a | Keeps AUD only. It does not restrict who pays. |
| B. Radar rule, e.g. `Block if :card_country: != 'AU'` (optionally also `:ip_country:`) | Dashboard, no code | **Yes** | The strongest practical signal: card country is the issuer's country, and it also applies to Apple Pay and Google Pay. Caveats: it applies to every charge on the account, including Plus renewals. Custom block rules may need Radar for Fraud Teams on the account; confirm in the Dashboard. It can wrongly refuse Australians who hold foreign-issued cards. Test it in the sandbox first. |
| C. `billing_address_collection: "required"` + a webhook-side country check | code (both builders and tests, plus fulfilment) | **No** | A webhook check runs after the money is taken, so it can only flag or refund, never prevent. The address is self-declared. Its real value is as **residency evidence for GST** (a billing address plus card country). That depends on the pending tax decision. |
| D. Record `charge.payment_method_details.card.country` and `customer_details.address.country` on the payment | code + schema | No | Evidence only. The charge is already fetched with `latest_charge` expanded (`stripe-gateway.ts:94`), so no extra Stripe call is needed. |

**Recommendation.**

- Release A ships with A as-is.
- The owner decides on B (a Dashboard Radar rule) before opening sales if "Australian-only paid" must be enforced rather than just stated. It needs no code and does not block the RC build.
- Defer C and D until the business and GST position is confirmed. If the tax adviser needs residency evidence, implement D (and C if asked) for Release B or a point release.
- Tax stays manual: no `automatic_tax` and no `tax_id_collection`.

## 4. Webhooks

### 4.1 What Mawica handles

- The endpoint is `src/app/api/stripe/webhook/route.ts`. Dispatch is in `src/modules/billing/webhook/handlers.ts`.
- The supported list (`handlers.ts:67-91`) has 23 types. 15 have real handlers (`:233-251`):
  - Checkout: `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed`, `checkout.session.expired` (`:239-244`; `checkoutSession` at `:108-134`)
  - Subscriptions: `customer.subscription.created`, `.updated`, `.deleted` (`:236`; `:150-162`)
  - Invoices: `invoice.paid`, `invoice.payment_failed` (`:237`; `:165-184`)
  - Refunds: `charge.refunded`, `refund.created`, `refund.updated` (`:233`; `:191-215`)
  - Disputes: `charge.dispute.created`, `.updated`, `.closed` (`:234`; `:218-231`)
- The other 8 are deferred no-ops that only check ownership (`:96-100`): `invoice.finalized`, `invoice.voided`, `invoice.marked_uncollectible`, `invoice.overdue`, `credit_note.created`, `radar.early_fraud_warning.created`, `customer.updated`, `customer.deleted`.
- Any other type is stored as `IGNORED` / `UNSUPPORTED_TYPE` in `StripeEvent` (`process.ts:56-61`). It costs a delivery and a database row, with no effect.
- The only documented enabled-events list is the staging endpoint's, in `MAWICA-BILLING-OWNER-ACTION-CHECKLIST.md:300-308`: exactly the 15 handled types, API version `2026-11-18.endive`. No `enabled_events` list exists in `infra/` or `scripts/`; endpoints are created in the Dashboard only.

### 4.2 Studio's recommended set compared with Mawica

| Studio event | Handled? | Needed? | Verdict |
|---|---|---|---|
| `checkout.session.completed` | Yes (`handlers.ts:108`) | A and B | **Enable.** |
| `invoice.paid` | Yes (`:165`) | B | **Enable for B.** Renewals and grace recovery. |
| `invoice.payment_failed` | Yes (`:165`) | B | **Enable for B.** Grace and suspension. |
| `customer.subscription.created` | Yes (`:150`) | B | **Enable for B.** |
| `customer.subscription.updated` | Yes (`:150`) | B | **Enable for B.** Covers cancel at period end from the app or the Portal (`subscriptions/adapter.ts:115`). |
| `customer.subscription.deleted` | Yes (`:150`) | B | **Enable for B.** Subscription ENDED. |
| `payment_intent.succeeded` | **No** (unsupported) | No | **Do not enable.** Premium payment is verified from the re-fetched session with its PaymentIntent and charge expanded (`stripe-gateway.ts:94`, `fulfil.ts:81-98`); Plus payment comes through `invoice.paid`. It would only add `UNSUPPORTED_TYPE` rows. |
| `setup_intent.succeeded` | **No** (unsupported) | No | **Do not enable.** Mawica never uses setup mode. Portal payment-method updates are managed by Stripe and need no Mawica action. |

### 4.3 Events Mawica needs that Studio does not list

| Event | Release | Why |
|---|---|---|
| `checkout.session.expired` | A, B | Closes PENDING orders and OPEN attempts (`fulfil.ts:160`). The sweeps are a backstop, not a replacement. |
| `checkout.session.async_payment_succeeded` / `_failed` | A, B | Cards only, so these should not fire. They are handled and harmless, and they protect the design if a delayed method is ever allowed. Keep them enabled, as on staging. |
| `charge.refunded`, `refund.created`, `refund.updated` | A, B | Refund completion and failure for staff-approved refunds, and visibility of Dashboard refunds (`finance.ts`). |
| `charge.dispute.created`, `.updated`, `.closed` | A, B | Dispute mirror, so a disputed order shows as DISPUTED. |

Deferred types (`invoice.finalized`, `invoice.voided`, `invoice.marked_uncollectible`, `invoice.overdue`, `credit_note.created`, `radar.early_fraud_warning.created`, `customer.updated`, `customer.deleted`) have no effect today. **Do not enable** them: they add noise only. Stripe emails early fraud warnings separately.

### 4.4 Live endpoint: exact enabled events (one endpoint, no new endpoint)

Use one live endpoint at `https://www.mawica.com/api/stripe/webhook` with API version `2026-11-18.endive`. At Release B, edit the same endpoint's event list. Do not create a second endpoint, which would need a second signing secret.

**Release A (Premium Pass), 10 events:**

```
checkout.session.completed
checkout.session.async_payment_succeeded
checkout.session.async_payment_failed
checkout.session.expired
charge.refunded
refund.created
refund.updated
charge.dispute.created
charge.dispute.updated
charge.dispute.closed
```

**Release B (Plus) adds 5, for 15 in total, identical to the staging list:**

```
customer.subscription.created
customer.subscription.updated
customer.subscription.deleted
invoice.paid
invoice.payment_failed
```

Enabling the five Plus events early would be harmless: subscriptions that are not Mawica's go to the deferred path (`handlers.ts:153-154, 168-171`). Adding them at B keeps the Release A log clean. Never enable `payment_intent.*`, `setup_intent.*` or "all events".

## 5. Customer Portal (Plus only)

### 5.1 How the code uses it

- `createOwnPortalSession` (`src/modules/billing/subscriptions/manage.ts:166-186`) reads `STRIPE_PORTAL_CONFIGURATION_ID` (`:167`). It refuses anything that is not `bpc_[A-Za-z0-9]{8,64}` with `PORTAL_UNAVAILABLE` (`:168`).
- It always passes `configuration` explicitly, with `return_url = <site>/account/membership` (`:180`). **It never relies on the account's default configuration.**
- It accepts only a URL starting with `https://billing.stripe.com/` for the caller's own customer and mode (`:182`).
- The route `POST /api/billing/portal` (`src/app/api/billing/portal/route.ts:9-16`) is gated by `subscriptionManagementOpen`. It stays available when the kill switch closes new sales.
- Infra wires the id only with live billing and with the Plus prices (`infra/production/prod.sh:232, 256-257`; `infra/production/app.json`, env `STRIPE_PORTAL_CONFIGURATION_ID`).
- **Premium Pass needs no Portal.** For Release A, leave `STRIPE_PORTAL_CONFIGURATION_ID` unset (`none`).

### 5.2 Live configuration for Release B

The live configuration is a live-mode object with its own `bpc_…` id. The sandbox id does not carry over. Prefer a **dedicated** configuration over editing the default, since the code names it explicitly.

Field names below are from `node_modules/stripe/cjs/resources/BillingPortal/Configurations.d.ts`.

| Feature (`features.*`) | Setting |
|---|---|
| `payment_method_update.enabled` | **true** |
| `invoice_history.enabled` | **true** |
| `customer_update.enabled` / `allowed_updates` (`'address' \| 'email' \| 'name' \| 'phone' \| 'shipping' \| 'tax_id'`, l.452) | **true**, with `allowed_updates: ["address", "name"]`. Exclude `email`, because Mawica sets the Customer email to the verified sign-in email (O-7) and `customer.updated` is a no-op. Exclude `phone` (no phone collection), `shipping`, and `tax_id` (tax pending). **This changes earlier owner decision D-2** (customer information off, `MAWICA-BILLING-OWNER-ACTION-CHECKLIST.md:119`); the owner should confirm it. |
| `subscription_cancel.enabled` / `mode` / `proration_behavior` (l.469-470) | **true**, `mode: "at_period_end"`, `proration_behavior: "none"`; cancellation reason optional. **This also reverses D-2** (cancel off). The code handles it: `cancel_at_period_end` or `cancel_at` becomes CANCELLATION_SCHEDULED (`subscriptions/adapter.ts:115-118`; master plan l.166, l.240). |
| `subscription_update.enabled` | **false**. This disables plan switching, quantity and promotion-code changes (`default_allowed_updates`, `products`). Switching runs in Mawica only (master plan l.279). |
| `subscription_pause.enabled` (l.340) | **false** |
| `login_page.enabled` | **false**. Only Mawica opens Portal sessions. |
| `default_return_url` | empty. Mawica sends `return_url` on every session. |
| `business_profile` privacy and terms URLs | `https://www.mawica.com/privacy`, `https://www.mawica.com/terms` |

## 6. Changes recommended

| # | Change | Release | Code or Dashboard | Blocks Release A? |
|---|---|---|---|---|
| 1 | Keep both session builders unchanged. Do **not** add `payment_method_types` (removed from this SDK), `ui_mode: "hosted"`, `automatic_tax`, `phone_number_collection`, `customer_email`, or Studio's generic success URL. | A, B | none | No |
| 2 | Live Dashboard: Cards on; Adaptive Pricing off; no BNPL or bank debits needed. Apple Pay and Google Pay may stay on (they are card wallets); Link is filtered out by code. | A | Dashboard | No (the code already forces card-only and Adaptive Pricing off) |
| 3 | **Do not enable a Stripe custom domain for Checkout or the Portal.** Mawica accepts only `checkout.stripe.com` (`premium-pass.ts:57, 95`; `subscription.ts:53, 93`) and `billing.stripe.com` (`manage.ts:182`). With a custom domain, every checkout would fail as `PROVIDER_RESPONSE_INVALID` and the session would be expired. | A, B | Dashboard (stay off) | **Yes, if it were turned on.** Otherwise no. |
| 4 | Create the single live webhook endpoint with the 10 Release A events (§4.4) and API version `2026-11-18.endive`. Do not enable `payment_intent.succeeded`, `setup_intent.succeeded` or the deferred types. | A | Dashboard | **Yes.** Fulfilment depends on it. |
| 5 | Add the 5 Plus events to the same endpoint. | B | Dashboard | No |
| 6 | Owner decision: Radar rule `Block if :card_country: != 'AU'` (test in the sandbox; check Radar plan availability; it also affects Plus renewals). | A (owner's call) | Dashboard | No (policy choice; recommended before opening sales if AU-only must be enforced) |
| 7 | Residency evidence: record card country and billing-address country on the payment; optionally `billing_address_collection: "required"` in both builders and tests. | B or later, after GST advice | Code + schema | No |
| 8 | Manual tax stays: no `automatic_tax` and no `tax_id_collection` until the GST position is confirmed. | A, B | none | No |
| 9 | Live Portal configuration per §5.2; owner confirms reversing D-2 (customer address and name update, cancel at period end); set `STRIPE_PORTAL_CONFIGURATION_ID=bpc_…` via `prod.sh` together with the Plus prices. | B | Dashboard + infra env | No (`none` for Release A) |
| 10 | Optional: add `integration_identifier: "hosted_web_0001"` and/or `origin_context: "web"` to both builders and tests, for Stripe-side grouping only. | post-B | Code | No. Not recommended during the RC freeze. |
