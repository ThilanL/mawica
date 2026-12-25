# HW9: recipient sharing and personalised AR

Branch `feat/holowish-hw9-sharing-ar`, from `main` (`7ef953c`). Prepared 25 Dec 2026. **Nothing here is deployed.** Production still runs `ca-mawica-prd--0000009` with sharing off. Superseded in part: see [HW9-RELEASE-WITH-PREVIEWS.md](HW9-RELEASE-WITH-PREVIEWS.md).

## 1. HW9-A: recipient sharing

**Cause.** `MAWICA_HOLOWISH_PILOT_SHARING` is `off` in production, so everyone except the pilot account gets a 404. This was the approved pilot setting.

**The existing setting is enough.** Turning it on needs no code change. A new test runs the real access checks with production settings:

| Rule | Sharing on |
|---|---|
| Card page, QR code, videos and poster, signed out | Open, for the pilot account's published cards only |
| Upload or publish HoloWish from another account or signed out | Refused, as before |
| Unpublished video | Its owner only |
| HoloWish card owned by another account | 404 |
| Deleted or removed card | Page, QR code and files 404 at once |
| Media delivery | Private storage, streamed through `/api/holowish/media/…`, `private, no-store`, no redirect and no storage address |
| Search engines | `noindex, nofollow` on card pages, in every release |
| Link previews in messaging apps | Generic picture and words only; no names, message or video frame |

**Things to know**
- An unlisted link is not a password. Anyone who receives it can watch, and forward it.
- Mawica cards have no expiry date, so there is no "expired card" state for published cards. Unpublished videos do expire.
- The pilot's end date and the kill switch stop **creating**, not **watching**. To stop watching: delete the card (one card), or set sharing to `off` (all of them).

## 2. HW9-B: why AR showed only the dock

### iPhone and iPad: designed that way in HW5
The iPhone button opened Apple's AR Quick Look with a 3D model of the dock. Safari on iPhone [has no WebXR AR](https://threejsresources.com/webxr/browsers), and Quick Look cannot run the shader that cuts the sender out of the video. The preview was labelled, but it was still the only AR on offer.

### Android: two faults, both reproduced on the released code
Reproduced in desktop Chrome with a stand-in AR session and a real processed video. In both, the video kept playing underneath while only the dock was drawn.

| Fault | What happened | Fix |
|---|---|---|
| The phone drops the card page's own 3D canvas while AR runs (memory pressure) | The page switched the shared video to the flat file. AR refuses to draw that file, and the AR controls were removed too | The page never changes the video or removes the controls during AR. It redraws its canvas after AR ends |
| The browser stops the page's per-frame video callback during AR | The hologram texture never received a picture | AR now checks each frame and uploads the current picture itself when the callback has not |

Which of these happened on a given phone is **not known** without that phone. [Chrome's source](https://raw.githubusercontent.com/chromium/chromium/main/third_party/blink/renderer/modules/video_rvfc/video_frame_callback_requester_impl.cc) sends the callback to AR sessions, which makes the first fault the likelier one.

Also fixed: a refused or slow video now shows "Tap Play to start your video" or "Loading your video…" inside AR, instead of nothing.

## 3. What recipients get now

| Device | Button | What it is | Video, voice, transparent background |
|---|---|---|---|
| Android, Chrome, ARCore | **View in AR** | **Full spatial AR.** The dock stays fixed in the room as you walk around it | Yes |
| iPhone, iPad | **Camera view** | **Camera-based, not full AR.** The hologram plays over the live camera picture. It holds its place when the phone turns, not when you walk | Yes |
| Android without ARCore | **Camera view** | As iPhone | Yes |
| iPhone, secondary choice | Dock only in AR (no video) | Apple AR Quick Look, dock only, labelled | No |
| Instagram, Facebook and similar in-app browsers | Help | How to open the card in Safari or Chrome | – |
| Computer | QR code | Opens the card on a phone | – |

All hologram views have play and pause, sound, replay, move and exit. The camera view also lets you drag the dock and pinch to resize it. Without AR, the 3D card plays as before.

**Camera view limits.** It assumes a surface about 55 cm below the phone; it does not detect tables. The compass can drift slowly. People and furniture do not hide the hologram.

**Privacy.** The camera picture is shown on the phone only. No frame is read, recorded or sent, the microphone is never requested, and the camera is switched off on exit.

### Options for true spatial AR with video on iPhone (none started)

| Option | Assessment |
|---|---|
| [8th Wall engine](https://github.com/8thwall/engine/blob/main/LICENSE) (free binary, includes room tracking) | Most promising. Closed source, no longer actively developed, licence can be revoked and requires a visible credit. iPhone support and size still to be confirmed. Needs a licence review and a prototype |
| Native app or App Clip with RealityKit | Best quality. An App Store product with its own build and review |
| Video inside a USDZ file | [One paid tool](https://usdzlab.web.app/) claims it works in Quick Look. No Apple documentation found; unproven |

## 4. Security header change (needs its own approval)

The camera view needs the browser camera, which Mawica blocks on every page (`camera=()`). With `MAWICA_HOLOWISH_CAMERA_VIEW=on`, **only a HoloWish card page the visitor may open** sends `camera=(self)`. All other pages, other cards and the API keep the block. It is off by default, and `prod.sh` refuses to turn it on without `HOLOWISH_CAMERA_APPROVED=yes`. With it off, iPhone shows the labelled dock preview and plays the hologram on the card.

## 5. Tested, and not tested

| Check | Result |
|---|---|
| Full test suite, final code (123 files) | 2,465 passed, 1 skipped, **1 failed** (see below) |
| Types, lint, production build | Pass (3 lint warnings that were already there) |
| Android AR, desktop Chrome with a stand-in AR session: normal, card canvas lost, frame callback missing | Released code: hologram drawn only in the normal case. New code: drawn in all three |
| Camera view, desktop Chrome with a stand-in camera | Hologram drawn; pause, replay, mute, move and exit work; no microphone asked for; camera track stopped on exit; no network requests; a refused camera gives a clear message |
| Card page headers from a real build | Camera allowed on the HoloWish card only; `/create` keeps the block |
| iPhone 17 simulator, iOS 26.5 Safari, signed out | Card opens, personalised video plays to the end on the 3D dock with sound on, button reads "Camera view" |
| `prod.sh` against live settings, read-only | Stops without each approval. The template passes validation |

The browser and simulator rows used a build made just before two small final edits (a type-only import, and keeping the "View card" link unchanged for non-HoloWish cards).

**The failing test** is in `tests/p2d-billing-ops.test.ts` (refund list). This branch changes no billing code. The list shows the newest 50 rejected refunds, and earlier test runs left 54 future-dated ones in the long-lived local test database, which pushes the test's own row to place 55. It passes in CI, which starts with an empty database.

**CI fix.** The container check assumed that every pull request adds a database migration, and this one adds none. It now compares the applied migrations with each release's own list by name: new ones must really be applied, and a release without any must report a no-op.

**Not tested**
- Any physical phone: real ARCore, iPhone camera and motion prompts, sound from the speaker, frame rate and heat.
- The camera view in iPhone Safari. In the iPhone simulator only the card itself was checked; the camera view was tested in desktop Chrome with a stand-in camera.
- Sharing on the live site.

## 6. Private production validation

A new version at 0% traffic has its own web address. Only that version has sharing on, so phones can test it, signed out, while the public site stays as it is.

| # | Step | Who |
|---|---|---|
| 1 | Push, pull request, CI, merge | After approval |
| 2 | `deploy-production`, `build-only` (no worker rebuild; the worker is unchanged) | Owner approves the run |
| 3 | Deploy the web version at 0% (below) | Owner |
| 4 | Check headers, refusals, settings and logs | Claude |
| 5 | Phone checklist on the new version's own address | Owner |
| 6 | Promote, or stop | Owner |

```bash
APPROVED=yes PUBLIC=yes ALERTS=yes HOLOWISH_PILOT_SHARING=on HOLOWISH_SHARING_APPROVED=yes HOLOWISH_CAMERA_VIEW=on HOLOWISH_CAMERA_APPROVED=yes PROD_SUBSCRIPTION=<id> infra/production/prod.sh web <new tag>
```

The pilot, its end date and every payment setting are carried forward unchanged. QR codes always point to www.mawica.com, so use the new version's address directly in step 5.

### Phone checklist (signed out, private tab)

- [ ] Android Chrome: open the card, play it with sound, tap View in AR, place the dock, **see and hear the sender**, walk around, pause, replay, move, exit
- [ ] iPhone Safari: open the card, play it with sound, tap Camera view, allow camera and motion, place the dock, **see and hear the sender**, turn away and back, drag, pinch, pause, replay, exit; the camera light goes off
- [ ] iPhone: refuse the camera; the message is clear and the card still plays
- [ ] Both: silent switch and volume, a slow connection, locking the phone during playback
- [ ] Signed out, `/create` does not offer HoloWish
- [ ] Delete a test card: its link stops working
- [ ] Note the phone model, system version and browser

## 7. Rollback

| Problem | Action |
|---|---|
| Anything in this release | `APPROVED=yes … prod.sh promote ca-mawica-prd--0000009` (sharing off, previous AR) |
| Stop recipients watching, keep the release | `web <tag>` with `HOLOWISH_PILOT_SHARING=off`, then `promote` |
| Camera view only | `web <tag>` with `HOLOWISH_CAMERA_VIEW=off`, then `promote` |
| Stop creating | `prod.sh holowish-kill` (published cards keep playing) |

No migration, new Azure resource, worker change or payment change. Cost: only the extra video traffic from views.

## 8. Before wider sharing

- `/privacy` describes photos but not personal videos or this camera view, and the consent wording is still a draft. Share only with people who know about the pilot until both have had legal review.
