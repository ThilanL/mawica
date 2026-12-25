# HoloWish HW9 release plan, keeping personalised sharing previews

Prepared 26 December 2026. **Not deployed.** Replaces section 6 steps 2 and 3 and the first rollback row of [HW9-SHARING-AND-AR.md](HW9-SHARING-AND-AR.md).

## Starting point

| Item | Value |
|---|---|
| Serving visitors | `ca-mawica-prd--previews-on9`: previews on, pilot on until 2027-01-24, sharing off, camera view off |
| Rollback today | `ca-mawica-prd--0000009`: the same version with previews off |
| Retired | `0000007`, `0000008`, `0000010`. `0000010` has previews off, so `promote` refuses it |
| Image to release | Tag `aac56c199c83`, already built. No migration, no worker change, no new build |

## Before stage 1

- [ ] The pull request with the protected `prod.sh` is merged, and the run uses that version
- [ ] No active deployment or observation window
- [ ] Owner approval for stage 1
- [ ] Nobody else is running `prod.sh`: two runs at once switch each other's Azure subscription

## Stage 1: new code, nothing new switched on

```bash
APPROVED=yes PUBLIC=yes ALERTS=yes HOLOWISH_PILOT_SHARING=off HOLOWISH_CAMERA_VIEW=off PROD_SUBSCRIPTION=<id> infra/production/prod.sh web aac56c199c83
```

It must print both of these, otherwise stop:

- `personalised sharing previews: on (for visitors now: 1)`
- `HoloWish private pilot: on (ends 2027-01-24; playback by other people: off; camera view: off).`

The new revision starts at 0%. At its own address, check: home, create, sign-in, health; an existing card and its QR code; a Personalised, a Surprise and a Private preview; the pilot card is 404 signed out; `/create` sends `camera=()`; payment addresses are 404; no errors in the log.

```bash
APPROVED=yes PROD_SUBSCRIPTION=<id> infra/production/prod.sh promote <new revision>
```

Repeat the checks on www.mawica.com. Then retire `0000009`, so the new revision and `previews-on9` remain.

A dry run (`app-what-if`) on 26 December showed one changed web app at 0%, and nothing created or deleted.

## Stage 2: sharing and camera view

Two separate owner approvals. Leave out the one that is not approved.

| Approval | Add to the `web` command |
|---|---|
| Other people may watch pilot cards | `HOLOWISH_PILOT_SHARING=on HOLOWISH_SHARING_APPROVED=yes` |
| Camera allowed on HoloWish card pages | `HOLOWISH_CAMERA_VIEW=on HOLOWISH_CAMERA_APPROVED=yes` |

Then the phone checklist in [HW9](HW9-SHARING-AND-AR.md) at the new revision's own address, then `promote`.

**If a stage 2 revision is not promoted**, state both settings explicitly on the next run. HoloWish settings are carried forward from the newest revision, not from the one serving visitors. Previews are not affected.

Still open before sharing beyond people who know about the pilot: legal review of the video, camera and consent wording.

## Rollback

| Problem | Action |
|---|---|
| Stage 1 or 2 | `APPROVED=yes PROD_SUBSCRIPTION=<id> infra/production/prod.sh promote ca-mawica-prd--previews-on9` (previews stay on) |
| Stop creating HoloWish cards now | `PROD_SUBSCRIPTION=<id> infra/production/prod.sh holowish-kill` (copies the live revision, checks the copy, previews stay on) |
| Previews themselves | Deploy with `SHARE_PREVIEWS=0 SHARE_PREVIEWS_OFF_APPROVED=yes`, then `promote` with `SHARE_PREVIEWS_OFF_APPROVED=yes` |
