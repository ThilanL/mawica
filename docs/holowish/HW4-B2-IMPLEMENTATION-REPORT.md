# HW4-B2: Secure Personalised Video Upload and Private Storage (Implementation Report)

Status: **implemented and validated locally, committed locally on `feat/holowish-hw4-b2` only.** Nothing has been pushed. No PR, deployment, Azure resource or staging/production migration exists. HW4-B3 has not started.

## 1. Verified baseline

| Item | Value |
|---|---|
| Baseline | `origin/main` @ `a64efe10e1aa7028407e18702ba5e75dc311debf`, re-checked as the latest after `git fetch` |
| Worktree | `/Users/thilanh/Projects/mawica-holowish-b2`, a separate Git worktree. The main checkout (`mawica-web`, dirty, on `feature/stripe-e2-sandbox-integration`) was not modified. |
| Branch | `feat/holowish-hw4-b2` (local only) |
| Framework docs read | `AGENTS.md`; Next.js 16.4.5 route handler docs in `node_modules/next/dist/docs` (Web Request/Response, `params` is a Promise, `/api` excluded from the proxy matcher) |
| Toolchain | Node 22.23.5 (`/opt/homebrew/opt/node@22`). The Homebrew default `node` 26.3.1 is broken on this machine (missing `libsimdjson.33.dylib`); it was left untouched. |
| Database | Local PostgreSQL 17 on 127.0.0.1:5433, dedicated databases `mawica_test_holowish_b2` and `mawica_test_holowish_b2_shadow` |

## 2. Summary

HW4-B2 adds a secure, chunked, resumable upload path for personalised HoloWish videos into **private quarantine storage**. It records versioned consent, and it uses a database-enforced state machine to carry each upload up to a durable processing-job record. Nothing in the web process decodes, probes or transforms video. Duration, dimensions, codec and container are left to the isolated worker (HW4-B3), and the database refuses READY without worker-verified metadata.

What ships, every part off by default:

- **4 routes** under `/api/holowish/uploads`: initiate, chunk PUT, complete, plus owner status and cancel.
- **Storage adapters**:
  - Azure Blob over REST with managed identity (no SDK, no account keys, no SAS);
  - a development-only filesystem store.
  - Both are create-only and use separate quarantine, processing and published areas.
- **An expand-only migration.** It adds CHECK constraints and triggers that make invalid states and transitions impossible even with direct SQL.
- **Durable deletion.** A tombstone is written in the deleting transaction, followed by a retry-safe, two-pass blob sweep. Orphan reconciliation is included.
- **Account-deletion integration.**
- **Four separate gates.** Uploads, processing, publishing and playback. Publishing is a frozen code constant set to `false`.

What does **not** change:

- pricing, Stripe, subscriptions, credits or entitlements;
- the photo pipeline, including the existing `/api/media` personal-video rejection (verified by test);
- card publishing, which still cannot attach HoloWish media.

## 3. Changed files

New:

| File | Purpose |
|---|---|
| `prisma/migrations/20261221090000_holowish_media/migration.sql` | Expand-only DDL plus CHECKs and triggers (see section 4) |
| `src/modules/holowish/flags.ts` | Fail-closed gates: uploads, processing, publishing, playback; strict environment resolver |
| `src/modules/holowish/limits.ts` | Tier durations (15 s / 30 s), 50 MiB cap, 4 MiB chunks, 480 px minimum short edge (for the worker), quotas, 24 h unattached TTL |
| `src/modules/holowish/consent.ts` | Owner's draft consent wording, verbatim. Version `holowish-consent-2026-12-draft-1`, status `PENDING_PRIVACY_AND_LEGAL_REVIEW` |
| `src/modules/holowish/errors.ts` | Typed error codes with safe messages |
| `src/modules/holowish/paths.ts` | Areas, containers and strict key layout: `<mediaId>/<generation>/source`, `<mediaId>/<attemptId>/<file>` |
| `src/modules/holowish/store.ts`, `store-azure.ts`, `store-fs.ts`, `store-config.ts` | Storage interface and adapters; configuration that fails closed |
| `src/modules/holowish/upload.ts` | Initiate, chunk, complete, status and cancel services |
| `src/modules/holowish/notify.ts` | Transactional-outbox wake-up interface. No notifier is configured in B2. |
| `src/modules/holowish/cleanup.ts` | Expiry purge, tombstone sweep, tombstone purge, orphan reconciliation |
| `src/modules/holowish/http.ts` | Route helpers: Origin check and auth, exact-length streaming body reader, no-store responses, safe errors |
| `src/app/api/holowish/uploads/route.ts`, `[id]/route.ts`, `[id]/chunks/[index]/route.ts`, `[id]/complete/route.ts` | Route handlers |
| `scripts/holowish-maintenance.mts` | Command-line maintenance (purge-expired, sweep, reconcile, purge-tombstones). Refuses production without `--allow-production`. |
| `tests/holowish-gates-storage.test.ts`, `tests/holowish-upload.test.ts`, `tests/holowish-migration-compat.test.ts` | Tests (59 cases) |

Modified (minimal, existing behaviour preserved):

| File | Change |
|---|---|
| `prisma/schema.prisma` | `MediaKind.HOLO_VIDEO`, enum `HoloMediaStatus`, HoloWish columns on `CardMedia`, models `HoloUploadChunk`, `HoloProcessingJob`, `HoloMediaTombstone`. The verified photo columns become nullable (photos still require them through a CHECK). |
| `src/modules/media/service.ts` | `readMedia`, `attachMedia` and `deleteOwnPending` act on `kind = IMAGE` only. HoloWish media can't be served, attached or deleted through the photo path. `uploadImage` returns the processed dimensions (type narrowing only). |
| `src/modules/cards/service.ts`, `src/modules/scheduling/service.ts`, `src/app/(card)/c/[slug]/page.tsx` | Select `kind` and render media only when it is an IMAGE with dimensions. This narrows types; photo cards render exactly as before. |
| `src/modules/security/rate-limit.ts` | `hit()` takes an optional client (default `db`). This is backward compatible and lets HoloWish counters run inside the per-account lock. |
| `src/modules/retention/policy.ts` | Record descriptions mention HoloWish tombstones, and that published media has no automatic expiry. Rules and timings are unchanged. |

## 4. Migration details (`20261221090000_holowish_media`)

**Expand-only.** It adds an enum value, a new enum, nullable columns and new tables. No data is rewritten.

- The three photo CHECKs (`CardMedia_dimensions_check`, `_size_check` and `_type_check`) are replaced by `CardMedia_image_shape_check`.
  - For `kind = IMAGE` it enforces exactly the old rules, plus `NOT NULL` on the verified columns.
  - It also requires every HoloWish column to be NULL on photo rows.
- `CardMedia_sha_check` is kept.
- Every CHECK is wrapped in `coalesce(…, false)`, so a NULL cannot slip through.
- Verified on a database built from the 29 earlier migrations holding photo cards: the migration applies cleanly and every photo row, blob and attachment is unchanged (section 7).

**Declared vs verified metadata.**
- Client-declared facts go in separate columns: `declaredContentType`, `declaredByteSize`, `chunkCount`.
- The existing verified columns (`contentType`, `width`, `height`, `byteSize`, `sha256`, plus new `durationMs`) must be NULL until READY. Only the worker can fill them.

**`CardMedia_holo_shape_check`** (HoloWish rows):
- declared type is `video/mp4`, `video/quicktime` or `video/webm`;
- declared size is 1 KiB to 50 MiB;
- `chunkCount = ceil(size / 4 MiB)`;
- idempotency key and consent version formats are checked;
- `cardId` may be set only when READY.

Requirements per status:

| Status | Requirements |
|---|---|
| UPLOADING, QUARANTINED, PROCESSING | Verified columns are NULL |
| READY | `video/mp4`, verified dimensions, size and sha256; `durationMs` within 15 000 ms (STANDARD) or 30 000 ms (PREMIUM); `publishedAttemptId` set; `renditions` containing `holo`, `holoLight`, `flat` and `poster` |
| FAILED, REJECTED | A `failureCode` matching `^[A-Z_]{2,40}$`; verified columns NULL |

**Trigger `card_media_guard`** (BEFORE INSERT OR UPDATE):
- HoloWish rows are inserted only as UPLOADING and unattached.
- `kind`, `ownerId` and `id` are immutable for every row, photos included.
- Upload facts, consent and `uploadCompletedAt` are immutable.
- An attached row is never re-pointed.
- READY rows are immutable.
- Allowed transitions only:
  - UPLOADING → QUARANTINED
  - QUARANTINED → PROCESSING or FAILED
  - PROCESSING → QUARANTINED (retry), READY, FAILED or REJECTED
- UPLOADING → QUARANTINED additionally requires the recorded chunks to be exactly `0…n-1`, summing to the declared size.

**ATTACHED is represented by `cardId`.**
- Only READY media can carry a `cardId`, enforced by CHECK.
- The photo `attachMedia` path additionally filters `kind = IMAGE`.
- HoloWish publishing (HW4-B5) therefore needs its own, gated integration.

**`HoloUploadChunk`:**
- Primary key `(mediaId, index)`.
- Trigger `holo_chunk_guard`: the parent must be UPLOADING (read `FOR SHARE`), `index < chunkCount`, and `byteLength` must be exactly the expected length for that index.
- Chunks are immutable.

**`HoloProcessingJob`:**
- One per media (primary key = `mediaId`), so job creation is unique by construction.
- Trigger `holo_job_guard`: insert only for QUARANTINED media of the same `generation`; identity is immutable; `attemptCount` only increases.
- Fields:
  - `attemptId` holds the immutable per-attempt id used in worker output paths;
  - `leaseOwner`/`leaseExpiresAt` provide a database lease for HW4-B3;
  - `notifiedAt` is the outbox for enqueue recovery.

**Immutable generation and attempt ids.**
- `uploadGeneration` (unique UUID) scopes the quarantine object.
- Worker outputs live under `<mediaId>/<attemptId>/…` and are written create-only (`If-None-Match: *`). A stale worker can never overwrite another attempt's verified rendition.
- READY records the winning `publishedAttemptId`.

**`HoloMediaTombstone` and the AFTER DELETE trigger `holo_media_tombstone`.**
- Every HoloWish row deletion, by any path, writes a tombstone in the same transaction:
  - owner cancel, expiry, existing retention jobs;
  - card or user cascade, account deletion.
- The reason is read from the `mawica.holo_delete_reason` setting when it is a valid code, otherwise `deleted`.

**Compatibility.** `prisma migrate diff` shows no drift, either from the migrations or from the live database, against the schema. The existing `tests/auth.test.ts` migration-drift check passes. This migration has been applied only to the local test databases.

## 5. Security controls

| Control | Implementation |
|---|---|
| Fail closed | Uploads and processing open only with the exact value `on`, and never when the resolved environment is production. An unknown `MAWICA_DEPLOY_ENV` value counts as production; unset counts as local only outside a production build. Publishing is the frozen constant `false`. Closed routes answer 404, indistinguishable from a missing route. Storage configuration returns no store for staging or production without an account name, and refuses URLs, connection strings and SAS values in that setting. |
| Authentication and authorisation | Better Auth session is required (401). An exact-Origin CSRF check applies to every mutation (403). Every lookup is `ownerId`-scoped: other accounts get the same 404 as a missing id. Suspended accounts cannot initiate (403). |
| Consent | Must be the current version with `accepted: true`. The server records the version and the server-side timestamp, and both are immutable (trigger). The wording is marked pending privacy and legal review. |
| Input distrust | Strict Zod bodies: unknown fields such as `durationMs` or dimensions are rejected. Declared type and size only bound and account the upload. The first chunk must start with the declared container family's signature (ISO-BMFF `ftyp` or EBML); this is a cheap pre-filter only, and the worker's probe is authoritative. No FFmpeg, AI or decoding runs in the web process. |
| Bounded memory | The chunk body is read as a stream into a buffer of exactly the expected size. It aborts as soon as the body exceeds that size (413), refuses a mismatched `Content-Length`, and refuses short or interrupted bodies (400). The initiate body is capped at 2 KiB. The filesystem commit streams blocks. |
| Quotas | At most 2 pending items per account, serialised by a per-account advisory lock. Atomic windows: 4 initiations per account per hour, 10 per account per day, 20 per IP per day, 300 globally per day. Up to 200 chunk requests per account per hour. Counters run on the initiation transaction inside the lock, so concurrent duplicates spend quota once and refused attempts roll back. Retry-After is returned. |
| Idempotency | An `Idempotency-Key` is required. The same key with the same body (canonical hash) replays the existing upload; the same key with a different body gives 422. The unique index `(ownerId, initKey)` settles races. An identical chunk retry gives 200; different bytes at a recorded index give 409. Completion replays its current state. |
| Chunk integrity | Strict numbering (`0 ≤ index < chunkCount`, canonical decimal); exact length per index, checked both in the app and by trigger. The SHA-256 is recorded, and the block id embeds the index and hash. Content-MD5 is sent to Azure. No writes are accepted after completion, cancellation or expiry (app check plus trigger). |
| Completion | A row lock (`FOR UPDATE`) and a contiguity check run first. The create-only block-list commit follows; on "exists", the blob's size, generation and media id are verified before proceeding. Then QUARANTINED, the unique job and the audit entry are written in one transaction. A failed storage commit leaves the upload UPLOADING, so a retry is safe. |
| Storage | Private containers only. Managed-identity bearer tokens (`IDENTITY_ENDPOINT`/`IDENTITY_HEADER`, resource `https://storage.azure.com/`). No account keys, SAS or public URLs; nothing returns a blob URL to clients. Every write is create-only, and keys are validated against strict patterns before any request. Requests use `redirect: "error"` and a timeout. Errors carry only the operation and status, never tokens or URLs. |
| Privacy in logs and audit | Audit rows record actions `holowish.upload_initiated`, `holowish.upload_completed` and `holowish.upload_cancelled` with `{mediaId}` and a hashed IP. Server logs are generic, with no ids, names or storage details. Every response is `Cache-Control: no-store`. |
| Deletion | See section 6. Access ends at the database commit; blob deletion is durable and retried. |

## 6. Deletion and retention behaviour

- **Phase 1 (database, atomic).**
  - Deleting the row revokes all access immediately: status, chunks and completion answer 404.
  - The trigger writes a `HoloMediaTombstone` in the same transaction, so the obligation to delete blobs cannot be lost.
- **Phase 2 (storage, retry-safe).**
  - `sweepHoloTombstones` claims due tombstones (`FOR UPDATE SKIP LOCKED` plus a 5-minute lease) and deletes the `<mediaId>/` prefix in all three areas. A 404 counts as success.
  - A tombstone completes after **two** successful passes at least 20 minutes apart (longer than a worker attempt). Output written by a late worker or a late chunk after the first pass is therefore also removed.
  - Failures back off exponentially, capped at 6 h, and record `attempts` and `lastErrorCode`.
  - Completed tombstones (opaque id only) are purged after 90 days.
- **Protection while uploading or processing.**
  - Cancellation takes the same row lock as completion. Chunk inserts are refused once the row has left UPLOADING.
  - The job row cascades with the media. A worker in HW4-B3 must re-check row existence and `generation` under its lease before writing READY; the second sweep pass covers anything it wrote meanwhile.
- **Account deletion.**
  - `removePersonalData` and a direct user cascade both write tombstones for every HoloWish item (tested).
  - No change to the account-deletion code was needed: the trigger covers every path.
- **Existing retention jobs.** `UNCLAIMED_MEDIA` and `RETIRED_CARD_MEDIA` delete `CardMedia` generically, so HoloWish rows are covered through the same trigger.
- **Unattached TTL.** 24 h (`expiresAt`); `purgeExpiredHoloMedia` deletes them with the reason `expired`.
- **Published media.** **No automatic expiry.** Attached media lives exactly as long as its card. This needs no owner approval because nothing new was introduced.
- **Orphans.** `reconcileOrphanBlobs` deletes the prefixes of media ids that have no row, once the newest object is more than 6 h old.
- **Soft delete.**
  - With Azure container soft delete enabled (recommended 7 days, to be configured in HW4-B8), deleted blobs stay recoverable by an operator for that period and are then removed permanently by Azure.
  - The customer's access ends at phase 1 regardless.
  - The filesystem adapter deletes immediately.
- **Disabling publishing.** It never affects playback of already-published cards: playback has its own gate (`MAWICA_HOLOWISH_PLAYBACK`, open unless explicitly `off`). Playback itself arrives in HW4-B6.

## 7. API documentation

All responses are `application/json` with `Cache-Control: no-store`. Errors have the shape `{ error, code, …details }`. Every mutation requires a same-origin `Origin` and a session cookie.

| Method and path | Gate | Request | Responses |
|---|---|---|---|
| `POST /api/holowish/uploads` | uploads | `Idempotency-Key: [A-Za-z0-9_-]{16,64}`; JSON `{ tier: "STANDARD"\|"PREMIUM", contentType: "video/mp4"\|"video/quicktime"\|"video/webm", byteSize, consent: { version, accepted: true } }` | 201 new / 200 replay → UploadView; 400 `INVALID_REQUEST` `CONSENT_REQUIRED` (with `consentVersion`) `TOO_SMALL` `IDEMPOTENCY_KEY_REQUIRED`; 401; 403 (Origin, `ACCOUNT_SUSPENDED`); 404 (closed); 409 `TOO_MANY_PENDING`; 413 `TOO_LARGE`; 415 `UNSUPPORTED_TYPE`; 422 `IDEMPOTENCY_KEY_REUSED`; 429 `RATE_LIMITED` + Retry-After |
| `PUT /api/holowish/uploads/:id/chunks/:index` | uploads | `Content-Type: application/octet-stream`; body is exactly 4 MiB (or the remainder for the last chunk) | 204 stored / 200 `{index, replay: true}`; 400 `CHUNK_OUT_OF_RANGE` `CHUNK_LENGTH_MISMATCH`; 404; 409 `UPLOAD_CLOSED` `CHUNK_CONFLICT`; 413; 415 (`TYPE_MISMATCH` on chunk 0); 429; 503 `STORAGE_UNAVAILABLE` + Retry-After |
| `POST /api/holowish/uploads/:id/complete` | uploads | none | 202 UploadView (`QUARANTINED`; also on retry); 404; 409 `UPLOAD_INCOMPLETE` `{missing: [...]}` / `UPLOAD_CLOSED`; 503 |
| `GET /api/holowish/uploads/:id` | none (owner only) | none | 200 UploadView; 401; 404 |
| `DELETE /api/holowish/uploads/:id` | none (owner only) | none | 204; 401; 403; 404; 409 `ATTACHED` |

UploadView fields:
- `id`, `status`, `tier`;
- `declaredContentType`, `declaredByteSize`;
- `chunkSize` (4194304), `chunkCount`, `receivedChunks` (while UPLOADING);
- `expiresAt`, `consentVersion`;
- `failureCode`, `durationMs` (READY only), `attached`.

Status and cancel stay available while uploads are closed, so customers can always see and remove their own media.

**Environment variables.** Every variable is absent by default, which means closed or local-only.

| Variable | Meaning |
|---|---|
| `MAWICA_HOLOWISH_UPLOADS=on` | Opens upload routes (non-production only) |
| `MAWICA_HOLOWISH_PROCESSING=on` | Allows queue wake-ups (non-production only; no notifier in B2) |
| `MAWICA_HOLOWISH_PLAYBACK=off` | Closes playback of published cards (B6) |
| `MAWICA_HOLOWISH_STORAGE_ACCOUNT` | Azure storage account **name**, used with managed identity |
| `AZURE_CLIENT_ID` | Optional user-assigned identity |
| `MAWICA_HOLOWISH_FS_ROOT` | Local development store directory |

## 8. Test results (actually executed, 2026-12-21, Node 22.23.5, local PostgreSQL 17)

| Check | Result |
|---|---|
| `npx tsc --noEmit` (after `next typegen`) | **Pass**, 0 errors |
| `npm run lint` | **Pass**: 0 errors, 3 warnings, all pre-existing in files this change does not touch (`src/modules/billing/finance.ts`, `tests/email-resend.test.ts`) |
| `npm run build` | **Pass**. The four `/api/holowish/uploads…` routes are compiled as dynamic routes. |
| `tests/holowish-gates-storage.test.ts` | **24/24 pass**: gates and production fail-closed behaviour, storage configuration, limits, consent, key layout, Azure adapter against **mocked** REST responses (Put Block, Put Block List create-only 201/412/409/5xx, Put Blob create-only, HEAD, paginated List, Delete 202/404/5xx, identity failure, header injection, traversal), filesystem adapter |
| `tests/holowish-upload.test.ts` | **32/32 pass** against the real routes and database. Covers: gates on every route; 401 and 403 checks; cross-account 404s; Content-Length mismatches, oversized, interrupted and endless bodies; `/api/media` video rejection preserved, and that route can't serve or delete HoloWish media; validation and consent; idempotency including 5 concurrent identical requests; concurrent pending-limit race (6 → 2); hourly quota; concurrent IP-quota race across 24 accounts (exactly 20 succeed); suspension; out-of-order, missing, duplicate and conflicting chunks, including a concurrent conflicting pair; container sniffing; writes after completion, cancellation and expiry; storage failure on putBlock and commit; 5 concurrent completions (one job, one audit row); blob-committed-but-DB-lost recovery and foreign-blob refusal; 4 rounds of simultaneous complete and cancel; outbox re-send and the processing gate; two-pass sweep catching a late write; sweep failure, backoff and retry; expiry purge; orphan reconciliation; account deletion (both paths); database invariants (photo rules, immutability, transitions, chunk trigger, job trigger, READY requirements and duration bounds per tier, attach only when READY); `publishOwnedCard` refusing HoloWish media |
| `tests/holowish-migration-compat.test.ts` | **3/3 pass**. A database is built from the 29 earlier migrations and filled with photo cards; this migration is applied on top. All rows, blobs and attachments are unchanged, photo operations still work, no tombstones are written for photos, and photo CHECK behaviour is identical. |
| Baseline before changes (`tests/media.test.ts`, `tests/api.test.ts`) | 45/45 pass |
| **Full suite `npm test`** | **101 files: 100 pass, 1 fails. 2,138 tests: 2,066 pass, 72 fail.** All 72 failures are in `tests/video-cards-assets.test.ts`. That test asserts the catalogue MP4s are real files, but this fresh worktree holds **Git LFS pointer files** (`git lfs pull` was not run, to avoid an unrequested download). The failure is environmental and unrelated: no file under `public/` and no code that test reads was changed. Every card, wallet, media, publishing, billing, scheduling, retention, account-deletion and migration-drift test passes. |
| Maintenance CLI smoke run (local test DB) | All 4 modes exit 0. Refuses `NODE_ENV=production` without the flag and rejects unknown modes. |

Not executed:
- no live Azure call (by instruction);
- no worker, FFmpeg or AI (HW4-B3);
- no browser or UI test (B2 adds no UI);
- `video-cards-assets` against real LFS content in this worktree.

## 9. Risks and open items

1. **Consent wording** is a draft pending privacy and legal review. A new version string must be issued when it changes; older consents remain recorded.
2. **Uncommitted Azure blocks** from an upload cancelled before completion stay as fragments, never readable through Mawica, until Azure garbage-collects them (≤ 7 days after the last Put Block). List Blobs does not list them by default. Mitigation candidates for HW4-B3/B8:
   - `include=uncommittedblobs` plus verified delete semantics;
   - a short-lived quarantine lifecycle rule.

   Document this in the retention notice.
3. **The stale-attempt cleanup** of live READY media (superseded `<attemptId>/` outputs) belongs to the worker in HW4-B3, which needs a per-object delete. The reconciler removes only whole orphaned media.
4. **Rate-limit counting** in Postgres adds write load per initiation (4 upserts). It is bounded by the quotas themselves.
5. **The 24 h unattached TTL and the 2-item pending limit** are product parameters awaiting owner confirmation (they are constants in `limits.ts`).
6. **`/api/media/[id]` has no Range support**. That is irrelevant here, because HoloWish playback (B6) will use its own delivery path.
7. **The Azure adapter is verified only against documented behaviour and mocks.** Before the first staging use, a staging smoke test with a real managed identity is required (HW4-B8, after approval).
8. **Local toolchain.** Homebrew `node` 26.3.1 is broken on this machine; validation used `node@22`.

## 10. Rollback

- **Code.** Revert the single local commit, or don't merge the branch. Every route is gated closed by default, so code-level rollback is not needed for safety.
- **Database** (only where the migration has been applied; today that is the local test databases only).
  - The migration is expand-only, so the old application keeps working with it applied: photo behaviour is identical and the old code never writes HoloWish rows.
  - A full reverse, if ever needed, is a reviewed down-migration that:
    1. ensures no `HOLO_VIDEO` rows exist (sweep first);
    2. drops the triggers, functions and three tables, then the HoloWish columns and `HoloMediaStatus`;
    3. restores the three original photo CHECKs and the `NOT NULL` constraints;
    4. leaves the `HOLO_VIDEO` enum value in place (PostgreSQL cannot drop enum values without a type rebuild).
- **Storage.** None exists. Containers would be created in HW4-B8 only.

## 11. HW4-B3 readiness recommendation

**GO for HW4-B3 (isolated processing worker) after owner approval.** The prerequisites are in place:

- QUARANTINED media with an immutable generation;
- a unique job row with a lease, attempt and outbox;
- create-only, attempt-scoped output paths;
- database-enforced READY requirements (verified metadata, renditions, tier duration);
- durable deletion.

Conditions to carry into B3:

- The worker claims jobs through the database lease (never trusting queue payloads).
- It re-checks the row and `generation` before each state change.
- It probes with an ffprobe allow-list: container, codec, duration within the tier limit, short edge ≥ 480 px.
- It writes outputs create-only under a fresh `attemptId`, sets READY with `publishedAttemptId` in one statement, and deletes superseded attempts.
- It runs outside the web process with storage roles scoped to processing and published.
- Resolve risk 2 (uncommitted blocks) and confirm the open product parameters (risk 5).

Publishing (HW4-B5), playback (HW4-B6) and Azure provisioning (HW4-B8) remain separately gated and unapproved.
