# Mawica — Production Soft-Launch Readiness Report (SL-1 to SL-4)

Assessment date: 3 December 2026. Target: free-only public soft launch of www.mawica.com before Christmas 2026.

Scope: read-only assessment plus safe local validation. Nothing was deployed, no DNS was changed, no Azure resource was created, and Stripe live mode was not touched. The staging sandbox testing continues in its own session.

**Decision: NO-GO today. Conditional GO for a free-only launch once the 9 blockers in §2 are closed.** The application code is in good shape. What's missing is the production environment itself, plus launch content and operations.

---

## 1. Current production readiness status

| Area | Status | Evidence |
|---|---|---|
| Production architecture | **Not provisioned** | The Azure subscription holds only `rg-mawica-staging-aue` (and NetworkWatcherRG). The repo has `infra/staging/` only. There is no production template, workflow or Key Vault. |
| Domain / DNS / TLS | **Not pointed at Mawica** | `mawica.com` A → 15.197.148.33 / 3.33.130.190 (GoDaddy hosting/forwarding). `www` CNAME → `mawica.com`. `https://www.mawica.com` fails TLS (connection reset). The apex certificate is GoDaddy DV, valid to 18 May 2027. NS: domaincontrol.com (GoDaddy). |
| Production DB isolation | **Ready by design, not built** | Staging DB `psql-mawica-stg-urw2b` (PostgreSQL 17, B1ms, private access only, 7-day PITR, no geo-backup). Production needs its own server in its own resource group, VNet and Key Vault. No data is copied from staging. |
| Migrations | OK | 22 forward-only Prisma migrations (latest `20261208090000_billing_job_runs`). They run through a migration job inside the VNet (`app.sh migrate`). Policy: never down-migrate; data rollback = point-in-time restore (docs/azure-readiness.md:75). |
| Key Vault / managed identities | Pattern ready (staging), production not built | Staging uses user-assigned identities, KV references and secret-scoped grants. Production mirrors this. |
| Authentication | OK | Email one-time code only (6 digits, hashed, 300 s, 3 attempts). Secure cookies on https, 14-day sessions. Better Auth plus wrapper rate limits. Only 4 auth endpoints are exposed. |
| Admin / RBAC | OK | No web admin surface. Admin is a CLI (`scripts/admin.mts`) needing database access. No role column, and no admin checks that run only in the browser. The debug route needs `ENABLE_PROXY_DEBUG=1` + `ADMIN_TOKEN` (keep both unset in production). |
| Security headers | **CSP missing, HSTS short** | Production candidate sends nosniff, Referrer-Policy, X-Frame-Options DENY and Permissions-Policy, and drops X-Powered-By. **No Content-Security-Policy**; `Strict-Transport-Security: max-age=86400`. |
| Rate limiting | OK, needs config | Covers auth, cards, reports, wallet, media, scheduling and billing. **`TRUSTED_PROXY_HOPS` must be set** for production, or all visitors share one IP bucket. |
| Card publishing / links / sharing | OK | `/c/[slug]` with a real 404 for unknown cards. Copy link, WhatsApp and QR (`qr.png`). Report-abuse is rate-limited. |
| 3D / AR | OK (functional), heavy assets | WebGL detection, reduced motion and lost-context handling. AR is lazy-loaded. `public/` is 59 MB (AR 30 MB, art 13 MB, music 12 MB). AR/music are cached for only 1 h. |
| Storage / media / CDN | OK, no CDN | Photos in Postgres (`CardMediaBlob`), 8 MB upload, re-encoded ≤ 600 KB, byte-sniffed, sandbox CSP. Only the premium cinematic card takes photos. No CDN: Node serves all static files. |
| Privacy / terms / contact | **Not launch-ready** | `/privacy` (9 placeholders) and `/terms` (6 placeholders) are dated "5 November 2026 (draft)" and show `[...]` placeholders to visitors. The listed contact `hello@mawica.com` **cannot receive mail: mawica.com has no MX record**. |
| Monitoring / errors / cost | **Monitoring missing** | No Sentry, Application Insights or OpenTelemetry. `/api/health` checks the DB. Cost guard pattern exists (budget AUD 60 on staging and subscription; month-to-date spend AUD 0.92). |
| SEO | OK | Production robots.txt allows `/` and disallows `/c/`, `/api/`, `/account`, `/sign-in`, `/lab/`. Sitemap lists 5 `https://www.mawica.com` URLs. OG and Twitter images, canonicals, noindex on private pages. Indexable once `MAWICA_NOINDEX` is unset (build-time). |
| Email sending | Ready | Resend sending domain `mail.mawica.com` has DKIM (`resend._domainkey.mail`) and SPF/MX (`send.mail`). DMARC `p=quarantine` at the apex. |

### SL-2 free-only configuration: verified against a production candidate image

Built from a clean `git archive HEAD` (no `.env.local`, no untracked folders) with `NEXT_PUBLIC_SITE_URL=https://www.mawica.com`, `MAWICA_NOINDEX` unset and `MAWICA_DEPLOY_ENV` unset. Run locally with placeholder secrets.

- All 7 `PAYMENT_GATES` are `false`. Premium Pass, Plus, Corporate, Unlimited and Event cannot be bought.
  - `POST /api/billing/checkout/premium-pass` → 404; `GET /api/billing/subscription` → 404.
  - The Stripe webhook (`POST /api/stripe/webhook`) → 503 `webhook_not_configured` before any DB write.
  - `/account/membership` and `/account/purchase/*` render the "couldn't find that page" content with noindex. The HTTP status is 200 because the page streams, so it's a soft 404; see N2.
- **Browser bundles (4.0 MB) contain none of:** test-card numbers, "Sandbox Mode", "Test-payment guide", `staging.mawica.com`, the sandbox account id, `pk_test`/`pk_live`/`sk_`/`rk_`/`whsec_` values. The banner exists only in server code and is gated on `MAWICA_DEPLOY_ENV === "staging"`.
- The welcome gift (1 premium credit per verified new email) is in place, with a permanent HMAC tombstone so it can't be claimed twice. Premium cards stay usable through that credit.
- No staging credentials are in the image. Runtime secrets come from Key Vault.

### SL-3 validation results

| Check | Result |
|---|---|
| Unit/integration tests (`vitest`) | **1167 / 1167 passed** (58 files) |
| Type check (`tsc --noEmit`) | Pass |
| Lint (CI equivalent) | Pass: 0 errors, 2 warnings (`tests/email-resend.test.ts`). Locally `npm run lint` fails only because the untracked `admin/.next` build output gets linted; a CI checkout doesn't have it. |
| Production build | Pass (Docker, linux/amd64, `runner` target). Billing pages and APIs are dynamic (`ƒ`). |
| Dependency audit, production deps | 4 findings, all transitive through the `prisma` CLI package: `cross-spawn` (critical, Windows batch-file injection), `effect` (high, ReDoS), `@prisma/config`, `prisma`. No exposure in the Linux runtime path. Track a Prisma upgrade; **not a launch blocker**. |
| Production infrastructure what-if | **Not possible yet**: there's no production template. It's the first preparation item after approval (§5). |
| Backup / rollback readiness | Pattern proven on staging: PITR 7 days, single-revision rollback. Production needs retention set to 35 days. |
| Performance / accessibility (Lighthouse) | **Not run**: the permission check blocked downloading Lighthouse. Code review found alt text everywhere, a skip link, 79 aria-labels and two low-contrast text spots. |
| Mobile / desktop compatibility | Code-level only: WebGL fallbacks, reduced motion, lazy AR. A real-device pass is on the launch checklist (§7). |

---

## 2. Outstanding launch blockers (free-only)

| # | Blocker | Owner | Effort |
|---|---|---|---|
| B1 | **No production environment.** Needs a resource group, VNet, PostgreSQL, Key Vault, identities, Container Apps environment and app, migration job, Log Analytics, budget, and a `deploy-production` workflow with an environment approval gate. | Claude prepares; owner approves cost | 1–2 days |
| B2 | **Domain not bound.** www must point at the production app with a managed certificate. The apex must redirect to www. | Owner (GoDaddy), Claude prepares | 0.5 day + DNS propagation |
| B3 | **Legal pages show placeholders:** legal entity, ABN, address, contact email, governing law, minimum age, data region and retention, liability. The privacy page also contradicts itself ("no accounts" vs accounts) and doesn't mention photo uploads. | Owner content (legal review advised) | Owner-dependent |
| B4 | **The contact address can't receive email** (no MX on mawica.com). Needed for privacy requests, abuse and support. | Owner (mail hosting) | 1 h |
| B5 | **No error reporting or uptime alert.** Minimum: Application Insights (or Sentry) plus an availability alert on `/api/health` to the owner's address. | Claude | 0.5 day |
| B6 | **No CSP; HSTS max-age 1 day.** Add a CSP compatible with three.js/WebGL, workers and media. Report-only first on staging, then enforce. Raise HSTS to 31536000. | Claude | 0.5–1 day |
| B7 | **Temporary artwork.** All six free cards use placeholder illustrations, and users see "Illustration is temporary while final artwork is produced." Either final art or an explicit owner decision to launch with the current art and remove the notice. | Owner decision | Owner-dependent |
| B8 | **Production configuration values.** `TRUSTED_PROXY_HOPS` must match Container Apps ingress, otherwise one shared IP bucket can lock out sign-in. Generate new `RATE_LIMIT_SALT`, `BETTER_AUTH_SECRET` and `WELCOME_PEPPER` (never reuse staging's). Set `NEXT_PUBLIC_SITE_URL` at build time. Leave `MAWICA_NOINDEX`, `MAWICA_ENV`, `ENABLE_PROXY_DEBUG`, `ADMIN_TOKEN` and `STRIPE_*` unset. | Claude + owner (hidden prompts) | Part of B1 |
| B9 | **Production email.** A Resend production API key (owner) and decision on card-delivery email (`EMAIL_DELIVERY_ENABLED`; staging has it at 0). Sign-in codes depend on it. | Owner | 1 h |

### Non-blocking improvements (recommended, in priority order)

| # | Improvement |
|---|---|
| N1 | Put Front Door/CDN in front of `/ar`, `/art`, `/music` and `/_next/static`, or raise the AR/music cache beyond 1 h. A viral spike on 59 MB of assets would load the single Node container. |
| N2 | Soft 404 (HTTP 200) on the gated account pages in production. Noindex and robots already cover them. A gate check before the streamed shell would restore a 404 status. |
| N3 | Wallet "Coming soon — Mawica Plus" card, footer "Premium digital greeting cards", and the homepage hero rotating Birthday/Wedding slides with no matching cards: align the copy with what launches. |
| N4 | Welcome-credit abuse through plus-addresses and Gmail dots: normalise them in the tombstone hash. |
| N5 | Card reports trigger no alert (CLI only). Add an email or log alert. |
| N6 | `robots.txt` disallows `/c/`, so X/Twitter previews of card links may not render. WhatsApp and Facebook are unaffected. |
| N7 | Two low-contrast text spots (sign-in placeholder, "Make your own" link). |
| N8 | Prisma upgrade for the transitive audit findings. Delete or `.gitignore` the untracked `admin/` folder. |
| N9 | Run Lighthouse (mobile and desktop) and a real-device pass (iOS Safari AR Quick Look, Android Chrome WebXR) on the production candidate. |

---

## 3. Required Azure resources and estimated monthly cost (AUD, Australia East, pay-as-you-go)

These are estimates. Confirm with the Azure pricing calculator before approval. Nothing has been created.

| Resource | Recommended size | Est. AUD / month |
|---|---|---|
| PostgreSQL Flexible Server | Burstable B1ms, 32 GB, PITR 35 days, no HA (soft launch); B2s if load warrants | 30–40 (B2s: 75–85) |
| Container Apps (Consumption) web app | 0.5 vCPU / 1 GiB, **min 1 replica** (no cold start), max 3 | 25–55 |
| Container Apps migration job | Runs on deploy only | < 1 |
| Log Analytics + Application Insights | Workspace-based; first 5 GB/month free | 5–20 |
| Key Vault (standard) | Secrets only | < 2 |
| Container Registry | Reuse the staging Basic registry for images (separate repo path), or a new Basic one | 0 (reuse) / ~8 |
| VNet + private DNS zone | DB private access | 1–2 |
| Managed certificate (www) | Container Apps managed cert | 0 |
| Budget + cost alerts | Consumption budget, alert at 80% | 0 |
| **Total without CDN** | | **≈ 65–120** |
| Optional Azure Front Door Standard (N1) | CDN + WAF-ready | +55 base + traffic |
| **Total with Front Door** | | **≈ 120–185** |

Staging stays as it is (about AUD 60/month budget). Free-only production needs no scheduled billing jobs; they refuse to run outside staging, so they aren't deployed.

---

## 4. Domain and DNS changes required (GoDaddy — owner applies, not done)

1. 24 h before cut-over, lower the TTL on `www` and the apex records to 600 s.
2. `asuid.www` TXT = the production Container App's `customDomainVerificationId`.
3. `www` CNAME: change from `mawica.com` to `<prod-app>.<env>.australiaeast.azurecontainerapps.io`. Then bind `www.mawica.com` with a managed certificate.
4. Apex `mawica.com`: either
   - (a) **recommended:** GoDaddy domain forwarding, 301 to `https://www.mawica.com` (keeps GoDaddy's apex certificate, valid to May 2027); or
   - (b) A record to the environment's static IP plus `asuid` TXT plus a managed apex certificate, with an apex→www redirect in the app.
5. MX for `mawica.com` from the chosen mail host, so `hello@` receives mail (B4). Keep the existing DMARC record. Add the mail host's SPF include at the apex if it sends as `@mawica.com`.
6. Leave untouched: `staging` CNAME, `mail.mawica.com` Resend records, `_dmarc`.
7. Optional: CAA `0 issue "digicert.com"` plus the GoDaddy CA, once the certificate issuers are confirmed.

---

## 5. Production deployment sequence (each step after owner approval)

1. **Prepare (no cost):**
   - `infra/production/` templates, parameterised from staging: new names, `MAWICA_DEPLOY_ENV=production`, no staging flags, no Stripe values, 35-day PITR, min replicas 1.
   - `deploy-production.yml`: `workflow_dispatch` from `main` only, behind a GitHub `production` environment that requires reviewers.
   - Production `what-if` output for review.
2. **Approve cost.** Then create the resource group, VNet, DB, Key Vault, identities, Log Analytics, App Insights and budget (what-if first, then deploy).
3. **Secrets.** The owner enters new production secrets through hidden prompts: `BETTER_AUTH_SECRET`, `RATE_LIMIT_SALT`, `WELCOME_PEPPER`, the Resend production key and `EMAIL_FROM_AUTH`. None are reused from staging.
4. **Build.** The production image is built in CI with `NEXT_PUBLIC_SITE_URL=https://www.mawica.com` and no `MAWICA_NOINDEX`. The image is tagged by commit and deployed by digest.
5. **Migrate.** `prisma migrate deploy` on the empty production DB (job inside the VNet), then apply the least-privilege role grants. No staging data.
6. **Deploy the app** on its default `*.azurecontainerapps.io` host with an IP allow-list for the owner only. Smoke test:
   - health;
   - sign-in code email;
   - create, publish and view a card;
   - QR, WhatsApp and report;
   - 404s on billing;
   - headers;
   - robots and sitemap.
7. **Custom domain.** `asuid` TXT, `www` CNAME, managed certificate. Apex forwarding. Then remove the IP restriction: **public launch**.
8. **Monitor for 48 h**: alerts, error rate, DB CPU, cost.

## 6. Database migration and rollback procedure

- **Before every production deploy**, take an on-demand backup or note the PITR timestamp. Migrations must be expand-only (add columns and tables; no destructive change in the same release as the code that stops using them).
- **Run order:** migration job (`prisma migrate deploy`) → verify `_prisma_migrations` → deploy the new app revision.
- **App rollback:** re-activate the previous revision (Single revision mode: redeploy the previous image digest). This is safe after an expand-only migration.
- **Data rollback:** point-in-time restore to a **new** server, then switch `DATABASE_URL` (Key Vault secret) and roll a new revision. Never down-migrate, reset or recreate the production database.
- **Rehearsal:** run one PITR restore on staging before launch to time it.

## 7. Security verification checklist (to complete on the production candidate)

- [ ] New production secrets in Key Vault, read by a secret-scoped identity; no secret in app settings, image or repo.
- [ ] `MAWICA_DEPLOY_ENV=production`; `MAWICA_NOINDEX`, `MAWICA_ENV`, `ENABLE_PROXY_DEBUG`, `ADMIN_TOKEN`, `STRIPE_*`, `STRIPE_TEST_CLOCK_ID` unset.
- [ ] `TRUSTED_PROXY_HOPS` verified: two different client IPs get separate rate-limit buckets.
- [ ] CSP enforced with no console violations on home, create, card view, 3D and AR; HSTS 31536000.
- [ ] DB private access only; app DB role least-privilege (no DDL); the migration role is used only by the job.
- [ ] Billing APIs 404 and webhook 503; no sandbox strings in client bundles (this report's scan, repeated on the CI image).
- [ ] Sign-in: code expiry, attempt lockout, per-email/IP limits, secure cookies over https.
- [ ] Card report flow works and the owner can see reports.
- [ ] Error reporting receives a test error; `/api/health` alert fires on failure.
- [ ] Budget alert set; staging and production budgets kept separate.
- [ ] Legal pages final, contact mailbox receives mail.

## 8. Free-only soft-launch GO / NO-GO

**NO-GO now.** Blockers B1–B9 are open, chiefly that no production environment exists and the legal pages and contact are unfinished.

**GO** for a free-only soft launch once B1–B9 are closed and the §7 checklist passes. The application code needs only the CSP/HSTS change (B6) and monitoring (B5). Purchasing is provably off in a production build.

## 9. Paid soft-launch dependencies (not part of this launch)

1. Finish the 55-scenario sandbox plan. PP-01, SUB-01 and the monthly→annual change are in verification in the separate staging session; the portal, downgrade, cancellation, failed payments, refunds and disputes are still to run.
2. Stripe live account activation: business verification, ABN, payout bank account, statement descriptor. GST registration and tax decision (Stripe Tax).
3. Release gate E4: owner approval to set `livePayments`. Live restricted keys, live webhook endpoint and live portal configuration, stored in the **production** Key Vault only.
4. Terms and privacy updated for payments, subscriptions, refunds, Stripe as processor; refund policy page.
5. Production billing jobs (reconcile, finance report, deletion-resume) and their alerts; finance reporting sign-off.
6. Monitoring of billing (webhook failures, reconciliation discrepancies) wired to alerts.

## 10. Estimated time to launch (free-only)

| Work | Duration |
|---|---|
| Production templates, workflow, what-if (no cost) | 1 day |
| Provision after approval, secrets, migrate, smoke test | 1 day |
| CSP/HSTS + monitoring (B5, B6) | 1 day (parallel) |
| DNS cut-over + certificate | 0.5 day (+ propagation) |
| Owner items: legal text, mailbox, artwork decision, Resend key | Owner-dependent |
| Soak and real-device checks | 1–2 days |
| **Total** | **≈ 4–6 working days** after approvals. A launch before Christmas is realistic if approvals and legal content arrive by about **12 December 2026**. |
