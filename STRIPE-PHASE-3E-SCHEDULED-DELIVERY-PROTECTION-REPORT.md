# Mawica: Stripe Phase 3E, scheduled-delivery protection (report)

| | |
|---|---|
| Date | 28 November 2026 (re-verified 2 December 2026) |
| Status | **Phase 3E implemented and validated locally. NOT committed** (awaiting approval). Not pushed. Phase 3F not started. |
| Chain | `main` `6a62b9f` → E1 `c7a92e1` → 3A `ce9d4fd` → 3B `926cf7f` → 3C `3abe064` → 3D `94d45e9` → 3E (working tree) on `feature/stripe-phase-3-entitlements` |
| Authorisation | Phase 3E local implementation and testing. E1 is the only Stripe gate; **E2 not authorised and not needed.** No Stripe call, no webhook connected to grants, all seven purchasing gates off, nothing sent externally. |
| Test databases | Fresh isolated `mawica_test_p3e3_20261128` (suite) and `mawica_test_p3e_ui_20261128` (screenshot fixtures), both on 127.0.0.1:5433. `mawica_test`, `mawica_test_p3d_20261127` and every other database untouched; nothing dropped. Two earlier attempts (`mawica_test_p3e_20261128`: failed index predicate; `mawica_test_p3e2_20261128`: pre-CHECK-fix) are kept as they are. |

## 1. Repository baseline
- Branch `feature/stripe-phase-3-entitlements`, head `94d45e9` (3D). Baseline 753/753, zero ledger drift, zero pass mismatches, gates off.
- Both stashes and the unrelated untracked files (`admin/`, `docs/ci/`, catalogue zips, `storage/`, `tmp/`) untouched; nothing staged.
- Reviewed: Phase 3 plan and decision register, 3A–3D reports, release gates (section E).

## 2. Decisions
| # | Decision | Status |
|---|---|---|
| P3-8 | In-app notifications for suspension and recovery: dashboard notice, scheduled-cards notice, persistent history with dismiss, paused status and reason, actions to review membership and overdue cards. Email/push prepared as disabled interfaces. | **APPROVED**, implemented |
| Reservations | **Keep credit; recheck Unlimited** (asked during this phase because the existing semantics raised a commercial choice) | **APPROVED**, implemented |
| P3-10 | Corporate/Unlimited one-month horizon | unchanged (temporary); no scheduling benefit or charge changed |

## 3. Scheduling architecture audit
| Path | Can it dispatch? | 3E protection |
|---|---|---|
| `createSchedule` | No (creates a private card + HELD reservation) | Reads the gate (subscription FOR SHARE); a card created while paused is created PAUSED |
| `rescheduleSchedule` / `cancelSchedule` | No | Extended to PAUSED / AWAITING_CONFIRMATION; same ownership lock |
| Delivery worker `claimDue` → `processClaim` → `publishTx` | **Yes, the only path** | Gate + reservation revalidation inside the publish transaction |
| Retries (`handleFailure`) and lease recovery (`recoverExpired`) | Only by returning the row to SCHEDULED | They go back through claim → publish, so the same gate applies |
| `releaseClaim` (shutdown) | No | — |
| Manual send `publishOwnedCard` | Publishes a new card, not a schedule | Unchanged: uses the central resolver (Free / passes when suspended; never expired paid allowance or unverified Unlimited, 3D) |
| HTTP | No route triggers delivery | New routes only confirm, reschedule, cancel or acknowledge |

Findings: LINK delivery has **no external provider**. "Dispatch" is the publish transaction itself (card SCHEDULED → PUBLISHED and reservation COMMIT, atomically), so the final eligibility check and the dispatch are the same transaction. No path bypasses it. Credit is reserved at schedule time. The reservation link on a schedule was immutable, so the Unlimited re-check needed a narrow, declared database exception (§9).

## 4. Delivery state diagram
```
             create (eligible)                         create (paused)
                   │                                         │
                   ▼        gate blocked (sync / worker)     ▼
            ┌─ SCHEDULED ───────────────────────────────► PAUSED ─────────────┐
 customer   │    │  ▲                                    │   (SUSPENDED |       │
 confirms   │    │  └──── released, time still ahead ────┘    RENEWAL_UNVERIFIED)
 (send now  │    │ claim                                     │ released, time passed
  / new     │    ▼                                           ▼
  time)     │ PROCESSING ── Unlimited ended, no credit ──► AWAITING_CONFIRMATION
            │    │  │ └── gate blocked at publish ──► PAUSED   (OVERDUE | NEEDS_ENTITLEMENT)
            │    │  └─ retry / lease recovery ──► SCHEDULED         │
            └────┼───────────────────────────────────────────────────┘
                 ▼
     PUBLISHED (delivered) │ FAILED │ CANCELLED (customer: from SCHEDULED, PAUSED or AWAITING_CONFIRMATION)
```
- Represented states: Scheduled = SCHEDULED; Eligible = SCHEDULED and due; Paused (suspension or unverified renewal) = PAUSED + `holdReason`; Awaiting confirmation = AWAITING_CONFIRMATION + `holdReason`; In progress = PROCESSING; Delivered = PUBLISHED; Failed; Cancelled. There is no duplicate state field.
- Recorded on the row:
  - `holdReason` (current hold only, enforced by a CHECK)
  - `pausedAt`, `lastPauseReason`, `holdRef` (the lifecycle episode: subscription id + grace start or paid-through)
  - `resumedAt`, `confirmedAt`
  - `originalDeliverAtUtc`: set once when a held card is moved to a new time; the database forbids changing it afterwards
  - `deliverAtUtc` is never silently replaced; "send now" keeps it
- Hold attempts are closed as FAILED with a safe category (`MEMBERSHIP_SUSPENDED`, `RENEWAL_UNVERIFIED`, `NEEDS_ENTITLEMENT`) plus an audit-log entry. The retry budget restarts when the hold ends.
- Transitions are enforced by the replaced `scheduled_delivery_guard` trigger.

## 5. Suspension enforcement
- **One gate:** `scheduledDeliveryGate` in `lifecycle-core.ts`. It derives the state from the 3C/3D lifecycle at `now`:
  - SUSPENDED, including grace past its fixed 72 h deadline, gives BLOCKED_SUSPENDED.
  - RENEWAL_UNVERIFIED gives HOLD_PENDING_RENEWAL.
  - Everything else (Free, pending, active, grace, cancel-scheduled, ended) is ELIGIBLE.
- **At dispatch:** the worker reads the gate inside the publish transaction with the subscription row locked FOR SHARE. Nothing is cached and no sweep is needed. Tested at the last millisecond of grace (published) and at exactly 72 h (paused while the stored state was still GRACE).
- **Scope:** all card classes are paused: standard, premium, cinematic 3D, and the AR experiences of those templates. Every registry template was tested. Held passes and Free allowances cannot bypass the pause.
- **What a pause touches:** nothing is redeemed. Card content, recipient and schedule are preserved, and the reservation stays HELD.
- **Grace:** deliveries continue while valid entitlements remain. No allowance is granted for unpaid periods (3B/3C unchanged).

## 6. Renewal-outcome protection (P3-12)
- Paid coverage past `paidThrough` with no verified outcome pauses every scheduled delivery with reason RENEWAL_UNVERIFIED.
- No payment failure is fabricated: no grace start and no RENEWAL_FAILED event (tested).
- Free manual sends and purchased passes stay available.
- When verified facts arrive, the lifecycle transaction itself reconciles the holds (§10).

## 7. Reservation handling (approved policy)
| Situation | Behaviour |
|---|---|
| Paused (suspension / unverified) | Held credit or pass stays HELD; nothing new is reserved or committed. Tested: balances and ledger unchanged across several worker cycles; held pass stays HELD. |
| After recovery or a normal cancellation to Free | The original reservation is honoured and committed at delivery. No second charge (tested: Free balance untouched). |
| Customer cancels a paused / awaiting card | RELEASE under the existing wallet rules: allowance credit restored only within its period; a pass always returns AVAILABLE. |
| Stale reservations | A held reservation was already deducted at schedule time, so pausing it takes nothing extra from manual sends. Cancelling releases it. |
| Duplicate redemption | COMMIT happens only in the fenced publish transaction (exactly once, existing lease and fencing). Swaps are idempotent per schedule (`swap_<deliveryId>` key) and leave nothing behind on refusal (savepoint). |

## 8. Unlimited entitlement revalidation
- A card scheduled under Unlimited holds a usage record, not a credit. At delivery (and on explicit confirmation), `revalidateReservation` checks the current entitlements:
  - **Still Unlimited:** the card publishes normally.
  - **Not Unlimited, credit or pass available:** a credit/pass reservation is created and replaces the usage record. The old record is detached and RELEASED; `supersededReservationId` records it.
  - **None available:** the swap is rolled back to a savepoint and the card moves to AWAITING_CONFIRMATION / NEEDS_ENTITLEMENT with a `CARD_NEEDS_ENTITLEMENT` notification. After the customer gets an entitlement (tested with a purchased pass), "Send now" re-runs the swap and the worker delivers.
- Tested: downgrade to Plus (one Plus credit used, once); Unlimited cancelled to Free (regular card swapped to a Free credit; premium card waits, then is sent with a pass).

## 9. Database changes (migration `20261129090000_scheduled_delivery_protection`, additive)
- **Enums:** `ScheduleStatus` + `PAUSED`, `AWAITING_CONFIRMATION`. `NotificationIntentKind` + `SCHEDULED_DELIVERIES_PAUSED`, `SCHEDULED_DELIVERIES_RESUMED`, `OVERDUE_CARDS_NEED_CONFIRMATION`, `CARD_NEEDS_ENTITLEMENT`. All added with `IF NOT EXISTS` and compared as text in the same migration.
- **`ScheduledDelivery` columns:** the eight hold/history columns in §4. **`NotificationIntent` columns:** `reason`, `acknowledgedAt`.
- **CHECKs:** hold reason matches status (COALESCE so a NULL reason can never pass; this bug was found by a test and fixed); last pause reason in a closed set; notification reason in a closed set.
- **`scheduled_delivery_guard` replaced:** same rules plus the 3E transitions. Time fields are editable while SCHEDULED or PAUSED. `originalDeliverAtUtc` is kept once set. The reservation link stays immutable **except** the declared swap: `mawica.entitlement_swap` must name the old reservation, which must be an Unlimited usage record already detached. The new reservation must be HELD, not unlimited, same account and same card, and the old id must be recorded.
- **`credit_reservation_guard` replaced:** same rules, plus only that declared detachment of an Unlimited usage record.
- **`notification_intent_guard` (new):** identity fields immutable, acknowledged once, no deletes (same purge opt-in as the ledger). The 3C `sentAt IS NULL` CHECK is unchanged.
- **Why existing models were not enough:** there were no hold states, no hold history and no acknowledgement field. Rather than add new tables, everything reuses the existing schedule, reservation, outbox and audit-log models.

## 10. Recovery and overdue behaviour
- **Same-transaction hold sync:** `syncScheduleHolds` runs inside every lifecycle transaction (`applyBillingFact`, `advanceLifecycle`), inside customer actions, and in the delivery-cycle sweep (`syncDueHolds`, used for display and notifications only).
  - **Paused, time still ahead:** back to SCHEDULED.
  - **Paused, time already passed:** to AWAITING_CONFIRMATION / OVERDUE. **It is never sent automatically.**
- **Idempotent and safe:** duplicate facts and repeated syncs change nothing. Customer cancellations are never overridden. No duplicate jobs are created, because it is the same queue row.
- **Customer actions** (ownership-locked, version-guarded, gate and entitlement re-checked):
  - **Send now:** `POST /api/schedules/[id]/confirm`. Queued for immediate delivery; the original time is kept.
  - **Choose a new time:** `PATCH /api/schedules/[id]`. The original time is recorded.
  - **Cancel:** `DELETE /api/schedules/[id]`.
- **No bulk send.** A future bulk "review all" could be a separate, explicitly confirmed feature; it is not built.

## 11. Notification architecture
- Reuses the 3C `NotificationIntent` outbox: account-scoped, unique `dedupeKey`, no personal or payment data.
- **One consolidated notice per episode:** `paused:<account>:<episode>`, `resumed:…`, `overdue:…`. Needs-entitlement is per card.
- **In-app:**
  - Dashboard and scheduled-cards notices (`DeliveryNotice`).
  - History at `/account/notifications`, with dismiss (`POST /api/notifications/[id]`). Dismissing never touches subscription or schedule state.
  - `PAYMENT_RECOVERED` (3C) is shown too.
- **Wording follows state:**
  - Suspension, unverified renewal and recovery use your suggested text.
  - The unverified-renewal text never mentions failure (tested).
  - Actions link only to `/account/wallet` and `/account/scheduled`; no Checkout, Portal or payment buttons.
- **Channels:** `src/modules/notifications/channels.ts` makes IN_APP the only active channel (pull-based). EMAIL and PUSH are disabled in code and throw `ChannelDisabledError`. No intent is ever marked sent (CHECK + test).

## 12. Customer interface screenshots
Production build on the isolated fixture database, headless Chrome. Sign-in went through the local mail outbox only. Every capture was checked for its expected wording, for no Stripe scripts or payment controls, and for no horizontal overflow at 390 px.

| View | Desktop | Mobile |
|---|---|---|
| Scheduled-delivery suspension notice | [01 desktop](docs/screenshots/stripe-phase-3e/01-suspension-notice-desktop.webp) | [01 mobile](docs/screenshots/stripe-phase-3e/01-suspension-notice-mobile.webp) |
| Unverified renewal notice | [02 desktop](docs/screenshots/stripe-phase-3e/02-renewal-pending-notice-desktop.webp) | [02 mobile](docs/screenshots/stripe-phase-3e/02-renewal-pending-notice-mobile.webp) |
| Paused scheduled cards (suspension) | [03 desktop](docs/screenshots/stripe-phase-3e/03-paused-scheduled-cards-desktop.webp) | [03 mobile](docs/screenshots/stripe-phase-3e/03-paused-scheduled-cards-mobile.webp) |
| Paused scheduled cards (renewal pending) | [04 desktop](docs/screenshots/stripe-phase-3e/04-renewal-pending-scheduled-cards-desktop.webp) | [04 mobile](docs/screenshots/stripe-phase-3e/04-renewal-pending-scheduled-cards-mobile.webp) |
| Overdue cards awaiting confirmation | [05 desktop](docs/screenshots/stripe-phase-3e/05-overdue-awaiting-confirmation-desktop.webp) | [05 mobile](docs/screenshots/stripe-phase-3e/05-overdue-awaiting-confirmation-mobile.webp) |
| Card requiring a new entitlement | [06 desktop](docs/screenshots/stripe-phase-3e/06-needs-entitlement-desktop.webp) | [06 mobile](docs/screenshots/stripe-phase-3e/06-needs-entitlement-mobile.webp) |
| Payment recovery state | [07 desktop](docs/screenshots/stripe-phase-3e/07-payment-recovered-desktop.webp) | [07 mobile](docs/screenshots/stripe-phase-3e/07-payment-recovered-mobile.webp) |
| In-app notification history | [08 desktop](docs/screenshots/stripe-phase-3e/08-notification-history-desktop.webp) | [08 mobile](docs/screenshots/stripe-phase-3e/08-notification-history-mobile.webp) |

Fixture note: notification timestamps show processing time. The fixtures were seeded in one run, so all four history items carry the same time; in production each is written when its event is processed.

## 13. Changed files (uncommitted)
| File | Change |
|---|---|
| `prisma/schema.prisma`, `prisma/migrations/20261129090000_scheduled_delivery_protection/` | §9 |
| `src/modules/billing/lifecycle-core.ts` | `DeliveryGate`, `gateOf`, `scheduledDeliveryGate` |
| `src/modules/billing/lifecycle.ts` | hold sync inside fact and time-transition transactions |
| `src/modules/delivery/holds.ts` (new) | pause / release / sweep, consolidated notifications |
| `src/modules/delivery/entitlement.ts` (new) | Unlimited revalidation and the declared swap |
| `src/modules/delivery/queue.ts`, `errors.ts`, `reconcile.ts` | publish gate, hold outcomes and categories, cycle stats, reconciliation for held/swapped rows |
| `src/modules/delivery/notices.ts` | notice wording (client-safe) |
| `src/modules/scheduling/service.ts` | DTO display/hold fields, create-while-paused, held cancel/reschedule, `confirmHeldSchedule`, `deliveryOverview` |
| `src/modules/wallet/engine.ts` | `accountRef` helper. Keeps plan reads inside the wallet engine; the plan-write guard test is unchanged. |
| `src/modules/notifications/inapp.ts`, `channels.ts` (new) | in-app outbox use, wording, list, acknowledge, reconciliation; disabled email/push interfaces |
| `src/modules/auth/audit.ts` | two audit action names |
| `src/app/api/schedules/route.ts`, `api/schedules/[id]/confirm/`, `api/notifications/` (new) | overview in list; confirm; list / acknowledge |
| `src/app/(site)/account/page.tsx`, `account/scheduled/page.tsx`, `account/notifications/` (new) | notices, notifications entry, history page |
| `src/components/account/DeliveryNotice.tsx`, `notifications/NotificationList.tsx` (new), `schedule/ScheduledList.tsx` | UI |
| `scripts/migration-dryrun.sh` | rewind recipe |
| `tests/scheduled-delivery-protection.test.ts`, `tests/delivery-protection-routes.test.ts` (new) | 22 + 2 tests |
| `docs/screenshots/stripe-phase-3e/` (new) | 16 screenshots |

No existing test was changed, skipped or weakened.

## 14. Test results (fresh `mawica_test_p3e3_20261128`)
| Check | Result |
|---|---|
| Full regression suite | **777/777** (40 files) = 753 existing (unchanged) + 24 new. Re-run 2 Dec: 777/777 |
| Scheduled-delivery, lifecycle, switching, wallet/entitlement suites | ✅ (part of the run) |
| TypeScript | ✅ |
| ESLint `src tests scripts` | ✅ 0 errors; the same 2 pre-existing warnings in `tests/email-resend.test.ts` |
| `prisma validate`, migrate diff | ✅ valid, no drift |
| Migration dry run (source `mawica_test_p3e3_20261128`) | ✅ all migrations on empty DB; no drift; upgrade with data: **row counts identical in every table**; no drift after; **0 columns removed or changed** |
| Admin migrations (`feature/admin-deployment-r1`), both orders, incl. 3D + 3E | ✅ 39 tables, 151 constraints each way |
| Production build | ✅ |
| Source secret scan / client-bundle scan | ✅ 968 / 129 files, 0 findings; no Stripe.js |
| Git whitespace | ✅ |
| Free customer smoke (production build) | ✅ `/`, `/create`, `/about`, `/account`, `/api/health` 200; `/api/wallet` 401 unauthenticated; unknown card 404; "Create Your Free Card" present; no Stripe scripts; 0 server errors |
| Screenshots | ✅ 16/16 checks passed |

The required test list maps to these tests:
- active, grace and the exact 72 h deadline without a sweep
- missing renewal outcome
- every template class paused; passes and Free cannot bypass the pause
- manual sends still available
- no consumption while paused; held credits and held pass preserved
- reservations honoured after a normal cancellation
- Unlimited after a downgrade, and Unlimited cancelled with no entitlement
- cancellation releases the reservation
- duplicate workers; concurrent suspension and dispatch; concurrent recovery and dispatch
- future cards resumed; overdue cards require confirmation
- send now (with an owner check and 5 concurrent confirmations, giving 1 change and 1 publish); new time; cancel overdue
- cancellation preserved through recovery; duplicate recovery facts and syncs
- notification dedupe, ownership (service and route) and acknowledgement; unverified wording; no external delivery
- Sydney time-zone boundary and overdue-at-instant
- transaction rollback; database guard refusals
- ledger, pass and delivery reconciliation after every test; gates off; no Stripe or email imports

## 15. Concurrency and dispatch race review
- **Lock order** is subscription row first, then schedule rows, everywhere: lifecycle facts, customer actions (gate first), and schedule creation. The worker holds its PROCESSING row and then takes a SHARE lock on the subscription. A lifecycle fact never waits on PROCESSING rows, because its updates match SCHEDULED/PAUSED only. Tests showed no deadlock.
- **Suspension vs dispatch:** serialised by the share/exclusive lock on the subscription row. Each card ends either published (the publish committed first) or paused, never both. Tested with two workers plus a suspension fact on six cards.
- **Recovery vs dispatch:** paused rows are not claimable, and release and claim are row-locked and status-guarded. A card due exactly at the recovery instant becomes overdue and is never published automatically (tested).
- **Confirm vs workers:** version guard plus the existing lease and fencing token. 5 concurrent confirmations gave 1 change; two workers gave 1 publish.
- **Remaining race:** LINK has no external provider, so there is no message an outside system could have accepted before suspension. The only "late" publish possible is one whose transaction committed before the suspension fact committed; that is correct ordering, not a leak. If an outbound channel (email) is added later, the provider call would sit outside this transaction. That would need a durable dispatch claim plus a provider idempotency key, and a message accepted by a provider before suspension **cannot be recalled**.

## 16. Wallet, delivery and notification reconciliation (whole test DB after the full run)
| Check | Result |
|---|---|
| Ledger drift / pass balance mismatches | 0 / 0 |
| Published not live or not committed / waiting or held not private or not HELD / finished still holding credit | 0 / 0 / 0 |
| Replaced Unlimited usage records not released | 0 |
| Notifications sent externally / duplicate notification keys | 0 / 0 |
| Grace not exactly 72 h | 0 |
| In-app notifications written | PAUSED 41, RESUMED 15, OVERDUE 18, NEEDS_ENTITLEMENT 3 |

Schedule rows are cleared between tests (the queue is global, same approach as `tests/delivery.test.ts`). The delivery reconciliation (`findAnomalies`, extended for 3E) is asserted clean **before** each test's cleanup.

## 17. Migration compatibility
- Expand-only: new nullable columns, new enum values and new constraints. The guard functions are replaced with stricter-or-equal rules plus declared exceptions.
- The previous application version keeps working on the upgraded schema. It never writes the new statuses, and its updates satisfy the new guards (verified by the unchanged 753 tests and the dry run).
- Rewind recipe added to `scripts/migration-dryrun.sh`.

## 18. Remaining risks
- **Sweep latency (display only):** the dashboard derives "paused" at read time, so it is accurate immediately. Notifications for time-based episodes (grace deadline, paid-through) appear at the next delivery cycle or lifecycle event.
- **Several subscriptions on one account:** the gate follows the account's current subscription (same choice as the 3C snapshot). A new pending subscription next to a suspended one makes delivery eligible (Free entitlements).
- **Unlimited fair use:** revalidation uses current entitlements. Unlimited terms (fair use) are still open before activation.
- **Notifications are pull-only:** a customer who doesn't sign in won't see a pause until they do. Email stays disabled until approved.

## 19. Outstanding commercial decisions
- **Optional "review all" for many overdue cards:** documented, not built. It would need its own explicit confirmation.
- **P3-1, P3-2, P3-7 (refunds, passes at deletion, retention):** needed for 3F.
- **P3-10:** final Corporate/Unlimited scheduling benefit (temporary one month today).
- **Email or push for these notices:** future, separately approved channel.

## 20. Proposed Phase 3E commit message
```
feat(billing): protect scheduled deliveries during suspension and unverified renewal
```
(Configured Mawica identity; no co-author line.)

## 21. Phase 3F GO / NO-GO
**GO, conditional on approval of this 3E work and on decisions P3-1, P3-2 and P3-7** (refunds, pass handling at account deletion, retention), which 3F needs.
