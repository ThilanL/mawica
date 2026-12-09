# Mawica: initial manual moderation workflow (draft for owner approval)

Prepared 8 December 2026. Mawica is a small business. **There is no dedicated moderation team.** One responsible person, named by the owner, handles every report. Response times below are **proposals**; the owner sets the real ones.

## What exists in code today
- **Report submission:**
  - Every public card page has a report action → `POST /api/cards/[slug]/report`.
  - It stores the reason (enum), up to 300 characters of details, and an HMAC of the reporter's IP (never the raw IP) in `Report`.
  - It is rate-limited.
  - **New-report email (OL-06, 9 December 2026):** see "New-report notification" below. Off until `MODERATION_NOTIFY_EMAIL` is set.
- **Review:**
  - `npm run admin -- reports` lists reported cards with reason and count (`scripts/admin.mts`).
  - `npm run admin -- remove <slug> "reason"` sets the card to `REMOVED` (link disabled; the text is kept until the account is deleted).
- **Account suspension:** no suspension feature exists in the free-only build. Removal is per card. An account can be closed through the deletion workflow (manual).
- **Audit:** card removal records `removedAt` and `removedReason` on the card. There is no separate moderation log.
- **Production gap (blocker B12):** the admin CLI needs direct database access, and the production database is private (VNet only). The production image has no admin tooling (only `web` and `migrate` images are built). **Today the owner cannot list reports or remove a card in production.** Options are in the readiness report.

## New-report notification (OL-06)
When a report is stored, the app emails a short notice to **one** address, `MODERATION_NOTIFY_EMAIL` (production value: `hello@mawica.com`, owner decision). Code: `src/modules/moderation/report-alert.ts`, `schedule-report-alert.ts`, `src/modules/email/moderation-alert.ts`; tests: `tests/moderation-alert.test.ts`.

- **Contents, and nothing else:** card slug, reason category (`INAPPROPRIATE`, `HARASSMENT`, `SPAM`, `OTHER`), number of open reports on that card, time of the report (UTC), and the read-only command `infra/production/prod.sh ops -- reports show --card <slug>` (plus `reports list`).
  - Never: card text, the reporter's free-text details, reporter hash, IP address, or any email address. Do not add them.
- **Rate limits** (`RateLimit` table): at most **one notice per card per hour** and **10 notices per hour in total**. Later reports in that window are still stored; they just do not send another email. The notice says so, and `reports list` always shows everything open.
- **Never blocks a report:** the email is sent after the response (`after()` in the route). A provider error, a database error or a bad address is logged as an outcome code (`{"event":"moderation.alert","outcome":...}`, no address) and the report still succeeds.
- **Sending path:** the same Resend sender as sign-in codes (`EMAIL_PROVIDER=resend`, `EMAIL_FROM_AUTH` on `mail.mawica.com`), the same kill switch (`MAWICA_DISABLE_EXTERNAL_EMAIL=1` stops it) and the same global provider caps (shared with sign-in codes; the 10/hour cap keeps this small). It is email purpose `moderation-alert` in `src/modules/email/purposes.ts`.
- **`EMAIL_DELIVERY_ENABLED=0` does not stop it, by design.** That switch governs **customer card delivery** (`src/modules/delivery`), which stays off. Like sign-in codes, this is an operational email to Mawica's own mailbox and never goes to a customer. To stop it: `MODERATION_NOTIFY_EMAIL=none` on the next deploy, or the external-email kill switch.
- **Staging:** the recipient allowlist still applies, so staging only notifies an allowlisted test address.

### Turning it on (owner runs it; Claude does not change production)
`MODERATION_NOTIFY_EMAIL` is a plain parameter in `infra/production/app.json` (not a secret). `prod.sh` carries the live value forward on every later `web` run, like `EMAIL_FROM_AUTH`:

```bash
APPROVED=yes MODERATION_NOTIFY_EMAIL=hello@mawica.com PROD_SUBSCRIPTION=<id> infra/production/prod.sh web <tag>
```

`MODERATION_NOTIFY_EMAIL=none` turns it off. Only one plain lowercase address is accepted; anything else stops before deploying. Acceptance: submit a test report on a test card and check that the mailbox receives exactly one notice with no card text; then resolve the report (`reports resolve`).

### Who reads the mailbox (owner decision OD-7)
| Role | Person | Backup |
|---|---|---|
| Responsible person (reads `hello@` notices, triages) | _[OD-7: owner to name]_ | _[OD-7: owner to name]_ |
| Urgent escalation (child safety, threats) | _[OD-7: owner to name]_ | _[OD-7: owner to name]_ |

Until OD-7 is decided, the notice only proves that someone *could* know; it does not by itself meet the response times below.

## Proposed workflow

| Step | Who | What | Proposed time |
|---|---|---|---|
| 1. Intake | Responsible person | Act on the new-report email in `hello@` (OL-06), and still check for open reports daily (`prod.sh ops -- reports list`), since notices are rate-limited. Check hello@/privacy@ daily for emailed complaints (privacy, copyright, harassment). | Daily on business days |
| 2. Triage | Responsible person | Classify: **urgent** (child safety, threats, non-consensual intimate imagery, doxxing, terrorism or violent extremism) / **privacy** (someone's photo or details without consent) / **copyright** / **other** (spam, offensive). | Same day |
| 3. Urgent | Responsible person | Remove the card immediately (`admin remove`). **Child sexual abuse material: do not download, copy or forward it.** Report to the AFP-led ACCCE (accce.gov.au/report) and/or the eSafety Commissioner (esafety.gov.au/report), then follow their instructions on preservation. Threats to life: police (000). | Within 24 h of seeing it |
| 4. Privacy complaints | Responsible person | Verify the complainant is the person pictured or named (reply by email; no ID documents needed for removal). Remove the card. Answer within the privacy-policy timeframe. If the complaint is about Mawica's handling, explain the right to complain to the OAIC. | Proposed 5 business days |
| 5. Copyright | Responsible person | Ask for identification of the work and of the rights holder. Remove the card if it is plausibly infringing. Inform the card's creator by email if appropriate. | Proposed 5 business days |
| 6. Other | Responsible person | Remove the card if it breaches the Terms; otherwise close the report. | Proposed 5 business days |
| 7. Repeat offenders | Owner | Close the account through the deletion workflow (manual) and tell the user by email. A suspension feature is not available at launch. | As needed |
| 8. Records | Responsible person | Keep a private moderation log (date, slug, category, action, who; no card content copied) in the owner's records (e.g. a spreadsheet outside the app). Card removal fields are kept in the database. | Every action |
| 9. Purge | Responsible person | Weekly `admin purge` (reports older than 90 days) and `purge-media`, once a production path exists (B12). | Weekly |

## Owner confirmations needed
1. The responsible person (name and role; not published) and a backup person.
2. Real response times for urgent and normal reports, and for privacy and copyright complaints.
3. Whether to publish a contact for urgent safety reports (recommended: hello@ with a subject line such as "Urgent report").
4. The production operator path (B12) that makes steps 1, 3 and 9 possible.
