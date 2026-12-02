# Mawica: Stripe Phase 3B, membership allowance and entitlement engine (report)

| | |
|---|---|
| Date | 27 November 2026 |
| Status | **Phase 3B implemented and validated locally. NOT committed** (awaiting review). Not pushed. Phase 3C not started. |
| Phase 3A | Approved and committed locally: **`ce9d4fd`** "feat(billing): add purchased premium pass lifecycle and wallet integration" (configured author, no co-author line, not pushed) |
| Branch | `feature/stripe-phase-3-entitlements` (on `main` `6a62b9f`, E1 `c7a92e1`) |
| Authorisation | Phase 3B local implementation. E1 is the only Stripe gate; **E2 not authorised and not needed.** |

## 1. Phase 3A commit checks (done before committing)
- **Diff:** full diff reviewed. Only Phase 3A files were staged (10 files). 0 secret or credential patterns in the staged diff. Unrelated untracked files and **both stashes untouched**.
- **Tests:** 674/674 passing on the fresh `mawica_test_p3a_20261127` database before the commit.
- **Enum retry safety:** the database's enum values equal the schema exactly (`GrantUnit`, `LedgerKind`, `PremiumPassStatus`). `migrate diff` shows no drift (migrations → schema **and** fresh database → schema). `ADD VALUE IF NOT EXISTS` can only skip a value with the identical name, so it cannot hide a different value. Drift checks still catch anything else.
- **Dry-run tooling:** it refuses any data source other than `mawica_test` / `mawica_test_<suffix>` on 127.0.0.1:5433 (tested with a remote URL, which was refused). The scratch target is always `mawica_dev_shadow` on 5433.
- **No payment path:** no route, webhook or UI calls `grantPremiumPasses`, `grantCredit` or `assignPlan` (grep and test). All 7 gates are false.

## 2. Phase 3B implementation summary
- **Allocation** (`src/modules/wallet/allowances.ts`, new) writes recurring allowance grants into the existing append-only ledger, idempotently, for the account's **effective membership**:
  - a live sandbox paid subscription (`BillingSubscription` ACTIVE/GRACE with anchor and paid coverage); or
  - the account plan (Free, or a plan set by the internal wallet operation).
- **Inspection** (`src/modules/wallet/resolver.ts`, new): `resolveEntitlements()` is a **read-only** typed resolver. A test proves it writes nothing.
- **Consumption** (`src/modules/wallet/engine.ts`): unchanged Phase 3A order. Adds the **Unlimited** path (no balance consumed; the reservation is the usage record). `ensurePeriodGrants` now delegates to the allocator; the account-plan path is otherwise unchanged.
- **No parallel wallet, subscription model or catalogue.** Paid allowance amounts come from the authoritative catalogue (`PLAN_ENTITLEMENTS`, test-synced with the seeded Plan rows) and the approved Corporate formula (`src/modules/billing/allocation.ts`).
- **Not implemented** (later subphases): grace and suspension lifecycle (3C), switching and proration (3D), scheduled-delivery suspension (3E), deletion and refunds (3F). No Stripe event is connected to any grant.

## 3. P3-6 approval (Free anniversary)
**[APPROVED]** and recorded in `STRIPE-PHASE-3-ENTITLEMENTS-PLAN.md` §8. Implementation:
- **Anchor:** the Free period is always `periodFor(CreditAccount.periodAnchor)`, the original anniversary. Nothing ever resets it, and no Free period is created by a suspension or transition.
- **Bucket rule:** a period's Free allowance = 10 − Free sends **consumed** in that period. Consumed = RESERVE − RELEASE on that period's Free grants; EXPIRE while a paid membership was live is not consumption.
  - Returning to Free restores exactly the unconsumed part with `period:free:<start>:TOTAL:r<n>`.
  - However many transitions happen, a Free period never provides more than 10 sends (tested by cycling twice).
- **No duplicates:** base key + `:r<n>` sequence, created under the account lock.
- **Deterministic:** an account with no grant for the current Free period gets the base grant of 10.
- **Welcome gift:** a one-time grant (key `welcome` + tombstone), never touched by transitions (tested).
- **Purchased passes:** never expired or changed by allocation.

## 4. Remaining decision register
| # | Decision | Status / blocks |
|---|---|---|
| P3-1 | Statutory refund of a used pass | open: 3F |
| P3-2 | Passes at account deletion | open: 3F |
| P3-3 | Upgrade mid-period allowance rule | open: 3D |
| P3-4 | Monthly ↔ annual anchor change | open: 3D |
| P3-5 | Corporate transitions | open: 3D / Phase 5 |
| P3-6 | Free anniversary after suspension or return | **APPROVED, implemented** |
| P3-7 | Retention periods after deletion (legal) | open: 3F / production |
| P3-8 | Notification channel for paused deliveries | open: 3E |
| **P3-9** (new) | Corporate interrupted billing / cycle reset: formula month *n* by **position in the subscription year** (implemented: unpaid months get nothing, no mid-year restart, no rollover) vs by number of paid months | open: before Corporate activation. Corporate is not purchasable, so this does not block 3C. |
| **P3-10** (new) | Scheduling horizon for Corporate and Unlimited | open. Currently none granted (they fall back to the Free 1-month default); Plus keeps 12. Does not block 3C. |
| **P3-11** (new) | A paid period that becomes live again within the same period gets its **unconsumed part** back (same bucket rule as P3-6, capped at the period's entitlement) | **Needs confirmation in 3C** (recovery behaviour). Implemented because otherwise a reactivated subscription would get 0 sends for the rest of a period it paid for. |

No unresolved commercial decision was needed to implement 3B's approved scope. P3-9 to P3-11 are flagged rather than assumed.

## 5. Entitlement resolver architecture
`resolveEntitlements(tx, accountId, now, { intentKey? }) → EntitlementSnapshot` (read-only):

| Field | Meaning |
|---|---|
| `membership` | plan, name, source (`SUBSCRIPTION` \| `ACCOUNT_PLAN`), interval, state (`FREE` \| `ACCOUNT_PLAN` \| `ACTIVE` \| `GRACE`), subscriptionId, `paid` |
| `period` | kind (`MONTH` \| `SUBSCRIPTION_YEAR`), start, end, **`boundaries: "[start, end) UTC"`**, anchor, monthInYear (Corporate monthly), `covered` (within paid coverage) |
| `allocation` | `allocated` (false = due but not yet written: **projected**), totalPerPeriod, premiumPerPeriod (null = unlimited) |
| `regular.remaining`, `premiumAllowance.remaining` | current-membership balances (+ projections); null when Unlimited |
| `welcome.available` | one-time welcome premium (allowance path, needs a regular credit) |
| `passes` | general, earmarked, earmarkedForThisCard (with `intentKey`), refundPending |
| `unlimited` | active, usageThisPeriod (auditable reservations, no quota) |
| `reserved` | held reservations (all / premium) |
| `sends.regular` / `sends.premium` | allowed, available (null = unlimited), **via** (`EARMARKED_PASS` \| `UNLIMITED` \| `ALLOWANCE` \| `PASS`), rejection reason (`NO_REGULAR_ALLOWANCE` \| `NO_PREMIUM_ENTITLEMENT`) |
| `scheduledDelivery` | `NOT_EVALUATED_UNTIL_PHASE_3E` (explicitly not enforced yet) |

Responsibilities are separated:
- **Inspection:** resolver.
- **Allocation:** `ensureAllowances` / `ensurePeriodGrants`, called by the engine before each reservation and by the wallet summary.
- **Consumption:** `reserveCredits` / `settleReservation`, inside the callers' existing transactions.

## 6. Membership allocation rules (as implemented)
| Membership | Allowance period | Grants per period (key) | Notes |
|---|---|---|---|
| Free | account month from the original anniversary | 10 TOTAL (`period:free:<start>:TOTAL`, `:r<n>` restorations) | P3-6 bucket rule; welcome gift separate |
| Plus monthly | subscription month from `billingAnchor` | 50 TOTAL + 5 PREMIUM (`sub:<id>:plus-m:<start>:TOTAL\|PREMIUM`) | premium counts against both |
| Plus annual | **monthly** periods within the paid year | 50 + 5 per month, lazily; never 600/60 upfront | nothing beyond `paidThrough` |
| Corporate monthly | subscription month; position *n* in the subscription year | `allocation(n)`: 83/84 TOTAL, 8/9 PREMIUM (`sub:<id>:corp-m:…`) | paid months only; valid that month only (no rollover); P3-9 open |
| Corporate annual | subscription year | 1,000 TOTAL + 100 PREMIUM (`sub:<id>:corp-y:…`) | premium within total |
| Unlimited | subscription month (for usage reporting) | **none**: explicit unlimited, `CreditReservation.unlimited = true` | earmarked card pass still used for its card; general passes kept; no quotas |

- **Switching memberships:** while a paid membership is live, still-spendable Free/account-plan period grants are taken out of the balance with EXPIRE ("paid membership active"). When none is live, subscription grants are expired ("paid membership not active"). Welcome gifts and passes are never touched.
- **Recurring allowances do not roll over.**

## 7. Period calculation strategy
- **Pure UTC arithmetic** (`periods.ts`): boundary *n* = anchor + n months with the day of month clamped to the month's length and the time of day kept; always computed from the **fixed anchor**, never from the previous boundary, so there is no drift.
- **Intervals:** `[start, end)`. The start is inclusive and the end exclusive; the next period starts exactly at the previous end (tested to the millisecond).
- **Anchors:** Free = `CreditAccount.periodAnchor`; paid = `BillingSubscription.billingAnchor`; paid coverage = `paidThrough` (grants capped at it).
- **Tested:**
  - 29/30/31 January anchors → 29 Feb 2028 (leap) / 28 Feb 2027, then back to the anchor day in March;
  - a 29 Feb anchor → the annual year ends 28 Feb 2029;
  - December → January year transition;
  - an anchor that falls on the next local day in Sydney;
  - identical results under `TZ` = UTC, Australia/Sydney, America/Los_Angeles, Asia/Colombo.
- **Time zones:** the customer's time zone is display-only and never affects entitlement periods.

## 8. Corporate allocation examples
| Paid month *n* | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | Σ |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| Total | 83 | 83 | 84 | 83 | 83 | 84 | 83 | 83 | 84 | 83 | 83 | 84 | **1,000** |
| Premium (within total) | 8 | 8 | 9 | 8 | 8 | 9 | 8 | 8 | 9 | 8 | 8 | 9 | **100** |

`allocation(n, T) = ⌊nT/12⌋ − ⌊(n−1)T/12⌋`. Verified end-to-end through real ledger grants with `paidThrough` advanced month by month. One monthly payment unlocks 83 + 8 only, and an unpaid month receives nothing. Annual: one 1,000 / 100 grant for the paid year.

## 9. Database changes (migration `20261128120000_membership_allowances`)
| Change | Why existing models were insufficient |
|---|---|
| `GrantSource` + `SUBSCRIPTION_PERIOD` (`IF NOT EXISTS`) | Distinguishes paid-subscription allowances from Free/account-plan periods. Needed for the membership switch rule and reporting. |
| `CreditReservation.unlimited BOOLEAN NOT NULL DEFAULT false` | Unlimited sends consume no grant, so no ledger row exists. The reservation needs an explicit, immutable marker to be an auditable usage record. Existing rows default to false (correct). |
| `credit_reservation_guard()` `CREATE OR REPLACE` | Identical rules + `unlimited` added to the immutable identity fields |
| CHECK `credit_grant_subscription_period_shape` | Subscription grants always have an end and a `sub:` key |
| CHECK `billing_subscription_paid_state_fields` | ACTIVE/GRACE require `billingAnchor` and `paidThrough` |
| Partial unique index `BillingSubscription_one_live_per_account` | At most one PENDING/ACTIVE/GRACE subscription per wallet, so there is one effective membership |

No new tables. No Plan rows were added: an existing test requires `loadEntitlements("unlimited")` to be refused, and the catalogue is the approved source for paid amounts. Additive only; `prisma/schema.prisma` gains 4 lines.

## 10. Changed files (uncommitted)
| File | Change |
|---|---|
| `src/modules/wallet/allowances.ts` | **new**: membership resolution, subscription periods, planned grants, bucket reconciliation, allocation |
| `src/modules/wallet/resolver.ts` | **new**: read-only entitlement resolver |
| `src/modules/wallet/engine.ts` | `ensurePeriodGrants` delegates to the allocator (account-plan path unchanged); subscription entitlements from the catalogue; Unlimited reservation path; `premiumFromPeriod` includes subscription premium |
| `src/modules/wallet/entitlements.ts` | `Entitlements.unlimited` (false for account plans) |
| `src/modules/wallet/wallet.ts` | wallet summary adds `unlimited` (additive field; existing fields unchanged) |
| `prisma/schema.prisma`, `prisma/migrations/20261128120000_membership_allowances/` | §9 |
| `scripts/migration-dryrun.sh` | rewind recipe for the new migration |
| `tests/membership-allowances.test.ts` | **new**: 24 tests |
| `tests/wallet.test.ts` | the plan-write guard now also lists the two new **read-only** wallet files, and applies its "never writes planKey" assertion to them (strictness unchanged) |
| `STRIPE-PHASE-3-ENTITLEMENTS-PLAN.md` | progress, P3-6 approved, P3-9 to P3-11 |
| this report | **new** |

## 11. Test results
| Run | Result |
|---|---|
| **Full suite** on fresh `mawica_test_p3b_20261127` | **698 / 698 passed** (36 files) = 674 baseline + 24 new |
| Phase 3B tests | 24 / 24 |
| Existing wallet, scheduling, delivery, passes, API and catalogue suites on the refactored engine | all green within the full run |

**New tests (24):**
- **Free:** monthly 10 and the next anniversary; return-from-paid resumes the original period with only the unconsumed part, and cycling twice never exceeds 10; concurrent allocation creates one base and one restoration grant; the welcome gift is never re-granted.
- **Plus:** 5 premium + 45 regular exhausts, then a 6th premium via a pass with no regular credit; 50 regular exhausts; annual gives 12 monthly allocations, never upfront, nothing beyond coverage.
- **Corporate:** the monthly 83/84 & 8/9 sequence with exact 1,000 / 100 sums; one payment never unlocks the year and unpaid months get nothing; annual 1,000/100 with premium counted against both.
- **Unlimited:** 80 sends with zero consumption and no fake balance; usage recorded; premium classification recorded; general passes and welcome kept; an earmarked card pass is still used for its card; the `unlimited` flag is immutable.
- **Integrity:** concurrent allocation (2 grants); concurrent consumption never exceeds total or premium; a failed transaction leaves no partial allocation; one-live-subscription and paid-state constraints; the resolver is read-only.
- **Periods:** 29/30/31 Jan + leap year; 29 Feb anchor; year transition; `[start, end)` exactness; time-zone independence.
- **Unchanged guarantees:** gates off; six launch cards free; Lumi's Wish premium; new modules server-only.

## 12. Ledger reconciliation results (after the full run)
| Check | Result |
|---|---|
| `remaining = Σ ledger delta` (every grant) | **0 drift rows** |
| Pass balance vs status | **0 mismatches** |
| Unlimited reservations with any RESERVE ledger entry | **0** |
| Subscription grants / restoration grants created by tests | 208 / 14, all reconciled |
| Per-test-file `reconcile()` + `reconcilePasses()` in `afterAll` (3A and 3B files) | `[]` |

## 13. Migration compatibility
| Check | Result |
|---|---|
| `prisma validate` / migrations vs schema | ✅ / no drift |
| Fresh database from empty (12 migrations) | ✅ |
| Dry run (source `mawica_test_p3b_20261127`) | ✅ step 1; step 2 no drift; step 3 **row counts identical in every table**, no drift after upgrade; step 4 **0 columns removed or changed** (added `CreditReservation.unlimited`) |
| With Phase 3A | ✅ same chain, full suite green |
| Admin-branch migrations, both orders (E1 + 3A + 3B) | ✅ identical end state (36 tables, 131 constraints) |
| Old `mawica_test` | **untouched** |

## 14. Security review
| Area | Result |
|---|---|
| Server-only | `allowances.ts`, `resolver.ts`, `engine.ts`, `passes.ts` are `server-only`; no UI imports billing or Stripe code (E1 test) |
| No payment wiring | Allocation is driven only by `BillingSubscription` rows (sandbox, created by test fixtures here); no webhook writes them; gates off; no purchase UI |
| Live data | Membership resolution reads `livemode = false` subscriptions only; E1 CHECKs forbid live billing rows |
| Plan integrity | `planKey` is written only by the internal wallet operation (guard test extended, not relaxed) |
| Double allocation | Reproducible keys + unique `(accountId, grantKey)` + account lock + recompute under lock; concurrency tests |
| Over-consumption | Conditional decrements under `FOR UPDATE`; concurrency tests on total and premium sub-allowance |
| Unlimited | No balance, no quota; immutable usage marker; existing rate limits unchanged |
| Secrets | 0 of 945 source files, 0 of 128 client-bundle files |

## 15. Existing functionality preservation
- All pre-existing tests pass unchanged (only the planKey guard's allow-list was extended, with the same assertions). Free behaviour for accounts without a subscription is identical (base grant key, amount and validity unchanged).
- **Production smoke (`next start`):** `/`, `/create`, `/about`, `/account`, `/api/health` → 200; `/api/wallet` → 401 without a session; unknown card 404; home shows "Create Your Free Card" with no price or purchase UI; 0 server errors.
- TypeScript 0 errors; ESLint 0 errors (2 warnings in untouched files; changed files clean); production build ✅.

## 16. Remaining risks
| # | Risk |
|---|---|
| R1 | The wallet UI (`WalletView`) does not yet render subscription or Unlimited states (API adds `unlimited`; there are no paid customers in E1). UI work belongs with activation (3G / E3). |
| R2 | P3-11 restoration (paid period live again) is implemented by analogy with P3-6 and needs 3C confirmation. |
| R3 | Corporate interrupted-billing rule (P3-9) and Corporate/Unlimited scheduling horizon (P3-10) open; both are non-purchasable. |
| R4 | Allocation adds a few queries per reservation (bucket state). Acceptable at current scale; can be cached per transaction in 3G if needed. |
| R5 | Unlimited usage is counted by reservation insert time (database clock), which is correct in production; tests use the real clock for that assertion. |
| R6 | Carried over: the `LIMIT 1 FOR UPDATE` spurious-402 under extreme contention (3A R1); `mawica_test` contamination (owner decision). |

## 17. Phase 3C GO / NO-GO recommendation
**GO for Phase 3C (subscription lifecycle and 72-hour grace), subject to:**
1. Owner review and approval of 3B, then a local commit (proposed message: `feat(billing): add membership allowance engine and entitlement resolver`).
2. Confirmation of **P3-11** (restoring the unconsumed part of a paid period when it becomes live again). 3C's recovery rules depend on it.
3. P3-9 and P3-10 do not block 3C (Corporate is not purchasable; horizons are 3E/activation).

3C will still use simulated, verified payment events only. E2 remains not required.
