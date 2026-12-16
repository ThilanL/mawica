# Standard Video Card Collection: Phase VC1 audit and plan

Status: **VC1 complete (read-only). Waiting for owner approval before VC2.**
Date: 16 Dec 2026
Branch: `feat/standard-video-card-collection` (worktree `/Users/thilanh/Projects/mawica-vc`, cut from `origin/main` at 561e28a)
Asset manifest: [`vc1-asset-manifest.json`](vc1-asset-manifest.json)

Nothing was deployed, uploaded, migrated or changed in any environment. No Stripe, billing, entitlement or premium code was touched.

---

## 1. Repository confirmation

| Check | Result |
|---|---|
| Repository | `ThilanL/mawica` (Mawica). Not a TriCab repository, and no Azure commands were run. |
| Main checkout | `/Users/thilanh/Projects/mawica-web` on `feature/stripe-e2-sandbox-integration`, with uncommitted and untracked work left untouched. |
| Feature branch | Created in a separate worktree from `origin/main` (561e28a = PR #62 merge), so unrelated work and release branches are unaffected. |
| Other worktrees | 27 existing worktrees and branches were left as they are. |

## 2. Existing architecture findings

### 2.1 The catalogue is code, not a database

- `src/modules/templates/registry.ts` is the whole catalogue. Its header comment says: "Adding a card = add an entry here and a scene component … Nothing here touches the database."
- There is no template table, no seed and no admin catalogue.
- **The existing catalogue has 8 cards:**
  - 6 STANDARD: `snow-globe`, `christmas-tree`, `special-gift`, `warm-wishes`, `new-year-2027` and `new-year-celebration`.
  - 2 PREMIUM: `lumis-wish` and `lumis-wish-cinema`.
- `CardTemplate` has only `key`, `title`, `occasion` (`"Christmas" | "New Year"`), `description`, `greeting` and `defaultMessage`.
- It has none of these fields: format, media URL, poster, tags, ordering, status, seasonal or version.
- Each standard card is a bespoke three.js scene with a 2D CSS fallback.
- Per-key data is spread over about 10 exhaustive `Record<TemplateKey, …>` maps: scenes, stage loaders, artwork, CardArt, artManifest, music fallback, AR keys and model credits.
- There is no video renderer. Video exists only in the homepage hero (`HeroVideoLayer.tsx`, Seedance MP4s under `public/art/hero/videos/`).
- `Card.templateKey` is `VarChar(40)`, and `Card.tier` (`CardTier`, default STANDARD) is snapshotted at publish time.

### 2.2 Categories and navigation

- `occasion` is a closed string union, copied in `registry.ts:19`, `content/site.ts:15` and `music/catalogue.ts:25`. There are no tags or subcategories.
- The homepage (`CardPreviews.tsx`) has two hard-coded sections (`#christmas`, `#new-year`) and the copy "Six cards…".
- `/create` (`CreateWizard.tsx`) shows one flat grid with the copy "Four Christmas cards and two for New Year.".
- There is no filter UI, category route or query parameter.

### 2.3 Standard vs Premium: the authoritative model

- **The classification is decided server-side by `templateTier(key)` (`registry.ts:98-102`).** It returns PREMIUM only for keys in `PREMIUM_TEMPLATE_KEYS`; every other valid key is STANDARD.
- A client-supplied tier is never read. New keys therefore become STANDARD by construction.
- Enforcement points:
  - publish: `wallet/publish.ts:28,47,63`;
  - wallet engine: `wallet/engine.ts:133-160`;
  - scheduling: `scheduling/service.ts:125,163,180`;
  - delivery revalidation: `delivery/entitlement.ts:14-30`;
  - photo allowance: `templateAllowsMedia`.
- **What a STANDARD card costs today:**
  - **Sign-in is required to publish** (401 `SIGN_IN_REQUIRED`). Guests can preview only.
  - It spends exactly **1 TOTAL credit** and **never** a premium pass or premium allowance (`engine.ts:156-157`). The Free plan has 10 sends a month; Plus has 50.
  - The request must pass the Origin check, a 4 KB body cap, a mandatory Idempotency-Key, rate limits and the suspension check.
  - Scheduling is gated off (`SCHEDULING_GATES.newSchedules = false`). The plan leaves that gate as it is.
- **The video cards keep all of this.** "Standard" does not mean unlimited.
- **Premium UI surfaces:**
  - `PremiumChoice` "★ Premium" tile;
  - `PremiumPublish` / `BuyPremiumPass` 402 flow;
  - ScheduledList and WalletView "Premium" badges.
  - All of them key off `isPremiumTemplateKey`, so they never fire for a STANDARD key.

### 2.4 Personalisation and recipient flow

- **Wizard:** choose → personalise → preview → published.
- **Fields:**
  - `recipientName` (40), `senderName` (40), `message` (500);
  - `musicTrackId`;
  - a photo (Lumi cinema only);
  - send now (scheduling gated);
  - delivery by link only.
- `createCardSchema` validates `templateKey` against `z.enum(ALL_TEMPLATE_KEYS)`.
- **Recipient view:** `/c/[slug]` → `getPublishedCard` (status PUBLISHED, slug regex) → `CardPlayer` + `CardMusicPlayer` + report link.
  - Access is the unguessable slug.
  - The proxy returns a real 404 for removed cards.
  - The restore lock is respected.

### 2.5 Media, storage, CSP and environments

- **All template and marketing media are static files in `public/`.** They are baked into the Docker image (`Dockerfile:36`) and served by the single Node container.
- There is no Azure Blob media storage, no CDN and no Front Door. The readiness report N1 recommends a CDN later.
- The only storage account in the IaC is the production deletion registry. It is WORM and VNet-only, and **must not** be reused for media.
- **Staging and production build the same `public/`.** Media separation is per branch and build, not per storage account.
- **CSP (production):** `media-src 'self' blob:` and `img-src 'self' data: blob:`. Same-origin media needs **no CSP change**; any blob or CDN origin would widen it.
- **HTTP range requests:** Next 16.4.5 serves `public/` through `send`, which supports `Range` → 206 and sets `video/mp4` by extension. No test pins this yet.
- **Caching:**
  - `/art/:path*` = 1 day + SWR;
  - `/art/hero/videos/:path*` = 1 year immutable.
  - Versioned card paths can get their own immutable rule.
- **Guards that must stay intact:**
  - `tests/public-asset-inventory.test.ts`: every referenced `/art/...` file must exist and not be dockerignored;
  - `VIDEO_POLICY.enabled=false` for **user** uploads (not affected; these are catalogue assets);
  - `/api/media/[id]` sandbox headers;
  - DB guards;
  - Entra/MFA operator RBAC.

### 2.6 Admin

- **No admin web application exists.** There is no catalogue CRUD, draft/publish, ordering or staff media upload.
- Operations are CLI-only: `scripts/admin.mts`, and `scripts/ops.mts` with Entra MFA operator auth (roles OWNER and FINANCE) and an `AuditLog`.
- **There is no secure staff upload mechanism to reuse.** Section 13 of the brief therefore cannot be met by extending an existing admin; see decision D6.

### 2.7 Tests that pin the current catalogue

- `tests/registry.test.ts`, `stage.test.tsx`, `premium.test.tsx` and `cinema.test.tsx` pin exactly six standard keys.
- `p2e-free-journey` pins the `/create` markup in a snapshot.
- If the video cards live in their own key list (§5.1), the six-card tests stay valid unchanged. Only the `/create` snapshot changes legitimately; no tests are disabled.

## 3. Source video audit

### 3.1 Inventory

| Item | Value |
|---|---|
| Archive | `Archive.zip`, 399,876,650 bytes, 80 entries; the 40 `__MACOSX`/`._*` entries were excluded |
| Real videos | **40** MP4 |
| Total source size | 401,564,950 bytes (383 MiB) |
| Encoding (all 40 identical) | 6.58 s · 768×1344 (4:7, displays as ~9:16 portrait) · H.264 Constrained Baseline · yuv420p · 24 fps · 158 frames · 9–16 Mbps · AAC 32 kHz stereo ~191 kbps |
| Audio | **All 40 have a real soundtrack**: mean volume −17 to −26 dB, peaks −1 to −12 dB. None is silent. |
| Provenance | All 40 carry a **C2PA manifest signed by Leonardo.Ai** ("Leonardo C2PA Signing"), `digitalSourceType = trainedAlgorithmicMedia`. Filenames carry the `hailuo-03` model prefix, so generation went through Leonardo.Ai using the Hailuo model. |
| Watermarks | None seen in the sampled frames (2 %, 50 %, 85 %, last frame; plus a 1.5 fps timeline for 2 clips) |

Per-file checksums, probe data, greetings and decisions are in `vc1-asset-manifest.json`. Frame sheets (not committed, per the no-screenshot rule for the repo) are at `/private/tmp/claude-502/s/191518936933/scratchpad/vc-audit/sheets/`.

### 3.2 Duplicates and alternates

| Group | Files | Finding | Decision |
|---|---|---|---|
| Christmas With Mum | `…Christmas_experience…-0.mp4` and `…-0 (1).mp4` | **Byte-identical**: SHA-256 `46ea1ff6…0d59f3`, 9,206,321 bytes each | Keep one; drop the `(1)` copy |
| Birthday Beyond the Stars | `…outer_space…-0 (1).mp4` (11.37 MB, "A") and `…-0.mp4` (8.60 MB, "B") | Different renders, same greeting "Happy Birthday, Little Star!" | **Owner choice.** Recommend **B**: see below |

**Little Star, version A vs version B:**

- **A** has a more expressive close-up child astronaut and a rocket trail. However, it shows a **NASA insignia and a US flag patch** on the suit, a **"5" candle** on the cake (which makes it an age-specific card) and an "ASTRO-1" rocket. The NASA insignia is restricted for commercial use.
- **B** has a generic suit with no insignia and no age. The astronaut is small in frame and the text is a clean serif.
- **Recommendation: B**, for rights and age-neutrality. A could be used only if the logo and age issues are accepted.

**Result:** 40 files → 39 unique files → **38 unique creative concepts**. All 38 proposed cards are present; no proposed card is missing from the archive, and no video lacks a card.

### 3.3 Embedded greetings (final or held frames, checked by eye)

All greetings are spelled correctly.

| Card (slug) | Embedded greeting / subline |
|---|---|
| make-a-wish | Happy Birthday |
| birthday-surprise | Happy Birthday |
| sending-you-sunshine | Sending You Sunshine / Get Well Soon |
| another-beautiful-year | Happy Anniversary |
| you-did-it | Congratulations! You Did It! |
| birthday-superhero | Happy Birthday, Superhero! |
| little-royal-adventure | Happy Birthday, Little Royalty! |
| dino-birthday-adventure | Have a ROAR-some Birthday! |
| birthday-beyond-the-stars | Happy Birthday, Little Star! |
| unicorn-dreamland | Have a Magical Birthday! |
| birthday-grand-prix | Happy Birthday, Champion! |
| my-little-dragon | Have a Legendary Birthday! |
| elephants-big-surprise | Big Hugs & Happy Birthday! |
| panda-party | Have a Beary Happy Birthday! |
| puppy-birthday-delivery | Have a Pawsome Birthday! |
| purr-fect-birthday | Have a Purr-fect Birthday! *(mid-video, clears before the end)* |
| jungle-birthday-party | Let's Go Wild! Happy Birthday! |
| mum-my-first-love | Happy Birthday Mum / You are my first home, my forever love |
| a-mothers-love | Happy Birthday, Beautiful Mum / Thank you for loving me through every chapter of life. |
| dad-my-forever-hero | Happy Birthday, Dad / My first hero. My forever inspiration. |
| timeless-love-for-dad | Happy Birthday, Dad / Thank you for always showing me the way. |
| grandmas-warm-embrace | Happy Birthday, Grandma / Your love makes the world a little warmer. |
| grandpas-golden-memories | Happy Birthday, Grandpa / The little moments with you are my greatest treasures. |
| midnight-magic | Happy New Year **2027!** |
| beautiful-new-beginning | Happy New Year / New dreams. New hopes. Beautiful beginnings. |
| journey-into-tomorrow | Happy New Year / Your next beautiful chapter begins now. |
| hug-across-the-distance | Sending You a Hug / No distance is greater than love. |
| brighter-days-ahead | You've Got This / Brighter days are ahead |
| santas-magical-journey | Merry Christmas! |
| magical-christmas-tree | Merry Christmas / May your Christmas sparkle with love and joy. |
| christmas-teddy-surprise | Have a Beary Merry Christmas! |
| little-snowmans-christmas | Merry Christmas! |
| christmas-with-mum | Merry Christmas, Mum / You are the magic that makes Christmas feel like home. |
| christmas-with-dad | Merry Christmas, Dad / Thank you for making every Christmas a beautiful memory. *(mid-video, clears before the end)* |
| home-for-christmas | Merry Christmas / No matter how far apart we are, Christmas brings our hearts home. |
| christmas-wish-factory | Christmas Wishes Coming Your Way! |
| christmas-love-story | Merry Christmas, My Love / You are the most beautiful gift in my life. |
| australian-christmas | Merry Christmas from Down Under! |

### 3.4 Quality and rights flags

| # | Card | Flag | Proposed handling |
|---|---|---|---|
| F1 | birthday-superhero | The costume (red/blue suit, gold star emblem) closely resembles a well-known comic-book heroine. The prompt also says it animated "the provided superhero image". | **Pending owner IP review.** Hold from publication until it is cleared. |
| F2 | birthday-beyond-the-stars (A) | NASA insignia, US flag patch, "5" candle | Use version B (recommended) |
| F3 | birthday-grand-prix | The opening frames (~0–1 s) show a trackside banner with a brand-like "oobo" logo | Poster taken from the end frame; owner to accept or reject |
| F4 | dino-birthday-adventure | The cake has a "1" candle (reads as a first birthday). The greeting is garbled for a moment while it forms; the final text is correct. | Accept, or hold; owner choice |
| F5 | jungle-birthday-party | Background bunting letters are garbled (small; not the greeting) | Accept (minor) |
| F6 | mum-my-first-love | "Happy Birthday Mum" has no comma, and the subline has no full stop | Accept (stylistic); the video is not edited |
| F7 | purr-fect-birthday, christmas-with-dad | The greeting appears mid-video and clears before the end | The message reveal follows the final frame; the poster uses the greeting frame |
| F8 | midnight-magic | **"2027" is embedded** | `embeddedYear: 2027`, seasonal window for New Year 2027 only, then archived. Not presented as evergreen. |
| F9 | magical-christmas-tree | The title nearly duplicates the existing standard card "Magical Christmas Tree" (`christmas-tree`) | Rename, e.g. **"Christmas Tree Sparkle"** (`christmas-tree-sparkle`). Owner to confirm. |
| F10 | midnight-magic vs existing `new-year-2027` | Two "New Year 2027" style cards | Acceptable (different formats); noted |
| F11 | all | Several prompts used "the provided reference image" (superhero, cake, teddy, Mum, Santa, anniversary, trophy). The rights in those reference images are unknown. | Owner evidence (see §4) |

**Not yet verified frame by frame:** flicker and broken animation were checked only by sampling. A full-speed playback review of every selected clip is part of VC2 asset QA.

## 4. Commercial-use rights status

**Status: UNVERIFIED for all 40.** Publication to production must wait for owner evidence. It should be recorded the same way as Seedance and Suno in `MAWICA-ASSET-LICENSING-REGISTER.md` (§3 row, §6 terms, §7 checklist).

Evidence needed:

1. The Leonardo.Ai account and plan in use on the generation dates (16 Dec 2026), and whether that plan grants commercial use and ownership of outputs. Also the terms version or PDF in force on those dates.
2. Confirmation that the Hailuo model's outputs via Leonardo carry the same commercial terms.
3. Provenance and rights for every reference image used in prompts.
4. The owner's accept or reject decision on likeness and brand items F1–F3.

Originals keep their C2PA manifests. They are preserved unmodified, with SHA-256 checksums, outside Git.

**Re-encoding strips C2PA.** The register's "do not re-encode" note was written for the hero videos; this is decision D2.

## 5. Proposed implementation

### 5.1 Data model: no database migration

- **Add a separate, validated video catalogue in code.**
  - New `src/modules/templates/video-catalogue.ts` with a `VIDEO_TEMPLATE_KEYS` tuple and zod-validated entries.
  - Entry fields:
    - key/slug, title, description;
    - `category` plus `tags`;
    - `format: "video"`;
    - `entitlement: "STANDARD"` (a literal type, so any other value is a compile error);
    - asset version, `videoSrc`, `posterSrc`, duration, aspect ratio, `hasAudio`;
    - `embeddedGreeting`, `embeddedYear`, `revealAtSec`;
    - season window, `status` (`draft | published | archived`), `order`.
- `ALL_TEMPLATE_KEYS` grows to include the video keys. **The existing `TEMPLATE_KEYS` tuple and its ~10 exhaustive maps stay untouched**, so the six bespoke scenes and their pinned tests are not disturbed.
- **`templateTier()` is unchanged.** Video keys are not in `PREMIUM_TEMPLATE_KEYS`, so they resolve to STANDARD through the existing authoritative path.
- New tests assert this, and assert that no video key ever appears in `PREMIUM_TEMPLATE_KEYS` or `MEDIA_TEMPLATE_KEYS`.
- **Why no migration:**
  - `Card.templateKey` (`VarChar(40)`) and `Card.tier` already cover this; the longest slug is 24 characters.
  - The six existing cards live in code too, so a template table would be a redesign the brief asks us to avoid.
- **Status handling:**
  - Only `published` entries, inside their season window, are offered to *new* cards.
  - Archived and draft keys stay valid for cards already published, so existing recipient links keep working.

### 5.2 Rendering

- **One reusable `VideoCardPlayer`**, chosen in `CardPlayer` whenever the key is a video key. There are no per-card components.
- Behaviour:
  - poster first;
  - tap to play;
  - play, pause, replay, mute;
  - loading and error fallback;
  - `preload="none"`, `playsInline`, no autoplay with sound;
  - honours `prefers-reduced-motion` (poster plus message, play on request);
  - holds the final frame;
  - then a glass message reveal (recipient, message, sender) placed below or over the lower band, so it does not cover the embedded greeting.
- **The message is always in the DOM and accessible**, even if the video fails.
- **Background music is turned off for video cards.** They carry their own soundtrack, so `musicTrackId` is forced to none: the field is hidden in the wizard and enforced server-side. This avoids two audio tracks playing.

### 5.3 Catalogue and creation UX

- **Category filter on `/create` and the homepage gallery.**
  - Sections (mapped to `category` and tags): New Arrivals · Birthday · Kids' Birthday · Family · Christmas · New Year · Love & Anniversary · Congratulations · Get Well Soon · Thinking of You & Encouragement.
  - The existing Christmas and New Year cards keep their sections.
  - The hard-coded "Six cards…" copy becomes count-driven.
- **Tiles:** WebP poster, title, category, a small play indicator and a "Video card" label.
  - **No premium badge, crown, price or lock.** The existing premium tiles are unchanged.
- **Catalogue playback:**
  - posters are lazy-loaded;
  - no catalogue autoplay;
  - an optional deliberate-hover or touch preview, limited to one active at a time and paused when off screen.

### 5.4 Media pipeline and storage

Tool: `scripts/video-cards/prepare.mts` (FFmpeg and ffprobe). It reads a manifest and:

1. checks checksums and duplicates;
2. encodes H.264 High, yuv420p, at the source 768×1344 and 24 fps (never upscaled), CRF ~22, AAC 128 kbps, `+faststart`;
3. writes a WebP poster at 480×840 (q≈80, under 150 KB) from a chosen greeting-frame timestamp, recorded in the manifest;
4. produces a dry-run report;
5. never overwrites a published version: changes go to `v2/`.

- **Trial encodes (CRF 22):** 13.4 MB → 4.1 MB, 13.2 MB → 4.4 MB and 7.7 MB → 2.65 MB, with SSIM about 0.98 against source.
- **Estimated output:** about 3–4 MB per card, roughly 125–140 MB for the 38-card set (about 65 % smaller than the 381 MB source).
- **Preview clips:** none are proposed. Each card is only 6.6 s long, so the poster plus the full clip on demand is enough.

### 5.5 Admin and import

- There is no admin web app to extend (§2.6).
- **Proposed instead:**
  - a manifest-driven, idempotent import CLI (`npm run video-cards -- validate|prepare|plan`);
  - an upsert by slug into the code catalogue file, never creating duplicate keys;
  - draft, published and archived states, plus a disable switch, in the catalogue entry;
  - changes go through PR review and the existing L7-1 content-release deploy.
- **Rollback:** set the entry's `status: "archived"` (hides it from new cards; existing links still play), or revert the PR.
- Asset files are versioned and never deleted while referenced.
- **A staff web upload, if wanted later, is a separate secured project:** Entra RBAC, audit, blob storage. That is decision D6.

## 6. Decisions for the owner

| # | Decision | Recommendation |
|---|---|---|
| D1 | **Where optimised media lives.** (a) Same-origin `public/art/cards/video/{slug}/v1/…`, shipped in the image. No new infrastructure and no CSP change, but adds about 130 MB to Git and the image, served by the one container. (b) A new public-read Azure Blob + CDN media origin per environment. This is new infrastructure and widens `media-src`/`img-src`. | **(a) now**, with Git LFS for `public/art/cards/video/**` if you agree (needs LFS on CI checkout). Keep the CDN (N1) as a separate follow-up. |
| D2 | **Re-encoding vs C2PA.** Optimised copies lose C2PA. | Re-encode. Keep the signed originals unmodified, with SHA-256, in an owner-controlled archive outside Git, and record the mapping in the licensing register. |
| D3 | Birthday Beyond the Stars: version A or B | **B** |
| D4 | birthday-superhero (F1), grand-prix banner (F3), dino "1" candle (F4) | Hold superhero until cleared. Accept F3 with the poster from the end frame. Accept F4. |
| D5 | Rename the duplicate-titled "The Magical Christmas Tree" | "Christmas Tree Sparkle" / `christmas-tree-sparkle` |
| D6 | Admin catalogue management | Code-managed catalogue plus CLI and PR review now. A staff upload UI later, as a separately scoped secure project. |
| D7 | Video cards' own soundtrack replaces background music | Yes: disable the music picker for video cards |
| D8 | Category taxonomy: 10 sections as `category` plus tags (birthday-kids, birthday-animals and birthday-family roll up to Birthday) | As proposed |
| D9 | Rights evidence for Leonardo.Ai / Hailuo and reference images | Required before production. VC2–VC5 can proceed locally meanwhile, and VC6 staging can use them behind `status: "draft"` if you approve. |

## 7. Phase plan after approval

| Phase | Work | Environment |
|---|---|---|
| VC2 | Encode, posters, full-speed QA of each clip, size report | Local only |
| VC3 | Video catalogue module, `VideoCardPlayer`, tier tests, publish and recipient wiring | Local + test DB |
| VC4 | Filters and categories, tiles, wizard and preview, recipient reveal, reduced motion, slow network | Local |
| VC5 | Import CLI (validate / prepare / plan, idempotent), docs, licensing register rows | Local |
| VC6 | Staging plan, then full suite, tsc, lint, build and scans. Staging deploy **only on separate approval.** | Staging (approval) |

Production deployment, production storage, Stripe, pricing, entitlement policy and live payments are out of scope throughout.
