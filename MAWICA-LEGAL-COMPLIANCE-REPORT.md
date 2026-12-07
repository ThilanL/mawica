# Mawica: legal compliance report (free-only public launch)

Prepared 8 December 2026. **This is an engineering and research summary, not legal advice.** A lawyer should review the Terms, the Privacy Policy and the age policy before publication. Nothing here claims that Mawica complies with any law. The report describes what is implemented and what is still missing.

Related documents:
- `MAWICA-COUNTRY-LAUNCH-ELIGIBILITY.md` (age, countries, claims; with sources);
- `MAWICA-DATA-RETENTION-MATRIX.md`;
- `MAWICA-ASSET-LICENSING-REGISTER.md`;
- `docs/launch/moderation-workflow.md`;
- release branch `release/public-launch-free-v1` (local, not pushed).

## 1. Business identity (Phase 1): discrepancy, owner confirmation required

ABN Lookup (abr.business.gov.au, record extracted 8 Dec 2026) for **ABN 50 916 688 357**:

| Field | ABN Lookup | Owner-supplied | Match |
|---|---|---|---|
| Entity name | **T.L HETTIGE DON & S.U LIYANAARACHCHI** | "Mawica" | **No.** The registered entity is a partnership of two named individuals, not "Mawica". |
| Entity type | **Family Partnership** | not stated | — |
| ABN status | Active from 27 Nov 2026 | — | ✅ |
| GST | Not currently registered for GST | Not registered | ✅ |
| Main business location | VIC 3168 | Clayton VIC 3168 | ✅ (postcode) |
| Business name(s) | **None listed** | "Mawica" | **Not shown.** A partnership trading under a name other than the partners' names generally needs a registered business name (ASIC Business Names Register). Check ASIC Connect, or register "Mawica". |

**Implemented on the release branch:**
- Pages show "Mawica (ABN 50 916 688 357)".
- A "Legal entity" line renders only when `company.legalEntity` is filled in. It is **empty, pending your decision**.
- No address is shown anywhere (kept private as instructed).
- No GST statement is made.

**Owner decisions:**
- (1) How to identify the operator. For example: "Mawica is operated by T.L Hettige Don & S.U Liyanaarachchi (a partnership), ABN 50 916 688 357". That publishes the partners' names (already public on ABN Lookup).
- (2) Whether "Mawica" is registered as a business name with ASIC. If not, register it before trading publicly under it.
- (3) Whether the postal address may be published. Australian Privacy Principle 1 privacy policies normally give a way to contact the entity; an email is acceptable if the Privacy Act applies. See §4.

### Update, 8 Dec 2026 (owner-verified identity applied, `b5f8978`)
- The owner confirmed the operator: **T.L HETTIGE DON & S.U LIYANAARACHCHI**, an Australian family partnership, ABN 50 916 688 357, not registered for GST; brand Mawica; www.mawica.com; Victoria, Australia; hello@mawica.com; minimum age 13.
- The Terms, Privacy Policy and deletion page now say: "Mawica is operated by T.L HETTIGE DON & S.U LIYANAARACHCHI, an Australian family partnership (ABN 50 916 688 357), based in Victoria, Australia. Mawica is not registered for GST."
- **ASIC business name: not verified.** ABN Lookup lists no business name for this ABN, and a name search on ABN Lookup found no "Mawica" entry. The ASIC Connect search returned "search unavailable" to automated access. The site therefore calls Mawica a brand and never a registered business name. **Owner action:** search "Mawica" on ASIC Connect (Business Names Register). If it isn't registered to the partnership, register it before trading publicly under it (check the current fee on asic.gov.au).
- The postal address stays unpublished. The draft banners stay until the owner (and ideally a lawyer) approves the text.

## 2. Legal documents drafted (Phase 2): release branch commit `67e95f7`

All three pages were rewritten from the actual code. The draft banner is **kept** until you and your lawyer approve. Its wording no longer refers to "[square brackets]", and no visible placeholders remain.

**Terms and Conditions (18 sections plus credits).** Sections cover:
- the operator and contact;
- eligibility: 13+, and 13–17 only with a parent's or guardian's agreement;
- accounts: email code, no passwords, 14-day rolling session;
- **free entitlement:**
  - 10 sends per monthly period per account. The period runs from account set-up, not the calendar month, as the code does.
  - Unused sends don't carry over.
  - **One welcome premium credit per email address, not recurring.**
- acceptable use, user content, photos and messages: the user keeps ownership and grants a limited licence; the user confirms they have the rights and the consent of anyone pictured;
- public links and QR codes;
- AR: iOS Quick Look and Android WebXR;
- prohibited content, manual reporting and review, suspension, Mawica's IP, third parties (Azure, Resend), availability;
- **Australian Consumer Law guarantees preserved**, plus consumers' mandatory local protections;
- liability limited subject to law, Victoria law and jurisdiction, changes, contact, and the CC BY / CC0 / OFL credits (`#credits`).

No paid features are described as available. Scheduling is not advertised.

**Privacy Policy (14 sections).**
- **What we collect:**
  - accounts and email;
  - hashed one-time codes;
  - the session cookie `__Secure-mawica.session_token`;
  - **raw IP address and browser/device information stored with each session**;
  - card content, messages, photos (re-encoded, metadata stripped, public only while the card is live) and music selection;
  - the allowance history and the **welcome-credit email hash kept after deletion**;
  - hashed request counters and audit records;
  - reports (with a hashed reporter IP);
  - Azure technical logs;
  - the browser-tab draft;
  - emails sent to us;
  - legacy scheduling records.
- **Who sees what:** public card visibility.
- **Processors:**
  - Microsoft Azure, Australia East;
  - Resend, for sign-in emails, **with a transfer to the US**;
  - Zoho Mail, AU data centre, for support.
- **Security and other sections:**
  - TLS/HSTS, a private database network, hashing of IPs in counters;
  - no claim of encryption at rest, because the infrastructure template doesn't show it;
  - retention described honestly: manual clean-ups, **no automatic 24 h / 90 d promises**; logs 30 days; backups 35 days;
  - deletion by request;
  - access and correction, with complaints to the OAIC;
  - EU/UK rights described without claiming GDPR compliance;
  - children; contact.
- All "no accounts" and "no cookies" statements are removed.

**Account deletion page.**
- **Request:** by email from the account's address to privacy@ (or hello@).
- **Verification:** by replying from that address. No passwords and no ID documents.
- **What is deleted:** taken from `removePersonalData`.
- **What is kept:**
  - the email hash;
  - de-personalised card and credit records;
  - the deletion record;
  - logs for 30 days and backups for 35 days.
- Published links stop working.
- Paid-only sections show only when the account actually has passes or membership.
- **The processing time is not shown until you set it.**

**Pending items in the pages** (left blank with `OWNER-PENDING` code comments):
- the legal entity line;
- the privacy@ alias (verify delivery first);
- city and phone (optional);
- response times for reports, privacy requests and deletions;
- retention periods (§5).

## 3. Age eligibility (Phase 2.3)

**Implemented:**
- **Sign-in form:** a required checkbox: "I'm 13 or older (if under 18, a parent or guardian has agreed), and I agree to the Terms and Privacy Policy".
- **Server:** the auth route refuses to send a code (400 `ELIGIBILITY_REQUIRED`) unless it is ticked. The check runs before any rate limit or email. Commit `cb85977`, tested.

This is **self-declaration**: neither age verification nor verifiable parental consent. The Terms and Privacy Policy say exactly that.

Findings from the country research (`MAWICA-COUNTRY-LAUNCH-ELIGIBILITY.md`; sources cited there; points marked [verify] need primary-text checking):
- **13 is plausible** for Australia, the US (COPPA applies to under-13s; a neutral age screen plus deleting known under-13 accounts), the UK, Sweden and Finland (GDPR consent age 13).
- **Australia, social media minimum age (under-16 ban):** this is **not concluded**. The strongest point against coverage: since March 2026 a platform must also have a recommender feed or a logged-in feed, likes or stories feature, and Mawica has none. **Keep a dated self-assessment and get a lawyer's view.** Re-assess whenever a social feature is added.
- **Australia, Privacy Act:** probably small-business exempt (<$3m turnover) unless an exception applies [verify with your accountant or lawyer]. The statutory privacy tort (from 10 June 2025) applies regardless. The Children's Online Privacy Code binds only APP entities, and its registration and start date are unconfirmed.
- **UK:** the Age Appropriate Design Code (under-18 users) needs a privacy impact assessment and high-privacy defaults. Mawica is plausibly a **user-to-user service** under the Online Safety Act 2023, which needs an illegal-content risk assessment and a children's access assessment. A UK GDPR representative is needed (Art 27). **Not ready.**
- **Sweden and Finland:** an EU GDPR representative (Art 27) and a DSA legal representative and contact points, plus notice-and-action. **Not ready.**
- **UAE:** the Child Digital Safety law (from 1 Jan 2026, with a reported grace period) requires age verification proportionate to risk. The age of majority is 21. **Not ready; needs local advice.**
- **Sri Lanka:** the core parts of the Personal Data Protection Act start on 1 Jan 2027. Parental consent for children is likely needed (under 18, per most sources). **Not ready.**

**Escalation, owner decision (mandatory before launch).** Choose an age and market scope option from the eligibility file:
- **A:** keep 13+ and market Australia only (recommended initial scope), optionally the US;
- **B:** 16+ for the UK and EU;
- **C:** 18 or 21 for specific countries;
- **D:** exclude countries.

The minimum age has not been changed to 18. The site stays reachable worldwide; only marketing and targeting change.

## 4. Australian Privacy Act applicability: owner and accountant confirmation
Whether Mawica is an "APP entity" depends on annual turnover (≤ $3m exemption) and the exceptions, such as trading in personal information. The Privacy Policy is drafted to APP-style transparency anyway. That is good practice, and it stays accurate whether or not the Act applies.

## 5. Data retention (Phase 2.5)
See `MAWICA-DATA-RETENTION-MATRIX.md`.

**Mandatory gaps:**
- (1) Account deletion can't be carried out in production today, for two reasons:
  - the database is private, and there is no operator tool or job;
  - `requestAccountDeletion` needs a **deletion registry**, which is not configured in production. `src/modules/account/registry.ts` marks this "a production release blocker", and without it deletions stop before removing data.
- (2) Expired sessions (with raw IP and user agent), reports and orphan photos are only removed by manual commands. None of those commands can run in production today (blocker **B12**).

## 6. Content moderation (Phase 2.6)
See `docs/launch/moderation-workflow.md`.

Report submission works, but:
- nobody is alerted;
- review and card removal need the admin CLI, which **cannot reach production** (B12);
- there is no suspension feature.

The proposed manual workflow covers:
- daily review;
- urgent categories: CSAM goes to ACCCE/eSafety, with no copying or forwarding;
- privacy and copyright handling;
- removal;
- repeat offenders;
- a private moderation log.

**Owner:** name the responsible person and set realistic response times.

## 7. B12: production operator path (new mandatory blocker)
The admin CLI and the deletion workflow need database access, which the private network blocks. Production builds only `web` and `migrate` images (`.github/workflows/deploy-production.yml:86-87`). The Dockerfile already has a `jobs` target containing `src` and `scripts`.

| Option | What | Infrastructure / cost | Effort |
|---|---|---|---|
| **1 (recommended)** | Build the existing `jobs` target in the production workflow, and add a **Manual** Container Apps job `caj-mawica-prd-admin` that runs `scripts/admin.mts` (reports, remove, purge, purge-media). Add a reviewed operator script for account deletion with a minimal production registry, e.g. a file in an existing Key Vault-adjacent store, or an append-only table in a separate database. | One manual job: no standing cost, billed per run (cents). Template change, PR, What-If, approval. | M–L |
| 2 | Interim: per-request, one-off, **approved** SQL run through the existing roles job image (it has `psql`), with a reviewed SQL script that mirrors `removePersonalData` and an offline deletion log kept by the owner. | None new. | S per request, higher risk |
| 3 | Delay the public launch until option 1 exists. | — | — |

**Owner decision required.** Without option 1 or 2, Mawica cannot honour deletion requests, remove reported cards or run the retention clean-ups that the Privacy Policy describes.

## 8. Marketing claims (Phase 5)
Release commit `23ef004` (can be dropped) removes "Australian made & owned", "Launching in 7 countries" and the country list. It uses evidence-based wording: "Based in Victoria, Australia" (ABN Lookup: VIC 3168) and "Cards open in any modern browser, wherever your people are" (technical availability).
- "Australian owned" needs evidence of the partners' residency or citizenship and no foreign ownership.
- The "Made in" safe harbours cover goods, not services.
- The 7-country claim is **not substantiated** for 5 of the 7 countries (§3).
- Suggested alternatives:
  - "Designed and built in Victoria, Australia by a small family-owned business" (needs your confirmation);
  - "Now live in Australia, more countries coming".
