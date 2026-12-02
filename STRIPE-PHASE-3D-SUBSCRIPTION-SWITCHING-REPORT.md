# Mawica: Stripe Phase 3D, subscription switching and entitlement protection (report)

| | |
|---|---|
| Date | 27 November 2026 |
| Status | **Phase 3D implemented and validated locally. NOT committed** (awaiting approval). Not pushed. Phase 3E not started. |
| Chain | `main` `6a62b9f` → E1 `c7a92e1` → 3A `ce9d4fd` → 3B `926cf7f` → 3C `3abe064` → 3D (working tree) on `feature/stripe-phase-3-entitlements` |
| Authorisation | Phase 3D local implementation. E1 is the only Stripe gate; **E2 not authorised and not needed.** No Stripe API is called; no webhook is connected to any grant; all seven purchasing gates stay off. |
| Test database | Fresh isolated `mawica_test_p3d2_20261127` (127.0.0.1:5433). `mawica_test` untouched (orphan grants kept). The earlier `mawica_test_p3d_20261127` holds a pre-fix version of the migration and is no longer used. |

## 1. Baseline
- 3C committed as `3abe064` (configured Mawica identity, no co-author line). Suite at that point: 726/726.
- Both stashes and unrelated untracked files (`admin/`, `docs/ci/`, `docs/screenshots/catalogue/*.zip`, `storage/`, `tmp/`) untouched; nothing staged.

## 2. Decisions applied
| # | Decision | Status |
|---|---|---|
| P3-3 | Upgrade = new tier's allowance − membership usage already consumed in the same entitlement period (passes, welcome gift never count). **Free → paid:** Free sends used in the Free period containing the activation are deducted once from the first paid period. | **APPROVED**, implemented; tested with your example (6 used → 44, premium 5, welcome 1) |
| P3-4 | Monthly → annual after verified settlement, anchor = verified new start, old/new anchor audited, replaced-period usage deducted from the first annual month. Annual → monthly at the end of the paid year. | **APPROVED**, implemented and tested (7 used → 43, then 50) |
| P3-5 | Corporate switching | **DEFERRED to Phase 5**; refused in code (`UNSUPPORTED`) and by a database CHECK |
| P3-12 | Missing renewal outcome → **Free entitlements** until reconciled | **APPROVED**, implemented. This deliberately changed 5 existing expectations (§10) |
| States | Switching refused while pending, in grace, suspended, renewal-unverified or cancel-scheduled; cancelling an open change stays allowed | **APPROVED**, implemented and tested |

## 3. Switching architecture
`src/modules/billing/switching.ts` (server-only), on the ONE `BillingSubscription` record:

| Request | Kind | Mode | Applied when |
|---|---|---|---|
| Free → Plus/Unlimited | `ACTIVATION` | immediate | verified first payment (3C activation path); recorded APPLIED with the Free carry |
| Plus → Unlimited (same interval) | `UPGRADE` | IMMEDIATE | verified `CHANGE_SETTLED` fact; anchor kept |
| Unlimited → Plus (same interval) | `DOWNGRADE` | AT_RENEWAL (`effectiveAt = paidThrough`) | verified renewal whose coverage starts at/after the boundary; fresh period, no carry |
| Monthly → annual | `INTERVAL_CHANGE` | IMMEDIATE | verified `CHANGE_SETTLED`; anchor reset to verified start |
| Annual → monthly | `INTERVAL_CHANGE` | AT_RENEWAL | verified renewal at the end of the paid year; anchor reset to that start |
| Paid → Free | `TO_FREE` | waits for the provider | verified `CANCELLATION_SCHEDULED` → SCHEDULED; paid term ends → APPLIED (Free, original anniversary) |
| Tier + interval at once, no-op, Corporate | refused | | `UNSUPPORTED` / `NO_CHANGE` |

- **A request never changes the plan, anchor or any allowance.** Only a verified billing fact does, inside the same transaction as the lifecycle audit and wallet reallocation.
- **Idempotent** per `requestKey` (unique per subscription); the same key for a different target is refused (`KEY_REUSED`).
- **One open change per subscription** (partial unique index). A new request supersedes the open one (`SUPERSEDED`); an identical request returns it.
- **Ownership:** account must own the subscription; live-mode refused.
- **Lifecycle hooks:** a verified cancellation confirms a pending `TO_FREE` and supersedes any other open change; a revoked cancellation cancels a pending `TO_FREE`; an ended subscription applies a scheduled `TO_FREE` (period end) or cancels any other open change.
- **Wallet:** `plannedWithCarry` deducts the carry from exactly one period (the change's `carryPeriodStart`). Subscription grants that no longer belong to the current buckets (old tier, replaced monthly slice) are taken out with compensating EXPIRE entries. Only grants whose validity has started are touched. Passes and the welcome gift are never touched.
- **`lifecycle-core.ts`:** shared helpers split out of `lifecycle.ts` so `switching.ts` and `lifecycle.ts` can share them without a cycle. No behaviour change.

## 4. State diagram (change)
```
REQUESTED ──► AWAITING_SETTLEMENT ──► APPLIED      (verified settlement / verified period end)
    │                │      └──────► FAILED        (payment failed, or settled while not ACTIVE)
    │                └─────────────► CANCELLED / SUPERSEDED
    └──► SCHEDULED ──► APPLIED       (verified renewal at/after effectiveAt)
              └──────► CANCELLED / SUPERSEDED / FAILED
APPLIED, FAILED, CANCELLED, SUPERSEDED are terminal (database trigger); rows cannot be deleted; identity fields are immutable.
```
Subscription lifecycle gains the derived read-time state **`RENEWAL_UNVERIFIED`** (ACTIVE, not cancel-scheduled, `now ≥ paidThrough`).

## 5. Proration interface
- New verified facts: `CHANGE_SETTLED { changeRef, invoiceRef, amountMinor, currency, coveredFrom, coveredTo, priceRef? }`, `CHANGE_PAYMENT_PENDING`, `CHANGE_PAYMENT_FAILED`.
- `amountMinor`: safe integer minor units, |amount| ≤ 10,000,000. `currency` must be `aud`.
- Recorded as `settlementKind` CHARGE (>0) / CREDIT (<0) / ZERO (=0), with fact id and invoice ref. Sign and AUD are database CHECKs.
- **No local estimate** of any amount anywhere. The future E2+ adapter supplies the amounts from re-fetched Stripe invoices.
- Verified money for a change whose subscription is no longer ACTIVE is **recorded but never activates** the target (`FAILED / SUBSCRIPTION_NOT_ACTIVE`). Reconciliation flags it `SETTLED_CHANGE_NOT_APPLIED` for refund or review.

## 6. P3-4 anchor protection
- 3C's rule "the billing anchor is fixed once set" stays, with one narrow database exception. Inside the transaction, `mawica.anchor_change` must name an **open `INTERVAL_CHANGE` of that subscription** whose `toInterval` = new interval ≠ old interval and whose `anchorAfter` = new anchor.
- The service records `anchorBefore`/`anchorAfter` on the change before touching the subscription. The CHANGE_APPLIED audit event names both anchors.
- Tested: a direct anchor update, an unknown change id, a declared change without the recorded anchor, and a change without the interval switch are all rejected.

## 7. P3-12 fail-closed rule
- `resolveMembership`: ACTIVE && `now ≥ paidThrough` → not paid → Free on the account's original anniversary (P3-6). Unlimited is not available after coverage. No subscription grant is ever created beyond coverage.
- `lifecycleSnapshot`: state `RENEWAL_UNVERIFIED`, `reconciliationRequired: true`, `scheduledDelivery: "HOLD_PENDING_RENEWAL"` (an input for 3E; not enforced yet). The 48 h `RENEWAL_OUTCOME_OVERDUE` flag is unchanged.
- Delayed verified success restores the paid period (P3-11 bucket rule), with no duplicate Free grant. A delayed failure starts grace from the provider failure time (original 72 h deadline), not processing time.

## 8. Database changes (migration `20261128180000_subscription_switching`, additive)
- Enums: `SubscriptionChangeKind`, `SubscriptionChangeStatus`, `SettlementKind`; six new `SubscriptionLifecycleKind` values (`ADD VALUE IF NOT EXISTS`).
- Table `SubscriptionChange`:
  - identity, from/to plan and interval, mode, `effectiveAt`
  - settlement fields
  - `anchorBefore`/`anchorAfter`
  - `carryTotal`/`carryPremium`/`carryPeriodStart`
  - `failureReason`, `appliedAt`
  - FK Restrict to `BillingSubscription`
- Indexes: unique (subscription, requestKey); partial unique **one open change per subscription**.
- CHECKs:
  - AUD only
  - settlement sign
  - settlement needs a fact id
  - carry ≥ 0 with premium ≤ total
  - AT_RENEWAL needs `effectiveAt`
  - `appliedAt` ⇔ APPLIED
  - no Corporate
- Trigger `subscription_change_guard`: no delete, immutable identity, allowed transitions only, terminal stays terminal.
- `billing_subscription_lifecycle_guard` (CREATE OR REPLACE): identical 3C rules plus the narrow anchor exception (§6).
- `scripts/migration-dryrun.sh`: rewind recipe for this migration.

## 9. Changed files (uncommitted)
| File | Change |
|---|---|
| `prisma/schema.prisma`, `prisma/migrations/20261128180000_subscription_switching/` | §8 |
| `src/modules/billing/switching.ts` (new) | switching service, lifecycle hooks, change reconciliation |
| `src/modules/billing/lifecycle-core.ts` (new) | shared lifecycle helpers + `RENEWAL_UNVERIFIED` derivation |
| `src/modules/billing/lifecycle.ts` | `CHANGE_*` facts and validation, optional `priceRef`, hooks (activation, renewal/recovery, cancellation, end, expiry), snapshot fields, three new reconciliation problems |
| `src/modules/wallet/allowances.ts` | P3-12 lapse rule; `carryFor`, `plannedWithCarry`, `bucketsUsage`, `freeUsageAt`; non-current subscription grants taken out |
| `src/modules/wallet/resolver.ts` | carry-aware projection; `pendingChange` |
| `scripts/migration-dryrun.sh` | rewind recipe |
| `tests/subscription-switching.test.ts` (new) | 27 tests |
| `tests/wallet.test.ts` | guard extended (below) |
| `tests/membership-allowances.test.ts`, `tests/subscription-lifecycle.test.ts` | expectations changed by approved policy (§10) |

**Guard test (policy-preserving):** `switching.ts` is added to the `planKey` allow-list because it writes the **BillingSubscription** plan after a verified change. New assertions make sure it:
- never references `creditAccount.`, `"CreditAccount"` or `assignPlan`;
- writes `planKey` only inside `billingSubscription.update` for its own subscription.

`assignPlan` remains only in `wallet.ts`.

## 10. Existing expectations changed (deliberate, disclosed)
Nothing was skipped or loosened. Each change replaces a "rejected" expectation with the approved outcome, and keeps the "no paid allowance beyond coverage" assertions.

1. `membership-allowances` annual month 13: Free send succeeds; still exactly 24 subscription grants; membership `free`.
2. `membership-allowances` Corporate month 2 unpaid: Free send succeeds; Corporate total still 83+8; membership `free`.
3. `subscription-lifecycle` annual "not yet renewed": Free; still 24 subscription grants; then the renewal path unchanged (26).
4. `subscription-lifecycle` ACTIVE past coverage: Free; `RENEWAL_UNVERIFIED`, `reconciliationRequired`, `HOLD_PENDING_RENEWAL`; no grant at/after P1; the 48 h overdue flag unchanged.
5. `subscription-lifecycle` revoked cancellation: `ACTIVE` just before P1 and `RENEWAL_UNVERIFIED` at P1. This is a fifth P3-12 consequence; the question disclosed three, and four were planned.
6. `subscription-lifecycle` activation events: now `[FACT_RECEIVED, ACTIVATED, CHANGE_APPLIED]`, the activation recorded as an applied change (P3-3).

## 11. Test results (fresh `mawica_test_p3d2_20261127`)
| Check | Result |
|---|---|
| Full suite | **753/753** (38 files) = 726 existing + 27 new |
| TypeScript `tsc --noEmit` | ✅ |
| ESLint `src tests scripts` | ✅ 0 errors; 2 pre-existing warnings in `tests/email-resend.test.ts` (untouched) |
| `prisma validate`, `migrate diff` (migrations vs schema) | ✅ valid, no drift |
| Migration dry run (source `mawica_test_p3d2_20261127`) | ✅ empty DB → all; no drift; upgrade: **all pre-existing tables identical** (only `SubscriptionChange` differs, because the rewind drops it); no drift after upgrade; **0 columns removed or changed** |
| Admin branch combo (`feature/admin-deployment-r1` migrations, both orders, incl. 3D) | ✅ both orders: 39 tables, 148 constraints |
| `next build` | ✅ |
| Secret scan (`scripts/scan-stripe-secrets.mjs` + changed files) | ✅ 954 source / 128 client files, 0 findings |
| Client bundle | ✅ no keys, secrets, `SubscriptionChange`, switching code or Stripe.js |
| Whitespace | ✅ tracked diff and new files clean |
| Purchasing gates | ✅ all seven `false` (also asserted in tests) |
| Free experience smoke (`next start`) | ✅ `/`, `/create`, `/about`, `/account`, `/api/health` 200; `/api/wallet` 401 unauthenticated; unknown card 404; "Create Your Free Card" present; no prices or checkout on the page; 0 server errors |

New tests cover:
- Free→Plus 6→44 (once only, no duplicate activation).
- Plus→Unlimited after CHARGE (anchor kept, Plus grants taken out); failed and pending upgrade payments; ZERO settlement; CHECKed sign/AUD; 8 concurrent duplicate settlements → 1 apply.
- Passes kept across upgrade and downgrade.
- Unlimited→Plus at renewal (fresh 50/5); cancelling and replacing a pending downgrade; one-open index; no early application.
- Monthly→annual (anchor reset audited, 43 then 50) and annual→monthly at year end; unauthorised anchor changes rejected.
- Paid→Free via verified cancellation (original anniversary, 10); revoked cancellation; cancellation supersedes a downgrade.
- Idempotency and key reuse; 10 concurrent requests → 1 open change.
- Ownership, Corporate, no-op and combined changes refused; pending/grace/suspended/unverified/cancel-scheduled refused, with cancel still allowed.
- Settlement while suspended recorded but never applied (flagged); malformed facts rejected; foreign change rolled back entirely.
- Change rows durable.
- P3-12: Free, Unlimited off after coverage, delayed success restores, delayed failure keeps the original 72 h deadline.
- Gates and no Stripe imports.

## 12. Reconciliation (whole test database after the full run)
| Check | Result |
|---|---|
| Ledger drift (grant `remaining` vs ledger) | 0 |
| Pass balance mismatches | 0 |
| Notification intents sent | 0 |
| Grace not exactly 72 h | 0 |
| Subscriptions with > 1 open change | 0 |
| Applied upgrades/interval changes without a verified settlement | 0 |
| Interval changes applied without anchor audit | 0 |
| Non-AUD settlements / Corporate changes / live-mode subscriptions | 0 / 0 / 0 |
| Allowance periods beyond coverage | 3: all from the 3C test that inserts a corrupt grant **on purpose** to prove the check is not vacuous (one per suite run; that account is excluded from the afterAll check). Real drift: 0 |
| Changes by status | APPLIED 198, SUPERSEDED 24, CANCELLED 15, FAILED 6, SCHEDULED 5, AWAITING 10 |

Per-suite `afterAll` (switching file): `reconcile`, `reconcilePasses` zero drift, with no `ALLOWANCE_BEYOND_COVERAGE` and no `CHANGE_PLAN_MISMATCH`.

New lifecycle reconciliation problems:
- `SCHEDULED_CHANGE_OVERDUE`: more than 48 h past the boundary.
- `SETTLED_CHANGE_NOT_APPLIED`
- `CHANGE_PLAN_MISMATCH`: the subscription plan or interval differs from the latest applied change.

## 13. Security review
- No Stripe SDK import, no network call, and no Checkout, subscription, invoice or refund API in any 3D file (asserted by a test).
- Request keys are validated (`[A-Za-z0-9_-]{8,80}`). Change refs must be UUIDs and price refs `price_…`. All SQL is parameterised: `$queryRawUnsafe` is used only with constant column lists and positional parameters.
- Ownership is checked on request, cancel and every settlement. A foreign change ref aborts the whole fact transaction.
- No card data, amounts or secrets in logs. Audit `detail` holds plan names, counts and anchors only.
- Concurrency: subscription row lock (`FOR UPDATE`) plus change row lock, the one-open-change unique index, and fact dedupe.

## 14. Remaining risks and open items
- **Adapter (E2+):** mapping Stripe proration invoices and `subscription_schedule` phases to `CHANGE_SETTLED` and renewals is designed but not built. Before any sandbox test, it must re-fetch objects and verify the amounts, currency and coverage.
- **Scheduled deliveries:** `HOLD_PENDING_RENEWAL` and `BLOCKED_SUSPENDED` are exposed, not enforced. Enforcement is 3E.
- **Upgrade carry for Unlimited** is recorded for audit but has no effect, because Unlimited has no countable allowance. It will matter only if a higher countable tier is ever added.
- **Settled-but-not-applied** money needs a refund or review workflow (3F, with P3-1).
- **Corporate switching** is deferred to Phase 5 (P3-5).
- Old test DB `mawica_test_p3d_20261127` holds the pre-fix migration. It can be dropped with your approval (not done).

## 15. Proposed Phase 3D commit message
```
feat(billing): add subscription switching and renewal-outcome protection
```
(Configured Mawica identity; no co-author line.)

## 16. Phase 3E GO / NO-GO
**GO, conditional on your approval of this 3D work.** 3E (scheduled deliveries under suspension and an unverified renewal) can build directly on `lifecycleSnapshot().scheduledDelivery` (`BLOCKED_SUSPENDED`, `HOLD_PENDING_RENEWAL`) and `recoveredAt`.

P3-8 (the channel for the "deliveries paused" notice) is needed before or during 3E.
