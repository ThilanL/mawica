# Mawica — Final Public Launch Readiness Report (free-only)

Prepared 7 December 2026, after owner acceptance passed 15/15 on the private production app (revision `ca-mawica-prd--ulfh7cy`, image `ce9f4ca7c0bd`, main `5158ba00aeba`). Nothing in this report has been executed: no DNS, ingress, image, payment, email or data change. Each step marked **OWNER** or **APPROVAL** waits for the owner.

Companion: `MAWICA-PRODUCTION-SOFT-LAUNCH-READINESS-REPORT.md` covers the deployment history, post-deployment verification and acceptance results.

## 0. Where we are

| Area | State |
|---|---|
| Production app | Private: one owner `/32` Allow rule. Healthy, 0 restarts, owner acceptance 15/15. |
| Payments | Off: code-constant gates, billing routes 404, no Stripe configuration. |
| Card-delivery email | Off: `EMAIL_DELIVERY_ENABLED=0`. |
| Sign-in email | Live: Resend, `no-reply@mail.mawica.com`. |
| Domain | **Done (7 Dec 2026).** `www.mawica.com` is bound to production with an Azure managed certificate (to 7 Jun 2027), and the runtime URL is www. The apex gives a GoDaddy 301 → `https://www.mawica.com/` (root only; deep apex paths 404, accepted as P1). Still no MX at the apex (B4). |
| Open blockers | ~~B2 domain~~ (done), **B3** legal pages, **B4** support mailbox (plan: `MAWICA-SUPPORT-MAILBOX-PLAN.md`), **B7** artwork and asset rights. |
| Cost so far | AUD 0 reported (billing lags); budget AUD 150/month with alerts. |

The public launch is **NO-GO** until B2, B3, B4 and B7 are closed and the final checklist (§7) passes.

---

## 1. B2: production domain

### 1.1 Facts (read-only, 7 December)
- GoDaddy is the DNS host (`ns07/ns08.domaincontrol.com`). There is no CAA record, so any CA may issue.
- The Container App has a `customDomainVerificationId`; that value goes into the `asuid.www` TXT record. It is not secret, but it is read at execution time and not copied here. The environment's static IP is `4.195.38.x`, needed only for apex option (b).
- **Share links and QR codes are not stored.** They are built per request from the runtime `NEXT_PUBLIC_SITE_URL`:
  - `api/cards` returns `url`;
  - `c/[slug]/qr.png`;
  - the scheduling `link`.

  Every existing card, including the owner's test cards, shows `https://www.mawica.com/c/<slug>` once the runtime URL is switched. No data migration.
- Canonical, Open Graph, sitemap and robots are built into the image as `https://www.mawica.com`. **No rebuild is needed.**
- Sessions are host-only cookies. After the switch, test accounts sign in again on www; the old Azure-host session simply stops being used.
- After the switch, the Azure default host still serves the site. While ingress is restricted, only the owner can reach it; after launch, anyone can. Sign-in and publishing from that host are refused: its Origin is no longer trusted, so those requests get 403. Cards viewed there still render, and canonical tags point to www. Optional improvement **L1**: a 301 from the Azure host to www, which needs a small code change and a new image, so it is not part of this launch.

### 1.2 Records (GoDaddy, owner applies)
| Record | Host | Value | When |
|---|---|---|---|
| TXT | `asuid.www` | the app's `customDomainVerificationId` (`az containerapp show … --query properties.customDomainVerificationId`) | Any time before binding; harmless early |
| CNAME | `www` | `ca-mawica-prd.orangeforest-78f987e0.australiaeast.azurecontainerapps.io`, **directly**, no intermediate CNAME (that blocks issuance and renewal) | Replaces `www CNAME mawica.com`. Today www only reaches GoDaddy's parking page, so there is no real downtime. |
| CAA | (none) | No change needed. If a CAA record is ever added, it must include `0 issue "digicert.com"`. | — |
| TTL | `www`, `@` | 600 s | 24 h before the switch |

Leave untouched: `staging`, `mail.mawica.com` (Resend: `send.mail` MX/SPF, `resend._domainkey.mail`), and `_dmarc`.

Binding (OWNER, after both records resolve): `az containerapp hostname add --hostname www.mawica.com -g rg-mawica-prod-aue -n ca-mawica-prd`, then `az containerapp hostname bind --hostname www.mawica.com -g rg-mawica-prod-aue -n ca-mawica-prd --environment cae-mawica-prd --validation-method CNAME`. Issuance "might take several minutes"; Azure retries if it fails.

**Key constraint (Microsoft Learn, *Custom domains with managed certificates*, 2026):** the app must be "publicly accessible from the DigiCert IP addresses", and this applies "at all times" while the managed certificate is assigned, renewals included. With today's single owner `/32` rule, **issuance would fail.** Choose one:

| Option | How | Pros | Cons |
|---|---|---|---|
| **A (recommended)** | Small `prod.sh`/`app.json` change: `CERT_VALIDATION_CIDRS` adds DigiCert's published validation IPs as extra Allow rules for the issuance window only. The site stays closed to the public, and `LAUNCH=yes` removes all rules later. | Keeps "validate on www before anyone else can". Rules are explicit and temporary. | A code change (PR, tests). DigiCert's list must be read at execution time. |
| B | Bind www at the moment of going public (steps 7, 8 and 11 in one window). | No code change. | The first validation on www happens while public. Mitigated: the same image is already accepted, and rollback (re-apply `OWNER_CIDR`) takes about 5 minutes. |
| C | Bring your own certificate (bought, uploaded to the environment). | No DigiCert reachability needed. | Cost, manual renewal, a private key to manage. Not recommended. |

After launch the app is public, so renewals are fine under A and B.

**Owner decision, 7 December 2026: Option A.** It is implemented as `prod.sh web CERT_VALIDATION=yes` (16 DigiCert addresses next to the owner rule; removed by the next run). The runbook, exact DNS records, private www checklist and rollback are in `MAWICA-CUSTOM-DOMAIN-RUNBOOK.md`.

### 1.3 Apex redirect
Recommended: **GoDaddy domain forwarding**, `mawica.com` → `https://www.mawica.com`, **301 (permanent), forward only, no masking.** Masking frames the site, can show a blank page and hurts SEO.
- GoDaddy says HTTPS is applied automatically to forwarded domains, but this could not be confirmed independently, and path preservation is not documented. **Verify after enabling:** `curl -vI https://mawica.com/`, `curl -I http://mawica.com/about` (expect 301 to `https://www.mawica.com/…` with a valid certificate).
- Enabling forwarding locks the apex A record. MX and TXT records (for the mailbox and `_dmarc`) are unaffected.
- **Fallback, if HTTPS or paths fail:** point the apex A record at the environment's static IP, add an `asuid` TXT, and use an apex managed certificate (HTTP validation, which needs public reachability, so do it at launch), plus a host redirect apex→www in `src/proxy.ts`. That is a code change and a new image, and `app.json` supports only one custom domain today, so the template needs a second one. Prepare only if the GoDaddy check fails.

### 1.4 Runtime URL switch
`SITE_URL=https://www.mawica.com CUSTOM_DOMAIN=www.mawica.com CUSTOM_DOMAIN_CERT_ID=<managed cert id> APPROVED=yes … prod.sh web ce9f4ca7c0bd`, same image digest.
- `prod.sh` accepts only an empty `SITE_URL` (the Azure host) or exactly `https://www.mawica.com`. It carries the custom domain and certificate forward on every later run.
- **With option A: keep `OWNER_CIDR`, and not `LAUNCH=yes`, in this step.** With option B this step is combined with going public. The site moves to www while still private, so the owner validates on the permanent domain before anyone else can reach it.

### 1.5 Validation on www (owner-only, before going public)
1. `https://www.mawica.com/api/health` → 200. The certificate is the Container Apps managed certificate (DigiCert), valid for `www.mawica.com`.
2. `http://www.mawica.com` → 301 to https. `https://mawica.com` and `http://mawica.com` → 301 to `https://www.mawica.com/` with the path kept.
3. Sign in with a new code. The cookie is `__Secure-mawica.session_token` on host `www.mawica.com`, Secure, HttpOnly, SameSite=Lax.
4. Publish one card. The share URL is `https://www.mawica.com/c/<slug>`, the QR code opens it, and an old test card now shows www links.
5. A cross-origin POST from the Azure host with a cookie → 403.
6. The canonical tag, `og:url`, sitemap and robots on www all agree.
7. From mobile data, www → **403** (still private).

### 1.6 Existing cards on the temporary address
- They keep their slugs, and their links and QR codes switch to www automatically.
- Links already copied with the Azure host keep working (owner-only until launch; public afterwards).
- Printed or saved QR images from testing point at the Azure host. They are test artefacts and can be ignored. Optional cleanup of test data only with separate approval.

---

## 2. B3: legal and business requirements

Both legal pages render through `LegalPage` with a visible banner, "Draft for owner and legal review. Not yet approved for publication." Every bracketed `Todo` shows on the page. **Legal review is advised. This is not legal advice.**

### 2.1 Owner inputs required
| # | Input | Used in |
|---|---|---|
| L-1 | Legal entity name (sole trader name or company) | privacy :15; terms :15, :41; footer © line |
| L-2 | ABN (and ACN if a company) | privacy :15; `src/content/company.ts` `abn` |
| L-3 | Registered or contact address (a city is enough for the About page; legal pages need a postal contact) | privacy :15; company.ts `city` |
| L-4 | Contact emails: `hello@` for general use, and either `privacy@` or `hello@` for privacy requests | privacy :15, :44, :52; terms :33, :53; delete page "contact us" (currently no address) |
| L-5 | Phone (optional; hidden when empty) | company.ts `phone` |
| L-6 | Minimum age (13 or 16, per advice) | privacy :56; terms (accounts section to add) |
| L-7 | Governing law and jurisdiction (e.g. Victoria/NSW, Australia) | terms :49 |
| L-8 | Liability, warranties and the Australian Consumer Law carve-outs; Sri Lanka applicability | terms :37; privacy :52 |
| L-9 | Retention: cards (no expiry today?), accounts, photos (orphans deleted after 24 h; removed with the account), logs (proposed 90 days), backups (PITR 35 days), audit and ledger, the welcome-credit email hash kept indefinitely | privacy :23–24, :44, :48; `src/modules/retention/policy.ts` (marked PROPOSED) |
| L-10 | Removal-request response time and the card report review process | privacy :44; terms :33 |
| L-11 | Confirm the "Australian made & owned" and "Launching in 7 countries" claims | about :13, :72, :75, :96; footer :34–35, :70 |

### 2.2 Content corrections (Claude drafts; owner and legal approve)
1. **Privacy:** remove the "no accounts" statement (:44). Describe:
   - accounts, email one-time codes, sessions and the 14-day cookie, named as `__Secure-mawica.session_token`;
   - sign-in rate-limit records and terms acceptance;
   - the wallet, credits and audit;
   - **photo uploads** (Lumi's Wish): EXIF stripped, stored in the database in Australia East, private until published, orphans deleted after 24 h, removed with the account;
   - processors: **Resend** for sign-in codes and **Microsoft Azure, Australia East** for hosting;
   - the welcome-credit email hash kept after deletion (abuse prevention);
   - session storage items.
2. **Terms:** an accounts section (eligibility, suspension, termination). Replace the old per-connection limit with "10 free sends per period plus one premium welcome card". Add photo terms (licence to display, rights and consent of people pictured, removal). Keep the CC BY credits section and extend it as needed (§4).
3. **Delete page and account copy (free-only):**
   - Hide the "Premium passes", "Membership" and payment-record retention text when the user has no passes or membership. Today they always render (delete/page.tsx:33–63, :78).
   - Replace "contact us" with the support address.
4. **Homepage and wallet copy (N3):**
   - The hero rotates Birthday and Wedding slides with "Create Your Free Card", but no such cards exist (`src/content/celebrations.ts:50–82`).
   - The wallet shows "Coming soon — Mawica Plus" (`WalletView.tsx:126–133`).

   Decide whether to remove them, keep Christmas and New Year only, or keep them as they are.
5. Remove the draft banner, and set the "updated" dates, only after approval.

Items 1–5 are **code and content changes** and need a new image. See the launch sequence (§6, step 3).

---

## 3. B4: customer support mailbox (`hello@mawica.com`)

**Recommendation: Zoho Mail Lite** (5 GB, about A$1.65/user/month billed annually, GST included per Zoho AU; IMAP, mobile apps, DKIM). If the owner prefers Microsoft or Google tooling, **Exchange Online Plan 1** (A$6.00, annual, ex GST; mail only) or Google Workspace Business Starter (A$9.90 annual / A$11.80 monthly, ex GST).

| Option | AUD/user/month | Sends as hello@ | Notes |
|---|---|---|---|
| Zoho Mail Lite 5 GB | ~1.65 (annual only) | Yes | Cheapest real mailbox. Use the MX/SPF/DKIM values shown in the Zoho admin console (AU data centre). |
| Zoho Mail Forever Free | 0 | Yes (web/app only, no IMAP) | Availability in the AU data centre is unconfirmed. |
| Exchange Online Plan 1 | 6.00 (annual, ex GST; may be a promotion) | Yes | Outlook. MX `<token>.mail.protection.outlook.com`, `autodiscover` CNAME, 2 DKIM CNAMEs. |
| Microsoft 365 Business Basic | 10.50 (annual, ex GST) | Yes | Adds Teams and OneDrive; not needed. |
| Google Workspace Business Starter | 9.90 annual / 11.80 monthly (ex GST) | Yes | Gmail. MX `smtp.google.com`. |
| GoDaddy Microsoft 365 Email Essentials | 1.99 first year, then ~8.99 | Yes | Promotional; renews higher. |
| Fastmail Business Standard | 7.50 annual / 9 monthly | Yes | Business Basic has no custom domain. |
| ImprovMX free / Cloudflare Email Routing | 0 | **No** (receive and forward only) | Replies sent "as hello@" via a personal mailbox fail DMARC `p=quarantine`. Cloudflare also requires moving DNS off GoDaddy. Not recommended. |

Prices are from provider pages, gathered 7 December 2026. Confirm at sign-up. Microsoft's monthly price and Zoho's AU free-tier availability could not be confirmed.

**DNS (apex `mawica.com`, owner at GoDaddy):**
- The provider's MX records.
- **One** SPF TXT at `@`, for example `v=spf1 include:<provider> -all` (or `~all` while testing). Never two `v=spf1` records.
- The provider's DKIM records, enabled **before** sending live mail.
- Microsoft only: the `autodiscover` CNAME.

**No conflict with Resend.** Its records live at `send.mail.mawica.com` and `resend._domainkey.mail.mawica.com`, separate DNS names. Keep `_dmarc` (`p=quarantine`): mail from hello@ passes through the provider's aligned DKIM. Coexists with apex forwarding, since forwarding touches only the A record.

**Test:**
- From an outside address to hello@ → received.
- hello@ → a Gmail and an Outlook address → headers show `dkim=pass` and `dmarc=pass`.
- A sign-in code from production still arrives (Resend unaffected).

**Product follow-up (content release):** use hello@ (or privacy@ as an alias) on the legal pages and in the delete page's "contact us".

---

## 4. B7: artwork and asset rights

### 4.1 Inventory
- **The six free cards are marked `status: "placeholder"`** (`src/content/artwork.ts:26–35`).
  - The create wizard's preview step shows "Illustration is temporary while final artwork is produced." for every free card (`CreateWizard.tsx:342`). Recipients never see it.
  - All six now play as Mawica's own WebGL 3D scenes. The flat illustrations are only the no-WebGL fallback, so the notice overstates the problem.
- Premium Lumi's Wish and the cinematic version are Mawica's own work. No notice.
- **Catalogue thumbnails** (36): Mawica's own renders of the 3D scenes.

### 4.2 Rights and licences
| Asset | Licence | Status / action |
|---|---|---|
| Log cabin (rivetech) and elk (WildMesh 3D), Sketchfab | **CC BY 4.0**: attribution required | Credited on `/terms` and in `CREDITS.md`. **Not embedded in the downloadable AR files** (`snow-globe.usdz/.glb`), which redistribute the models. Action: write the credit into the GLB `asset.copyright` and USDZ metadata (recommended in stage B, never done), or add a credit link on the snow-globe card. |
| Poly Haven lamp, HDRI and textures | CC0 | No action. |
| Google fonts (Caveat, Fraunces, Plus Jakarta Sans) | SIL OFL | No UI credit needed. Record in the credits file. |
| **3 music tracks** (`public/music`, AI-generated by the owner) | **Unconfirmed** | Blocking. The owner confirms the generating service, plan tier and its commercial-use terms. Otherwise disable the music until confirmed (a code change). |
| **Hero videos** (christmas, birthday, wedding; seedance-2.0) and **hero stills and backgrounds** | **Unconfirmed provenance and terms** | Blocking. The owner confirms they are original generations usable commercially, and names the service and terms. If Birthday and Wedding are removed (N3), those two videos go too. |

### 4.3 Owner decisions to close B7
1. Launch with the current 3D cards and remove the "temporary" notice (set `status: "production"`, a code change), **or** supply final art first.
2. Confirm the music rights (or disable music).
3. Confirm the hero video and still rights (or replace them).
4. Choose the CC BY placement for AR (embed in the files, or a credit link).
5. Optional clean-up: about 20 MB of unreferenced AR files (`public/ar/christmas-tree*`, `special-gift*`, `snow-globe*.glb`).

---

## 5. Final launch preparation

### 5.1 Public availability monitoring
- Already in the template, conditional on public ingress. When `ALERTS=yes` and `LAUNCH=yes` together, `prod.sh web` creates:
  - `webtest-mawica-prd-health`: a standard test of `GET <SITE_URL>/api/health` from Sydney and Singapore every 15 minutes;
  - `alert-mawica-prd-health-down`.
- It targets www once `SITE_URL` is set. About AUD 10/month.
- **Existing alerts:**
  - restarts: 3 or more in 15 minutes;
  - server errors: 10 or more in 15 minutes;
  - both go to `ag-mawica-prd`.
- After launch, confirm the web test turns green within 30 minutes and the alert stays resolved.

### 5.2 Budget and operational monitoring
- `budget-mawica-prd`: AUD 150/month, with alerts at actual 75%, actual 100% and forecast 100%.
- Watch for the first 48 hours:
  - replica count (the scale rule allows 1–3);
  - PostgreSQL CPU and connections (B1ms);
  - Log Analytics ingestion (the free 5 GB/month);
  - Resend sending volume against the plan limit;
  - the sign-in rate-limit 429s.
- Optional: an Azure Monitor metric alert on PostgreSQL CPU above 80% for 15 minutes (about AUD 0.15/month).

### 5.3 SEO, sitemap and robots (verified on the image; recheck on www)
- Canonical and `og:url` are `https://www.mawica.com`. No `x-robots-tag: noindex`.
- `robots.txt`: `Allow: /`; disallows `/c/`, `/api/`, `/lab/`, `/account` and `/sign-in`; `Sitemap: https://www.mawica.com/sitemap.xml`.
- The sitemap has 5 URLs: `/`, `/about`, `/create`, `/privacy`, `/terms`.
- After launch, optional: verify the domain in Google Search Console (a TXT record at the apex, owner) and submit the sitemap.
- Known: `/c/` is disallowed, so X/Twitter card previews may not render (N6).

### 5.4 Final security verification (on www, after the domain switch, before going public)
- Repeat the post-deployment Phase A and B checks on www:
  - headers, HTTPS redirect and HSTS;
  - billing 404 and webhook 503;
  - the auth allow-list (404 for other auth paths);
  - CSRF 403;
  - secure cookies;
  - no sandbox strings.
- Confirm two client IPs get separate rate-limit buckets (`TRUSTED_PROXY_HOPS=1`), from Wi-Fi and from mobile data, once public.
- `ENABLE_PROXY_DEBUG`, `ADMIN_TOKEN`, `MAWICA_NOINDEX` and `STRIPE_*` are unset (verified).
- Optional (**APPROVAL**): one run of the `caj-mawica-prd-dbroles` job, which re-applies the same grants idempotently and prints the read-only inventory (row counts, plan and entitlements). It confirms database grants and test data after acceptance. It is a production job run, so it needs approval.

### 5.5 Rollback procedures
| Change | Rollback | Time |
|---|---|---|
| New image (content fixes) | `prod.sh web <previous tag>` (digest-pinned; `ce9f4ca7c0bd` is the known-good one). No migration in the content release. | ~5 min |
| Runtime URL switch to www | `az containerapp update … --set-env-vars NEXT_PUBLIC_SITE_URL=<azure host> BETTER_AUTH_URL=<azure host>` (`prod.sh` carries `SITE_URL` forward, so an empty value does not revert; see the runbook §7). | ~2 min |
| `www` CNAME | Restore `www CNAME mawica.com` at GoDaddy (TTL 600 s set beforehand). | 10–60 min |
| Apex forwarding | Remove the forwarding in GoDaddy; GoDaddy restores its parked A records. | 10–60 min |
| Going public | `OWNER_CIDR=<ip>/32 … prod.sh web <tag>` without `LAUNCH`: back to private (the restriction is re-applied). | ~5 min |
| Data | PITR to a **new** server (35 days); never down-migrate (see the companion report §6). | 30–60 min |
| Support mailbox | Remove the MX records; Resend sending is unaffected (separate subdomain). | 10–60 min |

### 5.6 Free-only launch announcement (draft for the owner)
> **mawica. is live.** Make a magical 3D Christmas or New Year card in a minute: a glowing snow globe, a sparkling tree, a gift that opens in your hands. Personalise it, share it by link or QR code, and let them see it in AR on their phone. It's free: sign in with your email and send up to 10 cards a month, plus one premium Lumi's Wish card on us. www.mawica.com

Keep claims to what launches. No Birthday or Wedding cards, no Plus, no payments. "Launching in 7 countries" only if confirmed (L-11).

---

## 6. Step-by-step execution plan (every step waits for the owner's approval of that step)

| Step | What | Who | Production change? |
|---|---|---|---|
| 1 | **Decisions and inputs:** the L-1…L-11 legal and business inputs, the B7 decisions (§4.3), the mailbox provider (§3), and the copy decisions (§2.2 item 4). | OWNER | No |
| 2 | **Support mailbox:** sign up, add MX/SPF/autodiscover at GoDaddy, test that `hello@` receives and sends; confirm DMARC passes and Resend still passes SPF and DKIM. | OWNER (Claude verifies DNS read-only) | DNS (mail only) |
| 3 | **Content release (code):** final legal pages without the draft banner, account/delete copy, hero/wallet copy, the artwork status, music and AR credit decisions, `company.ts` details. Claude prepares on a branch with tests, then a PR; merged after review. | Claude → OWNER approves the PR | No |
| 4 | **Build the image:** `deploy-production` workflow, `build-only`, from main. New tag; bundle guard. | OWNER approves the workflow run | Registry only |
| 5 | **Private deploy of the new image:** `APPROVED=yes … prod.sh app-what-if <tag>`, then `… prod.sh web <tag>` (OWNER_CIDR kept, no migration). Claude verifies read-only, and the owner re-runs a short acceptance (legal pages, copy, a card). | OWNER runs | App revision |
| 6 | **Lower the TTLs:** `www` and the apex to 600 s, 24 h before step 7. | OWNER | DNS (TTL only) |
| 7a | **(Option A only) code:** `CERT_VALIDATION_CIDRS` support in `prod.sh` and `app.json`, with tests; PR; merged. Then `… prod.sh web <tag>` with the DigiCert IPs added (still closed to the public). | Claude → OWNER | Ingress (narrow, temporary) |
| 7 | **Bind www:** `asuid.www` TXT → switch the `www` CNAME to the Azure host → `az containerapp hostname add` + `bind --validation-method CNAME` (managed certificate). Option B: do steps 7, 8 and 11 together in one window. | OWNER | DNS + app |
| 8 | **Runtime URL switch (still private):** `SITE_URL=https://www.mawica.com CUSTOM_DOMAIN=… CUSTOM_DOMAIN_CERT_ID=… … prod.sh web <tag>`. Run validation §1.5 and security §5.4 on www. | OWNER runs; Claude verifies | App config |
| 9 | **Apex redirect:** GoDaddy forwarding (301, no masking) to `https://www.mawica.com`. Verify http and https on the apex. | OWNER | DNS |
| 10 | **Final GO/NO-GO** (§7). | OWNER | No |
| 11 | **Go public:** `LAUNCH=yes ALERTS=yes APPROVED=yes … prod.sh web <tag>`. Removes the IP rule, creates the availability test and the health-down alert. Then set the GitHub variables `PROD_IP_RESTRICTED=0` and `PROD_SMOKE_TEST_URL=https://www.mawica.com` (or empty). | OWNER | **Public** |
| 12 | **Post-launch checks (first hour):** www from mobile data → 200, the web test green, a sign-in from a second network, one card publish, no alerts. Then the announcement. | OWNER + Claude read-only | No |
| 13 | **Monitor for 48 h:** alerts, replicas, DB CPU, cost, Resend volume. | Claude read-only, OWNER | No |

Option A: step 11 also removes the temporary DigiCert rules (`LAUNCH=yes` sets no rules).

Not in this plan, and still off: payments (Stripe), card-delivery email, self-service account deletion (a code gate), Front Door/CDN (N1), the Azure-host redirect (L1).

---

## 7. Final GO/NO-GO checklist

- [ ] B2: certificate-validation approach chosen (A or B, §1.2); www bound with a valid managed certificate; apex 301 → www (http and https); the runtime URL is www; validation §1.5 passes.
- [ ] B3: the privacy policy and terms are final (no `[…]`, no draft banner), owner-approved (legal review advised); the entity, ABN and contact are shown.
- [ ] B4: `hello@mawica.com` receives and sends; the delete page and the legal pages show a working contact.
- [ ] B7: artwork decision made (notice removed, or final art); music and hero media rights confirmed; CC BY credit placement done.
- [ ] Copy matches the launch (no Birthday/Wedding call to action without cards, no Plus teaser), or the owner explicitly accepts it.
- [ ] The new image was privately re-accepted (step 5); the security checks on www pass (§5.4).
- [ ] Payments off (billing 404), card-delivery email off, no sandbox content.
- [ ] Alerts active, with the availability test created at launch; budget alerts active.
- [ ] Rollback commands written down with the current known-good tag.
- [ ] The owner approves going public (step 11).

**Current decision: NO-GO for public launch** (B2, B3, B4 and B7 open). **GO to start steps 1–2**, which need no production change other than the owner's mail DNS.
