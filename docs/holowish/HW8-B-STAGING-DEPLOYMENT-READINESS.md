# HW8-B: HoloWish staging deployment readiness (plan for approval)

**Recommendation: do not deploy yet.** HW8-A sandbox validation has **not** passed, so I am not recommending deployment. The plan below is ready for your approval. It becomes a GO for staging once:
1. the HW8-A real-sandbox journey passes;
2. the new CI job passes on GitHub (that needs approval to push the branch);
3. you approve the Azure resources in §5.

Nothing was deployed. No Azure resource was created or changed, nothing was pushed, and no shared database was migrated. Live payments and production HoloWish stay off in code.

## 1. HW8-A status (prerequisite)

| Item | State |
|---|---|
| Real Stripe sandbox preflight (Key C, permissions incl. Disputes, webhook secret, account …dpf9, isolated DB) | **Passed** (22 Dec 2026, exit 0) |
| Journey steps 1–4 (free user refused for HoloWish; existing AUD 2.99 checkout created on the existing sandbox price `price_1Ui8sJ…`) | **Passed** |
| Test-card payment, webhook, upload, publish, recipient, one pass consumed, edge cases, Stripe reconciliation | **Not run.** The payment was not made: Stripe's card fields are in frames that my text-only tools can't reach, so it needs the owner's entry |
| Window state | **Paused:** the gate patch was reverted (committed gates all `false`); the listener, dev server and worker were stopped. The isolated DB `mawica_hw8a_sandbox_20261222` and the secrets file are kept, so the window can reopen in minutes. The one PENDING sandbox order will expire at Stripe; the existing sweep closes it locally |

## 2. Staging revision vs the HoloWish branch

| | Revision |
|---|---|
| Staging (and production) | `1f60d2c`, deployed 16 Dec 2026 (`deploy-staging` run 49914049586; `deploy-production` the same SHA). Source: GitHub deploy history. Azure itself could not be read: the local Azure CLI is signed in to a different subscription without Mawica access, and I did not switch accounts. |
| HoloWish on staging | Absent. `POST https://staging.mawica.com/api/holowish/uploads` → 404; `/api/health` ok |
| `origin/main` | `a64efe1` |
| HoloWish branch `feat/holowish-hw8-release` | `a64efe1` plus all HoloWish commits (HW4-B2 … HW8-B) |

**Main is 11 commits ahead of staging** (not counting merges). They include PG2D dispute lifecycle and entitlement recovery (`125a462`), with migration `20261216090000_pg2d_dispute_lifecycle`, plus security-scanner and image-minimisation changes. Deploying the HoloWish branch would ship all of that too.

**Recommendation:** first deploy `main` itself to staging and observe it through its own release gate. Deploy HoloWish only on top of a staging that already runs `a64efe1`. Then any problem points to one change set.

## 3. Feature flags, publishing restriction and migrations

### 3.1 Flags (after HW8-B)

| Gate | Local | Staging | Production |
|---|---|---|---|
| Uploads | `MAWICA_HOLOWISH_UPLOADS=on` | same, **and the user must be a tester** | refused in code |
| Processing (worker) | `MAWICA_HOLOWISH_PROCESSING=on` | same | refused in code |
| Publishing | `=on` and a localhost site URL | `=on`, site URL exactly `https://staging.mawica.com`, a valid `MAWICA_HOLOWISH_STAGING_TESTERS` list, **and the user must be a tester** | refused in code |
| Offer in `/create` | uploads and publishing open | the same **per request, testers only** | never |
| Playback of published cards | on unless `MAWICA_HOLOWISH_PLAYBACK=off` | same: recipients need no account | same (no HoloWish card can exist) |
| Owner status and cancel | always open | always open | always open |
| Storage | filesystem | **Azure Blob by managed identity only** (`MAWICA_HOLOWISH_STORAGE_ACCOUNT`); otherwise no store, fails closed | none |

### 3.2 Tester-only access (implemented, local commit)

- **New allowlist:** `MAWICA_HOLOWISH_STAGING_TESTERS`, comma-separated emails, case-insensitive. Missing, empty or malformed means everyone is refused.
- **Who counts as a tester:** only email-verified users on the list (`holowishTesterAllowed`).
- **Non-testers see no HoloWish:**
  - no offer in `/create`;
  - upload initiate, chunk and complete answer 404, the same as a closed feature;
  - HoloWish publish answers exactly like a gated card (400 `GATED`).
- **Unchanged for non-testers:** ordinary cards, and their own media status and cancellation.
- **Buying passes:** testers who need to buy a pass must also be on the existing staging purchase allowlist (`MAWICA_STAGING_PURCHASE_ALLOWLIST`, C-1). Purchase control stays separate and unchanged.
- **Code:** `src/modules/holowish/flags.ts`, `http.ts` (an opt-in `tester` check only on the 3 upload routes), `src/app/api/cards/route.ts`, `src/app/(site)/create/page.tsx`.
- **Tests:** `tests/holowish-hw8b-staging-testers.test.ts`, 6 tests:
  - the pure gate matrix, including production refusal for every non-staging value;
  - tester vs non-tester on the upload and publish routes;
  - an unverified address is refused;
  - ordinary cards still publish;
  - owner status stays open.

### 3.3 Entitlement (HW7 rules, unchanged)

On staging a tester still needs a **paid** Premium entitlement: the AUD 2.99 pass or a paid membership credit. The free welcome credit is refused there too: a test shows a tester receives 402 `ENTITLEMENT_REQUIRED` and keeps welcome credit 1. The price label still comes from the billing catalogue (HW8-A).

### 3.4 Migrations (3, not yet on staging)

| Migration | What it does | Risk |
|---|---|---|
| `20261221090000_holowish_media` | `MediaKind` gains `HOLO_VIDEO`; nullable HoloWish columns on `CardMedia`; new tables `HoloUploadChunk`, `HoloProcessingJob`, `HoloMediaTombstone`; indexes; photo CHECKs **replaced by equivalent IMAGE-scoped ones**; `card_media_guard` trigger | Adding a CHECK scans `CardMedia` under a brief lock (small table today). An enum value cannot be removed |
| `20261222090000_holowish_worker` | Job fencing column (default 0), stage CHECK, job guard trigger, guard update | New tables only, plus a trigger replacement |
| `20261223090000_holowish_render` | `card_media_ready_guard` trigger on `CardMedia` updates | Applies to every `CardMedia` update; photos pass through unchanged (covered by the full suite) |

All three are **expand-only**: no column or table is dropped and no existing data is rewritten. So the previous web revision keeps working against the migrated schema. The previous app code only writes IMAGE rows, which satisfy the new checks. That is what makes app rollback safe without a down-migration.

**Before staging:** run a dry-run copy of the migration against a restored staging backup. It needs owner approval, like every staging DB action.

## 4. Linux amd64 validation

- **Done:** CI job `holowish-worker` added to `.github/workflows/ci.yml`. It runs natively on GitHub's Linux x64 runner. It:
  - builds `Dockerfile.holowish-worker` for linux/amd64 and asserts the image architecture;
  - runs the media self-test (FFmpeg, sandbox limits, the pinned checksum-verified model) with no network, a read-only root and a bounded /tmp;
  - builds the web runner image and asserts it contains no FFmpeg, ffprobe or model weights.
- **Not run.** It needs the branch pushed or a PR opened (your approval). Large cross-platform builds on this Mac are excluded without approval.
- **Still needed:** `deploy-staging.yml` doesn't build or push a worker image. The proposed change is in §6.2 step 3, and it isn't written yet, because deploy workflows are release controls and need review.

## 5. Azure (prepared, not created)

| Piece | File | State |
|---|---|---|
| Private storage: `holo-quarantine`, `holo-processing`, `holo-published` (all `publicAccess: None`); shared-key access off, so Entra ID managed identities only; public blob access off; HTTPS only, TLS 1.2; 7-day soft delete; lifecycle policy. The account's network endpoint is reachable (`publicNetworkAccess: Enabled`) but accepts only Entra-authorised requests. A private endpoint is a possible hardening step before production | `infra/holowish/worker.json` (HW4-B3) | Prepared |
| Worker, maintenance and reconcile Container Apps Jobs (schedule-triggered, created **Manual** by default), own environment on an NSG-locked subnet, user-assigned identities with least-privilege data roles, AcrPull, Key Vault DB secret | `infra/holowish/worker.json` | Prepared |
| Web app read and write on storage via its existing managed identity (`webPrincipalId`) | `infra/holowish/worker.json` | Prepared |
| Alerts: processing gave up (exhausted or lost), rejection spike, job stderr errors → owner email; monthly HoloWish budget (AUD 30, tag `component=holowish`) | `infra/holowish/monitoring.json` (**new, HW8-B**) | Prepared; JSON only. Not checked with what-if, because I have no Mawica Azure access |
| Web app settings | §6.1 | Not applied |

- **Cost:** about AUD 5–12 per month at 100 cards (B1 §9). A staging trial with a few testers should cost well under AUD 5 a month.
- **Storage:** no keys or SAS anywhere. Media is served by the same-origin proxy (CSP unchanged).

## 6. Deployment plan (each step needs your approval; nothing has been done)

### 6.1 Staging web settings to add

| Setting | Value |
|---|---|
| `MAWICA_HOLOWISH_UPLOADS` | `on` |
| `MAWICA_HOLOWISH_PUBLISHING` | `on` |
| `MAWICA_HOLOWISH_STAGING_TESTERS` | tester emails (owner supplies) |
| `MAWICA_HOLOWISH_STORAGE_ACCOUNT` | the account name output by `worker.json` |
| `MAWICA_HOLOWISH_PROCESSING` | `on` (worker jobs; the web app uses it only for queue notifications) |

Unchanged: `MAWICA_DEPLOY_ENV=staging`, every payment and purchase variable, and the kill switch.

### 6.2 Steps

0. Re-check protected deployment windows. On 22 Dec none was set and nothing was running; re-check immediately before.
1. Finish HW8-A: reopen the sandbox window, you make the test-card payment, I run the remaining steps and edge cases. Update the HW8-A report.
2. Push the branch and open a PR (approval needed). CI must pass: checks, containers, security, and the new `holowish-worker` job.
3. Separately: deploy `main` (`a64efe1`) to staging under its own gate, and observe it.
4. Add the worker image to `deploy-staging.yml` (build, push by digest, then `az containerapp job update`), as a reviewed change.
5. Owner approval of Azure: `az deployment group what-if` for `worker.json` and `monitoring.json`, signed in to the Mawica subscription, then deploy them. Jobs start **Manual**.
6. Dry-run the migrations on a restored staging backup copy.
7. Deploy the HoloWish branch to staging: build, then the migrate job, then the new web revision (the previous revision stays available), with the §6.1 settings and HoloWish gates off at first.
8. Smoke test with gates off: existing cards, wallet, payments and memberships unchanged; HoloWish 404 for everyone.
9. Open for testers: set the §6.1 values; enable the worker schedule.
10. Tester checks:
    - a non-tester sees no HoloWish;
    - a tester's welcome credit is refused;
    - the staging-sandbox pass purchase works;
    - upload → processing → publish → recipient link works on a phone;
    - exactly one pass is consumed and welcome stays 1;
    - alerts are quiet.
11. Observe for 48 hours (existing monitoring plan), then decide on production separately.

## 7. Rollback plan

| Problem | Action | Effect |
|---|---|---|
| HoloWish misbehaves | Set `MAWICA_HOLOWISH_UPLOADS` and `PUBLISHING` to `off` (or clear the tester list), and disable the worker job schedule | HoloWish disappears for everyone; already-published cards keep playing |
| Published HoloWish media must stop | `MAWICA_HOLOWISH_PLAYBACK=off`, or the existing `removeCard` CLI per card | Recipients get the normal unavailable page |
| Web revision bad | Reactivate the previous Container Apps revision (kept by the deploy workflow) | Safe: the migrations are expand-only (§3.4) |
| Migration failure | The migrate job stops the deploy before the web revision changes. Restore from the pre-deploy backup only with owner approval | Staging remains on the old revision |
| Azure resources | Remove the `component=holowish` resources (storage, jobs, alerts) after an export, with owner approval | No effect on cards, payments or memberships, which use none of them |

Payments, memberships and existing cards don't depend on HoloWish's tables, storage or flags. Turning HoloWish off never touches them.

## 8. Test results (HW8-B, actual)

| Check | Result |
|---|---|
| `tests/holowish-hw8b-staging-testers.test.ts` | 6 passed |
| Full suite, first run | 115 files: **1 failed**, 2,320 passed, 1 skipped. The failure was real: `video-cards-assets` requires every CI checkout to restore Git LFS content, and the new job's web-image build would indeed have failed without it. Fixed by adding the same cached LFS restore as the other jobs |
| After the fix: all 3 test files that read `ci.yml` (`video-cards-assets`, `pg2d-security-scanning`, `holowish-worker-unit`) | 155 passed. No other file changed after the full run |
| Existing gate suites (`holowish-gates-storage`, `holowish-publish`) | Passed. The only edit is the gate label (`local-test-only` → `local-and-staging-testers`), an intended change. Every existing "closed on staging without testers / production" assertion is unchanged and still passes |
| `tsc --noEmit` | exit 0 |
| ESLint | 0 errors, 3 pre-existing warnings |
| `next build` | exit 0 |
| CI `holowish-worker` job (amd64) | **Not run** (needs push approval) |
| Azure what-if | **Not run** (no Mawica Azure access in this session; needs owner approval) |

## 9. Approvals requested

1. Reopen the HW8-A sandbox window for your test-card payment, and complete HW8-A.
2. Push `feat/holowish-hw8-release` and open a PR, so CI (including the amd64 worker job) runs.
3. Deploy `main` to staging first, under its own gate.
4. Azure what-if and deployment of `infra/holowish/worker.json` and `monitoring.json` in the Mawica subscription.
5. The `deploy-staging.yml` worker-image change, and the staging settings in §6.1 with the tester emails.
