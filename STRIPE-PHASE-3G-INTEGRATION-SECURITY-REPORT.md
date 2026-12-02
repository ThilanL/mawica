# Mawica: Stripe Phase 3G, integration, security validation and E2 preparation (report)

| | |
|---|---|
| Date | 2 December 2026 |
| Status | **Phase 3G implemented and validated locally. NOT committed** (awaiting approval). Not pushed, no pull request. E2 not started. |
| Repository | `ThilanL/mawica`, branch `feature/stripe-phase-3-entitlements` |
| Chain | `main` `6a62b9f` → E1 `c7a92e1` → 3A `ce9d4fd` → 3B `926cf7f` → 3C `3abe064` → 3D `94d45e9` → 3E `e2dd0eb` → 3F `94529ac` → 3G (working tree) |
| Authorisation | Phase 3G local implementation and validation only. E1 is the only Stripe gate. No Stripe object, key, payment or refund; no external notification; no Azure, staging or production change; nothing dropped. |
| Test databases (new, isolated, 127.0.0.1:5433) | `mawica_test_p3g_20261202` (baseline 3× runs), `mawica_test_p3g2_20261202` (development and dry-run source), `mawica_test_p3g3_20261202` (**final 3× runs**), `mawica_test_p3g_ui_20261202` (website fixtures). All earlier test databases preserved; `mawica_test` untouched. |

## 1. Repository baseline (verified before any change)
- **Repository state:** head `94529ac`; the seven expected commits on top of `main` `6a62b9f`; working tree clean apart from the unrelated untracked files (`admin/`, `docs/ci/`, catalogue zips, `storage/`, `tmp/`); both stashes present.
- **Three consecutive clean runs (brief §4):** this had **not** been met in 3F. The two passing runs there came after I cleared two leftover schedule rows by hand. It is now verified: on fresh `mawica_test_p3g_20261202`, three consecutive full runs passed with **no cleanup**, 807/807 each, with 0 leftover schedule rows.

## 2. Phase 3 architecture summary (one of each)
| Concern | Single implementation | Notes |
|---|---|---|
| Wallet ledger | `wallet/engine.ts` (`CreditGrant` + append-only `LedgerEntry`) | every balance change is a ledger entry; database CHECKs and triggers |
| Premium pass lifecycle | `wallet/passes.ts` | AVAILABLE / HELD / REDEEMED / REFUND_PENDING / REFUNDED / FORFEITED |
| Subscription lifecycle | `billing/lifecycle.ts` + `lifecycle-core.ts` | verified facts only; derived CANCEL_SCHEDULED / RENEWAL_UNVERIFIED |
| Switching | `billing/switching.ts` | durable `SubscriptionChange` |
| Entitlement resolver | `wallet/resolver.ts` (read) + `wallet/allowances.ts` (allocate) | one membership decision: `resolveMembership` |
| Scheduled-delivery enforcement | `delivery/queue.ts` publish gate + `delivery/holds.ts` | one dispatch path |
| Refund lifecycle | `billing/refunds.ts` (`RefundRequest` + `RefundEvent`) | |
| Account deletion | `account/deletion.ts` (`AccountDeletion`) + registry | |
| Pricing catalogue | `billing/catalogue.ts` | prices only here. Plan **quantities** also live in the database seed (`PlanEntitlement`, used for Free and the legacy Plus account plan); 3G adds a drift check and a test so the two can never diverge silently |
| Reconciliation | `billing/integrity.ts` `reconcileAll` | composes every module reconciler plus cross-phase checks |

**Journey traced:** registration → welcome gift → Free sends → paid membership → renewals, failure, grace, suspension, recovery → switching → scheduled delivery protection → refunds → deletion → delayed events → restore. Scenarios A–K (§9) execute this end to end, and each scenario checks the database state against the resolver's customer-visible membership.

## 3. Final policy decision register
| # | Policy | Status |
|---|---|---|
| Free | 10 sends per monthly period; the original account anniversary is the anchor (P3-6); one welcome premium gift per verified email, never regranted (tombstone); the six launch cards are free and Lumi's Wish is premium | approved; verified (tests A, policy) |
| Premium pass | AUD 2.99; no expiry; 7-day card-specific earmark then a general pass; using a pass needs no regular send; survives subscription changes and cancellation; no duplicate grants | approved; verified |
| Plus | AUD 10 / AUD 60; 50 sends a month including up to 5 premium; annual gets monthly allowances | approved; verified |
| Corporate | AUD 20 / AUD 120; 1,000 a year incl. 100 premium; cumulative monthly formula; unpaid months get nothing; switching deferred (P3-5) | approved; verified; purchasing deferred |
| Unlimited | AUD 30 / AUD 180; unlimited and auditable; no access beyond verified coverage or grace | approved; verified; purchasing deferred (fair-use terms open) |
| Event | AUD 60; up to 500 invitations | catalogue only; deferred |
| P3-3 / P3-4 | switching usage deduction; anchor reset only for verified interval changes | approved (3D) |
| P3-8 | in-app notices; email and push disabled | approved (3E) |
| P3-11 / P3-12 | restore only unused allowance; missing renewal outcome means Free benefits | approved |
| Reservations | keep credit; recheck Unlimited | approved (3E) |
| P3-1 / P3-2 | refunds; deletion with informed forfeiture | approved (3F) |
| Subscription refunds | KEEP_COVERAGE default; END_COVERAGE_NOW by staff, **only for the payment that covers the current period** (3G), applied after verified settlement, and starts provider cancellation (3G) | approved (3F); hardened in 3G |
| Resolution contact | email only while unresolved, with purpose and deadline; staff-only, audited reads (3G) | approved (3F); hardened in 3G |
| P3-7 retention | 7 years financial / 90 days logs and notifications / 30-day backups / immediate sessions / legal holds prevail | **approved as proposed: accountant and legal review required before production** |
| OPS-1…3 | deletion backoff and escalation; bounded wait for unconfirmed cancellation; independent registry and restore lock | approved (3G); implemented |

## 4. Cross-phase integration findings and fixes
| ID | Severity | Finding | Fix | Regression test |
|---|---|---|---|---|
| I-1 | medium | Refunding an **older** membership payment with `END_COVERAGE_NOW` could end newer, still-paid coverage (also reported by the security review as F3) | approval and settlement require the refund's coverage to include the current `paidThrough`; otherwise refused or coverage kept (recorded) | F3 |
| I-2 | medium | Ending coverage for a refund did not start a provider cancellation, and a later payment on an ENDED subscription was silently ignored (F3) | `endSubscriptionForRefund` calls the (simulated) cancellation adapter and audits it; payments after the end open `PAYMENT_AFTER_SUBSCRIPTION_END` for refund review | F3 |
| I-3 | medium | Deletion retries had no backoff or escalation; an unconfirmed provider cancellation would keep personal data indefinitely | OPS-1/OPS-2: backoff (5 min × 2ⁿ, cap 6 h), escalation after 6 attempts or on registry outage, billing escalation at 7 days, bounded data removal at 30 days with an OPEN `CANCELLATION_UNCONFIRMED` matter (never marked confirmed) | F7, F7 (billing) |
| I-4 | high (production) | The restore safeguard lived **inside** the database, so a snapshot taken before a deletion lost it | independent deletion registry (file locally, WORM blob in production), `MAWICA_RESTORE_LOCK` blocking sessions, sign-in and dispatch, fail-safe `reapplyDeletionsFromRegistry` | J |
| I-5 | low | Plan quantities in two sources with no consistency check | `planCatalogueDrift` + `PLAN_CATALOGUE_MISMATCH` + test | reconciliation |
| I-6 | low | The restore replay inserted its marker with `ON CONFLICT DO NOTHING` (a silent skip possible) | plain insert: an unexpected clash stops the restore | J |
| I-7 | low (regression found in 3G) | My first F6 fix (wallet lock before the schedule row in confirm/reschedule) inverted the order against the delivery worker; an existing race test caught the deadlock | the customer's row lock uses `NOWAIT`: a card being delivered at that instant returns a clear conflict instead of deadlocking | delivery race test + 3G reschedule race |

## 5. Security review
An **independent** OWASP-style review of `6a62b9f..HEAD` ran in parallel (read-only), so it wasn't anchored on my own reading. I verified every finding against the code before fixing it.

**Result: no critical or high findings.** No customer route reaches refund approval, billing facts, change settlement, retention, legal holds or pass grants; the webhook grants nothing. Every finding was only reachable by a future staff or system caller, or after a gate flip, and all are fixed now.

| ID | Severity | Component | Evidence (summary) | Impact | Remediation (done) | Regression test | Remaining risk |
|---|---|---|---|---|---|---|---|
| F1 | medium | refunds trigger / service | PAYMENT refund on an order's payment was capped only by the payment, and pass refunds only by the order | the same order refunded twice (2×) | combined order cap (all refunds on the order and its payments ≤ what was paid); pass refunds mirrored to `amountRefunded` | F1, injection tests | none known |
| F2 | medium | refunds trigger | no per-pass cumulative cap | a used pass refunded twice | per-pass cap (Σ ≤ unit price) | F2 | none known |
| F3 | medium | lifecycle / refunds | END_COVERAGE_NOW from any payment; post-end charges dropped | wrongful termination; silent money | §4 I-1/I-2 | F3 | provider cancellation is simulated until E2 |
| F4 | low | retention | contact-email 2-year deadline never runnable | email kept past its deadline | `UNTIL_RESOLVED` → cutoff = now against `contactRetainUntil` | F4/F5 | needs the scheduled job |
| F5 | low | retention | execute trusted the caller's plan and cutoff | a forged plan could delete recent logs | execution bound to the stored DRY_RUN (server-derived cutoff, hash, count, under 24 h) | F4/F5 | none known |
| F6 | low | deletion vs confirm | lock-order inversion | deadlock aborts | wallet → schedules everywhere; NOWAIT on the customer row | F6 + race tests | none known |
| F7 | low | deletion | restriction in a separate transaction; nothing re-runs it | sessions live after a failed step | restriction now atomic with the confirmation; resume job with backoff | F7 | resume job not scheduled yet (blocker) |
| F8 | low | deletion | forfeiture acknowledgement checked against a pre-transaction snapshot | forfeiture without informed consent | recounted with pass rows locked inside the confirmation | F8 | none known |
| F9 | low | refunds | reused staff key returned an unrelated refund | silent drop | KEY_REUSED on mismatch | F9 | none |
| F10 | info | deletion | verification cleanup by substring | another user's code removed | exact identifiers only | F10 | none |
| F11 | info (existed before Phase 3) | `scheduling/http.readJson` | body read in full before the size check | memory pressure | declared-length check plus a streamed byte cap | F11 | none |

**Security headers** (checked on the production build; both items existed before Phase 3, so they are documented, not changed, in this stabilisation phase):

| ID | Severity | Finding | Recommendation |
|---|---|---|---|
| S-1 | medium (production) | No `Content-Security-Policy` header site-wide | add a CSP (nonce-based scripts, `frame-ancestors 'none'`, `connect-src` incl. Stripe for E3) in a dedicated, tested change; it touches the hero, 3D and AR assets |
| S-2 | low (production) | `Strict-Transport-Security: max-age=86400` (1 day) | production: `max-age=31536000; includeSubDomains` once the domain is final |

Present and correct: `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: strict-origin-when-cross-origin`, a restrictive `Permissions-Policy`, and `Cache-Control: no-store` on account and API responses.

**Checked and clean** (independent review plus my verification):
- **Ownership / IDOR** on every customer route.
- **Origin, rate limits and body limits:** Origin required on mutations; per-user rate limits; JSON body limits.
- **Error handling:** generic errors; no identifiers in logs.
- **SQL injection:** every `$queryRawUnsafe` interpolates constants only.
- **XSS:** no `dangerouslySetInnerHTML`; notice links are constants; no user-controlled redirects.
- **Webhook:** raw-body signature with a capped read, 300 s tolerance, live-mode and Connect refusal, exactly-once claim, advisory lock, no side effects.
- **Configuration:** server-only Stripe config; no new `NEXT_PUBLIC_` secrets.
- **Simulated adapters and billing-fact services are unreachable from customers** (enforced by tests).

## 6. Dependency review (`npm audit`; no fixes applied, no upgrades)
| Package (advisory) | Severity | Where | Exposure | Classification | Fix available | Launch blocker? |
|---|---|---|---|---|---|---|
| `cross-spawn` 7.0.6 (GHSA-ghv9-86vm-4v8m, Windows batch-file command injection) | critical | `eslint` (dev); `prisma` CLI → `@prisma/dev` → `foreground-child` | not in the runtime image (standalone bundle checked); Linux only | **not applicable** (Windows-only, dev and migration tooling) | 7.1.x (non-breaking, via lockfile refresh) | no. Recommended controlled lockfile update in a separate dependency change |
| `effect` ≤3.22.0 (GHSA-7589-6fvf-x4pw, ReDoS in `Schema.TemplateLiteral`) | high | `prisma` CLI → `@prisma/config` | migration job only; parses the trusted local `prisma.config.ts`; not in the runtime image | **not applicable** (no untrusted input) | only a Prisma **downgrade** to 6.12 is offered, which is not acceptable | no. Track the upstream Prisma 7 fix |
| `prisma`, `@prisma/config` (via `effect`) | high | CLI (devDependency; pulled into the production tree as an optional peer) | migration job image only | not applicable | as above | no |
| `minimatch` (GHSA-g3hv-75wg-m249, GHSA-c859-jr93-m5j4), `@typescript-eslint/*` (7 advisories) | moderate | lint tooling | development only | development-only | available (lint stack update) | no |

**Evidence:**
- `npm audit --omit=dev` lists 4 advisories (prisma CLI chain and cross-spawn).
- `.next/standalone/node_modules` contains only `@prisma/client` and `@prisma/client-runtime-utils` of these packages: **0 flagged packages ship in the runtime image**.
- The runtime image (`Dockerfile` runner stage) copies only the standalone output.

**Recommendation:** a separate, controlled dependency PR (lockfile refresh for `cross-spawn` and the lint stack), with the full test suite and build.

## 7. Database changes (migration `20261203090000_integration_hardening`, additive)
- **Enums:** `FinancialResolutionKind` + `PAYMENT_AFTER_SUBSCRIPTION_END`, `CANCELLATION_UNCONFIRMED` (`IF NOT EXISTS`).
- **`AccountDeletion` columns:** `nextAttemptAt`, `escalatedAt`, `escalationReason`, `billingUnconfirmedAt`, `registeredAt`.
- **CHECKs:**
  - `billingUnconfirmedAt` and `billingConfirmedAt` are never both set (no false confirmation)
  - escalation fields come together
- **`refund_request_guard` replaced:** same lifecycle and identity rules, plus the combined order cap, the per-pass cap and the payment cap (F1/F2).
- **Combined review of all Phase 3 migrations:** enums consistent with the schema, every financial foreign key `RESTRICT`, ledger and history append-only, one live subscription per account, grace fixed at 72 h, refund caps, deletion and resolution lifecycles, retention runs, reservation and schedule guards. Validated by the suites, the injection tests (§10), fresh installs and the upgrade paths (§11).

## 8. Changed files (uncommitted)
| File | Change |
|---|---|
| `prisma/schema.prisma`, `prisma/migrations/20261203090000_integration_hardening/` | §7; two comments corrected from "anonymised" to "pseudonymised" (brief §12) |
| `src/modules/account/registry.ts` (new) | independent deletion registry interface + file implementation (integrity hash per entry) |
| `src/modules/account/restore-lock.ts` (new) | `MAWICA_RESTORE_LOCK` |
| `src/modules/account/deletion.ts` | atomic restriction (F7/F8), release of every outstanding hold, registry records, backoff and escalation, bounded billing wait, exact verification cleanup (F10), NO KEY UPDATE locks, `reapplyDeletionsFromRegistry` |
| `src/modules/account/resolutions.ts` | new kinds, references for open-account matters, cancellation-resolved hook, staff-only audited contact reads |
| `src/modules/billing/refunds.ts` | F1 mirror, F3 coverage checks, F9 key reuse, order-payment reconciliation |
| `src/modules/billing/lifecycle.ts` | payments after END recorded; refund-ended coverage requests cancellation; verified cancellation resolves the open matter |
| `src/modules/billing/provider-adapters.ts` (new) | simulated cancellation adapter (shared) |
| `src/modules/billing/integrity.ts` (new) | `reconcileAll`, `planCatalogueDrift` |
| `src/modules/retention/policy.ts`, `cleanup.ts` | F4, F5 |
| `src/modules/scheduling/service.ts` | wallet-first lock order with NOWAIT row lock (F6) |
| `src/modules/scheduling/http.ts` | streamed body cap (F11) |
| `src/modules/delivery/queue.ts`, `reconcile.ts` | restore lock; transaction-aware delivery reconciliation |
| `src/modules/auth/session.ts`, `src/lib/auth.ts` | restore lock on sessions and sign-in |
| `scripts/migration-dryrun.sh` | rewind recipe |
| `tests/phase3-integration.test.ts` (new, 25), `tests/phase3-reconciliation.test.ts` (new, 12) | §9–10 |
| `tests/refunds-account-deletion.test.ts` | one assertion updated (§9) |
| `STRIPE-E2-SANDBOX-IMPLEMENTATION-PLAN.md`, `MAWICA-BILLING-OPERATIONAL-RUNBOOK.md` (new), `STRIPE-PHASE-3-ENTITLEMENTS-PLAN.md` | deliverables |

## 9. Test results
| Check | Result |
|---|---|
| **Baseline**: 3 consecutive runs, fresh `mawica_test_p3g_20261202`, no cleanup | ✅ 807/807 ×3 (42 files); 0 leftover rows |
| **After the 3G fixes**: 3 consecutive runs, fresh `mawica_test_p3g3_20261202`, no cleanup | ✅ 843/843 ×3 (44 files) = 807 existing + 36 new; 0 leftover rows |
| **Final**: 3 consecutive runs, fresh `mawica_test_p3g4_20261202`, no cleanup (after the last two fixes below) | ✅ **844/844 ×3** (44 files) = 807 existing + 37 new; 0 leftover rows; whole-database `reconcileAll`: only the 6 expected deliberate fixtures (3 + 3, as above) |
| New tests | `phase3-integration` 25 (scenarios A–K, F1–F11, hold release, identifier reuse, reschedule race); `phase3-reconciliation` 12 (injection, gate inventory, policy) |
| Concurrency | races: refund vs redemption, deletion vs confirm, deletion vs dispatch and send, recovery vs dispatch, reschedule vs worker, duplicate settlements ×6–8, concurrent partial refunds, scenario K ×3 |
| Security | F1–F11 regressions; gate inventory; route reachability; webhook grants nothing; restore lock |
| TypeScript / ESLint | ✅ / ✅ 0 errors; the same 2 pre-existing warnings (`tests/email-resend.test.ts`) |
| Prisma validate / migrate diff | ✅ / ✅ no drift |
| Production build | ✅ |
| Source / client-bundle secret scan | ✅ 1,019 / 130 files, 0 findings; no Stripe.js; no server internals in the client bundle |
| Git whitespace | ✅ |

**Existing expectation changed (1, deliberate):** `tests/refunds-account-deletion.test.ts` checks the sign-in hook's source text. The hook now also refuses sign-in during a restore lock (OPS-3, owner-approved), so the expected text includes `restoreLockActive()`. The deleted-user refusal it protects is unchanged and still asserted. No other existing test was changed, skipped or weakened.

**Whole-database reconciliation** (`reconcileAll` over the entire 3-run database, `mawica_test_p3g3_20261202`):
- **6 expected rows:** 3 `LIFECYCLE_ALLOWANCE_BEYOND_COVERAGE` (the 3C test's deliberately corrupt fixture, once per run) and 3 `LIFECYCLE_SETTLED_CHANGE_NOT_APPLIED` (the 3D test's deliberate "money for a suspended subscription" case, once per run).
- **42 rows that led to two more fixes:**
  - 12 `UNAUTHORISED_UNLIMITED_USAGE` were a **false positive** in the new check (accounts that had Unlimited and later downgraded). The check now accepts an applied change from Unlimited.
  - 30 `HELD_ON_CLOSED_WALLET` showed that deletion released only schedule-linked holds. Production cannot create unlinked holds today, but deletion now releases **every** outstanding hold not being published at that moment (new regression test).
- The final database (`p3g4`) is re-checked in the same way below.

## 10. Reconciliation proven by injection
Each inconsistency is injected inside a transaction that is **always rolled back**, so the shared database is never left corrupted. `reconcileAll` must report exactly the expected new problem:

| Injected inconsistency | Detected as |
|---|---|
| grant balance changed without a ledger entry | `LEDGER_DRIFT`, `PASS_BALANCE_MISMATCH` |
| order quantity raised (pass "lost") | `LOST_PURCHASED_PASS` |
| extra pass and grant on an order | `DUPLICATE_PURCHASE_GRANT` (+ drift) |
| second welcome gift | `DUPLICATE_WELCOME_GIFT` |
| Unlimited usage on a non-Unlimited account | `UNAUTHORISED_UNLIMITED_USAGE` |
| ledger entry against another account's grant | `LEDGER_ACCOUNT_MISMATCH` (+ drift) |
| allowance for a period after paid coverage | `LIFECYCLE_ALLOWANCE_BEYOND_COVERAGE` |
| subscription suspended with live paid grants | `LIFECYCLE_PAID_GRANT_WHILE_NOT_PAID` |
| cancel-scheduled pending subscription | `INVALID_SUBSCRIPTION_STATE` |
| extra REDEEMED event | `DUPLICATE_REDEMPTION` |
| extra REFUNDED event | `DUPLICATE_REFUND_EFFECT` |
| payment refund mirror wiped | `REFUND_PAYMENT_REFUNDED_MISMATCH` |
| pass forfeited on an open wallet | `UNINTENDED_FORFEITURE`, `PASS_BALANCE_MISMATCH` |
| wallet closed with a held schedule reservation | `HELD_ON_CLOSED_WALLET` |
| scheduled card made public | `DELIVERY_CARD_LIVE_WITHOUT_PUBLISHED_DELIVERY`, `DELIVERY_WAITING_NOT_PRIVATE_OR_HELD` |
| deleted user row reappearing | `DELETED_USER_PRESENT` |
| plan seed changed | `PLAN_CATALOGUE_MISMATCH` |

**Refused by the database (cannot even be injected):**
- negative balance
- deleting a pass, ledger entry or wallet
- an externally "sent" notification
- grace other than 72 h
- a second live subscription
- over-refund of a fully refunded pass
- changing a completed deletion record
- reopening a closed wallet

These cover the brief's §15 list:
- negative balances; duplicate purchase, allowance and welcome grants
- unpaid-period grants; expired paid benefits; unauthorised Unlimited
- duplicate redemption and duplicate refund effects; cumulative over-refunds
- lost passes; unintended forfeiture
- financial record loss (refused); orphaned records
- invalid subscription and reservation states

## 11. Migration compatibility
| Check | Result |
|---|---|
| Fresh install (all 18 migrations) | ✅ (four fresh databases in 3G) |
| **E1 → Phase 3 upgrade** (real E1-era data: 88 wallets, 1,152 ledger rows, 422 cards, rewound to the exact E1 migration state; then all 7 Phase 3 migrations in one deploy) | ✅ every E1 table has identical row counts (only `_prisma_migrations` +7); no drift; 0 ledger drift |
| Latest-migration dry run (source `mawica_test_p3g2_20261202`, 41 tables, 13,122 rows) | ✅ row counts identical in every table; no drift after upgrade; **0 columns removed or changed** |
| Admin migrations (`feature/admin-deployment-r1`), both orders | ✅ 45 tables, 190 constraints each way |
| `prisma validate`, migrate diff | ✅ |

## 12. Release gate inventory (all verified server-side by tests)
| Gate | Location | State | Dependencies | Activation requirements | Rollback | Owner |
|---|---|---|---|---|---|---|
| checkout | `src/modules/billing/flags.ts` `PAYMENT_GATES.checkout` | **off** | E2 Checkout route + webhook adapter | E2 approval, sandbox tests | revert constant | owner |
| subscriptions | `PAYMENT_GATES.subscriptions` | **off** | Checkout, Portal, lifecycle adapter | E2/E3 | revert | owner |
| premiumPurchases | `PAYMENT_GATES.premiumPurchases` | **off** | Checkout, pass grants | E2/E3 | revert | owner |
| corporate | `PAYMENT_GATES.corporate` | **off** | organisations (Phase 5), P3-5 | Phase 5 | revert | owner |
| events | `PAYMENT_GATES.events` | **off** | event architecture (Phase 6) | Phase 6 | revert | owner |
| unlimited | `PAYMENT_GATES.unlimited` | **off** | fair-use terms | owner and legal decision | revert | owner |
| livePayments | `PAYMENT_GATES.livePayments` | **off** | E4 | E4 sign-off | revert | owner |
| Online account deletion | `src/modules/account/flags.ts` `ACCOUNT_GATES.selfServiceDeletion` | **off** (route returns 403) | resume job, registry infrastructure | production review | revert | owner |
| Online refund requests | `ACCOUNT_GATES.customerRefundRequests` | **off** (no route exists) | purchasing live; staff console | E3 | revert | owner |
| Financial purging | `src/modules/retention/policy.ts` `FINANCIAL_PURGE_ENABLED` | **off** (execute refused) | accountant and legal review | reviewed code change | revert | owner |
| Email notifications | `src/modules/notifications/channels.ts` `CHANNELS.EMAIL` | **disabled** (throws) | provider, consent | channel decision | n/a | owner |
| Push notifications | `CHANNELS.PUSH` | **disabled** (throws) | provider | channel decision | n/a | owner |
| Real Stripe entitlement processing | webhook handlers (`billing/webhook/handlers.ts`) | **off**: ownership check only, no grants (source-scanned) | E2 adapter | E2 approval | redeploy | owner |
| Simulated billing controls | `billing/provider-adapters.ts`, `refunds.simulatedRefundAdapter`, `applyBillingFact` | **unreachable from customers** (no route or page imports; tested) | none | n/a | n/a | owner |
| Restore lock | env `MAWICA_RESTORE_LOCK` | unset (normal) | restore runbook | set during restores | unset after reapply | Ops |

## 13. Website regression evidence
**Text-only validation, by your instruction during this phase ("do not take images").** A first headless-browser pass created screenshots; I deleted them, and none are part of this change. Everything below is HTTP and text evidence against the **production build** on the isolated fixture database `mawica_test_p3g_ui_20261202`, with one signed-in fixture account that has a free card, a published 3D cinematic premium card and a scheduled card. This is **browser and HTTP validation only, not physical-device validation**; AR and 3D rendering on real phones is not verified here.

| Area | Evidence | Result |
|---|---|---|
| Homepage, hero, Lumi | `/` 200; "Create Your Free Card", "Meet Lumi" present; headless desktop (1280 px) and mobile (390 px) loads with no page errors and no horizontal overflow | ✅ |
| Catalogue and card editor | `/create` 200; desktop and mobile loads with no page errors and no overflow | ✅ |
| Free card publishing and viewing | fixture card published via the normal service; `/c/<slug>` 200 with recipient text | ✅ |
| Premium classification and 3D experience | Lumi's Wish Cinematic published as premium (welcome gift); `/c/<slug>` 200 with content | ✅ (rendering not device-verified) |
| AR | `View in AR` is client-side and device-dependent; not verifiable without a device | ⚠ not verified (device needed); `/lab/*` pages are development-only (404 in production by design) |
| Scheduled cards, account, wallet, notifications, deletion info | signed-in `/account`, `/account/wallet`, `/account/scheduled`, `/account/notifications`, `/account/delete` all 200 with expected text; APIs `/api/wallet`, `/api/schedules`, `/api/notifications` 200 | ✅ |
| Public and auth pages | `/about`, `/privacy`, `/terms`, `/sign-in`, `/account/deleted` 200; `/api/wallet` and `/api/account/deletion` 401 signed-out; unknown card 404 | ✅ |
| Payment surface | no Stripe scripts, Checkout or Portal links on any checked page | ✅ |
| Server errors | none in the production server log | ✅ |

Two headless "missing text" results were measurement artefacts, not regressions:
- `/account` labels are styled uppercase, so the browser's visible-text reading returned them in capitals.
- Card pages keep their text behind the card intro until it is opened; the server-rendered HTML contains it.

No regressions found. No website section was changed.

## 14. Backup restoration architecture
- **Registry, independent of the database:** every confirmed deletion is recorded **before** its restriction step, and every completion before data removal. Entries hold opaque ids and the reference only, with a per-entry integrity hash; the file is append-only.
  - **Locally:** a file.
  - **In production (blocker, not built):** an Azure Blob append blob in a separate storage account, with:
    - a WORM time-based immutability policy
    - private endpoint
    - app managed identity with write-only access; the restore job with read access
    - separate redundancy
    - monitoring on write failures (deletions escalate if the registry is unavailable)
- **Restore lock:** while `MAWICA_RESTORE_LOCK=1`, every session read returns signed-out, sign-in is refused (session-create hook), and the worker claims and does nothing. An environment setting cannot be undone by a restored snapshot.
- **Replay (`reapplyDeletionsFromRegistry`):**
  - closes the wallet, revokes sessions, cancels schedules and removes personal data
  - recreates the deletion marker
  - returns the subscriptions to reconcile with the provider before billing resumes
  - **fails safe**: an unreadable or tampered registry throws and changes nothing
- **Validated:** scenario J (snapshot simulated by a registry-only deletion; lock, fail-safe, replay, idempotency).
- **Operational procedure:** runbook §13.

## 15. Operational readiness
See `MAWICA-BILLING-OPERATIONAL-RUNBOOK.md`: roles, jobs, retry limits, escalation thresholds and recovery procedures for every case in brief §19, and the capabilities that still need approval.

## 16. Outstanding legal and accounting reviews
1. **P3-7 retention periods:** the 7-year proposal vs the ATO's 5-year baseline and any longer obligations; categories; anchors.
2. Terms of Use and refund policy wording (voluntary 14-day policy, statutory rights, deletion consequences).
3. Retention of the contact email for open matters (2-year hard cap) and pseudonymised financial identity: privacy policy wording.
4. Unlimited fair-use terms (before Unlimited purchasing).

## 17. Production launch blockers
1. **Independent deletion registry infrastructure** (Azure WORM storage, identities, monitoring) and the restore runbook drill.
2. **Scheduled jobs:** lifecycle sweep, deletion resume, reconciliation, retention dry runs.
3. **Staff console** (admin branch merge plus integration review) for refund approval, legal holds, resolutions and audited contact reads.
4. **Backup policy** (30-day target) and restore procedure.
5. **Legal and accounting review** (§16).
6. **E2 → E3 → E4** gates: real adapters (Checkout, webhook-to-fact, refunds, cancellation), sandbox test plan, monitoring.
7. **Controlled dependency refresh** (§6): not a security blocker, but recommended before launch.
8. **Security headers** (§5 S-1/S-2): Content-Security-Policy and a production HSTS policy.

## 18. Proposed Phase 3G commit message
```
feat(billing): complete entitlement integration and security validation
```
(Configured Mawica identity; no co-author line.)

## 19. Consolidated Phase 3 pull request summary (for when approved)
**Title:** Stripe Phase 3: wallet, membership and entitlement architecture (3A–3G)

**Summary:** builds the complete, provider-independent entitlement system behind disabled purchasing gates. No Stripe API is called, no purchasing is enabled, and E1 remains the only active gate.
- **3A** purchased premium passes (lifecycle, earmarks, refund hold/release)
- **3B** membership allowances and the central entitlement resolver (Free, Plus, Corporate, Unlimited)
- **3C** subscription lifecycle from verified facts, fixed 72-hour grace, suspension and recovery
- **3D** subscription switching and renewal-outcome protection (Free benefits while a renewal is unverified)
- **3E** scheduled-delivery protection (pause, resume, overdue confirmation, Unlimited revalidation, in-app notices)
- **3F** refunds (voluntary and statutory), account deletion (durable, informed forfeiture, financial records kept) and retention architecture
- **3G** cross-phase integration, independent security review with fixes, reconciliation proven by injection, independent deletion registry and restore lock, E2 plan and runbook

**Migrations:** 7 additive Phase 3 migrations, verified by fresh installs, an E1 → Phase 3 upgrade with real data, per-migration dry runs and the admin migrations in both orders.

**Tests:** 844 tests; three consecutive clean runs on one isolated database.

**Not included:** real Stripe adapters (E2), customer purchasing (E3), live mode (E4), production infrastructure (registry, jobs, backups), legal review.

## 20. GO / NO-GO
- **E2 (sandbox payment integration): GO**, once you approve Phase 3G and the E2 prerequisites are met (plan §14: restricted keys created by you, deletion-cancellation mode decision, staff refund-approval surface).
- **E3 / E4 / production activation: NO-GO** until the §17 blockers and the §16 reviews are resolved.
