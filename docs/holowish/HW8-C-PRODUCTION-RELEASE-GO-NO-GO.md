# HW8-C: HoloWish production release preparation and GO/NO-GO report

Branch `feat/holowish-hw8-release`, local only (not pushed). Prepared 22 Dec 2026. Nothing was deployed, pushed or created in Azure.
Live Stripe payments and production HoloWish are off in code.

## Decision

| Target | Decision | Why |
|---|---|---|
| **Staging (authorised testers)** | **CONDITIONAL GO.** Ready to deploy once you approve the steps in §9 | Code, the sandbox purchase, the regression suite and security checks pass. CI amd64 validation, Azure what-if and the deployment itself are still waiting for approval |
| **Production** | **NO-GO** | Five open production blockers (§8.2). The decisive one: production has no live payments, so nobody there can buy the AUD 2.99 pass or hold a paid membership credit. Activation therefore depends on the separate payment gateway release |

## 1. Sandbox window closed and reconciled

The HW8-A Stripe sandbox window is closed:
- **Gates:** the temporary gate patch is reverted. `checkout`, `premiumPurchases`, `subscriptions` and `livePayments` are all `false`, and `git diff` is clean.
- **Services:** the webhook listener, dev server and worker are stopped, and port 3020 is free.
- **Kept:** the sandbox database and secrets file (never dropped).

Full results are in HW8-A §2.4. The 11-step journey passed in the real sandbox, together with duplicate webhooks, cancelled payments and checkout recovery. Those tests were **not repeated** here.

**Not run in the real sandbox; covered only by the executed fake-Stripe suite on the same server path:**
- **Failed publication.** It needs a second purchased, unused pass.
- **Refund.** The existing staff refund tool is pinned to the E2B sandbox database, and that guard was not bypassed.

**Reconciliation: no discrepancies.**

| Check | Result |
|---|---|
| `billing-reconcile --local` (integrity checks) | problems `{}` |
| `billing-job finance-report` (Stripe vs Mawica payments, read-only) | checked 1, findings `{}`, SUCCEEDED |
| Orders vs Stripe sessions, one by one | 3 = 3. Paid ↔ complete/paid at 299 aud; 2 expired ↔ expired/unpaid; all test mode |
| Passes and wallet | 1 pass, used by the 1 published card. The purchased grant went 1 → 0; the welcome grant is 1/1; the free-plan allowance is 10/10 |

## 2. Integration with `origin/main`

- `git fetch` shows `origin/main` = `a64efe1`, unchanged.
- The branch is based on it: 0 commits behind, 13 ahead counting this commit. Those are the approved HoloWish phases HW4-B2 to HW8-C.
- **No merge was needed.**
- Staging and production still run `1f60d2c`. `main` is 11 commits ahead of them, including the PG2D dispute-lifecycle billing change and migration `20261216090000_pg2d_dispute_lifecycle`.
- The plan therefore deploys `main` to staging first, under its own gate (§6, step 3).

## 3. Regression, security and build (actual results, 22 Dec 2026)

| Check | Result |
|---|---|
| Full Vitest suite | **115/115 files passed, 2,321 tests passed, 1 skipped** (before the HW8-C infrastructure test file was added) |
| HW8-C infrastructure tests (template test plus new file) | 2 files, 22 passed |
| `tsc --noEmit` | exit 0 |
| ESLint | 0 errors, 3 warnings, all pre-existing in files HoloWish doesn't touch |
| `next build` | exit 0. The client bundle has no onnxruntime, FFmpeg, matting model or `.onnx` reference |
| Stripe secret scan (`scripts/scan-stripe-secrets.mjs`) | source: 1,288 files, 0 with secret patterns; client bundle: 133 files, 0 |
| `npm audit --omit=dev` | 6 advisories (2 critical, 4 high), **identical on `origin/main`**, so HoloWish adds none. They sit in tooling and transitive packages: `vite`, `cross-spawn`, `prisma` → `@prisma/config` / `effect` / `mysql2`. HoloWish's only new dependency, `onnxruntime-node` 1.31.1, adds no advisory. This is a separate follow-up, not a HoloWish blocker |
| Linux amd64 container validation | **Not run.** It is the CI job `holowish-worker` added in HW8-B (native ubuntu-latest amd64 build, real-model self-test with no network, and a check that the web image has no FFmpeg or models). It runs once the branch is pushed. A cross-platform build on this Mac needs separate approval |

## 4. Migrations, privacy and consent

**Migrations.** The three HoloWish migrations are unchanged since the HW8-B review (HW8-B §3.4):
- They are expand-only: no table or column is dropped or renamed, and no data is deleted.
- They make five `CardMedia` columns nullable for video rows, and replace the photo CHECK constraints with IMAGE-scoped equivalents.
- One irreversible part: the new enum values can't be removed.
- Rolling back to the previous web revision is safe without reverting them.
- Before production, they need a dry run on a restored backup.

**Privacy and consent: open, and blocking production.**
- **Consent wording:** still `holowish-consent-2026-12-draft-1`, status `PENDING_PRIVACY_AND_LEGAL_REVIEW` (`src/modules/holowish/consent.ts`). A reviewed wording ships as a new version string; earlier acceptances keep their own version.
- **Privacy policy:** `/privacy` covers premium photos only. It says nothing about personal video, AI person segmentation, processing by a separate worker, where the media is stored, retention, or deletion of HoloWish media. It needs a reviewed HoloWish section before production. Authorised staging testers are covered by the in-product consent.
- **Already implemented:**
  - account deletion removes the user's `CardMedia`, HoloWish included, through the two-phase blob deletion;
  - unattached media is deleted after 1 day;
  - published cards have no automatic expiry, as required;
  - storage soft delete is 7 days.
- **Still open:** retention enablement (B12) and the moderation decision.

## 5. Commercial rules (verified; unchanged)

| Rule | Evidence |
|---|---|
| Premium-only | HW7. Standard HoloWish is refused for uploads and publishing (`holowish-entitlement` "API request for Standard HoloWish") |
| AUD 2.99 from the existing catalogue | HW8-A. The price label comes from the billing catalogue. The real sandbox charged 299 aud on the existing price `price_1Ui8sJ…` |
| Free welcome credits can't be used | Real sandbox: welcome 1/1 after purchase and publication. Tests: welcome-only user refused; welcome preserved when a paid credit exists; staging tester still refused |
| Eligible paid membership benefits | `holowish-entitlement`: a paid Plus member publishes with 1 card + 1 paid Premium credit; ended memberships and unpaid plans are refused; concurrent publications spend one credit |
| No new Stripe product or payment cycle | The HoloWish diff adds no Stripe product, price, checkout route or webhook type. It reuses the `PREMIUM_PASS` order kind and the existing checkout |

## 6. Staging deployment (needs approval; nothing done)

The plan is in HW8-B §6 (settings, 12 steps) and §7 (rollback). It uses the tester-only gate `MAWICA_HOLOWISH_STAGING_TESTERS`. Below are the extra verification items from the HW8-C brief, to run on staging after deployment:

| Area | How it is verified on staging | Who |
|---|---|---|
| Upload, AI segmentation, rendering | A tester uploads a 15–30 s clip. The worker job logs `normalised` and then `rendered` with no `exhausted` or `lost`, and the HoloWish alerts stay quiet | Me (logs) + tester |
| 3D hologram playback and recipient links | Recipient page, then Open your wish; the video plays from `/api/holowish/media/…` with `no-store`; no Blob URL | Me + tester |
| QR codes | The QR decodes to `https://staging.mawica.com/c/<slug>` (site URL + slug, as the sandbox QR did locally). Scan with a phone camera | Tester (phone) |
| Mobile compatibility | iPhone Safari and Android Chrome: create, publish, open, replay | Tester |
| Android AR | Physical Android with ARCore: "View in AR" (WebXR) places the hologram | Tester (device) |
| iPhone fallback | Physical iPhone: no WebXR, so the HoloDock preview and QR handoff show instead, with no error | Tester (device) |
| Existing features unaffected | With HoloWish gates off first: existing cards, wallet, the staging sandbox purchase and memberships behave exactly as before | Me |

The physical-device checks also close the outstanding HW4-B6/HW5 device tests ("HW6" in earlier notes).

## 7. Production preparation (prepared, not deployed)

### 7.1 Infrastructure

`infra/holowish/worker.json` now takes `environmentName` = `staging` (default) or `production`:
- every name derives from it (`stg` or `prd`);
- the production account, registry and Key Vault follow the same naming and the same secret names (`database-app-url`, `rate-limit-salt`) as `infra/production/*.json`;
- production values are in `infra/holowish/worker.production.parameters.json`:
  - `vnet-mawica-prd`;
  - worker subnet `10.50.8.0/27`, a free range inside 10.50.0.0/16;
  - egress allowed only to the production Postgres subnet `10.50.2.0/28`;
  - processing `off`, schedules manual;
- `workerImage`, `webPrincipalId` and `webSubnetId` are supplied at deployment time.

`infra/holowish/monitoring.json` takes the same parameter, and the alert names, the workspace (`log-mawica-prd`) and the job prefix derive from it. Tests check that:
- nothing overlaps the production subnets;
- processing and schedules stay off;
- no environment literal is left in the monitoring resources.

**Same security model as staging:**
- the storage account has no shared-key access and no public blob access;
- containers are private;
- workers use managed identities with roles scoped to each container (the worker can only read quarantine);
- no keys or SAS appear in templates or settings;
- jobs run 2 vCPU / 4 GiB with no inline secrets.

### 7.2 Feature flags and activation

| Layer | Production today | For activation (separate approval) |
|---|---|---|
| Code gate (`src/modules/holowish/flags.ts`) | Uploads, processing and publishing refuse production whatever the environment says | A reviewed code change that allows production behind explicit flags, **first for an allowlist only** (like the production beta allowlist), then for everyone |
| Environment flags | Unset (off) | `MAWICA_HOLOWISH_UPLOADS`, `PUBLISHING`, `PROCESSING` = `on`, `MAWICA_HOLOWISH_STORAGE_ACCOUNT` = the account output by `worker.json` |
| Payments | `livePayments: false`; production is free-only | The payment gateway release (G-3..G-6, N-10) under its own approval. Without it nobody in production can get the entitlement HoloWish needs |

### 7.3 Monitoring

Monitoring reuses the HW8-B alert set, pointed at production:
- processing failures (`exhausted` or `lost`, every 15 min, sev 2);
- rejection spikes;
- job stderr errors;
- a monthly budget filtered on `component=holowish`.

Production also has its existing Log Analytics workspace (1 GB/day cap), Application Insights and the 48-hour monitoring plan.

### 7.4 Immediate rollback (production)

| Problem | Action (minutes) | Effect |
|---|---|---|
| HoloWish misbehaving | Set `MAWICA_HOLOWISH_UPLOADS` and `PUBLISHING` to `off`; stop the worker schedule | The offer disappears, uploads return 404, publishing returns `GATED`. Published cards keep playing |
| Published media must stop | `MAWICA_HOLOWISH_PLAYBACK=off`, or the `removeCard` CLI per card | Recipients see the normal unavailable page |
| Bad web revision | Reactivate the previous Container Apps revision | Safe: migrations are expand-only |
| Worker fault | Set `processing` to `off` on the job, or disable it | Queued jobs wait; uploads already held stay private |
| Remove HoloWish infrastructure | After export and with approval, delete the `component=holowish` resources | Cards, payments and memberships don't use them |

Existing cards, memberships, users and payments don't depend on HoloWish's tables, storage, worker or flags. The regression suite covers those paths, and HW8-B checks that ordinary cards still publish for non-testers.

### 7.5 Estimated Azure cost (production, indicative)

**Measured basis:**
- Compute list price: USD 0.000084 per second for a 2 vCPU / 4 GiB job, Australia East, from the Azure Retail Prices API on 21 Dec (HW4-B4 §7). That is USD 0.011–0.012 per 30 s card, including an assumed 30 s start-up.
- Today's sandbox card (4.8 s) ran normalise 0.7 s, matte 8.5 s, inference 6.7 s and render 1.8 s, on Apple silicon rather than amd64. Its published renditions took 4.0 MB, about 0.8 MB/s, so a 30 s card is about 25 MB.

**Approximate, not re-queried today:**
- Blob Hot LRS about USD 0.02 per GB-month;
- internet egress about USD 0.11 per GB after the free 100 GB/month;
- each scheduled alert rule about USD 0.5–1.5 per month.

| Volume | Compute | Storage (cumulative, no expiry) | Egress (10 views per card, about 15 MB per mobile view) | Alerts | **Total per month** |
|---|---|---|---|---|---|
| 100 cards/month | about AUD 2 (likely inside the free grant) | +2.5 GB/month, under AUD 0.10 | 15 GB, free tier | about AUD 3–7 | **about AUD 5–10** |
| 1,000 cards/month | about AUD 18 | +25 GB/month, about AUD 0.80 after month 1, growing | 150 GB, about AUD 9 | about AUD 3–7 | **about AUD 30–40**, rising slowly with stored media |

Compute per card is under 1% of the AUD 2.99 price. Before production these need confirming:
- the amd64 timings on a staging benchmark;
- real view counts.

Budget suggestion: AUD 50/month for the production HoloWish budget at first, alerting at 80%.

## 8. GO/NO-GO criteria

### 8.1 Staging (authorised testers)

| Criterion | Status |
|---|---|
| Real sandbox purchase journey | ✅ passed (HW8-A §2.4) |
| Reconciliation | ✅ no discrepancies |
| Regression, typecheck, lint, build, secret scan | ✅ |
| Tester-only gate, entitlement rules | ✅ tested |
| CI incl. amd64 worker job | ⏳ needs push and PR approval |
| `main` deployed to staging first | ⏳ needs approval |
| Azure what-if and deployment (worker, monitoring) in the Mawica subscription | ⏳ needs approval and a Mawica sign-in |
| Worker image in `deploy-staging.yml` | ⏳ reviewed change, needs approval |
| Migration dry run on a restored staging backup | ⏳ |

### 8.2 Production

| Criterion | Status |
|---|---|
| Staging tester run, including physical Android AR and iPhone fallback, and 48 h observation | ⏳ |
| amd64 cost and time benchmark on staging | ⏳ |
| Legal review of consent wording; HoloWish section in the privacy policy (and terms) | ❌ open |
| Retention enablement (B12) and moderation decision | ❌ open |
| Payment gateway release (live payments) under its own approval | ❌ open. **HoloWish can't be bought or used in production without it** |
| Production code-gate change (allowlist first), reviewed and approved | ❌ not written; activation needs approval |
| Production infrastructure what-if and deployment | ⏳ templates prepared |
| Existing protected deploy and observation windows checked immediately before | ⏳ |

## 9. Approvals requested (in order)

1. Push `feat/holowish-hw8-release` and open a PR so CI (including the amd64 worker job) runs.
2. Deploy `main` (`a64efe1`) to staging under its own gate, and observe it.
3. Sign in to the Mawica subscription; what-if, then deploy `worker.json` and `monitoring.json` to staging (`environmentName=staging`, processing off, schedules manual at first).
4. The `deploy-staging.yml` worker-image change, and the staging settings with the tester email list.
5. Deploy HoloWish to staging for the testers, then run the §6 verification with you on physical devices.
6. Separately, later: legal and privacy review; the production code-gate change; the production what-if; then the production GO decision, after the payment gateway release.

Nothing in this report enables live payments or production HoloWish.
