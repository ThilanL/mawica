# Mawica: Stripe Phase 3C, subscription lifecycle and 72-hour grace (report)

| | |
|---|---|
| Date | 27 November 2026 |
| Status | **Phase 3C implemented and validated locally. NOT committed** (awaiting approval). Not pushed. Phase 3D not started. |
| Phase 3B | Approved and committed locally: **`926cf7f`** "feat(billing): add membership allowance engine and entitlement resolver" (configured author, no co-author line) |
| Chain | `main` `6a62b9f` → E1 `c7a92e1` → 3A `ce9d4fd` → 3B `926cf7f` → 3C (working tree) on `feature/stripe-phase-3-entitlements` |
| Authorisation | Phase 3C local implementation. E1 is the only Stripe gate; **E2 not authorised and not needed.** No Stripe call is made; no webhook is connected to any grant. |

## 1. Phase 3B commit checks (done before committing)
- **Tests and checks:** 698/698; TypeScript, ESLint (changed files 0 problems), `prisma validate` and `next build` all green.
- **Staged files:** only the 12 Phase 3B files were staged. 0 secret or credential patterns. Both stashes and unrelated files untouched.
- **Guard test:** the modified test keeps every original assertion (`assignPlan` only in `wallet.ts`; scheduling never writes `planKey`) and only adds the two new read-only files with the same "never writes `planKey`" check.
- **Resolver read-only:** no INSERT/UPDATE/DELETE/upsert/raw-execute statement and no call to the allocator in `resolver.ts` (it is mentioned only in a comment), plus the read-only test.
- **Unlimited reservations:** immutable (`unlimited` is in the reservation trigger's identity fields; tested) and auditable (one reservation row per send, no ledger consumption).
- **One live subscription:** the index covers PENDING/ACTIVE/GRACE. The 3C lifecycle keeps cancellation-scheduled as ACTIVE + `cancelAtPeriodEnd`, and SUSPENDED and ENDED outside the index. So a suspended subscription can coexist with a new pending one, but two live ones never can. This was verified by a 3C test where a conflicting PENDING subscription blocks a restore.

## 2. Decisions
| # | Decision | Status |
|---|---|---|
| P3-11 | Restore only the **unused** allowance when an existing paid period becomes active again (total and premium); new periods exactly once; no expired historical allowances | **APPROVED**, implemented and tested with your example (20 used incl. 3 premium → 30 incl. 2) |
| P3-9 | Corporate monthly: fixed position in the subscription year, no unpaid allocation, no mid-year reset, no rollover | **APPROVED** (3B implementation unchanged) |
| P3-10 | Corporate/Unlimited scheduling horizon: temporary one month | **APPROVED as temporary**; final benefit open |
| P3-12 (new) | ACTIVE past `paidThrough` with no verified renewal outcome: paid membership kept, no unpaid allowance (3B behaviour), reconciliation flags after 48 h. Should Unlimited pause if no outcome ever arrives? | open: before Unlimited activation; **does not block 3D** |
| P3-1, 2, 3, 4, 5, 7, 8 | see plan §8 | open. **P3-3 / P3-4 / P3-5 are needed for 3D.** None affected 3C. |

## 3. Subscription lifecycle architecture
**One subscription record** (E1 `BillingSubscription`). Each concern lives in exactly one place:

| Concern | Where | Notes |
|---|---|---|
| Stripe billing status | `BillingSubscription.stripeStatus` | mirror only (`incomplete`, `active`, `past_due`, `unpaid`, `canceled`); never drives entitlements |
| Mawica lifecycle | `entitlementState` (PENDING, ACTIVE, GRACE, SUSPENDED, ENDED) + `cancelAtPeriodEnd` + `graceStartedAt/EndsAt/InvoiceId` + `endedReason/At` | `lifecycleStateOf()` presents six explicit states: **PENDING, ACTIVE, CANCEL_SCHEDULED, GRACE, SUSPENDED, ENDED** |
| Effective membership | `allowances.resolveMembership(now)` | paid vs Free with time rules applied **at read time** |
| Entitlement eligibility | allocator + resolver (3B) | unchanged approach; grace carry-over added |
| Scheduled-delivery eligibility | `lifecycleSnapshot().scheduledDelivery` (`ELIGIBLE` \| `BLOCKED_SUSPENDED`), exposed by the resolver | **enforced by the worker in 3E** (not changed here) |

- **Free** is an effective membership. It never needs a subscription row.
- **Deletion:** `endedReason` already reserves `ACCOUNT_DELETED` for 3F.

**Service** (`src/modules/billing/lifecycle.ts`):
- `applyBillingFact(fact, now)`: one transaction. Lock the subscription row → validate ownership and sandbox → dedupe the fact → transition → audit + notification intent → reallocate the wallet.
- `advanceLifecycle(id, now)` / `sweepLifecycle(now)`: idempotent time-based transitions.
- `lifecycleSnapshot()`: read-only.
- `reconcileLifecycle()`: lifecycle reconciliation (§12).

## 4. State-transition diagrams
```mermaid
stateDiagram-v2
  [*] --> PENDING: subscription created (checkout, future)
  PENDING --> PENDING: PAYMENT_PENDING / initial PAYMENT_FAILED (no benefits, no grace)
  PENDING --> ACTIVE: PAYMENT_SUCCEEDED (CREATE), coverage verified → allocate
  PENDING --> ENDED: SUBSCRIPTION_ENDED (INITIAL_PAYMENT_FAILED)
  ACTIVE --> ACTIVE: PAYMENT_SUCCEEDED (newer coverage) → renewed, allocate new period once
  ACTIVE --> CANCEL_SCHEDULED: CANCELLATION_SCHEDULED (paid until paidThrough)
  CANCEL_SCHEDULED --> ACTIVE: CANCELLATION_REVOKED
  CANCEL_SCHEDULED --> ENDED: now ≥ paidThrough (read time; sweep records EXPIRED)
  ACTIVE --> GRACE: PAYMENT_FAILED for the next unpaid period (deadline = first failure + 72 h)
  GRACE --> GRACE: retries (no extension) / earlier first failure (deadline earlier)
  GRACE --> ACTIVE: PAYMENT_SUCCEEDED with current coverage → recovered
  GRACE --> SUSPENDED: now ≥ graceEndsAt (read time; sweep records SUSPENDED)
  ACTIVE --> SUSPENDED: ACCESS_SUSPENDED (provider status)
  SUSPENDED --> ACTIVE: PAYMENT_SUCCEEDED with coverage beyond now, or ACCESS_RESTORED within current coverage (P3-11)
  ACTIVE --> ENDED: SUBSCRIPTION_ENDED
  GRACE --> ENDED: SUBSCRIPTION_ENDED
  SUSPENDED --> ENDED: SUBSCRIPTION_ENDED
  ENDED --> [*]
```
(CANCEL_SCHEDULED is stored as ACTIVE + `cancelAtPeriodEnd`. The database trigger enforces the stored transitions.)

## 5. Grace period implementation
- **Start:** a verified `PAYMENT_FAILED` (`CYCLE`) for the **next unpaid period** (`periodStart ≥ paidThrough`) while ACTIVE and not cancel-scheduled. Fields set:
  - `graceStartedAt` = the fact's **provider `occurredAt`** (not processing time);
  - `graceEndsAt` = start + 72 h;
  - `graceInvoiceId`;
  - audit `RENEWAL_FAILED` + `GRACE_STARTED`;
  - intents `RENEWAL_PAYMENT_FAILED`, `GRACE_STARTED`.
- **Fixed deadline:** database CHECK `graceEndsAt = graceStartedAt + 72 hours`.
  - Retries never extend it (tested at +5 h, +30 h, +60 h).
  - An **earlier** first failure processed late moves it earlier. The carry-over is then re-issued with the new deadline (a bug found and fixed during validation).
  - A failure processed after the deadline suspends immediately.
- **Benefits during grace (approved Option A):** the **unused** part of the last paid period stays spendable until the deadline. It is the **same bucket** (3B rule): a reconciliation grant `<last period key>:r<n>` for exactly `entitlement − consumed`, valid until `graceEndsAt`.
  - Balances are never duplicated.
  - Nothing is granted for the unpaid period.
  - Unlimited stays unlimited.
  - Passes, cards and welcome rules are untouched.
- **Interaction with expiry and reservations:**
  - Last-period grants expire at `paidThrough` as normal. The carry-over then holds only the unused part.
  - A reservation held from the last paid period counts as consumed. If it is released after the period ended, nothing is restored (existing wallet rule).
  - On recovery the carry-over is expired with a compensating entry ("grace ended: payment recovered").
  - On suspension it simply expires at the deadline.
- **Tested boundaries:** at **71:59:59** the membership is paid and the carry-over spendable; at **exactly 72:00:00** the effective membership is Free, the state reads SUSPENDED and scheduled delivery is `BLOCKED_SUSPENDED`. All without the sweep having run.

## 6. Suspension and recovery rules
**Suspension**
- Read-time enforcement at the deadline (`resolveMembership`). The sweep then records `SUSPENDED` once (dedupe `suspend:<invoice>`) with one `MEMBERSHIP_SUSPENDED` intent.
- The effective membership is Free on the **original anniversary** (P3-6). Repeated suspension attempts add no Free credits (tested: Free total per period stays 10).
- Passes, cards and data are preserved; scheduled delivery is exposed as blocked.
- `ACCESS_SUSPENDED` (provider status, e.g. unpaid/paused) can suspend directly.

**Recovery**
- A verified `PAYMENT_SUCCEEDED` with **current coverage** (`coveredTo > now` and beyond the recorded coverage) from GRACE or SUSPENDED → ACTIVE. Grace fields are cleared (the history stays in the audit) and the carry-over is expired. The new period is allocated exactly once. Intent: `PAYMENT_RECOVERED`.
- A later genuine failure starts a **new** grace episode (tested).
- **Same paid period** (P3-11): `ACCESS_RESTORED` within current coverage → the bucket rule restores only the unused part (tested: 30 total incl. 2 premium).
- **Multiple missed renewals:** only the current paid period is allocated, never P1/P2 history (tested).
- **Late payment** for an already-ended period: the coverage is recorded truthfully, but access is **not** restored (STALE).
- **Out of order:**
  - an old failure after a newer success → STALE (no suspension);
  - an old success after a suspension → STALE (no coverage);
  - an older status fact → STALE.
- **Phase 3E input:** `lifecycle.recoveredAt` (latest RECOVERED) is exposed for revalidating future schedules. Overdue cards are never auto-sent (3E).

## 7. Cancellation and expiration rules
- **`CANCELLATION_SCHEDULED`:** state CANCEL_SCHEDULED; paid benefits and allowances continue until `paidThrough`; nothing is allocated beyond it.
- **At `paidThrough`:** Free on the original anniversary at read time; the sweep records ENDED (`CANCELLED_AT_PERIOD_END`) once, with one `MEMBERSHIP_EXPIRED` intent. The welcome-gift history (one grant) is untouched, and there are no duplicate Free grants.
- **`CANCELLATION_REVOKED`** restores normal renewal. Older status facts are ignored.
- **ENDED is terminal** (database trigger).
- **No Stripe cancellation API is called.** Immediate deletion is 3F; switching is 3D.

## 8. Authoritative billing reconciliation strategy (future Stripe adapter)
`VerifiedBillingFact` is the **only** input to the lifecycle. A future adapter (E2+) must:
1. Receive a verified webhook (E1 pipeline), then **re-fetch** the subscription/invoice from Stripe (authoritative object state, not the event snapshot).
2. Map it to one fact with:
   - `factId` = the Stripe event id (dedupe);
   - `subscriptionRef` = `sub_…`;
   - `accountId` resolved via the object graph (E1 ownership);
   - `occurredAt` = the provider time (invoice attempt / status change);
   - coverage = the invoice line period (`coveredFrom` / `coveredTo`);
   - `billingReason` from the invoice.
3. Call `applyBillingFact` **inside** the E1 webhook transaction (exactly-once claim + effects together).

The lifecycle decides by **coverage and invoice identity**, never by `event.created`:
- coverage only moves forward (database trigger);
- a failure for an already-covered period is stale;
- status facts are ordered by provider time against the last applied status fact, with equal times applied idempotently because the adapter supplies the current state.

## 9. Database changes (migration `20261128150000_subscription_lifecycle`)
| Change | Why existing models were insufficient |
|---|---|
| `BillingSubscription.graceStartedAt`, `endedReason`, `endedAt` (nullable) | E1 had `graceEndsAt` / `graceInvoiceId` but not the first-failure time (needed to make the deadline fixed and verifiable) or why and when a subscription ended |
| `SubscriptionLifecycleEvent` (append-only trigger; unique `(subscriptionId, dedupeKey, kind)`) | Immutable lifecycle audit and fact/transition idempotency. No such history existed. `StripeEvent` stores webhook processing state, not business transitions. |
| `NotificationIntent` (unique `dedupeKey`; CHECK `sentAt IS NULL`) | No notification outbox exists (the email module only sends sign-in codes). The CHECK guarantees nothing is marked sent in this phase. |
| CHECKs | grace exactly 72 h; GRACE has its episode fields; ENDED ⇔ reason + time; allowed end reasons |
| Trigger `billing_subscription_lifecycle_guard` | allowed state transitions; ENDED terminal; **paidThrough never decreases**; billing anchor fixed once set |
| Backfill (before the constraints) | existing ENDED rows get `BILLING_ENDED` at their last update; an existing grace deadline gets its start (deadline − 72 h). None exist outside test databases in E1. Added after the dry run exposed the gap. |

Additive only; no destructive change. No second subscription, payment or wallet table.

## 10. Changed files (uncommitted)
| File | Change |
|---|---|
| `src/modules/billing/lifecycle.ts` | **new**: fact application, sweep, snapshot, reconciliation |
| `src/modules/wallet/allowances.ts` | `resolveMembership(now)` applies the grace deadline and cancellation boundary at read time; grace carry-over via the bucket rule |
| `src/modules/wallet/engine.ts` | `reallocateAccount()` (lets the lifecycle reallocate without touching `planKey` itself) |
| `src/modules/wallet/resolver.ts` | adds `lifecycle`; `scheduledDelivery` now comes from the lifecycle (`ELIGIBLE` \| `BLOCKED_SUSPENDED`); grace carry-over projected (still read-only) |
| `prisma/schema.prisma`, `prisma/migrations/20261128150000_subscription_lifecycle/` | §9 |
| `scripts/migration-dryrun.sh` | rewind recipe for the new migration |
| `tests/subscription-lifecycle.test.ts` | **new**: 28 tests |
| `STRIPE-PHASE-3-ENTITLEMENTS-PLAN.md` | progress; P3-9, P3-10, P3-11 recorded; P3-12 added |
| this report | **new** |

No existing test was modified in 3C.

## 11. Test results
| Run | Result |
|---|---|
| **Full suite** on fresh `mawica_test_p3c2_20261127` (13 migrations from empty) | **726 / 726 passed** (37 files) = 698 baseline + 28 new |
| Lifecycle tests | 28 / 28 |
| Existing wallet, entitlement, pass, scheduling and delivery suites | all green in the full run |

**New tests (28):**
- **Activation:** success with allocation in the same transaction; pending and failed initial payments (no benefits, grace or allowance; ENDED with no intent); duplicate activation (same id, new id, 10 concurrent); rejected unknown, foreign, malformed and unsupported facts with no effect.
- **Renewals:** monthly renewal processed late + duplicate + stale; annual Plus monthly allowances only within the verified year, then year 2; ACTIVE past coverage gets no allowance and is flagged after 48 h; Corporate continuity 83, 83, 84, 83.
- **Grace:** start fields, deadline and intents; unused 30/2 carry-over; no unpaid grant; 71:59:59 vs 72:00:00 with no sweep; retries don't extend and an earlier failure moves the deadline earlier (carry-over follows); a failure processed after the deadline suspends immediately; Unlimited during and after grace; passes through grace, suspension and recovery.
- **Suspension:** sweep exactly once under concurrency; one intent; schedules blocked; original anniversary; no extra Free credits from repeats; P3-11 same-period restore (30/2) with an older status fact ignored.
- **Recovery:** during grace (carry-over removed, new period once, duplicate, then a new episode); after multiple missed renewals; late payment cannot restore; out-of-order failure and success; concurrent recovery vs suspension (×5).
- **Cancellation:** scheduled, then expiry at `paidThrough` (ENDED once, intent once, welcome 1, no grant beyond, terminal); revoked + stale.
- **Integrity:** failed transaction leaves no partial state and the fact is retried later; append-only audit; coverage never backwards; anchor fixed; grace ≠ 72 h refused; intents cannot be marked sent; reconciliation detects an injected unpaid-period allowance; resolver read-only during grace; gates off, free cards, server-only, no sending code.

## 12. Wallet, pass and lifecycle reconciliation (after the full run)
| Check | Result |
|---|---|
| `remaining = Σ ledger delta` (all grants) | **0 drift rows** |
| Pass balance vs status | **0 mismatches** |
| Notification intents marked sent | **0** (CHECK-enforced) |
| Grace rows not exactly 72 h | **0** (CHECK-enforced) |
| Allowances for a period starting at/after paid coverage (`reconcileLifecycle`, per grant period) | **0** across all test accounts; an injected violation **is** detected (test) |
| Per-file `afterAll` `reconcile` + `reconcilePasses` + lifecycle | `[]` |

## 13. Security review
| Area | Result |
|---|---|
| No payment wiring | No Stripe API call, no webhook connection, no route; facts come only from fixtures; gates off |
| Trust | Plan, price, coverage and owner are never taken from customers. Plan and price come from the server's subscription row; ownership is checked against the fact; sandbox only (live refused) |
| Integrity | Row lock + fact dedupe + database trigger/CHECKs + one transaction per fact (state, audit, intents and wallet together); concurrency tests |
| History | Lifecycle audit and ledger are append-only; compensating EXPIRE entries only |
| Notifications | Intents only; no email/SMS/push code path (static test); CHECK forbids "sent" |
| Logging and data | Audit rows hold ids, states, times and coverage only: no card data, emails or amounts |
| Secrets | 0 of 949 source files, 0 of 128 client-bundle files; no Stripe scripts in client chunks |

## 14. Migration compatibility
| Check | Result |
|---|---|
| `prisma validate` / migrations vs schema | ✅ / no drift |
| Fresh database from empty (13 migrations) | ✅ |
| Dry run (source `mawica_test_p3c2_20261127`) | ✅ step 1; step 2 no drift; step 3 upgrade: **all pre-existing tables identical** (only the two new tables differ, because the rewind drops them), no drift after upgrade; step 4 **0 columns removed or changed** |
| With 3A and 3B | ✅ same chain, full suite green |
| Admin-branch migrations, both orders (E1 + 3A + 3B + 3C) | ✅ identical end state (38 tables, 139 constraints) |
| Old `mawica_test` | **untouched**; both stashes intact |

## 15. Existing functionality preservation
- **Production smoke (`next start`):** `/`, `/create`, `/about`, `/account`, `/api/health` → 200; `/api/wallet` → 401 without a session; unknown card 404; home shows "Create Your Free Card"; no prices, purchase buttons or Stripe scripts; 0 server errors.
- TypeScript 0 errors; ESLint 0 errors (2 warnings in untouched files); production build ✅.

## 16. Remaining risks
| # | Risk |
|---|---|
| R1 | P3-12: if renewal outcomes stop arriving, an ACTIVE Unlimited membership past coverage keeps benefits (no allowance-based plan gains anything). Flagged by reconciliation after 48 h; a policy is needed before Unlimited activation. |
| R2 | The sweep is not yet scheduled anywhere (no deployed worker). Entitlements do not depend on it, because read-time rules enforce grace expiry and cancellation; it only records transitions and intents. Hosting belongs with the delivery worker (release gate A). |
| R3 | Notification intents accumulate with no consumer (by design in 3C). A channel and retention policy are needed (P3-8). |
| R4 | The future Stripe adapter must follow §8 (re-fetch, provider times, invoice coverage). Wrong mapping would be the main risk at E2. |
| R5 | Carried over: the 3A spurious-402 under extreme contention; `mawica_test` contamination (owner decision); wallet UI does not render paid or Unlimited states yet. |

## 17. Proposed Phase 3C commit message
```
feat(billing): add subscription lifecycle and 72-hour payment grace
```

## 18. Phase 3D GO / NO-GO recommendation
**GO for Phase 3D (subscription switching), conditional on:**
1. Owner approval of this report and a local commit of 3C.
2. **Decisions required for 3D:**
   - **P3-3:** upgrade mid-period allowance (proposed: new tier's allowance minus what was consumed in the period, the existing rule);
   - **P3-4:** monthly ↔ annual switch anchor (proposed: Stripe resets the cycle on interval change, so the anchor becomes the switch date; this needs relaxing the "anchor fixed" trigger for interval changes only);
   - **P3-5:** Corporate transitions (Corporate is not purchasable, so this can be deferred to Phase 5).

3D will still use simulated verified facts only. E2 remains not required.
