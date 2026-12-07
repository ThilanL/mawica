# Mawica: initial manual moderation workflow (draft for owner approval)

Prepared 8 December 2026. Mawica is a small business. **There is no dedicated moderation team.** One responsible person, named by the owner, handles every report. Response times below are **proposals**; the owner sets the real ones.

## What exists in code today
- **Report submission:**
  - Every public card page has a report action → `POST /api/cards/[slug]/report`.
  - It stores the reason (enum), up to 300 characters of details, and an HMAC of the reporter's IP (never the raw IP) in `Report`.
  - It is rate-limited.
  - Nobody is notified: there is no email or alert on a new report.
- **Review:**
  - `npm run admin -- reports` lists reported cards with reason and count (`scripts/admin.mts`).
  - `npm run admin -- remove <slug> "reason"` sets the card to `REMOVED` (link disabled; the text is kept until the account is deleted).
- **Account suspension:** no suspension feature exists in the free-only build. Removal is per card. An account can be closed through the deletion workflow (manual).
- **Audit:** card removal records `removedAt` and `removedReason` on the card. There is no separate moderation log.
- **Production gap (blocker B12):** the admin CLI needs direct database access, and the production database is private (VNet only). The production image has no admin tooling (only `web` and `migrate` images are built). **Today the owner cannot list reports or remove a card in production.** Options are in the readiness report.

## Proposed workflow

| Step | Who | What | Proposed time |
|---|---|---|---|
| 1. Intake | Responsible person | Check for new reports daily (`admin reports`). Check hello@/privacy@ daily for emailed complaints (privacy, copyright, harassment). | Daily on business days |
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
