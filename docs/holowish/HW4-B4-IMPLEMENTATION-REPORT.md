# HW4-B4 — AI person segmentation, video matting and hologram renditions

Branch `feat/holowish-hw4-b4` (cumulative from HW4-B3 `7fd2d80`), local commit only. Not pushed, no pull request, no deployment, no Azure
resources, no shared-database migration. Payment, billing and entitlement code is unchanged, and HoloWish publishing stays disabled.

Date: 2026-12-21. Every number in this report comes from a command that was actually run. Anything not run is marked as not run.

## 1. Summary

- **Model:** MODNet (Apache-2.0 code and weights), run self-hosted with `onnxruntime-node` 1.31.1 on CPU inside the sandboxed worker.
  - The model input is 384 px on the long edge.
  - Clips up to 16 s are matted on every frame. Longer clips use stride 2: model mattes on every second frame, then guided by each real frame.
  - The weights are pinned by Hugging Face commit, byte size and SHA-256. They are verified at image build time and again before every run.
  - No video leaves Mawica's own worker: there is no third-party AI service.
- **Pipeline:** the worker now has a render stage. A NORMALISED job (the verified HW4-B3 intermediate) is processed in this order:
  1. decode, segment, smooth over time and refine edges, all in one streaming, bounded-memory child;
  2. apply the foreground verdict;
  3. produce four renditions (`holo.mp4`, `holo-light.mp4`, `flat.mp4`, `poster.webp`);
  4. verify every rendition authoritatively;
  5. upload create-only under `published/<mediaId>/<attemptId>/`;
  6. record RENDERED and READY in one fenced transaction.
- **Database:** a new migration (`20261223090000_holowish_render`, applied only to the local test database) makes READY impossible unless:
  - the record names the attempt that rendered it;
  - every rendition key belongs to this media and attempt, with a SHA-256 and a size.
- **Performance** at 2 vCPU / 4 GiB in the worker image, with production limits and the prlimit sandbox:
  - 15 s clips: 67–80 s.
  - 30 s clips: 97–110 s.

  Both meet the 120 s target. The fallback target is 300 s.
- **Cost:** about USD 0.006–0.009 of compute per card (Azure Container Apps, Australia East list price), plus job start-up time, which was not measured.
- **HW4-B3 container blocker: resolved.** apt now reaches the same official Debian mirror over HTTPS, and all signature verification is unchanged. The worker image builds, and the container self-test passes all checks under production limits.
- **Not done in this phase:**
  - no amd64 build or benchmark (Azure runs amd64; everything here is arm64);
  - no real iPhone footage (HDR was tested with synthetic HLG and PQ HEVC);
  - no human visual review of the comparison preview (by the standing rule, I validate by numbers only);
  - entitlement and payment wiring were deferred, as instructed.

## 2. Model evaluation and selection

### 2.1 Candidates and licensing (source code **and** weights)

| Model | Weights (pinned) | Code licence | Weights licence | Outcome |
|---|---|---|---|---|
| **MODNet** (ZHKKKe/MODNet; ONNX export `Xenova/modnet`) | `onnx/model.onnx` @ `fa2fa546…`, 25,888,640 B, sha256 `07c308cf…584df9` | Apache-2.0 | Apache-2.0 (upstream README: code, models and demos released under Apache 2.0) | **Selected (production)** |
| MODNet int8 (`model_quantized.onnx`) | same commit, 6,632,188 B, `92e49898…105fee3a` | Apache-2.0 | Apache-2.0 | Rejected: worse quality and slower at 512 px on ARM |
| MediaPipe Selfie Segmentation (general / landscape) | `onnx-community/mediapipe_selfie_segmentation` @ `be49485c…` / `@2497d5be…`, 462,352 B / 462,338 B | Apache-2.0 | Apache-2.0 (the conversion repositories and Qualcomm's model page point to the MediaPipe Apache licence). **Google's model card PDF was not fetched.** Read it before any production use of this model. | Rejected for production: about 2× edge error. Kept as a candidate (fast fallback) |
| PP-HumanSeg 2023mar (PaddleSeg; `opencv/human_segmentation_pphumanseg`) | @`e876e636…`, 6,163,938 B, `552d8a98…ddf24` | Apache-2.0 | Apache-2.0 (PaddlePaddle) | Candidate: best on backlight (see 2.3), poor hair edges |
| BiRefNet-lite fp16 (`onnx-community/BiRefNet_lite-ONNX`) | @`de15b22b…`, 114,538,221 B, `d39b897c…ec402` | MIT | MIT | **Reference only** (quality ground truth). It cannot run within the job's limits: it crashed at 3 GiB address space. |
| Robust Video Matting | — | GPL-3.0 | GPL-3.0 | Excluded: licence incompatible with a closed commercial service |
| BRIA RMBG 1.4 / 2.0 | — | — | Non-commercial or custom licence | Excluded |
| BackgroundMattingV2 | — | MIT | MIT | Excluded: needs a clean background plate, which a greeting-card user cannot supply |

All pins are in `src/modules/holowish/worker/models.ts`. `scripts/holowish-fetch-models.mts` downloads exactly those URLs, streams a SHA-256
under a size cap, and deletes any file that does not match. `verifiedModelPath()` refuses a missing, resized or altered file
(`ModelIntegrityError`). The worker then retries with MODEL_UNAVAILABLE and fails after the render stage's three attempts; it never produces READY.

### 2.2 CPU cost: 2 vCPU / 4 GiB container, ONNX Runtime with 2 threads, median ms per frame

Run in Docker on arm64 with `--cpus 2 --memory 4g --network none`, prlimit address space 3 GiB.

| Model / input | ms per frame | Peak RSS |
|---|---|---|
| MODNet 288×512 | 109.9 | 215 MB |
| **MODNet 224×384** | **64.4** | **169 MB** |
| MODNet 192×320 | 48.4 | 157 MB |
| MODNet int8 288×512 / 224×384 | 149.4 / 46.0 | 246 / 179 MB |
| MediaPipe 256×256 / landscape 256×144 | 2.6 / 1.4 | 97 / 89 MB |
| PP-HumanSeg 192×192 | 8.3 | 104 MB |
| BiRefNet-lite 1024 | crashed under the limits | — |

Model sizes: MODNet 24.7 MiB, int8 6.3 MiB, MediaPipe 0.44 MiB, PP-HumanSeg 5.9 MiB, BiRefNet 109 MiB.

### 2.3 Quality against the BiRefNet reference

The evaluation ran `scripts/holowish-model-eval.mts` over the first 8 s of each clip, comparing every 8th frame to the reference.
- **MAD:** mean absolute alpha error (lower is better).
- **IoU:** intersection over union of the foreground masks (higher is better).
- **edge MAD:** the error measured only in the reference's soft-edge band, i.e. hair and clothing edges (lower is better).
- **flicker:** mean frame-to-frame alpha change where the picture is static, before and after temporal smoothing.

Mean over clips 01–06:

| Model | ms per frame (host) | MAD | IoU | edge MAD | flicker raw → smoothed |
|---|---|---|---|---|---|
| MODNet 512 | 100.2 | 0.037 | 0.910 | 0.114 | 0.0196 → 0.0191 |
| **MODNet 384** | 59.8 | 0.058 | 0.857 | 0.149 | 0.0251 → 0.0245 |
| MODNet int8 384 | 84.3 | 0.173 | 0.495 | 0.299 | 0.0076 → 0.0071 |
| MediaPipe | 3.7 | 0.102 | 0.781 | 0.236 | 0.0232 → 0.0220 |
| MediaPipe landscape | 2.4 | 0.058 | 0.874 | 0.228 | 0.0205 → 0.0192 |
| PP-HumanSeg | 8.8 | 0.069 | 0.872 | 0.241 | 0.0230 → 0.0201 |

Per-clip view (MODNet 384 vs 512, IoU / edge MAD):

| Clip | MODNet 384 | MODNet 512 | MediaPipe landscape |
|---|---|---|---|
| 01 talking, curly hair | 0.995 / 0.092 | 0.995 / 0.078 | 0.981 / 0.124 |
| 02 waving | 0.995 / 0.045 | 0.996 / 0.022 | 0.973 / 0.148 |
| 03 hair in wind (vertical) | 0.980 / 0.108 | 0.981 / 0.097 | 0.953 / 0.219 |
| 04 street-dance group | 0.525 / 0.274 | 0.725 / 0.194 | 0.694 / 0.320 |
| 05 braids, group, neon | 0.803 / 0.213 | 0.865 / 0.181 | 0.856 / 0.275 |
| 06 neon dance | 0.842 / 0.163 | 0.900 / 0.113 | 0.790 / 0.279 |
| 07 backlit silhouette | 0.360 / 0.362 | 0.355 / 0.354 | 0.585 / 0.318 (PP-HumanSeg: 0.794 / 0.331) |
| 08 busy street, 50 fps | 0.899 / 0.1361 | 0.978 / 0.0583 | 0.604 / 0.3066 (PP-HumanSeg: 0.531 / 0.2896) |

The clip 01–06 means above come from the first evaluation run. That run was interrupted before clips 07–09, so 07 and 08 were run separately with
the same settings. Clip 09 has no person, so it has no meaningful IoU and is used for the rejection test instead.

**Why MODNet 384:**
- HoloWish clips are mostly one person filming a greeting. On those (01–03), MODNet 384 is within 0.001–0.015 IoU of MODNet 512 and has roughly half
  the hair and edge error of MediaPipe or PP-HumanSeg. Hair and edges are what make a hologram look cut out, or not.
- 512 costs about 1.7× the inference time. Its gain is mostly on groups (04–06), which are not the primary use case.
- MediaPipe is about 25× cheaper, but its edges are visibly coarser (edge MAD 0.12–0.22 against MODNet's 0.04–0.11 on single subjects).
- int8 was slower than fp32 at 512 px on ARM and much less accurate, so it was rejected.

### 2.4 Known model limitations (measured, not hidden)

- **Strong backlight (07):** MODNet misses most of a backlit silhouette (coverage 0.10 against PP-HumanSeg's 0.42). The clip fails the foreground
  verdict (52 % of frames usable, threshold 60 %) and is REJECTED with `NO_USABLE_FOREGROUND`. That is fail-closed, not a broken hologram, and
  the user can re-film with the light in front. Possible later mitigation: a PP-HumanSeg fallback when MODNet coverage is low. Not implemented.
- **Groups:** every person in the frame is kept; the mask is not limited to one subject. The share of frames with more than one person is recorded
  (`renditions.matte.multiPersonFraction`: 0.45 for 04, 0.22 for 05). Whether to warn about or reject group clips is a product decision for HW4-B5/B6.

## 3. Processing pipeline

```
NORMALISED job (claimed with render enabled, fenced, leased)
  → download the verified intermediate (exact size; attempt, media and SHA-256 metadata must equal the recorded facts; SHA-256 recomputed)
  → matte-child.mjs (sandboxed: runTool "node", empty environment, own process group, prlimit; one FFmpeg decode with three synchronised raw outputs)
       model-input RGB (area downscale) → MODNet (ONNX Runtime, 2 threads)
       → motion-adaptive temporal EMA (strong where the picture is static, immediate where it changes: no ghosting)
       → fast guided-filter upsample, guided by each real full-resolution frame (snaps hair, clothing and edges to image edges)
       → FFV1 lossless grey alpha (piped to FFmpeg; never a frame sequence on disk or in memory)
       → per-frame statistics: coverage, mean alpha, blob count, static-area flicker
  → foreground verdict (≥ 60 % of frames with ≥ 2 % person coverage AND median ≥ 2 %), else REJECTED NO_USABLE_FOREGROUND
  → frame sync: intermediate frames = alpha frames = matted frames, exactly
  → one FFmpeg render (filter graph): holo, holo-light, flat (per-output -frames:v N, shortest=1, metadata stripped, faststart)
  → poster (highest-coverage frame in the middle 80 %; FFmpeg extracts raw RGB in the sandbox, sharp encodes WebP)
  → authoritative verification of all four outputs (§4.4)
  → create-only block uploads to published/<mediaId>/<attemptId>/{holo.mp4, holo-light.mp4, flat.mp4, poster.webp}
  → finaliseRendered: ONE fenced transaction: job NORMALISED → RENDERED, media PROCESSING → READY with the verified facts, lease released
```

**Identity and audio.** Pixels are changed only by scaling, colour conversion and alpha. There is no face or identity change, no generated or
interpolated picture frames, and no speech synthesis. The intermediate's AAC audio track (encoded once by HW4-B3 normalisation, 128 kbit/s,
48 kHz) is copied bit-exact into `holo.mp4` and `flat.mp4`. `holo-light.mp4` re-encodes it to 64 kbit/s AAC. Stride 2 interpolates only the
*matte*, never the picture.

**Memory is bounded.** The child holds a constant number of frames: the current frame, plus at stride 2 one pending frame and one keyframe matte.
Measured child peak RSS is 262–268 MB at 720×1280; the container peak is 546–866 MB, against a 4 GiB limit.

**HDR, HEVC and rotation (iPhone).**
- HLG (`arib-std-b67`) and PQ (`smpte2084`) are detected from the *measured* transfer characteristic.
- Detected HDR is tone-mapped to SDR BT.709 during normalisation with a generated 33³ LUT (`hdr.ts`):
  - the BT.2100 inverse OETF (with the 1000-nit HLG OOTF) or the PQ EOTF;
  - BT.2020 → 709 primaries;
  - 203-nit reference white → 85 % output;
  - a soft knee;
  - gamut desaturation instead of per-channel clipping.
- All outputs are stamped bt709 and verified as bt709.
- HEVC decodes in the sandbox. Display rotation is applied before matting, so a rotated portrait iPhone clip yields a portrait 720×1280 plane.

**Worker integration (fencing preserved).**
- `claimNext(..., { render: true })` also claims `stage = NORMALISED` with media PROCESSING, but only when the worker has an absolute
  `MAWICA_HOLOWISH_MODELS`. Without it, B3 behaviour is unchanged and normalised jobs wait.
- Each stage has its own attempt budget: `normalisedAtAttempt` is recorded in the intermediate.
- A render retry keeps the media PROCESSING; it does not go back to QUARANTINED, because the verified intermediate is the input.
- Error codes:
  - lost lease → nothing is written to the database, and this attempt's `processing/` and `published/` prefixes are deleted;
  - `RenderRejected` → REJECTED;
  - `RenderVerifyFailed` → retry `RENDER_VERIFY`;
  - `ModelIntegrityError` → retry `MODEL_UNAVAILABLE`;
  - tool timeout or limit → `PROCESSING_TIMEOUT` / `RESOURCE_LIMIT`;
  - storage → `STORAGE_UNAVAILABLE`.
- Cancellation and account deletion during rendering revoke the job through the existing tombstone path. The sweep removes quarantine, processing
  and published objects. Failed attempts' renditions are orphaned and removed by the existing reconciler.

**Limits applied to inference** (`render.ts`):

| | Wall clock | CPU | Address space | File size | Open files | Stdout |
|---|---|---|---|---|---|---|
| Matting child | 8 min | 1,800 CPU-s | 3 GiB | 1 GiB | 256 | 1 MiB |
| Render FFmpeg | 6 min | 1,800 CPU-s | 3 GiB | 200 MiB | 256 | 8 MiB |

Every output also carries an `-fs` cap. The child runs with no network (the worker has no Internet egress), an empty environment and a temporary
working directory with mode 0700.

## 4. Rendition format (for HW4-B6): `mawica.holo.v1`

### 4.1 `holo.mp4` — primary hologram rendition (vertically stacked colour + alpha, one H.264 stream)

```
 y = 0 ┌──────────────────────┐
       │  colour plane  W×H   │  RGB premultiplied by alpha (transparent = black; no background pixels are stored)
 y = H ├──────────────────────┤
       │  guard band  W×16    │  black (Y = 16): stops bilinear and chroma-subsampling bleed between the planes
y=H+16 ├──────────────────────┤
       │  alpha plane  W×H    │  alpha as luma, limited range: Y = 16 + 219·α, Cb = Cr = 128 (neutral grey)
y=2H+16└──────────────────────┘
```

- **Plane W×H:** fits within 720×1280 (portrait) or 1280×720 (landscape). Aspect ratio is kept, sizes are even, and smaller sources are never
  upscaled. Typical sizes are 720×2576 (portrait) and 1280×1456 (landscape).
- **Video:** H.264 High, level 4.1, yuv420p, BT.709 primaries, transfer and matrix, limited range, 30 fps CFR, closed GOP of 60 (2 s, no scene-cut
  keyframes), CRF 20, preset veryfast, `+faststart`, bitexact, all container and stream metadata stripped.
- **Audio:** the intermediate's AAC stereo 48 kHz, copied. Its frame count equals the intermediate's, and its duration is within ±120 ms of the
  intermediate (verified).
- **Why vertical stacking (the HW4-B1 proposal, evaluated):** one decoder, one texture, guaranteed colour and alpha frame lock, and H.264 decodes in
  hardware on every target browser. VP9 or HEVC with alpha is not universally decodable, and two separate videos drift. The cost is a taller frame,
  still within level 4.1 (8,192 macroblocks per frame; 245,760 per second at 30 fps, both checked in tests). Premultiplying means a decoder or
  shader that ignores alpha still shows the person on black, never the original background.

### 4.2 `holo-light.mp4` — slow connections and low-end devices

The same layout with the plane fitted within 432×768 (typically 432×1552 total). H.264 Main, level 3.1, CRF 27, AAC 64 kbit/s stereo
48 kHz, the same GOP, tags and frame count as `holo.mp4`.

### 4.3 `flat.mp4` and `poster.webp`

- **`flat.mp4`:** a conventional video for devices without WebGL. Original colour with its background (not premultiplied), plane size, H.264
  High 4.0, CRF 23, audio copied.
- **`poster.webp`:** WebP quality 80 at plane size, at most 400 KB. It is the premultiplied colour frame (person on black) with the highest
  coverage in the middle 80 % of the clip, so no background leaves the worker in the poster.

### 4.4 Verification before RENDERED

Every output is checked before anything is uploaded:
- probe: codec, `yuv420p`, exact dimensions, bt709 tags, 30 fps, duration within ±120 ms, audio present only if expected, tag allow-list;
- exact packet count equal to the intermediate's;
- faststart (`moov` before `mdat`);
- alpha-plane `signalstats`: mean luma = 16 + 219 × the matte's mean alpha, within ±8; chroma ≈ 128; guard band Y ≤ 20;
- poster format, dimensions and size, plus a SHA-256 of every file.

READY records, in `CardMedia.renditions`, the format plus `{ key, sha256, bytes, width, height, … }` for each rendition, along with the matte
model and SHA-256, stride, flicker, median coverage and multi-person share. The media's `width`, `height`, `byteSize` and `sha256` are those of the
`holo.mp4` plane and file (enforced by the trigger).

### 4.5 Notes for the HW4-B6 shader

- Sample the colour at `v = y·H/(2H+16)` and the alpha at `v = (H+16+y·H)/(2H+16)`, for `y` in 0..1. Inset by half a texel at the plane edges.
- The browser converts limited-range YUV to full-range RGB. In the RGB texture, the alpha is therefore simply `.r` (0..1).
- The colour is premultiplied: blend with `ONE, ONE_MINUS_SRC_ALPHA`, or un-premultiply only where α > 0.

## 5. Visual quality corpus

`scripts/holowish-render-corpus.mts` ran the full pipeline: normalise, matte, render and verify. It used 9 licensed Pexels clips (local QA only;
never committed, published or used for training) and 2 synthetic HDR clips. A 440 Hz tone was added to the silent clips to exercise audio
passthrough. The Premium tier was used. Timings were taken on the M5 host with ORT and FFmpeg limited to 2 threads each.

| Clip | Covers | Result | Frames | Median coverage | Static flicker | Multi-person | holo / light / flat / poster |
|---|---|---|---|---|---|---|---|
| 01 talking, curly hair, 1080p, 25 fps | fine hair, speech | READY-eligible | 324 | 0.406 | 0.0010 | 0 | 3.01 / 0.57 / 1.89 MB / 37 KB |
| 02 waving, 1080p | fast hand movement | READY-eligible | 145 | 0.288 | 0.0011 | 0 | 0.78 / 0.22 / 0.48 MB / 8 KB |
| 03 hair in wind, vertical 1080×1920 | moving hair, portrait | READY-eligible | 652 | 0.699 | 0.0013 | 0 | 11.28 / 1.98 / 6.61 MB / 38 KB |
| 04 street-dance group | multiple people, complex background | READY-eligible | 427 | 0.176 | 0.0499 | 0.448 | 5.27 / 1.60 / 6.16 MB / 28 KB |
| 05 braids, group, neon, vertical | braids, coloured lighting, multiple people | READY-eligible | 395 | 0.348 | 0.0328 | 0.222 | 6.30 / 1.53 / 5.30 MB / 31 KB |
| 06 neon dance, vertical 720×1280 | fast motion, coloured lighting | READY-eligible | 172 | 0.206 | 0.0151 | 0 | 1.80 / 0.45 / 1.55 MB / 15 KB |
| 07 backlit silhouette | difficult lighting | **REJECTED** `NO_USABLE_FOREGROUND` (see 2.4) | — | — | — | — | — |
| 08 busy street, 1080p 50 fps | complex background, frame-rate conversion | READY-eligible | 529 | 0.214 | 0.0035 | 0.028 | 4.49 / 1.15 / 4.24 MB / 19 KB |
| 09 forest, no person | no visible person | **REJECTED** `NO_USABLE_FOREGROUND` (correct) | — | — | — | — | — |
| 10 synthetic iPhone-style: HEVC 10-bit, HLG BT.2020, `.mov`, display rotation 90° | HDR, HEVC, rotation | READY-eligible, portrait 720×1280 plane | 145 | 0.289 | 0.0013 | 0 | 0.85 / 0.23 / 0.51 MB / 10 KB |
| 11 synthetic HEVC 10-bit, PQ (HDR10) | HDR10 | READY-eligible | 240 | 0.365 | 0.0020 | 0 | 2.73 / 0.53 / 1.73 MB / 47 KB |

**Findings.**
- **Mask stability:** static flicker on single-subject clips is 0.0010–0.0020, i.e. 0.1–0.2 % mean alpha change per frame where the picture does
  not move. Group and neon clips are higher (0.015–0.05), because people overlap and occlude one another.
- **Audio:** every rendered clip kept its audio track. Frame counts were identical across the intermediate, alpha, `holo`, `holo-light` and
  `flat` (verified per run).
- **Skin tones:** the clips were chosen from their published descriptions to cover different skin tones, hair types (curly, braids, long hair in
  wind) and lighting (daylight, neon, backlight). I did **not** visually inspect any output (standing text-only validation rule). Subjective quality,
  including fairness across skin tones, needs the owner's review of the preview.
- **Synthetic HDR clips:** 10 and 11 were made by re-tagging SDR pixels as HLG or PQ 10-bit HEVC (Homebrew FFmpeg has no zscale). They prove
  detection, tone mapping, HEVC decoding, rotation and bt709 output. They do **not** prove colour accuracy on real iPhone footage: none was
  available, so test with consented real footage in HW4-B5. The tone-mapping maths is checked by unit tests and by the self-test (HLG 75 % grey →
  Y = 220).

**Local comparison preview:** `storage/holowish-preview/index.html`, with clips in subfolders and metrics in `corpus.json`. The folder is
git-ignored, local only, never committed, published or uploaded. Each row shows:
1. the normalised original;
2. the alpha mask cropped from the bottom plane of `holo.mp4`;
3. a canvas hologram-style composite (cyan tint, scanlines, alpha), decoded from `holo.mp4` the way a projection shader would;
4. `flat.mp4`.

## 6. Benchmarks (2 vCPU / 4 GiB)

**Method.** `scripts/holowish-render-bench.mts` ran inside the worker image with:
- `docker run --cpus 2 --memory 4g --memory-swap 4g --network none --read-only`;
- the prlimit sandbox and production limits;
- the work directory on a Docker volume, not RAM;
- `--user root` only so the benchmark could write to that volume.

It runs the full pipeline (probe, normalise, matte, render, poster, verify). CPU seconds and peak memory come from the container's cgroup.
The 30 s and stride-2 runs mounted the current `src/` read-only over the image's copy. The host was Apple M5 (arm64) running Colima, 4 vCPU and
6 GiB for the VM.

| Clip (with audio) | Stride | Total | Normalise | Matte (inference) | Render | Verify | Peak memory | CPU-s | holo / light / flat |
|---|---|---|---|---|---|---|---|---|---|
| portrait 15 s 1080×1920 | 1 | **79.9 s** | 7.6 s | 50.1 s (44.1) | 19.4 s | 2.0 s | 590 MB | 159 | 7.39 / 1.31 / 4.28 MB |
| landscape 15 s 1920×1080 | 1 | **66.6 s** | 5.9 s | 41.9 s (37.2) | 16.7 s | 1.5 s | 546 MB | 132 | 4.04 / 0.78 / 2.49 MB |
| portrait 30 s | 1 | 135.8 s | 13.8 s | 79.2 s (69.9) | 37.8 s | 3.7 s | 866 MB | 270 | 14.34 / 2.56 / 8.30 MB |
| landscape 30 s | 1 | 143.4 s | 11.0 s | 90.3 s (80.3) | 38.4 s | 3.1 s | 570 MB | 286 | 7.92 / 1.54 / 4.89 MB |
| portrait 30 s | 2 | **109.9 s** | 15.1 s | 49.9 s (38.6) | 40.2 s | 3.7 s | 664 MB | 219 | 13.86 / 2.46 / 8.30 MB |
| landscape 30 s | 2 | **97.0 s** | 11.2 s | 47.0 s (36.9) | 35.2 s | 3.0 s | 572 MB | 193 | 8.11 / 1.57 / 4.89 MB |

The poster takes 0.4–0.6 s. Inference cost 83–98 ms per frame at 2 vCPU, versus about 65 ms on the bare M5 host.

**Policy chosen from these numbers.**
- Stride 1 misses the 120 s target for 30 s clips; stride 2 meets it.
- The quality cost of stride 2 was measured against stride 1 on its interpolated frames. Mean alpha difference was 0.006 (hair in wind), 0.008
  (waving) and 0.017 (fast neon dance). The 95th percentile reached 0.039, and the worst single frame 0.070, on fast dance. For scale, MODNet 384's
  own average error against the reference is 0.058.
- Policy: clips up to 16 s use stride 1; longer clips use stride 2 (`renderStride()`). Every measured case is now under 120 s, with full-rate
  matting wherever the budget allows.

**Failure and retry behaviour.** Exercised by the integration tests (§7), with actual results:
- inference timeout → child killed → `retry PROCESSING_TIMEOUT`, media still PROCESSING;
- storage failure during upload → `retry STORAGE_UNAVAILABLE` → next attempt READY → failed attempt's renditions reconciled away;
- tampered weights → `MODEL_UNAVAILABLE` ×3 → FAILED, with the render stage's budget independent of the normalisation stage's retries;
- expired or superseded lease → `lost`, nothing recorded, renditions deleted → a later attempt reaches READY;
- tampered intermediate → `SOURCE_INCONSISTENT`, never READY.

**Remaining optimisation (not needed for the target):**
- the render encode is about 35–40 s for 30 s (three encodes on 2 threads);
- normalisation adds 11–15 s.

Options for later are a faster preset for `holo-light` and fusing normalisation into the render decode.

**Not measured:**
- amd64 (Azure's actual architecture);
- Azure job cold start or image pull;
- runs on real Azure vCPUs (SMT threads, not M5 cores).

Treat these numbers as indicative until a staging benchmark exists.

## 7. Estimated processing cost

Australia East Consumption list prices come from the Azure Retail Prices API (queried 2026-12-21, USD): active vCPU USD 0.000034 per second and
active memory USD 0.000004 per GiB-second. A 2 vCPU / 4 GiB job therefore costs **USD 0.000084 per second of execution**. Jobs pay no request charges.

| Card | Measured pipeline time | Compute | With an assumed 30 s start and pull overhead (not measured) |
|---|---|---|---|
| 15 s (Standard) | 67–80 s | USD 0.0056–0.0067 | USD 0.0081–0.0092 |
| 30 s (Premium) | 97–110 s | USD 0.0081–0.0092 | USD 0.0107–0.0118 |

- **Free grant:** 180,000 vCPU-s and 360,000 GiB-s per subscription per month cover about 800 thirty-second cards a month, but only if nothing
  else in the subscription uses the grant.
- **Not included:**
  - Blob storage for about 15–25 MB of renditions per 30 s card, plus the intermediate until cleanup;
  - egress when cards are viewed;
  - registry storage.

  These are small but unpriced here.

## 8. Tests and validation (actually executed)

| Check | Result |
|---|---|
| `npx tsc --noEmit` | clean |
| `npm run lint` | 0 errors; 3 warnings, all in untouched existing files (`billing/finance.ts`, `email-resend.test.ts`) |
| `npm run build` (Next.js production) | succeeded. The web output contains no ONNX runtime, models or matting code (`.next/standalone/node_modules` has no `onnxruntime*`). |
| `prisma migrate deploy` (local test DB only) + `migrate diff` against the schema | applied; "No difference detected" |
| `tests/holowish-render-unit.test.ts` (new) | 15/15 |
| `tests/holowish-render.test.ts` (new; real database, FFmpeg, models, clips) | 13/13 |
| Full suite | see §8.1 |
| Worker image build (`Dockerfile.holowish-worker`) | succeeded (§9) |
| Container self-test (`--network none --read-only`, 2 vCPU / 4 GiB) | `ok: true`, all checks (§9) |

**New integration coverage (`holowish-render.test.ts`):**
- the render reaches READY with four verified renditions of the attempt, synchronised frame counts, copied audio, and no location, creation or
  Apple tags; still unpublishable, unattachable and immutable;
- without configured or absolute models, nothing renders;
- no person → REJECTED and tombstoned;
- groups are rendered, with the multi-person share recorded;
- tampered weights → MODEL_UNAVAILABLE, with a separate stage budget;
- storage failure → retry, then READY, then orphan cleanup;
- inference timeout → retry;
- an expired lease cannot finalise; a superseded worker cannot record;
- cancellation and account deletion during render delete every object;
- a tampered intermediate is never rendered;
- the database refuses READY with another attempt's or another media's keys, an unknown format, a bad SHA-256, facts that are not
  `holo.mp4`'s, or no fence.

**Existing tests changed, and why (no failure was concealed):**
- `holowish-upload.test.ts`, READY CHECK fixture: its hand-built READY used a random `publishedAttemptId` and empty rendition objects. The new
  READY guard correctly refuses that. The fixture now builds a valid HW4-B4 READY. Every original refusal case keeps its original reason, and two
  assertions were **added**: the B2-era placeholder shape and a foreign attempt are both refused.
- `holowish-worker-unit.test.ts`: the probe facts fixture gained the colour fields, and there are new infrastructure and Dockerfile assertions.
- Model-, clip- and FFmpeg-dependent suites skip with a printed reason when the inputs are absent. CI has no model weights or licensed clips, so
  those suites run only locally or in a future CI job with cached, verified weights.

### 8.1 Full suite

`npx vitest run` on the final code: **105/105 test files and 2,216/2,216 tests passed** (339 s), against the local isolated PostgreSQL 17
(`mawica_test_holowish_b2`), with FFmpeg, the verified models and the clips present, so no HoloWish media suite was skipped.

An earlier full run on the same day had found 2 failures, both caused by this phase:
1. the B2 READY fixture, refused by the new guard as intended (fixed as described above);
2. my own Dockerfile test, which forbade the `Signed-By` keyring assertion (narrowed so the keyring check is now required).

Both were fixed before the final run.

## 9. Container image and HW4-B3 blocker

**Root cause.** The network refuses plain-HTTP apt traffic: `403 Forbidden: header 'Content-Type' value denied`. HTTPS works.

**Resolution.**
- The image now uses `https://deb.debian.org`, the same official mirror. The slim base has no CA bundle, so the bundle is copied from the official
  full image of the same Node release, and installing `ca-certificates` then replaces it.
- apt verifies the signed InRelease files against the image's own Debian archive keyring, exactly as before. The build asserts that the
  `Signed-By` line is unchanged and that no `http://` URIs remain.
- No mirror, key, trust or verification option is added. A test forbids `trusted=yes`, `allow-insecure`, `allow-unauthenticated`, `Verify-Peer` and
  similar options in the Dockerfile.

**Other image changes.**
- Model weights are fetched at build time from the pinned URLs and verified by size and SHA-256; only `modnet` ships, read-only, at `/models`, with
  `MAWICA_HOLOWISH_MODELS=/models`.
- `onnxruntime-node` is included in the lockfile-verified runtime closure.
- Its postinstall CUDA download is skipped (`ONNXRUNTIME_NODE_INSTALL=skip`).

**The same CUDA skip was applied to the web image build and CI.** On linux/x64, onnxruntime-node's default postinstall downloads the CUDA 12
providers from NuGet, which are unpinned and unused. That would have happened in every `npm ci` of the production web image and of CI. The skip
is now in the web `Dockerfile` deps stage and in the `ci.yml` and `security.yml` install steps. The web runtime output never contains onnxruntime.
The web image itself was **not** rebuilt in this phase; the change is a single build-time environment variable.

**Actual results:**
- The worker image built for linux/arm64: 1.58 GB, image `a0d43a8fe253`. apt fetched every InRelease and package over HTTPS, with no warnings or errors, and `modnet` was verified during the build.
- The container runs as the `node` user, with `/models/modnet.onnx` read-only (25,888,640 B). The runtime closure includes the ORT `arm64` and `x64` binaries.
- Container self-test (`docker run --rm --cpus 2 --memory 4g --memory-swap 4g --network none --read-only --tmpfs /tmp … selftest`):
  `ok: true`, sandbox `prlimit`. Every check passed:
  - generate, probe, policy, normalise;
  - refuses m3u8 and ffconcat references;
  - address-space limit fires; timeout kills the process group;
  - **hdr_tonemap** (new): HLG 10-bit HEVC → Y = 220 ± 4;
  - **models_verified** (new);
  - **inference** (new): sandboxed matting child, 60/60 frames, 140 ms per frame;
  - **no_person_rejected** (new).
- Not done: amd64 build, registry push, Azure deployment.

**Infrastructure template** (`infra/holowish/worker.json`, prepared, not deployed): the worker job gains `MAWICA_HOLOWISH_MODELS=/models` and
keeps 2 vCPU / 4 GiB. It already holds a container-scoped Contributor role on `holo-published` and no Internet egress.

## 10. Security and remaining blockers

**Preserved:**
- fencing and leases on every write;
- immutable attempt-specific object paths (create-only uploads, existence plus SHA-256 checks);
- stale workers can neither overwrite nor finalise (database-enforced, and tested);
- the "verify before RENDERED" and "READY only with all invariants" rules (trigger plus CHECK);
- the publishing flag stays off;
- cancellation, retries, cleanup and account deletion protections;
- no third-party AI service and no Internet egress for the worker;
- no storage keys or public URLs;
- the media personal-video rejection on `/api/media` is unchanged;
- no payment, billing or entitlement change.

**Open items and blockers carried forward:**
1. **amd64.** The image was built and benchmarked only for arm64. An amd64 build (x64 ORT binary, Debian amd64 FFmpeg) and a benchmark on Azure
   staging hardware remain to be done; this needs approval for a staging run.
2. **Real iPhone HDR footage.** Only synthetic HLG and PQ re-tags were tested. Test with consented real iPhone 12+ HDR (Dolby Vision / HLG) clips.
3. **Owner visual review** of `storage/holowish-preview/index.html`, including fairness across skin tones and hair edges. I validated by numbers only.
4. **MediaPipe model card:** Google's model-card licence PDF was not read. This matters only if MediaPipe is ever promoted from candidate.
5. **Pexels model releases:** the Pexels licence allows use, but it does not guarantee model releases. The clips stay local QA only.
6. **CI coverage:** CI has no weights or clips, so the render media suites skip there. A CI job with a cached, verified `modnet` would close this.
7. **Backlight and group behaviour** (§2.4): product decisions for HW4-B5/B6.
8. **Entitlement** (HoloWish as a Premium card that excludes the free welcome Premium credit): deferred, as instructed.
9. **HW4-B3 carry-over:** the 72 Git LFS test failures remain fixed locally only with `git lfs checkout`. CI already runs `git lfs pull`.

## 11. Recommendation for HW4-B5 (publishing integration)

1. Keep the publishing flag off by default.
   - Attach only READY HoloWish media to a Premium card, through the existing fenced attach path (the trigger already refuses non-READY media).
   - Wire the entitlement rule (Premium, excluding the free welcome credit) behind the same flag, with owner sign-off on the billing interaction.
2. Serve renditions without public Blob URLs: short-lived, read-only, per-object access (an app proxy or a user-delegation SAS from the web
   identity, scoped to the attempt's keys recorded in READY). Serve `poster.webp` first, then `holo-light` or `holo` by network and device class,
   with `flat.mp4` as the no-WebGL fallback.
3. Before enabling anything:
   - run the amd64 build and the staging benchmark (open item 1);
   - test real iPhone HDR footage (item 2);
   - get the owner's visual review (item 3);
   - add a CI job with verified weights (item 6).
4. Product copy: on `NO_USABLE_FOREGROUND`, tell the user to film one person, front-lit, filling more of the frame. Decide whether group clips get
   a warning.
5. Optional quality work, if the owner wants it after review:
   - 512 px input for clips up to 16 s (budget permitting);
   - a PP-HumanSeg fallback for low-coverage clips;
   - a faster `holo-light` encode.

## 12. Files

**New:**
- `src/modules/holowish/worker/{models.ts, hdr.ts, render.ts, matte-core.mjs, matte-core.d.mts, matte-child.mjs}`
- `scripts/{holowish-fetch-models.mts, holowish-model-eval.mts, holowish-render-corpus.mts, holowish-render-bench.mts}`
- `prisma/migrations/20261223090000_holowish_render/migration.sql`
- `tests/{holowish-render.test.ts, holowish-render-unit.test.ts}`
- this report

**Changed:**
- `src/modules/holowish/worker/{jobs.ts, worker.ts, normalise.ts, probe.ts, tools.ts, selftest.ts}`
- `scripts/holowish-worker.mts`
- `Dockerfile.holowish-worker`, `Dockerfile` (one environment line)
- `.github/workflows/{ci.yml, security.yml}` (install environment)
- `infra/holowish/worker.json`
- `package.json`, `package-lock.json` (`onnxruntime-node` 1.31.1 and its 7 dependencies; only the new entries plus dev-flag corrections)
- `tests/holowish-upload.test.ts`, `tests/holowish-worker-unit.test.ts`

**Local only (git-ignored, never committed):**
- `storage/holowish-models/` (verified weights)
- `storage/holowish-testclips/` (licensed clips with `SHA256SUMS`)
- `storage/holowish-preview/` (comparison preview)
- `tmp/b4/` (scratch, logs, benchmark JSON)
