# HoloWish HW9 release, keeping personalised sharing previews

Prepared 26 December 2026. **Not deployed.** Replaces section 6 steps 2 and 3 and the first rollback row of [HW9-SHARING-AND-AR.md](HW9-SHARING-AND-AR.md).

Visitors are on `ca-mawica-prd--previews-on9`: previews on, HoloWish pilot on, sharing off, camera view off. `ca-mawica-prd--0000010` is retired. It has previews off, so `promote` refuses it.

Image: tag `aac56c199c83`, already built. No migration, no worker change, no new build.

## Step 1: new code, nothing new switched on

Run alone. Two `prod.sh` runs at once switch each other's Azure subscription.

```bash
APPROVED=yes PUBLIC=yes ALERTS=yes PROD_SUBSCRIPTION=<id> infra/production/prod.sh web aac56c199c83
```

It must print `personalised sharing previews: on (for visitors now: 1)` and `playback by other people: off; camera view: off`. The new revision starts at 0%. Check it at its own address, then:

```bash
APPROVED=yes PROD_SUBSCRIPTION=<id> infra/production/prod.sh promote <new revision>
```

An `app-what-if` run on 26 December showed one changed web app, no resource created or deleted.

## Step 2: sharing and camera view, each with its own approval

The same `web` command plus `HOLOWISH_PILOT_SHARING=on HOLOWISH_SHARING_APPROVED=yes` and, separately approved, `HOLOWISH_CAMERA_VIEW=on HOLOWISH_CAMERA_APPROVED=yes`. Then the phone checklist in HW9, then `promote`. HoloWish settings still carry forward from the NEWEST revision, so if this one is not promoted, state `HOLOWISH_PILOT_SHARING=off HOLOWISH_CAMERA_VIEW=off` on the next run.

## Rollback

`APPROVED=yes PROD_SUBSCRIPTION=<id> infra/production/prod.sh promote ca-mawica-prd--previews-on9`

`ca-mawica-prd--0000009` is the same version with previews off. Going there also needs `SHARE_PREVIEWS_OFF_APPROVED=yes`.
