# Standard video cards: staging deployment plan and rollback (VC6B, for approval)

Prepared in VC6A (16 Dec 2026). Nothing here has been run: no push, merge or deployment happens without the owner's approval at each gate.
Branch `feat/standard-video-card-collection` (worktree `mawica-vc`), based on `origin/main` 561e28a.

## What the release contains

- 38 Standard video cards in a code catalogue (36 offered, 2 held: Birthday Superhero, Birthday Grand Prix), each with a full-quality
  video, a light rendition and a poster, in Git LFS (76 MP4s, 155 MB) and Git (38 posters, 1.7 MB).
- No database migration, no Stripe, billing, pricing, membership or scheduling change. Every video card resolves to STANDARD: one regular
  credit per send (tests: `video-cards-publish.test.ts`).
- Release pipeline changes: `lfs: true` on the checkout step of `ci.yml`, `deploy-staging.yml`, `deploy-production.yml`; two build steps in
  the Dockerfile (LFS pointer guard; `video-media-prune.mts`).
- Exposure by build:

| Build | Offered in the site | Publishable | Media served |
|---|---|---|---|
| Production (default build args) | none (all 38 rights-unverified) | none | none: files not in the image, and the proxy answers 404 |
| Staging (`MAWICA_DEPLOY_ENV=staging`, noindex) | 36 | 36 | 36 cards; held cards 404 |

## Gates before anything leaves this machine

| Gate | Why | Owner decision |
|---|---|---|
| G1 Public repository | `ThilanL/mawica` is public. Pushing the branch publishes all 76 videos and 38 posters to anyone through GitHub, whatever the site serves. That is a public release of rights-unverified assets. | Verify the rights first, or make the repository private before the push. |
| G2 Git LFS quota | Each CI run and each image build downloads ~155 MB of LFS content. | Confirm the account's LFS storage and bandwidth allowance (and whether to add an LFS cache to the workflows). |
| G3 Staging builds from `main` only | `deploy-staging.yml` builds only on `refs/heads/main` (its ACR push identity is federated for main). Staging therefore needs the PR merged into `main`. | Approve the merge. A production deploy of that `main` is safe by design (table above), but it is still the owner's call. Alternative: a federated credential for a release branch, which is an Azure identity change (not proposed). |
| G4 Owner approval of the staging deploy | The deploy job waits for the `staging` environment reviewer. | Approve in GitHub Actions. |

## Steps (after G1 to G3)

1. **Local pre-flight**, in the worktree:
   `npx vitest run` (with `TEST_DATABASE_URL`), `npx eslint .`,
   `npx tsc --noEmit`, `npm run video-cards -- verify`, `npx next build`.
2. **Push** the branch: `git lfs push origin feat/standard-video-card-collection`, then `git push -u origin feat/standard-video-card-collection`
   (the shared `pre-push` hook would also upload them; see GIT-LFS.md). Check with
   `git lfs ls-files` (76) and on GitHub that the MP4s show as "Stored with Git LFS".
3. **Pull request** into `main`; CI must be green. The CI checkout fetches LFS, so the asset tests run against the real files.
4. **Merge** (owner).
5. **deploy-staging, mode build-only** (branch `main`). In the build log, check:
   - `video media (unverified allowed: staging/dev): kept 108 files, removed 6` (the 6 files are the held cards'),
   - no `Git LFS pointer files instead of video`.
6. **deploy-staging, mode deploy**, migrate **off** (no migrations). Approve the `staging` environment. Smoke tests run as today.
7. **Staging acceptance** (owner, real phone and desktop):
   - the homepage video section and `/create` show the 36 cards; filters; one preview at a time; no crowns, prices or Premium badges;
   - publish one video card with a test account: the wallet shows exactly one regular credit used, premium untouched;
   - open the link on a phone on mobile data and on Wi-Fi: poster, Play, soundtrack, final frame, message, Replay;
   - `curl -I <staging>/art/cards/video/birthday-superhero/v1/card.mp4` is 404; Midnight Magic (New Year 2027) is offered until 31 Jan 2027;
   - existing cards (the 6 Standard and 2 Premium) publish and play as before.
8. **Production** stays unchanged in what it offers until rights are verified. If `main` is deployed to production meanwhile, check that
   the build log says `video media (public build: verified only): kept 0 files` and that
   `curl -I https://www.mawica.com/art/cards/video/make-a-wish/v1/card.mp4` is 404.

## Rollback

| Situation | Action | Effect |
|---|---|---|
| A problem on staging after the deploy | Point the app back at the previous image: `az containerapp update -g <rg> -n <app> --image <previous digest>` (the previous revision is kept), or re-run deploy-staging from the previous `main` commit. | Immediate; no data change (no migrations). |
| Remove the feature from `main` | `git revert -m 1 <merge commit>`, then redeploy. | The site stops offering video cards. Cards already published as video cards on staging then open the "card isn't available" page (unknown card type): staging test data only. Spent test credits are not refunded. |
| One card must go, softly | `status: "archived"` in the intake, `npm run video-cards -- apply`, release. | Not offered or publishable; cards already sent keep playing. |
| One card must go now (for example rights) | `status: "held"`, apply, release. | Also stops serving its media: sent cards show the "video couldn't play" notice with the personal message. |
| The media itself must be withdrawn from GitHub | Reverting does not delete LFS objects. GitHub support (or deleting the repository) is needed to purge them. | This is why G1 comes first. |

No rollback touches the database, Stripe, billing or memberships: nothing in this release writes to them except ordinary card publishes.
