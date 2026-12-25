# Card wallet and credit engine (Phase 2B.2)

Local only: nothing is deployed, there are no payments. Publishing a new card (standard or premium) requires a signed-in session; the wallet meters every successful publish.

> The first premium card built on this wallet is documented in docs/premium-lumis-wish.md.

> Scheduled sends reserve credits through this same engine: see docs/scheduling.md.

## What exists
| Area | Where |
|---|---|
| Schema + migration (reviewed SQL, seed, constraints, triggers) | `prisma/schema.prisma`, `prisma/migrations/*_card_wallet` |
| Allowance periods (pure, UTC) | `src/modules/wallet/periods.ts` |
| Plan entitlements read from the database | `src/modules/wallet/entitlements.ts` |
| Credit engine: grant, reserve, commit/release, expire, balances, reconcile | `src/modules/wallet/engine.ts` |
| Wallet creation + welcome credit, summary, activity, internal plan assignment | `src/modules/wallet/wallet.ts` |
| Atomic account-owned publishing | `src/modules/wallet/publish.ts`, branch in `src/app/api/cards/route.ts` |
| Wallet API | `GET /api/wallet`, `GET /api/wallet/activity` |
| UI | `/account/wallet` (`src/components/wallet/WalletView.tsx`), link on `/account` |
| Server-side tier | `templateTier()` in `src/modules/templates/registry.ts` (all six cards STANDARD) |

## Rules (as implemented and tested)
- **Free**: 10 sends per period + one lifetime premium welcome credit, scheduling horizon 1 month (stored, unused until scheduling). **Plus**: 50 sends and 5 premium per period, horizon 12 months (data only: `purchasable = false`, no route or UI can move an account to it; only the internal `assignPlan` can, and only tests call it). Plans are rows in `Plan`/`PlanEntitlement`; periods `SUBSCRIPTION_YEAR`/`EVENT`/unlimited (`NULL`) exist in the model but are refused by the engine until those plans are built.
- **Periods**: fixed account anniversary (`CreditAccount.periodAnchor`), UTC arithmetic, clamped month ends (31 Jan -> 28/29 Feb -> 31 Mar), no daylight-saving or time-zone input, no reset job: the period's grants are created lazily and idempotently (`grantKey` unique per account). Annual Plus gets monthly allowances.
- **Spending**: a standard send takes 1 TOTAL. A premium send takes 1 TOTAL then 1 PREMIUM atomically; if TOTAL is empty the welcome credit is untouched. Credits expiring soonest are spent first, the never-expiring welcome credit last.
- **Atomicity**: a conditional decrement (`WHERE remaining > 0`) on a row locked `FOR UPDATE`, inside the caller's transaction; `CHECK (0 <= remaining <= amount)`; ledger deltas must match the kind; `remaining = SUM(ledger delta)` per grant (`reconcile`).
- **Reservations**: HELD -> COMMITTED | RELEASED only (trigger). Release restores a credit only while the **original grant** is still valid; after its period ended nothing is restored and nothing moves to another period (zero-delta RELEASE with a reason). A committed reservation can never be released; repeated cancels are no-ops; an account cannot settle another account's reservation.
- **Idempotency**: `(accountId, idempotencyKey)` unique; `requestHash` is a canonical SHA-256 of the request; same key + same request replays, same key + different request is refused (HTTP 422).
- **Publishing**: every `POST /api/cards` requires a verified session, allowed Origin and Idempotency-Key. Flow: reserve -> create owned card -> commit in ONE transaction, tier from the server registry, never the client. No credit -> 402 and nothing is created; a card insert error rolls everything back; a slug collision retries the whole transaction. Guests receive `401 SIGN_IN_REQUIRED` and no row is inserted. Historical ownerless cards are unchanged.
- **Welcome credit**: one grant per verified account, ever. `WelcomeGrantTombstone(emailHash)` = HMAC-SHA256(`WELCOME_PEPPER`, `welcome|` + normalised email), kept after account deletion, so deleting and re-registering the same verified email does not regrant it. Keep the pepper separate from every other secret and **never rotate it** (that would unlink old tombstones). It fails closed without the pepper. Only the hash is stored; the raw email and the pepper are never logged.
- **Account deletion**: `CreditAccount.userId` becomes NULL (anonymised wallet, ledger kept), cards keep existing with `ownerId` NULL, the tombstone stays. `releaseAllHeld` cancels HELD reservations for a closing account (nothing creates HELD ones yet).

## API (session only, no ids accepted)
`GET /api/wallet` returns plan, period start/end/next reset, sends (limit/used/remaining), premium (remaining, welcome, per period) and the scheduling horizon. `GET /api/wallet/activity?limit&before` returns the caller's own card events and welcome gift only. No ledger, grant, reservation or idempotency ids are ever returned; 401 without a session, 429 per-user rate limit, `no-store`.

## Privacy and retention (decisions still needed; not legal advice)
The tombstone is a keyed hash of an email address kept indefinitely so a gift cannot be re-claimed. Whether that is acceptable, how long to keep it, how to disclose it in the privacy policy, and whether to also bind it to a stronger identifier are **unresolved** and need legal review before launch. Known gap: aliases (`name+tag@`, dotted Gmail) and brand-new addresses get a new gift. Ledger and audit retention periods are also undecided.

## Premium passes (Stripe Phase 3A)
A purchased premium pass (AUD $2.99) is one `CreditGrant` with unit `PREMIUM_PASS` (amount 1, source `PURCHASE`, never expires, grantKey `purchase:<order>:<n>`) in this same append-only ledger, plus a `PremiumPass` lifecycle row (`AVAILABLE → HELD → REDEEMED`, `AVAILABLE → REFUND_PENDING → REFUNDED | AVAILABLE`, `REDEEMED → AVAILABLE` on an authorised reversal) and an append-only `PremiumPassEvent` audit trail. Service: `src/modules/wallet/passes.ts`; redemption is in `engine.ts`.
- **Premium send order:** (1) a pass bought for this card (earmark = sha256 of account + Idempotency-Key, 7 days); (2) the allowance (1 TOTAL + 1 PREMIUM, welcome gift included): unchanged; (3) a general pass alone, with no TOTAL needed. Standard sends never use passes.
- **Refunds:** voluntary within 14 days of purchase for unused passes; authorised statutory remedies are not limited by the window. `REFUND_HOLD` (−1) takes the pass out of the balance while a refund is pending, and `REFUND_RELEASE` (+1) restores it if the refund fails. A refund and a redemption of the same pass can never both succeed (same row locks, conditional transitions).
- **Never wired to a route or payment** in Phase 3A (all payment gates off; E2 not authorised). Plan and report: `STRIPE-PHASE-3-ENTITLEMENTS-PLAN.md`, `STRIPE-PHASE-3A-PREMIUM-PASSES-REPORT.md`.

## Complimentary monthly allowance (one named account)
An operator can give one account a number of free cards each wallet month (`ComplimentaryAllowance`, `src/modules/wallet/complimentary.ts`). It is not a plan, a purchase or a role.
- **Bound to the user id.** The address is used only to look the id up (`prod.sh ops -- account lookup --email-prompt`, where only a hash leaves the operator's machine). No address or id is in the code.
- **One credit = one card of any type** (standard, Premium, 3D, video). The ledger unit is `COMPLIMENTARY`, so plan credit, the welcome gift and purchased passes are separate and untouched.
- **Order:** complimentary first, before every other credit and before purchased passes. Then the normal rules.
- **Month:** the wallet's own period (`periodAnchor`). The grant is created on first use, ends with the month and never carries over.
- **HoloWish:** only if the allowance says so (`--holowish yes`), and only while HoloWish is open to the account. In the private pilot each card uses one credit as well as the pilot limits (20 in total, 5 a day); when no credit is left the pilot works as before.
- **Scheduling:** the credit is reserved when the card is scheduled and nothing more is used at delivery. Cancelling returns it only within the same month.
- **Revoking** withdraws unused credit at once. Published cards stay, and scheduled cards keep the credit they reserved. Granting again in the same month counts the cards already used.
- **Audit:** the record itself (immutable terms, final revocation), `AuditLog` `wallet.complimentary_granted` / `wallet.complimentary_revoked`, and a ledger entry and reservation for every card.
- **Commands:** `allowance show | grant | revoke` in the operator CLI, each a dry run until confirmed.

## Known limits
- The monthly allowance and premium credits apply to every new publish and schedule; guests cannot bypass them via the HTTP API.
- `assignPlan` is an interim mechanism: the full upgrade/downgrade/refund policy belongs to the payments phase (credits reserved by an expired old-plan grant are not restored on cancel).
- QR regeneration, link copy, recipient views and AR do not spend credits.

## Tests
```bash
npm test                         # 159 tests (wallet engine, routes with mocked sessions, accounts, existing suites)
npx prisma migrate diff --from-migrations prisma/migrations --to-schema prisma/schema.prisma --exit-code
# against a production-mode server + isolated mawica_test (see script headers):
node scripts/wallet-e2e.mjs      # 37 checks with real sessions incl. 50 simultaneous requests
node scripts/auth-e2e.mjs        # 66 checks (also with SECURE=1)
node scripts/wallet-shots.mjs    # drives the UI, saves docs/screenshots/wallet
```
The spike artifacts this was built from: the isolated 25-check credit-ledger spike (kept outside the repo), now superseded by `tests/wallet.test.ts`.
