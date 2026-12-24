# HW4-B3: Isolated video processing worker (implementation report)

| | |
|---|---|
| Branch | `feat/holowish-hw4-b3` (cumulative; based on HW4-B2 `b87a71d`, which is based on `origin/main` `a64efe10e1aa`) |
| Commit | recorded by `git log -1` on the branch. This report is part of that commit, so it cannot contain the commit's own hash |
| Status | Committed locally only. No push, no PR, no deployment, no Azure resources, no staging/production migration |
| Date | 2026-12-21 |

## 1. Summary

HW4-B3 adds a dedicated media worker that runs outside the Next.js process. It takes a QUARANTINED HoloWish upload and does the following:

1. Claims the job durably, with a fencing token.
2. Downloads the source into a private temporary directory.
3. Checks the real file with a sandboxed FFprobe.
4. Applies the server-side media policy.
5. Normalises the video with a sandboxed FFmpeg.
6. Re-probes and verifies the result.
7. Stores it as an immutable, attempt-specific intermediate.
8. Records the verified facts on the job (stage `NORMALISED`).

The media stays `PROCESSING`. B3 never sets `READY`. The database refuses `READY` unless the job has reached stage `RENDERED`, which only HW4-B4 (segmentation and renditions) will be able to set. Nothing became publishable, and HoloWish publishing remains disabled.

The business direction was followed. The Standard and Premium configurations were kept as they are, for local testing only. No payment, pricing, wallet, credit or Stripe code changed. The Premium-only rule, which excludes HoloWish from the free welcome credit, is still pending as a pre-release item (section 9).

## 2. What was built

| Area | Files |
|---|---|
| Worker process (separate entry point, own image) | `scripts/holowish-worker.mts` (modes `once`, `drain`, `loop`, `selftest`), `src/modules/holowish/worker/worker.ts` |
| Durable jobs, fencing, heartbeats, retries | `src/modules/holowish/worker/jobs.ts`, migration `prisma/migrations/20261222090000_holowish_worker/` |
| Safe FFmpeg/FFprobe execution | `src/modules/holowish/worker/tools.ts` |
| Probe, validation, policy | `worker/probe.ts`, `worker/policy.ts` |
| Normalisation and verification | `worker/normalise.ts` |
| Built-in sandbox self-test | `worker/selftest.ts` |
| Storage: bounded download | `store.ts`, `store-fs.ts`, `store-azure.ts`, `stream-cap.ts` |
| Attempt-scoped paths | `paths.ts` (`<mediaId>/<attemptId>/…`) |
| Orphan and stale-attempt recovery | `cleanup.ts` (`reconcileOrphanBlobs`), `scripts/holowish-maintenance.mts` (`routine` mode) |
| Worker image (not pushed) | `Dockerfile.holowish-worker` (the web `Dockerfile` is untouched and has no FFmpeg) |
| Azure definitions (not deployed) | `infra/holowish/worker.json` |
| Tests | `tests/holowish-worker.test.ts` (31), `tests/holowish-worker-unit.test.ts` (18), updates to `holowish-upload.test.ts` and `holowish-migration-compat.test.ts` |

## 3. Processing pipeline and media policy

**Probe.** FFprobe runs with these settings:
- `-protocol_whitelist file`
- `-format_whitelist mov,matroska`
- input passed as a `file:` URL
- JSON output capped at 1 MiB

Anything FFprobe cannot parse is `MALFORMED_MEDIA`.

**Policy.** Everything is decided from measured facts only. The client-declared duration, dimensions and type are never trusted.

| Check | Rule | Rejection code |
|---|---|---|
| Container | mov family (MP4/MOV) or matroska (WebM), matching the declared type's family | `CONTAINER_MISMATCH` |
| Streams | ≤ 8; at least one video stream | `TOO_MANY_STREAMS`, `NO_VIDEO_STREAM` |
| Video codec | h264, hevc, vp8, vp9, av1 | `UNSUPPORTED_CODEC` |
| Audio codec | aac, opus, vorbis, mp3 (optional) | `UNSUPPORTED_CODEC` |
| Resolution | short edge ≥ 480 px; long edge ≤ 4096 px; ≤ 4096×2304 pixels | `RESOLUTION_TOO_LOW`, `RESOLUTION_TOO_HIGH` |
| Frame rate | ≤ 120 fps | `FRAME_RATE_TOO_HIGH` |
| Duration | ≥ 1 s; ≤ tier maximum + 0.5 s tolerance (Standard 15 s, Premium 30 s, from `HOLO_LIMITS`) | `DURATION_TOO_SHORT`, `DURATION_TOO_LONG` |
| Size | downloaded bytes must equal the size recorded at upload completion | `SIZE_MISMATCH` |

A source within the tolerance is trimmed to the exact tier maximum, and the job records `source.trimmed`.

**Normalisation.** The output is a fixed, safe format:
- H.264 High, yuv420p, constant 30 fps.
- Long edge ≤ 1920 and short edge ≤ 1080. Videos are never upscaled, and dimensions are kept even.
- Rotation is applied to the pixels, and no rotation metadata remains.
- AAC 48 kHz stereo at 128 kb/s, or no audio track if the source had none.
- `+faststart`, with the output size capped (`-fs`, 120 MiB).

Hardening flags:
- `-codec_whitelist` (decoders for the allowed codecs only)
- `-max_pixels`
- `-xerror`
- `-t <tier max>`

Metadata stripping:
- `-map_metadata -1` and `-map_chapters -1`
- `-sn -dn` (no subtitle or data streams)
- `+bitexact` (no encoder or creation-time tags)

The tests confirm that location, title, handler-name and creation-time tags are absent from the output.

**Verification.** The output is probed again. The worker requires h264/yuv420p, the exact target dimensions, no rotation, the expected audio presence, the expected stream count and a duration no longer than the tier maximum. Any mismatch counts as an internal failure and is retried; it is never accepted.

**Intermediate.** The file is uploaded create-only to `holo-processing/<mediaId>/<attemptId>/normalised.mp4` with `{mediaid, attempt, sha256}` metadata. The facts (key, sha256, size, dimensions, duration, fps, audio, source summary, tool timings) are stored as the immutable `intermediate` JSON on the job.

## 4. Security controls

### 4.1 Isolation of media tools
- **Separate process and image.** FFmpeg never runs in the Next.js process. The web image has no FFmpeg, and a test asserts this. The worker is `scripts/holowish-worker.mts`, built from `Dockerfile.holowish-worker` and running as the non-root `node` user.
- **Environment.**
  - Tools start with an empty environment: only `PATH=/usr/bin:/bin` and `LC_ALL=C`.
  - No database URL, managed-identity endpoint or header, proxy or secret reaches FFmpeg, and a unit test asserts this.
  - Binaries are fixed absolute paths (`configuredTools` refuses relative or odd paths).
  - Arguments are passed as a vector, never through a shell.
- **Inputs and outputs.**
  - stdin is closed and stdout/stderr are capped (`OUTPUT_LIMIT`).
  - Each attempt runs in a private `mkdtemp` directory, removed afterwards.
  - The downloaded source is written `0600` with `O_EXCL`.
- **Process control.** Each tool runs in its own process group. On timeout, cancellation or lease loss the whole group gets `SIGKILL`, and a test verifies that child processes die too.
- **Kernel resource limits (Linux).** Every tool is wrapped in `prlimit` with:

  | Limit | Probe | Normalise |
  |---|---|---|
  | `--as` (address space) | 1 GiB | 3 GiB |
  | `--cpu` | 20 s | 900 s |
  | `--fsize` | 1 MiB | the output cap |
  | `--nofile` | 64 | 128 |
  | `--core` | 0 | 0 |

  Limit signals (`SIGXCPU`, `SIGXFSZ`, `SIGKILL`, `SIGSEGV`) are classified as `RESOURCE_LIMIT`. The sandbox can be turned off (`MAWICA_HOLOWISH_SANDBOX=none`) only in local development; `configuredTools` refuses it under staging, production or `NODE_ENV=production`.
- **Timeouts.** Wall-clock limits are 20 s for probe, 5 min for normalise and 15 min per attempt. Timeouts are retried as `PROCESSING_TIMEOUT`.

### 4.2 Restricted network access for media processing
- **Inside FFmpeg.** No network protocol is reachable: `protocol_whitelist=file` and the demuxer allow-list stops HLS, concat, SDP/RTP and similar demuxers from ever loading. Tests feed an m3u8, an ffconcat file and an SDP file pointing at a local HTTP server, plus a playlist disguised behind an `ftyp` box, through both the probe and the whole pipeline. All are refused, and the server records **0 requests**. The self-test also refuses an m3u8 pointing at the metadata address `169.254.169.254`.
- **Container.** The intended run uses `--network none` for local checks. In Azure the worker gets a dedicated internal Container Apps environment on its own subnet. Its NSG allows outbound traffic only to Storage (regional), PostgreSQL inside the VNet (5432), Entra ID, Azure Monitor, Key Vault and the container registries, and **denies Internet** (`infra/holowish/worker.json`).

### 4.3 Durable jobs and fencing (database-enforced)
The migration adds `fence`, `heartbeatAt`, `stage`, `intermediate` and `stageCompletedAt` to `HoloProcessingJob`, plus triggers.

**Claim.** This is the only change allowed without a fence. It requires an absent or expired lease. It must advance `fence` by exactly 1, set a fresh `attemptId` and lease, and increment `attemptCount` by at most 1. It cannot change the stage or the facts.

**Every other worker change** (heartbeat, release, stage, facts, and the job-driven media transitions QUARANTINED → PROCESSING/FAILED and PROCESSING → anything) must run in a transaction where `mawica.holo_fence` equals the row's current fence, with a live lease. A worker whose lease expired or was superseded is refused by PostgreSQL itself, not just by application code. One exception: `notifiedAt`, the outbox field, may change without a fence.

**Stage order.** QUEUED → NORMALISED → RENDERED only. Facts are required at NORMALISED and are immutable once recorded.

**READY.** On top of all the B2 checks, READY needs the fence and `job.stage = 'RENDERED'`.

**Lock order.** Always CardMedia, then the job, the same as cancellation and account deletion, so they cannot deadlock.

### 4.4 Storage
- Each attempt writes only under `<mediaId>/<attemptId>/`, create-only, so a stale attempt can never overwrite the verified output of another attempt.
- On a lost lease the worker deletes its own attempt prefix. The reconciler removes anything left after the grace period.
- Downloads are capped at the size declared at upload completion, enforced both by header and by stream (`byteCap` → 413), and must match the upload generation and media id in the blob metadata.
- Azure access uses managed-identity bearer tokens and `redirect: "error"`. There are no account keys and no SAS tokens or public URLs.
- Logs carry only outcome codes and timings. They never include personal ids, file names, tags or tool output.

### 4.5 Existing controls preserved
- `MAWICA_HOLOWISH_PROCESSING` must be exactly `on`, and processing is always closed in production. The worker CLI refuses to run otherwise. Uploads and publishing gates are unchanged.
- Personal-video rejection on `/api/media` is unchanged: the photo path still refuses video. HoloWish media still cannot be attached through the photo path, and a test now repeats this check on a normalised item.
- All B2 database guards are kept verbatim inside the extended `card_media_guard()`.

## 5. Recovery and lifecycle

| Situation | Behaviour (tested) |
|---|---|
| Worker crash (no heartbeat, no release) | The lease expires (2 min in production, 1 s in tests). The next claim takes the job with `fence+1` as a new attempt. The crashed attempt's files are reconciled away |
| Lease lost mid-attempt (stall) | Tools aborted; nothing written; own outputs deleted; a later attempt succeeds |
| Transient failure (storage, timeout, resource limit, internal) | Media returns to QUARANTINED with backoff (60 s, 5 min, 15 min). After 3 attempts it becomes **FAILED** and a `processing_failed` tombstone is written |
| Exhausted job abandoned by a crashed worker | The next claim makes a recovery claim (not counted as an attempt) and marks the media FAILED (`PROCESSING_FAILED`) |
| Unacceptable media | **REJECTED** (terminal) with the code above, plus a `media_rejected` tombstone; blobs swept |
| Owner cancellation during processing | Cancel deletes the media and job rows and writes an `owner_cancelled` tombstone. The worker's fenced write fails (`lost`), the heartbeat aborts FFmpeg, and late output is removed by the tombstone sweep's second pass |
| Account deletion during processing | Same path through `removePersonalData` (tombstone, job revoked) |
| Orphaned blobs | `reconcileOrphanBlobs` deletes whole prefixes of media that are missing, FAILED or REJECTED, plus stale generations and attempts of live media, keeping the current generation and attempt and any published attempt. It acts only after a grace period (6 h by default) |
| Scheduled maintenance (prepared) | `holowish-maintenance routine` every 10 min (purge expired uploads, then sweep, then purge tombstones), `reconcile` hourly |

## 6. Test results (actually executed, 2026-12-21)

Environment: macOS (Apple M5, 10 cores, 16 GB), Node 22.23.5, PostgreSQL 17 (local test database `mawica_test_holowish_b2`), FFmpeg 9.1 (Homebrew), filesystem store. No Azure: every Azure interaction is a mocked REST response.

| Check | Result |
|---|---|
| `npx next typegen && npx tsc --noEmit` | **Pass** (exit 0) |
| `npm run lint` | **Pass**, 0 errors, 3 warnings (pre-existing, unchanged from B2: `mismatchOutcome`, `_url`, `_init`) |
| `npm test` (full suite) | **103/103 files, 2,187/2,187 tests passed** (160 s) |
| `npm run build` | **Pass** |
| `prisma validate`; `migrate deploy` on the test database; `migrate diff --from-migrations … --to-schema --exit-code` | Pass; applied; **no drift** (exit 0) |
| Migration compatibility (both HoloWish migrations applied on top of existing photo-card data) | 3/3 passed |
| `tests/holowish-worker.test.ts` | 31/31 passed (≈12 s) |
| `tests/holowish-worker-unit.test.ts` | 18/18 passed |
| HoloWish B2 suites with the new guards | 59/59 passed |
| Local `holowish-worker selftest` (sandbox `none`) | `ok: true`. The prlimit address-space check is skipped, because macOS has no prlimit |

The requested test areas map to these tests:

| Area | Tests |
|---|---|
| Valid videos | MP4 with audio and private tags; rotated MOV; VP9/Opus WebM; Premium 16 s; trim of 15.3 s Standard |
| Malformed | randomly corrupted payload, truncated (moov missing), garbage behind an `ftyp` header |
| Unsupported codecs | MPEG-4 Part 2 video; PCM audio (unit); audio-only file |
| Excessive dimensions and durations | 320×240, 4200 px wide, 240 fps, 0.5 s, 16 s Standard |
| External media references | m3u8, ffconcat, SDP, disguised playlist; 0 HTTP requests |
| Process timeouts | normalise with a 5 ms limit → retry, retry, FAILED; process-group kill including children (unit) |
| Worker crashes and retries | crash without release, lease lost before finalisation, exhausted-job recovery, backoff honoured |
| Concurrent claims | 8 parallel claimers on one job (exactly 1 wins); 8 workers over 4 jobs (each claimed exactly once) |
| Stale worker fencing | expired heartbeat refused; finalise → `LeaseLost`; fenced SQL with a stale fence refused for media and job; out-of-order stages and changes to immutable facts refused; READY refused without RENDERED; stale output reconciled, verified output kept |
| Storage failures | download, block upload and commit failures (retried, then FAILED); missing source; size and generation mismatch; oversize by header and by stream (mocked Azure) |
| Cancellation during processing | before finalise; while FFmpeg runs (heartbeat abort) |
| Cleanup and account deletion | tombstone two-pass sweep removes late output; account deletion mid-attempt; reconciler grace period |
| Existing photo cards and billing | full suite green, including all photo, media, wallet, credit and Stripe test files (unchanged) |

**Tests changed, and why.** The B2 test "READY needs verified metadata…" used to move media to PROCESSING and READY with plain unfenced updates. The new invariant forbids exactly that. The test now performs the same READY checks through a real fenced claim, a job driven to RENDERED and fenced updates. It also gains assertions that an unfenced update and a fenced update without RENDERED are both refused. No assertion was weakened or removed. The compatibility test now applies every HoloWish migration in order instead of only the B2 one.

### 6.1 The 72 Git LFS failures: resolved, root cause found

- **Symptom.** B2 ran 2,066/2,138 tests; the 72 failures were all in `tests/video-cards-assets.test.ts`.
- **Root cause.** Reproduced independently. All 72 tracked MP4s (`public/art/cards/video/**`) existed in this worktree only as Git LFS pointer files. `git lfs ls-files` showed `-` for all 72. Git LFS is not installed in the global git config (`filter.lfs.*` unset), so creating the worktree did not convert the pointers into the real files. All 72 objects were already present in the shared local store (`.git/lfs/objects`, 72/72 found). This is a checkout-environment defect, not a product or test defect.
- **Resolution.** `git lfs checkout` with the LFS filters passed per command (`-c filter.lfs.*`, and `lfs.url` pointed at an unreachable address so nothing could be fetched). The output was `72/72, 391 MB | 0 B/s`: local objects only, no network. Afterwards `git lfs ls-files` shows `*` for all 72. With the filters applied, `git status` reports the files as unmodified, and the test file passes unmodified within the full suite.
- **No test was modified.** CI is unaffected, because its workflow already runs `git lfs pull`.
- **Follow-up for the owner (optional).** Run `git lfs install` once on this machine, so future worktrees get real files automatically. I did not change global git config.

## 7. Performance benchmarks

These numbers come from the same machine, measuring probe, policy, normalise and verify end to end as the median of 3 runs. The sources are synthetic `testsrc2` clips at 30 fps with AAC audio. Real camera footage contains more detail and will encode more slowly.

| Source | Source size | Output | Median | Faster than real time |
|---|---|---|---|---|
| 1080×1920 H.264, 15 s (Standard max) | 21.9 MB | 1080×1920, 13.8 MB | **2.02 s** | 7.4× |
| 1080×1920 H.264, 30 s (Premium max) | 43.4 MB | 1080×1920, 27.7 MB | **4.18 s** | 7.2× |
| 2160×3840 HEVC, 15 s (4K phone) | 45.4 MB | 1080×1920, 5.4 MB | **2.42 s** | 6.2× |

Small clips (720×1280, 2–3 s) take 150–410 ms. The resource ceilings leave plenty of headroom: 900 CPU-s and 5 min wall time for normalising, against about 4 s measured.

**Not measured:** throughput inside the Linux container on amd64 Azure hardware. The Container Apps job is sized at 2 vCPU and 4 GiB, which will be slower than this 10-core M5. My estimate, not measured, is 3–6× slower, still well inside the limits. This must be measured in staging (HW4-B8).

## 8. Docker image and Azure infrastructure (prepared, not deployed)

### 8.1 `Dockerfile.holowish-worker`
- Multi-stage build: dependencies, Prisma client, and a runtime closure containing only the worker and maintenance scripts.
- Debian `ffmpeg` and `util-linux` (prlimit), with the build verifying libx264, prlimit and ffprobe.
- `MAWICA_HOLOWISH_SANDBOX=prlimit`, `USER node`, and `CMD` runs `holowish-worker drain`.
- The base image is a build argument (`NODE_IMAGE`) to allow pinning by digest.

**Build status: the local image build did not complete.** The `apt-get` step returned `403 Forbidden: header 'Content-Type' value denied` from `deb.debian.org`: this machine's network filter blocks the Debian mirrors. This is environmental; the Dockerfile itself was not shown to be at fault. As a result:

- The in-container self-test (`docker run --network none --read-only --tmpfs /tmp … selftest`) **was not executed**.
- To cover the Linux sandbox without the image, I checked the exact prlimit argument vector the worker uses (`--as/--cpu/--fsize/--nofile/--core=0`) in a Linux container (`ubuntu:24.04`, util-linux 2.39.3, `--network none`):
  - limits applied as requested (ulimit showed 32768 KB / 2 s / 2048 blocks / 64 / 0);
  - the CPU limit killed a busy loop (exit 137);
  - the file-size limit killed `dd` with SIGXFSZ (exit 153);
  - the open-file limit refused descriptors past the cap.
- A unit test pins the argument vector the worker passes to prlimit.
- **Before HW4-B4 is deployed anywhere,** the image must be built on a network with Debian mirror access (or in CI, ACR Tasks), and the in-container self-test run there.

### 8.2 `infra/holowish/worker.json` (ARM template, never deployed)
- **Parameters.** `environmentName` allows only `staging`. Schedules default to **Manual** (`enableSchedules=false`). `processing` defaults to **off**.
- **Storage account.**
  - `allowSharedKeyAccess: false`, `allowBlobPublicAccess: false`, OAuth by default, TLS 1.2, HTTPS only, infrastructure encryption.
  - Firewall default **Deny**, with only the worker subnet allowed, plus the web subnet if a parameter supplies it.
  - Blob and container soft delete for 7 days.
  - Three private containers.
  - Lifecycle safety net: quarantine and processing blobs are deleted after 30 days. There is **no rule for published media**, so it never expires automatically, as the owner directed.
- **Identities.** Separate user-assigned identities for the worker and for maintenance.
  - Worker: Blob Data **Reader** on quarantine; Contributor on processing and published.
  - Maintenance: Contributor on all three containers.
  - Web (optional): Contributor on quarantine only.
  - Role scopes are individual containers and individual Key Vault secrets, plus AcrPull on the registry. No account keys appear anywhere, and a test asserts this.
- **Network.** A dedicated internal Container Apps environment on a delegated subnet, with an NSG that denies Internet egress (section 4.2).
- **Jobs.**
  - Worker: `drain --max-jobs 2`, every minute when enabled, 2 vCPU / 4 GiB, EmptyDir `/tmp`, 30-minute replica timeout, no retries (the job queue handles retries).
  - Maintenance `routine`: every 10 minutes.
  - `reconcile`: hourly.
  - Secrets are Key Vault references through the identity; none are inline.
- **Validation.** Structural tests only (JSON shape and the security properties above). It was **not** validated with `az deployment … what-if`, because that contacts Azure, which this phase forbids. Bicep is not installed. It uses the same API versions and patterns as the existing `infra/staging/jobs.json`, and expects that environment's existing VNet, Key Vault, registry and Log Analytics workspace.

## 9. Remaining risks and open items

1. **Worker image not built and in-container self-test not run** (section 8.1). This is the highest-priority item before any deployment.
2. **Real-device media corpus.** All tests use synthetic clips, deliberately, so that no customer media is involved. Before release, run consenting staff test footage from current iPhone (HEVC/Dolby Vision HDR, spatial or cinematic) and Android (HDR10+, VFR) devices. HDR sources are normalised to SDR yuv420p without tone mapping, so colours may look washed out. Tone mapping, or rejecting HDR sources, is a B4/B5 decision.
3. **FFmpeg CVE exposure.** Decoding untrusted media remains the main attack surface. It is mitigated by the codec and demuxer allow-lists, the sandbox, the empty environment, the non-root user and the denied egress, but not eliminated. Required: rebuild the image whenever Debian ships an FFmpeg security update, and add an image scan in CI. Seccomp profiles are not configurable on Container Apps.
4. **Azure template untested against Azure.** A `what-if` against staging is required at the deployment phase. The subnet ranges are placeholders that must match the real VNet.
5. **amd64 performance** has not been measured (section 7).
6. **Processing the source at the tier maximum (+0.5 s).** A Standard video of 15.0–15.5 s is accepted and trimmed. Confirm this is the intended experience, or set the tolerance to 0.
7. **Premium entitlement (business).** The rule "HoloWish is a Premium card excluded from the free welcome Premium credit" is **not implemented** (no billing changes were allowed in this phase). It must be implemented and tested before public release, together with the publishing integration (HW4-B5).
8. **Local LFS environment.** `git lfs install` is advisable on this machine (section 6.1).

## 10. Readiness for HW4-B4 (AI segmentation and holographic renditions)

**Ready to build on:**
- A verified, normalised, metadata-free H.264 intermediate with known dimensions and duration, stored at an immutable attempt-specific key, with its sha256 recorded in the job's facts.
- A fenced job model with a reserved `RENDERED` stage. B4 advances NORMALISED → RENDERED under the same fence, writes renditions under its own attempt prefix, and then performs the fenced PROCESSING → READY transition, which the database already checks against all B2 rules.
- The worker framework (claim, heartbeat, abort, retry, reject, recovery, reconcile) and the sandboxed tool runner, both reusable for segmentation and encoding.

**Decisions B4 needs from the owner:**
- The segmentation model and runtime: CPU vs GPU, and in-container ONNX vs a managed service. This choice affects the egress allow-list and the container size.
- Rendition set and formats (holo, holoLight, flat, poster).
- HDR handling.
- Whether B4 runs as a second stage of this worker or as a separate GPU job.

HW4-B3 is complete locally. Waiting for owner approval before starting HW4-B4.
