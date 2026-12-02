# Mawica: E2B Premium Pass sandbox purchase, implementation plan

| | |
|---|---|
| Status | **Plan only (owner-approved for assessment and planning, 2 December 2026). Nothing implemented.** No customer, Checkout Session or payment exists. All gates are off. |
| Baseline | `feature/stripe-e2-sandbox-integration` at `6e357e7` (E2A). Sandbox `acct_1UenarLaifZsdpf9`. Catalogue provisioned and verified. Key A expired. E1 key active. Key B created, not configured. |
| Scope | **One product:** Mawica Premium Pass, AUD 2.99, one-time, hosted Checkout, **sandbox only**. Plus subscriptions, Portal, refunds and disputes are later E2 steps. |
| Principle | **No parallel entitlement system.** A paid order becomes passes only through Phase 3A `grantPremiumPasses` (ledger `CreditGrant` + `PremiumPass`). The redirect never grants anything; only a verified Stripe fact does. |

## 0. What already exists (reused, not rebuilt)
| Piece | Where | Role in E2B |
|---|---|---|
| `BillingOrder` (kind, catalogueCode, amountTotal, currency, status PENDING/PAID/FAILED/EXPIRED/…, `@@unique([accountId, idempotencyKey])`, `requestHash`, unique `stripeCheckoutSessionId` and `stripePaymentIntentId`, `intentRef`, `intentExpiresAt`, `fulfilledAt`, `livemode`) | `prisma/schema.prisma` (E1) | the internal order |
| `BillingCustomer` (one per wallet per mode, unique `stripeCustomerRef`) | E1 | customer mapping |
| `BillingPayment` (unique `stripeChargeId`, amounts in cents) | E1 | settled payment record |
| `StripeEvent` exactly-once claim, per-object advisory lock, ordering hints | `billing/webhook/process.ts` | unchanged |
| Signature verification (raw body, capped, 300 s tolerance, live and Connect refused) | `billing/webhook/verify.ts`, `api/stripe/webhook/route.ts` | unchanged |
| Handler contract (re-fetch, compare-and-set, business-key idempotency, throw to retry, gate-aware) | `billing/webhook/handlers.ts` | E2B implements four handlers under it |
| `resolveOwnership` (customer → BillingCustomer → wallet; metadata `mawica_account_id` cross-check) and `getOwnBillingCustomer` | `billing/ownership.ts` | ownership |
| `grantPremiumPasses` (requires order PAID, not live; grantKey `purchase:<order>:<n>`; 7-day earmark from `intentRef`) | `wallet/passes.ts` | **the only** crediting path |
| `intentRefFor(accountId, publishKey)` and the spend order (earmarked pass, then plan premium, then general pass) | `wallet/engine.ts` | card-specific purchase |
| `assertWalletOpen` / `AccountClosedError`; `openResolution(PAYMENT_AFTER_CLOSURE)` | engine, `account/resolutions.ts` | closed wallets |
| Restore lock (`MAWICA_RESTORE_LOCK`) | `account/restore-lock.ts` | blocks purchases during restore |
| Catalogue (`premium_card`, lookup key `mawica_premium_card_aud_v1`, 299 aud) | `billing/catalogue.ts` | price source of truth |
| Gates `checkout`, `premiumPurchases` (code constants, false) | `billing/flags.ts` | both must be open |
| 402 `INSUFFICIENT_PREMIUM_CREDITS` from publish | `api/cards/route.ts` | purchase entry point |

**Discrepancy to fix:** the E2 plan says metadata key `mawica_account_ref`, but `ownership.ts` checks `mawica_account_id`. E2B uses **`mawica_account_id`**, matching the code, and the plan text will be corrected.

## 1. Local transition from E1 to Key B (owner-run; nothing automatic)
**When:** at the start of phase B5 (the sandbox end-to-end run). Phases B1–B4 need no live key; they use a fake Stripe adapter.

1. **Back up** the current file (it keeps the E1 value for rollback). `.env*` is git-ignored; the file is owner-only:
   ```bash
   cd /Users/thilanh/Projects/mawica-web && cp -p .env.local .env.local.e1-rollback && chmod 600 .env.local.e1-rollback
   ```
2. **Replace only the `STRIPE_SECRET_KEY` line**, using hidden input. The value never appears on screen or in shell history:
   ```bash
   cd /Users/thilanh/Projects/mawica-web && read -rs "K?Paste Key B (hidden): " && echo && K="$K" node -e 'const fs=require("fs");const k=process.env.K.trim();if(!/^rk_test_[A-Za-z0-9]{16,255}$/.test(k)){console.error("refused: not a restricted test key");process.exit(2)}const s=fs.readFileSync(".env.local","utf8");if(!/^STRIPE_SECRET_KEY=.*$/m.test(s)){console.error("no STRIPE_SECRET_KEY line");process.exit(2)}fs.writeFileSync(".env.local",s.replace(/^STRIPE_SECRET_KEY=.*$/m,"STRIPE_SECRET_KEY="+k),{mode:0o600});console.log("replaced")'; unset K
   ```
3. **Verify (B0 adds a `--runtime` mode to the preflight).** It confirms `STRIPE_SECRET_KEY` is now on dpf9 and has exactly Key B's matrix. Key B must show Customers and Checkout Sessions allowed; the E1 key does not. The existing catalogue check must still report 3 MATCH with Key B, since Key B has Prices: Read.
4. **Rollback** (any time):
   ```bash
   cd /Users/thilanh/Projects/mawica-web && cp -p .env.local.e1-rollback .env.local && chmod 600 .env.local
   ```
   Then restart `next dev`. With the E1 key, every Checkout and customer call is refused by Stripe (403), and the gates are off anyway. After E2B is accepted, the owner deletes `.env.local.e1-rollback`.

**Rules:**
- The app still refuses `sk_`, live and organization keys (unchanged).
- Key B never goes into git, reports or chat.
- Key B is never placed in Azure until E3 is approved.

## 2. Authenticated Checkout Session creation
**New route:** `POST /api/billing/checkout/premium-pass` (Route Handler; the Next.js docs in `node_modules/next/dist/docs/` are read before writing it, as `AGENTS.md` requires).

**Request:** a header `Idempotency-Key` (16–80 chars, same regex as the other routes), and a body validated by zod (strict, unknown keys refused):
```json
{ "purpose": "general" | "card", "publishKey": "<the card publish Idempotency-Key>" }
```
`publishKey` is required only when `purpose = "card"`. Quantity is fixed at 1; there is no price, amount, currency, product or customer field.

**Guards, in order (any failure returns a short code and no Stripe call):**
1. `isPaymentGateOpen("checkout") && isPaymentGateOpen("premiumPurchases")`, else **404** (the route does not exist to customers).
2. `PAYMENT_GATES.livePayments === false`, and `resolveStripeApiConfig()` must be a restricted **test** key, else 503.
3. Restore lock not set, else 503.
4. Same-origin check (existing helper used by the other mutating routes).
5. A valid session (Better Auth), else 401. The user comes **only** from the session.
6. Rate limit: 10 creations per user per hour (existing `RateLimit` table), else 429.
7. Wallet open (`assertWalletOpen`) and no pending account deletion, else 409 `ACCOUNT_CLOSED`.
8. Pending-order cap: at most 3 `PENDING` premium orders per wallet, else 409 `TOO_MANY_PENDING_ORDERS`.

**Flow:**
- **Step A, DB transaction 1:** lock the wallet; `requestHash = sha256(canonical body)`.
  - If an order with `(accountId, idempotencyKey)` already exists:
    - different hash → 422 `IDEMPOTENCY_KEY_REUSED`
    - PENDING with an open session → return its Checkout URL (re-retrieved, §6)
    - PAID → 409 `ALREADY_PAID` with the order id
    - EXPIRED or FAILED → 409 asking the client to start again with a new key
  - Otherwise insert `BillingOrder`:
    - kind `PREMIUM_PASS`, catalogueCode `premium_card`, quantity 1, livemode false, status PENDING
    - `amountTotal` and `currency` copied from the **server-resolved** price (§3)
    - `stripePriceId`, the purpose, and `intentRef` (for `card` = `intentRefFor(accountId, publishKey)`, computed on the server)
- **Step B:** ensure the Stripe Customer (§5), outside any DB transaction.
- **Step C:** create the Checkout Session (§6), outside any DB transaction. Stripe `Idempotency-Key` = `mawica-checkout-<orderId>`.
- **Step D, DB transaction 2:** compare-and-set `stripeCheckoutSessionId` and `checkoutExpiresAt` on the PENDING order (`WHERE stripeCheckoutSessionId IS NULL`).
  - If another request won, return its session. The losing session is expired best-effort, and the sweep (§11) expires any leftover.

**Response:** `201 { orderId, checkoutUrl }`. The client navigates to `checkoutUrl`, which must be `https://checkout.stripe.com/…`; the client refuses any other host.

## 3. Server-side price resolution (AUD 2.99)
`resolveCataloguePrice("premium_card")` → `prices.list({ lookup_keys: ["mawica_premium_card_aud_v1"], active: true, expand: ["data.product"] })` with Key B.

**It must hold all of the following** (else 503 `CATALOGUE_UNAVAILABLE` and no order is created):
- exactly one price
- `unit_amount = 299` and `currency = "aud"`, both equal to the catalogue entry
- `type = "one_time"`, `active`, `livemode = false`
- `product.id = "mawica_premium_pass"`, product active
- metadata `mawica_catalogue_code = "premium_card"`

**Caching and failure:**
- Cache in memory for 5 minutes, per process, keyed by lookup key. The cache holds IDs and amounts only, and is re-validated at fulfilment (§8).
- No fallback price, no client-supplied price and no hard-coded price ID.

## 4. Internal order and payment lifecycle
| Status | Entered by | Effects |
|---|---|---|
| `PENDING` | route Step A | none |
| `PAID` | verified fulfilment (§8): compare-and-set `PENDING → PAID` (also accepted from `EXPIRED`, see below) | `BillingPayment` row; `grantPremiumPasses` (same transaction) |
| `EXPIRED` | `checkout.session.expired` (verified), or the sweep finding the session expired and unpaid | none |
| `FAILED` | `checkout.session.async_payment_failed` (verified), or a completed session whose PaymentIntent is not succeeded | none |
| `REFUNDED` / `PARTIALLY_REFUNDED` / `DISPUTED` | later E2 refund and dispute steps (3F services) | existing |

**Transition rules:**
- Allowed forward-only: `PENDING → PAID | EXPIRED | FAILED`, plus `EXPIRED → PAID` and `FAILED → PAID`.
- The last two are a safety valve: money actually received is never ignored. Stripe can, rarely, complete payment on a session we already saw expire.
- `PAID` never moves back to an unpaid status. Enforced in code (compare-and-set) **and** by a database trigger (§17).

## 5. Stripe Customer creation and reuse
`ensureBillingCustomer(userId)` resolves the wallet from the **session user only**, via `getOwnBillingCustomer`.

1. **Mapping exists:** return it. Mismatched mode is refused.
2. **No mapping:** `customers.create` with Key B and Stripe `Idempotency-Key` = `mawica-customer-<accountId>-test`.
   - `metadata = { mawica_account_id: <wallet id> }`. No name, address or email in metadata. Description: "Mawica wallet".
   - Then `INSERT … ON CONFLICT (accountId, livemode) DO NOTHING`.
   - **On a conflict** (concurrent first purchase): use the stored mapping. The extra Stripe Customer is recorded as an orphan in the log (id only), and reconciliation reports Stripe customers with `mawica_account_id` metadata but no mapping (Customers: Read).
3. **Deleted accounts:** a closed wallet never reaches this step (§2 guard 7). A re-registered person gets a new wallet and a new Customer, and the old Customer is never looked up by email.
4. **Email:**
   - The Customer is created **without** an email. Checkout collects the email for the receipt on Stripe's page.
   - Decision **D-2**, recommended for E2B: no email stored at Stripe by Mawica. Whether Checkout then saves the collected email onto the Customer is verified in the sandbox and documented. Production receipts are an E3 decision.

## 6. Hosted Checkout integration
**`checkout.sessions.create`:**
| Parameter | Value |
|---|---|
| `mode` | `payment` |
| `line_items` | `[{ price: <resolved price id>, quantity: 1 }]`. Quantity is not adjustable. |
| `customer` | mapped `cus_…` |
| `client_reference_id` | order id |
| `metadata` | `{ mawica_account_id, mawica_order_id, mawica_catalogue_code: "premium_card" }` |
| `payment_intent_data.metadata` | same three keys (so the PaymentIntent and Charge carry them) |
| `payment_method_types` | `["card"]` (E2B: synchronous only; async methods are a later decision) |
| `currency` | not set; it comes from the AUD price. Adaptive Pricing stays off. |
| `expires_at` | now + 30 minutes (Stripe's minimum), so abandoned orders close quickly |
| `success_url` | `${SITE}/account/purchase/success?order=<orderId>` (no session id needed; the page reads the order through the owner-only API) |
| `cancel_url` | `${SITE}/account/purchase/cancelled?order=<orderId>` |
| `submit_type` | `pay` |
| `automatic_tax` | not enabled (approved: no tax collection) |
| `allow_promotion_codes` | false |

**Resume:** for a PENDING order, `checkout.sessions.retrieve(id)`. If `status = "open"`, its `url` is returned again; if expired, the order moves to EXPIRED.

## 7. Webhook signature verification and event processing
**Unchanged:**
- the endpoint `/api/stripe/webhook`
- signature verification over the raw bytes (300 s tolerance)
- refusal of live and Connect events
- the `StripeEvent` claim and per-object lock

**E2B replaces the deferred no-op for four types** with real handlers. All other types stay deferred.

| Event | Handler |
|---|---|
| `checkout.session.completed` | `fulfilCheckoutSession` (§8) |
| `checkout.session.async_payment_succeeded` | `fulfilCheckoutSession` (same function; idempotent) |
| `checkout.session.async_payment_failed` | `failCheckoutSession`: re-fetch; if not paid, PENDING → FAILED |
| `checkout.session.expired` | `expireCheckoutSession`: re-fetch; if `status = expired` and unpaid, PENDING → EXPIRED |

**Handler rules:**
- Each handler re-fetches the session with Key B (Checkout Sessions: Read, expanding `payment_intent` and `line_items`) with an **8-second timeout and 1 retry**. That keeps it inside the 15-second processing transaction; on timeout it throws and Stripe retries.
- A session that is not `mode = payment`, or not ours (no matching order), returns `IGNORED` with outcome `NOT_MAWICA_ORDER`, and nothing is granted.

**Local listener for E2B:**
```bash
stripe listen --events checkout.session.completed,checkout.session.async_payment_succeeded,checkout.session.async_payment_failed,checkout.session.expired --forward-to localhost:3000/api/stripe/webhook
```
The signing secret already matches (`STRIPE-E2-PREFLIGHT.md` §5).

## 8. Payment verification before crediting
`fulfilCheckoutSession(tx, sessionId)` grants **only if every check passes**. Any failure ends with no grant:
- a **mismatch** returns `IGNORED` with a specific outcome (for example `AMOUNT_MISMATCH`) and writes an audit log
- a **transient** error throws, so Stripe retries

1. The order exists with `stripeCheckoutSessionId = session.id`. It is locked `FOR UPDATE` **after** the wallet, in the global lock order: wallet first, then order and grants.
2. `session.client_reference_id === order.id` and `session.metadata.mawica_order_id === order.id`.
3. `resolveOwnership(session)` is `owned`, and its `accountId === order.accountId`. The Customer must be the wallet's mapped Customer.
4. `session.mode = "payment"`, `session.status = "complete"`, `session.payment_status = "paid"`, `session.livemode = false`.
5. `session.amount_total === order.amountTotal === 299` and `session.currency === order.currency === "aud"`.
6. Line items: exactly one, with `price.id === order.stripePriceId`, `quantity = 1`, `price.lookup_key = mawica_premium_card_aud_v1`.
7. PaymentIntent: `status = "succeeded"`, `amount_received = 299`, `currency = "aud"`, customer equal, metadata order id equal.
8. Charge (`payment_intent.latest_charge`): `paid`, `captured`, amount 299 aud, `livemode = false`.

**If all pass** (same transaction):
- order compare-and-set to `PAID` with `stripePaymentIntentId`, `paidAt` (= the charge's `created`) and `lastStripeEventAt`
- `BillingPayment` upsert keyed by `stripeChargeId` (amount, currency, `paidAt`). Fee and net stay null: Key B has no balance-transaction access, and finance actuals come later.
- `grantPremiumPasses(tx, { orderId, paidAt, actor: SYSTEM "stripe-webhook" })`

**Closed wallet** (deleted between checkout and payment):
- order → PAID (the money is real), but **no pass is granted** (`assertWalletOpen` fails, so the grant is skipped)
- `openResolution(PAYMENT_AFTER_CLOSURE, dedupe "after_closure:order:<id>", amountMinor 299)`, so finance refunds it under the 3F manual process
- outcome `PAID_AFTER_CLOSURE`

## 9. Exactly-once crediting
These layers are independent; each alone prevents a second pass:
1. `StripeEvent` primary key: the same event is processed once, and redeliveries are duplicates.
2. Order compare-and-set `PENDING|EXPIRED|FAILED → PAID`: a second, different event for the same order (`completed` and `async_payment_succeeded`, or a sweep) finds `PAID` and only re-runs the idempotent grant.
3. `grantPremiumPasses` grantKey `purchase:<order>:1` is unique per wallet (existing constraint), so a repeated call creates nothing.
4. `PremiumPass @@unique([orderId, ordinal])`.
5. Database trigger (§17): `PAID` cannot revert, and an order's pass count can never exceed its quantity (reconciliation also checks this).

**Proven by tests:**
- replayed event
- two different events for the same session
- webhook plus sweep at the same time
- 10 concurrent deliveries
- crash after the grant but before the event commit (everything rolls back, then the retry succeeds)

## 10. Seven-day card reservation and general-credit fallback (unchanged rules)
**Card purchase** (`purpose = "card"` from the publish flow):
- `intentRef = intentRefFor(accountId, publishKey)`, computed on the server from the customer's own publish Idempotency-Key.
- On fulfilment, `grantPremiumPasses` earmarks the pass for 7 days from `paidAt`.
- When the customer retries the same publish (same key), `pickPass` uses the earmarked pass first.

**After 7 days**, or after `releaseEarmark`, the pass is general: it is used oldest-first by any premium send, after plan premium allowances (existing order).

**General purchase** (`purpose = "general"`): no `intentRef`, so the pass is general immediately.

**Not changed:**
- the spend order
- the hold, redeem and release rules (3A/3E)
- scheduled-delivery revalidation (3E)
- the voluntary 14-day refund rules for unused passes (3F)

## 11. Successful, cancelled, failed and abandoned payments
| Situation | What happens | Customer sees |
|---|---|---|
| Paid | webhook verifies and grants (§8) | success page: "Processing…" until the order is PAID, then "1 premium pass added" (polls the owner-only status API, §14) |
| Card declined or 3DS failed | stays inside Stripe Checkout (customer can retry); no Mawica change | Stripe's message |
| Cancelled ("back" on Checkout) | order stays PENDING; session open until `expires_at` | cancel page: "No payment was taken." with "Try again" (resumes the same session if open) |
| Abandoned | `checkout.session.expired` after 30 min → EXPIRED | nothing; a new purchase starts a new order |
| Webhook missed or delayed | **sweep** `reconcilePendingCheckoutOrders` (every 5 minutes once jobs exist; runnable by script in E2B): for each PENDING order older than 5 minutes, re-retrieve the session; complete and paid → `fulfilCheckoutSession`; expired → EXPIRED | success page eventually shows the pass |
| Async failure (not reachable with card-only, handled anyway) | → FAILED | order shown as failed |

**The success page never grants.** It reads the order status, which only the verified fulfilment changes. Visiting it without paying shows "No payment found for this order".

## 12. Duplicates, replays, concurrency and idempotency
| Threat | Control |
|---|---|
| Duplicate delivery | `StripeEvent` claim (E1) |
| Replay of an old signed payload | signature tolerance of 300 s (E1); even inside the window, the claim makes it a duplicate |
| Forged or unsigned request | 400 before any database write (E1) |
| Event for another object or customer | the re-fetched session must match order, customer and wallet (§8); otherwise IGNORED, no grant |
| Double-click or concurrent creation | `(accountId, idempotencyKey)` unique, the same request hash, the Stripe idempotency key per order, and compare-and-set on the session id |
| Concurrent fulfilment (webhook and sweep) | per-object advisory lock (session id), then wallet and order row locks, plus compare-and-set and the unique grant key |
| Out-of-order (`expired` processed after `completed`) | `expired` only acts on PENDING after a re-fetch shows expired and unpaid; PAID never reverts (trigger) |
| Client tampering (price, amount, quantity, customer) | none of these are accepted; only the order id flows through Stripe, and it is cross-checked |
| Live-mode event | refused (E1) and checked again (§8) |

## 13. Ownership and authorisation
- **Creation:** the user comes only from the session. The wallet is the user's own; the customer comes from `getOwnBillingCustomer`. No request field names a wallet, customer or order.
- **Status:** `GET /api/billing/orders/[id]` returns only an order whose `accountId` is the session user's wallet. Any other id gets **404**, indistinguishable from "not found". The response holds `{ status, kind, createdAt, passGranted }`, with no Stripe IDs and no amounts beyond the price.
- **Webhooks:** ownership comes from the Stripe object graph (`resolveOwnership`); metadata is only a cross-check.
- **Staff:** no staff action is added in E2B.

## 14. Success and cancellation pages
- **Pages:** `/account/purchase/success` and `/account/purchase/cancelled`, server components. Both require sign-in and are `noindex`, `no-store`.
- **Success:** polls the status API every 2 s for up to 60 s, then shows "Still processing; your pass will appear in your wallet shortly". A card purchase links back to finishing the card.
- **Cancelled:** offers "Try again", which resumes the same order if its session is still open, or starts a new one.
- **Hidden while gates are off:** both pages, and every "Buy a premium pass" entry point, return `notFound()` while either gate is off.
- **Entry points (rendered only with both gates open):**
  - the publish flow's `INSUFFICIENT_PREMIUM_CREDITS` (402) message gains "Buy a premium pass (AUD 2.99)" (`purpose = card`, `publishKey` = the draft's key)
  - the wallet section gains "Buy a premium pass" (`purpose = general`)
- **Wording:** prices are final consumer prices; no "free" claims. Text-only checks.

## 15. Sandbox scenarios and regression
**Unit and integration tests** (Vitest, isolated DB, fake Stripe adapter injected like `provider-adapters.ts`; no network):
- guards: gate closed → 404; live or `sk_` key → 503; restore lock → 503; unauthenticated → 401; cross-origin → 403; closed wallet → 409; rate limit → 429; pending cap → 409
- idempotency: same key and body → same order and URL; same key with another body → 422; 20 concurrent creations → one order, one session
- price resolution refuses: wrong amount, currency, product or type; inactive; live; more than one price
- fulfilment, every check in §8 negative-tested: wrong order, customer, metadata, amount, currency, price, quantity; PI not succeeded; charge not captured; live
- exactly-once: replay; `completed` + `async_payment_succeeded`; webhook + sweep together; 10 concurrent; crash after grant (rollback, then retry)
- passes and refunds:
  - the earmark applies for card purchases and not for general ones
  - an earmarked pass is used first by the same publish key; a general pass after 7 days
  - existing refund eligibility is unchanged
- closed wallet: paid after closure → PAID, no grant, `PAYMENT_AFTER_CLOSURE` opened
- status API: owner sees own; others get 404
- reconciliation: `reconcileAll` reports 0; new checks for "PAID premium order without a pass", "pass without a PAID order" and "PENDING order older than 24 h"
- whole suite three times with no cleanup (expected 854 + new)

**Sandbox end-to-end (B5, owner-approved local window, `stripe listen` running, Key B configured):**
| # | Scenario | Expected (text evidence: API responses, DB rows, listener lines) |
|---|---|---|
| S1 | General purchase, test card 4242 4242 4242 4242 | order PAID, 1 general pass, `BillingPayment` 299 aud, events PROCESSED |
| S2 | Card purchase from a 402 publish; retry publish with the same key | earmarked pass used by that card |
| S3 | Declined card (4000 0000 0000 0002) then success | no change on decline; then as S1 |
| S4 | 3DS required (4000 0025 0000 3155), authenticated / failed | paid → as S1; failed → stays in Checkout |
| S5 | Cancel on Checkout | order PENDING, cancel page, resume works |
| S6 | Abandon: expire the session (`checkout.sessions.expire` with Key B) | `checkout.session.expired` → EXPIRED, no pass |
| S7 | Duplicate: `stripe events resend <evt>` | duplicate, no second pass |
| S8 | Missed webhook: stop the listener, pay, run the sweep | PAID and pass granted once |
| S9 | Tampered or unsigned webhook POST | 400, nothing written |
| S10 | Second user requests the first user's order status | 404 |
| S11 | Double-click (two concurrent creations, same key) | one order, one session |
| S12 | Account deleted with an open session, then paid | PAID, no pass, `PAYMENT_AFTER_CLOSURE` |

**Card numbers:** these are Stripe's published **test** card numbers. They are entered on Stripe's hosted **sandbox** Checkout page by the owner, or by Claude only with the owner's explicit go-ahead for that run. No real card is ever used.

## 16. Feature flags, rollback and production safety
- **D-1, how the gates open for the sandbox window. Recommended:**
  - The constants `checkout` and `premiumPurchases` flip to `true` in a **separate, owner-approved commit** on the E2 branch, used only for the B5 window.
  - A new runtime guard keeps them effective only when **all** of these hold:
    - a restricted `rk_test_` key
    - `livePayments === false`
    - `NODE_ENV !== "production"`
    - `MAWICA_DEPLOY_ENV` unset or `local`
  - A test enforces this, so a staging or production deploy could not sell even if the commit leaked.
  - The flip is reverted before the E2B pull request is merged (or the PR merges with the gates off).
- **D-3, a gate closed while a paid session is in flight. Recommended:** still fulfil. Money taken must be honoured, and the order existed legitimately. A session with no matching order is IGNORED and alerted.
- **Rollback, fastest first:**
  1. Close the gates (constant revert): the route returns 404 and the buttons disappear.
  2. Expire open sessions (sweep script, Key B).
  3. Revert to the E1 key (§1): Stripe refuses everything.
  4. Stop `stripe listen`.

  Paid orders and passes remain valid; nothing is clawed back. Refunds follow the 3F manual process.
- **Production safety, unchanged:**
  - `livePayments` stays false, live keys are refused, and Key B lives only in the owner's `.env.local`
  - no Azure change
  - E3 (customer-facing) and E4 (live) need separate approvals and the production blockers (`STRIPE-E2-PREFLIGHT.md` §2)

## 17. Database migration (one, additive)
`prisma/migrations/2026120xxxxxxx_e2b_premium_checkout/migration.sql`:
- **`BillingOrder` new columns:**
  - `stripePriceId VARCHAR(255) NULL`
  - `purpose VARCHAR(10) NULL CHECK (purpose IN ('general','card'))`
  - `checkoutExpiresAt TIMESTAMPTZ NULL`
  - `paidAt TIMESTAMPTZ NULL`
  - `statusReason VARCHAR(40) NULL`
- **CHECKs:**
  - `status = 'PAID'` ⇒ `stripePaymentIntentId` and `paidAt` are NOT NULL
  - `purpose = 'card'` ⇔ `intentRef` IS NOT NULL
  - `amountTotal > 0`
  - `livemode = false` (sandbox phase; lifted only at E4)
- **Trigger `billing_order_guard`:**
  - forward-only status transitions (§4); `PAID` never returns to PENDING, EXPIRED or FAILED
  - `amountTotal`, `currency`, `catalogueCode`, `accountId` and `stripePriceId` are immutable once set
- **Index:** `(accountId, status, createdAt)` for the pending cap and the sweep.

**Compatibility:**
- Expand-only: existing rows get nulls (there are none in practice).
- The previous application version runs unchanged.
- Dry-run on a copy and a fresh install, as in earlier phases.

## 18. Files, phases and acceptance criteria
### Proposed files
| File | New / changed | Purpose |
|---|---|---|
| `src/modules/billing/stripe-client.ts` | new | thin, injectable adapter over `getStripe()` (only the calls E2B uses), with a test fake |
| `src/modules/billing/prices.ts` | new | `resolveCataloguePrice` (§3) |
| `src/modules/billing/customers.ts` | new | `ensureBillingCustomer` (§5) |
| `src/modules/billing/checkout/premium-pass.ts` | new | `createPremiumPassCheckout` (§2, §6) |
| `src/modules/billing/checkout/fulfil.ts` | new | `fulfilCheckoutSession`, `failCheckoutSession`, `expireCheckoutSession` (§7–§9) |
| `src/modules/billing/checkout/sweep.ts` | new | `reconcilePendingCheckoutOrders` (§11) |
| `src/modules/billing/flags.ts` | changed | runtime guard for D-1; constants stay false |
| `src/modules/billing/webhook/handlers.ts` | changed | register the four checkout handlers |
| `src/modules/billing/integrity.ts` | changed | three new reconciliation checks |
| `src/app/api/billing/checkout/premium-pass/route.ts` | new | POST |
| `src/app/api/billing/orders/[id]/route.ts` | new | owner-only status |
| `src/app/(site)/account/purchase/success/page.tsx`, `…/cancelled/page.tsx` | new | pages (§14) |
| publish 402 message and wallet panel components | changed | gated "Buy a premium pass" |
| `prisma/schema.prisma` + migration | changed / new | §17 |
| `scripts/stripe-key-preflight.mts` | changed | `--runtime` mode (§1) |
| `scripts/e2b-sweep.mts` | new | run the sweep or expire stale sessions by hand |
| `tests/e2b-checkout.test.ts`, `tests/e2b-fulfilment.test.ts`, `tests/e2b-routes.test.ts` | new | §15 |
| `STRIPE-E2B-SANDBOX-REPORT.md` | new | evidence |

### Phases (each ends with tests green and an owner checkpoint)
| Phase | Content | Needs |
|---|---|---|
| **B1** | migration, adapter and fake, price resolver, customer service; unit tests | approval to implement |
| **B2** | Checkout creation route plus status API (gates off; tested through the gate test seam) | B1 |
| **B3** | webhook handlers, fulfilment, sweep, reconciliation checks; concurrency and exactly-once tests | B2 |
| **B4** | pages and gated entry points; text-only rendering checks | B3 |
| **B5** | owner switches to Key B (§1); owner approves D-1 window; sandbox scenarios S1–S12 | owner actions |
| **B6** | close the gates again; full regression ×3, TypeScript, ESLint, Prisma, build, secret scans; report; commit | owner review |

### Acceptance criteria (all required for E2B sign-off)
1. With the gates closed (committed state), the purchase route and pages return 404, and no Stripe call is possible from customer traffic.
2. In the sandbox window, S1–S12 behave exactly as in §15. Every paid order has exactly one pass, one `BillingPayment` and PAID status; every unpaid one has none.
3. No pass is ever granted without all §8 checks; each negative test passes.
4. Exactly-once holds under replay, concurrency and crash tests. `reconcileAll` reports 0 on the E2B dataset.
5. The 7-day earmark and general fallback behave as in 3A. No existing test changes behaviour.
6. Key B never appears in git, logs, reports or chat. Secret scans are clean. `.env.local` is restored or kept per the owner.
7. Full suite three times green; TypeScript, ESLint (tracked), Prisma validate, build and whitespace clean.
8. `livePayments` false; no Azure, staging or production change; no AI attribution in commits.

## 19. Decisions requested
| # | Decision | Recommendation |
|---|---|---|
| D-1 | How the gates open for the B5 sandbox window | separate approved commit, plus a runtime guard that limits it to local and sandbox only (§16) |
| D-2 | Customer email | none stored by Mawica; Checkout collects it (§5) |
| D-3 | Payment completes after the gates were closed | still fulfil the existing order (§16) |
| D-4 | Payment methods for E2B | card only (no async methods) |
| D-5 | Checkout session lifetime | 30 minutes (Stripe minimum) |
| D-6 | Limits | 10 creations per user per hour; 3 pending orders per wallet |
| D-7 | Who completes the hosted test-card payments in B5 | owner by default; Claude only with explicit per-run approval |

**Out of scope for E2B:** Plus subscriptions, Customer Portal, refunds through Stripe, disputes, receipts and email, Corporate, Unlimited, Event, staging, production and E3.

## 20. Progress
### B1: complete (2 December 2026, committed 18555fa)
Decisions D-1 to D-7 were approved as recommended.

**Migration `20261204090000_e2b_premium_checkout`:**
- Applied to a fresh database (`mawica_test_e2b1_20261202`); `prisma migrate diff` is empty.
- Upgrade on a copy of the Phase 3 database (`mawica_test_e2b1up_20261202`): 353 orders (313 paid) before and after, all valid.
- **Deviation from §17, deliberate:** the stricter rules (sandbox-only, paid requires PaymentIntent and `paidAt`, immutable price and amount) apply to **Checkout orders** (`stripePriceId` set). Existing test fixtures and the 3F refund path create or adjust non-Checkout orders directly.
- Forward-only status transitions and fixed owner and kind apply to **every** order.

**New modules:**
- `stripe-gateway.ts`: the only allowed Stripe calls, with timeouts, behind a test seam
- `prices.ts`: server-side price resolution with a 5-minute cache and no fallback
- `customers.ts`: one Customer per wallet, created outside transactions with a deterministic idempotency key; refuses closed wallets, deletions in progress and the restore lock

**Finding fixed during B1:** the SDK returns `unit_amount_decimal` as a Decimal object, not a string. The first read-only run against the real sandbox price was refused (AMOUNT_MISMATCH, the safe direction). The check now compares the canonical string. With the E1 read-only key, the real sandbox price now resolves to `price_1Ui8sJLaifZsdpf9Nsc3dP3v` (299 aud, `mawica_premium_pass`).

**Tests:** `tests/e2b-b1.test.ts` (30). Full suite 3× on the fresh database: **884/884** each run.

**Checks:** TypeScript clean. ESLint (tracked and new): 0 errors, 2 warnings that were already present. Prisma valid. Build compiled. Secret scan 0/0. Whitespace clean.

**Stripe and gates:** no Stripe object was created (the only network call was one read-only price list with the E1 key). The gates are unchanged (all off).

### B2: complete (2 December 2026, committed e039b21)
**Runtime guard (D-1):** `purchase-gate.ts`. `premiumCheckoutOpen()` = code gates `checkout` AND `premiumPurchases` AND `purchaseRuntimeAllowed()`. The runtime half requires all of:
- a restricted sandbox key (`rk_test_`)
- `livePayments` off
- `NODE_ENV` not `production`
- `MAWICA_DEPLOY_ENV` unset or `local`

The code gates are unchanged (all off), so purchasing is closed.

**Service:** `checkout/premium-pass.ts`, in this order:
1. gate, restore lock, Idempotency-Key format
2. server-side price
3. own Customer
4. one transaction (wallet lock; idempotent order lookup with body hash; D-6 cap of 3 unexpired pending orders; INSERT)
5. the Checkout Session, created outside the transaction with the per-order Stripe idempotency key `mawica-checkout-<orderId>`
6. the returned session is validated: sandbox, payment mode, same order, same Customer, 299 aud, `https://checkout.stripe.com`. Otherwise it is expired best-effort and nothing is returned.
7. compare-and-set of the session id and expiry

A retry with the same key resumes the open session. An expired session closes the order (EXPIRED, `SESSION_EXPIRED`). A completed session reports PAYMENT_PROCESSING, and a paid order is never re-sold. Nothing is granted here.

**Session parameters (§6):**
- mode payment, one line item; Customer, `client_reference_id` and metadata (wallet, order, catalogue code) also on the PaymentIntent
- `expires_at` now + 31 min (D-5); no promotion codes; `submit_type` pay
- **Plan correction:** this SDK/API version has no `payment_method_types` on Checkout Sessions. D-4 (card only) is implemented with `allowed_payment_method_types: ["card"]`, plus `adaptive_pricing: { enabled: false }` (AUD only).

**Routes (both 404 to everyone while the gate is closed, before any other check):**
- `POST /api/billing/checkout/premium-pass`: Origin, session, 10 per user per hour (D-6), Idempotency-Key header, strict body `{purpose:"general"}` or `{purpose:"card", publishKey}`. 201 for new, 200 for replay; `{orderId, checkoutUrl}` only.
- `GET /api/billing/orders/[id]`: session, owner only. Another user's order, a malformed id and a missing id all give the same 404. No Stripe ids or amounts.
- Errors are short codes with no identifiers. Unknown errors become a generic 500.

**Existing invariant tests narrowed (owner to review):** two release-gate inventory tests asserted that no billing or checkout route exists.
- `tests/phase3-reconciliation.test.ts` now requires the billing/checkout/refund/portal route list to be exactly the two B2 routes.
- `tests/billing-config.test.ts` now exempts exactly those two route files from the "no UI reaches billing code" rule.

Both tests also require each of those routes to call `authorizeBilling` (the gate). No page or component may reach billing code, and no refund or portal route may exist.

**Tests:** `tests/e2b-b2.test.ts` (34 tests). Coverage:
- the runtime guard matrix
- exact session parameters and the strict body schema
- gate closed means no Stripe call
- order and session creation, card earmark, replay and resume, key reuse (422)
- concurrency: one key gives one order and one session; five keys give exactly 3 orders
- expired orders do not count towards the cap
- expired, complete and paid sessions
- 8 tampered provider responses are refused and expired
- closed wallet, deletion in progress and restore lock make no session
- a catalogue mismatch makes no order
- owner-only status
- routes: 404 while closed; with the gate open (test seam), 401, 403 and 400 checks, 201 then 200, owner 200 and other user 404, and no identifier leaks

Full suite 3× on the fresh database `mawica_test_e2b2_20261202`: **918/918** each run.

**Checks:** TypeScript clean. ESLint on `src`, `tests` and `scripts`: exit 0. Prisma valid. Build compiled; both routes are listed as dynamic. Secret scan clean. Whitespace clean.

**Stripe:** no network call and no Stripe object in B2. All Stripe calls in the tests are a fake gateway.

### B3: complete (2 December 2026, committed 1d75f6e)
**Fulfilment** (`checkout/fulfil.ts`): `applyCheckoutSession` applies the **re-fetched** session's current state. All four `checkout.session.*` handlers and the sweep use it, so events in any order converge on the same result:

| Session state | Effect |
|---|---|
| complete and paid | every §8 check, then PENDING, EXPIRED or FAILED → PAID; `BillingPayment` (keyed by charge); `grantPremiumPasses`; all in one transaction |
| complete, unpaid, PaymentIntent failed | PENDING → FAILED (`ASYNC_PAYMENT_FAILED`) |
| complete, unpaid, PaymentIntent processing | no change (`AWAITING_PAYMENT`) |
| expired | PENDING → EXPIRED (`SESSION_EXPIRED`) |
| open | no change |

- **Identity checks on every transition:** order reference and metadata, ownership via `resolveOwnership`, and the order's own Customer.
- **Paid checks:** amount, currency, exactly one line item (price id, lookup key, quantity 1), PaymentIntent (succeeded, 299 aud, customer, order metadata), charge (paid, captured, succeeded, 299 aud, sandbox, same PaymentIntent).
- **Mismatches:** IGNORED with a specific outcome and an allow-listed audit log line; nothing changes.
- **Locks:** the per-session advisory lock (the same one `process.ts` takes), then the wallet row, then the order row.
- **Closed wallet:** the order is PAID (`PAID_AFTER_CLOSURE`), the payment is recorded, **no pass** is granted, and a `PAYMENT_AFTER_CLOSURE` finance matter is opened (dedupe `after_closure:order:<id>`).
- **Money after expiry or failure:** recorded and fulfilled (`PAID_AFTER_EXPIRED`, `PAID_AFTER_FAILED`).

**Webhook** (`webhook/handlers.ts`): the four checkout types now use a real handler. Every other type stays a deferred no-op.
- A session with no Mawica Checkout order is IGNORED (`NOT_MAWICA_ORDER`) **without** calling Stripe.
- A failed re-fetch throws, so the event is FAILED and Stripe retries.
- D-3 is in place: fulfilment does not check the purchase gates.

**Sweep** (`checkout/sweep.ts`, run with `npm run billing:sweep`, script `scripts/e2b-sweep.mts`):
- `reconcilePendingCheckoutOrders` re-checks PENDING Checkout orders older than 5 minutes. It also closes orders that never got a session (`NO_SESSION`), so they stop counting towards the pending cap.
- `expire-open` (rollback, §16 step 2) expires open sessions; one that completed meanwhile is fulfilled instead.
- Network calls run outside transactions; each order is applied in its own transaction under the same per-session lock.
- An optional `accountId` scopes a run to one wallet.
- The script refuses unless run locally with a restricted sandbox key (D-1). It prints counts only.

**Reconciliation** (`integrity.ts`, three new checks on Checkout orders):
- `CHECKOUT_PAID_NOT_FULFILLED`: paid with fewer passes than quantity, unless the wallet is closed and its finance matter exists
- `CHECKOUT_PAYMENT_MISMATCH`: paid with no `BillingPayment` that matches the order's PaymentIntent, amount and currency
- `CHECKOUT_UNPAID_WITH_EFFECTS`: an unpaid order that has a pass or a payment record

**Existing tests narrowed (owner to review):**
- `tests/premium-passes.test.ts`: the files allowed to reference `grantPremiumPasses` are now exactly `wallet/passes.ts` and `billing/checkout/fulfil.ts`.
- `tests/phase3-reconciliation.test.ts`: the "webhook handlers grant nothing" test is retitled. Its assertions are unchanged: the processor and registry contain no grant code, and no refund route exists.

**Tests:** `tests/e2b-b3.test.ts` (42), through the real signed webhook route with a fake Stripe:
- PAID with exactly one pass, payment and grant while the gates are closed (D-3); the card earmark is 7 days from payment
- replay; a second event type; 10 concurrent deliveries; webhook plus sweep at the same time
- a crash after the grant, before commit, rolls back fully and the retry succeeds; a Stripe timeout means retry; a foreign session makes no Stripe call
- 20 §8 tamper cases plus cross-user payment: nothing granted
- stale expired event; expired after paid; EXPIRED → PAID; async failure; closed wallet
- sweep outcomes, idempotence, rollback and error counting
- three reconciliation injections (rolled back); source invariants

A mutation check (charge-captured check removed) made the matching test fail; the code was restored.

Full suite 3× on the fresh database `mawica_test_e2b3_20261202`: **960/960** each run.

**Checks:** TypeScript clean; ESLint on `src`, `tests` and `scripts` exit 0; Prisma valid; build compiled; secret scan 0 in 1,044 source files and 0 in 130 client-bundle files; whitespace clean. The sweep script refuses (exit 2) a bad mode, no usable key, and a non-local deploy.

**Stripe:** no network call, no Stripe object, and no migration in B3. `package.json` gains one script (`billing:sweep`); no dependency changes.

### B4: complete (2 December 2026, committed)
**Pages** (`/account/purchase/success`, `/account/purchase/cancelled`; shared guard `account/purchase/guard.ts`):
- 404 while purchasing is closed (both gates AND the D-1 runtime guard); 404 for a malformed order id
- sign-in required (redirects back to the same page); `noindex, nofollow`; `instant = false`
- **Production build check:** with the committed gates both pages are prerendered as static **404** responses (`.meta` status 404, "could not be found"), so a build cannot serve them. In `next dev` they are evaluated per request.
- **Success** (`PurchaseSuccess`): polls the owner-only status API every 2 s for up to 60 s. It shows "Confirming your payment…", then "1 premium pass added" (a card purchase says the pass is set aside for 7 days and links "Finish your card"), "No payment was taken" (expired or failed), "No payment found for this order" (404), or "Still processing; your pass will appear in your wallet shortly". It never grants.
- **Cancelled** (`PurchaseCancelled`): "No payment was taken. Nothing was charged." "Try again" resumes the same order (same Idempotency-Key and body from this tab) while its session is open, and otherwise starts a new one once. A card purchase links back to the card.

**Entry points** (rendered only when the server passes `purchaseEnabled = premiumCheckoutOpen()`; false in committed code):
- Wallet: "Buy a premium pass (AUD 2.99)" under Premium credits (`purpose = general`)
- Publish flow: after `INSUFFICIENT_PREMIUM_CREDITS` (402) on the preview step, an offer to buy a pass for this card (`purpose = card`, `publishKey` = the draft's publish key)
  - Before leaving for Stripe, the draft is saved in this tab's sessionStorage **with its publish key** (the existing sign-in draft mechanism, extended). On return to `/create` the draft is restored with the same key, so publishing again uses the pass earmarked for that card (engine rule 1). A 402 rolls back its reservation, so the same key can be reused.
  - **Caveat (existing approved rule, unchanged):** if the person edits the card after buying, the wizard starts a new publish key. The earmarked pass is then not used for that card, and becomes a general pass after 7 days.
- `/create` is prerendered, so its purchase flag is fixed at build time (false). In `next dev` it is evaluated per request.

**Browser helper** (`components/billing/purchase.ts`; no server, billing or Stripe imports):
- sends only the purpose and the publish key, with a random Idempotency-Key per attempt
- navigates only to `https://checkout.stripe.com` (refuses other hosts, plain http and URLs with credentials)
- keeps the last attempt (order id, key, body; no payment data) in this tab's sessionStorage for resume
- shows the server's short message for refusals

**Wording:** "Buy a premium pass (AUD 2.99)". The price label is tested against the catalogue (299 cents). No "free" claims in the new components.

**Existing test narrowed (owner to review):** `tests/billing-config.test.ts`, "no page imports billing code". Exactly three server files (`account/purchase/guard.ts`, the wallet page and the create page) may import `premiumCheckoutOpen` from `billing/purchase-gate`, and nothing else from billing. Each must call it. Every other page and component is unchanged.

**Tests:** `tests/e2b-b4.test.tsx` (16), text only, no screenshots:
- committed state: both pages 404 to everyone; wallet and create pass `purchaseEnabled=false`; the wizard renders no buy offer
- gate open (test seam): malformed or missing order is 404; a visitor is redirected to sign-in and back; initial texts of success and cancelled; both entry pages enable the offer
- wording and price label; entry points gated in source; the draft carries and restores the publish key; browser billing code imports nothing server-side
- purchase helper: host allow-list, attempt stored without the URL, refusal of a non-Stripe URL, resume with the same key then one fresh retry, messages

Full suite 3× on the fresh database `mawica_test_e2b4_20261202`: **976/976** each run.

**Checks:** TypeScript clean; ESLint on `src`, `tests` and `scripts` exit 0; Prisma valid; build compiled; secret scan 0 in 1,051 source files and 0 in 131 client-bundle files; whitespace clean.

**Stripe:** no network call, no Stripe object, no migration, no dependency change in B4.

### B5 preparation and E2B code completion (2 December 2026, committed)
The test plan is `STRIPE-E2B-B5-SANDBOX-TEST-PLAN.md`. Safety review passed; Key A expiry is owner-confirmed (Dashboard check recommended).

**Corrections made before opening the gates:**
- **Cancelled page:** it reads the verified order status before any no-charge claim (`cancelledViewFor`).
- **Card reservation:** guidance after a verified paid card purchase, with "Go back to the version you paid for". The entitlement policy is unchanged.
- **Bought passes now visible and usable in the UI:**
  - `walletSummary.premium.passes` and `passesForAnyCard`;
  - the wallet's `PassesLine`;
  - the wizard's `premiumPublishSource()`, which mirrors the engine spend order;
  - a card-purchase offer at the publish step when nothing is left.
- **Scheduling with passes:** SchedulePanel uses the same `premiumPublishSource()`. It sends the purchase key for an unchanged paid card, and `POST /api/schedules` returns `passesRemaining`.

**Tooling (local B5 database `mawica_e2b5_sandbox_20261202`):**
- `scripts/e2b-b5-env.sh`, plus the status, otp, close-account and webhook-replay scripts;
- `stripe-key-preflight.mts --runtime`;
- `STRIPE-E2B-B5-GATE-FLIP.patch`, not applied.

**Tests:** full suite 3× on `mawica_test_e2b5_20261202`: **984/984** each run.

**Checks:** TypeScript clean. ESLint on src, tests and scripts: 0 errors. Prisma valid. Build compiled. Secret scan 0. Whitespace clean.

**Stripe and gates:** no Stripe object created; gates all off; credentials unchanged.

**Real Stripe API compatibility and the manual payment scenarios are PENDING the consolidated sandbox test** (see `MAWICA-BILLING-MASTER-IMPLEMENTATION-PLAN.md`). E2B has not passed real-payment testing.
