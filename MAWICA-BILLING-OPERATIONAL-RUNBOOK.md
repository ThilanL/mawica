# Mawica: billing operational runbook

| | |
|---|---|
| Status | Prepared in Phase 3G (2 December 2026) for review. **Not live**: purchasing, online deletion, online refund requests, email and push notifications, and automatic financial purging are all disabled. |
| Applies to | Refunds (3F), account deletion (3F/3G), subscription lifecycle (3C/3D), scheduled-delivery holds (3E), retention (3F), backup restoration (3G) |
| Principles (owner-approved) | durable, resumable operations; bounded exponential backoff; escalation to authorised finance or support staff; **never** a false completion; **never** an automatic restoration of a deleted account; **never** an automatic write-off of a customer's money; **no** indefinite retention of unnecessary personal information |

## 0. Roles
| Role | Responsible for | Today |
|---|---|---|
| **Finance** (FINANCE staff role) | refunds, disputes, open financial matters, reconciliation sign-off | owner |
| **Support** (SUPPORT staff role) | customer contact for open matters, deletion requests by email | owner |
| **Owner** (OWNER staff role) | legal holds, gate changes, emergency shutdown, restore decisions | owner |
| **Ops** (OPS) | jobs, monitoring, backups, restore execution | owner, until the admin console and infrastructure exist |

Staff roles exist on the unmerged admin branch (`StaffPrincipal`). Until it is merged, staff actions are recorded with the actor id and role passed to the services.

## 1. Scheduled jobs (to be deployed; NOT running today)
| Job | Service | Cadence | Retry / escalation |
|---|---|---|---|
| Delivery cycle (existing) | `runDeliveryCycle` | every minute | built in; skips everything while `MAWICA_RESTORE_LOCK=1` |
| Lifecycle sweep | `sweepLifecycle` | every 5 min | idempotent; entitlements never wait for it |
| Deletion resume | `resumeDeletions` | every 5 min | per-deletion backoff 5 min × 2ⁿ, cap 6 h; escalate after 6 attempts or immediately if the registry is unavailable |
| Reconciliation | `reconcileAll` (+ `findAnomalies`) | nightly | any row → Finance ticket |
| Stripe reconciliation (E2F) | `runBillingReconciliation` (`npm run billing:reconcile`): Checkout orders → subscriptions (sync, unsubmitted changes, orphan schedules, refund-ended cancellations) → refunds → lifecycle → integrity | every 15 min (Stripe steps); `--local` hourly during a key or Stripe outage | idempotent; exit 1 on any failed step or integrity problem → Finance ticket |
| Retention dry run | `planRetentionCleanup` (non-financial categories) | weekly | Ops reviews; execution needs the plan hash, within 24 h |

**Production blocker:** no scheduler exists yet (Azure Container Apps job / timer needs separate infrastructure approval).

## 2. Failed refunds
- **Symptom:** refund `FAILED` (verified provider fact).
- **Automatic handling:**
  - open account: an unused pass returns to the customer
  - closed account: the pass is forfeited, and `REFUND_FAILED_AFTER_CLOSURE` is opened with the amount owed (contact email kept only while open)
- **Finance:** decide whether to retry (new refund request, same caps) or return the money another way. Record the outcome. Resolve the matter (`resolveResolution`), which erases the contact.
- **Never** mark it refunded without a verified outcome, and never credit a closed wallet.

## 3. Refund disputes (chargebacks)
- **On a dispute:**
  - recorded automatically (E2E): `charge.dispute.*` creates or updates a `BillingDispute` row and marks the payment `disputed`; the integrity check `DISPUTE_OPEN` lists it until Stripe closes it
  - **place a legal hold** on the account (`placeLegalHold`)
  - suspend any open refund for that payment (Finance)
- Respond in the provider Dashboard (owner).
- On resolution, release the hold (`releaseLegalHold`, staff, recorded once).
- Retention cleanup **never** touches held or disputed records.

## 4. Late payments after deletion
- **Symptom:** `PAYMENT_AFTER_CLOSURE` or `PAYMENT_AFTER_SUBSCRIPTION_END` resolution opened.
- **What the system did:** the account stays closed, no entitlement was granted, the money is recorded.
- **Finance:** refund the payment (staff refund, basis DUPLICATE_PAYMENT or DEFECTIVE_SERVICE as appropriate), then resolve the matter. **Never** write it off automatically.

## 5. Unconfirmed subscription cancellation (deletion waiting for the provider)
| Elapsed since restriction | System | People |
|---|---|---|
| 0–7 days | waits in `BILLING_CANCELLATION_PENDING`; account closed, sessions revoked | none |
| 7 days | escalates (`escalationReason = BILLING_CANCELLATION_UNCONFIRMED`) | Finance checks the provider and cancels manually if needed |
| 30 days | removes personal data anyway; opens `CANCELLATION_UNCONFIRMED` (contact kept while open); `billingConfirmedAt` stays empty | Finance keeps reconciling; any later payment → §4 |
| verified cancellation arrives | resolves the matter, erases the contact | none |

The cancellation is **never** reported as completed without a verified fact. Customer refund rights are unaffected.

## 6. Provider cancellation never confirmed
- Same as §5 after 30 days. Finance checks the provider monthly.
- If the provider shows the subscription active and charging, cancel it in the Dashboard (owner) and refund any charges after closure (§4).

## 7. Interrupted deletion
- **Symptom:** deletion `RETRY_REQUIRED`; `lastError`, `attempts`, `nextAttemptAt`; `escalatedAt` after 6 attempts or immediately if the deletion registry is unavailable.
- **Guarantees:**
  - the restriction is committed with the confirmation itself: wallet closed, sessions revoked, schedules cancelled
  - nothing is ever re-opened
  - each step is one transaction, so a failure rolls that step back completely
- **Ops:** fix the cause (registry or storage availability), then `advanceDeletion(id)`. Never edit rows by hand.

## 8. Failed personal media removal
- The media store `delete` failed, so the data-removal step rolled back (the card is still live; this was tested). The deletion retries with backoff.
- After escalation, Ops checks the media store (today Postgres; later Azure Blob) and retries.
- The deletion is **not** completed until the media is gone.

## 9. Legal holds
- **Place:** owner only, with a reason, scoped to an account or a refund.
- **While active:** retention cleanup excludes the account's records, re-checked at execution time.
- **Release:** owner only, once; the release is recorded.
- **Review:** list active holds monthly.

## 10. Financial reconciliation failures
| Problem | First response |
|---|---|
| `LEDGER_DRIFT`, `PASS_*` | **freeze**: no manual edits. Investigate with `reconcile` / `reconcilePasses` per account. Fix only with compensating ledger entries (`correctPassBalance`, ADJUST) by staff, with evidence. |
| `REFUND_*`, `OVER_ORIGINAL_PAYMENT` | stop further refunds on that order or payment (legal hold); compare with the provider |
| `UNAUTHORISED_UNLIMITED_USAGE`, `LIFECYCLE_*` | compare subscription coverage with the provider; never grant retroactively |
| `DUPLICATE_*` | identify the duplicate source (event replay?) and reverse with compensating entries |
| `DELETED_USER_PRESENT`, `DELETION_*` | treat as a restore incident (§13) |
| `PLAN_CATALOGUE_MISMATCH` | stop the release; the catalogue and seed must agree |

## 11. Missing renewal outcomes
- The customer is on Free benefits (P3-12) and scheduled deliveries are on hold. `RENEWAL_OUTCOME_OVERDUE` is flagged after 48 h.
- **Finance:** look up the invoice at the provider and replay the verified fact. Never set paid coverage by hand.

## 12. Paused scheduled deliveries
- Paused automatically on suspension or an unverified renewal. They resume automatically when the membership recovers and the card's time is still ahead.
- Overdue cards wait for the customer (send now / new time / cancel). They are **never** bulk-sent.
- **Support:** explain the in-app notices; never force-publish.

## 13. Backup restoration (procedure)
**Infrastructure required (production blocker):**
- the independent deletion registry (Azure Blob append blob, separate storage account, WORM immutability, private endpoint, managed identity: app write-only, restore job read)
- backups with a 30-day target
- this runbook rehearsed

1. **Before starting the app on the restored database:** set `MAWICA_RESTORE_LOCK=1`. No session is valid, no sign-in is possible, and the delivery worker does nothing.
2. **Run the replay:** `reapplyDeletionsFromRegistry(registry)` (restore job).
   - If the registry is unreachable or fails its integrity check, it **throws and changes nothing**. Stop, and keep the lock on.
3. **Reconcile billing:** for every subscription id it returns, compare provider state and cancel at the provider where the account was deleted. Run `reconcileAll`.
4. **Re-run the jobs:** deletion resume, then the lifecycle sweep.
5. **Clear the lock** (owner approval) and monitor.

Restored scheduled cards of deleted accounts are cancelled by the replay. Cards of active accounts resume through the normal 3E rules.

## 14. Emergency purchasing shutdown
- **Today:** everything is off (code constants).
- **After E2/E3:**
  1. Revert the gate constants and deploy, or block Checkout at the ingress.
  2. Disable the webhook endpoint only if entitlement processing itself is faulty; events are retried and replayed exactly once later.
  3. Run `reconcileAll`.
  4. Tell customers in-app (email is off).

## 15. Stripe operations (E2F)
All commands below are local or sandbox only until scheduled jobs are approved; they print counts only (no ids, amounts or customer data). Every write they make is one a verified Stripe state requires, under the same idempotency keys as the webhook path.

| Situation | Action |
|---|---|
| **Routine / after any incident** | `npm run billing:reconcile`. Exit 1 → read the step that failed or the problem counts, then the matching section of this runbook. |
| **Stripe unreachable or key withdrawn** | `npm run billing:reconcile -- --local` (lifecycle clock and integrity only). Entitlements already granted are unaffected; new purchases fail closed. |
| **Missed or failed webhooks** | Stripe retries for 3 days. For a known event: `scripts/e2b-b5-webhook-replay.mts` (sandbox, owner-run), then `billing:reconcile`. Replays are applied exactly once (`BillingEvent` / fact keys). |
| **Stuck Premium Pass order (PENDING)** | `npm run billing:sweep` (default mode; part of `billing:reconcile`): paid → fulfilled; expired → EXPIRED; never fulfilled by hand. |
| **Stuck plan change** (`REQUESTED` and never submitted) | the subscription step resubmits after 5 min and marks it `FAILED` after 24 h (`CHANGE_FAILED_UNSUBMITTED`); the customer keeps the current plan and may request again. Never edit the Stripe subscription by hand while a change is open. |
| **Schedule left behind** | the subscription step releases Mawica schedules without an open change (`SCHEDULE_RELEASED`); a schedule Mawica did not create is reported (`SCHEDULE_FOREIGN`) and left alone. |
| **Refund awaiting Stripe** | `npm run billing:sweep -- refunds`: approved refunds are submitted with key `mawica-refund-<id>`; the verified outcome is applied. A refund made in the Dashboard is adopted only when its metadata names a Mawica refund; otherwise `UNTRACKED_REFUND` → Finance. |
| **Monthly finance check** | `npm run billing:sweep -- finance-report`: Stripe charges, refunds and disputes against the ledger (`AMOUNT_MISMATCH`, `REFUNDED_AMOUNT_MISMATCH`, `UNTRACKED_REFUND`, `DISPUTE_NOT_RECORDED`). Any row → Finance ticket. |
| **Close purchasing (gate close)** | set the gate constants back to `false` and deploy (§14). Webhooks and `billing:reconcile` keep running so open payments settle. |
| **Restricted key rotation** | owner creates the new `rk_test_` key in the Dashboard with the M6 scopes, enters it via hidden input, runs `npx tsx scripts/stripe-key-preflight.mts`, then expires the old key in the Dashboard. Never paste a key in chat or a log. |
| **Webhook secret rotation** | owner rolls the endpoint secret in the Dashboard (Stripe keeps the old one valid for the overlap chosen), enters the new `whsec_` via hidden input, and sends a test event; then `billing:reconcile`. |
| **Live mode** | not enabled. Every Stripe adapter refuses a `livemode: true` object (`LIVE_MODE`) and the runtime guard refuses `rk_live_`/`sk_live_`. |

## 16. Capabilities that still need infrastructure or commercial approval
| Capability | Needs |
|---|---|
| Scheduled jobs (§1) | Azure job / timer (infrastructure approval) |
| Independent deletion registry | Azure WORM storage account, identities, monitoring |
| Backups at 30 days and restore drills | infrastructure approval |
| Staff console (refund approval, holds, resolutions, contact reads) | admin branch merge plus a Phase 3 integration review |
| Online deletion and online refund requests | owner gate decision after production review |
| Email or push notices | channel decision, provider, consent |
| Financial purging | accountant and legal review of P3-7, then a reviewed code change |
