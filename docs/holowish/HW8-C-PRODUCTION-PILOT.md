# HW8-C: HoloWish private production pilot (one account)

Prepared 25 Dec 2026 on `feat/holowish-hw8-release` ([ThilanL/mawica#67](https://github.com/ThilanL/mawica/pull/67)).
**HoloWish is off in production.** Section 5 lists the steps that need the owner's approval.

**Status, 25 Dec 2026:**
- Steps 1, 2 and 4 are done: #67 merged (`7ef953c`), images built (tag `7ef953cfa041`), five migrations applied by the owner (34 applied, 0 failed).
- Restore point before the migrations: 25 Dec 2026, 00:08 UTC (35 days of backups).
- The storage, worker and monitoring previews (`what-if`) ran against production. They only create new resources; nothing existing is modified or deleted.
- No HoloWish resource exists yet, and the web app still runs the previous release.

## 1. What the pilot is

HoloWish on `www.mawica.com` for one verified account. For everyone else the site behaves as if HoloWish did not exist.

| Setting (production web app) | Meaning | Default |
|---|---|---|
| `MAWICA_HOLOWISH_PILOT` | Kill switch. Exactly `on` opens the pilot; anything else closes it | not set: closed |
| `MAWICA_HOLOWISH_PILOT_ACCOUNT` | `<user id>:<email>`, exactly one account, from the Key Vault secret `holowish-pilot-account` | not set: closed |
| `MAWICA_HOLOWISH_PILOT_UNTIL` | Last day (UTC), at most 90 days ahead. The pilot then closes by itself | not set: closed |
| `MAWICA_HOLOWISH_PILOT_SHARING` | `on` lets other people watch the pilot account's cards. **Needs separate approval** | off |

- The user id **and** the verified email must both match the signed-in session. A list, a wildcard or only one of the two is invalid, and invalid means closed.
- The account is never written in this repository, which is public.
- Being the pilot account gives no administrator, billing or wallet right.

## 2. Behaviour

| | Pilot account | Everyone else |
|---|---|---|
| Homepage collection and create page | HoloWish shown | No trace of it. The page is the same prerendered page as before |
| Upload, chunk and completion requests | Allowed | 404, as for a missing route |
| Publishing HoloWish through `/api/cards` | Free, within the limits below | Refused (`GATED`; 401 when signed out) |
| Published card, video files and QR image | Opens while signed in | 404 |
| Link preview | Generic, no names | Generic, no names |
| All other cards | Unchanged | Unchanged |

**Pilot entitlement** (`src/modules/holowish/pilot.ts`):
- Limits: 5 cards a day, 20 cards and 40 uploads in total. The existing upload limits also apply (2 waiting, 4 an hour, 10 a day, 50 MB, 30 s).
- Each use is one row in the new append-only table `HoloPilotUse`, plus an audit log entry.
- It never reads or writes a wallet, credit, pass, reservation, order or payment. A test counts the rows of every table before and after a full upload and publish to prove it.
- The commercial entitlement is unchanged: an AUD 2.99 Premium pass or an eligible paid membership credit.

**Privacy.** Consent is required and recorded per video. Videos are in private storage, reachable only through the authorised route. The account page has a new HoloWish page where the pilot account can delete a card; its link closes at once and the scheduled clean-up removes the files. Deleting never restores the allowance.

**Worker.** In production it claims only the pilot account's videos, and only while the pilot and `MAWICA_HOLOWISH_PROCESSING` are both `on`.

## 3. Problems found and fixed on the way

1. **The clean-up jobs could never have run.** Their script refuses `NODE_ENV=production` without `--allow-production`, and the template did not pass it. This affected staging too. Fixed and tested.
2. **Settings clash in `prod.sh`** (from the sharing-previews release). Two live settings were read under one name, so a later `web` run would have switched sharing previews off instead of carrying them forward. Fixed.
3. **The earlier cost estimate missed idle starts.** The worker is billed each time it checks for work. Every minute would cost far more than the videos themselves, so the pilot checks every 5 minutes.

## 4. Test results

Run locally on 25 Dec 2026:

| Check | Result |
|---|---|
| Full test suite | 122 files passed: 2,442 tests passed, 1 skipped. The later small fixes were re-tested with their own files, and CI runs everything again |
| Pilot tests | Access and entitlement 34, infrastructure 14, screens 5 (added after the full run) |
| Types, lint, production build | Pass (3 lint warnings that were already there) |
| Secret scan (Stripe patterns) of source and browser files | 0 findings |
| Migrations on top of production's exact 29 migrations | The 5 new ones apply, existing sample rows unchanged, result matches the schema |
| Real production build run locally as the pilot account, another account and signed out, with the pilot on and off | As in section 2. This found and fixed a rendering error on `/create` that unit tests missed |
| Kill switch and pilot commands | Tested against a stand-in Azure CLI only |
| CI on the pull request, including the Linux amd64 worker | See the checks on [ThilanL/mawica#67](https://github.com/ThilanL/mawica/pull/67) |

**Not tested yet:** the running worker and storage in Azure, the kill switch on real Azure, the web release preview, physical Android and iPhone, and the pilot screens in a real signed-in browser.

## 5. Deployment plan (every step needs approval)

**Decision first: which code to release.** Production runs `f2bb415`, which does not contain `main`'s PG2D payment-dispute change or its migration `20261216090000`.
- **A (recommended): merge #67 and release `main`.** It follows the brief ("integrate with the latest main") and the normal release path. PG2D ships too, but stays unused: production has no Stripe configuration and its billing routes answer 404, which the release checks.
- **B: a release branch from `f2bb415` with HoloWish only.** No billing code changes, but it needs a second merge, another full test run, and temporary changes to the workflow and to GitHub's production branch rule.

| # | Step | Command or place | Changes production? |
|---|---|---|---|
| 1 | Merge #67 | GitHub | No |
| 2 | Build the images with the worker | Actions → `deploy-production`, `build-only`, `holowish_worker` ticked | Registry only |
| 3 | Back up the database (on-demand backup or note the restore point) | Azure Portal | No |
| 4 | Run the 5 migrations | `prod.sh migrate <tag>` | Database, additions only |
| 5 | Store the pilot account (hidden prompts) | `prod.sh holowish-pilot-account` | One Key Vault secret |
| 6 | Review, then create storage and worker, all off | `prod.sh holowish-worker-what-if <tag>`, then `APPROVED=yes … holowish-worker-deploy <tag>` | New resources, idle |
| 7 | Alerts and budget (`BUDGET_AUD=80`) | `prod.sh holowish-monitoring-what-if`, then `…-deploy` | New alerts |
| 8 | Deploy the web app with the pilot **off** | `APPROVED=yes HOLOWISH_PILOT=off … prod.sh web <tag>`, check, then `promote` | New web version |
| 9 | Check the public site and that HoloWish answers 404 | Smoke tests | No |
| 10 | Turn the pilot on | `HOLOWISH_PILOT=on HOLOWISH_PILOT_UNTIL=<date>` on `web` and `promote`; `PILOT=on PROCESSING=on SCHEDULES=yes HOLOWISH_PILOT_UNTIL=<date>` on `holowish-worker-deploy` | Opens the pilot |

- **Order of step 10:** the worker first (its schedule change from manual is untested on this Azure setup; if it is refused, nothing has opened), then the web app at 0%, then `promote`. Pilot end date: 24 Jan 2027.
- The kill switch is tried for real straight after activation, before any personal video is uploaded.
- Step 5 needs the account's user id. Get it with the read-only operator lookup, `prod.sh ops -- account lookup --email-prompt`, and check that it says `emailVerified: true`. (`/api/auth/get-session` answers 404 on purpose and must stay closed.) Never commit the id or the address.
- Production is on the public release, so every `web` run needs `PUBLIC=yes ALERTS=yes`. Without `PUBLIC=yes` the site would go back to the beta release. The web preview (`app-what-if`) asks for the alert address, so the owner runs it before step 8.
- On the first run of step 6 new permissions can take a few minutes to apply. Running it again is safe.

**Permissions created in step 6** (two new identities, no passwords or keys):

| Identity | Uploads awaiting checks | Processing | Published | Other |
|---|---|---|---|---|
| Worker | Read | Read and write | Read and write | Pull images; read two secrets (database, salt), plus the pilot account once the pilot is on |
| Clean-up | Read and write | Read and write | Read and write | Pull images; read the same two secrets |
| Web app (existing) | Read and write | None | Read | Nothing else new |

The storage account refuses keys and public links, and accepts connections only from the web and worker subnets. The worker can reach the database and the Azure services it needs, and is blocked from the internet.

**Isolation from staging.** Production uses its own subscription, resource group, network, registry, Key Vault, database, storage account (`stholoprd…`) and identities. The templates derive every name from `production`, and `prod.sh` refuses the staging subscription.

**Resource limits.** Worker: 2 vCPU, 4 GiB, one at a time, at most 2 steps per start, 30-minute limit, 3 attempts per stage, no internet access. Clean-up: every 10 minutes, with an hourly check for leftover files.

## 6. Cost estimate (indicative, per month)

Azure list prices in AUD for Australia East, read on 25 Dec 2026. **This replaces the earlier estimate of AUD 20–40, which missed the network cost.**

| Item | Off | Pilot running |
|---|---|---|
| Load balancer (AUD 0.0377/h) and public IP (AUD 0.0075/h) that Azure adds to the separate worker environment | AUD 33 | AUD 33 |
| Alerts | AUD 2 | AUD 2 |
| Worker checking every 5 minutes (about 8,640 starts of 15–30 s, assumed) | 0 | AUD 16–33 |
| Clean-up jobs, 20 videos, storage and traffic | under AUD 1 | AUD 1–3 |
| **Total per month** | **about AUD 36** | **about AUD 52–71** |

- The network cost starts when the worker environment is created, even with everything off, and ends only when that environment is deleted.
- Checking every 15 minutes would save about AUD 11–22 a month, but a video could wait up to 15 minutes at each processing stage.
- Set the budget to AUD 80 (`BUDGET_AUD=80`). It only sends alerts; it does not stop spending. Azure copies the `component=holowish` tag to the load balancer and IP, so they are counted.

## 7. Kill switch and rollback

**Kill switch:** `PROD_SUBSCRIPTION=<id> infra/production/prod.sh holowish-kill`
1. Turns worker processing off and stops running jobs.
2. Copies the live web version with the pilot off and moves traffic to it once it is healthy.

Afterwards run `APPROVED=yes PILOT=off PROCESSING=off SCHEDULES=yes … prod.sh holowish-worker-deploy <tag>`. Until then the stopped worker still starts on its schedule, refuses to work and sends error alerts. Clean-up stays scheduled, so deleted videos are still removed.

Expect about 1–2 minutes, because Azure has to start the new web version (not measured). If that version isn't healthy, traffic does not move and the command says the pilot is still open. Other cards, sign-in and payments settings are untouched. The pilot account can still open and delete its cards.

| Problem | Action |
|---|---|
| Anything wrong with HoloWish | Kill switch |
| Published HoloWish cards must stop playing too | Kill switch, then set `MAWICA_HOLOWISH_PLAYBACK=off` on the web app and `promote` |
| The new web version is bad | `APPROVED=yes prod.sh promote <previous revision>`. The old version ignores the new tables and columns |
| Migration fails | The web app has not been updated yet at that point; stop and investigate |
| Undo the storage and worker (step 6) or alerts (step 7) | No live service uses them while the pilot is off. With separate approval, delete the three `caj-mawica-prd-holo-*` jobs, then `cae-mawica-prd-holo` (ends the network cost), then the subnet, network rules, identities and their permissions, alerts and budget. Delete `stholoprdkg2gr` last, and only once no video needs to be kept |
| End the pilot | `HOLOWISH_PILOT=absent` on the next `web` run. Delete the pilot cards first. Removing the Azure resources is a separate approval |

Migrations are not rolled back: they only add things.

## 8. Device test (owner, after step 10)

Sign in to the pilot account in the phone's own browser first; the card answers 404 otherwise.

- [ ] iPhone Safari and Android Chrome: record a video, upload, watch progress, preview, publish
- [ ] Open the card: 3D HoloDock, sound after tapping, written message, simple view
- [ ] Android: AR. iPhone: the AR fallback
- [ ] Open the link signed out, and from a second account: "This card isn't available"
- [ ] Delete the card: the link closes

## 9. Still open before anyone else gets access

- Legal review of the consent text (`holowish-consent-2026-12-draft-1`) and a `/privacy` update, which covers photos only today. Until then, record only yourself or people who have agreed.
- Sharing with recipients: `HOLOWISH_PILOT_SHARING=on` with `HOLOWISH_SHARING_APPROVED=yes`, after separate approval. Review, AR fixes and the iPhone camera view: [HW9](HW9-SHARING-AND-AR.md).
- Live payments: a separate release. This pilot does not touch them.
