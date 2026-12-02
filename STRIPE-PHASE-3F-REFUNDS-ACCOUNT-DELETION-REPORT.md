# Mawica: Stripe Phase 3F, refunds, account deletion and financial record retention (report)

| | |
|---|---|
| Date | 2 December 2026 |
| Status | **Phase 3F implemented and validated locally. NOT committed** (awaiting approval). Not pushed. Phase 3G not started. |
| Chain | `main` `6a62b9f` → E1 `c7a92e1` → 3A `ce9d4fd` → 3B `926cf7f` → 3C `3abe064` → 3D `94d45e9` → 3E `e2dd0eb` → 3F (working tree) on `feature/stripe-phase-3-entitlements` |
| Authorisation | Phase 3F local implementation and validation. E1 is the only Stripe gate; **E2 not authorised and not needed.** No Stripe call, no real refund, no real account or media deleted, no external notification. All seven purchasing gates off. |
| Test databases | Fresh isolated `mawica_test_p3f3_20261202` (suite, 4 full runs) and `mawica_test_p3f_ui_20261202` (screenshot fixtures) on 127.0.0.1:5433. Earlier attempts `mawica_test_p3f_20261202` / `mawica_test_p3f2_20261202` (pre-final migration) kept. `mawica_test` and every other database untouched; nothing dropped. |

## 1. Repository baseline
- Branch `feature/stripe-phase-3-entitlements`, head `e2dd0eb` (3E). Baseline 777/777; zero ledger, pass, delivery and notification drift; gates off.
- Both stashes and the unrelated untracked files (`admin/`, `docs/ci/`, catalogue zips, `storage/`, `tmp/`) untouched; nothing staged.

## 2. Decisions
| # | Decision | Status |
|---|---|---|
| P3-1 | Refund policy as in the brief (voluntary 14-day refunds for unused passes; staff-authorised statutory, duplicate-payment and defective-service refunds; no blanket exclusion of statutory rights) | **APPROVED**, implemented |
| Subscription refunds | **Staff choose explicitly** for each approved subscription refund: `KEEP_COVERAGE` (default) or `END_COVERAGE_NOW`, applied only once the refund is verified. No proration or retrospective changes; used allowance is never clawed back; passes are never touched. | **Owner decision 2 Dec 2026**, implemented |
| P3-2 | Deletion is allowed with passes left; informed forfeiture; refunds can be requested first; nothing is refunded automatically | **APPROVED**, implemented |
| Resolution contact | The account-independent record keeps the contact **email only while a financial matter is unresolved**, with a purpose and a deadline (hard cap 2 years); it is erased on resolution (database CHECK) | **Owner decision 2 Dec 2026**, implemented |
| P3-7 | Retention defaults as proposed (§6) | **Approved as proposed**. **Accountant and legal review required before production activation.** |

## 3. Architecture audit (before implementation)
| Area | Finding | Reused / changed |
|---|---|---|
| 3A pass refunds | `passRefundEligibility`, `beginPassRefund` (REFUND_HOLD), `completePassRefund`, `failPassRefund` (REFUND_RELEASE), `reverseRedemption` | Reused unchanged. Added `forfeitPass` and `recordUsedPassStatutoryRefund` (money only). |
| Ledger | Append-only, delta-by-kind CHECK | Forfeiture = compensating `ADJUST −1`. No history is rewritten. |
| Orders / payments | `BillingPayment.amount` / `amountRefunded`; no raw payloads in `StripeEvent` | Refund caps against the original order or payment; mirror kept within 0..amount (new CHECK). |
| Subscription lifecycle | 3C/3D facts; `ENDED` terminal | Closed-wallet rule for delayed facts; `endSubscriptionForRefund` (`endedReason REFUNDED`). |
| Scheduled reservations | 3E holds / cancellation | `cancelAllForOwner` cancels SCHEDULED, PAUSED and AWAITING rows and releases their reservations under the existing wallet rules. |
| Existing deletion | Only the raw database `user` delete. Financial rows reference the wallet with `RESTRICT`; the wallet's user is `SET NULL`. Deleting a user **cascades** schedules, recipients, media, sessions, auth accounts and profile, while **published cards stayed live** (owner set to null). | New workflow: revoke links and scrub content first, release reservations before the cascade, keep every financial row. |
| Sessions | No cookie cache, so every request is validated against the database | Deleting session rows revokes immediately. A sign-in hook refuses deleted user ids. |
| Media | Bytes in `CardMediaBlob` behind the `MediaStore` interface; catalogue assets are static files | Added `MediaStore.delete` (mocked in tests). Only rows owned by the person are touched. |
| Notifications / audit | Outbox has no personal data; `AuditLog` stores an IP HMAC | Kept, under 90-day retention; the cleanup service can remove them. |
| Staff auth | Staff roles (incl. FINANCE) exist only on the unmerged admin branch | Refund approvals record actor id + role (FINANCE / OWNER required for exceptional refunds); no foreign key to admin tables. |
| Cascades into finance | None possible: the wallet row is never deleted, and every new financial table uses `RESTRICT` | Verified in tests (records kept after deletion). |

## 4. Refund lifecycle
```
REQUESTED ──► UNDER_REVIEW ──► APPROVED ──► AWAITING_PROVIDER ──► REFUNDED
    │              │              │                   └─────────► FAILED   (unused pass returned, or forfeited if the wallet is closed)
    ├──────────────┴──► REJECTED  └──► CANCELLED (hold released)
    └──► CANCELLED
REFUNDED, REJECTED, FAILED and CANCELLED are terminal (database trigger). There is one open refund per pass (partial unique index).
```
- **One authoritative record** (`RefundRequest`) plus an append-only history (`RefundEvent`; no update, delete or truncate).
- **A request never touches the pass.** Eligibility is measured from the **verified purchase time** at the **request** (exactly 14 days is outside the window, tested). The rejection message names the Australian Consumer Law.
- **Approval holds the pass:** `REFUND_PENDING` with a hold entry, so it can't be redeemed concurrently (tested: approval versus spend, exactly one wins).
  - Voluntary refunds are approved by SYSTEM or staff.
  - Exceptional refunds need a STAFF FINANCE or OWNER approval with a reason and an evidence reference (database CHECK as well).
- **A pass reserved by a scheduled card** can't be assessed until the customer cancels that schedule. The schedule is never cancelled automatically (tested).
- **Statutory refund of a used pass:** the decision is `NO_CHANGE`. On completion the pass stays `REDEEMED`, a `STATUTORY_REFUNDED` event is recorded, and the ledger, grants and passes are all unchanged. There is never a new pass or a negative balance (tested).
- **Caps:** amounts are integer AUD minor units. The database trigger locks the order or payment row and enforces the sum of active refunds ≤ the original amount, and the pass price for pass refunds (tested: 300 > 299 refused; a second duplicate-payment refund refused).
- **Provider:** a simulated adapter (`re_sim_…`). **No Stripe refund API.**
- **Settlement:** only a verified fact completes or fails a refund.
  - The same fact again is a no-op (8 concurrent duplicates → 1 applied).
  - A fact for a refund that isn't awaiting the provider is stale (e.g. FAILED after REFUNDED).
  - The settled amount and currency must match.
- **Failure:** an unused pass returns to the customer.
- **Subscription refunds** record:
  - the original payment
  - the amount and reason
  - the applicable coverage (from the verified lifecycle events of that invoice)
  - the verified outcome
  - the explicit entitlement decision

## 5. Account deletion lifecycle
```
REQUESTED → IDENTITY_CONFIRMED → ACCOUNT_RESTRICTED → BILLING_CANCELLATION_PENDING → FINANCIAL_RESOLUTION_PENDING → DATA_REMOVAL_PENDING → COMPLETED
(any step) ──► RETRY_REQUIRED ──► resumes at the failed step (`resumeAt`; database-enforced transitions; one open deletion per account)
```
| Step | What happens |
|---|---|
| Confirm | Signed-in owner only, a sign-in within the last **15 minutes**, typed `DELETE`, and explicit forfeiture acknowledgement when passes would be given up. Arrears never block. Duplicate or concurrent requests return the one deletion (tested). |
| Restrict (same request) | Wallet `closedAt` set (never cleared, trigger). **All sessions revoked.** Every undelivered schedule cancelled and its reservation released. Remaining unused passes without an open refund **forfeited** (`ADJUST −1`, `FORFEITED`). Open refunds continue. |
| Billing | Future renewals cancelled through a **simulated** adapter. The step completes only on a **verified** provider fact (cancellation confirmed or subscription ended). Personal data waits for it; the account is already closed and signed out. |
| Financial resolution | Open refunds and arrears are copied into `FinancialResolution` records under the customer's reference (`MWC-XXXX-XXXX`), with the contact email only while open. |
| Data removal | Published card links revoked (`REMOVED`, "owner account deleted"); card text erased; personal media bytes deleted through the media store, then the rows; recipients, auth methods, sessions, verification codes and the user row (cascading profile, settings and the cancelled schedules). |
| Completed | Financial records kept (wallet, ledger, orders, payments, passes, subscriptions, refunds, lifecycle history), linked only to the pseudonymous wallet id. |

**Blocked once closed:**
- manual sends and new reservations (`AccountClosedError`)
- schedule claims (the worker skips closed wallets; a card claimed concurrently fails as `ACCOUNT_CLOSED` and its credit is released)
- subscription switching
- new allowance grants

**Delayed billing facts after closure:** a payment, recovery or change settlement is recorded as `PAYMENT_AFTER_CLOSURE` for reconciliation and never recreates paid entitlements (tested). Cancellation, end and suspension facts still apply.

**Interrupted deletion:** each step is one transaction. A storage failure rolls the data-removal step back completely (card still live, media still there) and the deletion resumes to COMPLETED (tested).

**Previously delivered cards:** the link stops working at deletion. Copies, screenshots or downloads a recipient already made **cannot be recalled**; the summary says so.

**Restore safeguards:**
- A sign-in hook (`session.create.before`) refuses any user id with a confirmed deletion.
- `reapplyDeletionsAfterRestore()` re-closes the wallet, revokes sessions and removes the personal data of any deleted user row that a database restore brought back (tested).
- Matching is by user id only, so the same person can still open a new account.
- **Runbook item:** run it after any restore.

## 6. Financial record retention matrix (proposed, `src/modules/retention/policy.ts`)
| Category | Records | Period | Calculated from | Removal |
|---|---|---|---|---|
| Financial transactions | orders, payments, refunds, resolution financial fields | 7 years | payment / order / settlement date | **never automatic** (`FINANCIAL_PURGE_ENABLED = false` in code) |
| Financial ledger | grants, reservations, ledger, passes | 7 years minimum | entry date | never automatic |
| Financial audit | pass events, refund events, lifecycle events, changes, deletions, retention runs | 7 years | event date | never automatic |
| Subscription history | subscriptions, billing customers, webhook idempotency rows | 7 years | subscription end / last change | never automatic |
| Application logs | `AuditLog` (non-account actions) | 90 days | entry date | cleanup service |
| Notifications | in-app outbox | 90 days | creation | cleanup service |
| Sessions | session, verification | immediately | expiry / deletion | deletion workflow + cleanup |
| Resolution contact | `FinancialResolution.contactEmail` | until resolved (cap 2 years) | resolution | automatic on resolution + cleanup |
| Backups | database backups | 30 days (target) | backup date | **infrastructure, separate approval** |
| Profile and recipients | user, profile, settings, recipients, media, card text | on completed deletion | deletion | deletion workflow |

Seven years is a conservative operational choice, **not** a claim that Australian law always requires it. The ATO generally requires most business records for **five years**, with exceptions. Deadlines use each record's own date, never just the deletion date (tested, including the 29 February clamp).

## 7. Legal hold architecture and cleanup service
- **Legal holds:** `LegalHold` (scope ACCOUNT or REFUND), placed and released only by staff with a reason. Rows are never deleted and are released once (trigger).
- **Plan (dry run):** lists candidates past their deadline, **excluding** held accounts and refunds, disputed payments, unresolved refunds and open financial matters. Writes an audited `RetentionRun` and deletes nothing.
- **Execute:** needs the matching **plan hash**, an authorised actor and a **row cap** (default 500; mass-deletion guard).
  - **Re-checks every exclusion at execution** (a hold placed after planning still wins, tested).
  - Idempotent (re-running deletes 0, tested).
  - Financial categories are always refused (`REFUSED_FINANCIAL_PURGE_DISABLED`, tested).
  - Notifications use a dedicated, transaction-local opt-in (`mawica.retention_cleanup`).
- **Not scheduled anywhere.** Production activation and backup-retention settings are separate, approved infrastructure steps.

## 8. Privacy and financial integrity review
- **Retained identity:** wallet id (pseudonymous; still personal information, because it is re-identifiable through payment records) and the Stripe customer reference. **No** email (except an open matter's contact, time-limited), name, credentials, sessions, card text, photos or recipients.
- `AccountDeletion` stores counts only (tested: no `@`, names or messages). Pseudonymised data is described as such, **never as anonymised**.
- **Webhook payloads:** none are stored (E1 design); idempotency is kept by event id only.
- **Audit metadata and notifications:** no personal data; 90-day retention.
- **Financial integrity:**
  - zero ledger and pass drift; refunds never above the original payment
  - no closed wallet is silently credited: a refund failing after closure forfeits the pass and opens `REFUND_FAILED_AFTER_CLOSURE` with the money owed (tested)
  - delayed payments after closure go to reconciliation (tested)

## 9. Concurrency and locking
- **Lock order everywhere:** subscription row → wallet row → grants and schedule rows.
- **Wallet lock:** the closed-wallet check takes the wallet row `FOR NO KEY UPDATE`. That conflicts with the closure update (so spends, publishes and facts serialise with deletion) but not with the key-share locks taken by ledger foreign-key checks. Plain `FOR SHARE` / `FOR UPDATE` deadlocked against concurrent spends and releases on the first try; both were caught by existing concurrency tests and fixed.
- **`createSchedule` (3E):** now reads the subscription before the allocator locks the wallet, the same order as everywhere else.
- **Tested races:**
  - refund approval vs redemption
  - refund vs a scheduled card
  - duplicate settlement facts
  - deletion vs manual send and scheduled dispatch (nothing stays live; no credit left held)
  - concurrent deletion requests
  - deletion vs renewal and switching
  - cleanup vs legal hold

## 10. Database changes (migration `20261202090000_refunds_account_deletion`, additive)
- **New tables:**
  - `RefundRequest` + `RefundEvent`
  - `AccountDeletion`
  - `FinancialResolution`
  - `LegalHold`
  - `RetentionRun`
- **New enums:** `RefundSubject`, `RefundBasis`, `RefundStatus`, `AccountDeletionStatus`, `FinancialResolutionKind`.
- **Changes to existing tables:**
  - New column `CreditAccount.closedAt`.
  - New values: `PremiumPassStatus` FORFEITED; `PremiumPassEventKind` FORFEITED, STATUTORY_REFUNDED (`IF NOT EXISTS`).
- **CHECKs:**
  - refunds: AUD, positive amounts, subject shape, voluntary only for passes, decided fields, exceptional refunds need staff authorisation, entitlement decisions in a closed set
  - `BillingPayment.amountRefunded` within 0..amount
  - deletion reference format; retry and completion consistency
  - resolution contact only while open, with purpose and deadline
  - legal hold scope and reason
  - retention run modes
- **Triggers:** refund lifecycle with amount caps, refund history append-only, wallet never reopened, deletion lifecycle, resolution lifecycle, legal hold, retention run.
- **Replaced (CREATE OR REPLACE, same rules plus additions):** `premium_pass_guard` (FORFEITED), `notification_intent_guard` (retention opt-in).
- **Changed constraint:** `billing_subscription_ended_reason` gains `REFUNDED`.
- **Indexes:** one open refund per pass; one open deletion per account.
- **No `ON DELETE CASCADE`** reaches any financial record.

## 11. Changed files (uncommitted)
| File | Change |
|---|---|
| `prisma/schema.prisma`, migration | §10 |
| `src/modules/billing/refunds.ts` (new) | refund service, simulated adapter, settlement, reconciliation |
| `src/modules/account/deletion.ts`, `resolutions.ts`, `deleted.ts`, `flags.ts` (new) | deletion workflow, resolution records, restore safeguard, account gates (off) |
| `src/modules/retention/policy.ts`, `cleanup.ts` (new) | retention matrix, deadlines, legal holds, dry-run-first cleanup |
| `src/modules/wallet/passes.ts`, `engine.ts` | forfeiture, used-pass statutory record, closed-wallet guard |
| `src/modules/billing/lifecycle.ts`, `lifecycle-core.ts`, `switching.ts` | closed-wallet fact rule, `endSubscriptionForRefund`, no allocation or switching for closed wallets |
| `src/modules/delivery/queue.ts`, `errors.ts` | never claim or publish for a closed wallet (`ACCOUNT_CLOSED`) |
| `src/modules/scheduling/service.ts` | `cancelAllForOwner`; lock order in `createSchedule` |
| `src/modules/media/store.ts` | `MediaStore.delete` |
| `src/lib/auth.ts`, `src/modules/auth/session.ts` | deleted-user sign-in refusal; session creation time for the recent-sign-in check |
| `src/app/api/account/deletion/route.ts`, `src/app/(site)/account/delete/`, `account/deleted/`, `account/page.tsx`, `src/components/account/DeleteAccount.tsx` | summary API, gated confirmation, pages |
| `scripts/migration-dryrun.sh` | rewind recipe |
| `tests/refunds-account-deletion.test.ts` (28), `tests/account-deletion-routes.test.ts` (2) (new) | §13 |
| `tests/delivery-protection-routes.test.ts` (3E) | now deletes the schedule rows it creates. File order is duration-based, so a leftover row could break `api.test.ts`'s global card cleanup on a second run. No assertion changed. |
| `docs/screenshots/stripe-phase-3f/` (new) | 12 screenshots |

**Guard tests kept intact:**
- `billing-config` ("no page imports billing code"): satisfied by **not** adding a customer refund route. Refund eligibility is shown as information and requests go through support; the service is complete and tested.
- `wallet` planKey guard: satisfied by reading the catalogue code for display and routing the switching closed-check through the wallet engine.

**No existing test was changed or weakened**, apart from the cleanup line described above.

## 12. Customer interface screenshots
These come from the production build on the isolated fixture database. Sign-in went through the local mail outbox only. Every capture was checked for its expected wording, for no Stripe scripts or payment controls, and for no horizontal overflow at 390 px. **Deletion and online refund requests are gated off:** the form is shown, the button stays disabled, and the page says how to get help.

| View | Desktop | Mobile |
|---|---|---|
| Deletion summary with refund eligibility | [01 desktop](docs/screenshots/stripe-phase-3f/01-deletion-summary-refund-eligibility-desktop.webp) | [01 mobile](docs/screenshots/stripe-phase-3f/01-deletion-summary-refund-eligibility-mobile.webp) |
| Irreversible confirmation (filled; gated) | [02 desktop](docs/screenshots/stripe-phase-3f/02-irreversible-confirmation-desktop.webp) | [02 mobile](docs/screenshots/stripe-phase-3f/02-irreversible-confirmation-mobile.webp) |
| Membership payment unpaid (arrears) | [03 desktop](docs/screenshots/stripe-phase-3f/03-arrears-summary-desktop.webp) | [03 mobile](docs/screenshots/stripe-phase-3f/03-arrears-summary-mobile.webp) |
| Refund in progress | [04 desktop](docs/screenshots/stripe-phase-3f/04-refund-in-progress-desktop.webp) | [04 mobile](docs/screenshots/stripe-phase-3f/04-refund-in-progress-mobile.webp) |
| Deletion request status with reference | [05 desktop](docs/screenshots/stripe-phase-3f/05-deletion-request-status-desktop.webp) | [05 mobile](docs/screenshots/stripe-phase-3f/05-deletion-request-status-mobile.webp) |
| Account page entry point | [06 desktop](docs/screenshots/stripe-phase-3f/06-account-entry-desktop.webp) | [06 mobile](docs/screenshots/stripe-phase-3f/06-account-entry-mobile.webp) |

The status page reads the reference from the browser tab only (no lookup, nothing in the URL). The screenshot sets an example reference.

## 13. Test results (fresh `mawica_test_p3f3_20261202`)
| Check | Result |
|---|---|
| Full regression suite | **807/807** (42 files) = 777 existing + 30 new. **4 full runs** on the same database. Run 2 exposed the test-cleanup ordering issue fixed above; before runs 3 and 4 I cleared the two leftover schedule rows from that isolated test database by hand. |
| Refund, deletion, retention, lifecycle, wallet, pass and scheduled-delivery suites | ✅ (part of every run) |
| TypeScript | ✅ |
| ESLint `src tests scripts` | ✅ 0 errors; the same 2 pre-existing warnings |
| `prisma validate`, migrate diff | ✅ valid, no drift |
| Migration dry run (source `mawica_test_p3f3_20261202`) | ✅ all migrations on empty DB; no drift; upgrade with data: **every pre-existing table identical** (only the six new tables differ, because the rewind drops them); no drift after; **0 columns removed or changed** |
| Admin migrations (`feature/admin-deployment-r1`), both orders | ✅ 45 tables, 188 constraints each way |
| Production build | ✅ |
| Source / client-bundle secret scan | ✅ 999 / 130 files, 0 findings; no Stripe.js |
| Git whitespace | ✅ |
| Free smoke (production build) | ✅ `/`, `/create`, `/about`, `/account`, `/account/delete`, `/account/deleted`, `/api/health` 200; `/api/wallet` and `/api/account/deletion` 401 signed-out; unknown card 404; "Create Your Free Card" present; 0 server errors |
| Screenshots | ✅ 12/12 checks passed |

**Tested scenarios:**
- **Voluntary refunds:**
  - an unused pass within 14 days
  - the exact boundary (14 days minus 1 ms vs exactly 14 days)
  - a late approval of a request made in time
- **Ineligible cases:** a redeemed pass; customers cannot approve or open exceptional refunds.
- **Exceptional refunds:**
  - statutory refund of a used pass (no credit created)
  - statutory refund outside the window, with authorisation recorded
  - duplicate payment (cap and single refund)
  - over-price refund refused
  - subscription keep vs end coverage (passes untouched)
- **Refund races and recovery:**
  - refund vs redemption (×4)
  - refund vs a scheduled card
  - duplicate settlement (×8)
  - failed refund recovery, withdrawal and rejection
  - append-only refund history and records
- **Account deletion:**
  - summary and confirmation rules
  - Free account end to end: sessions, schedules, links, media (another customer's untouched; catalogue static files), recipients, profile, forfeiture, financial records kept, closed wallet never reopened, ledger immutable
  - active subscription: simulated cancellation, delayed renewal recorded and never applied, switching refused
  - arrears
  - unresolved refund settled after deletion (contact erased)
  - refund failing after deletion (no credit, money owed recorded)
  - duplicate requests and cross-account isolation
  - interrupted deletion with rollback and resume
  - deletion vs manual send and dispatch
  - restore safeguard
- **Retention:**
  - deadlines (leap day, 90 days, record-date anchors)
  - dry run, plan-hash, row cap, legal hold re-check, idempotency, release
  - financial purge refused (disputes and holds excluded)
- **Gates:** both gate sets off; no Stripe or email calls.
- **Routes:** sign-in required, own account only, cross-origin refused, gated 403.

## 14. Reconciliation (whole test database after the runs)
| Check | Result |
|---|---|
| Ledger drift / pass balance mismatches | 0 / 0 |
| Refunds above the original order / payment | 0 / 0 |
| Payment refund mirror mismatches | 0 |
| Pass refunds with an inconsistent pass state | 0 |
| Exceptional refunds without staff authorisation / non-AUD refunds | 0 / 0 |
| Closed wallets still holding reservations / with available passes and no open refund | 0 / 0 |
| Completed deletions whose user row still exists | 0 |
| Resolved matters still holding a contact email | 0 |
| Notifications sent externally | 0 |
| Open financial matters (expected, from tests) | 12: arrears 4, payment after closure 4, refund failed after closure 4 |
| Deletions / refunds | COMPLETED 36 / REFUNDED 32, APPROVED 20, FAILED 8, REQUESTED 8, CANCELLED 4, REJECTED 4 |

Per-file `afterAll` checks: `reconcile`, `reconcilePasses`, `reconcileRefunds` all empty. The 3E delivery reconciliation stays clean.

## 15. Migration compatibility
- Expand-only: new tables, one nullable column, enum values, constraints and triggers.
- The replaced functions keep every previous rule.
- The previous application version works on the upgraded schema: the unchanged 777 tests pass and the dry run shows 0 columns removed or changed.
- Rewind recipe added. It re-adds the old ended-reason constraint as `NOT VALID`, because the source data can contain the new `REFUNDED` reason.

## 16. Remaining risks
- **Billing confirmation dependency:** personal-data removal waits for a verified cancellation of an existing subscription. If the provider never confirms, the deletion stays in `BILLING_CANCELLATION_PENDING`; the account is already closed and signed out. `resumeDeletions` must run on a schedule, and staff need an escalation path. Neither is deployed.
- **Adapters are simulated:** the Stripe refund and cancellation adapters, and mapping their webhooks to verified facts, need their own authorised phase (E2+).
- **Backups:** a restore brings deleted data back until `reapplyDeletionsAfterRestore` runs. That is a runbook step and needs deployment approval. Backups themselves expire on the 30-day target.
- **Staff identity:** staff actors are free-text ids until the admin branch (`StaffPrincipal`, FINANCE role) is merged and wired.
- **Pseudonymous records** remain personal information while re-identification through the payment provider is possible.

## 17. Outstanding legal and commercial decisions
1. Accountant and legal review of the retention periods (5-year ATO baseline vs 7-year proposal; any longer obligations) **before production activation**.
2. When to turn on self-service deletion and online refund requests (`ACCOUNT_GATES`), after production review.
3. Escalation timing when a provider cancellation never arrives; whether data removal should then proceed with billing kept as an open matter.
4. Backup retention configuration and the post-restore runbook (infrastructure approval).
5. Wording of customer-facing refund and deletion terms (Terms of Use update).

## 18. Proposed Phase 3F commit message
```
feat(billing): add refunds, account deletion and financial record retention
```
(Configured Mawica identity; no co-author line.)

## 19. Phase 3G GO / NO-GO
**GO for planning, conditional on approval of this 3F work.**

Production activation of anything in 3F remains **NO-GO** until:
- the accountant and legal review (item 1) is done
- the gate decisions (item 2) are made
- the infrastructure runbook (items 3 and 4) is approved
