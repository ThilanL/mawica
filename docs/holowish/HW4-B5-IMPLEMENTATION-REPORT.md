# HW4-B5: HoloWish card creation, publishing and existing entitlement integration

- **Baseline:** HW4-B4 commit `b3edfe6` on `feat/holowish-hw4-b4`.
- **Branch:** `feat/holowish-hw4-b5`, cumulative, local only.
- **Date:** 2026-12-21.
- **Status:** complete for controlled local testing. The commit is local only: nothing pushed, no PR, no deployment, no shared-database migration and no Azure resources.
- **Next step:** stop for owner approval before HW4-B6 (the recipient HoloDock experience).

## 1. Summary

HoloWish is now a card in Mawica's existing creator.

**The customer flow:**

1. Choose HoloWish.
2. Enter the recipient's name, the sender's name and a message.
3. Choose a video, by file picker or drag-and-drop.
4. Accept the consent statement.
5. Upload in chunks, with real byte progress, cancellation and resumable retries.
6. Watch the named processing stages (no percentages).
7. Preview the verified result.
8. Publish through the existing `/api/cards` wallet transaction.
9. Get the existing share link and QR code.

**Recipient playback (interim):**

- Published cards play the verified `flat.mp4` and `poster.webp` through a new same-origin route, `/api/holowish/media/:id/:rendition`.
- That route checks access on every request and supports HTTP Range.
- The hologram player (HoloDock) is HW4-B6 and is **not** built here.

**What was enforced and kept unchanged:**

- Publishing re-verifies every condition the brief lists, under a row lock, inside the existing publish transaction.
- A failed upload, failed render or refused publication consumes no credit. This is tested, including races.
- Wallet allocation, payment rules, billing and Stripe are untouched: no diff in `src/modules/wallet/engine.ts`, `src/modules/billing/**` or any Stripe code.
- HoloWish can be published **only** in an explicitly enabled local test environment. Staging and production are refused in code.

**Validation:**

- **Full suite:** 109 of 109 files passed; 2,252 of 2,253 tests passed. One test was **skipped, not passed** (see section 11).
- **Real end-to-end flow:** the test using real FFmpeg and the pinned MODNet model **executed and passed**.
- **Other checks:**
  - TypeScript: clean.
  - ESLint: 0 errors.
  - Prisma drift check: no difference.
  - Production build: succeeded.
- **Docker:** both local builds (amd64 worker and web image) were attempted and are **blocked**. The Docker VM's data disk is full (40 GB, 100 % used), so the builds were not completed. Details are in section 12.

## 2. Reuse and the HW4-A prototype

- **No HW4-A prototype exists in any reachable location.**
  - HW4-B1 recorded that it could not be found.
  - A new search for `holowish`, `holodock` and `hw4-a` under the home directory (depth 4) found nothing new.
- B5 therefore extends the existing `CreateWizard` and reuses these parts of it:
  - wallet hints (`/api/account/session`, `/api/wallet`);
  - the sign-in redirect and the tab draft pattern;
  - `/api/cards` with its Idempotency-Key handling;
  - the existing `Published` share screen (link, WhatsApp, QR `/c/:slug/qr.png`).
- No separate application was built.

## 3. Business direction (as instructed)

| Direction | Implementation |
|---|---|
| Retain Standard and Premium for local testing | Two templates. `holowish` is STANDARD card tier, STANDARD media (15 s or less). `holowish-premium` is PREMIUM card tier, PREMIUM media (30 s or less). |
| Existing publishing and wallet architecture | `publishOwnedCard` is unchanged in structure. The tier comes from the server registry (`templateTier`), and `attachMedia` runs in the same transaction. |
| No new Stripe product, price, checkout or subscription | None was added. HoloWish shows no purchase UI. |
| Wallet allocation and payment rules unchanged | No diff in `wallet/engine.ts`, `billing/**` or Stripe code. `wallet/publish.ts` gained two lines: "HoloWish requires its video" and "no background music for HoloWish". `wallet/wallet.ts` only uses a shared title helper. |
| Released product will be Premium-only and exclude the welcome Premium credit | **Not implemented, as instructed.** Today `holowish-premium` spends the welcome credit like any premium card. A test documents this current behaviour so the later phase changes it deliberately. |

## 4. Creator integration (`src/components/create/`)

### Entry and HoloWish steps

- **Entry point:** `CreateWizard` gains a `holowish` prop. The create page sets it from the server gates, as uploads open **and** publishing open. When it is true, a "HoloWish · Local test" section appears in the choose step, with Standard and Premium buttons. The section sits outside the template radio group, so keyboard behaviour is unchanged.
  - **Gate off** (every public, staging and production build): the creator renders exactly as before. The production build was checked: `create.html` contains no "HoloWish".
- **`holowish/HoloWishCreator.tsx`** holds the HoloWish steps inside the same wizard.
  1. **Details:**
     - names and message, with the existing limits and counters;
     - a video section showing the requirements, recording tips, group-video guidance and the current consent wording (checkbox);
     - a drag-and-drop zone plus a file picker;
     - live upload and processing progress.
  2. **Preview:** the verified `flat.mp4` with its poster, plus the message card. The page states the existing charge (1 card, plus 1 premium credit for Premium) and the current balance.
  3. **Publish:** POST `/api/cards` with an Idempotency-Key that is kept across retries. On success the existing `Published` screen opens, with the link and QR code.
- **Guests:** "Sign in to add your video" (videos are private to an account). The draft is kept in the tab.

### Upload hook (`holowish/useHoloUpload.ts`)

- **Initiate:** one idempotency key per chosen file. A retry of a failed initiation reuses it, so the server replays instead of creating a second upload.
- **Chunks:** 4 MiB chunks sent with `XMLHttpRequest`, for real upload-progress events. Each chunk is retried up to 3 times with backoff, but only on network, 408, 429 or 5xx errors.
- **Cancel** aborts the request in flight and DELETEs the upload on the server.
- **Retry** asks the server which chunks it already holds and sends only the missing ones.
- **New file after a failure:** the failed or rejected media is deleted first. It would otherwise count towards the two-pending-uploads limit.
- **Processing:** polls the owner-only status every 2.5 s and shows **named stages only**:
  - `uploading`
  - `queued`
  - `checking`
  - `creating`
  - `finishing`
  - `ready` / `failed` / `rejected`

  The stages are derived on the server from the media status and the job stage (`UploadView.stage`). No processing percentage is shown or estimated; a test asserts there are no digits or `%` in any stage label.
- **Duplicate submission:**
  - `start()` refuses while an upload or processing run is active;
  - Publish is disabled while busy, and its key makes a retry safe;
  - the server is idempotent in any case.
- **Session restore:**
  - The HoloWish draft (`mawica.holowish.draft` in sessionStorage: template, fields, media id) is kept current.
  - On return (refresh, sign-in, restored tab), the wizard reopens HoloWish and asks the server for that media's status. The server decides whether the media is still this account's and unattached; otherwise the creator starts fresh.
  - An interrupted upload resumes when the **same** file is chosen again (matched by declared size). A different file deletes the old upload and starts over.

### Messages (`holowish/messages.ts`, pure and unit-tested)

- **Client pre-checks** cover type (browser type or extension), size, and the duration the browser can read, against the tier limit. These are a courtesy only; the worker measures the real values.
- **`NO_USABLE_FOREGROUND`** advises the customer to:
  - record in good, even lighting, lit from the front;
  - face the camera;
  - make sure the people fill a good part of the frame.
- **Group videos:** "Group videos are welcome. Everyone visible in the video may appear in the greeting, so make sure you have permission from each person to share it."
- **Other failure codes** each map to a plain-language message. Unknown codes say nothing was charged and never show the raw code.

## 5. Publishing integration

**Files:**

- `src/modules/templates/registry.ts`
  - `HOLOWISH_TEMPLATE_KEYS` and `holowishTemplates` (with `tier` and `mediaTier`).
  - These are kept **out of** `AnyTemplateKey`, `ALL_TEMPLATE_KEYS`, `PREMIUM_TEMPLATE_KEYS` and `MEDIA_TEMPLATE_KEYS`, so existing lists, scenes and the photo path are unchanged.
  - New helpers: `templateMediaKind`, `templateHasOwnAudio`, `cardTitle`.
- `src/modules/templates/availability.ts`: HoloWish is `GATED` unless the publishing gate is open.
- `src/modules/media/service.ts`: `attachMedia` is now media-kind aware.
- `src/modules/holowish/attach.ts`: the HoloWish attach logic.

**Requirement → enforcement → evidence:**

| Requirement | Enforced where | Evidence |
|---|---|---|
| Verified READY state | `attachHoloMedia` checks `holoStatus = 'READY'` under `FOR UPDATE`. The conditional UPDATE repeats it, and the DB trigger refuses attaching non-READY media. | queued media → 409; rejected render → 409 and no charge |
| Authenticated media ownership | session required by `/api/cards`; `ownerId` checked under the lock | another user's media → 409, no charge |
| Matching template and media kind | `templateMediaKind`: HoloWish templates take HOLO_VIDEO only, and the photo path takes IMAGE only | HoloWish media on `lumis-wish-cinema` → refused; on `snow-globe` → refused |
| Valid rendition manifest | `verifyManifest`: exact format; every key = `<mediaId>/<publishedAttemptId>/<name>`; SHA-256; size caps; video codec and layout; media `sha256` and `byteSize` = holo | 13 tamper cases (pure); superuser trigger bypass test **skipped** (section 11) |
| Correct duration and tier limits | `holoTier` = template `mediaTier`; `durationMs` within the tier limit (also a DB CHECK) | mismatch in both directions → 409 |
| Current consent version | `consentVersion` = `HOLO_CONSENT.version` | a version bump after upload → refused; restored → publishes |
| Unattached media | `cardId IS NULL` under the lock and in the UPDATE; DB: an attachment can never be re-pointed | second publish of the same media → 409 |
| Unattached-media expiry | `expiresAt > now` (the cleanup job may not have run yet) | expired → 409 |
| HoloWish requires media | `assertRequiredMedia`, checked before any credit is reserved | no `mediaId` → refused |
| Idempotent publication | existing reservation key and fingerprint (`mediaId` is in the fingerprint) | same key → same slug, 200; changed body → 422; 5 concurrent same-key → one card |
| Atomic attachment and credit settlement | reserve → card insert → attach → settle COMMIT, all in one transaction | balances checked after each scenario |
| Failure rollback | any throw rolls back the card insert **and** the reservation; the card is inserted before attach | tier mismatch at attach: no card row, no reservation row, balances unchanged |
| Concurrent publication, deletion, cancellation | the media row lock serialises publish with `cancelUpload` (also `FOR UPDATE`, refuses `ATTACHED`) and with account deletion | 6 concurrent publishes → 1 card, 1 charge; publish vs cancel (4 runs) → exactly one wins; publish vs deletion → see note |
| No credit for failed upload, render or publication | READY is required and every refusal rolls back | all refusal tests assert unchanged balances |
| Existing wallet rules | `premium` = tier PREMIUM, unchanged | Standard costs 1 card; Premium costs 1 card + 1 premium (welcome credit today); a paid premium pass publishes `holowish-premium`; no premium → 402 |
| Not publicly publishable | section 7 | gate tests |

**Note on publish vs deletion:**

- Postgres can detect a deadlock between these two and abort one of them. Deletion locks the media row; the publish's card insert holds a key-share lock on the user row that deletion needs next.
- Both outcomes were observed to be atomic:
  - **Deletion wins:** nothing is published.
  - **Publish wins:** the deletion aborts with `40P01`.
- In the second case the existing deletion sweep (`resumeDeletions`) retries, and the retry then removes the card link, the media and the blobs (tombstone).
- The test accepts either winner but asserts that no card is ever left holding deleted media.
- The first version of this test assumed deletion always wins. That assumption was wrong and was corrected after a failing run; no code was changed to make it pass.

**Scheduling:** `createSchedule` refuses HoloWish in every environment. This phase publishes immediately only. Scheduled HoloWish delivery would need its own review (scheduled cards expose no media).

**Card page (`/c/:slug`):**

- A published HoloWish card renders `HoloWishInterimCard`: the poster and `flat.mp4` with native controls, no autoplay, and it works without JavaScript.
- The page returns a real 404 when playback is off or the card has no HOLO_VIDEO media.
- "Report" and "Make your own" are kept.

## 6. Secure rendition delivery

**Route:** `GET|HEAD /api/holowish/media/:id/:rendition` (`src/modules/holowish/delivery.ts`).

### Access checks on every request

- The id must be a UUID, and the rendition one of `holo.mp4`, `holo-light.mp4`, `flat.mp4` or `poster.webp`.
- The media must be a READY HoloWish video whose stored manifest verifies.
- Only the manifest's key for that rendition is ever read. A URL can never name a storage key, a raw upload, a scratch file or another attempt's output.
- **Unattached media** (the creator's preview): its owner only, until expiry.
- **Attached media:** only while its card is PUBLISHED, is a HoloWish card, and playback is open. Then anyone with the link may watch, as with every Mawica card.
- **Scheduled, cancelled and removed cards** expose nothing to anyone, the owner included.
- **Deleted media** (cancelled, expired, account deleted) has no row.
- Every refusal returns the same 404, so a stranger learns nothing about whether an id exists.
- During the restore lock the route returns 404 (defence in depth with `src/proxy.ts`).

### HTTP behaviour

- **Range:** one byte range is honoured (`a-b`, `a-`, `-n`), returning 206 with `Content-Range`.
  - Unsatisfiable → 416 with `bytes */size`.
  - Multi-range or malformed headers are ignored and the full file is sent (RFC 9110 allows this).
  - `If-Range` with another validator → the full file.
  - `HEAD` returns headers only.
- **Headers:**
  - `Content-Type`: `video/mp4` or `image/webp`, taken from the manifest slot, never from storage.
  - `Content-Length`
  - `ETag`: `"<sha256>"`
  - `Accept-Ranges: bytes`
  - `Cache-Control: private, no-store` (a removed card disappears at once)
  - `X-Content-Type-Options: nosniff`
  - `Cross-Origin-Resource-Policy: same-origin`
  - `Content-Disposition: inline`
  - `Referrer-Policy: no-referrer`
- **Bounded memory:** bytes are streamed from the store and never buffered.
  - Filesystem: `createReadStream({start, end, highWaterMark: 64 KiB})`.
  - Azure: the GET response body is piped through.
  - A client abort (`request.signal`) stops the read.
- **Tamper resistance:**
  - `HoloStore.readRange` checks that the object's **total size equals the verified manifest size** before streaming. A mismatch is refused (404, generic log line).
  - Azure must also answer 206 with exactly the requested `Content-Range` and total.
  - Hashes are not recomputed per request (not feasible for ranged reads). Objects are create-only per attempt, the manifest is immutable once READY, and size plus key plus immutability are checked.
- **Stores:**
  - `readRange` was added to the `HoloStore` contract, for the **published area only** (quarantine and processing are refused).
  - Azure uses `x-ms-range` with the managed-identity token. There is still no SAS, no account key and no public URL.
- **Infra template (not deployed):** the web identity gains **Storage Blob Data Reader on `holo-published` only**. It still has Contributor on `holo-quarantine` only.
- **Unchanged:**
  - `/api/media` still refuses video uploads and still never serves HoloWish media (tested: GET of a HoloWish id → 404).
  - No Blob URL, storage key, attempt id or credential appears in any response header or status view (tested).

### Branded fallback background: evaluation (as requested)

**Question:** should `flat.mp4` composite the segmented person onto a branded Mawica background instead of keeping the original background?

**Method:**

- Script: `scripts/holowish-branded-fallback-eval.sh`, run on the 9 renderable B4 local preview clips.
- Each composite uses the premultiplied colour plane and limited-range alpha plane of `holo.mp4`: unpremultiply, overlay on a Mawica midnight-to-plum gradient (`#170f24` → `#3b2a5a`) in RGB, then an explicit BT.709 limited-range output with the same x264 settings as `flat.mp4` (veryfast, CRF 23).
- Validation was text only: levels, sizes and timings.
- A first attempt blended in YUV with FFmpeg's premultiplied overlay. It produced wrong black levels (corner luma 2, against 33 for the gradient alone). This was found by measurement and fixed by compositing in RGB; the final corner luma is 32.0–32.4, matching the gradient.

| Clip | Plane | flat.mp4 | Branded | Ratio | Composite encode (M-series host) | Picture that is background (mean) | Semi-transparent edge band |
|---|---|---|---|---|---|---|---|
| 01 talking | 1280×720 | 1.89 MB | 1.46 MB | 0.77 | 1.1 s | 61 % | 3.3 % |
| 02 waving | 1280×720 | 0.48 MB | 0.42 MB | 0.88 | 0.5 s | 72 % | 2.6 % |
| 03 hair/wind | 720×1280 | 6.61 MB | 4.12 MB | 0.62 | 2.3 s | 30 % | 11.0 % |
| 04 group | 1280×720 | 6.16 MB | 2.80 MB | 0.45 | 1.5 s | 81 % | 5.9 % |
| 05 braids group | 720×1280 | 5.30 MB | 3.12 MB | 0.59 | 1.5 s | 68 % | 7.4 % |
| 06 neon dance | 720×1280 | 1.55 MB | 0.86 MB | 0.55 | 0.6 s | 79 % | 8.7 % |
| 08 busy street | 1280×720 | 4.24 MB | 2.36 MB | 0.56 | 1.9 s | 79 % | 3.2 % |
| 10 HLG rotated | 720×1280 | 0.51 MB | 0.46 MB | 0.90 | 0.5 s | 72 % | 2.7 % |
| 11 HDR10 | 1280×720 | 1.73 MB | 1.39 MB | 0.80 | 0.8 s | 63 % | 4.2 % |

**Findings:**

- **Privacy.**
  - 30–81 % of each frame (the background) is replaced by a constant branded colour. The frame-corner standard deviation over time is 0.00–0.07, so no original background survives where the matte is zero.
  - The surroundings (homes, streets, other people) are no longer shown.
  - Original background can only survive inside the matte's edge band (2.6–11 % of the frame) and wherever the matte itself errs (B4 measured single-subject IoU 0.98–0.995).
- **Cost.**
  - Files are 10–55 % smaller.
  - Inside the worker this would be one more output of the existing FFmpeg graph (no extra decode). The measured re-encode is about 1–2 s on the host; this was **not measured** on the 2 vCPU worker, where it might be several seconds against a 67–143 s render.
- **Fidelity.**
  - A branded background exposes matte errors that the original background hides. This is most visible on hair and fine detail (the 11 % edge band on clip 03), and on the backlit or low-contrast cases B4 already rejects.
  - With the original background, `flat.mp4` remains a faithful copy of the customer's video.
- **Format impact.** Changing `flat.mp4` changes the B4 verification spec (layout and range checks). It should go with a manifest field (for example `flat.background: "branded" | "original"`) or a format version, not silently.

**Recommendation (owner decision, not implemented in B5):**

- Adopt the branded background for the recipient-facing fallback in HW4-B6, rendered in the worker's existing graph, recorded in the manifest, and owner-reviewed on the corpus.
- If the owner prefers faithfulness, keep the original background and treat `flat.mp4` as private to playback. It already is: it is only reachable through the authorised route.
- B5 keeps the B4 `flat.mp4` (original background) unchanged.

## 7. Feature gates

| Control | Rule after B5 | Default |
|---|---|---|
| uploads | `MAWICA_HOLOWISH_UPLOADS` = exactly `on`, never production (unchanged) | closed |
| processing | `MAWICA_HOLOWISH_PROCESSING` = exactly `on`, never production (unchanged) | closed |
| **publishing** | **All of:** `MAWICA_HOLOWISH_PUBLISHING` = exactly `on`; environment **local** (`MAWICA_DEPLOY_ENV` = `local`, or unset outside a production build); site URL `http://localhost` / `127.0.0.1` (or unset outside a production build). Staging and production are refused in code. `HOLOWISH_GATES.publishing = "local-test-only"` (frozen). | closed |
| playback | open unless `MAWICA_HOLOWISH_PLAYBACK` is `off`, and independent of publishing, so closing publishing never breaks cards already sent (tested) | open |
| creator entry | offered only when uploads **and** publishing are open | hidden |
| `/api/media` personal-video block | unchanged | always blocks |

- The publishing gate no longer has the B2 meaning "frozen `false` constant". The B2 test asserting `HOLOWISH_GATES.publishing === false` was **updated** to the new rule: still frozen, closed with no switch, and closed in staging and production even with the switch on. This is an intended behaviour change required by the B5 brief, not a concealed failure.
- Payment, registration, moderation, scheduling and security gates are unchanged.

## 8. Changes to existing code and tests (all intentional)

- `wallet/publish.ts`:
  - `assertRequiredMedia` (HoloWish needs its video);
  - `templateHasOwnAudio` replaces `isVideoTemplateKey` for the "no background music" rule, with the same result for video cards.
- `wallet/wallet.ts`: activity titles use `cardTitle`, so HoloWish shows "HoloWish" instead of "Card".
- `cards/schema.ts`: the template enum includes HoloWish keys. Whether they may be published is still decided by availability.
- `scheduling/service.ts`: refuses HoloWish.
- `media/service.ts`: `attachMedia` is media-kind aware; the photo branch is unchanged.
- `holowish/upload.ts`: `UploadView` gains `stage` and `preview` (same-origin URLs, owner only, verified manifest).
- `holowish/store*.ts`: `readRange`.
- Tests:
  - `holowish-gates-storage.test.ts`: the publishing assertion was updated (section 7).
  - Three tests that wrap the store in a fault injector gained a `readRange` passthrough, which the type system requires. No assertion changed.

## 9. Local preview instructions (no screenshots, as requested)

**Prerequisites:**

- PostgreSQL 17 running locally (`127.0.0.1:5433`).
- A **local** database, migrated with `npx prisma migrate deploy` against that local URL only.
- FFmpeg.
- The pinned models (`npx tsx scripts/holowish-fetch-models.mts`).

**Steps:**

1. Start the web app with publishing enabled (port 3020 avoids the main checkout's 3010):

   ```bash
   cd /Users/thilanh/Projects/mawica-holowish-b2
   export DATABASE_URL=postgresql://…/mawica_dev_holowish   # local only
   export MAWICA_DEPLOY_ENV=local NEXT_PUBLIC_SITE_URL=http://localhost:3020 BETTER_AUTH_URL=http://localhost:3020
   export MAWICA_HOLOWISH_UPLOADS=on MAWICA_HOLOWISH_PUBLISHING=on MAWICA_HOLOWISH_PROCESSING=on
   export MAWICA_HOLOWISH_FS_ROOT=$PWD/storage/holowish-dev
   npx next dev -p 3020
   ```

2. In a second terminal with the same variables, run the isolated worker:

   ```bash
   MAWICA_HOLOWISH_MODELS=$PWD/storage/holowish-models npx tsx --conditions=react-server scripts/holowish-worker.mts loop
   ```

3. Open `http://localhost:3020/create`, sign in (local OTP), choose **HoloWish** or **HoloWish Premium**, fill in the names and message, accept the statement, and drag in a clip (for example one from `storage/holowish-testclips/`).
4. Watch the upload percentage, then the stages "Waiting for a free studio" → "Checking your video" → "Creating your hologram" → "Final checks".
5. Preview, then publish. The share screen shows the link and the QR code.
6. Open the link in a private window: the interim card plays `flat.mp4`.
7. To check refusals:
   - remove the card (the admin route or `removeCard`) and confirm `/api/holowish/media/<id>/flat.mp4` returns 404;
   - set `MAWICA_HOLOWISH_PLAYBACK=off` and confirm the same.
8. To reproduce the comparison: run `scripts/holowish-branded-fallback-eval.sh`; outputs go to `tmp/b5/branded/`.
9. Local Docker validation, once the Colima data disk has space (`colima ssh -- df -h /var/lib/docker`):

   ```bash
   docker build --platform linux/amd64 -f Dockerfile.holowish-worker -t mawica-holowish-worker:b5-amd64 .
   docker run --rm --platform linux/amd64 --cpus 2 --memory 4g mawica-holowish-worker:b5-amd64 node_modules/.bin/tsx --conditions=react-server scripts/holowish-worker.mts selftest
   docker build -f Dockerfile -t mawica-web:b5 .
   ```

The B4 owner comparison preview is still at `storage/holowish-preview/index.html` (local, git-ignored).

**Validation status of the browser UI:**

- The creator was validated by server-rendered markup tests (section 10) and by route-level tests of every request the UI makes.
- It was **not** exercised click by click in a browser in this phase. The preview tool would have started the main checkout (which lacks this branch), and changing the main checkout's launch configuration is not allowed.
- An owner or QA walkthrough with the steps above is recommended before HW4-B6.

## 10. Tests

### New suites

**`tests/holowish-publish.test.ts`:** 25 tests; 24 passed, 1 skipped. It uses the real DB, the real routes, the filesystem store, and READY media produced through the real fenced worker transactions.

- **Gates:**
  - the publishing gate matrix (11 environment combinations);
  - availability `GATED`;
  - a refused publish touches no credit or media;
  - registry isolation;
  - scheduling refuses HoloWish.
- **Pure checks:**
  - manifest verification (13 tamper cases);
  - Range parsing (12 cases).
- **Publishing:**
  - the happy path via `POST /api/cards` (201, attach, charge), with replay 200, 422 on a changed body, and attached media not cancellable;
  - Premium spends 1 card + 1 premium (welcome credit);
  - no premium → 402 with nothing changed;
  - an existing **paid premium pass** publishes `holowish-premium`;
  - no regular credit → 402;
  - refusals: another user's media, not READY, tier mismatch both ways, HoloWish media on photo or scene templates, missing or random id, expired, outdated consent;
  - **rollback** of the card insert and reservation;
  - a rejected render cannot publish and is not charged;
  - **6 concurrent** publishes → 1 card, 1 charge;
  - **5 concurrent same-key** → 1 card;
  - publish vs **cancel** (4 runs);
  - publish vs **account deletion** (4 runs);
  - tampered manifest with the trigger bypassed (**skipped**, section 11).
- **Delivery:**
  - owner preview of all four renditions: bytes, types and security headers, nothing leaked;
  - a stranger or anonymous viewer → 404;
  - raw or other names → 404;
  - `/api/media` refuses HoloWish ids;
  - Range 206, suffix and open ranges, 416, multi-range → 200, `If-Range` both ways, `HEAD`;
  - **interrupted playback** (abort mid-stream, then a correct ranged re-request);
  - published → public;
  - playback off → 404, and publishing off does not break sent cards;
  - card page data and interim markup reference only the same-origin route;
  - **removed** (owner included), **scheduled** and **account-deleted** → 404, with a tombstone;
  - a size-tampered or missing blob → 404;
  - status view stages and preview URLs, with no attempt id.
- **Stores:**
  - filesystem `readRange` (area, exact range, 409, 416, missing);
  - **Azure with mocked REST** (`x-ms-range`, managed-identity token, `Content-Range` check, 409 on a replaced blob, 200-instead-of-206 refused, 404 → null, refusals made before any request).

**`tests/holowish-e2e.test.ts`:** 1 test, **executed and passed** (about 9 s). It needs FFmpeg, the pinned models and the licensed waving clip; without them it **skips with a printed reason**.

1. Real routes: initiate, 3 chunks, complete.
2. Real worker code: normalise, then MODNet matting and renditions.
3. READY with a preview.
4. Owner fetches all four renditions, byte-identical to the manifest; a stranger gets 404.
5. Publish through `/api/cards` (charge checked).
6. Anonymous ranged and full retrieval, verified against the manifest SHA-256 (real MP4 `ftyp`).

**Smaller suites:**

- `tests/holowish-creator-unit.test.ts`: 6 tests passed. Pre-checks, `NO_USABLE_FOREGROUND` guidance, group guidance, failure copy, no percentages, retry policy.
- `tests/holowish-creator-ui.test.tsx`: 5 tests passed. The entry is absent unless gated on (including the create page with uploads only, and with production env); the guest sign-in prompt; member requirements, consent and drag-and-drop; Preview disabled until ready; premium copy.

### Regression coverage

- Existing Standard and Premium card suites, payment and wallet suites (`wallet`, `wallet-routes`, `premium-passes`, `e2b-*`, `subscription-*`, `membership-*`, scheduling) and B2–B4 HoloWish suites all pass in the full run below.

## 11. Validation results (actually executed)

| Check | Result |
|---|---|
| Full suite (`npx vitest run`) | 109 of 109 files passed; 2,252 tests passed, 1 skipped (2,253 total) |
| — skipped | `tampered manifest (database guard bypassed by a superuser)`: the local test role cannot `SET session_replication_role` (not a superuser), so the state cannot be created. **Not executed, not counted as passed.** The database guard prevents that state; the same application check is covered by 13 pure manifest cases. |
| — first full run | 1 failure: the B2 gate assertion, updated as described in section 7. |
| — deletion race | failed once on its first version (wrong assumption); diagnosed as a `40P01` deadlock victim and rewritten (section 5). Three consecutive file runs then passed. |
| `npx tsc --noEmit` | clean |
| `npm run lint` | 0 errors, 3 warnings (pre-existing, unrelated files, the same as B4) |
| `prisma migrate diff --from-migrations … --to-schema … --exit-code` | "No difference detected." (B5 adds **no migration**) |
| `prisma validate` | valid |
| `npm run build` | succeeded. `/api/holowish/media/[id]/[rendition]` is built; production `create.html` has no "HoloWish"; no onnxruntime in `.next/standalone/node_modules`. |

## 12. Outstanding B4 requirements (carried forward)

| Item | Status after B5 |
|---|---|
| **Linux amd64 worker build and self-test** | **Attempted, not completed. Blocked by local disk space.** amd64 emulation itself works in the Colima VM (`docker run --platform linux/amd64 alpine uname -m` → `x86_64`). `docker build --platform linux/amd64 -f Dockerfile.holowish-worker` stopped at `apt-get update` (exit 100) after 2 min 46 s: apt reported "invalid signature" for the Debian repositories. Cause: the Docker data disk in the VM is 100 % full (`/var/lib/docker` 40 GB, 0 available), so apt could not write and verify its lists; this is **not** an integrity failure. The https-sources and Signed-By checks in the Dockerfile ran and passed before that step. **No amd64 image and no self-test result exist.** Freeing space means deleting the owner's local Docker images or containers, some of which belong to production and other projects, so this was left for the owner's decision. Re-run commands are in section 9. |
| Azure staging performance benchmark | **Open.** Needs approved Azure resources (HW4-B8). B4's container figures (2 vCPU / 4 GiB) remain the planning basis. |
| Genuine consented iPhone HDR footage | **Open.** Only synthetic HLG and PQ clips (B4) have been tested. Needs consented owner footage. |
| Owner visual review of the comparison preview | **Open.** The preview is unchanged at `storage/holowish-preview/index.html`; the branded-background composites are in `tmp/b5/branded/` for the same review. |
| Mobile decoding tests for the stacked H.264 rendition | **Open.** No physical-device tests yet. These belong with the B6 player (iOS Safari, Android Chrome, low-end Android); `holo-light.mp4` (Main 3.1) is the planned fallback. |
| CI execution of real model and FFmpeg tests | **Open.** Locally the media suites (`holowish-render`, `holowish-worker`, and now `holowish-e2e`) executed. In CI they skip because the weights and licensed clips are not available there. This needs a verified weights cache, plus **redistributable** test fixtures (Pexels clips are licensed for local QA only). Proposal: synthetic or CC0 clips, with a CI step that **fails** rather than skips when the media suites skip. |
| **Web Docker build** | **Not run.** Blocked by the same full Docker disk (it would fail at the first layer write). The web app's production build (`npm run build`) **did** succeed (section 11), and B4's web `Dockerfile` change (`ONNXRUNTIME_NODE_INSTALL=skip`) is unchanged in B5. No Azure resources were created. |

## 13. Security evidence (summary)

- **No public storage access:**
  - Delivery is same-origin, access is decided on every request, and the store key comes only from the verified manifest.
  - There are no SAS tokens, account keys or Blob URLs; response headers are tested for leaks.
- **Authorisation:**
  - Owner-only preview.
  - Public access only for PUBLISHED HoloWish cards while playback is open.
  - Uniform 404s with no existence signal.
  - Removed, scheduled, cancelled and deleted cards serve nothing.
- **Integrity:**
  - The manifest is re-verified on publish and on every read.
  - Size-checked streaming.
  - READY is immutable (DB trigger).
  - Create-only blobs per attempt.
- **Money:**
  - Publication, attachment and credit settlement are one transaction.
  - All refusal and race paths are tested to leave balances unchanged.
  - Billing, Stripe and the wallet engine are untouched.
- **Gates:** publishing can open only locally, enforced in code; staging and production are refused regardless of configuration.
- **Personal video route:** `/api/media` still blocks video uploads and still refuses HoloWish ids.
- **Data minimisation:** the poster is person-on-black (B4); the status view exposes no keys or attempt ids.
- **Consent:** the wording is still the owner's **draft pending privacy and legal review** (`holowish-consent-2026-12-draft-1`). The publish check means a future reviewed wording automatically requires a fresh upload.

## 14. Unresolved risks

1. **No amd64 worker build or self-test yet.** The local attempt was blocked by a full Docker disk. The worker image has only ever been built and self-tested on arm64 (B4). An amd64 build and self-test (locally after freeing space, or natively in CI or staging with approval) is required before relying on the image in Azure.
2. **No browser walkthrough of the creator** in this phase; it was validated by markup and route tests. Drag-and-drop, XHR progress and polling timing should be exercised by the owner or QA locally.
3. **Consent wording** is a draft pending legal review. A new version invalidates unpublished uploads by design.
4. **The welcome Premium credit** currently pays for `holowish-premium`. The Premium-only and welcome-exclusion rule is a separate later phase (as instructed).
5. **Delivery cost and scale:** every byte passes through the web app. That is fine locally; at scale it uses web CPU and egress. A later phase may add a CDN with signed, short-lived, same-origin tokens; this needs a review because removal must stay immediate.
6. **No per-request hash check:** integrity relies on immutable create-only objects plus size and key checks. A storage-level replacement with an identically sized blob would not be detected per request. Mitigation: the published container is write-only for the worker (template), and the web identity is Reader only.
7. **Deadlock between publish and account deletion** is handled by Postgres aborting one transaction. Deletion relies on the existing retry sweep, which is acceptable but worth knowing for operations.
8. **Carry-forwards from B4** remain open: CI media tests, iPhone HDR footage, Azure benchmark, mobile decoding.

## 15. Readiness for HW4-B6 (stopped here for owner approval)

**Ready:**

- READY media can be published, charged, shared (link and QR) and retrieved through authorised Range delivery.
- B6 can build the HoloDock player directly on `/api/holowish/media/:id/holo.mp4` and `holo-light.mp4`:
  - the stacked colour + alpha format from B4;
  - `ETag` and `Content-Range` for seeking.

**Decisions requested from the owner before B6:**

1. Branded or original background for the `flat.mp4` fallback (section 6 recommendation: branded, recorded in the manifest).
2. Freeing local Docker space so the amd64 worker build and self-test and the web image build can run locally. Separately, approval for the Azure staging benchmark (needs Azure resources).
3. Consented iPhone HDR test footage.
4. Visual review of `storage/holowish-preview/index.html` and `tmp/b5/branded/`.
5. Whether HoloWish scheduled delivery is in scope for a later phase.

**Not done (out of scope):**

- B6 recipient HoloDock experience.
- Final Premium-only and welcome-credit exclusion.
- Public release.
- Any deployment.

## 16. Files

**New:**

- `src/modules/holowish/manifest.ts`
- `src/modules/holowish/attach.ts`
- `src/modules/holowish/delivery.ts`
- `src/app/api/holowish/media/[id]/[rendition]/route.ts`
- `src/components/cards/HoloWishInterimCard.tsx`
- `src/components/create/holowish/HoloWishCreator.tsx`
- `src/components/create/holowish/useHoloUpload.ts`
- `src/components/create/holowish/messages.ts`
- `scripts/holowish-branded-fallback-eval.sh`
- `tests/holowish-publish.test.ts`
- `tests/holowish-e2e.test.ts`
- `tests/holowish-creator-unit.test.ts`
- `tests/holowish-creator-ui.test.tsx`
- `docs/holowish/HW4-B5-IMPLEMENTATION-REPORT.md`

**Modified:**

- `src/modules/templates/registry.ts`
- `src/modules/templates/availability.ts`
- `src/modules/holowish/flags.ts`
- `src/modules/holowish/upload.ts`
- `src/modules/holowish/store.ts`
- `src/modules/holowish/store-fs.ts`
- `src/modules/holowish/store-azure.ts`
- `src/modules/media/service.ts`
- `src/modules/cards/schema.ts`
- `src/modules/wallet/publish.ts`
- `src/modules/wallet/wallet.ts`
- `src/modules/scheduling/service.ts`
- `src/components/create/CreateWizard.tsx`
- `src/app/(site)/create/page.tsx`
- `src/app/(card)/c/[slug]/page.tsx`
- `infra/holowish/worker.json`
- `tests/holowish-gates-storage.test.ts`
- `tests/holowish-upload.test.ts`
- `tests/holowish-render.test.ts`
- `tests/holowish-worker.test.ts`

**Unchanged:**

- `src/modules/wallet/engine.ts`
- `src/modules/billing/**`
- Stripe code
- `prisma/schema.prisma` and migrations
- `/api/media`
