# HW7: HoloWish Premium Entitlement Restriction (implementation report)

Status: implemented and validated locally on `feat/holowish-hw7-entitlement`, then committed locally. Nothing has been pushed or deployed, no live Stripe settings were changed, and no shared database was migrated. HoloWish production publishing stays disabled.

## 1. Verified baseline

| Item | Value |
|---|---|
| Worktree | `/Users/thilanh/Projects/mawica-holowish-b2` (main checkout untouched) |
| Baseline commit | `07bb628` (HW5 AR, owner-approved), containing HW4-B2…B6 and `feature/premium-pass-rc` (`a082112`) |
| HW6 | **Not found.** No HW6 branch, commit, worktree or document exists. HW7 builds directly on HW5. |
| Main checkout drift | `bcbbff8` adds 8 docs-only commits since merge base `135a551`; no `src/` or `prisma/` changes, so the baseline wallet and billing code is current. |
| Branch | `feat/holowish-hw7-entitlement` created from `07bb628` |

## 2. Existing entitlement architecture and grant provenance

The wallet engine (`src/modules/wallet/engine.ts`) reserves credits in one transaction: lock grants, write a HELD reservation with an idempotency key and request hash, then settle it (COMMIT or RELEASE) once the card exists. The ledger is append-only, enforced by a database trigger. A Premium send checks these sources in order:

1. a pass earmarked for this card;
2. 1 TOTAL plus 1 PREMIUM credit;
3. a general pass.

Locks are always taken TOTAL → PREMIUM → PREMIUM_PASS.

Every `CreditGrant` records its `source`. The audit found that each source maps reliably to its provenance:

| Source (unit) | Created by | Provenance | HoloWish |
|---|---|---|---|
| `WELCOME` (PREMIUM) | `ensureWallet`: one per verified email, enforced by a tombstone | Free gift | **Excluded** |
| `SUBSCRIPTION_PERIOD` (TOTAL, PREMIUM) | `allowances.ensureAllowances`, only from a verified live `BillingSubscription` (ACTIVE/GRACE, mode match, paidThrough, grace rules; fails closed). When the membership stops being live, the grants are expired by a compensating EXPIRE inside the spending transaction. | Paid membership | **Eligible** |
| `PURCHASE` (PREMIUM_PASS) | `grantPremiumPasses`, only for a verified PAID order in the matching mode | Paid AUD 2.99 pass | **Eligible** while AVAILABLE |
| `PLAN_PERIOD` (TOTAL, PREMIUM) | `ensurePeriodGrants` for the Free plan, or for a plan assigned internally (`assignPlan`, which has no customer route) | Free allowance, or a complimentary plan | Excluded for Premium. TOTAL still counts as the card allowance. |
| `ADJUSTMENT` | No creation site in `src` | Complimentary | **Excluded** |
| Unlimited | No grants: the `unlimited` reservation flag, set only from a verified live subscription (`entitlements.unlimited` is never true for account plans) | Paid membership | **Eligible** (existing no-consumption rule) |

**Unusable passes:**
- refunds put a pass in REFUND_PENDING/REFUNDED with `remaining = 0`;
- disputes put it in DISPUTE_HOLD;
- forfeited passes are FORFEITED.

None of these is AVAILABLE, so none can be selected.

**Conclusion:** provenance can be distinguished reliably, so **no schema or migration change was needed**. A TOTAL credit is never a welcome gift, so the restriction applies only to the PREMIUM unit.

## 3. HoloWish-specific rules implemented

- **Template policy (server registry).** `premiumEntitlementPolicy(templateKey)` returns `PAID_PREMIUM` for HoloWish keys and `ANY_PREMIUM` for every other card. The policy is read from the template key on the server, never from the request.
- **Engine.** `reserveCredits(..., { premiumPolicy })`. Under `PAID_PREMIUM`, step 2 picks PREMIUM only where `source = 'SUBSCRIPTION_PERIOD'`. Earmarked and general passes and Unlimited are unchanged, and so are lock order, idempotency and settlement. `InsufficientCreditsError` now carries the policy.
- **Standard HoloWish retired.**
  - `holowish` gets availability reason `RETIRED` in every environment, checked before the gate. Publishing and scheduling refuse it.
  - New uploads with tier `STANDARD` are refused with `TIER_RETIRED`.
  - The key stays valid for stored cards and media, so existing test cards keep playing. Its title is now "HoloWish (Standard)"; recipients never see the title.
- **Offered card.** `holowish-premium` is titled "HoloWish" and shown as Premium. `HOLOWISH_OFFERED_KEYS = ["holowish-premium"]`.
- **Read-only eligibility.**
  - `holoWishEligibility(tx, userId, now)` uses the existing read-only resolver.
  - It is eligible on any of: paid-membership Premium credit with a card left this period; Unlimited; or any AVAILABLE purchased pass (general or earmarked, since either was paid for).
  - It never writes. The resolver snapshot gained `sends.paidPremium`, which mirrors the engine order.
- **Processing gate.** `initiateUpload` runs the eligibility check under the per-account lock, before any quota is spent or any media row exists. Ineligible accounts get 402 `ENTITLEMENT_REQUIRED` with the required message. Eligible accounts stay under the existing per-account, per-IP and global quotas. Nothing is consumed until publication.
- **Publishing API.** `/api/cards` maps a `PAID_PREMIUM` refusal to 402 `HOLOWISH_PREMIUM_REQUIRED` with the required message. Nothing is reserved, because the transaction rolls back.
- **Scheduling.** HoloWish is still refused (HW4-B5). As defence in depth, `createSchedule` passes the template policy anyway. Delivery revalidation (`revalidateReservation`) reads the stored card's template key and applies its policy, failing closed if the card is missing, so a HoloWish card can never be re-backed by the welcome credit. The scheduling release gates are unchanged.
- **Unchanged:** prices, Stripe products, prices and checkout; the rules for all other cards (ordinary Premium cards still use the welcome credit); ledger, refund and reconciliation code.

### Purchase and processing sequence (no checkout change needed)

1. A customer without an eligible entitlement sees the message. Where the existing release gates allow purchasing, they also see the **existing** `BuyPremiumPass` button with purpose `general`.
2. The HoloWish draft is already saved in the tab's sessionStorage, and the existing success page links back to `/create`, which restores the draft.
3. With the pass in the wallet, upload and processing are allowed by the read-only check.
4. The pass is consumed only when the card is published.

There is no second purchase cycle, no new product and no double charge: a paid member with eligible credit never sees the purchase prompt. The checkout flow itself is unchanged.

## 4. Changed files and justification

| File | Change |
|---|---|
| `src/modules/templates/registry.ts` | HW7 rules doc; titles; `HOLOWISH_OFFERED_KEYS`, `isRetiredHoloWishKey`, `premiumEntitlementPolicy` |
| `src/modules/templates/availability.ts` | `RETIRED` reason for Standard HoloWish |
| `src/modules/wallet/engine.ts` | `PremiumPolicy`; paid-only PREMIUM pick (one extra `source` condition); policy on `InsufficientCreditsError`; `premiumFromPaidMembership` balance |
| `src/modules/wallet/publish.ts`, `src/modules/scheduling/service.ts` | Pass the server-side template policy into `reserveCredits` |
| `src/modules/delivery/entitlement.ts` | Revalidation swap applies the stored card's policy |
| `src/modules/wallet/resolver.ts` | Read-only `sends.paidPremium` snapshot |
| `src/modules/wallet/wallet.ts` | Summary adds `paidMembershipCredit` and a `holowishEligible` display hint |
| `src/modules/holowish/entitlement.ts` (new) | Read-only `holoWishEligibility` |
| `src/modules/holowish/copy.ts` (new) | The required customer message (client-safe constant) |
| `src/modules/holowish/upload.ts`, `errors.ts` | `TIER_RETIRED`; eligibility check before quotas |
| `src/app/api/cards/route.ts` | 402 `HOLOWISH_PREMIUM_REQUIRED` with the message |
| `src/components/create/CreateWizard.tsx` | Offers only Premium HoloWish; passes the existing purchase or paused note only when the gates allow; HoloWish hint from the wallet |
| `src/components/create/holowish/HoloWishCreator.tsx` | Premium labels and copy; no upload picker when ineligible; the message, the existing purchase and a free on-device clip preview; 402 handling; retired drafts ignored |
| `tests/holowish-entitlement.test.ts` (new) | HW7 matrix (18 tests) |
| `tests/helpers/holowish-fixtures.ts` (new) | Sandbox pass grant (same path as the webhook); seeded upload rows (legacy Standard, or Premium uploaded while eligible) |
| `tests/holowish-{upload,worker,render,publish,e2e,creator-ui}.test.*` | Fixtures updated for the new rules (see §8) |

## 5. Wallet transaction and concurrency guarantees

- **Single transaction.** Reservation, card insert, media attach and settlement are still one transaction. A failure anywhere, such as an attach refusal after the card insert, rolls everything back. Tested: no reservation, unchanged balances, pass still AVAILABLE.
- **Row locks.** The paid-only pick uses the same `FOR UPDATE` and the same lock order (TOTAL → PREMIUM → PREMIUM_PASS). The welcome grant is never locked or touched under `PAID_PREMIUM`.
- **Concurrency (tested).**
  - 5 concurrent HoloWish publications with one pass: exactly 1 card and 1 COMMITTED reservation; the others get `INSUFFICIENT_PREMIUM_PAID_PREMIUM`; the welcome credit is untouched.
  - A Plus member with 1 paid credit left and 4 concurrent publications: exactly one paid spend.
- **Idempotency (tested).**
  - Replay with the same key returns 200 with the same slug and consumes nothing.
  - The same key with a different body returns 422.
  - 5 concurrent identical retries create 1 card.
- **Expiry and refunds.** Ended memberships are expired by the existing allocator before any spend, and refused under the policy. Refunded and refund-pending passes are never AVAILABLE.
- **Reconciliation.** `reconcile` and `reconcilePasses` report **no drift** for every account touched by the HW7 suite (checked in `afterAll`), as in the existing suites.

## 6. Customer experience

Text-only check in the in-app browser against the local dev server, signed in as a fresh welcome-only test account (no screenshots):

- **Catalogue.** One HoloWish entry: "★ Premium · up to 30 s HoloWish". No Standard option.
- **Creator.** Header "★ HoloWish · Premium · Local test". The banner states that publishing uses 1 card and 1 paid-membership Premium credit, or 1 Premium pass, and that the welcome credit can't be used.
- **Ineligible account.** The exact message is shown:

  > HoloWish is a special Premium experience. Use an eligible Premium membership credit or unlock this card with a $2.99 Premium pass.

  There is no upload picker. A free "Preview a clip on this device" option plays the file locally and never uploads it.
  - No purchase button appeared, because the purchase gates are closed in this environment (correct: no option is invented).
  - With the gates open, the existing "Buy a premium pass (AUD 2.99)" button appears once.
- **Server, with the UI bypassed** (fetch from the signed-in page):
  - Premium upload → 402 `ENTITLEMENT_REQUIRED` with the message.
  - Standard upload → 400 `TIER_RETIRED`.
  - Wallet: `holowishEligible: false`, `welcomeCredit: 1`, `paidMembershipCredit: 0`.

Note: the price label in the existing purchase button reads "AUD 2.99" while the approved message reads "$2.99". Both are unchanged as approved.

## 7. Automated test results (actual)

| Check | Result |
|---|---|
| HW7 matrix `tests/holowish-entitlement.test.ts` | 18 passed |
| Full suite (`vitest run`) | **113 files, 2,308 passed, 1 skipped, 0 failed** (326 s) |
| `tsc --noEmit` | exit 0 |
| ESLint (`src`, `tests`) | 0 errors, 3 pre-existing warnings (unrelated files) |
| `next build` | exit 0 |

Matrix coverage (each row is an executed assertion):

| Scenario | Result |
|---|---|
| Guest | Upload 401, publish 401 |
| Free, Standard allowance only | Upload 402 (no row, no quota spent), publish 402, balances unchanged |
| Free, welcome credit | Ineligible; publish refused; welcome stays 1; no reservation |
| Free, purchased pass | Upload OK; publish OK; pass REDEEMED; TOTAL and welcome unchanged |
| Plus with paid credit | Publish uses 1 TOTAL + 1 paid PREMIUM (5 → 4); welcome stays 1 |
| Plus, Premium exhausted | 402; then a pass publishes; welcome stays 1 |
| Expired or refunded | Refund-pending and refunded pass refused; suspended membership refused (grants expired on the next wallet read); assigned (unpaid) Plus plan and ADJUSTMENT credit refused for HoloWish but still usable for ordinary Premium |
| Welcome + paid | 5 HoloWish use the 5 paid credits; the 6th is refused; welcome stays 1 |
| Ordinary Premium card with welcome | 201; welcome consumed (unchanged rule) |
| Standard HoloWish API | Publish 400 (`TEMPLATE_UNAVAILABLE` / `RETIRED`); upload `TIER_RETIRED` |
| Client tier or entitlement claims | Extra fields (`tier`, `premium`, `entitlement`, `premiumPolicy`, `source`) → 400/402; nothing spent |
| Failed publication | Nothing reserved or consumed |
| Concurrency | No overspending (two cases) |
| Idempotent replay | Same result, consumed once |
| Unlimited | Publishes with an `unlimited` reservation; no balance consumed |
| Engine and resolver | `PAID_PREMIUM` never spends welcome (`ANY_PREMIUM` does); the snapshot is read-only (ledger count unchanged) |

## 8. Regression evidence for existing cards and payments

- All existing wallet, billing, refund, reconciliation, subscription, premium-pass, scheduling, delivery, card, media and security suites pass unchanged within the full run above.
- No assertion in those suites was edited.
- Existing HoloWish suites were updated only where HW7 deliberately changes behaviour, with each change commented in the test:
  - **Uploads require an entitlement.** Upload, publish and e2e fixtures give test users a verified sandbox pass. The new matrix covers refusals for unentitled users.
  - **Standard uploads are retired.** Worker, render and invariant tests that exercise Standard media processing (for example the 15 s trim) now seed legacy pre-HW7 Standard rows, so in-flight legacy media remains covered. Upload tests use Premium.
  - **Publish suite.**
    - The HW4 test "welcome credit too, for now" is replaced by its HW7 opposite.
    - The insufficient-credit tests now expect `HOLOWISH_PREMIUM_REQUIRED`.
    - Balance expectations reflect pass consumption, following the existing rule that a pass pays alone.
    - The two media-race tests give users extra passes, so they still prove the one-card-per-media rule rather than running out of balance.
  - **Creator UI tests** assert the Premium-only catalogue, the message and the gated purchase.

## 9. Outstanding release blockers

1. **Production remains off.** The HoloWish publishing, uploads, processing and playback gates are closed outside local environments. Scheduling of HoloWish remains refused.
2. **Purchasing remains gated.** The Premium pass checkout gates are off in committed code. The HoloWish purchase path has only been unit-rendered, not exercised against Stripe sandbox checkout (no live or sandbox Stripe calls in this phase).
3. **Consolidated sandbox test.** A pass bought from the HoloWish creator and returned to `/create` should be covered in the planned single sandbox test before any staging release.
4. **Display hint scope.** `holowishEligible` counts any AVAILABLE pass, including one earmarked for a different card. The server can still refuse that pass at publication; the customer then sees the message. This is an edge case and is not a security issue.
5. **Copy consistency.** "$2.99" (approved message) versus "AUD 2.99" (existing button). Owner decision if alignment is wanted.
6. Carried from HW5 and earlier: no physical-device testing; Azure resources and staging deployment not created; any header or permission-policy changes still need separate approval.

## 10. Readiness recommendation for HW8

HW7 is complete locally, with the server-side restriction enforced consistently across catalogue, resolver, creator, upload/processing, publishing API, wallet reservation and settlement, and delivery revalidation. No schema change, no Stripe change and no change to other cards was needed. **Recommended:** approve HW7, then define HW8. Suggested scope: the consolidated Stripe sandbox walk-through of the HoloWish pass purchase and return flow, followed by staging-readiness planning under the existing deployment-window rules.
