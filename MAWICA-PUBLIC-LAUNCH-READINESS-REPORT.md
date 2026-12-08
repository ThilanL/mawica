# Mawica: public launch readiness report (free-only)

Prepared 8 December 2026 (audit at about 22:30 UTC on 7 Dec). Covers phases L1–L8. Every production change is run by the owner after explicit approval. **Recommendation: NO-GO for public launch today.** GO for L5 (restore owner access) now. Details in §6.

Companion documents:
- `MAWICA-PUBLIC-LAUNCH-RUNBOOK.md` (the steps);
- `MAWICA-PUBLIC-LAUNCH-ROLLBACK-PLAN.md`;
- `MAWICA-48-HOUR-MONITORING-PLAN.md`;
- `MAWICA-SUPPORT-MAILBOX-PLAN.md` (B4);
- `MAWICA-CUSTOM-DOMAIN-RUNBOOK.md` (B2 history).

The earlier reports (`MAWICA-FINAL-PUBLIC-LAUNCH-READINESS-REPORT.md` and `MAWICA-PRODUCTION-SOFT-LAUNCH-READINESS-REPORT.md`) stay as history. Where they differ, this report supersedes them.

Legal review is advised. Nothing here is legal advice.

---

## 1. L1: current state (read-only evidence)

| Area | State |
|---|---|
| Code | `main` = `135a551` (PR #43); CI #82 and #83 green. The local checkout has 9 docs-only commits on top, not pushed. Issue #42 (a deadlock flake in one test) is open and doesn't block launch. |
| Production app | `ca-mawica-prd`: Succeeded/Running. Revision **`ca-mawica-prd--0000001`**: Healthy, 100% traffic, 1 replica, 0 restarts since 7 Dec 12:41 UTC. Scale 1–3 (http rule). 0.5 vCPU / 1 GiB. |
| Image | Tag **`ce9f4ca7c0bd`** (digest `sha256:48acd714f10d…`): the only tag in `acrmawicaprdkg2gr`. The inactive revision `ca-mawica-prd--ulfh7cy` runs the same digest with the old Azure-host URL. |
| Ingress | External, `allowInsecure: false`. **1 rule, `owner`. It no longer matches the owner's current IP** (the ISP address changed), so www returns 403 to everyone including the owner. Fixed in L5. |
| Domain | B2 **complete**: www bound (`SniEnabled`, managed certificate `mc-cae-mawica-prd-www-mawica-com-4297`, DigiCert/GeoTrust, valid to 7 Jun 2027). The runtime URL is www. The apex gives a GoDaddy 301 to `https://www.mawica.com/` (root only; deep paths 404, accepted as P1). |
| Database | `psql-mawica-prd-kg2gr`: PostgreSQL 17, Burstable B1ms, 32 GB with auto-grow, **private network only** (VNet-delegated, no public access). PITR **35 days**, earliest restore 6 Dec 21:37 UTC. No geo-redundant backup and no HA. Last 24 h maximums: CPU 18.6%, 18 connections, storage 13%. Database `mawica`. |
| Jobs | `caj-mawica-prd-migrate` and `caj-mawica-prd-dbroles`, both Manual. **There is no delivery worker** (see B9). |
| Config | `NEXT_PUBLIC_SITE_URL` = `BETTER_AUTH_URL` = `https://www.mawica.com`. `EMAIL_PROVIDER=resend`, `EMAIL_FROM_AUTH=no-reply@mail.mawica.com`, **`EMAIL_DELIVERY_ENABLED=0`**, `MAWICA_DEPLOY_ENV=production`. **No `STRIPE_*` variables.** Billing checkout, subscription and portal → 404; webhook → 503. |
| Monitoring | Action group `ag-mawica-prd` (1 email receiver, enabled). Scheduled-query alerts `alert-mawica-prd-restarts` and `alert-mawica-prd-server-errors` (enabled). App Insights `appi-mawica-prd` (90 days, workspace-based) with the default Failure Anomalies detector. Log Analytics `log-mawica-prd`: 30 days retention, **1 GB/day cap**. No availability test yet; it is created at launch with `ALERTS=yes`. |
| Budget | `budget-mawica-prd`: AUD 150/month; current spend reported AUD 0.00 (billing lags). |
| Staging | `ca-mawica-stg--0000020` Running. No writes since 7 Dec 01:00 UTC. Untouched. |
| GitHub variables | `PROD_URL=https://www.mawica.com`, `PROD_SMOKE_TEST_URL=https://www.mawica.com`, `PROD_IP_RESTRICTED=1`. |
| Mail | Zoho Mail Lite (apex MX, SPF, DKIM `zmail`) for hello@. Resend (`send.mail`, `resend._domainkey.mail`) for sign-in codes. DMARC `p=quarantine`. |

---

## 2. Consolidated blocker list

Classes:
- **M**: mandatory before public launch.
- **O**: owner confirmation required.
- **N**: non-blocking improvement.
- **P**: deferred to the paid launch.

Effort: XS < 1 h, S ≈ ½ day, M ≈ 1 day, L > 1 day (Claude's engineering time; owner time not included).

### 2.1 Mandatory before public launch (M)

| # | Blocker | Evidence | Required action | Effort |
|---|---|---|---|---|
| **B5-IP** | The owner is locked out of production | The owner rule ≠ the owner's current IP; www → 403 (read 7 Dec 22:30 UTC) | **L5:** the What-If is clean (§3). The owner runs `prod.sh web` with the new `OWNER_CIDR`. | XS (owner) |
| **B3a** | Privacy policy contradicts the implemented behaviour | Privacy says: <br>• "Creating and viewing cards sets no cookies" (:27); publishing requires sign-in, which sets `__Secure-mawica.session_token`. <br>• "no accounts" (:44). <br>• Account data kept "only if you create an account" (:23); an account is required to publish. <br>• Undisclosed: sessions store the **raw IP address and user agent** (`prisma/schema.prisma:116-117`, `auth.ts:50`); Lumi's Wish **photos** and **music** choice; `sessionStorage` keys (`CreateWizard.tsx:111,161`, `DeleteAccount.tsx:33`). <br>• The cookie lasts 14 days from **last use** (`updateAge`, `auth.ts:45`), not 14 days flat. <br>• Processors are not named. | Rewrite the privacy policy to match the code. Name the processors: Microsoft Azure (Australia East), Resend (sign-in codes), Zoho (support mail). | M |
| **B3b** | Terms contradict the limits; required sections missing | Terms :37 says the limit is "per connection". The real limit is per account: **10 sends per month plus 1 lifetime welcome premium credit** (`migration 20261110133003_card_wallet:218-220`). There are no accounts/eligibility, photo-content or governing-law sections. 5 `[Todo]` remain. | Rewrite: accounts, eligibility (age), user content and photos (licence, consent of people pictured, removal), actual free limits, ACL wording, governing law. | M |
| **B3c** | Business identity and contact | `company.ts` `abn`, `city` and `phone` are empty. The footer shows "© 2026 mawica." Privacy has 9 `[Todo]`, terms 5. A draft banner shows (`LegalPage.tsx:4-12`). | The owner supplies the details in §2.5. Remove the banner **only after** approval. | S (after inputs) |
| **B3d** | Account deletion over-promises | `ACCOUNT_GATES.selfServiceDeletion=false`. `DeleteAccount.tsx:54` says "Contact us and we'll delete your account" but gives **no address**. The only deletion script (`scripts/e2b-b5-close-account.mts`) **refuses production**. The delete page always shows premium passes, membership and 7-year payment records (`delete/page.tsx:33-63, :78`). | Add hello@ (or privacy@). Write a manual, production-safe deletion procedure using the existing `removePersonalData` (`deletion.ts:322-335`). It needs a reviewed, approval-gated production job or script; no new feature. Hide the paid-only sections for free users. | M |
| **B3e** | Retention wording vs reality | Report deletion (90 days) and orphan-photo purge (24 h) only run when someone runs `npm run admin -- purge` / `purge-media` by hand. `retention/policy.ts:10` is marked "PROPOSED". The welcome email hash is kept indefinitely (`wallet.ts:40`). | **Either** state the real practice (periodic manual purge by the operator) **or** schedule a purge job (infrastructure plus cost). Recommended: wording plus a weekly owner purge in the monitoring plan. The owner approves the periods. | S |
| **B3f** | Age eligibility | There is no age gate. Sign-in only links the Terms (`SignInForm.tsx:90`), and `termsAcceptedAt` is set automatically. | The owner sets the minimum age (with advice). State it in the Terms and Privacy. Add a sign-in acknowledgement line if advised. | S |
| **B9** | **Scheduled cards are never delivered** | "Schedule for later" is live (`CreateWizard.tsx:533`). `/api/schedules` has no gate. `runDeliveryCycle` is only called by the local `scripts/delivery-worker.mts`. Production has **no** delivery job (`app.json`: 2 Manual jobs only). About :27 and Privacy :24 promise scheduling. | **Recommended:** hide scheduling for the free launch: a server-side gate that returns 404 plus hiding the UI. No new feature. The alternative, a timer job, adds infrastructure, cost and tests. Check whether any production schedules already exist (the owner's acceptance tests) and cancel them, which refunds credits. That is a data change and needs approval. | S |
| **B7a** | Unconfirmed media rights | **Music** (3 AI tracks, `public/music/README.md`, terms not recorded). **Hero videos and posters**: christmas, birthday and wedding are all seedance-2.0 (`public/art/hero/videos/ASSETS.md`). **Final CTA image** `art/cta/family-connection-*` (no provenance at all). **Brand logo and icons** (no provenance). | The owner supplies the evidence in §2.5 for each item, **or** the content release hides it: music off (`music/catalogue.ts:46,54,62` `active:false`, default `MUSIC_NONE`), a poster-only or single-slide hero, the CTA swapped to an own render. | S |
| **B7b** | CC BY attribution missing in the AR download | `public/ar/snow-globe{,-still}.usdz` contains the CC BY 4.0 cabin (rivetech) and elk (WildMesh 3D) with no credit metadata. The credit currently exists only on `/terms`. | Add a visible credit line beside the snow-globe AR button, or re-export the USDZ with credit metadata. | S |
| **B7c** | Unverified and stale files are still publicly downloadable | `Dockerfile:36` copies all of `public/`. Stale `public/ar/christmas-tree*`, `special-gift*` and `snow-globe*.glb` (about 19 MB; the GLBs hold the CC BY models without credit), old hero stills, `public/hero/*.svg`. | Exclude them from the image (`.dockerignore`) in the content release. | XS |
| **B10** | Copy promises things that don't launch | The hero rotates Birthday and Wedding slides with "Create Your Free Card", but no such cards exist (`celebrations.ts:50-82`). The wallet shows "Coming soon: Mawica Plus" (`WalletView.tsx:126-133`). | The owner decides (O-4/O-5). The default for the content release is to remove them. | XS |
| **B4** | Support mailbox acceptance | M1–M4 pass. M5/M7 pass per the owner. Remaining: M6 `privacy@` alias, M8 and authentication headers, M9 (needs L5), M10. | Per `MAWICA-SUPPORT-MAILBOX-PLAN.md` §8. | XS |
| **B11** | Content release image and private acceptance | B3, B7, B9 and B10 change code and content, so a new image is required. | PR → CI → `deploy-production` build-only → private `prod.sh web <new-tag>` → L6 acceptance on www. No migration expected. | M (with B3/B7/B9) |

### 2.2 Owner confirmation required (O)

| # | Item | Evidence | Action |
|---|---|---|---|
| O-1 | The "Australian made & owned", "Launching in / available in 7 countries" and "Available worldwide" claims | About :13, 72, 75, 90, 92, 96, 158; footer :34-35, 70. No geo restriction; AUD only. | Confirm or soften. |
| O-2 | International scope (Sri Lanka and the other countries) for the terms and ACL wording | Not enforced in code. | Decide the scope statement. |
| O-3 | Report review SLA and reviewer | Reports are reviewed only through the admin CLI; no alerting. | Name the reviewer and response time (e.g. 2 business days). Add a daily check to the monitoring plan. |
| O-4 | Birthday and Wedding hero slides | See B10. | Remove (recommended) or keep. |
| O-5 | Wallet "Mawica Plus" teaser | See B10. | Remove (recommended) or keep. |
| O-6 | The "temporary illustration" notice on the 6 free cards | `artwork.ts:27-32` `status:"placeholder"`; `CreateWizard.tsx:342`. The cards are full 3D scenes. | Set `production` (recommended) or keep. |
| O-7 | Retention periods | Log Analytics 30 days vs "90 days" in the draft; PITR 35 days vs "30 days" in the policy; welcome hash indefinite; cards have no expiry. | Approve the periods (§2.5 item 9). |
| O-8 | No geo-redundant backup or HA | The database is single-zone; PITR is 35 days in-region. | Accept for the soft launch (recommended; no extra cost) or enable later (costs extra). |
| O-9 | Alert recipient at launch | The action group has 1 receiver. `ALERTS=yes` prompts for the address. | Re-enter the same address (or use hello@mawica.com). |

### 2.3 Non-blocking improvements (N)
- **N-1:** Azure-host → www 301 (a code change).
- **N-2:** apex deep-path forwarding (P2 in the domain runbook).
- **N-3:** a 2048-bit Zoho DKIM key; SPF `~all` → `-all` after a week of clean DMARC.
- **N-4:** GLB/USDZ `asset.copyright`; fonts (OFL) in the credits file.
- **N-5:** `prod.sh` friendly STOP on an `az` failure during the revision wait, and fail early on a Failed revision (PR #43 review notes).
- **N-6:** fix the issue #42 test flake.
- **N-7:** PostgreSQL CPU > 80% metric alert (about AUD 0.15/month).
- **N-8:** Google Search Console verification and sitemap submission.
- **N-9:** `/c/` is disallowed in robots, so social previews may not render.
- **N-10:** about metadata "premium digital greeting cards" (about :13).
- **N-11:** raise the Log Analytics daily cap (1 GB/day) if launch traffic approaches it; when the cap is hit, logs stop for the rest of the day.
- **N-12:** self-service account deletion (`selfServiceDeletion` gate). A manual procedure is enough at launch.

### 2.4 Deferred to the paid launch (P)
Stripe and all billing routes (stay 404, no `STRIPE_*`), subscriptions and membership (`notFound()` when gated), Premium Pass purchases, Mawica Plus, payment-record retention copy, automated card-delivery email (`EMAIL_DELIVERY_ENABLED=0`; a separate approval even before paid).

### 2.5 Information the owner must supply (nothing is invented here)
1. **Legal entity name:** sole trader or company.
2. **ABN** (plus ACN if a company).
3. **Postal or registered contact address**, and the **city** for the About page.
4. **Contacts:** whether the privacy contact is `privacy@` (alias) or `hello@`, and the support address for the delete page and terms. `hello@` is recommended.
5. **Phone** (optional; hidden when empty).
6. **Minimum age** (e.g. 13 or 16, per advice), and whether to show an age confirmation at sign-in.
7. **Governing law and jurisdiction** (state, Australia).
8. **Warranty and liability wording** and the ACL carve-outs (legal review advised); the countries in scope.
9. **Retention periods:** cards, accounts, photos, reports, logs, backups, the welcome email hash, expired sessions.
10. **Report and removal-request handling:** response time and reviewer.
11. **Confirm or soften** the "Australian made & owned" and "7 countries / worldwide" claims.
12. **Decisions:** scheduling (hide, recommended), Birthday/Wedding slides, the Plus teaser, the temporary-artwork notice, the AR credit placement (credit line, recommended).
13. **Media evidence** for each item, or hide it:
    - music: service, plan tier, dates, commercial clause;
    - hero videos and posters: seedance platform, plan, dates, commercial clause, no third-party likeness or logo;
    - CTA image: source and licence/clause; a model release if it is stock;
    - brand logo and icons: who created them and how.
14. Confirmation that Azure (Australia East), Resend and Zoho are named as processors.
15. The "last updated" date, set on approval.

---

## 3. L5: restore owner access (What-If done, 7 Dec 22:25 UTC)

`app-what-if` with `SITE_URL=https://www.mawica.com` and `OWNER_CIDR=<current IP>/32`, image `ce9f4ca7c0bd`.

**ARM validation passed.** The only real change is the `owner` rule's address (old → the current IP). One rule before and one rule after.

These are unchanged:
- **Image:** digest `48acd714f10d…`.
- **Custom domain and certificate:** `www.mawica.com` `SniEnabled` with `mc-…-4297` (before = after).
- **Environment variables:** none differ. Site URLs are www, `EMAIL_DELIVERY_ENABLED=0`, no Stripe.
- **Resources, scale, identity and secrets.**
- **Database, Key Vault, managed identities, role definitions:** Ignore/NoChange.
- **No create or delete.**

Known What-If artefacts, not real changes:
- `exposedPort`, `traffic` and `runningStatus` (server-computed);
- `probes` (the same 3 probes, listed in a different order);
- 15 role assignments: `principalId`/`principalType` are template expressions, and the same principals are re-applied, as in every previous run.

Owner command (after reviewing). Run in your own terminal, from the repo root, on a network you will use for testing:

```bash
APPROVED=yes PROD_SUBSCRIPTION=1b2de81e-beec-4c37-8d3e-8accaa5def36 SITE_URL=https://www.mawica.com OWNER_CIDR="$(curl -s https://api.ipify.org)/32" infra/production/prod.sh web ce9f4ca7c0bd
```

Expect about 2–5 minutes. Then Claude verifies read-only:
- 1 rule equal to the current IP;
- `/api/health` 200;
- the same revision and digest;
- the www binding unchanged.

Your home IP can change again. If it does, repeat this step; public launch removes the need for it.

---

## 4. L6: final private production acceptance (plan; not yet run)

L6 is blocked by B5-IP. It must also run **on the content-release image (B11)**, because B3, B7, B9 and B10 change the pages under test. Running it on today's image would need repeating.

**Automated (Claude, read-only HTTP from the owner IP plus Azure reads):**
- **Health and TLS:**
  - `/api/health` 200; www certificate valid; HTTP→HTTPS 301; HSTS.
  - CSP, `X-Frame-Options`, `Referrer-Policy`, no `x-powered-by`.
- **SEO:**
  - canonical and `og:url` on www;
  - `robots.txt` (Allow /, disallows `/c/`, `/api/`, `/account`, `/sign-in`, `/lab/`; `Sitemap:` on www);
  - `sitemap.xml` (www URLs only);
  - no `x-robots-tag: noindex`.
- **Disabled features:**
  - billing checkout, subscription and portal → 404; webhook → 503;
  - membership and pass pages → 404;
  - `/api/schedules` → 404 after B9;
  - `EMAIL_DELIVERY_ENABLED=0`, no `STRIPE_*`.
- **Request safety:**
  - CSRF: a foreign-Origin POST with a cookie → 403;
  - the auth allow-list (other auth paths → 404);
  - sign-in rate limit (429 after the threshold), on a test address;
  - error pages: 404 page, no stack traces.
- **Content:** legal pages without a draft banner or `[Todo]`; contact `mailto:` links present on the footer, About, delete, privacy and terms pages; no sandbox strings.
- **Accessibility and performance:**
  - Lighthouse (mobile and desktop) on `/`, `/create`, `/about`, `/privacy` and one card page;
  - axe accessibility smoke test.
- **Backups and recovery:**
  - PITR earliest restore within 35 days;
  - the restore procedure documented (restore to a **new** server, never in place);
  - the database stays private-only.

**Manual (owner, on www, from the allowed IP):**
- **Account:**
  - register a **new** email; the code arrives (M9);
  - sign out and in; the session survives a reload;
  - the cookie is `Secure`, `HttpOnly` and `SameSite=Lax`.
- **Wallet:** the free balance shows 10 per month; the welcome premium credit shows once.
- **Cards:**
  - personalise all 6 free cards and the premium Lumi's Wish (photo upload; check the photo is rotated correctly and shows no EXIF location);
  - publish;
  - the share URL is `https://www.mawica.com/c/<slug>`;
  - the QR code opens it;
  - the 3D scene plays.
- **AR:**
  - iPhone (Safari Quick Look: snow globe, tree, gift);
  - Android (Scene Viewer);
  - the CC BY credit is visible next to the snow-globe AR.
- **Layouts:** phone, tablet and desktop for `/`, `/create`, a card and `/account`.
- **Account management:** change the display name; view the delete page (contact shown, no paid sections); a manual deletion request reaches hello@.
- **Links:** the legal pages read correctly; the contact links open mail to hello@ or privacy@, which arrives (M10).
- **Disabled features:** no Plus teaser or Birthday/Wedding call to action (per decisions); no "Schedule for later" (after B9).

**Pass rule.** Every automated item passes. The owner ticks every manual item. Any failure → fix in a new content release and re-run the affected items.

---

## 5. L7: public launch preparation (summary)

See `MAWICA-PUBLIC-LAUNCH-RUNBOOK.md`. The launch What-If (read-only, 7 Dec 22:28 UTC, `LAUNCH=yes ALERTS=yes`, placeholder alert address, today's image) passed ARM validation.

Real changes:
- **ingress rules removed** (public);
- **create** `webtest-mawica-prd-health`: `GET https://www.mawica.com/api/health` every 15 min from Sydney and Singapore;
- **create** `alert-mawica-prd-health-down` (fires when 2 locations fail);
- action group `emailReceivers` (only because of the placeholder address; re-entering the real address leaves it unchanged).

Unchanged:
- the www binding and certificate;
- the image (the content-release image at launch);
- environment variables (www, `EMAIL_DELIVERY_ENABLED=0`, no Stripe);
- the database and Key Vault.

No deletes.

---

## 6. L8: owner approval checklist and recommendation

**Approve and run in order.** Each step is a separate approval.
- [ ] **1. L5 owner IP update** (§3). **Recommended GO now.**
- [ ] **2. Inputs:** the owner supplies §2.5 items 1–15. Legal review of the drafted pages is advised.
- [ ] **3. B4:** M6, M8 and authentication headers now; M9 and M10 after steps 1 and 6.
- [ ] **4. Content release PR** (Claude):
  - B3a–f, B7a–c, B9, B10 with the decisions applied;
  - tests and CI green;
  - the owner reviews and merges. No new features, no migrations.
- [ ] **5. Build:** `deploy-production` workflow, build-only, from main → new tag.
- [ ] **6. Private deploy** of the new tag (What-If, then `prod.sh web <tag>` with `OWNER_CIDR`). Also cancel any production schedules (data change; approval).
- [ ] **7. L6 acceptance:** automated (Claude) and manual (owner). All pass.
- [ ] **8. Final GO/NO-GO**, then **public launch** (runbook step L7-3: `LAUNCH=yes ALERTS=yes`). Set `PROD_IP_RESTRICTED=0`.
- [ ] **9. 48-hour monitoring** per the monitoring plan.

**GO/NO-GO now: NO-GO for public launch.** Open mandatory blockers: B5-IP, B3a–f, B9, B7a–c, B10, B4 (M6–M10), B11.
- None of them needs a new feature or an architecture change.
- Estimated Claude effort after the owner's inputs arrive: about 2–3 working days for the content release, plus about ½ day for acceptance and launch.
- The critical path is the owner's legal and business inputs (§2.5) and the media evidence.

**GO for step 1 (L5)** now. Its What-If is clean, and it preserves the image, domain, certificate, database, configuration, identities, Resend and the payment restrictions.

---

## Update, 8 December 2026: blocker resolution (local preparation; nothing deployed)

**Status:** see `MAWICA-FINAL-OWNER-APPROVAL-CHECKLIST.md` for every blocker's status, evidence, resolution, decision, effort and whether it blocks launch. Still **NO-GO**.

- **L5 done (owner, 7 Dec 22:27 UTC):**
  - 1 rule `owner` = the current IP; `/api/health` 200 from it.
  - The same revision `ca-mawica-prd--0000001` (Healthy, 0 restarts) and image `48acd714f10d…`.
  - www `SniEnabled` with `mc-…-4297` (to 7 Jun 2027).
  - The user-assigned identity and 5 secrets unchanged; the database Ready and private.
  - Staging `--0000020` unchanged.
  - Billing checkout and subscription 404 (portal 405 on GET), `EMAIL_DELIVERY_ENABLED=0`, no Stripe variables.
  - Unauthorised access stays blocked (single /32 rule); the mobile-data check is the owner's.
- **Release branch `release/public-launch-free-v1`** (local; 10 commits on `main` `135a551`):
  - B9 scheduling gate;
  - Christmas-only hero;
  - Plus teaser hidden;
  - claims replaced;
  - CC BY credit;
  - music off and poster-only hero/CTA (droppable, pending rights);
  - public asset exclusions with an inventory test;
  - the 13+ eligibility checkbox (server enforced);
  - legal pages rewritten (draft banner kept).
- **New mandatory blocker B12:** there is no production operator path for reports, card removal, purges or account deletion, and the deletion registry is not configured. See `MAWICA-LEGAL-COMPLIANCE-REPORT.md` §7.
- **Business identity discrepancy** (ABN Lookup: partnership "T.L HETTIGE DON & S.U LIYANAARACHCHI"; no business name listed). See the compliance report §1.
- **New documents:**
  - `MAWICA-LEGAL-COMPLIANCE-REPORT.md`;
  - `MAWICA-COUNTRY-LAUNCH-ELIGIBILITY.md`;
  - `MAWICA-DATA-RETENTION-MATRIX.md`;
  - `MAWICA-ASSET-LICENSING-REGISTER.md` plus the visual board `docs/asset-review/index.html`;
  - `docs/launch/moderation-workflow.md`;
  - `MAWICA-FINAL-OWNER-APPROVAL-CHECKLIST.md`.

### B11 release checks (release branch, `67e95f7`, local, 8 Dec)
| Check | Result |
|---|---|
| Type checking (`tsc --noEmit`) | ✅ clean |
| Lint | ✅ 0 errors (2 existing warnings in `tests/email-resend.test.ts`) |
| Full test suite (vitest, real test database) | ✅ **65 files, 1239 tests passed**. Includes authentication, authorisation, CSRF, rate limiting, wallet/free entitlement, disabled billing routes, the new scheduling-gate API and UI tests, the eligibility tests (UI and server), the deletion workflow, the public asset inventory, and schema/migration drift. |
| Production build (`next build`, SITE_URL www) | ✅ compiled |
| Dependency audit (production deps) | ⚠️ 4 findings, all in the **Prisma CLI tooling chain**, also present on `main`: <br>• `cross-spawn` 7.0.6, critical, Windows-only command and argument injection, via `@prisma/dev`; <br>• `effect` ≤3.22, ReDoS in Schema.TemplateLiteral, via `@prisma/config` → `prisma`. <br>The suggested fix "prisma@6.12.0" is a major **downgrade** and is not acceptable. The runtime server uses the generated client, and the containers run Linux. Classified **non-blocking**. Follow up with a Prisma patch release, or an `overrides` entry for `cross-spawn` (separate PR). |
| Mobile/desktop layout, accessibility, performance | ⏳ Not run (no screenshots by owner rule). Covered by L6 on the content-release image (automated Lighthouse/axe plus owner checks). |

All failures and unresolved issues are listed above. Nothing is pushed or merged.
