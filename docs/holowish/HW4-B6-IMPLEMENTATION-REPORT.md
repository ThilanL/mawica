# HW4-B6: Premium HoloWish recipient experience

Branch `feat/holowish-hw4-b6`, cumulative from `3a13442` (`feat/holowish-hw4-b5`). Worktree `/Users/thilanh/Projects/mawica-holowish-b2`.
Local only: no push, PR, deployment, Azure resource or shared-database migration. Every HoloWish production and staging gate stays
closed (re-verified in the production container, section 9). No payment, Stripe, pricing or wallet change: `git diff 3a13442` is empty
for `src/modules/wallet`, `src/modules/billing`, `prisma` and all Stripe code.

Status: implementation complete and validated locally, including all three production images on arm64 against a disposable
database. **Open:** the amd64 builds of the production images, which are not possible on this machine (section 9) and belong on the
CI Linux x64 runner.

## 1. Implementation summary

When a recipient opens the existing share link (`/c/<slug>`), the HoloWish branch of the card page now renders the HoloDock experience
in place of the B5 interim view. No account and no app are needed.

1. **Personalised cover**, poster first:
   - the official Mawica mark at the top (the `Wordmark` component, not restyled);
   - the sender's own poster frame glowing faintly above a gold dock light;
   - "A HoloWish for" and the recipient's name;
   - the single action "Open your wish", plus "Turn your sound on" when the video has audio.
2. **"Open your wish"** (a real user gesture, so sound is allowed) lazy-loads the 3D engine and starts loading the video. It then plays
   the reveal:
   - the dock rises and its LED ring sweeps on (0–1.4 s);
   - the beam opens (1.2–2.3 s);
   - the sender materialises from the bottom up (2.0–3.4 s).
3. **The sender's own video and original voice** start at 2.7 s, while they materialise. "From <sender>" fades in above.
4. **At the end**, the written greeting rises in a panel with "For <recipient>", the greeting, the message and "With love, <sender>",
   with Replay, Close and the full Mawica wordmark.
5. **Controls:** play/pause, seek, sound on/off (only when there is audio), replay, and "Message", which opens the written greeting at
   any time. "Simple view" switches to the branded fallback; "HoloDock view" switches back where that is possible.

Honesty: the copy says "hologram-style" everywhere. The hidden text summary reads "A hologram-style video message from <sender>". The
person is the recorded 2D video on a camera-facing plane; nothing is presented as volumetric.

### New and changed files

| Area | File | What it does |
|---|---|---|
| Page orchestration (client) | `src/components/cards/holowish/HoloWishExperience.tsx` | Phases, video element, rendition choice and switching, decode check, fallbacks, controls, message panel, accessibility |
| Pure logic (unit-tested) | `src/components/cards/holowish/format.ts` | `mawica.holo.v1` plane geometry and half-texel sampling windows, decoded-frame check, rendition and renderer choice, reveal timeline, person sizing, billboard angle |
| 3D scene (lazy chunk) | `src/components/cards/premium3d/holowish/HoloDockCanvas.tsx` | React Three Fiber canvas: camera, lights, environment, OrbitControls, frame pacing, performance guard, context-loss handling, disposal |
| HoloDock geometry | `src/components/cards/premium3d/holowish/dock.ts` | Imperative builder `createHoloDock()`, reusable for HW5 |
| Hologram shader | `src/components/cards/premium3d/holowish/holo-material.ts` | `mawica.holo.v1` stacked-video shader and video texture |
| In-browser fidelity check | `src/components/cards/premium3d/holowish/fidelity.ts` | Compares the shader output 1:1 with the decoded colour and alpha planes |
| Server playback info | `src/modules/holowish/playback.ts` | Verified plane sizes, duration and audio flag for a READY, manifest-verified media item; no keys or hashes |
| Card page | `src/app/(card)/c/[slug]/page.tsx` | Renders the experience; 404 if playback is closed, the media is not `HOLO_VIDEO`, or verification fails |
| Delivery route | `src/app/api/holowish/media/[id]/[rendition]/route.ts`, `src/modules/holowish/delivery.ts` | Generic 503 when authorisation cannot be decided |
| Branded fallback (worker) | `src/modules/holowish/worker/render.ts`, `manifest.ts` | `flat.mp4` composited from the segmented foreground over a Mawica backdrop; the manifest refuses any `flat.mp4` that is not branded |
| Styles | `src/app/globals.css` (`hw-*` classes) | Cover, stage, controls, message panel, mobile, reduced motion |
| Copy | `src/modules/templates/registry.ts`, `src/components/create/holowish/HoloWishCreator.tsx` | "hologram-style"; the creator preview now describes the HoloDock and the simple view |
| Production image | `Dockerfile` | apt over HTTPS to the same official Debian mirrors (section 9) |
| Removed | `src/components/cards/HoloWishInterimCard.tsx` | The B5 interim view, replaced |

### Reuse of HW1–HW3 and HW4-A

The HW1 HoloDock design, HW2 3D prototype, HW3 AI prototype and HW4-A creator assets do not exist anywhere on this machine (searched
again in B6, home directory to depth 5), as already recorded in B1–B5. The HoloDock was therefore designed in B6 from the brief and the
Mawica brand. It reuses the existing platform:
- `premium3d/support.ts` (`probeWebGL`);
- the `premium3d` lazy-loading convention, enforced by the existing guard tests;
- `video/rendition.ts` (stall thresholds, Network Information signals);
- `video/mediaCoordinator.ts` (only one card plays at a time);
- `usePrefersReducedMotion`;
- the `Wordmark` component, the brand PNGs and the `cin-pill` buttons.

## 2. Design

- **Palette (brand tokens):**
  - midnight `#2a1b3d` with deeper plum surfaces;
  - gold `#f4c371` for the dock bands, every fourth LED, the kicker text and the call to action;
  - lavender `#9c7edb` for the beam and the rim light;
  - rose and blush for script accents;
  - ivory for text.
- **Typography:** Fraunces (`font-display`) for the recipient's name and the greeting, the existing script face for "With love", and Jakarta for interface text.
- **HoloDock** (the signature object):
  - a lathe-profiled plum plinth with a clearcoat finish;
  - three gold bands and a smoked-glass top;
  - 48 instanced LEDs that sweep on during the reveal;
  - a projection lens with a gold rim;
  - the official `mawica-mark.png` wrapped around the plinth band at its true aspect ratio, brightening as the LEDs light;
  - a soft contact shadow and a lavender light pool on the floor.
- **Beam:** an open cone with an additive fresnel falloff.
- **Particles:** 120 on desktop or 60 on mobile, slow and sparse, seeded, and none at all in reduced motion.
- **Restraint:**
  - no neon clutter and no technical overlays;
  - the controls sit in one translucent pill at the bottom;
  - shimmer is limited to 3% and the rim glow to 22% of edge alpha, so the effects never hide matte defects.
- **Interaction:**
  - OrbitControls limited to ±54° azimuth, a gentle polar range and a zoom range of 0.62–1.35× the framing, with no panning;
  - disabled during the reveal;
  - the person always turns to face the camera (billboard), so they never disappear edge-on when the dock is viewed from the side.

## 3. Hologram renderer (`mawica.holo.v1`, as documented in HW4-B4)

- **Layout.** The stacked frame is W × (2H + 16): the premultiplied colour plane on top, a 16-pixel black guard band, then the
  limited-range alpha plane. `stackedPlane()` derives H from the decoded frame; `planeSampling()` builds the sampling windows.
- **Orientation.** `VideoTexture` with `flipY=true`, so v = 1 is the top row.
  - Colour: `v_tex = 1 − (1 − v)·H/T`.
  - Alpha: `v_tex = v·H/T`, where T = 2H + 16.
- **Half-texel boundaries.** Each plane is clamped to its own texel centres: colour rows 0.5 to H − 0.5, alpha rows H + 16.5 to
  2H + 15.5, and u half a texel inside the edges. A bilinear tap therefore never reads the guard band or the other plane. The unit
  test checks this for portrait, landscape and light planes, and also checks that colour and alpha stay frame-locked (exactly H + 16
  rows apart).
- **Colour.**
  - The texture uses `NoColorSpace`, and the shader output has no tone mapping and no colour conversion (unit-tested).
  - The decoder's BT.709 YUV to RGB conversion is the only transform, exactly as for a normal video.
  - Blending is premultiplied (`ONE`, `ONE_MINUS_SRC_ALPHA`).
  - The alpha noise floor is 1.2%, so codec noise in the background never glows.
- **Portrait and landscape.** The person's plane keeps the video's own aspect: 2.05 units tall for portrait, 2.7 units wide for
  landscape. The camera frames tall and wide viewports differently (field of view 42° and 34°).
- **Frame synchronisation.** `requestVideoFrameCallback` drives rendering. The frame loop is on demand, so exactly one render happens
  per decoded video frame (a 33 ms timer is the fallback), and the texture is uploaded for that frame.
- **Play, pause, replay and seek** act on one `<video>` element owned by the page. Rendition switches keep `currentTime` and the
  play/pause state, and seeking no longer counts as a network stall (bug found in the walkthrough, fixed).
- **Faces, speech and movement are never regenerated.** The shader only samples the recorded frames.

## 4. Fallbacks and accessibility

| Situation | Behaviour |
|---|---|
| No WebGL | Branded `flat.mp4` with a native video presentation and a soft dock light; three.js is never downloaded |
| WebGL context lost | Switches to the branded fallback at the same playback position |
| Low performance | DPR steps down ×0.8 per slow window; after 3 slow windows, switches to the branded fallback (the recipient can choose "HoloDock view" again) |
| Stacked decode not correct | The first decoded frame of each hologram file is checked: plane size against the verified manifest, black guard band, neutral (non-tinted) alpha, premultiplied background. On failure: branded fallback. Codec support alone is never trusted |
| Hologram file error | `holo` → `holo-light` → branded fallback; if that also fails, the written message is shown |
| Reduced motion | Static 3D dock (no reveal animation, shimmer or particles), video after the tap, all CSS animations off; "Simple view" is available |
| No JavaScript | `<noscript>` native video of the branded `flat.mp4` |
| Screen readers | The whole wish (greeting, recipient, sender, message) is always in the document; labelled controls; `aria-pressed` on sound, `aria-expanded` on Message; the closed message panel is `inert` |

The 3D canvas is `aria-hidden`; the video is its accessible equivalent. Touch targets are at least 44 px.

## 5. Branded fallback rendition (adopted from the HW4-B5 evaluation)

- **Worker.** `flat.mp4` is now composited from the segmented foreground (colour plus matte, matte gamma 1.15) over the generated
  backdrop `mawica-midnight-v1`: a vertical midnight gradient, a soft lavender glow, a faint gold floor light and fine grain (so the
  gradient never bands).
  - The backdrop is identical on every frame (tested).
  - The original background pixels never enter the graph.
- **Manifest.** A `flat.mp4` slot must declare `background: "branded"`, or verification refuses the whole media item (tested both ways).
  Media rendered before B6 therefore no longer verifies; that was local test data only.
- **Leak check on a real render** (the 12 s portrait walkthrough clip). Wherever the matte marks background (22–30% of the frame):

  | Sample | Branded file vs Mawica backdrop (mean / p99, 0–255) | Branded file vs original footage (mean) |
  |---|---|---|
  | t = 1 s | 1.64 / 13.3 | 170.3 |
  | t = 4 s | 2.10 / 28.0 | 167.6 |
  | t = 7 s | 1.28 / 7.0 | 166.7 |
  | t = 10 s | 2.23 / 24.7 | 169.5 |

  Pixels closer to the original than to the backdrop: 0.00–0.20%, all at the matte boundary, where the matte itself is soft.
  **The original background is not exposed.**
- **Hair and edges.** `docs/holowish/previews/b6/edges-t3s-…png` and `edges-t9s-…png` composite the real segmented foreground (correctly
  un-premultiplied) over midnight, ivory and lavender side by side, from the hair-in-wind clip, the hardest of the licensed test
  clips.
  - These need the owner's visual judgement. Automated tests prove the absence of leaks, not the aesthetics.
  - Edge handling is deliberately restrained: a mild matte gamma and a faint rim on the hologram only, no blur, glow or vignette to hide defects.

## 6. Visual previews for owner approval

Twelve recipient screenshots and two edge composites are in `docs/holowish/previews/b6/`. They were captured headlessly from the
worktree's dev server, from the real published portrait card. They were not used for automated validation; all validation was text,
DOM and pixel statistics.

| File | State |
|---|---|
| `desktop-01-cover.png`, `mobile-01-cover.png` | Cover |
| `desktop-02-reveal.png`, `mobile-02-reveal.png` | 1.5 s into the reveal (dock and LEDs) |
| `desktop-03-hologram.png`, `mobile-03-hologram.png` | Sender projected, video playing |
| `desktop-04-message.png`, `mobile-04-message.png` | Written greeting panel |
| `desktop-05-branded-fallback.png`, `mobile-05-branded-fallback.png` | No-WebGL branded fallback |
| `desktop-06-reduced-motion.png`, `mobile-06-reduced-motion.png` | Reduced motion (static dock) |
| `edges-t3s-midnight-ivory-lavender.png`, `edges-t9s-…png` | Hair and edge review |

The headless capture used Chrome's GPU path on this Mac (desktop 1440×900; mobile 390×844 at 2×). The previews are not committed (14
binary files, about 7 MB); they stay in the worktree for review.

### Live local preview (owner)

```bash
cd /Users/thilanh/Projects/mawica-holowish-b2
. tmp/b6/dev.env && npx next dev -p 3020                                          # terminal 1
. tmp/b6/dev.env && npx tsx --conditions=react-server scripts/holowish-worker.mts loop   # terminal 2
```

Then open `http://localhost:3020/create`, sign in with any `@example.test` address (the code is written to `tmp/b6/outbox.jsonl`),
choose HoloWish, add a video, preview, publish, and open the card link.

Development-only URL flags, ignored in production builds:
- `?renderer=fallback` (branded fallback);
- `?motion=reduced` (reduced motion);
- `?rendition=light` (start on `holo-light`).

Note: the full regression suite truncates this test database, so the two walkthrough cards no longer exist; publish a new one.

## 7. Desktop and mobile validation (actually executed)

Browser: the Claude desktop app's built-in Chromium browser pane against the worktree dev server (`localhost:3020`, worktree database
`mawica_test_holowish_b2`). **Not** the main checkout.

| Check | Result |
|---|---|
| Sign-in | Local test account, local outbox code |
| Portrait upload (720×1280 source, 12 s, AAC audio) | Normalised in 1.3 s; rendered (matte 17.4 s, inference 13.5 s, render 3.2 s) |
| Creator preview and local publish | Pass |
| Cover before the tap | Only `poster.webp` requested; no three.js, no video (`preload="none"`, no `src`) |
| Open, reveal and playback | 3D chunk loaded on tap; held at frame 0 until the sender appears, then played unmuted to the end (11.97 s); ended phase opens the message |
| Stacked decode (real H.264 High, level 4.1) | 720×2576 decoded; first-frame check `ok` (coverage 0.65) |
| Fidelity, paused frames (portrait 720×1280 plane) | Shader output vs decoded planes: mean 0, p99 0 (t = 3, 6.5, 9.5 s); near-transparent residue ≤ 15/255 |
| Fidelity while playing | Mean 0.15–0.54, p99 ≤ 4 (the frame advances between capture and readback) |
| Frame pacing (pane visible) | 120 video frames in 4 s, 0 dropped; canvas at 29 fps, matching the video; rAF 60 Hz |
| Controls | Play/pause, mute/unmute (`aria-pressed`), seek, replay, Message toggle (`aria-expanded`) |
| Seek during playback | Stays on `holo` (before the fix, a seek counted as a stall and dropped to `holo-light`) |
| Landscape upload (1280×720, 10.8 s, audio) | Rendered in 17 s; 1280×1456 decoded; plane 1280×720; check `ok`; paused fidelity mean 0, p99 0 |
| Mobile 375×812 (emulated) | No horizontal overflow; "Open your wish" 224×52 px; canvas full screen; controls at the bottom; seek 126 px; DPR capped at 1.5 |
| Reduced motion (`?motion=reduced`) | `webgl-static`, reveal complete at once, video starts immediately, CSS animations `none` |
| Branded fallback (`?renderer=fallback`) | `flat.mp4` plays with sound; three.js never requested; corners are the midnight backdrop |
| Removed card | `removeCard()` on the landscape card: card page 404; `poster`, `holo`, `holo-light` and `flat` all 404 for Range GET and HEAD, `no-store`, no `content-range` |
| Existing card | A new Magical Christmas Tree card was published and rendered (3D canvas, greeting, controls) |

Bugs found in the walkthrough and fixed:
1. A seek was treated as a network stall and downgraded the rendition.
2. Playing again after the end left the experience in the "ended" phase.
3. On mobile, the closed message panel made the root scrollable, and the 3D scene opened shifted 219 px up (`overflow: clip`).
4. The seek bar was 57 px wide on narrow screens.
5. The fidelity check could read a texture one frame behind.

### Not executed (identified honestly)

- **Physical devices:** none. No iPhone, iPad or Android phone was tested; "mobile" above is viewport emulation in desktop Chromium.
- **Other browsers:** Safari (macOS and iOS), Firefox and Samsung Internet were not tested. Stacked-video decoding (720×2576 and
  1280×1456 at H.264 level 4.1) and `requestVideoFrameCallback` must be checked there. Firefox lacks `requestVideoFrameCallback`; the
  33 ms timer fallback is implemented but not exercised.
- **Real slow networks:** the stall-switch logic is unit-tested and the light rendition was played, but no throttled or real 3G
  session was run.
- **A real `prefers-reduced-motion` OS setting:** the browser pane cannot emulate it, so the development-only flag stands in. The
  same state drives both the 3D scene and the CSS (`.hw-still`), and the CSS also has its own media query.
- **Context loss, low-performance fallback and the decode-failure fallback** are implemented and covered by pure-logic tests; they were
  not forced in a browser.
- **Real audio output:** sound was checked as `muted=false` with an AAC track playing; no audio capture was made.

## 8. Performance

| Measure | Value |
|---|---|
| Card page initial JavaScript (production build) | 6 files, 156 KB; **contains no three.js and no HoloDock code** (checked against the build's client manifest) |
| HoloDock chunk | 15.9 KB, loaded on "Open your wish", together with the existing shared three.js chunks |
| First media request | `poster.webp`, about 31 KB |
| Renditions, portrait 12 s | `holo` 2.65 MB (3.26 Mb/s, 720×2576), `holo-light` 0.56 MB (0.67 Mb/s, 432×1552), `flat` 1.70 MB |
| Renditions, landscape 10.8 s | `holo` 4.87 MB (1.97 Mb/s, 1280×1456), `holo-light` 1.00 MB (0.41 Mb/s, 768×880), `flat` 2.33 MB |
| Rendition choice | `holo-light` first on Save-Data, 2G or ≤ 2 GB device memory; `holo` otherwise; two stalls or one stall over 2 s switches to `holo-light`, keeping the position |
| Scene cost | 16–17 draw calls; 22.9k triangles on desktop, 17.4k on mobile; 10–11 textures |
| DPR cap | Desktop 1.75, mobile 1.5, stepping down under load |
| Rendering | On demand: one frame per decoded video frame (about 30 fps), idle when paused; stopped while the page is hidden (the video also pauses) |
| Disposal | Geometries, materials, textures and the render target are disposed on unmount; on leaving, the video is paused, its `src` removed and `load()` called |
| Worker render time (Apple M-series, local) | Portrait 12 s: about 34 s; landscape 10.8 s: about 28 s |

## 9. Docker validation

### Production `Dockerfile`: apt over HTTPS (separately reviewable change)

- **What changed.** Two new stages precede `tls-base`:
  - `ca-bundle`: the official `node:24-bookworm` image, used only as a source of Debian's CA bundle;
  - `apt-https`: the unchanged official `node:24-bookworm-slim` image, plus that bundle, with `deb.debian.org` switched from `http` to
    `https`. The build fails if any `http://` source remains, or if the archive-keyring `Signed-By` line is missing.

  `tls-base` now builds on `apt-https`.
- **Unchanged:**
  - mirrors, keys and apt verification settings (no `trusted=yes`, no insecure flags);
  - the `runner` and `jobs` stages, byte for byte (`WORKDIR /app` first, so `/app` stays root-owned, and `USER node`);
  - the database network protections and the database guard.
- **Evidence from the build.** `InRelease` was fetched over HTTPS for bookworm, bookworm-updates and bookworm-security, and the
  packages came from `https://deb.debian.org`. `openssl 3.0.22-1~deb12u2` and `ca-certificates 20250419~deb12u2` were installed, with
  apt's signature verification intact.
- **Guard test updated, deliberately (please review).** `tests/pg2d-container-images.test.ts` asserted that `tls-base` comes directly
  from the slim image and contains no `COPY`. It now asserts the new structure at least as strictly:
  - `tls-base` comes from `apt-https`;
  - `apt-https` comes from the same official slim image, and its only `COPY` is the CA bundle, from `ca-bundle`;
  - `ca-bundle` comes from the official full image of the same release, and nothing runs in it;
  - the `http`→`https` rewrite, the "no `http://` left" check and the keyring check are present;
  - no insecure apt option appears, and `apt-https` installs nothing.

  It was not weakened to pass.

### Images built (native arm64, from the committed `Dockerfile`, no workarounds)

| Target | Image | Result |
|---|---|---|
| `runner` (web) | `mawica-web:b6-https` | Built. User `node`; `/app` root:root 755; app files `node`-owned; `CMD node server.js` |
| `migrate` | `mawica-migrate:b6-https` | Built. User `node`; OpenSSL 3.0.22; CA bundle present; both apt sources `https://` |
| `jobs` | `mawica-jobs:b6-https` | Built. User `node`; `/app` not writable by `node` |

### Container integration (isolated disposable database)

The test used an internal Docker network `mawica-b6-net` and the official `postgres:17-alpine` from the same ECR Public mirror, with
data on tmpfs and a random password. Only the web port was published, on 127.0.0.1:18080. Neither the local Postgres cluster nor the
database guard was changed.

| Step | Result |
|---|---|
| `migrate` image | All 32 migrations applied |
| `web` image (`--cpus 1 --memory 1g`) | `/api/health` → 200 `{"status":"ok"}`; `/` and `/create` → 200; `/create` contains no HoloWish; `POST /api/holowish/uploads` → 404; unknown media, invalid id and invalid rendition → 404; memory about 185 MiB |
| Database stopped | Media GET with Range → **503** "Service unavailable", `no-store`, `Retry-After: 30`, no `content-range`, no bytes; `/api/health` → 503. **The B5 finding (500) is resolved** |
| `jobs` image (after the approved image cleanup) | Module graph loads and connects; bad usage → usage message, exit 2; `finance-report --manual` → **refused by the existing billing safety gate** (`PRODUCTION_BUILD`, fail-closed as designed; not bypassed). The first attempt had failed with `ENOSPC` while the Docker disk was full |
| amd64 builds | **Not attempted.** (1) Only 3.1 GB remains on Colima's Docker disk, less than one amd64 build needs, and running out again would fill it. (2) The unchanged production runner stage places `WORKDIR` directly after `FROM`; B5 showed that this machine's classic builder (no buildx) fails on exactly that in cross-platform builds, and unreviewed workarounds are excluded. Run on the CI Linux x64 runner (`container-validation.sh`) |

Observation outside B6's scope, not changed: with the database stopped, the existing card page (`/c/<slug>`, all card types) answers
404 instead of a temporary-unavailability response.

### Docker storage (owner-approved cleanup, 2026-12-22)

The classic builder kept the intermediate stages of the three B6 builds as untagged images, created 2026-12-22 between 08:12 and 08:14.
After the owner's approval, exactly these six were removed by ID, each first confirmed untagged and used by no container (listed sizes
include shared layers). Colima's Docker disk went from 0 to 3.1 GB free (35 of 40 GB used):
- `dc6ba6ab7411` (2.92 GB)
- `44e70172915e` (4.89 GB)
- `33e447e3deef` (2.92 GB)
- `b6b2933e109c` (3.02 GB)
- `2b6bd1b35f19` (1.30 GB)
- `df3fe44520e5` (4.89 GB)

No other image, container, volume or the Colima disk was touched. Stopped B6 test containers `mawica-b6-web` and `mawica-b6-pg`, and
networks `mawica-b6-net` and `mawica-b6-edge`, were left in place.
Older untagged images of uncertain ownership are preserved. Host disk: 30 GB free after the approved Xcode cache cleanup (it was
175 MB).

## 10. Security and regression results

| Check | Result |
|---|---|
| Full suite (`vitest run`) | **111 files, 2,264 passed, 1 skipped** (the existing superuser-only test), 0 failed, 300 s |
| `tsc --noEmit` | 0 errors |
| ESLint (whole repository) | 0 errors; 3 pre-existing warnings in files B6 does not touch (`src/modules/billing/finance.ts`, `tests/email-resend.test.ts`) |
| Production build (`next build`) | Exit 0; routes include `/c/[slug]` and `/api/holowish/media/[id]/[rendition]` |
| New tests | `holowish-recipient-unit.test.ts` (9: geometry, half-texel windows, shader contract, decode check, rendition and renderer choice, reveal, sizing); `holowish-branded-fallback.test.ts` (2: no original-background pixel, stable backdrop, holo unaffected) |
| Extended tests | `holowish-publish.test.ts`: branded-flat requirement (2 refusals), **503 when the database cannot decide access** (owner, anonymous, every rendition, HEAD, random id; body exactly "Service unavailable"; 200 again after recovery), the experience markup (poster first, no `holo.mp4` before the tap, hologram-style copy, message always present, no autoplay, no storage URL), and playback info without keys or hashes |
| Architecture guards | three.js stays inside `components/cards/premium3d` (the HoloDock scene lives in `premium3d/holowish/`) and is reached only through a dynamic import |
| Preserved protections | Ownership, publication status, moderation, removal, deletion, Range handling, personal-video rejection on `/api/media`, and same-origin delivery only (no Blob URLs) are unchanged and covered by the B5 suites, which all pass |
| Gates | Uploads, processing and publishing stay closed in production builds (re-verified in the production container) |

## 11. Outstanding limitations

1. **Not tested:** Safari, iOS, Firefox, Android and all physical devices (section 7). This is the main remaining risk for stacked
   H.264 at 720×2576 on older mobile decoders. The decode check falls back safely, but how often the fallback triggers is unknown.
2. **Docker:** the amd64 builds need the CI Linux x64 runner (section 9). Colima's Docker disk has only 3.1 GB free.
3. **Matte quality** is that of the B4 pipeline; the edge previews need the owner's visual review.
4. **Card page during a database outage** answers 404 (pre-existing, all card types).
5. **`THREE.Clock` deprecation warning** from React Three Fiber in the browser console (library-internal, harmless).
6. **The Premium-category entitlement** (excluding the free welcome Premium credit) is deliberately not implemented; it belongs to the
   later approved entitlement phase.

## 12. Readiness for HW5 (AR)

Ready to start once B6 is approved. The scene is built from imperative, framework-independent pieces:
- `createHoloDock()` returns a group, beam, `update()` and `dispose()`;
- `createHoloMaterial()` and `createHoloTexture()`;
- `faceCamera()`, `personSize()` and `revealAt()`.

An AR session can place the same dock and person and drive them from its own camera. The `DOCK_TOP` constant and the unit-sized scene
(the dock is about 2.1 units wide) make real-world scaling a single factor. No AR code was written in B6.

Recommended before or alongside HW5:
- Safari/iOS and Android device passes of the B6 experience;
- the amd64 image builds on the CI Linux x64 runner.
