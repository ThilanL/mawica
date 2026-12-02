# Mawica: Stripe Phase 3, wallet, membership and entitlement architecture (plan)

| | |
|---|---|
| Date | 27 November 2026 |
| Baseline | `main` at `6a62b9f` (PR #28 merged; Stripe E1 foundation `c7a92e1`); 648/648 tests |
| Branch | `feature/stripe-phase-3-entitlements` (from `main` after a fast-forward to `origin/main`; no upstream) |
| Authorised | Phase 3 **local** entitlement development and isolated local testing. **E1 is the only Stripe gate. E2 is NOT authorised.** |
| Not authorised | Stripe products, prices, Checkout Sessions, subscriptions, payments, refunds, Dashboard changes, new write keys, live handlers wired to grants, purchasing, promo codes, trials, Azure, staging/production DBs, admin merges, unrelated fixes, commits/pushes without approval |
| Sequencing | 3A → 3B → 3C → 3D → 3E → 3F → 3G, **one approved subphase at a time**. |
| Progress | **3A committed** `ce9d4fd`. **3B committed** `926cf7f`. **3C committed** `3abe064`. **3D committed** `94d45e9`. **3E committed** `e2dd0eb`. **3F committed** `94529ac`. **3G (integration, security validation, E2 preparation) implemented and validated locally, not committed** (`STRIPE-PHASE-3G-INTEGRATION-SECURITY-REPORT.md`, `STRIPE-E2-SANDBOX-IMPLEMENTATION-PLAN.md`, `MAWICA-BILLING-OPERATIONAL-RUNBOOK.md`). Phase 3 complete pending approval. |

---

## 1. Approved business decisions (added to the decision register)

All items below are **[APPROVED]** by the owner on 27 Nov 2026 and extend `STRIPE-PHASE-1B-DECISIONS.md` §0.

| Area | Decision |
|---|---|
| Refunds | Unused purchased premium passes: voluntary refund within **14 days of purchase**. Used passes: no automatic change-of-mind refund. Duplicate payments reconciled and refunded. Technical failures: restore the entitlement or refund, as appropriate. **Australian Consumer Law and statutory rights always prevail**; the 14-day window never restricts statutory remedies. Subscription refunds are assessed under policy and consumer law. |
| Trials | No paid trials at launch. Free membership is the trial experience. No trial subscriptions. |
| Promotional codes | Future feature; disabled at launch; no redemption or Stripe promo codes in Phase 3. |
| Switching | Upgrades take effect immediately **after verified settlement** of the prorated amount. Downgrades take effect at the next renewal. Cancellation keeps paid benefits to the end of the paid period (except immediate deletion or another approved policy). No duplicate grants on tier changes; cycling must not create unearned credits. |
| Account deletion | Allowed even with an active subscription.<br>**Billing:** cancel future billing; confirm the cancellation before irreversible deletion; prevent further scheduled charges.<br>**Deliveries:** cancel pending scheduled deliveries.<br>**Data:** keep only records needed for legal, financial, security and dispute purposes, and no unnecessary personal data.<br>**To document:** how unused passes and pending refunds are handled.<br>**Failure:** if billing cancellation fails, keep a recoverable deletion-pending state and retry safely. |
| Scheduled cards | **Pause ALL scheduled deliveries** (regular, premium, 3D, AR) while a paid membership is suspended. Purchased passes and Free allowances do not bypass the pause.<br>**Preserve:** schedules, recipients and configuration.<br>**Notify** the customer.<br>**Paused deliveries** consume nothing.<br>**After recovery:** never auto-send overdue cards without explicit customer confirmation; future-dated schedules may resume after validation.<br>**No duplicate deliveries.** |
| Pricing | Unchanged; the single source stays `src/modules/billing/catalogue.ts` (Free 10/month + welcome; Plus $10/$60, 50 incl. 5 premium monthly, annual gets monthly allocations; Corporate $20/$120, 1,000 incl. 100 yearly, cumulative 83/84 & 8/9; Unlimited $30/$180 explicit; Event $60/500; premium card $2.99). |

---

## 2. Existing architecture findings (read-only review)

| Area | Finding | Consequence for Phase 3 |
|---|---|---|
| Wallet ledger | `CreditGrant.remaining` is changed only by conditional decrements on `FOR UPDATE` rows, protected by `CHECK (0 ≤ remaining ≤ amount)`. `LedgerEntry` is append-only (a trigger blocks UPDATE, DELETE and TRUNCATE), and `ledger_delta_by_kind` ties the delta sign to the kind. `reconcile()` proves `remaining = Σ delta`. | Reuse as-is. Passes become grants in this same ledger; refund holds and releases are new ledger kinds with signed deltas; nothing is rewritten. |
| Grant idempotency | `@@unique([accountId, grantKey])` plus `grantCredit()` ON CONFLICT DO NOTHING | Pass grants are keyed `purchase:<orderId>:<n>`, so duplicate webhooks or retries are no-ops. |
| Engine entry points | **Every** credit consumer goes through `reserveCredits` (publish `src/modules/wallet/publish.ts`, scheduling `src/modules/scheduling/service.ts:132`) and `settleReservation` (publish commit, scheduling cancel `:208`, delivery worker commit and release `src/modules/delivery/queue.ts:91/112/134`). | Pass redemption, holds, releases and commits are implemented once, in the engine, and every path inherits them. |
| Premium rule today | A premium send = 1 TOTAL + 1 PREMIUM (period PREMIUM or the welcome gift), spent TOTAL → PREMIUM in a fixed order. With no TOTAL, the welcome gift is untouched (`InsufficientCreditsError("TOTAL")`). | Kept exactly as the allowance path. A pass path is added only when that path cannot be satisfied (approved: allowances first). |
| Reservations | `CreditReservation` HELD → COMMITTED \| RELEASED (trigger); release restores only while the original grant is valid. | Passes never expire (`validTo` NULL), so a released held pass is always restored. |
| Periods | `periodFor(anchor, now, months)` is pure UTC, clamps to month end and never drifts; Free is anchored on `CreditAccount.periodAnchor`; grants are lazy and idempotent. | 3B reuses `periodFor` with a subscription anchor (`BillingSubscription.billingAnchor`). |
| Plans | `assignPlan` expires current-period PLAN_PERIOD grants and grants the new allowance **minus what was consumed this period**, so cycling cannot create credits. Only Free and Plus rows exist; `loadEntitlements` refuses unlimited and EVENT periods. | 3B/3D build on it; Corporate and Unlimited rows and unlimited support come in 3B. |
| E1 billing tables | `BillingCustomer`, `BillingSubscription` (lifecycle fields already present: `entitlementState`, `paidThrough`, `graceEndsAt`, `graceInvoiceId`, pending change), `BillingOrder` (one-time orders, idempotency, intent fields), `BillingPayment`, `StripeEvent`; all `livemode = false` by CHECK. | Reused. `BillingOrder` is the purchase reference for passes. No second payment table. |
| Scheduling and delivery | `ScheduledDelivery` with lease and fencing tokens; the worker claims due rows with SKIP LOCKED and commits the reservation in the same transaction as publishing. | 3E adds a suspension check **inside** the claim/publish transaction (not only at scheduling time) and a PAUSED path. |
| Account deletion | Not implemented (`docs/release-gates.md` C); `releaseAllHeld` exists; `CreditAccount.userId` is SetNull. | 3F designs the deletion lifecycle with simulated billing adapters. |
| Card tiers | Explicit server registry; six launch cards STANDARD, Lumi's Wish PREMIUM; golden tests exist (E1). | Preserved; re-asserted in every subphase. |

---

## 3. Proposed services (all server-only, `src/modules/wallet` / `src/modules/billing`)

| Service | Subphase | Responsibility |
|---|---|---|
| `wallet/passes.ts` | 3A | Premium pass purchase grant, earmark (card-specific reservation) and release, refund hold / complete / fail, redemption reversal, authorised admin correction, refund eligibility, pass reconciliation |
| `wallet/engine.ts` (extended) | 3A | Premium redemption order: earmarked pass for its card → allowance (TOTAL + PREMIUM) → general pass. Pass status kept in step with reserve, commit and release. |
| `billing/entitlements.ts` (resolver) | 3B | One server-side answer: effective membership, lifecycle state, period, regular/premium allowance, passes, welcome, unlimited, grace, suspension, scheduled-delivery eligibility |
| `billing/allocation.ts` (extended) | 3B | Subscription-anchored monthly slices (Plus monthly and annual), Corporate annual and cumulative monthly, reproducible keys |
| `billing/lifecycle.ts` | 3C | State machine driven by **simulated verified** payment events: activation, renewal, grace (fixed 72 h), suspension, recovery, cancellation |
| `billing/switching.ts` | 3D | Upgrade after simulated settlement, downgrade at renewal, interval changes, transition history |
| `delivery` eligibility hook | 3E | Suspension check at claim/publish time; PAUSED schedules; overdue confirmation; notification events (not sent) |
| `billing/refunds.ts`, `account/deletion.ts` | 3F | Refund request lifecycle (eligibility, statutory override, pending, completed/failed, reconciled); deletion lifecycle with simulated billing adapter and retryable deletion-pending |

## 4. Proposed schema changes (additive; per subphase)

| Subphase | Change |
|---|---|
| **3A** | `GrantUnit` + `PREMIUM_PASS`; `LedgerKind` + `REFUND_HOLD` (Δ < 0), `REFUND_RELEASE` (Δ > 0), with the delta CHECK extended for the two new kinds only. New `PremiumPass` (one row per purchased pass: purchase reference, status, earmark, current hold, refund timestamps; transition trigger). New append-only `PremiumPassEvent` (audit trail with actor and evidence; trigger blocks UPDATE and DELETE). |
| 3B | `Plan` rows `corporate`, `unlimited` (non-purchasable); unlimited entitlement keys; `GrantSource` + `SUBSCRIPTION_PERIOD`, `ORG_ALLOCATION`; `CreditReservation.entitlement` (`ALLOWANCE` \| `PASS` \| `UNLIMITED`) if needed for Unlimited sends |
| 3C | `BillingSubscription.entitlementState` gains `CANCEL_SCHEDULED` / `CANCELLED` mapping (or a single documented mapping onto existing values); `MembershipTransition` audit table (append-only) |
| 3D | **As built:** new append-only-status table `SubscriptionChange` (durable change identity, settlement, anchor audit, carry), one-open-change partial unique index, CHECKs, transition trigger, and a narrow anchor-change exception in `billing_subscription_lifecycle_guard` (migration `20261128180000_subscription_switching`) |
| 3E | **As built:** `ScheduleStatus` + `PAUSED`, `AWAITING_CONFIRMATION`; hold/history columns on `ScheduledDelivery` (`holdReason`, `pausedAt`, `lastPauseReason`, `holdRef`, `resumedAt`, `confirmedAt`, `originalDeliverAtUtc`, `supersededReservationId`); `NotificationIntent.reason` + `acknowledgedAt` and four in-app kinds; replaced schedule and reservation guards with declared exceptions (migration `20261129090000_scheduled_delivery_protection`) |
| 3F | **As built:** `RefundRequest` + append-only `RefundEvent` (REQUESTED → UNDER_REVIEW → APPROVED/REJECTED → AWAITING_PROVIDER → REFUNDED/FAILED, CANCELLED; caps, staff authorisation CHECKs); `AccountDeletion` (REQUESTED → IDENTITY_CONFIRMED → ACCOUNT_RESTRICTED → BILLING_CANCELLATION_PENDING → FINANCIAL_RESOLUTION_PENDING → DATA_REMOVAL_PENDING → COMPLETED, RETRY_REQUIRED); `FinancialResolution`; `LegalHold`; `RetentionRun`; `CreditAccount.closedAt`; pass status FORFEITED (migration `20261202090000_refunds_account_deletion`) |

All migrations are additive. Migration and dry-run validation happen only on isolated local databases. The admin-branch migrations (21–22 Nov) are re-checked in both orders at each checkpoint.

## 5. State-transition diagrams

### 5.1 Premium pass (3A)
```mermaid
stateDiagram-v2
  [*] --> AVAILABLE: purchase grant (GRANT +1)\n[earmarked for its card 7 days if card-specific]
  AVAILABLE --> HELD: redemption reserve (RESERVE −1)
  HELD --> AVAILABLE: release, e.g. schedule cancelled / delivery dead-letter (RELEASE +1)
  HELD --> REDEEMED: commit when the card publishes (COMMIT 0)
  REDEEMED --> AVAILABLE: authorised redemption reversal after eligible delivery failure (REFUND +1)
  AVAILABLE --> REFUND_PENDING: refund approved & submitted (REFUND_HOLD −1)
  REFUND_PENDING --> AVAILABLE: refund failed: entitlement restored (REFUND_RELEASE +1)
  REFUND_PENDING --> REFUNDED: refund completed (no balance change)
  REFUNDED --> [*]
```
Earmark (card-specific reservation) is orthogonal: `AVAILABLE` + `intentRef` until `intentExpiresAt` (7 days) or an explicit release; it never changes the balance.

### 5.2 Membership lifecycle (3C/3D, design)
```mermaid
stateDiagram-v2
  [*] --> FREE
  FREE --> PENDING_ACTIVATION: checkout started (simulated)
  PENDING_ACTIVATION --> FREE: initial payment failed / expired (no paid benefit)
  PENDING_ACTIVATION --> ACTIVE: first verified payment
  ACTIVE --> ACTIVE: verified renewal (new period allocation)
  ACTIVE --> GRACE: renewal failed (deadline = first failure + 72 h, fixed)
  GRACE --> GRACE: further failures (no extension)
  GRACE --> ACTIVE: verified payment ≤ 72 h
  GRACE --> SUSPENDED: deadline passed → Free entitlements, all schedules paused
  SUSPENDED --> ACTIVE: verified payment later → restore, revalidate schedules, overdue needs confirmation
  ACTIVE --> CANCEL_SCHEDULED: cancel at period end
  CANCEL_SCHEDULED --> ACTIVE: resumed before period end
  CANCEL_SCHEDULED --> CANCELLED: period ends → FREE
  SUSPENDED --> CANCELLED: billing gives up → FREE
  CANCELLED --> FREE
  FREE --> DELETION_PENDING: deletion requested
  ACTIVE --> DELETION_PENDING: deletion requested (billing cancellation pending)
  DELETION_PENDING --> DELETION_PENDING: billing cancellation failed → retry
  DELETION_PENDING --> DELETED: billing confirmed, deliveries cancelled, obligations reconciled, personal data removed (financial records pseudonymised)
```
One representation: `BillingSubscription.entitlementState` is the authority for paid state, and the membership shown to the customer is derived by the 3B resolver. No duplicate flags.

### 5.3 Scheduled delivery under suspension (3E, design)
```mermaid
stateDiagram-v2
  SCHEDULED --> PROCESSING: worker claim (re-checks membership in the same transaction)
  SCHEDULED --> PAUSED: membership suspended (at claim time or by a sweep)
  PAUSED --> SCHEDULED: recovery & still future-dated (revalidated)
  PAUSED --> AWAITING_CONFIRMATION: recovery & overdue
  AWAITING_CONFIRMATION --> SCHEDULED: customer confirms
  AWAITING_CONFIRMATION --> CANCELLED: customer cancels (credit released)
  PROCESSING --> PUBLISHED
```

## 6. Dependencies between subphases
- **3A** stands alone: ledger + engine + passes. Needed by 3F (pass refunds) and by the 3B resolver (pass counts).
- **3B** needs 3A (pass counts) and the E1 `BillingSubscription` fields; it is the prerequisite for 3C–3E.
- **3C** needs 3B; it drives 3E (suspension) and 3D (renewal and switch points).
- **3D** needs 3B + 3C.
- **3E** needs 3C (suspension state) and the 3B resolver.
- **3F** needs 3A (pass refunds), 3C (cancellation), 3E (delivery cancellation).
- **3G** integrates everything.
- **E2 dependency:** none of 3A–3G needs real Stripe objects; all payment inputs are simulated, verified events in tests. Wiring webhook handlers to grants and actual refunds or cancellations remains E2/E3 work.

## 7. Risks
| Risk | Mitigation |
|---|---|
| Changing the premium spend path could alter existing Free/Plus behaviour | The allowance path is unchanged and tried first; passes are a fallback only when they exist; existing wallet and welcome tests must pass unchanged; new golden tests |
| Ledger CHECK change | Only two kinds are added; existing kinds keep identical rules; verified against existing data in the dry run |
| Refund vs redemption races | Both take the same grant row lock (`FOR UPDATE`) and use conditional transitions; 50-way concurrency tests |
| Earmark expiry without a job | Computed from `intentExpiresAt` at read and spend time; deterministic with a controlled clock |
| Pass status drifting from ledger balance | Engine updates both in one transaction; `reconcilePasses()` invariant check + tests |
| Admin migration ordering | Both-order check repeated at each checkpoint |

## 8. Outstanding business decisions (before the relevant subphase)
| # | Decision | Needed by |
|---|---|---|
| P3-1 | Unused passes: voluntary refund within 14 days of the verified purchase. Used passes: no voluntary refund; staff-authorised statutory refunds (money only, card stays delivered, no new pass, no negative balance), duplicate-payment and defective-service refunds, each with an authorised actor, reason, evidence reference and immutable audit. No blanket exclusion of statutory rights. Subscription refunds: explicit staff entitlement decision KEEP_COVERAGE (default) or END_COVERAGE_NOW (owner decision 2 Dec 2026); never automatic. | **[APPROVED] 2 Dec 2026**; implemented in 3F |
| P3-2 | Deletion never requires using up passes. Summary before confirmation; eligible refunds can be requested first; remaining passes are forfeited only after informed confirmation (compensating ledger entries); statutory rights preserved; nothing refunded automatically. Open money matters move to an account-independent resolution record that keeps the contact email ONLY while unresolved (owner decision 2 Dec 2026). | **[APPROVED] 2 Dec 2026**; implemented in 3F |
| P3-3 | Upgrade mid-period: the new tier's allowance **minus membership usage already consumed in the same entitlement period** (passes and the welcome gift never count), applied only after verified settlement. **Free → paid:** Free sends used in the Free period containing the activation are deducted **once** from the first paid period (6 used → 44 of 50; premium sub-allowance untouched). | **[APPROVED] 27 Nov 2026**; implemented in 3D |
| P3-4 | Monthly → annual: applied only after verified settlement; billing anchor reset to the **verified** new period start, old/new anchor recorded in the change and its audit event; usage of the replaced monthly period deducted from the first annual monthly allowance (no double grant). Annual → monthly: at the end of the paid year, anchor = verified renewal start. Same-interval changes keep the anchor. | **[APPROVED] 27 Nov 2026**; implemented in 3D |
| P3-5 | Corporate transitions (monthly → annual mid-year: annual grant = 1,000 − already allocated this year) | **DEFERRED to Phase 5** (3D refuses Corporate switching in code and by a database CHECK) |
| P3-6 | Free allowance anchor after suspension, cancellation or return to Free: the account's **original Free anniversary**; never reset; no duplicate Free allowance per period; consumed Free allowance reconciled; cycling cannot add Free credits; passes and welcome rules preserved. | **[APPROVED] 27 Nov 2026**; implemented in 3B |
| P3-9 | Corporate monthly allocation: **fixed position within the subscription year**; no allocation for unpaid months; no mid-year cycle reset; no rollover; deterministic cumulative formula. | **[APPROVED] 27 Nov 2026** (as implemented in 3B) |
| P3-10 | Scheduling horizon for Corporate and Unlimited: **temporary one-month horizon retained** (Plus keeps 12). Not approval of their final commercial scheduling benefit. | **[APPROVED as temporary] 27 Nov 2026**; final benefit still open before activation |
| P3-11 | When an existing paid entitlement period becomes active again, restore **only its unused allowance** (total and premium sub-allowance), preserving the period identity, passes and history. A genuinely new paid period is granted exactly once. No expired historical allowances. | **[APPROVED] 27 Nov 2026**; implemented (3B bucket rule, 3C recovery paths) |
| P3-12 | Fail closed: an ACTIVE subscription past `paidThrough` with no verified renewal outcome gives the customer **Free entitlements** (Free allowance on the original anniversary, no Unlimited, no paid allowance) until a verified outcome reconciles it; lifecycle state `RENEWAL_UNVERIFIED`, `reconciliationRequired`, scheduled deliveries `HOLD_PENDING_RENEWAL` (enforced in 3E); reconciliation flags it after 48 h. Delayed success restores the paid period (P3-11); delayed failure starts grace from the provider failure time. Switching is refused in this state. | **[APPROVED] 27 Nov 2026**; implemented in 3D |
| P3-7 | Proposed defaults: financial transactions, ledger, financial audit and subscription history 7 years (from the record's own date); non-financial logs and notifications 90 days; backups 30 days (target); sessions revoked immediately; profile and recipients removed on deletion; legal holds, disputes and unresolved matters prevail. Financial purging disabled in code. | **[APPROVED as proposed] 2 Dec 2026**; architecture implemented in 3F; **accountant and legal review required before production activation** |
| P3-8 | Scheduled-delivery suspension and recovery are communicated **in-app**: account dashboard notice, scheduled cards page notice, persistent notification history with dismiss, clear paused status and reason, actions to review membership and overdue cards. Email and push are prepared as disabled channel interfaces; nothing is sent externally. | **[APPROVED] 27 Nov 2026**; implemented in 3E |
| 3E reservations | **Keep credit; recheck Unlimited.** Held credits and passes stay held while paused and are honoured after recovery or a normal move to Free (no second charge). Unlimited-scheduled cards are revalidated at delivery: a credit/pass is reserved then, or the card waits as needs-entitlement. Customer cancellation releases under the existing wallet rules. All deliveries stay paused during suspension or unverified renewal. | **[APPROVED] 27 Nov 2026**; implemented in 3E |

## 9. Test strategy
- **Controlled clocks:** every service takes `now`; there are no real waits.
- **Isolated database:** `mawica_test_e1_20261127` (local cluster 127.0.0.1:5433), with migrations applied there and in the scratch dry-run database only. `mawica_test` is untouched.
- **Every checkpoint:** full suite (648 baseline + new), TypeScript, ESLint, Prisma validate, migrate diff, migration dry run, production build, secret and bundle scan, admin-migration both-order check.
- **Concurrency:** Promise.all with 20–50 parallel operations against the real database, plus `reconcile()` / `reconcilePasses()` zero drift.
- **Golden tests:** six launch cards free, Lumi's Wish premium, welcome gift unchanged, gates off, no UI imports of billing code.

## 10. Phase 3G operational decisions (owner-approved, 2 Dec 2026)
| # | Decision | Status |
|---|---|---|
| OPS-1 | Interrupted deletion: durable, resumable steps; bounded exponential backoff (5 min × 2ⁿ, cap 6 h); escalation after 6 attempts or immediately when the deletion registry is unavailable; the account stays restricted; access is never restored automatically | **[APPROVED]**; implemented in 3G |
| OPS-2 | Unconfirmed provider cancellation: stays pending, escalates after 7 days, personal data removed after 30 days while the cancellation stays an OPEN matter (never marked confirmed); later payments recorded for refund; refund rights preserved | **[APPROVED]**; implemented in 3G (thresholds configurable, documented in the runbook) |
| OPS-3 | Backup restoration: an independent deletion registry outside the database; restore lock (`MAWICA_RESTORE_LOCK`) blocks sessions, sign-in and dispatch; deletions reapplied from the registry before access reopens; fail-safe when the registry is unavailable | **[APPROVED]**; implemented locally (file registry); **production registry infrastructure is a release blocker** |
