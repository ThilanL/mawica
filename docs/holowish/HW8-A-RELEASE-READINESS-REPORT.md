# HW8-A: HoloWish release readiness (report)

**Update 22 Dec 2026 (afternoon):** the real Stripe sandbox journey passed (§2.4). The staging decision now rests on the remaining §6 blockers, tracked in HW8-B and HW8-C.

**Recommendation for staging (original, morning): NO-GO for now.** It becomes a CONDITIONAL GO once the real Stripe sandbox run passes and the blockers in §6 marked "before staging" are closed.

The real Stripe sandbox purchase journey was **not run**. The existing safety preflight stopped it: the configured key is not the approved runtime key, and the webhook secret does not match. As the brief requires, I stopped rather than bypass the gate. Everything that does not need the sandbox is done and tested.

No live payment was made, no Stripe object or setting was created or changed, and no gate was flipped. No push, deployment, Azure resource or shared-database migration either.

## 1. Baseline

| Item | Result |
|---|---|
| Approved base | `68efea0` (HW7) |
| Branch | `feat/holowish-hw8-release` (cumulative) |
| `origin/main` | `a64efe1` (PR #63, PG2D dispute security), fetched as ThilanL |
| Integration | `origin/main` is an ancestor of this branch (0 commits on main that this branch lacks): **no merge conflict** today |
| Branch vs main | 115 files, +15,445 / −71. Includes 3 new migrations (`20261221090000_holowish_media`, `20261222090000_holowish_worker`, `20261223090000_holowish_render`), `Dockerfile.holowish-worker` and `infra/holowish/worker.json` |
| Main checkout and payment-gateway work | Untouched |

## 2. Stripe sandbox verification

### 2.1 Preflight (read-only; nothing created)

| Check | Result |
|---|---|
| Stripe CLI login | `acct_…dpf9`, "Mawica sandbox", AU/AUD: **authoritative sandbox, test mode** |
| Runtime key in `.env.local` (main checkout; the worktree has none) | Restricted **test** key (`rk_test_`), accepted by the app validator, same account (shared-Event check passed) |
| Key matrix (`scripts/stripe-key-preflight.mts --runtime`) | **STOP.** Products, Prices and Events are allowed, but Customers, Checkout Sessions, Payment Intents, Charges, Refunds, Disputes, Subscriptions, Invoices, Portal and Test Clocks are **denied**. This is the old read-only E1 key, **not Key C**. Checkout cannot be created with it. |
| Webhook signing secret vs `stripe listen` | **MISMATCH** (compared by SHA-256; neither printed) |
| Code purchase gates | `PAYMENT_GATES.checkout` and `premiumPurchases` are `false` in committed code. A local purchase needs the owner-approved temporary `MAWICA-SANDBOX-GATE-FLIP.patch` (untracked; never committed). |
| Database isolation | Not yet created. The plan is a dedicated local DB (`mawica_hw8a_sandbox_<date>`) on the local 5433 cluster, separate from the suite DB `mawica_test_holowish_b2`. No shared or staging database. |
| Tooling note | The Homebrew Stripe CLI shim runs on the broken system Node 26; it works with Node 22 (`. tmp/b4.env`). |

**Why I stopped:** three existing safety gates block the run:
1. the runtime key;
2. the webhook secret;
3. the committed purchase gates.

Your standing rules are that you enter keys yourself, that the gate flip and payment window need your explicit approval, and that you make the browser payments. None of these can be bypassed without breaking those rules.

### 2.2 What is needed to run it (owner actions)

1. Put **Key C** (runtime restricted key, approved matrix) in the main checkout `.env.local`, or in a git-ignored env file for this worktree, entered by you.
2. Start `stripe listen --forward-to localhost:3020/api/stripe/webhook`, and put its signing secret in the same env file.
3. Approve applying `MAWICA-SANDBOX-GATE-FLIP.patch` to this worktree for the window only. It is reverted afterwards and never committed.
4. Approve creating the isolated local sandbox DB, migrating it, and running the dev server and worker against it.
5. Make the test-card payment in the Stripe-hosted page yourself (or authorise me to use Stripe's published test card in sandbox).

Then I re-run the preflight (exit 0 required) and run the 11 steps and edge cases below against the real sandbox. Evidence will be text only.

### 2.3 Automated verification of the same server path (fake Stripe; executed)

`tests/holowish-hw8a-purchase-journey.test.ts` drives the real code with a fake Stripe gateway. That is:
- the existing checkout service, opened only through its test seam, with committed gates closed;
- the real **signed** webhook route and verified fulfilment;
- the real HoloWish upload service with its entitlement check;
- the fenced worker transactions, using synthetic renditions;
- the real `/api/cards` route;
- the real recipient media route.

**This is not the sandbox run**, and it is not reported as one.

| # | Journey step | Result (6/6 tests passed) |
|---|---|---|
| 1–3 | Free user with an unused welcome credit selects HoloWish | Wallet: welcome 1, passes 0, `holowishEligible: false`. Upload refused 402 `ENTITLEMENT_REQUIRED` with the message |
| 4 | Existing AUD 2.99 checkout (`purpose: general`) | One PENDING `PREMIUM_PASS` order (299 aud, livemode false) and a hosted Checkout URL. No pass before payment |
| 5 | Payment confirmation and webhook | Signed `checkout.session.completed` → outcome PAID; order PAID; pass granted |
| 6 | Return to the draft | Eligible; passes 1; welcome 1 |
| 7 | Upload and process | Real upload accepted; media driven to READY |
| 8 | Preview and publish | Media hidden from anonymous users before publication; publish 201 with the share URL |
| 9 | Recipient link | Published card resolves; the flat rendition is served to an anonymous recipient with the exact bytes (SHA-256 matches) |
| 10 | One pass consumed | Pass REDEEMED; passes 0; exactly one order |
| 11 | Welcome credit kept | Welcome 1; card allowance unchanged |
| — | Cancelled payment | Expired session → order EXPIRED; no pass; still ineligible |
| — | Duplicate webhooks | Same event twice plus 6 concurrent events → exactly 1 pass; a second HoloWish is refused (402) |
| — | Failed publication | Invalid card (400) and someone else's media (409) reserve nothing; the pass still publishes afterwards |
| — | Refund | Refunded pass: upload refused, publish refused (402); welcome never substitutes |
| — | Checkout recovery | The same attempt resumes the same session (1 order); a paid order whose webhook was lost is fulfilled by the existing sweep; the same attempt after payment is refused with `ALREADY_PAID` (no double charge); a late webhook adds nothing |

Ledger and pass reconciliation report no drift for every account in this file.

### 2.4 Real sandbox window (22 Dec 2026): passed (journey), two edge cases covered by the fake-Stripe suite only

Window 1 (morning) ran the preflight and steps 1–4, then paused before payment. Window 2 (afternoon) reran the full preflight and
isolation checks, reapplied the premium-only gate patch and completed the journey with the owner's test-card payment.

| Step | Result |
|---|---|
| Isolation | Dedicated DB `mawica_hw8a_sandbox_20261222` (127.0.0.1:5433, owner `mawica_app`, migrated); secrets in git-ignored `tmp/hw8a/sandbox-secrets.env` (0600); media under `tmp/hw8a/storage`; mail outbox `tmp/hw8a/outbox.jsonl`; no `.env.local` in the worktree |
| Preflight | Window 1: first run STOP (Key C lacked Disputes read), second run exit 0. Window 2: rerun, **exit 0** (CLI and Key C on `acct_…dpf9`, full approved read matrix, shared-event check, webhook secret match; 0 secret-like lines in the log) |
| Gate patch | Premium only (`checkout`, `premiumPurchases`); `subscriptions` and `livePayments` false. Worktree only, never committed |
| 1–3 free user, HoloWish, welcome refused | **Passed:** `hw8a-buyer@example.test`, welcome 1, passes 0, `holowishEligible: false`; creator refusal and pass button; upload API 402 `ENTITLEMENT_REQUIRED` |
| 4 buy the AUD 2.99 pass | **Passed:** the morning session (`cs_test_a0RjgfB2`) expired unpaid; the retry created a new session `cs_test_a0E47Qw6` on the existing price `price_1Ui8sJ…`, 299 AUD, test mode, page labelled Sandbox |
| 5 payment and webhook | **Passed:** owner paid with Stripe test card 4242…; `checkout.session.completed` delivered 14:05:43, app 200; order PAID; exactly one pass granted (`premium pass purchase 1/1`) |
| 6–7 draft, upload, processing | **Passed:** worker outcomes `normalised` (attempt 1) then `rendered` (attempt 2, the normal next stage), no failures |
| 8 preview and publish | **Passed:** card `6h957vtvtztf` PUBLISHED, template `holowish-premium`, tier PREMIUM; reservation premium, COMMITTED |
| 9 recipient link | **Passed:** page 200; video plays (`readyState 4`, 6.6 s) from `/api/holowish/media/<id>/holo.mp4`; anonymous range request 206, `Cache-Control: private, no-store`, `nosniff`, CORP same-origin; no Blob or SAS URL. QR PNG decodes to `http://localhost:3020/c/6h957vtvtztf` (site URL + slug; on staging it is `https://staging.mawica.com/c/<slug>`) |
| 10 exactly one pass consumed | **Passed:** 1 pass, REDEEMED; PURCHASE grant 1 → 0 |
| 11 welcome credit remains | **Passed:** WELCOME grant 1/1; free-plan TOTAL 10/10 untouched |
| Duplicate webhook | **Passed (real):** Stripe resend of `evt_1UpJOU…` delivered again, app 200; still 1 pass, order PAID, ledger rows unchanged (5) |
| Cancelled payment | **Passed (real):** (a) the real `checkout.session.expired` for the morning session (missed while the listener was down) replayed → order EXPIRED, no pass; (b) a new checkout started as the buyer and expired via Stripe → event 200, order EXPIRED, no pass; afterwards the upload API still answers 402 `ENTITLEMENT_REQUIRED` |
| Checkout recovery | **Passed (real):** after the expired session the buyer bought again: one new session, one pass, no double charge |
| Failed publication | **Not run in the real sandbox.** Needs a second purchased, unused pass (a second test payment). Covered by the executed fake-Stripe test in §2.3 |
| Refund | **Not run in the real sandbox.** The existing staff refund tool `scripts/sandbox-refund.mts` is pinned by `scripts/sandbox-db.mts` to the E2B sandbox DB `mawica_e2b5_sandbox_20261202`; changing that guard needs owner approval, so it was not bypassed. Covered by the executed fake-Stripe test in §2.3 and the E2B refund runs |
| Reconciliation | **No discrepancies:** `billing-reconcile --local` problems `{}`; `billing-job finance-report` checked 1, findings `{}`; per-session comparison: 3 orders = 3 Stripe sessions (1 complete/paid 299 aud, 2 expired/unpaid), all test mode |
| Close-out | Gate patch reverted (all four gates `false`, `git diff` clean); listener, dev server and worker stopped; port 3020 free. DB and secrets file kept (never dropped) |

**HW8-A: the 11-step journey passed in the real Stripe sandbox**, together with duplicate webhooks, cancelled payments and checkout
recovery. Failed publication and refunds are verified only by the executed fake-Stripe suite on the same server path.

Observation: an expiry event sent while no listener is running leaves the order PENDING until the event is replayed or the reconcile
sweep runs. In staging and production Stripe retries webhook deliveries to the registered endpoint, so this is a local-only gap.

## 3. Pricing consistency

- `src/modules/holowish/copy.ts` now derives `HOLOWISH_PASS_PRICE_LABEL` from the **existing billing catalogue** (`premium_card.amountCents`). It uses the site's existing single price format ("AUD 2.99", the same as `PASS_PRICE_LABEL` and the membership offer).
- The HoloWish message now reads:

  > HoloWish is a special Premium experience. Use an eligible Premium membership credit or unlock this card with an AUD 2.99 Premium pass.

- There is no separate HoloWish price.
- A new test pins it: label = catalogue = `PASS_PRICE_LABEL`, and no hardcoded `$x.xx` remains.
- I used the site's established "AUD 2.99" style rather than "AUD $2.99", because the existing P2E tests enforce one format everywhere. Switching every label to "AUD $2.99" would be a site-wide copy change for you to decide.

## 4. Consolidated release checklist

Legend: ✅ done · ⏳ needs owner action or approval · ❌ not started.

| Area | Item | Status | Before staging? |
|---|---|---|---|
| **Physical devices** (HW6 does not exist; these items come from HW4-B6 and HW5) | Android Chrome: stacked H.264 decode and the B6 card experience | ❌ | Yes (at least one device) |
| | Android WebXR AR placement | ❌ | No (staging is the natural test bed) |
| | iPhone Safari: B6 card, decode fallback, Quick Look dock preview | ❌ (needs HTTPS: staging or an approved local certificate) | No |
| | Owner decision on shipping the iPhone dock-only preview; pearl finish review | ⏳ | No |
| | Genuine iPhone HDR footage through the pipeline | ❌ | No |
| **Containers and CI** | `Dockerfile.holowish-worker` native **linux/amd64** build and test | ❌ CI has no HoloWish job (`ci.yml`, `security.yml` do not reference it); the Mac cannot build amd64 reliably (disk, emulation) | **Yes** |
| | Web image with the HoloWish changes on the CI amd64 runner | ⏳ (covered by the existing pipeline once merged) | Yes |
| | Real-model integration test in CI (FFmpeg + model weights, licence-verified) | ❌ | Yes |
| | Image and secret scans (existing security workflow) on this branch | ⏳ (runs on PR) | Yes |
| **Stripe sandbox** | Preflight exit 0 (Key C, webhook secret) | ⏳ owner | **Yes** |
| | Real sandbox HoloWish journey and edge cases (§2) | ⏳ owner window | **Yes** |
| | Automated fake-Stripe journey | ✅ 6/6 | — |
| | Pricing from the catalogue | ✅ | — |
| **Azure** | Storage account(s) and private containers (quarantine, processing, published), managed identity, no keys or public URLs | ❌ (designed in B1/B2; `infra/holowish/worker.json` template only) | **Yes** |
| | Container Apps Job for the worker (queue-triggered), network isolation, egress lock | ❌ | **Yes** |
| | Staging performance benchmark (per-clip CPU time, cost) | ❌ | Yes (during staging trial) |
| | Budget alert and the daily processing cap set for HoloWish | ⏳ (app cap exists: global 300/day; Azure budget alert not yet extended) | Yes |
| **Moderation, consent, privacy** | Consent wording is `holowish-consent-2026-12-draft-1`: legal review and final version | ⏳ | **Yes** |
| | Privacy policy and terms: personal video, AI processing, group footage, retention, AR | ⏳ legal review | **Yes** |
| | Reporting and takedown: existing report flow and CLI `removeCard` cover HoloWish; bytes stop being served immediately | ✅ (tested) | — |
| | Automated frame moderation (optional, about AUD 0.035/clip) | ⏳ owner decision | No |
| | Retention of unattached and published media: policy still marked PROPOSED; cleanup can't run in production (B12) | ⏳ | Yes (staging: test data only) |
| | Account deletion removes HoloWish media and blobs | ✅ (tested in HW4) | — |
| **Monitoring, quotas, costs** | Upload quotas: 2 pending per user, 4/hour, 10/day per user, 20/day per IP, 300/day global; entitlement check before processing (HW7) | ✅ | — |
| | Worker metrics, alerts (failed jobs, queue age, rejection rate), Log Analytics queries | ❌ | Yes |
| | Cost model: about AUD 5–12/month at 100 cards; 40–100 at 1,000 (B1 §9), unverified until the benchmark | ⏳ | No |
| **Staging and rollback** | Three new migrations are additive (new columns, constraints and tables on `CardMedia` and jobs); rollback = disable the HoloWish gates (code paths go dark; existing cards keep their media) | ⏳ written plan needed | **Yes** |
| | Staging gates: uploads and processing can already be opened in staging by env (`MAWICA_HOLOWISH_UPLOADS/PROCESSING=on`; never in production). **Publishing is local-only in code** (`holowishPublishingOpen` requires the local environment and a localhost site URL), so a staging trial needs a reviewed code change adding a staging opt-in (production stays refused) | ❌ | **Yes** |
| | Worker image deploy path in `deploy-staging.yml` | ❌ | **Yes** |
| **Payment gates and windows** | Committed payment gates all `false`; live payments off; the sandbox gate flip stays a patch | ✅ | — |
| | Protected deployment windows (checked 22 Dec 2026, as ThilanL) | ✅ None set (`STAGING_OBSERVATION_WINDOW` / `PRODUCTION_OBSERVATION_WINDOW` not defined); no workflow in progress; last deploys 16 Dec (staging and production) | Re-check before any deploy request |

## 5. Actual test results

| Check | Result |
|---|---|
| HW8-A journey `tests/holowish-hw8a-purchase-journey.test.ts` | 6 passed |
| Price-consistency test (`tests/holowish-creator-ui.test.tsx`) | passed (8/8 in file) |
| Full suite (`vitest run`) | **114 files, 2,315 passed, 1 skipped, 0 failed** (317 s) |
| `tsc --noEmit` | exit 0 |
| ESLint (`src`, `tests`) | 0 errors, 3 pre-existing warnings (unrelated files) |
| `next build` | exit 0 |
| Real Stripe sandbox | **Not run** (§2.1) |
| Physical devices | **Not run** |

All existing wallet, billing, refund, reconciliation, card, media, HoloWish and security suites are included in the full run. No existing assertion was changed in HW8-A; the only test edit is the new price-consistency test.

## 6. Outstanding blockers

**Before staging:**
1. Real sandbox journey (needs Key C, the webhook secret, the gate-flip approval and the payment window).
2. A CI linux/amd64 build and test job for `Dockerfile.holowish-worker`, plus a real-model CI test.
3. Azure storage, worker job, identities and monitoring for staging (no resources exist; creation needs approval).
4. A staging opt-in for HoloWish **publishing** (code change; uploads and processing already accept staging env flags), and a worker deploy step.
5. Legal review of the consent wording, privacy and terms.
6. A written staging rollback plan and a migration review for the 3 HoloWish migrations.
7. At least one physical Android decode pass.

**Before production** (not needed for staging): iPhone and AR device passes, the cost benchmark, retention enablement (B12), the moderation decision, and every existing payment release gate (G-3..G-6, N-10).

## 7. Recommendation

**NO-GO for staging today.** The application code is in good shape: entitlement, purchase sequence and recovery are verified against the real server paths. But the sandbox run, the CI amd64 worker validation, the Azure infrastructure and the legal review are all still open.

**Next step:** approve the sandbox window (§2.2). If it passes, and HW8-B covers CI amd64, the staging opt-in and the rollback plan, the recommendation becomes **CONDITIONAL GO** for staging. The remaining conditions would be Azure provisioning approval and the legal review.
