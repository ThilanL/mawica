# HW5: HoloWish augmented reality

Branch `feat/holowish-hw5-ar`, cumulative from `9e1bd32` (`feat/holowish-hw4-b6`). Worktree `/Users/thilanh/Projects/mawica-holowish-b2`.

**Scope and controls**
- Local only: no push, PR, deployment, Azure resource or shared-database migration.
- No payment, Stripe, pricing or wallet change. `git diff 9e1bd32` is empty for `src/modules/wallet`, `src/modules/billing`, all Stripe code, `next.config.ts` (security headers) and `src/proxy.ts`.
- The main checkout and its payment-gateway work were not touched.

**Status**
- Android WebXR hologram, iPhone/iPad dock preview and the "View in AR" entry point are implemented.
- Validated with unit tests, a mocked WebXR session, a real desktop Chromium browser (detection, unsupported and refusal paths, lazy loading, removed card) and the AR scene rendered in a lab page.
- **No physical-device AR test has been performed.** Nothing in this report claims that AR works on a phone. Section 9 lists what a device pass must check.

## 1. Implementation summary

### Recipient experience

The card works as in B6. Once it is open, a **View in AR** pill sits above the player controls. It is shown only where it can work, and what it does depends on the device's real capabilities (section 3).

| Device | What the button does |
|---|---|
| Android Chrome with ARCore | **View in AR.** The camera opens through WebXR (no app). A gold reticle with a lavender centre finds a table or the floor; "Tap to place your HoloDock". The pearl HoloDock appears at real size, its LED ring sweeps on, the beam opens, and the sender appears above it turned towards the recipient. Their video plays with sound from the reveal cue. Controls: Play/Pause, Sound, Replay, Move. **Exit AR** returns to the card at the same point in the video, in the HoloDock view. |
| iPhone and iPad (AR Quick Look) | **HoloDock in AR.** A dialog first says what this is: "HoloDock in AR (preview). Place the Mawica HoloDock in your room. This preview shows the dock only: your video message can't play in iPhone AR yet, and it keeps playing here on your card." Then Quick Look opens the dock, whose banner reads "mawica. HoloDock preview / Your video message plays on the card / Back to my HoloWish". |
| Computers | The card's QR code: "Scan the code with an Android phone and tap View in AR in Chrome. On iPhone, you can place a preview of the HoloDock." |
| In-app browsers (Instagram, WhatsApp, …) | "Open in your browser for AR", with an Android Chrome intent and Copy link. These are the existing Mawica AR helpers. |
| Phones with no AR | No button. The 3D card is unchanged. |

### New and changed files

| File | Purpose |
|---|---|
| `src/components/cards/holowish/ar.ts` (new, pure) | `AR_UNIT_M = 0.15` m per scene unit; `holoArOffer()` (route + fallback → offer); `nextArState()` state machine; hints; `holoArError()` messages |
| `src/components/cards/holowish/HoloArButton.tsx` (new, client) | Detection, the button, the DOM overlay (hints, Exit AR, controls), dialogs, Quick Look hand-off; **on-tap dynamic imports only** |
| `src/components/cards/premium3d/holowish/ar/session.ts` (new) | WebXR session: `requestSession` first (keeps the tap's activation), hit test, reticle, placement facing the viewer, reveal, video cue, tracking-loss state, visibility pause, Replay / Move, full release on every kind of end |
| `src/components/cards/premium3d/holowish/ar/scene.ts` (new) | The AR scene without XR or React: `createHoloDock({finish:"pearl"})` + `createHoloMaterial`/`createHoloTexture` (the unchanged `mawica.holo.v1` shader) + lavender lens light, scaled to metres, camera-facing person; draws only a stacked `holo*` file |
| `src/components/cards/premium3d/holowish/ar/dock-model.ts` (new) | iPhone dock preview: static dock from the shared geometry, standard materials only, built on the phone into an in-memory USDZ (`blob:`), never uploaded; re-exports the existing `openQuickLook` |
| `src/components/cards/premium3d/holowish/dock.ts` | `DockFinish` `"midnight"` (B6 card, unchanged default) / `"pearl"` (AR); shared `DOCK_PROFILE`, `DOCK_BANDS`, `DOCK_LOGO`, `DOCK_LEDS`; `pointScale` so particles keep their size at metre scale |
| `src/components/cards/premium3d/ar/quicklook.ts` | `openQuickLook(url, banner?)`: optional banner text; the default is the existing one, so existing cards behave the same |
| `src/components/cards/holowish/HoloWishExperience.tsx` | Mounts the button. The card's HoloDock canvas pauses during AR (`enabled={visible && !arActive}`). Entering AR from the simple view switches back to the HoloDock view. The button hides while the message sheet covers it. Development-only `?xr=emulate` |
| `src/app/(card)/c/[slug]/page.tsx` | Passes `slug` (for the QR help) |
| `src/app/globals.css` | `.hw-ar-btn`, `.hw-ar-controls` |
| `src/app/(lab)/lab/holowish-ar/page.tsx`, `premium3d/holowish/HoloArLab.tsx` (new, development only) | The exact AR scene over a stand-in room, pixel probe, disposal check, USDZ export report. Returns 404 in production unless `ENABLE_LAB=1` |
| `tests/holowish-ar.test.ts` (new, 24 tests) | Section 7 |
| `tests/holowish-publish.test.ts` | The SSR markup test passes the new `slug` field |

### Reuse

| Reused element | Where it comes from |
|---|---|
| The HoloDock (geometry, LED ring, beam, particles and official `mawica-mark.png` letters) | `createHoloDock` |
| The hologram shader | `createHoloMaterial` |
| Reveal timing | `revealAt` and `VIDEO_START_S` |
| Person sizing and facing | `personSize` and `faceCamera` |
| AR routing and in-app helpers | Mawica's existing AR routing (`chooseArRoute`), in-app browser helpers (`inAppBrowser`, `chromeIntent`), overlay and dialog styles (`.ar-overlay`, `.ar-hint`, `.ar-close`, `.ar-dialog`) |
| Quick Look launcher and QR code | `openQuickLook` and the card's QR route |
| Video | The **page's own `<video>` element**: one element, one authorised same-origin rendition, the low-bandwidth `holo-light` choice preserved, and the one-player-at-a-time coordinator (`claimPlayback`) respected |

### Folder choice

The AR modules live in `premium3d/holowish/ar/`. The existing architecture guard (`tests/ar-gift.test.ts`) keeps AR code in `ar/` folders, away from page bundles. My first layout put them beside the dock and the guard failed. I moved the files instead of changing the guard, and `tests/holowish-ar.test.ts` adds its own guard: only the button's on-tap `await import()` reaches these modules.

## 2. Design

### Scale

**One scene unit = 0.15 m.** It is the classic tabletop hologram, which reads well on a table or the floor and stays within what phone tracking holds steadily at arm's length.

| Element | Real-world size |
|---|---|
| Dock | 32 cm across, 4.5 cm tall |
| Portrait sender | about 31 cm tall |
| Landscape sender | up to 40 cm wide (`personSize` limits) |

### Finish

AR uses a **pearl-white lacquer** (`#f3eee9`, metalness 0.12, roughness 0.26, clearcoat) with the existing gold metal bands and lens rim. The dark-plum official letters read on it unaltered (the asset's opaque pixels average RGB 79/27/81). The B6 card keeps its midnight-plum dock on the dark stage, so the card page looks exactly as it did.

### Light

- A neutral studio environment (RoomEnvironment) for reflections.
- Warm hemisphere and key lights.
- A soft lavender point light from the lens, scaled for metres.
- The lavender LED ring glow and floor light pool from B6.

### Beam and particles

The B6 beam shader is unchanged. Particles are reduced to 40, and to none with reduced motion.

### Skin tones

The hologram shader is unchanged from B6: no tone mapping, `NoColorSpace`, premultiplied blending.
- Measured on the walkthrough card at the same frame: the AR render of the person averaged RGB (35, 31, 30). The source file's opaque person pixels averaged (26, 22, 20). That clip's subject wears dark clothing.
- The small lift is the hologram rim light. No colour shift is introduced.

### Placement

- The dock is placed at the hit-test pose, turned so its front (the letters) faces the recipient.
- The person turns about the dock's vertical axis towards the camera every frame, so it never goes edge-on.
- It remains a hologram-**style** projection of the recorded 2D video, not volumetric video, as in B6.

### Reveal

Placing the dock starts the reveal: dock, then LEDs, then beam, then the person. The video starts from 0 at `VIDEO_START_S` (2.7 s). With reduced motion the dock appears complete and the video starts at once.

### Controls and instructions

- Instructions, each shown only when needed: "Move your phone slowly to find a table or the floor", "Tap to place your HoloDock", "Point your phone back at the HoloDock".
- Controls: Play/Pause, Sound (when the video has audio), Replay, Move, Exit AR.
- Taps on controls are excluded from placement through `beforexrselect`.

## 3. Capability detection and compatibility

### How detection works

Detection is capability-first, never by user agent alone:
- `navigator.xr.isSessionSupported("immersive-ar")` for WebXR;
- `document.createElement("a").relList.supports("ar")` for Quick Look.

These feed the existing `chooseArRoute()`, which uses the user agent only to tell in-app browsers from computers. `holoArOffer()` then withholds the WebXR hologram after a `decode`, `error`, `context-lost` or `low-performance` fallback: if the card could not play the stacked file well, AR would not either. The simple view ("chosen") still offers AR. The dock preview does not use the video, so it is offered regardless.

### Compatibility matrix

Legend:
- **S** = simulated or unit-tested (mocked capabilities or a mocked WebXR session).
- **B** = executed in a real desktop browser on this Mac.
- **D** = physical device. **No D test has been performed.**

| Browser / device | Expected offer | What was actually tested | Result |
|---|---|---|---|
| Android Chrome (ARCore device) | View in AR: WebXR hologram | S: detection; session request flags; scan → ready → place → reveal → video cue → tracking loss and recovery; Move/Replay; end and disposal; denied permission; no hit-test. B: the real session module loads on tap and fails safely where unsupported | Simulated pass. **Device test outstanding** |
| Android Chrome (no ARCore) | No button | S: detection | Pass (simulated) |
| Android Firefox / Samsung Internet | No button / depends on `immersive-ar` support | S: Firefox detection only | Pass (simulated). Samsung Internet untested |
| Android in-app browsers | "Open in your browser for AR" | S: detection (existing helper tests also pass) | Pass (simulated) |
| iPhone Safari | HoloDock in AR (preview), dock only | S: detection. B: the USDZ builds in Chromium (section 4) | Simulated. **Quick Look not tested on a device** |
| iPad Safari (reports a Mac user agent) | Same as iPhone (decided by Quick Look capability) | S: detection | Simulated |
| Desktop Safari (macOS) | Dock preview if `relList.supports("ar")` is true there, else QR help | S only; **Safari not run** | Untested in Safari |
| Desktop Chrome (Mac) | QR help | B: Chromium in the Claude app pane. `navigator.xr` exists but has no immersive-ar, so the QR help opens with the card's QR code. **Only the QR image was requested; no AR code was fetched** | Pass (browser) |
| Desktop Chrome, forced WebXR (`?xr=emulate`, development only) | Session attempt | B: a real tap gave `NotSupportedError` and the message "This phone can't show AR here. Your HoloWish plays on the card." No XR canvas was created; the card kept playing in the HoloDock view. A script-triggered tap (no user activation) gave the permission message | Pass (browser, refusal paths) |
| Desktop Firefox | QR help | S only | Untested in Firefox |
| Unsupported or old devices | No button; card unchanged | S | Pass (simulated) |

## 4. iPhone and iPad feasibility assessment

**Finding: the personalised colour-and-alpha video hologram cannot be shown in AR Quick Look with the current architecture.**

| Question | Answer and reason |
|---|---|
| Custom shader (stacked alpha) in USDZ? | **No.** Quick Look renders `UsdPreviewSurface` materials. Like Mawica's existing card exports, the file holds no scripts and no custom shaders, so the `mawica.holo.v1` shader cannot run, and alpha cannot be split from the lower half of a frame. |
| Video texture in USDZ / Quick Look? | **Not with our toolchain.** three's `USDZExporter` writes only image textures (checked in its source). Apple's RealityKit supports video materials in native apps, not in a USDZ opened by Safari. Not verified on a device; treated as unavailable. |
| Foreground transparency? | Only through a texture's own alpha channel (PNG), which means a still image, not video. |
| Audio? | Quick Look can play audio embedded in Reality Composer `.reality` files, not in a three-exported USDZ. Not usable for the personalised voice without a native toolchain. |
| Personalised still in Quick Look? | Technically possible: a transparent PNG cut-out of the sender above the dock. **Not done.** It would show a still of the person in the room, which a recipient could easily take for the video hologram. That risks the "static poster as a functioning hologram" problem the brief forbids, and it needs an owner decision. |

### What was built

**HoloDock in AR (preview)**: the official dock alone, pearl finish, LEDs and lens lit, at the same 32 cm scale. It is labelled as a preview on the page and in the Quick Look banner, with the video message staying on the card. It is generated on the phone from shared geometry and handed to Quick Look as an in-memory `blob:` URL.
- In-browser export (Chromium, this Mac): **1.48 MB, 61 ms**.
- Contents: `model.usda`, 11 geometry files and 3 PNG textures (lens, light pool, official letters).
- **No video of any kind.**

### Alternatives (not implemented; each needs owner approval)

1. **WebXR on iOS.** Safari has no `immersive-ar`; visionOS Safari is VR-first. Monitor Apple's support.
2. **A native App Clip or app** (RealityKit video materials with alpha via HEVC-with-alpha, plus spatial audio). This is the only route to the full hologram on iPhone, and the brief excludes it without approval.
3. **A server-side HEVC-with-alpha rendition** played in a native viewer. Same native dependency.
4. **The personalised cut-out still** above. It is feasible, but labelling and the risk of misleading recipients need a decision.
5. **Third-party web-AR SDKs** (camera-based SLAM in the browser). These need raw camera access and usually a subscription; excluded by the brief.

## 5. Privacy and security results

| Control | Result |
|---|---|
| WebXR features requested | `requiredFeatures: ["hit-test"]`, `optionalFeatures: ["dom-overlay"]`. **Never `camera-access`**, depth sensing, anchors or image tracking (asserted in tests). Page scripts get no camera pixels. |
| Permission timing | `requestSession` is the first call after the recipient's tap; nothing is requested on page load. Quick Look opens only after a second, explicit "Open the preview" tap. |
| Network | AR code makes no network calls: no fetch, XHR, beacon, WebSocket or storage (source test). Browser check: entering the AR paths fetched only our own JS chunks and, for the QR help, the card's own `/c/<slug>/qr.png`. |
| Spatial data | Hit-test and viewer poses are used per frame in memory only; nothing about the room is stored or sent. |
| Media | The AR texture is the page's existing `<video>` (same-origin `/api/holowish/media/…`, B5 authorisation). AR code builds no media URL (source test); no Blob URL reaches the page. |
| USDZ | Built on the device; a `blob:` URL that is revoked on the next preview or when the card closes. |
| Headers | Unchanged. Live response header: `Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=(), xr-spatial-tracking=(self)`, with `X-Frame-Options: DENY`, `nosniff`, `strict-origin-when-cross-origin` and HSTS. **No header change was needed or made.** |
| Session end | Every end path runs the same cleanup once: Exit AR, the system back gesture or session end, no hit-test, and unmount. It stops the animation loop, cancels the hit-test source, removes listeners, disposes the scene, reticle, environment and PMREM, then the renderer (with `forceContextLoss()`), and removes the canvas (tests). |
| Removed card | Before removal: card, QR and media returned 200. After `removeCard()`: `/c/<slug>`, `/c/<slug>/qr.png` and `holo`, `holo-light` and `flat` media all return **404**, so AR has nothing to load. |
| Lab | `/lab/holowish-ar` returns 404 in production unless `ENABLE_LAB=1` (test). |

## 6. Performance

### Lazy loading (production build)

| Item | Size | Loaded |
|---|---|---|
| WebXR session code | 15.4 KB chunk | On tap |
| Dock preview and USDZ exporter | Two chunks, 26.3 KB and 21.0 KB | On tap |
| RoomEnvironment | Its own lazy chunk | On tap |

None of these chunks is in the card page's client manifest.

### Card page initial JS

6 files, 160.1 KB raw (41.0 KB gzipped). B6 reported 156 KB, so the button adds about 4 KB (the experience chunk is 8.5 KB gzipped).

### AR scene cost (lab, Chromium on this Mac)

| Stage | Frame rate | Draw calls | Triangles | Textures |
|---|---|---|---|---|
| Full reveal | 60 fps | 16 | 22,792 | 10 |
| Dock rising | 60 fps | 14 | 22,662 | 9 |

The mobile dock profile (fewer lathe and torus segments) is used in AR. This is a desktop figure; phone frame rates are unmeasured.

### Resources

- **During AR:** the card's own HoloDock canvas pauses, so only one 3D scene renders at a time.
- **Disposal check (lab):** a second AR scene was built, rendered, then disposed. Geometries went 18 → 29 → 18 and textures 10 → 14 → 10, returning exactly to baseline. Shader programs went 15 → 23 → 18. My unverified reading: three.js's program cache recompiles the room's lit materials when the extra scene's light changes the light count. Worth a heap check on a device.

### Bandwidth and motion

- **Low bandwidth:** AR uses whichever rendition the card chose (`holo-light` on slow connections), so there is no second download.
- **Reduced motion:** no reveal animation, no particles, no shimmer; the video still starts only after the recipient's taps.

## 7. Tests (actually executed)

### Static checks and build

- `tsc` clean.
- ESLint: 0 errors; 3 pre-existing warnings (billing/finance and the email-resend test).
- `next build` exit 0.

### Full suite

**112 files, 2,287 passed, 1 skipped** (before the final lab-gate test was added; `tests/holowish-ar.test.ts` was then run on its own: 24 passed).

### `tests/holowish-ar.test.ts` (24 tests)

| Area | What the tests check |
|---|---|
| Offers | Android (WebXR); iPhone and iPad (dock preview, iPad via capability despite its Mac user agent); computers (QR); in-app browsers; unsupported phones; no hologram after decode, error, context-loss or low-performance fallbacks |
| Session behaviour | State machine, including tracking loss and recovery; hints; refusal and unsupported messages; real-world scale |
| Mocked WebXR session | Request flags (no camera access); permission refused (nothing created); no WebXR (NotSupportedError); no hit-test (session ended, everything released); scan → tap → placement pose → video reset → video starts at the cue → tracking loss → recovery; reduced motion; Move and Replay; Exit releasing every resource exactly once; the system ending the session; pause when the session is hidden |
| Source checks | No network or storage; no media URLs; the iPhone preview copy is honest and the dock model never touches video; headers unchanged; on-demand loading guard; lab gate |

### Regressions

- Existing Mawica AR suites: `ar-gift`, `ar-support`, `ar-wish`.
- 3D architecture guards: `stage`, `cinema`, `lumi`.
- HoloWish suites: `holowish-publish`, `-recipient-unit`, `-render` and the others.

All pass within the full suite.

### Browser walkthrough (Chromium in the Claude app pane, this Mac)

1. Signed in locally, created a HoloWish from licensed clip `02-waving.mp4`, processed it on the local worker and published it.
2. The card opened in WebGL with the `holo` rendition, and the AR button appeared only after opening.
3. The QR help and the `?xr=emulate` refusal paths behaved as described in section 3.
4. **Bug found and fixed:** when the wish ended, the message sheet covered the AR button. The button now hides while the sheet is open (without ending a session).
5. Lab: hologram drawn and cut out by its alpha. It changed 24.6% of its plane's projected area and **0 pixels outside the plane**; frame rate, colour and disposal as in sections 2 and 6.
6. Removed-card test as in section 5.

### Not executed

- Any physical device.
- Safari, Firefox and Samsung Internet.
- Chrome's WebXR emulator extension (not installed; no unverified extension was added).
- The real WebXR runtime path beyond the request and refusal steps.

## 8. Visual previews for owner review

Generated headlessly to files in `docs/holowish/previews/hw5/` (Chrome over the DevTools protocol, `tmp/hw5/previews.mjs`; no new dependency). Per the standing no-screenshot rule, I did not view them; they are for the owner.

| File | Shows |
|---|---|
| `mobile-01-card-view-in-ar.png` | The open card with the View in AR pill above the controls |
| `mobile-02-ar-unsupported-message.png` | The forced-WebXR refusal message over the card |
| `mobile-03-ar-dock-rising.png` | AR scene (lab stand-in room, not a camera image) at 0.7 s: the pearl dock rising |
| `mobile-04-ar-beam.png` | 2.2 s: LEDs lit, the beam opening |
| `mobile-05-ar-hologram.png` | 6 s: the sender above the dock |
| `desktop-01-ar-qr-help.png` | The desktop QR dialog |
| `desktop-02-ar-hologram.png` | The AR scene on desktop at 6 s |

Not previewable without a device: the reticle and the in-AR controls (they exist only in a live session) and the Quick Look view.

### Live local preview (owner)

```bash
. tmp/hw5/dev.env && npx next dev -p 3020
```

Then open `http://localhost:3020/lab/holowish-ar?media=<HoloWish media id>` (`&t=6` freezes the reveal at 6 s; `&rendition=holo-light` uses the light file). The lab has an "Export iPhone dock preview" button.

## 9. Physical-device test instructions

### Requirements

WebXR needs a **secure context**. A phone browsing `http://<Mac LAN IP>:3020` is not secure, so `immersive-ar` will be unavailable there. Next's dev server may also refuse development assets to non-localhost origins (`allowedDevOrigins`; not tested). Production builds keep every HoloWish gate closed, so they cannot be used for this.

### Android (recommended: USB, no configuration change)

1. Enable USB debugging on an ARCore-certified phone, connect it to the Mac and run:

   ```bash
   adb reverse tcp:3020 tcp:3020
   ```

   `adb` is part of Android platform-tools, which may need installing; ask first.
2. Start the dev server and worker (`tmp/hw5/dev.env`), publish a HoloWish from the Mac, and open `http://localhost:3020/c/<slug>` in **Chrome on the phone**. This is a secure context through the reverse tunnel.
3. Check each of these:
   - (a) "View in AR" shows after "Open your wish";
   - (b) Chrome's AR prompt appears only after the tap;
   - (c) deny it: the permission message shows, and the card keeps working;
   - (d) allow: the reticle finds a table and the floor;
   - (e) tap to place: scale looks like a 32 cm tabletop object, the front letters face you, the dock is level;
   - (f) the reveal sequence, then the video with sound at about 2.7 s;
   - (g) walk round: the person keeps facing you, edges are clean, skin tones natural, no green or black fringes;
   - (h) cover the camera: "Point your phone back…", then recovery;
   - (i) Play/Pause, Sound, Replay and Move;
   - (j) Exit AR and the back gesture: back on the card at the same time position, in the HoloDock view, with no lingering camera indicator;
   - (k) repeat with Settings → Accessibility → Remove animations (reduced motion);
   - (l) a slow connection: `holo-light` is used;
   - (m) note fps, phone temperature and battery drain over 2 minutes.
4. A removed card's link should show 404 and offer no AR.

### iPhone / iPad

These need the card served over HTTPS to the device. Options, each needing owner approval:
- a local HTTPS certificate (for example mkcert) plus `allowedDevOrigins`, which is a config change;
- a staging deployment.

Checks:
1. The button reads "HoloDock in AR".
2. The dialog text is honest.
3. Quick Look opens the dock at 32 cm, pearl finish with legible letters.
4. The banner text is correct and its button returns to the card.
5. The card's video still plays afterwards.
6. Do this on iPhone and on iPad.

Record the device models, OS and browser versions, and the results in the HW6 or validation report.

## 10. Platform limitations

1. **iPhone and iPad cannot show the personalised video hologram** (section 4); only the dock preview is offered.
2. **Android WebXR requires ARCore** and Chrome (or another browser with `immersive-ar`). Samsung Internet is untested.
3. **Hit testing needs textured, lit surfaces.** Glossy or plain surfaces may not be found; the hint stays on "Move your phone slowly…".
4. **No occlusion or real-world lighting estimation.** Neither is requested, to keep permissions and GPU cost minimal; people or furniture in front of the dock will not hide it.
5. **The hologram is a camera-facing 2D projection**, as in B6, not volumetric video.
6. **Autoplay:** the video in AR starts from a call made after the recipient's earlier taps. If a browser still refuses, Play in the AR controls starts it (behaviour on devices unverified).

## 11. Remaining release blockers and carried-forward checks

### New in HW5

1. A physical Android WebXR pass (section 9) and a physical iPhone/iPad Quick Look pass of the dock preview.
2. An owner decision on whether the iPhone dock preview should ship at all, and on any iOS alternative (section 4).
3. Owner visual review of the pearl AR finish (`docs/holowish/previews/hw5/`).
4. Approval of the HTTPS route for iPhone device testing (a local certificate plus `allowedDevOrigins`, or staging).
5. Privacy and terms copy: both already describe AR for cards. Confirm the HoloWish AR description (the browser's WebXR, nothing uploaded) in the owner's legal review.

### Carried forward from HW4-B6 (unchanged; not attempted here)

| # | Check | Notes |
|---|---|---|
| 6 | Native amd64 container validation on Linux CI | |
| 7 | Safari and other browser compatibility for the B6 card | |
| 8 | Genuine iPhone HDR footage through the pipeline | |
| 9 | Physical-device decoding of the stacked H.264 renditions | Also gates AR quality |
| 10 | Owner visual review of B6 | Matte edges and the branded fallback |
| 11 | Real-model integration testing in CI | |
| 12 | Azure staging performance benchmarks | |
| 13 | Final Premium welcome-credit restrictions | Deferred to HW7 |

### Docker and disk

- No Docker builds and no cleanup beyond what was approved.
- The two stopped B6 test containers (`mawica-b6-web`, `mawica-b6-pg`) and their dedicated networks (`mawica-b6-net`, `mawica-b6-edge`) were removed after confirming they were disposable:
  - stopped, unlabelled, no restart policy;
  - no mounts (the Postgres data was on tmpfs);
  - no other containers attached to the networks.
- Volumes: 4 before, 4 after.
- The tagged `b6-https` images are kept.

### Local walkthrough state (git-ignored)

- `tmp/hw5/`: env file, logs and the preview script.
- `storage/holowish-hw5-walk/`: walkthrough media.
- The walkthrough card was removed as part of the removed-card test.
- `docs/holowish/previews/` stays untracked, as in B6.
