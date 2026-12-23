# Adding Standard video cards

The video card catalogue is code: an intake file (what the cards are) plus a script that turns source videos into optimised, versioned
assets and a generated catalogue module. There is no admin website, no database table and no upload API. A new batch is a pull request.

Every video card is **STANDARD**: one regular credit per send, no premium credit, no Premium Pass, the same sign-in and Free allowance as
the six animated cards. There is no setting that makes a video card premium; `templateTier` decides on the server and is tested.

## Requirements

- `ffmpeg` and `ffprobe` on `PATH` (Homebrew `ffmpeg`). Posters are encoded with `sharp` (already a dependency), so ffmpeg needs no WebP support.
- `c2patool` on `PATH` (Homebrew `c2patool`, open source) and the Mawica C2PA signing files, kept outside the repository:
  `export MAWICA_C2PA_CERT=~/.mawica/c2pa/chain.pem MAWICA_C2PA_KEY=~/.mawica/c2pa/sign.pkcs8.key`.
  Provenance rule (Leonardo.Ai Terms 5.2(i), COMMERCIAL-USE-EVIDENCE.md): the full-quality `card.mp4` is the original copied byte for
  byte, with its content credentials intact (the plan refuses an original that is not H.264/AAC, fast start, under 14 MB and
  Leonardo-signed). The light file and the poster are signed with the original as their parent ingredient. `verify` validates all three.
- Held cards are never imported: their media stays outside the repository.
- Git LFS installed for the clone or worktree (see `GIT-LFS.md`).
- Source videos in a local folder **outside the repository**. Originals never go into Git.

## The intake file

One JSON file per batch in `docs/standard-video-cards/intake/` (example: `2026-12-16-collection.json`):

```json
{
  "schema": "mawica.video-card-intake/1",
  "batch": "2027-03-01-spring",
  "addedOn": "2027-03-01",
  "provenance": "Tool name and signing (e.g. C2PA issuer), where the originals are kept",
  "cards": [
    {
      "source": "file-name-in-the-source-folder.mp4",
      "sourceSha256": "optional; pins the exact file",
      "key": "spring-blossom-birthday",
      "title": "Spring Blossom Birthday",
      "occasion": "Birthday",
      "description": "One sentence for the catalogue.",
      "category": "birthday",
      "tags": ["birthday", "flowers"],
      "embeddedGreeting": "Happy Birthday",
      "embeddedSubline": null,
      "embeddedYear": null,
      "defaultMessage": "Starting text for the personal message (≤500 characters).",
      "posterAtSec": 6.3,
      "status": "available",
      "holdReason": null,
      "rights": { "status": "unverified", "note": "Why, and where the evidence is (or will be) filed." },
      "season": null,
      "order": 39
    }
  ]
}
```

Rules the script enforces (`src/modules/video-cards/import-core.ts`):

| Field | Rule |
|---|---|
| `key` | kebab-case, ≤40 characters (the database column), unique, and never one of the scene or premium card keys. **Never rename a published key**: card links store it. |
| `category` | one of the catalogue filters: `birthday`, `kids`, `family`, `christmas`, `new-year`, `anniversary`, `congratulations`, `get-well-soon`, `new-baby`, `thank-you`, `thinking-of-you`, `encouragement`. |
| `tags` | unique, lowercase kebab-case. A tag that matches a filter id also puts the card under that filter (a kids' birthday card: category `kids`, tag `birthday`). |
| `status` | `available`, `held` or `archived`. `held` and `archived` need a `holdReason`. Neither can be chosen, published or scheduled (checked on the server). Archived cards still render for links that already exist. |
| `rights.status` | `unverified` (default) or `verified`. Public builds offer and publish only verified cards. Set `verified` only once the licence evidence is filed. |
| `embeddedYear` / `season` | A card with a year in its artwork must have `season.availableUntil` (YYYY-MM-DD, UTC). It leaves the catalogue after that day. Evergreen cards have no season. |
| `posterAtSec` | A frame where every word of the animated text is complete and spelled correctly. Check it on the contact sheet. |
| Video | 2–30 s, portrait, at least 480 px wide, ≤60 fps. Encoded at its own size and frame rate: never upscaled or cropped. |
| Duplicates | Two intake cards with the same video (by SHA-256), or a video already catalogued under another key, are errors. |

## Steps

```bash
# 1. Dry run: validates the intake, checksums and probes every source, prints the plan. Writes nothing.
npm run video-cards -- plan --source ~/video-card-sources/2027-03-01 --intake docs/standard-video-cards/intake/2027-03-01-spring.json

# 2. Apply: encodes new cards and new versions, writes posters, regenerates src/modules/templates/video-catalogue.data.ts.
npm run video-cards -- apply --source ~/video-card-sources/2027-03-01 --intake docs/standard-video-cards/intake/2027-03-01-spring.json

# 3. Verify every catalogued asset (exists, not an LFS pointer, size and checksum, codec, size, audio).
npm run video-cards -- verify

# 4. Review the posters (contact sheet), then run the tests and open a pull request.
npm test
```

Each run is **idempotent**: re-running the same intake reports `unchanged` and writes nothing. What a change does:

| Change in the intake | Plan action | Result |
|---|---|---|
| New key | `new` | Encodes `v1` under `public/art/cards/video/<key>/v1/`. |
| Copy, tags, category, status, rights, season, order | `metadata` | Catalogue only. No re-encode. |
| Different source video (checksum) or `posterAtSec` | `new-version` | Encodes `v<n+1>` in a new folder; the old version is never overwritten. Delete the previous version's folder in the same pull request (the asset test rejects unreferenced files). |
| Card missing from the intake | warning | Nothing is deleted. To retire a card, set `status: "archived"`. |

Several intake files can coexist. Run `apply` once per batch, in date order.

## Light renditions and what is served

`apply` also writes `card-light.mp4` (480×840, about 1 Mb/s; profile `LIGHT_PROFILE` in `import-core.ts`) for every new card or new
version. A card catalogued before light files existed gets a `rendition` action: the light file is added to its current version folder,
and nothing existing is rewritten. A changed light profile makes a new asset version, like a changed main profile.

What a build serves is decided by the catalogue, not by the files on disk: `servableVideoMediaPaths` (`templates/availability.ts`). Held
cards are never served; rights-unverified cards are not served by production builds; only files the catalogue references are served.
The proxy answers 404 for anything else under `/art/cards/video/`, and the image build removes those files from the image
(`scripts/video-media-prune.mts`). Archived and out-of-season cards keep their files, so cards already sent go on playing.

## Adding 10 or 100 cards

- **10 cards:** one intake file, one `apply` (about 1–2 minutes of encoding per card at preset `slow`), one pull request
  (~35 MB of LFS content).
- **100 cards:** split into batches of 20–30 per pull request so reviews and posters stay manageable. Expect ~330 MB of LFS content and
  about 25–30 MB more per image build per 10 cards. Before going far beyond ~150 cards (~500 MB), revisit hosting: Git LFS bandwidth for every CI run and
  image build, and container image size, grow linearly. The catalogue code needs no change; only `video.src` would point elsewhere.
- Keep `order` numbers unique and spaced (e.g. by 10) so new cards can slot in.
- The catalogue filters only show categories that have cards, so a new category appears automatically once it has its first card.

## Rollback

- One card, softly: `status: "archived"` and `apply`. It is no longer offered or publishable; links already sent keep playing.
- One card, urgently (for example a rights problem): `status: "held"` and `apply`, then deploy. Its media also stops being served, so
  links already sent open with the video unavailable notice and the personal message.
- A batch before release: revert its pull request.
- A bad asset version: point the card back by reverting the catalogue change; versions are immutable, so the old files are unchanged.

## Release checklist for a batch

1. Rights evidence filed for each card; `rights.status` set to `verified` only for those.
2. Posters reviewed (complete, correctly spelled greeting text).
3. `npm run video-cards -- verify`, `npm test`, `npm run lint`, `npm run build` pass.
4. Branch pushed with its LFS objects (`git lfs push`).
5. Normal staging review, then the normal production release.

## Link-preview pictures

After `apply` adds or re-versions a card, run `npm run video-cards -- share`. It adds `share.jpg` (1200x630, for link previews) to every
available card without one, signed with the original as its parent like the poster. It needs `ffmpeg`, `c2patool`, the two `MAWICA_C2PA_*`
variables and the LFS videos. Nothing is ever drawn on these files afterwards. A card without one shows the sealed envelope instead, and
`tests/share-preview-image.test.ts` fails.
