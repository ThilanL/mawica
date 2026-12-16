# Standard video cards: Git LFS operations

Card videos (`public/art/cards/video/**/*.mp4`: the full-quality `card.mp4` and the light `card-light.mp4`) are stored with **Git LFS**
(`.gitattributes`). Posters (`poster.webp`, ≤150 KB each) and
the code catalogue stay in normal Git. The site serves the files itself from `public/` (same origin; CSP `media-src 'self'`); there is
no CDN, Blob storage or other Azure resource for them.

## Why LFS

72 videos for the 36 offered cards (36 full-quality, 360.0 MB: the unmodified Leonardo originals with their C2PA content credentials;
36 light, 30.6 MB) are 390.6 MB. Held cards' media is not in the repository. In normal Git every version would stay in every clone
forever (the repository `.git` was ~101 MB before this change). With LFS, Git history holds 72 small pointer files; the media is
fetched on checkout.

## What needs LFS, and what fails safely without it

| Where | Requirement | Without it |
|---|---|---|
| Developer clone | `git lfs install` once per machine (or `git lfs install --worktree` per worktree), then `git lfs pull` | The MP4s are ~130-byte text pointers. `npm test` fails in `video-cards-assets.test.ts`; `npm run video-cards -- verify` names each pointer. |
| CI (`ci.yml`) | `actions/checkout` with `lfs: true` (added) | Asset tests fail: no false pass. |
| Image build (`deploy-staging.yml`, `deploy-production.yml`) | `actions/checkout` with `lfs: true` (added) | The Dockerfile `build` stage refuses pointer files and stops the build: an image never ships pointers. |
| Pushing a branch | `git lfs push` / the LFS `pre-push` hook (installed by `git lfs install`) | The push is rejected by the server if the LFS objects are missing (GitHub checks), or the objects are absent for others. |

`COPY . .` in the Dockerfile copies the checked-out media, and `cp -r public/. .next/standalone/public/` puts it in the runtime image.
`scripts/video-media-prune.mts` then removes, from that image copy only, every file the build must not serve: held cards in every build,
and rights-unverified cards in production builds (same rule as the proxy, `servableVideoMediaPaths` in `templates/availability.ts`).

**Verified locally (VC6A, 16 Dec 2026)**, from the LFS worktree, with the committed Dockerfile except one line (see below):

| Image | Build | Prune step | Video media in the image | Served (container, HTTP) |
|---|---|---|---|---|
| production (`--target runner`, default args) | 94 s, exit 0 | `kept 0 files, removed 114 (156.7 MB)` | none | every video card file 404; home 200 |
| staging (`MAWICA_DEPLOY_ENV=staging`) | 49 s (layers cached), exit 0 | `kept 108 files, removed 6 (8.9 MB)` | 36 cards, 142 MB | full and light MP4 200 with the catalogue SHA-256, range 206, one-year immutable cache; held cards 404 |

Build context: 223.7 MB. The pointer guard ran in both builds and passed (real MP4s); with raw pointer blobs it fails the build (VC5).
Local network note: this machine allows HTTPS but blocks plain HTTP, and the `deps` stage installs `openssl` and `ca-certificates` from
`http://deb.debian.org`. The local check therefore used a copy of the Dockerfile whose only change was that `apt-get` line (same packages
over HTTPS, with Node's bundled CA list). The committed Dockerfile is unchanged on that line and builds as before on GitHub's runners.

## Storage, bandwidth, build time and image size

- **LFS storage:** ~391 MB for this batch (10 GiB included). A changed card adds its new version (~11–14 MB with its light file) and
  the old one stays in LFS history.
- **Held media:** the held cards' files are not in the tree or the release history (VC6B).
- **LFS cache (VC6B):** every workflow restores `.git/lfs` from the Actions cache, keyed on the LFS object list, then runs
  `git lfs pull`, which downloads only objects the cache lacks. Expected bandwidth: one full download when the media changes, plus one
  for each new branch cache that cannot reuse `main`'s, instead of ~391 MB on every run. Before (no cache): about 133 CI runs a month
  × ~391 MB ≈ 52 GB, five times the 10 GiB included in GitHub Free and Pro. Caches unused for 7 days are evicted (one extra download then).
- **Public repository:** this repository is public. Only media cleared for public distribution may be pushed (COMMERCIAL-USE-EVIDENCE.md):
  the 36 offered cards since 16 Dec 2026, never the held cards.
- **Build time:** +~391 MB on a cold cache (none on a warm one); the prune step takes about a second. Encoding happens offline in
  `npm run video-cards -- apply`, never in CI or Docker.
- **Image size (measured, `public/` inside the image):** production +4 KB (an empty folder: all 38 cards are unverified today, so none
  ship); staging +142 MB (36 cards with full and light files and posters). When cards are verified, production grows by about 4.1 MB per
  verified card. (Total image sizes cannot be compared with the last release image: that one is linux/amd64, the local builds arm64.)

## Local setup used for this branch

- git-lfs 3.8.1 (Homebrew). In this worktree only: `git lfs install --worktree --skip-repo` (filter config in the worktree's config; the
  global Git config was not changed).
- Correction (found in VC6A): the first LFS commit here (16 Dec 2026, 12:29 local) made Git LFS install its four standard hooks
  (`pre-push`, `post-checkout`, `post-commit`, `post-merge`) in the repository's shared hooks directory (`mawica-web/.git/hooks`), so they
  run for every worktree of this repository. They call `git lfs …` and need git-lfs on the PATH; they block nothing. The `pre-push` hook
  is what uploads LFS objects on `git push`. To remove them later (owner's choice), delete those four files, after which pushes of LFS
  branches need `git lfs push origin <branch>` first.
- Before any push from here: `git lfs push origin <branch>` (explicit), then `git push`.

## Rollback

- Remove one card: set its `status` to `archived` in the intake and re-run `apply` (existing links keep working; it is no longer
  offered). Removing files for a card that was ever published would break those links.
- Remove the whole collection before release: revert the video card commits. The LFS objects stay on the server until deleted there.
- Stop using LFS: `git lfs migrate export --include="public/art/cards/video/**/*.mp4"` rewrites history, so it needs owner approval.
