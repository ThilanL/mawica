# Mawica public asset licensing register

Prepared 2026-12-08 from the working tree of `feature/stripe-e2-sandbox-integration`. It re-checks and extends the asset findings of `MAWICA-PUBLIC-LAUNCH-READINESS-REPORT.md` (B7a, B7b, B7c).
- **Visual review board:** `docs/asset-review/index.html`. Open it locally; it previews every file by relative path.
- **Not legal advice.** This records evidence that exists in the repository and what is still missing.
- **AI-generated is not the same as cleared.** It does not mean the owner holds rights or permissions.

## 1. Scope and method

**Scope.** 98 files are in scope:
- every file under `public/` (95 files);
- `src/app/icon.png`, `src/app/apple-icon.png` and `src/app/favicon.ico`.

It also covers assets that are not files in `public/`:
- the three `next/font/google` families;
- the Sketchfab and Poly Haven sources in `assets-src/`;
- the procedural card scenes (code).

**"Referenced?"** means a path grep of `src/` (and `next.config.ts`).
- Values that `src/content/*` defines but that no mounted component renders are marked unused.
- So are values used only by `/lab` routes, which return 404 in production (`src/app/(lab)/lab/lumi/page.tsx:11`).

**Public exposure.** Unreferenced files are still served.
- `Dockerfile:36` runs `cp -r public/. .next/standalone/public/`, so every file under `public/` is publicly downloadable at its path.
- `.dockerignore` currently excludes only `docs`, `tests`, `*.zip` and similar, and none of `public/`.
- A release branch is adding exclusions for `public/ar/christmas-tree*`, `special-gift*` and `snow-globe*.glb`.
- It also excludes the old hero stills (`art/hero/snow-globe-mawica*`, `christmas-bg-*`, `globe@2x`) and `public/hero/*.svg`.
- The approved music, hero videos and family CTA images ship again after the 8 Dec 2026 owner declaration (section 11). Internal notes `public/music/README.md` and `public/art/hero/videos/ASSETS.md` stay out of the image.
- Because `docs/` is already excluded, this review board never ships.

**Embedded provenance (new in this pass).** I scanned every image, video and audio file for C2PA and generator metadata (read-only `strings`/byte search).
- **Music.** All three MP3s carry a Suno-signed C2PA manifest (`Suno Inc`, "Suno C2PA Root CA") with the following provenance fields:
  - "made with suno";
  - `systemVersion v5`;
  - a song id and a `createdAt` timestamp.
- **Hero videos.** All three MP4s carry a C2PA manifest signed by **Byteplus Pte. Ltd.** with these fields:
  - `softwareAgent: BytePlus_ModelArk 1.0.0`;
  - `model_name: dreamina-seedance-2-0`;
  - `digitalSourceType: trainedAlgorithmicMedia`;
  - a creation time on 2026-11-20 (UTC).
- **No other files carry markers.** No WebP or PNG file (CTA, hero stills, brand, posters) carries C2PA, XMP or generator metadata.
- **3D files.** The GLB/USDZ files carry only `THREE.GLTFExporter r187` or `Khronos glTF Blender I/O v5.3.43` generator strings. None has a copyright or credit field.

## 2. Summary

| Launch action | Cards (asset groups) | Files | Bytes |
|---|---|---|---|
| Ship | 17 | 53 | 3.49 MB |
| Ship after confirmation | 6 | 12 | 13.23 MB |
| Hide pending evidence | 7 | 11 | 22.32 MB |
| Exclude from image (unused) | 8 | 22 | 20.23 MB |

**Corrections to the prior audit:**
1. **The music service is now identified as Suno.** It was "unrecorded". Each track has a song id and creation date in its embedded C2PA. Commercial use still depends on the Suno plan active on each date, which is not evidenced.
   - The tracks were created on 2025-10-09, 2025-10-21 and 2025-12-24.
   - That is about a year before the repo began (2026-11-04). So the owner should confirm the songs sit in their own Suno account.
2. **The Seedance access route is BytePlus ModelArk** (the enterprise API), per the C2PA. It is not Dreamina/CapCut. The applicable terms are the BytePlus ModelArk terms, plus a reseller's terms if one was used.
3. **The old hero stills are not rendered in production.**
   - `snow-globe-mawica*` and `christmas-bg-*` are defined in `src/content/hero.ts:23-24,45,51`.
   - `HeroArtwork.tsx` and `HeroBackdrop.tsx` are not imported anywhere. `globe@2x` is only in the intake manifest (`src/content/artManifest.ts:22`).
   - They can be excluded. `tests/hero.test.tsx:23-29` checks they exist in the repo, which is not affected by `.dockerignore`.
4. **The Sketchfab licence evidence is local only.**
   - `assets-src/sketchfab/*/license.txt` exists only in the working tree, because `assets-src/` is git-ignored (`.gitignore:57`).
   - Archive a copy in a committed location, for example `docs/licences/`, so the evidence survives a fresh clone.
5. **Five public internal notes files and two empty `.gitkeep` placeholders are publicly downloadable.**
   - The notes files are `public/art/README.md`, `public/hero/README.md`, `public/art/hero/videos/ASSETS.md` and `public/music/README.md`. Two of these disclose open rights questions and local source filenames.
   - The fifth, `public/models/snow-globe/CREDITS.md`, must stay: it is the CC BY notice linked from `/terms`.

## 3. Register by asset group

Launch actions:
- **Ship:** adequate evidence.
- **Ship after confirmation:** needed at launch; it ships once the listed owner confirmation, or the listed fix, is done.
- **Hide pending evidence:** switch off or swap in the content release.
- **Exclude from image (unused):** not used in production; add to `.dockerignore`.

### Catalogue thumbnails

| Asset | Path | Size | Referenced? (file:line) | Source | Platform | Evidence | Commercial permission | Attribution | Owner confirmation needed | Launch action |
|---|---|---|---|---|---|---|---|---|---|---|
| Catalogue thumbnail: Christmas Snow Globe | `public/art/catalogue/snow-globe-16x10-640.webp`<br>`public/art/catalogue/snow-globe-16x10-1280.webp`<br>`public/art/catalogue/snow-globe-4x5-480.webp`<br>`public/art/catalogue/snow-globe-4x5-960.webp`<br>`public/art/catalogue/snow-globe-9x17-360.webp`<br>`public/art/catalogue/snow-globe-9x17-720.webp` | 13 KB<br>33 KB<br>28 KB<br>70 KB<br>24 KB<br>58 KB | src/components/landing/CardArt.tsx:19 (builds /art/catalogue/{theme}-{ratio}-{px}.webp; homepage gallery, /create, recipient showcase) | Own render: still of the card's own procedural three.js scene, captured by headless Chrome (since Stage F the globe render includes the cabin and reindeer models) | None (own code: scripts/render-catalogue.mjs) | docs/catalogue-3d.md:25 ("Each thumbnail is a rendered still of that card's own procedural 3D scene")<br>scripts/render-catalogue.mjs:1-3<br>docs/catalogue-3d.md:8 (snow globe rendered from its own 3D model since Stage F)<br>public/models/snow-globe/CREDITS.md | Yes: own work; embedded CC BY 4.0 models allow commercial use (assets-src/sketchfab/*/license.txt) | CC BY 4.0 credit for the cabin (rivetech) and elk (WildMesh 3D): currently on /terms (src/app/(site)/terms/page.tsx:45) + CREDITS.md | None (attribution already on /terms) | **Ship** |
| Catalogue thumbnail: Magical Christmas Tree | `public/art/catalogue/christmas-tree-16x10-640.webp`<br>`public/art/catalogue/christmas-tree-16x10-1280.webp`<br>`public/art/catalogue/christmas-tree-4x5-480.webp`<br>`public/art/catalogue/christmas-tree-4x5-960.webp`<br>`public/art/catalogue/christmas-tree-9x17-360.webp`<br>`public/art/catalogue/christmas-tree-9x17-720.webp` | 15 KB<br>40 KB<br>20 KB<br>52 KB<br>23 KB<br>59 KB | src/components/landing/CardArt.tsx:19 (builds /art/catalogue/{theme}-{ratio}-{px}.webp; homepage gallery, /create, recipient showcase) | Own render: still of the card's own procedural three.js scene, captured by headless Chrome | None (own code: scripts/render-catalogue.mjs) | docs/catalogue-3d.md:25 ("Each thumbnail is a rendered still of that card's own procedural 3D scene")<br>scripts/render-catalogue.mjs:1-3 | Yes: own work | None | None | **Ship** |
| Catalogue thumbnail: A Special Gift | `public/art/catalogue/special-gift-16x10-640.webp`<br>`public/art/catalogue/special-gift-16x10-1280.webp`<br>`public/art/catalogue/special-gift-4x5-480.webp`<br>`public/art/catalogue/special-gift-4x5-960.webp`<br>`public/art/catalogue/special-gift-9x17-360.webp`<br>`public/art/catalogue/special-gift-9x17-720.webp` | 5 KB<br>13 KB<br>6 KB<br>15 KB<br>6 KB<br>15 KB | src/components/landing/CardArt.tsx:19 (builds /art/catalogue/{theme}-{ratio}-{px}.webp; homepage gallery, /create, recipient showcase) | Own render: still of the card's own procedural three.js scene, captured by headless Chrome | None (own code: scripts/render-catalogue.mjs) | docs/catalogue-3d.md:25 ("Each thumbnail is a rendered still of that card's own procedural 3D scene")<br>scripts/render-catalogue.mjs:1-3 | Yes: own work | None | None | **Ship** |
| Catalogue thumbnail: Warm Christmas Wishes | `public/art/catalogue/warm-wishes-16x10-640.webp`<br>`public/art/catalogue/warm-wishes-16x10-1280.webp`<br>`public/art/catalogue/warm-wishes-4x5-480.webp`<br>`public/art/catalogue/warm-wishes-4x5-960.webp`<br>`public/art/catalogue/warm-wishes-9x17-360.webp`<br>`public/art/catalogue/warm-wishes-9x17-720.webp` | 18 KB<br>41 KB<br>20 KB<br>47 KB<br>18 KB<br>41 KB | src/components/landing/CardArt.tsx:19 (builds /art/catalogue/{theme}-{ratio}-{px}.webp; homepage gallery, /create, recipient showcase) | Own render: still of the card's own procedural three.js scene, captured by headless Chrome | None (own code: scripts/render-catalogue.mjs) | docs/catalogue-3d.md:25 ("Each thumbnail is a rendered still of that card's own procedural 3D scene")<br>scripts/render-catalogue.mjs:1-3 | Yes: own work | None | None | **Ship** |
| Catalogue thumbnail: New Year 2027 | `public/art/catalogue/new-year-2027-16x10-640.webp`<br>`public/art/catalogue/new-year-2027-16x10-1280.webp`<br>`public/art/catalogue/new-year-2027-4x5-480.webp`<br>`public/art/catalogue/new-year-2027-4x5-960.webp`<br>`public/art/catalogue/new-year-2027-9x17-360.webp`<br>`public/art/catalogue/new-year-2027-9x17-720.webp` | 10 KB<br>26 KB<br>10 KB<br>23 KB<br>6 KB<br>17 KB | src/components/landing/CardArt.tsx:19 (builds /art/catalogue/{theme}-{ratio}-{px}.webp; homepage gallery, /create, recipient showcase) | Own render: still of the card's own procedural three.js scene, captured by headless Chrome | None (own code: scripts/render-catalogue.mjs) | docs/catalogue-3d.md:25 ("Each thumbnail is a rendered still of that card's own procedural 3D scene")<br>scripts/render-catalogue.mjs:1-3 | Yes: own work | None | None | **Ship** |
| Catalogue thumbnail: New Year Celebration | `public/art/catalogue/new-year-celebration-16x10-640.webp`<br>`public/art/catalogue/new-year-celebration-16x10-1280.webp`<br>`public/art/catalogue/new-year-celebration-4x5-480.webp`<br>`public/art/catalogue/new-year-celebration-4x5-960.webp`<br>`public/art/catalogue/new-year-celebration-9x17-360.webp`<br>`public/art/catalogue/new-year-celebration-9x17-720.webp` | 6 KB<br>15 KB<br>6 KB<br>16 KB<br>6 KB<br>15 KB | src/components/landing/CardArt.tsx:19 (builds /art/catalogue/{theme}-{ratio}-{px}.webp; homepage gallery, /create, recipient showcase) | Own render: still of the card's own procedural three.js scene, captured by headless Chrome | None (own code: scripts/render-catalogue.mjs) | docs/catalogue-3d.md:25 ("Each thumbnail is a rendered still of that card's own procedural 3D scene")<br>scripts/render-catalogue.mjs:1-3 | Yes: own work | None | None | **Ship** |

### Lumi renders

| Asset | Path | Size | Referenced? (file:line) | Source | Platform | Evidence | Commercial permission | Attribution | Owner confirmation needed | Launch action |
|---|---|---|---|---|---|---|---|---|---|---|
| Lumi character renders (preview, awake, asleep) | `public/art/lumi/lumi-preview.webp`<br>`public/art/lumi/lumi-awake.webp`<br>`public/art/lumi/lumi-asleep.webp` | 22 KB<br>22 KB<br>21 KB | src/components/landing/MeetLumi.tsx:36 (lumi-preview)<br>src/components/cards/scenes/LumisWishScene.tsx:75-76 (awake, asleep)<br>src/components/create/CreateWizard.tsx:470 (awake) | Own render of the procedural react-three-fiber Lumi character | None (scripts/lumi-e2e.mjs still) | docs/lumi-prototype.md:6 ("a transparent render of the same procedural model")<br>docs/premium-lumis-wish.md:13 | Yes: own work | None | None | **Ship** |

### Snow globe 3D card

| Asset | Path | Size | Referenced? (file:line) | Source | Platform | Evidence | Commercial permission | Attribution | Owner confirmation needed | Launch action |
|---|---|---|---|---|---|---|---|---|---|---|
| Snow globe 2D fallback still (from the 3D model) | `public/art/cards/snow-globe-3d.webp`<br>`public/art/cards/snow-globe-3d-sm.webp` | 183 KB<br>71 KB | src/components/cards/scenes/SnowGlobeScene.tsx:14 (snow-globe-3d)<br>src/components/landing/Benefits.tsx:77 (snow-globe-3d-sm) | Own render of the 3D snow globe (procedural + CC BY cabin/elk + CC0 Poly Haven) | None (scripts/globe/render-fallback.mjs) | scripts/globe/render-fallback.mjs:1-3<br>public/models/snow-globe/CREDITS.md | Yes (own work + CC BY 4.0/CC0 components, commercial use allowed) | CC BY 4.0 credit (cabin, elk): on /terms:45 and CREDITS.md | None | **Ship** |
| Cottage model (from Sketchfab "Scandinavian Log Cabin") | `public/models/snow-globe/cottage.glb`<br>`public/models/snow-globe/cottage-ar.glb` | 1021 KB<br>335 KB | src/components/cards/premium3d/stage/cards/globe/build.ts:39,203 (loads {name}{suffix}.glb from /models/snow-globe; '-ar' suffix for AR export, globe-model.ts:102) | "Scandinavian Log Cabin" by rivetech, https://sketchfab.com/3d-models/scandinavian-log-cabin-e89718f746484189902162a91ae0b504 (modified) | Sketchfab download; edited in Blender (glTF generator: Khronos glTF Blender I/O v5.3.43) | assets-src/sketchfab/log_cabin/license.txt ("CC-BY-4.0 ... Commercial use is allowed"; local only, assets-src/ is git-ignored at .gitignore:57)<br>public/models/snow-globe/CREDITS.md | Yes: CC BY 4.0 | Required (TASL + modifications). Present on /terms:45 and CREDITS.md; not embedded in the GLB (no asset.copyright) | None (commit a copy of license.txt so evidence is not local-only) | **Ship** |
| Reindeer model (from Sketchfab "Realistic Animated Elk 3D Model") | `public/models/snow-globe/reindeer.glb`<br>`public/models/snow-globe/reindeer-ar.glb` | 281 KB<br>123 KB | src/components/cards/premium3d/stage/cards/globe/build.ts:39,203 | "Realistic Animated Elk 3D Model" by WildMesh 3D, https://sketchfab.com/3d-models/realistic-animated-elk-3d-model-787834f9caa2474d9f1814b807c072d7 (modified) | Sketchfab download; edited in Blender | assets-src/sketchfab/elk/license.txt ("CC-BY-4.0 ... Commercial use is allowed"; local only)<br>public/models/snow-globe/CREDITS.md | Yes: CC BY 4.0 | Required (TASL + modifications). Present on /terms:45 and CREDITS.md; not embedded in the GLB | None (commit a copy of license.txt) | **Ship** |
| Lantern model (Poly Haven street_lamp_01) | `public/models/snow-globe/lantern.glb`<br>`public/models/snow-globe/lantern-ar.glb` | 110 KB<br>48 KB | src/components/cards/premium3d/stage/cards/globe/build.ts:39,203 | Poly Haven street_lamp_01 by Josh Dean (decimated) | Poly Haven download; edited in Blender | public/models/snow-globe/CREDITS.md (CC0 table)<br>assets-src/polyhaven/street_lamp_01/ (source glTF, local only)<br>https://polyhaven.com/license | Yes: CC0 | Not required (credit given voluntarily) | None | **Ship** |
| Environment HDRI (Poly Haven christmas_photo_studio_04) | `public/models/snow-globe/tex/env.hdr` | 377 KB | src/components/cards/premium3d/stage/cards/globe/GlobeWorld.tsx:46 | Poly Haven christmas_photo_studio_04 (reduced to 512 x 256) | Poly Haven | public/models/snow-globe/CREDITS.md<br>assets-src/polyhaven/christmas_photo_studio_04_1k.hdr (local only)<br>https://polyhaven.com/license | Yes: CC0 | Not required | None | **Ship** |
| Snow textures (Poly Haven snow_02) | `public/models/snow-globe/tex/snow_color.webp`<br>`public/models/snow-globe/tex/snow_normal.webp`<br>`public/models/snow-globe/tex/snow_arm.webp` | 14 KB<br>99 KB<br>7 KB | src/components/cards/premium3d/stage/cards/globe/build.ts:67 | Poly Haven snow_02 (red_brick_03 is baked into the cottage) | Poly Haven | public/models/snow-globe/CREDITS.md<br>assets-src/polyhaven/snow_02/ (local only)<br>https://polyhaven.com/license | Yes: CC0 | Not required | None | **Ship** |
| 3D credits notice (CREDITS.md) | `public/models/snow-globe/CREDITS.md` | 1 KB | src/app/(site)/terms/page.tsx:45 (linked as "3D model credits") | Own text | None | public/models/snow-globe/CREDITS.md | Yes | This file IS the CC BY notice; keep it shipped | None | **Ship** |

### AR downloads (public/ar)

| Asset | Path | Size | Referenced? (file:line) | Source | Platform | Evidence | Commercial permission | Attribution | Owner confirmation needed | Launch action |
|---|---|---|---|---|---|---|---|---|---|---|
| Snow globe AR Quick Look (USDZ + manifests) | `public/ar/snow-globe.usdz`<br>`public/ar/snow-globe-still.usdz`<br>`public/ar/snow-globe.usdz.json`<br>`public/ar/snow-globe-still.usdz.json` | 5.84 MB<br>5.50 MB<br>126 B<br>126 B | src/components/cards/premium3d/ar/globe-usdz.ts:19 (GLOBE_USDZ), :92 (fetches `${url}.json` manifest)<br>next.config.ts:48 (USDZ content type) | Own export (scripts/globe/export-ar.mjs) of the snow globe 'ar' profile; contains the CC BY cabin and elk + CC0 assets | three.js USDZExporter | public/models/snow-globe/CREDITS.md<br>assets-src/sketchfab/*/license.txt (local only)<br>No credit strings found in the USDZ (grep for rivetech/WildMesh/creativecommons: 0 hits) | Yes: CC BY 4.0 permits commercial redistribution | REQUIRED and MISSING at point of download: Quick Look lets the recipient save/share the USDZ, which carries no credit. Add the credit line beside the AR button (and optionally USD customData) | Engineering fix, not owner evidence: add the visible CC BY credit beside the snow-globe AR button before launch | **Ship after confirmation** |
| Snow globe AR GLB (stale) | `public/ar/snow-globe.glb`<br>`public/ar/snow-globe-still.glb` | 2.85 MB<br>2.71 MB | Not referenced in src/ (only written by scripts/globe/export-ar.mjs:50-51) | Own export; contains the CC BY cabin and elk without credit | three.js GLTFExporter r187 | scripts/globe/export-ar.mjs:2<br>0 credit strings in the GLB | Yes (CC BY), but downloadable without credit | Would be required if shipped | None | **Exclude from image (unused)** |
| Christmas tree AR (stale dev exports) | `public/ar/christmas-tree.glb`<br>`public/ar/christmas-tree.usdz`<br>`public/ar/christmas-tree-still.glb`<br>`public/ar/christmas-tree-still.usdz` | 1.04 MB<br>3.27 MB<br>743 KB<br>2.37 MB | Not referenced in src/ (AR for this card is generated on-device; scripts/ar-export.mjs:1 is dev-only) | Own procedural scene export | three.js GLTFExporter r187 / USDZExporter | scripts/ar-export.mjs:1 | Yes: own work | None | None | **Exclude from image (unused)** |
| Special gift AR (stale dev exports) | `public/ar/special-gift.glb`<br>`public/ar/special-gift.usdz`<br>`public/ar/special-gift-still.glb`<br>`public/ar/special-gift-still.usdz` | 886 KB<br>2.76 MB<br>591 KB<br>1.88 MB | Not referenced in src/ | Own procedural scene export | three.js GLTFExporter r187 / USDZExporter | scripts/ar-export.mjs:1 | Yes: own work | None | None | **Exclude from image (unused)** |

### Hero celebration videos

| Asset | Path | Size | Referenced? (file:line) | Source | Platform | Evidence | Commercial permission | Attribution | Owner confirmation needed | Launch action |
|---|---|---|---|---|---|---|---|---|---|---|
| Hero video + poster: Christmas | `public/art/hero/videos/christmas.mp4`<br>`public/art/hero/videos/christmas-poster.webp` | 3.90 MB<br>113 KB | src/content/celebrations.ts:41 (video), :42 (poster)<br>next.config.ts:54 (cache headers)<br>src/components/cards/premium3d/stage/cards/globe-model.ts:6 (visual reference only) | AI-generated video, Seedance 2.0. Embedded C2PA manifest (signed by Byteplus Pte. Ltd.): softwareAgent "BytePlus_ModelArk" v1.0.0, model_name "dreamina-seedance-2-0", created 2026-11-20T14:25:43Z, digitalSourceType trainedAlgorithmicMedia. Poster presumed a frame of the clip (no separate provenance) | Seedance 2.0 via BytePlus ModelArk (enterprise API) per C2PA; whether called directly or through a reseller is unknown | public/art/hero/videos/ASSETS.md (source filenames prefixed seedance-2.0_)<br>C2PA manifest inside public/art/hero/videos/christmas.mp4 (BytePlus_ModelArk, dreamina-seedance-2-0, 2026-11-20T14:25:43Z)<br>No account, plan, invoice or terms version recorded anywhere in the repo | UNVERIFIED. BytePlus ModelArk Terms + Specific Terms for Video Generation Model Services (updated 2026-09-08) govern; ownership/commercial clause not verified. If accessed via a reseller, its terms also apply | None known; C2PA/AI-content labelling should be preserved (do not strip) | BytePlus (or reseller) account + contracting entity; billing invoice covering 2026-11-20; task/log IDs; terms version accepted; confirm no reference images of real people/brands | **Hide pending evidence** |
| Hero video + poster: Birthday | `public/art/hero/videos/birthday.mp4`<br>`public/art/hero/videos/birthday-poster.webp` | 3.28 MB<br>101 KB | src/content/celebrations.ts:57 (video), :58 (poster)<br>next.config.ts:54 (cache headers) | AI-generated video, Seedance 2.0. Embedded C2PA manifest (signed by Byteplus Pte. Ltd.): softwareAgent "BytePlus_ModelArk" v1.0.0, model_name "dreamina-seedance-2-0", created 2026-11-20T14:43:28Z, digitalSourceType trainedAlgorithmicMedia. Poster presumed a frame of the clip (no separate provenance) | Seedance 2.0 via BytePlus ModelArk (enterprise API) per C2PA; whether called directly or through a reseller is unknown | public/art/hero/videos/ASSETS.md (source filenames prefixed seedance-2.0_)<br>C2PA manifest inside public/art/hero/videos/birthday.mp4 (BytePlus_ModelArk, dreamina-seedance-2-0, 2026-11-20T14:43:28Z)<br>No account, plan, invoice or terms version recorded anywhere in the repo | UNVERIFIED. BytePlus ModelArk Terms + Specific Terms for Video Generation Model Services (updated 2026-09-08) govern; ownership/commercial clause not verified. If accessed via a reseller, its terms also apply | None known; C2PA/AI-content labelling should be preserved (do not strip) | BytePlus (or reseller) account + contracting entity; billing invoice covering 2026-11-20; task/log IDs; terms version accepted; confirm no reference images of real people/brands | **Hide pending evidence** |
| Hero video + poster: Wedding | `public/art/hero/videos/wedding.mp4`<br>`public/art/hero/videos/wedding-poster.webp` | 3.01 MB<br>87 KB | src/content/celebrations.ts:74 (video), :75 (poster)<br>next.config.ts:54 (cache headers) | AI-generated video, Seedance 2.0. Embedded C2PA manifest (signed by Byteplus Pte. Ltd.): softwareAgent "BytePlus_ModelArk" v1.0.0, model_name "dreamina-seedance-2-0", created 2026-11-20T14:35:50Z, digitalSourceType trainedAlgorithmicMedia. Poster presumed a frame of the clip (no separate provenance) | Seedance 2.0 via BytePlus ModelArk (enterprise API) per C2PA; whether called directly or through a reseller is unknown | public/art/hero/videos/ASSETS.md (source filenames prefixed seedance-2.0_)<br>C2PA manifest inside public/art/hero/videos/wedding.mp4 (BytePlus_ModelArk, dreamina-seedance-2-0, 2026-11-20T14:35:50Z)<br>No account, plan, invoice or terms version recorded anywhere in the repo | UNVERIFIED. BytePlus ModelArk Terms + Specific Terms for Video Generation Model Services (updated 2026-09-08) govern; ownership/commercial clause not verified. If accessed via a reseller, its terms also apply | None known; C2PA/AI-content labelling should be preserved (do not strip) | BytePlus (or reseller) account + contracting entity; billing invoice covering 2026-11-20; task/log IDs; terms version accepted; confirm no reference images of real people/brands | **Hide pending evidence** |

### Final CTA image

| Asset | Path | Size | Referenced? (file:line) | Source | Platform | Evidence | Commercial permission | Attribution | Owner confirmation needed | Launch action |
|---|---|---|---|---|---|---|---|---|---|---|
| Final CTA: family connection | `public/art/cta/family-connection-desktop.webp`<br>`public/art/cta/family-connection-mobile.webp` | 106 KB<br>53 KB | src/content/finalCta.ts:14 (desktop), :19 (mobile); rendered by src/components/landing/FinalCta.tsx:6 on the homepage | UNKNOWN. Added in commit 098a2fd (2026-11-20, hero video slideshow); no metadata, no C2PA, no doc | Unknown (possibly AI-generated; depicts people) | None. MAWICA-PUBLIC-LAUNCH-READINESS-REPORT.md B7a: "no provenance at all" | UNKNOWN | Unknown | Who made it, with what tool/stock library and plan; licence or receipt; if people are depicted, model release or confirmation they are synthetic | **Hide pending evidence** |

### Card background music

| Asset | Path | Size | Referenced? (file:line) | Source | Platform | Evidence | Commercial permission | Attribution | Owner confirmation needed | Launch action |
|---|---|---|---|---|---|---|---|---|---|---|
| Music: Rise and Shine | `public/music/rise-and-shine.mp3` | 4.00 MB | src/modules/music/catalogue.ts:42 (active: true; selectable in the create wizard and played on cards)<br>next.config.ts:51 (audio headers) | AI-generated song. Embedded C2PA (signed by Suno Inc): "made with suno", Suno model v5, created 2025-10-09T03:25:40Z, song id 07618e87-7b78-4b6a-aeb6-a6a59651b031 (https://suno.com/song/07618e87-7b78-4b6a-aeb6-a6a59651b031) | Suno (identified from embedded C2PA; the README does not name it) | public/music/README.md ("Product owner confirms these three tracks were AI-generated by them"; service and plan not recorded)<br>C2PA com.suno.provenance inside public/music/rise-and-shine.mp3 | UNVERIFIED. Suno: free/Basic = non-commercial, no retroactive licence on upgrade; Pro/Premier = commercial use for songs made while subscribed | None required by Suno; do not strip Suno metadata/fingerprint | Suno account that owns song 07618e87...; plan active on 2025-10-09 (Pro/Premier billing receipt); song visible in that library; created before the Mawica project (2025), so confirm the account is the owner's | **Hide pending evidence** |
| Music: Snowflakes and Lights | `public/music/snowflakes-and-lights.mp3` | 3.50 MB | src/modules/music/catalogue.ts:50 (active: true; selectable in the create wizard and played on cards)<br>next.config.ts:51 (audio headers) | AI-generated song. Embedded C2PA (signed by Suno Inc): "made with suno", Suno model v5, created 2025-10-21T23:14:49Z, song id 7e08f9d3-728a-403a-a8b3-048d2eecb142 (https://suno.com/song/7e08f9d3-728a-403a-a8b3-048d2eecb142) | Suno (identified from embedded C2PA; the README does not name it) | public/music/README.md ("Product owner confirms these three tracks were AI-generated by them"; service and plan not recorded)<br>C2PA com.suno.provenance inside public/music/snowflakes-and-lights.mp3 | UNVERIFIED. Suno: free/Basic = non-commercial, no retroactive licence on upgrade; Pro/Premier = commercial use for songs made while subscribed | None required by Suno; do not strip Suno metadata/fingerprint | Suno account that owns song 7e08f9d3...; plan active on 2025-10-21 (Pro/Premier billing receipt); song visible in that library; created before the Mawica project (2025), so confirm the account is the owner's | **Hide pending evidence** |
| Music: Snowlight on the Sleigh Path | `public/music/snowlight-on-the-sleigh-path.mp3` | 4.18 MB | src/modules/music/catalogue.ts:58 (active: true; selectable in the create wizard and played on cards)<br>next.config.ts:51 (audio headers) | AI-generated song. Embedded C2PA (signed by Suno Inc): "made with suno", Suno model v5, created 2025-12-24T00:03:45Z, song id db47a033-e729-4002-b412-a96ea484e7c5 (https://suno.com/song/db47a033-e729-4002-b412-a96ea484e7c5) | Suno (identified from embedded C2PA; the README does not name it) | public/music/README.md ("Product owner confirms these three tracks were AI-generated by them"; service and plan not recorded)<br>C2PA com.suno.provenance inside public/music/snowlight-on-the-sleigh-path.mp3 | UNVERIFIED. Suno: free/Basic = non-commercial, no retroactive licence on upgrade; Pro/Premier = commercial use for songs made while subscribed | None required by Suno; do not strip Suno metadata/fingerprint | Suno account that owns song db47a033...; plan active on 2025-12-24 (Pro/Premier billing receipt); song visible in that library; created before the Mawica project (2025), so confirm the account is the owner's | **Hide pending evidence** |

### Brand

| Asset | Path | Size | Referenced? (file:line) | Source | Platform | Evidence | Commercial permission | Attribution | Owner confirmation needed | Launch action |
|---|---|---|---|---|---|---|---|---|---|---|
| Wordmark (full logo with tagline) | `public/brand/mawica-wordmark.png` | 510 KB | src/components/brand/Wordmark.tsx:5<br>src/lib/og.tsx:8 (Open Graph image) | Unknown | Unknown | None in repo. Added in commits 1c8c606 (2026-11-04) / d2d42ed (2026-11-20); MAWICA-PUBLIC-LAUNCH-READINESS-REPORT.md B7a: brand logo and icons "no provenance" | Presumed owner's own brand; unverified | None | Who created the mark/wordmark (owner, designer under contract, or an AI tool + plan); written assignment if a designer; if AI-made, the tool's terms and plan; basic trademark clearance search for "mawica" | **Ship after confirmation** |
| Mark (letters only) | `public/brand/mawica-mark.png` | 324 KB | src/components/brand/Wordmark.tsx:7<br>src/components/cards/premium3d/stage/cards/globe/build.ts:90 (gold mask on the globe base) | Unknown | Unknown | None in repo. Added in commits 1c8c606 (2026-11-04) / d2d42ed (2026-11-20); MAWICA-PUBLIC-LAUNCH-READINESS-REPORT.md B7a: brand logo and icons "no provenance"<br>public/models/snow-globe/CREDITS.md ("official brand asset") | Presumed owner's own brand; unverified | None | Who created the mark/wordmark (owner, designer under contract, or an AI tool + plan); written assignment if a designer; if AI-made, the tool's terms and plan; basic trademark clearance search for "mawica" | **Ship after confirmation** |
| App icon (1254 px, Apple touch) | `public/brand/mawica-app-icon.png` | 737 KB | src/app/(site)/layout.tsx:18<br>src/app/(card)/layout.tsx:14 | Unknown | Unknown | None in repo. Added in commits 1c8c606 (2026-11-04) / d2d42ed (2026-11-20); MAWICA-PUBLIC-LAUNCH-READINESS-REPORT.md B7a: brand logo and icons "no provenance" | Presumed owner's own brand; unverified | None | Who created the mark/wordmark (owner, designer under contract, or an AI tool + plan); written assignment if a designer; if AI-made, the tool's terms and plan; basic trademark clearance search for "mawica" | **Ship after confirmation** |
| PWA icons 192 / 512 + web manifest | `public/brand/mawica-icon-192.png`<br>`public/brand/mawica-icon-512.png` | 51 KB<br>200 KB | src/app/(site)/layout.tsx:17<br>src/app/(card)/layout.tsx:13<br>public/site.webmanifest:11,17 (512 only referenced here) | Unknown (derived from the brand mark) | Unknown | None in repo. Added in commits 1c8c606 (2026-11-04) / d2d42ed (2026-11-20); MAWICA-PUBLIC-LAUNCH-READINESS-REPORT.md B7a: brand logo and icons "no provenance" | Presumed owner's own brand; unverified | None | Who created the mark/wordmark (owner, designer under contract, or an AI tool + plan); written assignment if a designer; if AI-made, the tool's terms and plan; basic trademark clearance search for "mawica" | **Ship after confirmation** |
| Favicon + app/icon file conventions | `src/app/icon.png`<br>`src/app/apple-icon.png`<br>`src/app/favicon.ico` | 52 KB<br>46 KB<br>9 KB | Next.js file conventions (auto-linked); noted at src/app/(site)/layout.tsx:14 | Unknown (derived from the brand mark; replaced the create-next-app favicon in d2d42ed) | Unknown | None in repo. Added in commits 1c8c606 (2026-11-04) / d2d42ed (2026-11-20); MAWICA-PUBLIC-LAUNCH-READINESS-REPORT.md B7a: brand logo and icons "no provenance" | Presumed owner's own brand; unverified | None | Who created the mark/wordmark (owner, designer under contract, or an AI tool + plan); written assignment if a designer; if AI-made, the tool's terms and plan; basic trademark clearance search for "mawica" | **Ship after confirmation** |
| Web app manifest | `public/site.webmanifest` | 508 B | src/app/(site)/layout.tsx:20 | Own code | None | public/site.webmanifest | Yes | None | None | **Ship** |

### Old hero stills (unused)

| Asset | Path | Size | Referenced? (file:line) | Source | Platform | Evidence | Commercial permission | Attribution | Owner confirmation needed | Launch action |
|---|---|---|---|---|---|---|---|---|---|---|
| Snow globe on Mawica base (old hero still) | `public/art/hero/snow-globe-mawica.webp`<br>`public/art/hero/snow-globe-mawica-sm.webp` | 389 KB<br>156 KB | src/content/hero.ts:23-24 (heroArtwork) but HeroArtwork.tsx is not mounted anywhere; only src/components/lab/LumiLab.tsx:6 (/lab 404s in production, src/app/(lab)/lab/lumi/page.tsx:11)<br>tests/hero.test.tsx:25-26 assert the file exists (repo only) | Unknown external artwork (commit d2d42ed, 2026-11-20); likely AI-generated | Unknown | docs/snow-globe-3d-audit.md:60,76 (describes it; no provenance) | UNKNOWN | Unknown | None if excluded; otherwise tool, plan and date | **Exclude from image (unused)** |
| Christmas background plates | `public/art/hero/christmas-bg-desktop.webp`<br>`public/art/hero/christmas-bg-mobile.webp` | 226 KB<br>130 KB | src/content/hero.ts:45,51 (heroPlates) but HeroBackdrop.tsx is not mounted anywhere<br>tests/hero.test.tsx:23-24 (repo only) | Unknown external artwork (commit d2d42ed) | Unknown | None | UNKNOWN | Unknown | None if excluded | **Exclude from image (unused)** |
| Batch-1 photoreal globe H1 (globe@2x) | `public/art/hero/globe@2x.webp` | 318 KB | src/content/artManifest.ts:22 (intake manifest only, not rendered)<br>tests/hero.test.tsx:27 (repo only) | "AI-generated artwork supplied externally" (batch 1); commit b1fd550 2026-11-05 | Unknown AI tool | docs/batch1-intake.md:3<br>docs/batch1-intake.md 'With each delivery' asks for confirmation of commercial use: none recorded | UNKNOWN | Unknown | None if excluded | **Exclude from image (unused)** |
| Phase-1 hero placeholder SVG | `public/hero/snow-globe-placeholder.svg` | 4 KB | Not referenced in src/ | Own placeholder vector (Phase 1) | None | public/hero/README.md | Yes: own work | None | None | **Exclude from image (unused)** |

### Internal notes in public/

| Asset | Path | Size | Referenced? (file:line) | Source | Platform | Evidence | Commercial permission | Attribution | Owner confirmation needed | Launch action |
|---|---|---|---|---|---|---|---|---|---|---|
| Internal README / notes files | `public/art/README.md`<br>`public/hero/README.md`<br>`public/art/hero/videos/ASSETS.md`<br>`public/music/README.md`<br>`public/art/cards/.gitkeep`<br>`public/art/hero/.gitkeep` | 89 B<br>575 B<br>779 B<br>636 B<br>0 B<br>0 B | Not referenced in src/ (comments only: src/content/celebrations.ts:3) | Own text | None | n/a | n/a | None | None | **Exclude from image (unused)** |

### Fonts

| Asset | Path | Size | Referenced? (file:line) | Source | Platform | Evidence | Commercial permission | Attribution | Owner confirmation needed | Launch action |
|---|---|---|---|---|---|---|---|---|---|---|
| Google Fonts: Plus Jakarta Sans, Fraunces, Caveat | (no file; see usage) | n/a | src/app/fonts.ts:1-5 (next/font/google; woff2 files downloaded at build and self-hosted under /_next/static/media) | Google Fonts: Plus Jakarta Sans (2020 The Plus Jakarta Sans Project Authors), Fraunces (2018 The Fraunces Project Authors), Caveat (2014 The Caveat Project Authors) | Google Fonts via next/font | github.com/google/fonts ofl/{plusjakartasans,fraunces,caveat}/OFL.txt (external; no copy in repo) | Yes: SIL OFL 1.1 (any use; fonts may not be sold on their own) | Not required on pages. Because the woff2 files are redistributed, list the fonts with copyright line + OFL link on a credits page (low-cost compliance) | None | **Ship** |

### Procedural scenes (code)

| Asset | Path | Size | Referenced? (file:line) | Source | Platform | Evidence | Commercial permission | Attribution | Owner confirmation needed | Launch action |
|---|---|---|---|---|---|---|---|---|---|---|
| Procedural card scenes and effects (code) | (no file; see usage) | n/a | src/components/cards/premium3d/stage/cards/* (tree, gift, warm wishes, New Year, globe glass/base/trees/snowman/terrain)<br>src/components/cards/scenes/*<br>src/components/lumi/* | Own code (primitives, lathes, canvas textures generated at runtime) | three.js / react-three-fiber (MIT) | docs/catalogue-3d.md:25 ("no sculpted models or photographic textures")<br>docs/snow-globe-assets.md:59,84 | Yes: own work | None (three.js MIT notice travels in the JS bundle) | None | **Ship** |

## 4. Safe launch catalogue (adequate evidence today)

These assets can ship as they are. Each one is our own work or has a licence with commercial permission recorded in the repo.

| Asset group | Files | Basis |
|---|---|---|
| Catalogue thumbnails, all six cards | `public/art/catalogue/*.webp` (36) | Own renders of procedural scenes (`docs/catalogue-3d.md:25`). The snow-globe thumbnails show the CC BY models, which are credited on `/terms` |
| Lumi renders | `public/art/lumi/*.webp` (3) | Own render of the procedural character (`docs/lumi-prototype.md:6`) |
| Snow-globe 2D fallback | `public/art/cards/snow-globe-3d*.webp` (2) | Own render (`scripts/globe/render-fallback.mjs`); CC BY credited |
| Snow-globe models and textures | `public/models/snow-globe/**` (10 + `CREDITS.md`) | CC BY 4.0 (cabin, elk; commercial use allowed per `license.txt`) and CC0 (Poly Haven); credits in `CREDITS.md` and `/terms:45` |
| Link-preview pictures (added 24 December 2026) | `public/art/share/*` (10) | Own composites (`scripts/share/build-plates.mjs`) of catalogue stills, the snow-globe still, Lumi and an own render of the procedural envelope; no new artwork. `snow-globe.webp` shows the CC BY models: credited in `CREDITS.md`, on `/terms` and on the card page the preview links to. **Owner to confirm that this credit is enough for a picture shown inside messaging apps, before previews are switched on in production** |
| Video card link-preview pictures (added 24 December 2026) | `public/art/cards/video/*/v2/share.jpg` (36) | One frame of each card's own video, signed with the original as its parent. Same rights status as that video, and served only while the video is |
| Link-preview fonts (added 24 December 2026) | `assets/share-fonts/*.ttf` (5): Fraunces Italic, Noto Serif Devanagari, Sinhala and Tamil, Noto Sans Arabic | SIL OFL 1.1; each licence is beside its font (`OFL-*.txt`) |
| Web manifest | `public/site.webmanifest` | Own code |
| Fonts | Plus Jakarta Sans, Fraunces, Caveat (`src/app/fonts.ts`) | SIL OFL 1.1 |
| Procedural card scenes | `src/components/cards/**` | Own code (three.js, MIT) |

Two more items **ship once a condition is met**:
- **Snow-globe AR USDZ** (`public/ar/snow-globe{,-still}.usdz` + `.json`): needed by the AR button. Add a visible CC BY credit beside the snow-globe AR button first (see section 5).
- **Brand logo and icons** (`public/brand/*`, `src/app/icon.png`, `apple-icon.png`, `favicon.ico`): the owner confirms who created them and that Mawica holds the rights (section 7).

Do **not** include music, hero videos or posters, or the CTA image in the launch image until the evidence in section 7 exists.
- **Hero fallback** if the videos are hidden: a single slide using the snow-globe 3D still (`public/art/cards/snow-globe-3d.webp`).
- **CTA fallback:** an own render.
- **Music:** set `active:false` with the default `MUSIC_NONE` (`src/modules/music/catalogue.ts:46,54,62`; see readiness report B7a).

## 5. Required CC BY attribution text (ready to paste)

**Upstream facts** (from `assets-src/sketchfab/log_cabin/license.txt` and `assets-src/sketchfab/elk/license.txt`):
- **Licence:** CC-BY-4.0. "Author must be credited. Commercial use is allowed."
- **Modifications:** from `public/models/snow-globe/CREDITS.md`.

### 5.1 Full credit (credits page, `CREDITS.md`, `/terms`)

> **"Scandinavian Log Cabin"** by **rivetech** (https://sketchfab.com/rivetech), source: https://sketchfab.com/3d-models/scandinavian-log-cabin-e89718f746484189902162a91ae0b504, licensed under **CC BY 4.0** (https://creativecommons.org/licenses/by/4.0/). **Modified by mawica.:** stilts removed, snow added to the roof, brick chimney added, warm lit windows, decimated, textures reduced to 512 px, scaled, and combined with other models into the Christmas Snow Globe; converted to GLB and USDZ.
>
> **"Realistic Animated Elk 3D Model"** by **WildMesh 3D** (https://sketchfab.com/WildMesh_3D), source: https://sketchfab.com/3d-models/realistic-animated-elk-3d-model-787834f9caa2474d9f1814b807c072d7, licensed under **CC BY 4.0** (https://creativecommons.org/licenses/by/4.0/). **Modified by mawica.:** posed standing, recoloured and reshaped as a reindeer, animation removed, decimated, scaled, and combined with other models into the Christmas Snow Globe; converted to GLB and USDZ.
>
> The Christmas Snow Globe as a whole (the combined scene, glass, base, trees, snowman, presents and terrain) is © mawica. The licences above apply only to the two models named. Poly Haven assets (street_lamp_01 by Josh Dean, christmas_photo_studio_04, snow_02, red_brick_03) are CC0, and no attribution is required.

### 5.2 Short credit beside the AR / "View in your room" button (snow-globe card)

> 3D models: "Scandinavian Log Cabin" by rivetech and "Realistic Animated Elk 3D Model" by WildMesh 3D (Sketchfab), CC BY 4.0, modified by mawica. [Credits](/models/snow-globe/CREDITS.md)

- **Links:** link each title to its Sketchfab URL, each author to their profile, and "CC BY 4.0" to https://creativecommons.org/licenses/by/4.0/. This satisfies the CC BY 4.0 legal code §3(a)(2), "any reasonable manner based on the medium", for example a URI to a page holding the full notice.
- **Embedded metadata (optional extra):** USD `customData` / `doc` on the root prim, and glTF `asset.copyright` for any GLB that ships:
  `Contains "Scandinavian Log Cabin" by rivetech and "Realistic Animated Elk 3D Model" by WildMesh 3D (Sketchfab), CC BY 4.0 https://creativecommons.org/licenses/by/4.0/, modified by mawica.; see https://<site>/models/snow-globe/CREDITS.md`
- **Metadata alone is not enough.** The CC best-practice guide treats it as a supplement, not the primary credit.
- **Clean-up:** the `license.txt` files use `http://creativecommons.org/...`. Use the `https://` URL in published credits.

### 5.3 What CC BY 4.0 requires (checklist)

Legal code: https://creativecommons.org/licenses/by/4.0/legalcode.en (retrieved 2026-12-08).

**§3(a)(1)(A): keep what the licensor supplied:**
- the creator's name;
- any copyright notice;
- a notice referring to the licence;
- a notice referring to the warranty disclaimer;
- a URI to the material where reasonably practicable.

**§3(a)(1)(B): indicate modifications**, and keep any indication of earlier ones.

**§3(a)(1)(C): state the licence** is CC BY 4.0, with its text or a URI.

**TASL** (https://wiki.creativecommons.org/wiki/Best_practices_for_attribution) means Title, Author, Source and Licence, each linked, plus the changes made.

**Sketchfab** asks for a credit with links next to the work, and says the licence in force at download still applies (https://help.sketchfab.com/en/articles/16152215-crediting-users-for-3d-model-downloads).

**Downloadable AR files.** Quick Look lets the recipient save or share the USDZ, so the credit must sit **near the download / AR entry point**: the visible line in 5.2 plus the linked `CREDITS.md`. Embedded metadata is an extra.
- **Current state:** the credit exists only on `/terms:45`, and `snow-globe*.usdz` contains no credit strings (readiness report B7b, re-verified).

**No downstream restrictions, §2(a)(5)(B).** Do not add DRM or terms that restrict recipients' reuse of the two models, even inside the downloaded USDZ. Mawica's own Terms must not purport to restrict reuse of the CC BY parts.

## 6. Platform terms research (retrieved 2026-12-08)

**Read this first:**
- **Research method:** delegated web research. Items marked *unverified* could not be read in full (JavaScript-only pages or fetch failures) and need a browser read by the owner.
- **Terms change:** the terms that matter are those in force **on the generation date**. Save dated PDF copies.

### 6.1 Seedance 2.0 (ByteDance)

| Access route | Who owns outputs | Commercial use | Plan / tier notes | Sources |
|---|---|---|---|---|
| **Dreamina / CapCut** (consumer; Bytedance Pte. Ltd., Singapore law) | User owns inputs and outputs, subject to compliance. ByteDance gets a perpetual, irrevocable, worldwide, sub-licensable licence | The base ToS says the services are "generally provided for private, non-commercial use". Commercial use only where additional terms or a plan allow it | Watermark-free export and commercial licensing are paid-plan features per CapCut pages. Free-credit commercial use is contradictory across sources (*unverified*) | https://www.capcut.com/clause/dreamina-terms-of-service?region=AU&lang=en (updated 2026-01-22); https://dreamina.capcut.com/seedance/seedance-2-0-pricing ; https://www.capcut.com/features/seedance-2-mini-commercial-use |
| **BytePlus ModelArk** (enterprise API) **← the route recorded in the C2PA of all three videos** | *Unverified* (page body did not load). Snippets: a "non-exclusive, non-transferable, non-sublicensable, revocable, and limited license"; no training of other models on outputs | *Unverified*. Pay-as-you-go API billing; terms are the ModelArk T&C plus the Video Generation Specific Terms (Specific Terms prevail), plus "Copyright and Portrait Feature Usage Rules" (likeness / IP) | API usage is billed per call; no free/paid tier split comparable to Dreamina | https://docs.byteplus.com/en/docs/ModelArk/Terms_and_Conditions (2026-08-31); https://docs.byteplus.com/en/docs/ModelArk/Specific_Terms_for_the_BytePlus_Video_Generation_Model_Services (2026-09-08) |
| **Resellers** (e.g. fal.ai) | fal does not clearly assign ownership, and does not warrant outputs are original or non-infringing | "Personal or internal business use" or via your own customer-facing product; upstream model terms also apply (§14); user indemnifies fal (§15) | Some fal Seedance endpoints are restricted (faces/IP need approval on US inference; some business-only outside the US) | https://fal.ai/legal/terms-of-service (2026-09-08); https://fal.ai/models/fal-ai/seedance-2 . Replicate, Higgsfield, Pollo and Freepik not checked. Look-alike "seedance" sites are not ByteDance |

**Evidence the owner should produce for each video:**
- the BytePlus (or reseller) account email and the contracting entity;
- whether ModelArk was called directly or through a reseller or app (the C2PA `softwareAgent` says BytePlus_ModelArk either way);
- the invoice or billing record covering 2026-11-20;
- task / log IDs (a `log_id` is embedded in each C2PA);
- the prompt, and any reference images with proof of rights to them;
- the original export file;
- dated PDFs of the T&C, Specific Terms and Portrait Rules accepted.

**Content caveat:** confirm the clips show no real people, brands or recognisable likenesses (the birthday and wedding scenes should be checked).

### 6.2 AI music (C2PA shows Suno; other services listed for completeness)

| Service | Free tier | Paid tier | Retroactive upgrade? | Attribution | Sources |
|---|---|---|---|---|---|
| **Suno** (identified) | Free/Basic: personal, non-commercial only. Under the 2026 terms there are limited "trial downloads" with no commercial rights | Pro/Premier: Suno assigns its rights in outputs. Since the 2026-09 terms, rights cover songs downloaded within the monthly allowance (Pro 20, Premier 60). Rights in songs already downloaded are perpetual after cancelling. No warranty that copyright vests, no non-infringement warranty, and the user indemnifies Suno | **No.** Subscribing later gives no retroactive licence for free-plan songs (Suno FAQ; secondary) | Not required; must not remove Suno fingerprints or metadata | https://suno.com/terms-september-2026 ; https://help.suno.com/en/articles/13614785 ; https://suno.com/blog/suno-updates-tos ; https://www.musicbusinessworldwide.com/suno-limits-pro-subscribers-to-20-song-downloads-per-month |
| **Udio** | Pre-Oct-2025 terms reportedly granted ownership and commercial use to all users | After the UMG settlement (transition terms 2025-10-29), downloads were disabled except for a 48-hour window on 3–5 Nov 2025; WMG deal 2025-11-19; walled-garden platform due 2026 (*unverified*) | n/a | n/a | https://www.udio.com/terms-of-service (*not loaded*); https://www.digitalmusicnews.com/2025/10/31/udio-umg-deal-downloads-resumed-48-hours/ |
| **ElevenLabs Music** | No downloads, attribution required; treat as non-commercial (help centre) | Starter and above: user retains rights in output; no attribution; film/TV/radio/games need the Enterprise tier | **Yes:** upgrading moves existing output to the higher plan (§1.5) | Free: "Eleven Music" | https://elevenlabs.io/music-terms (2026-10-09); https://elevenlabs.io/docs/help-center/legal/can-i-publish-the-content-i-generate-on-the-platform.md |
| **Stable Audio** | Non-commercial | Paid plan required; Community License for creators under USD 1M annual revenue (*secondary*) | n/a | n/a | https://stableaudio.com/faqs ; https://stability.ai/membership |

**What this means for Mawica's three tracks.** They were made on Suno v5 on 2025-10-09, 2025-10-21 and 2025-12-24.
- **Plan on each date.** They are usable commercially only if the owner's account was on Pro or Premier when each song was generated and downloaded.
- **Terms in force.** The terms that apply are those of late 2025, before the September 2026 revision.
- **Third track.** It was made after the Suno and Warner Music Group settlement of 2025-11-25. Check the terms in force on 2025-12-24.
- **Streaming on Mawica.** Streaming to card recipients is a distribution or public use, so it needs that commercial grant.

### 6.3 Copyrightability caveats (do not treat as clearance)

**United States.** The Copyright Office's *Copyright and Artificial Intelligence, Part 2: Copyrightability* (29 Jan 2025, https://www.copyright.gov/newsnet/2025/1060.html) says:
- an output is protected only where a human contributes sufficient expressive elements;
- prompts alone are not enough.

*Thaler v. Perlmutter*: the D.C. Circuit affirmed that human authorship is required (2025), and the Supreme Court denied certiorari on 2 Mar 2026 (No. 25-449, https://www.supremecourt.gov/docket/docketfiles/html/public/25-449.html).

**Australia.**
- **Case law:** the Copyright Act 1968 requires a human author: *IceTV v Nine Network* (2009) 239 CLR 458; *Telstra v Phone Directories* [2010] FCAFC 149, no copyright in computer-generated works without identifiable human authors.
- **Government:** in October 2025 it ruled out a text-and-data-mining exception and reconvened the Copyright and AI Reference Group, including on AI-generated material (https://ministers.ag.gov.au/media-centre/transcripts/questions-without-notice-artificial-intelligence-27-10-2025). No legislative change has been found as of this date.

**What this means for Mawica:**
- **Protection.** Mawica may hold **no copyright** in the Seedance videos or Suno tracks, so third parties could copy them.
- **What platform terms cover.** Platform terms only govern Mawica's right to use the output as against the platform.
- **Infringement risk stays with Mawica.** All of the platforms above disclaim non-infringement and require the user to indemnify them.
- **Keep records of human contribution.** Record any human creative input (editing, arranging, compositing) as the basis for any claim.

### 6.4 Fonts and Poly Haven

**Fonts.**
- **Licence:** Plus Jakarta Sans, Fraunces and Caveat are under SIL OFL 1.1 (https://github.com/google/fonts/blob/main/ofl/plusjakartasans/OFL.txt, .../fraunces/OFL.txt, .../caveat/OFL.txt; https://openfontlicense.org/open-font-license-official-text/).
- **Self-hosting:** `next/font` downloads the woff2 files at build time and self-hosts them (`node_modules/next/dist/docs/01-app/01-getting-started/13-fonts.md`). That arguably counts as redistribution.
- **What OFL allows and forbids:** any use is allowed, but the fonts may not be sold on their own. The licence and copyright notice must accompany redistributed font files. Reserved Font Names may not be used for modified versions.
- **Attribution:** no on-page attribution is needed. Low-cost compliance is to list the three fonts with their copyright lines and an OFL link on a credits page.

**Poly Haven.** CC0, no attribution required, any use including commercial (https://polyhaven.com/license).

## 7. Owner evidence checklist (per unverified asset)

Tick each item and file the evidence in a committed, private location, for example `docs/licences/` (excluded from the image by `.dockerignore: docs`).

### 7.1 Music: `public/music/*.mp3` (Hide pending evidence)

| Track | Suno song id (from C2PA) | Created (UTC) |
|---|---|---|
| Rise and Shine | `07618e87-7b78-4b6a-aeb6-a6a59651b031` | 2025-10-09 03:25 |
| Snowflakes and Lights | `7e08f9d3-728a-403a-a8b3-048d2eecb142` | 2025-10-21 23:14 |
| Snowlight on the Sleigh Path | `db47a033-e729-4002-b412-a96ea484e7c5` | 2025-12-24 00:03 |

- [ ] Confirm the generating service is Suno and that the songs sit in **your own** Suno account. Give the account email, and a screenshot or PDF of each song page `https://suno.com/song/<id>` while signed in.
- [ ] Suno billing history showing **Pro or Premier active** on each creation date (2025-10-09, 2025-10-21, 2025-12-24), with invoice or receipt numbers.
- [ ] Confirm each file was downloaded while that paid plan was active, and keep the original download dates.
- [ ] Dated copy of the Suno Terms of Service in force on each creation date. The third track postdates the WMG settlement of 2025-11-25, so check the terms in force on 2025-12-24.
- [ ] Confirm the lyrics and prompts did not reference real artists or copyrighted lyrics, and that there was no audio upload or cover of third-party material.
- [ ] Record the service and plan in `public/music/README.md` (or move it to docs) and in the release notes.
- [ ] Do not re-encode or strip the files' C2PA or fingerprint. The Suno terms prohibit removing them, and the README already says "do not recompress or edit".

### 7.2 Hero videos and posters: `public/art/hero/videos/*` (Hide pending evidence)

| Clip | C2PA generation time (UTC) | Model / agent |
|---|---|---|
| christmas.mp4 | 2026-11-20 14:25:43 | dreamina-seedance-2-0 / BytePlus_ModelArk |
| wedding.mp4 | 2026-11-20 14:35:50 | dreamina-seedance-2-0 / BytePlus_ModelArk |
| birthday.mp4 | 2026-11-20 14:43:28 | dreamina-seedance-2-0 / BytePlus_ModelArk |

- [ ] How Seedance was accessed:
  - directly in a BytePlus ModelArk console or API account (account ID, contracting entity, region);
  - or through a third-party app or reseller (name it, and keep its terms).
- [ ] The ModelArk invoice or usage record covering 2026-11-20, plus task or log IDs.
- [ ] Dated PDFs of the BytePlus ModelArk Terms and Conditions (2026-08-31), the Specific Terms for Video Generation Model Services (2026-09-08), and the Copyright and Portrait Feature Usage Rules. Confirm they permit commercial use of outputs on a public website.
- [ ] Prompts and any reference images used, and your rights in them. Confirm there are no real people, likenesses, brands or third-party characters in the birthday and wedding clips.
- [ ] How the posters were produced (frame grab from the clip, or a separate generation?).
- [ ] The original downloaded files (the `seedance-2.0_…-0.mp4` names in `ASSETS.md`) with SHA-256 hashes.
- [ ] Keep the C2PA AI-content credentials intact, and consider an "AI-generated" disclosure.

### 7.3 Final CTA image: `public/art/cta/family-connection-{desktop,mobile}.webp` (Hide pending evidence)

- [ ] Who made it, and how: AI tool (name, plan, generation date), stock library (licence ID, licence type, receipt) or commissioned (contract or assignment).
- [ ] If people are depicted: a model release, or confirmation that they are synthetic and resemble no real person.
- [ ] The original high-resolution source file.
- [ ] Otherwise, replace it with an own render (readiness report B7a).

### 7.4 Brand logo and icons: `public/brand/*`, `src/app/icon.png`, `apple-icon.png`, `favicon.ico` (Ship after confirmation)

- [ ] Who designed the mark and wordmark (with tagline): you, a contracted designer, or an AI or design tool (for example Canva, or an image model). Give the plan.
- [ ] If a designer: a written IP assignment or licence to Mawica's legal entity. If a tool or template: its terms, and confirmation that no template or stock element restricts logo use. Many template licences exclude use as a trademark.
- [ ] A trademark clearance search for "mawica" (IP Australia and the target markets). Consider filing.
- [ ] Confirm the icons are derived only from that mark.

### 7.5 Snow-globe AR USDZ (Ship after confirmation)

- [ ] An engineering change, not owner evidence: add the short credit (section 5.2) beside the snow-globe AR button. Optionally embed it in the USDZ.
- [ ] Commit copies of `assets-src/sketchfab/log_cabin/license.txt` and `assets-src/sketchfab/elk/license.txt` (and Sketchfab download receipts or screenshots of each model page showing CC BY 4.0 on the download date). Today they exist only in the git-ignored `assets-src/`.

**Status, 8 Dec 2026:** both items are done on the release branch (`6645ef8`, after `ed31c31`). `public/ar/snow-globe-CREDITS.md` is served beside the USDZ downloads, `/models/snow-globe/CREDITS.md` beside the GLBs, and the licence copies are in `docs/licenses/sketchfab/`. Still optional: Sketchfab page captures showing CC BY 4.0 on the download date, and embedding the credit inside the USDZ.

### 7.6 Old hero stills (excluded; only if you ever want them back)

- [ ] `snow-globe-mawica*`, `christmas-bg-*`: the tool, plan and date (no provenance in the repo; added in d2d42ed).
- [ ] `globe@2x`: the batch-1 "AI-generated artwork supplied externally" (`docs/batch1-intake.md:3`). The intake asked for "Confirmation the files are original generations you may use commercially", and none is recorded.

## 8. Unused publicly downloadable files

None of these is referenced by a mounted production component. They are still served today, because `Dockerfile:36` copies all of `public/`. Add them to `.dockerignore` in the content release.
- **Already planned:** the release branch already excludes the `public/ar/*` stale exports, the old hero stills and `public/hero/*.svg`.
- **New in this pass:** the README and notes files.

| File | Size | Evidence it is unused |
|---|---|---|
| `public/ar/snow-globe.glb` | 2.85 MB | Not referenced in src/ (only written by scripts/globe/export-ar.mjs:50-51) |
| `public/ar/snow-globe-still.glb` | 2.71 MB | Not referenced in src/ (only written by scripts/globe/export-ar.mjs:50-51) |
| `public/ar/christmas-tree.glb` | 1.04 MB | Not referenced in src/ (AR for this card is generated on-device; scripts/ar-export.mjs:1 is dev-only) |
| `public/ar/christmas-tree.usdz` | 3.27 MB | Not referenced in src/ (AR for this card is generated on-device; scripts/ar-export.mjs:1 is dev-only) |
| `public/ar/christmas-tree-still.glb` | 743 KB | Not referenced in src/ (AR for this card is generated on-device; scripts/ar-export.mjs:1 is dev-only) |
| `public/ar/christmas-tree-still.usdz` | 2.37 MB | Not referenced in src/ (AR for this card is generated on-device; scripts/ar-export.mjs:1 is dev-only) |
| `public/ar/special-gift.glb` | 886 KB | Not referenced in src/ |
| `public/ar/special-gift.usdz` | 2.76 MB | Not referenced in src/ |
| `public/ar/special-gift-still.glb` | 591 KB | Not referenced in src/ |
| `public/ar/special-gift-still.usdz` | 1.88 MB | Not referenced in src/ |
| `public/art/hero/snow-globe-mawica.webp` | 389 KB | src/content/hero.ts:23-24 (heroArtwork) but HeroArtwork.tsx is not mounted anywhere; only src/components/lab/LumiLab.tsx:6 (/lab 404s in production, src/app/(lab)/lab/lumi/page.tsx:11) |
| `public/art/hero/snow-globe-mawica-sm.webp` | 156 KB | src/content/hero.ts:23-24 (heroArtwork) but HeroArtwork.tsx is not mounted anywhere; only src/components/lab/LumiLab.tsx:6 (/lab 404s in production, src/app/(lab)/lab/lumi/page.tsx:11) |
| `public/art/hero/christmas-bg-desktop.webp` | 226 KB | src/content/hero.ts:45,51 (heroPlates) but HeroBackdrop.tsx is not mounted anywhere |
| `public/art/hero/christmas-bg-mobile.webp` | 130 KB | src/content/hero.ts:45,51 (heroPlates) but HeroBackdrop.tsx is not mounted anywhere |
| `public/art/hero/globe@2x.webp` | 318 KB | src/content/artManifest.ts:22 (intake manifest only, not rendered) |
| `public/hero/snow-globe-placeholder.svg` | 4 KB | Not referenced in src/ |
| `public/art/README.md` | 89 B | Not referenced in src/ (comments only: src/content/celebrations.ts:3) |
| `public/hero/README.md` | 575 B | Not referenced in src/ (comments only: src/content/celebrations.ts:3) |
| `public/art/hero/videos/ASSETS.md` | 779 B | Not referenced in src/ (comments only: src/content/celebrations.ts:3) |
| `public/music/README.md` | 636 B | Not referenced in src/ (comments only: src/content/celebrations.ts:3) |
| `public/art/cards/.gitkeep` | 0 B | Not referenced in src/ (comments only: src/content/celebrations.ts:3) |
| `public/art/hero/.gitkeep` | 0 B | Not referenced in src/ (comments only: src/content/celebrations.ts:3) |
| **Total** | **20.23 MB** | |

**Excluded pending rights** (used today, but to be dropped from the image until section 7 evidence exists): `public/music/*.mp3` (3 files, 11.68 MB), `public/art/hero/videos/*` (6 files, 10.49 MB) and `public/art/cta/*` (2 files, 159 KB).
- If they are excluded, their code references must also be switched off. Otherwise the site requests 404s:
  - `src/modules/music/catalogue.ts:42,50,58` (`active:false`);
  - `src/content/celebrations.ts:41-42,57-58,74-75`;
  - `src/content/finalCta.ts:14,19`.

**Note:** `tests/hero.test.tsx:23-29` asserts that the old hero stills exist in the repo. Excluding them from the image does not affect that test; deleting them would.

## 9. Sources (retrieved 2026-12-08)

**Repository evidence (paths above):**
- `public/music/README.md`
- `public/art/hero/videos/ASSETS.md`
- `public/models/snow-globe/CREDITS.md`
- `assets-src/sketchfab/{log_cabin,elk}/license.txt`
- `docs/batch1-intake.md`
- `docs/catalogue-3d.md`
- `docs/lumi-prototype.md`
- `docs/premium-lumis-wish.md`
- `docs/snow-globe-assets.md`
- `docs/snow-globe-3d-audit.md`
- `MAWICA-PUBLIC-LAUNCH-READINESS-REPORT.md` (B7a–B7c)
- `Dockerfile:36`
- `.dockerignore`
- `.gitignore:57`
- the embedded C2PA manifests in `public/music/*.mp3` and `public/art/hero/videos/*.mp4`

**External sources:** listed inline in sections 5 and 6.

## 10. Restore path once evidence is confirmed (8 Dec 2026)

Nothing has been deleted. The original files stay in the repository; the release only stops serving them (`.dockerignore`) and stops referencing them in code. Once you confirm the evidence for an asset, Claude restores it in a small PR:

| Asset | Hidden by | Restore |
|---|---|---|
| Music (3 tracks) | `2b4b5d5` (catalogue `active: false`, `.dockerignore`, wizard field hidden) | `git revert 2b4b5d5`, or reactivate per track if only some are cleared |
| Hero videos (Christmas, Birthday, Wedding) | `18f331e` (poster-only hero) and `4981237` (Christmas-only slides) | Partial revert of `18f331e` (hero files only: `CinematicHero.tsx`, `celebrations.ts`, the hero lines in `.dockerignore`, `tests/hero.test.tsx`); revert `4981237` to bring back the other slides |
| Final CTA family image | `18f331e` (own-render image) | Partial revert of `18f331e` (`finalCta.ts`, the CTA lines in `.dockerignore`, `tests/final-cta.test.tsx`) |
| Brand logo and icons | Not hidden (shipped) | Nothing to restore. If evidence fails, a replacement mark is needed before launch |

Each restore runs the full test suite, rebuilds, and goes through the normal content-release deploy (runbook L7-1). Keep the C2PA metadata in the files: do not re-encode them.

The media restoration on `fix/restore-original-premium-media` follows that path for the assets named in section 11. Birthday and Wedding video files ship, and their hero slides stay hidden (`launch: false`) until those cards exist. Stale AR exports, old hero stills and unused SVGs stay excluded.

## 11. Owner declaration, 8 December 2026

Recorded from the owner's written instruction on 8 December 2026. This is the owner's statement. It is not an invoice, a generation log, a licence PDF, or an independent verification. Nothing below was marked verified.

The owner stated:

- Seedance cinematic videos: created by the owner, with commercial usage rights.
- Suno background music: created under an active paid Pro or Premier subscription at the time of creation.
- Homepage family imagery: AI-generated by the owner, with commercial usage rights.
- Mawica logo: original design owned by the owner.

The owner approved preparing the restoration of these assets. The files were not re-encoded. C2PA manifests already inside the MP3 and MP4 files are unchanged.

**What this declaration does.** It is the basis for shipping the files again on the current functional beta (`7f24632` / PR #44), not for treating missing documents as present.

**What is still not in the repository, and should be retained when the owner has it.** Do not invent these.

| Asset | Keep | Applicable terms to file beside it | Status on 8 Dec 2026 |
|---|---|---|---|
| Christmas, Birthday and Wedding hero MP4s and posters | BytePlus or reseller account name and contracting entity; invoice covering 20 Nov 2026; task or log ids; the terms version that was accepted; confirmation that no reference images of real people or brands were used | BytePlus ModelArk Terms and the Specific Terms for Video Generation Model Services (the register cites the 8 Sep 2026 update). Reseller terms too, if a reseller was used. | Owner-declared. No invoice, log or terms copy is filed. Not independently verified. |
| Rise and Shine, Snowflakes and Lights, Snowlight on the Sleigh Path | Suno account that owns song ids `07618e87-7b78-4b6a-aeb6-a6a59651b031` (9 Oct 2025), `7e08f9d3-728a-403a-a8b3-048d2eecb142` (21 Oct 2025) and `db47a033-e729-4002-b412-a96ea484e7c5` (24 Dec 2025); a Pro or Premier receipt for each of those dates | Suno terms in force on each creation date. A later upgrade does not, on Suno's published FAQ, license a song made on Free or Basic. | Owner-declared paid Pro or Premier at creation. No receipt or terms copy is filed. Not independently verified. |
| Family connection desktop and mobile WebP | The tool or library, the plan, and the licence or receipt. If the people depicted are real, a model release; if they are synthetic, that statement in writing | The tool's commercial-use terms for the plan that was active when the images were made | Owner-declared AI-generated with commercial rights. No tool name, receipt or terms copy is filed. Not independently verified. |
| Wordmark, mark, app icon, PWA icons, favicon | A note of who drew the mark. If a designer: a written assignment. A trademark search for "mawica" if one is done | The design tool's terms, only if a tool was used | Owner-declared original design. No assignment, tool record or trademark search is filed. Not independently verified. The existing files are unchanged. |

Launch action for the video, music and family-image rows above is now **ship on this declaration**. The "Hide pending evidence" cells earlier in this file are the position before this declaration. The logo rows stay **ship**; they were already in the production image.
