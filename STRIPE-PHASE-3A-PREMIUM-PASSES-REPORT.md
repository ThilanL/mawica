# Mawica: Stripe Phase 3A, wallet and purchased premium passes (report)

| | |
|---|---|
| Date | 27 November 2026 |
| Status | **Phase 3A implemented and validated locally.** Not committed, not pushed, not deployed. **Phase 3B not started; waiting for approval.** |
| Authorisation | Phase 3 local entitlement development. E1 is the only Stripe gate; **E2 is not authorised and was not needed.** |
| Plan | `STRIPE-PHASE-3-ENTITLEMENTS-PLAN.md` (architecture review, all subphases, diagrams, dependencies, risks, open decisions, test strategy) |

## 1. Repository baseline
| Item | Value |
|---|---|
| `main` | fast-forwarded to `origin/main` = **`6a62b9f`** (PR #28 merged; E1 foundation **`c7a92e1`** present) |
| Branch | **`feature/stripe-phase-3-entitlements`** from `6a62b9f`, no upstream |
| Unrelated work | Untracked `admin/`, `docs/ci/`, screenshot zips, `storage/` and `tmp/` untouched; **2 stashes intact** |
| Test databases | New **`mawica_test_p3a_20261127`** (isolated cluster 127.0.0.1:5433, built from the 11 migrations only); `mawica_test_e1_20261127` also used during development. **`mawica_test` untouched** (orphan grants still present; Phase 3A migration not applied to it). No staging or production connection. |
| Credentials | Never displayed (database URLs built in-shell from the local cluster password files; Stripe untouched) |

## 2. Approved business decisions
Recorded in `STRIPE-PHASE-1B-DECISIONS.md` §0.0 (revision 4):
- refunds (14-day voluntary for unused passes; statutory rights prevail);
- no trials;
- promo codes deferred;
- switching (upgrade after verified settlement, downgrade at renewal, cancel at period end);
- account deletion (with cancellation confirmation and a recoverable pending state);
- scheduled cards paused during suspension, with overdue cards needing confirmation.

Pricing is unchanged in the single catalogue (`src/modules/billing/catalogue.ts`).

## 3. Existing architecture audit (summary; full table in the plan §2)
- The wallet ledger (append-only `LedgerEntry`, guarded `CreditGrant.remaining`, idempotent `grantKey`) is sound and reused.
- **All credit consumers share two engine functions:** publish, scheduling and the delivery worker all call `reserveCredits` / `settleReservation`. Pass redemption therefore lives in the engine and every path inherits it with no caller changes.
- E1 `BillingOrder` is the purchase reference. No new payment table.

## 4. Implementation design
- **A pass is a ledger grant:** `CreditGrant` with unit `PREMIUM_PASS`, amount 1, source `PURCHASE`, `validTo` NULL (never expires), grantKey `purchase:<order id>:<n>`. The balance lives only in the ledger.
- **`PremiumPass`** (one row per pass) holds the purchase reference (order, ordinal), lifecycle status, card-specific earmark, the holding/redeeming reservation, and refund timestamps. It holds **no balance**.
- **`PremiumPassEvent`** is the append-only audit trail: actor type and id, reason, evidence reference, ledger entry, reservation.
- **Premium send order** (engine `spendPremium`):
  1. Pass earmarked for **this** card (sha256 of account + publish/schedule Idempotency-Key), within 7 days.
  2. The allowance: 1 TOTAL + 1 PREMIUM (period or welcome). **Byte-for-byte the previous rule.**
  3. A general pass **alone, with no TOTAL needed.**
  4. Otherwise `InsufficientCreditsError`, with the same TOTAL/PREMIUM semantics and messages as before.

  Standard sends never use passes. The lock order is fixed (TOTAL → PREMIUM → PASS), and other cards' earmarked passes are never touched.
- **Hold, commit and release:** `settleReservation` moves held passes to REDEEMED (commit) or back to AVAILABLE (release) **in the same transaction**. Passes never expire, so a release always restores the credit.
- **Earmark expiry needs no job:** it is evaluated at spend time against `intentExpiresAt` with the controlled `now`. Purchase identity is never rewritten.
- **Not wired anywhere:** `grantPremiumPasses` requires a verified `PAID`, sandbox `BillingOrder` and is referenced only by the wallet module and tests (guard test). No route, webhook handler or UI creates passes. All 7 payment gates are still off.

## 5. Ledger operation definitions (`src/modules/wallet/passes.ts`, `engine.ts`)
| Operation | Who | Ledger | Pass status | Audit event |
|---|---|---|---|---|
| Purchase grant (`grantPremiumPasses`) | system (future verified-payment handler) | `GRANT +1` per pass (idempotent key) | → AVAILABLE (+ earmark for card-specific orders) | PURCHASED (evidence `order:<id>`) |
| Card-specific reservation (earmark) | at purchase | none | AVAILABLE + `intentRef`, expires purchase + 7 days | in PURCHASED |
| Earmark release (`releaseEarmark`) | customer / staff / system | none | earmark cleared (can never be re-added) | EARMARK_RELEASED |
| Redemption hold (`reserveCredits`) | engine | `RESERVE −1` | AVAILABLE → HELD | HELD |
| Redemption (`settleReservation` COMMIT) | engine | `COMMIT 0` | HELD → REDEEMED | REDEEMED |
| Reservation release (`settleReservation` RELEASE) | engine (cancel / dead-letter) | `RELEASE +1` | HELD → AVAILABLE | RELEASED |
| Redemption reversal (`reverseRedemption`) | system or staff **with evidence**; never customer | `REFUND +1` (existing "credit restored" kind) | REDEEMED → AVAILABLE | REDEMPTION_REVERSED |
| Refund reservation (`beginPassRefund`) | customer (voluntary) / staff (statutory) | `REFUND_HOLD −1` | AVAILABLE → REFUND_PENDING | REFUND_PENDING |
| Refund completion (`completePassRefund`) | system on refund confirmation; idempotent | none | REFUND_PENDING → REFUNDED (terminal); order → REFUNDED / PARTIALLY_REFUNDED | REFUNDED |
| Refund failure recovery (`failPassRefund`) | system; idempotent | `REFUND_RELEASE +1` | REFUND_PENDING → AVAILABLE | REFUND_FAILED |
| Administrative correction (`correctPassBalance`) | **identified staff only**, reason + evidence | compensating `ADJUST ±n` to match status | unchanged | ADJUSTED |
| Reconciliation (`reconcilePasses`) | any | — | detects balance/status, missing-row and reservation mismatches | — |

- **Refund eligibility** (`passRefundEligibility`): unused within 14 days → voluntary. Unused at any time **with a staff statutory authorisation** → statutory (the window never limits it). Used (HELD/REDEEMED) → `USED_PASS_REQUIRES_STATUTORY_REVIEW` (Phase 3F).
- **A refund request alone revokes nothing:** only an approved refund takes the hold.

## 6. Database changes (migration `20261128090000_premium_passes`)
- **Enums:** `GrantUnit` + `PREMIUM_PASS`; `LedgerKind` + `REFUND_HOLD`, `REFUND_RELEASE` (added with `IF NOT EXISTS`, so the migration is idempotent and re-runnable); new `PremiumPassStatus`, `PremiumPassEventKind`, `AuditActorType`.
- **Tables:** `PremiumPass` (unique `grantId`, unique `(orderId, ordinal)`, FKs RESTRICT to account, grant, order, reservation); `PremiumPassEvent` (bigserial).
- **Hand-written guarantees:**
  - `ledger_delta_by_kind` recreated with **identical rules for every existing kind**, plus `REFUND_HOLD < 0` and `REFUND_RELEASE > 0`.
  - `credit_grant_premium_pass_shape`: a pass grant is exactly 1, PURCHASE, never expires.
  - Pass CHECKs: ordinal ≥ 1; earmark ref/expiry paired; reservation set ⇔ HELD/REDEEMED; `redeemedAt`, `refundPendingAt`, `refundedAt` consistency.
  - **Transition trigger:** only the approved transitions; purchase identity immutable; earmark release-only; REFUNDED terminal; no deletes (purge opt-in like the ledger).
  - **Append-only trigger** on `PremiumPassEvent`.
- **Additive:** no existing row changes. The only existing object modified is the ledger delta CHECK, re-created with a strict superset of the old rule.

## 7. State-transition diagram
```mermaid
stateDiagram-v2
  [*] --> AVAILABLE: GRANT +1 (earmarked 7 days if card-specific)
  AVAILABLE --> HELD: RESERVE −1
  HELD --> AVAILABLE: RELEASE +1
  HELD --> REDEEMED: COMMIT 0
  REDEEMED --> AVAILABLE: REFUND +1 (authorised reversal, evidence)
  AVAILABLE --> REFUND_PENDING: REFUND_HOLD −1
  REFUND_PENDING --> AVAILABLE: REFUND_RELEASE +1 (refund failed)
  REFUND_PENDING --> REFUNDED: (refund completed)
  REFUNDED --> [*]
```

## 8. Changed files
| File | Change |
|---|---|
| `prisma/schema.prisma` | +99 lines (enum values, 3 enums, 2 models, back-relations); nothing removed or reformatted |
| `prisma/migrations/20261128090000_premium_passes/migration.sql` | new migration + hand-written guarantees |
| `src/modules/wallet/engine.ts` | premium spend order (`spendPremium`, `pickGrant`, `pickPass`, `spendPass`, `intentRefFor`); pass status kept in step in `settleReservation`; `balances().passes`. Standard and allowance paths unchanged in behaviour. |
| `src/modules/wallet/passes.ts` | **new**: pass operations, eligibility, reconciliation |
| `tests/premium-passes.test.ts` | **new**: 26 tests |
| `scripts/migration-dryrun.sh` | rewind recipe for the new migration; optional guarded `DRYRUN_SOURCE_URL` (isolated `mawica_test[_suffix]` on 127.0.0.1:5433 only, read-only) |
| `docs/wallet.md` | premium-pass section |
| `STRIPE-PHASE-1B-DECISIONS.md` | revision 4 decision register |
| `STRIPE-PHASE-3-ENTITLEMENTS-PLAN.md`, this report | **new** |

No dependency changes. No UI, route, webhook, catalogue or gate changes.

## 9. Test results
| Run | Result |
|---|---|
| **Full suite** on fresh `mawica_test_p3a_20261127` | **674 / 674 passed** (35 files) = 648 baseline + 26 new |
| After the run | 0 ledger drift (`remaining = Σ delta`), 0 pass balance/status mismatches, 33 test passes |
| Wallet, scheduling, delivery and API regression on the changed engine | 174 / 174 |
| Premium pass + billing + wallet focused re-run (final code) | 129 / 129 |

**New tests (26):**
- **Purchase:** single grant (ledger, audit, separation from allowance); idempotency (repeat + 20 concurrent, quantity 3); unpaid, wrong-kind and unknown orders refused.
- **Redemption order:** a pass works with no regular allowance left (no TOTAL spent); standard sends never use passes; the welcome gift is used before a pass; Plus allowance before a pass; unchanged errors without passes.
- **Earmark:** used for its own card even with allowance available; not usable by other cards for 7 days; becomes general at exactly 7 days; early release.
- **Concurrency:** 20 concurrent sends on one pass → exactly 1; refund vs redemption raced 10× → never both.
- **Survival:** hold → release (400 days later still restored) → hold → commit; passes survive downgrade and 10 years.
- **Refunds:** voluntary refund (pending blocks redemption; completion idempotent; order REFUNDED; ledger `GRANT +1, REFUND_HOLD −1`); 14-day boundary; statutory requires staff; used-pass refusal; a request alone revokes nothing; failure recovery (idempotent, redeemable again).
- **Ownership:** a pass is never touchable by another account.
- **Reversal and correction:** reversal authorisation and evidence; correction staff-only with ADJUST and reconcile clean.
- **Database guarantees:** append-only events; non-deletable passes; illegal transitions; immutable identity; earmark cannot be re-added; REFUNDED terminal; CHECKs for the new ledger kinds and the pass grant shape.
- **Boundaries:** no caller outside the wallet module; gates off; `server-only`.

## 10. Security review
| Area | Result |
|---|---|
| Server-only boundary | `passes.ts` and `engine.ts` are `server-only`; E1 test still asserts no UI imports billing or Stripe code |
| No purchase surface | `grantPremiumPasses` referenced only by the wallet module (test); no route, webhook or UI; 7 gates off; no catalogue change |
| Double spend / double grant | Unique grantKey + unique `(orderId, ordinal)` + unique `grantId`; conditional decrements under `FOR UPDATE`; status transitions conditional and trigger-enforced |
| Refund vs redemption | Same lock order (grant → pass); `REFUND_HOLD` only from AVAILABLE with remaining 1; tested under races |
| Audit integrity | Append-only events with actor and evidence; ledger append-only; compensating entries only; identity immutable |
| Authorisation | Ownership check on every operation; statutory refunds, reversals and corrections restricted to staff/system with evidence |
| Secrets | Scan: 0 of 940 source files, 0 of 128 client-bundle files |

## 11. Migration validation
| Check | Result |
|---|---|
| `prisma validate` / migrations vs schema | ✅ valid / no drift |
| Fresh database from empty (11 migrations) | ✅ |
| `scripts/migration-dryrun.sh` (source `mawica_test_p3a_20261127`) | ✅ step 1 all migrations; step 2 no drift; step 3 upgrade: **every pre-existing table's row count identical**, no drift after upgrade (only the two new tables differ, because the rewind drops them to simulate the pre-migration database); step 4 **0 columns removed or changed** |
| Dry-run source guard | ✅ refuses any source that is not `mawica_test[_suffix]` on 127.0.0.1:5433 |
| Admin-branch migrations, both orders (with E1 + 3A) | ✅ identical end state: 36 tables, 129 constraints |

## 12. Existing functionality preservation
- Full regression green: 648 pre-existing tests pass unchanged. Welcome-gift behaviour, Free/Plus allowances, error messages, scheduling and delivery are unchanged.
- Golden card classification holds: six launch cards free (3D/AR intact), Lumi's Wish premium.
- **Production smoke (`next start`):** `/`, `/create`, `/about`, `/account`, `/api/health` → 200; `/api/wallet` → 401 without a session; unknown card → 404; the home page shows "Create Your Free Card" with no purchase or price UI; 0 server errors.
- TypeScript 0 errors; ESLint 0 errors (3 warnings in untouched files; changed files clean); production build ✅.

## 13. Remaining risks and decisions
| # | Item |
|---|---|
| R1 | Under heavy contention, `SELECT … LIMIT 1 FOR UPDATE` can report "insufficient" when another row was still available (pre-existing engine behaviour, now also for passes). Safe (never overspends), but may show a spurious 402. Revisit with SKIP LOCKED in 3G if needed. |
| R2 | The earmark binds to the publish/schedule Idempotency-Key. The future purchase flow (E2/E3) must reuse the same key for the card being bought. Documented for the checkout design. |
| R3 | `mawica_test` remains contaminated (owner decision pending). Tests are run with `TEST_DATABASE_URL` exported to an isolated database. |
| R4 | `REFUND` (existing kind) is used for redemption reversal. Its meaning, "credit restored to the customer", matches, but finance reporting must not read it as a money refund. Documented. |
| D | Open decisions for later subphases: P3-1 to P3-8 (plan §8). Notably P3-1 (statutory refund of a used pass) and P3-2 (passes at account deletion) before 3F; P3-3/P3-4 before 3D. |

## 14. Phase 3B GO / NO-GO recommendation
**GO for Phase 3B (membership allowance engine and entitlement resolver), subject to owner approval.** 3A is complete, isolated and regression-clean, and needs no E2 dependency. Before or during 3B:
1. Approve this report (and a commit of the 3A work).
2. Confirm **P3-6** (Free allowance anchor after suspension: the original Free anniversary, proposed).
3. 3B will add the Corporate and Unlimited plan rows (non-purchasable), subscription-anchored slices and the central resolver. It still uses simulated verified inputs only, so E2 remains not required.
