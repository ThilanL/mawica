# Mawica — www.mawica.com custom domain (Option A): runbook, DNS, private test checklist, rollback

Prepared 7 December 2026. Owner decision: **Option A**. Issue the free Container Apps managed certificate while production stays private, by temporarily allowing DigiCert's validation servers next to the owner's address. **Nothing here has been executed.** Every step marked OWNER waits for the owner's approval of that step.

Companions: `MAWICA-FINAL-PUBLIC-LAUNCH-READINESS-REPORT.md` (whole launch plan) and `MAWICA-PRODUCTION-SOFT-LAUNCH-READINESS-REPORT.md` (history).

## Progress log

| When (UTC, 7 Dec 2026) | Milestone | Verified (read-only) |
|---|---|---|
| — | PR #41 merged to main as `e946d95` (CI #80/#81 green). Deadlock follow-up tracked as issue #42. | ARM validation passed. What-If showed only the 16 `certval-*` Allow rules added; no create, delete or permission change. |
| 12:09 | **Step 3 done (owner):** `CERT_VALIDATION=yes … prod.sh web ce9f4ca7c0bd` from local `b3d84cf`. Deployment `mawica-production-app` Succeeded. | **17 rules**, all Allow: `owner` equals the owner's current public IP, plus `certval-01…16` equal to the approved list in order. No other rule. `external: true`, `allowInsecure: false`, no custom domain yet. Image `sha256:48acd714f10d…` unchanged. Still revision `ca-mawica-prd--ulfh7cy`: Healthy, 100% traffic, the same replica since 02:41, 0 restarts. System events: ContainerAppReady and Key Vault sync Succeeded, no warnings. No console errors since 03:15. `/api/health` 200. |
| 12:09 | Invariants after step 3 | `EMAIL_DELIVERY_ENABLED=0`, no Stripe variables, `MAWICA_DEPLOY_ENV=production`. Checkout and subscription → 404. Runtime URL still the Azure host. Only the 2 scheduled-query alerts; **no** web test and no health-down alert. |
| before 12:17 | **Step 4a/4b done (owner, GoDaddy):** `www` TTL 3600 → 600 (value still `mawica.com.`); added TXT `asuid.www` (TTL 600). | Both `ns07` and `ns08` serve `asuid.www` TXT = the verification ID and `www CNAME mawica.com.` TTL 600. Apex A records, `staging`, `send.mail`, `resend._domainkey.mail` (identical on both servers), `_dmarc`, `_domainconnect` and NS are unchanged from the snapshot. No CAA, no apex MX. Cloudflare (1.1.1.1) and Google (8.8.8.8) already return TTL 600 and the TXT. SOA serial `2026120701`. |
| before 12:21 | **Step 4c done (owner, GoDaddy):** `www` CNAME → `ca-mawica-prd.orangeforest-78f987e0.australiaeast.azurecontainerapps.io` (TTL 600). | At 12:21, `ns07`, `ns08`, 8.8.8.8 and 1.1.1.1 all return the new CNAME, which resolves to `4.195.38.209` (the environment IP), plus the `asuid.www` TXT (equal to the app's `customDomainVerificationId`). Apex, `staging`, `send.mail`, Resend DKIM (same hash everywhere), `_dmarc`, `_domainconnect` and NS are unchanged; no CAA. App: Succeeded/Running, `ulfh7cy` Healthy at 100%, image unchanged, 17 rules (owner + `certval-01…16` = the approved list), no custom domain yet. `https://www.mawica.com` fails TLS and `http://` returns 404 from Azure ingress, both expected until it is bound. |
| ~12:30 | **Step 5 done (owner):** `hostname add` + `hostname bind --validation-method CNAME`. Managed certificate **`mc-cae-mawica-prd-www-mawica-com-4297`** issued. | At 12:35, read-only: <br>• Certificate `Succeeded`, subject `www.mawica.com`, validation CNAME. <br>• Binding `www.mawica.com` → `SniEnabled` with that certificate. <br>• TLS: leaf `CN=www.mawica.com`, SAN `DNS:www.mawica.com`, issuer **GeoTrust TLS RSA CA G1** (DigiCert) → **DigiCert Global Root G2**, valid **7 Dec 2026 → 7 Jun 2027**, `Verify return code: 0 (ok)`, SHA-256 `B3:DA:82:34:…:9A:4C:34`. <br>• `https://www.mawica.com/api/health` → **200** `{"status":"ok"}` over HTTP/2 with normal certificate verification. `http://www.mawica.com/about` → **301** `https://www.mawica.com/about`. HSTS, CSP and `X-Frame-Options` are present. <br>• Still 17 rules (owner = current IP; `certval-01…16` = the approved list). Image `48acd714f10d…`, `ulfh7cy` Healthy at 100%, same replica, 0 restarts. <br>• `EMAIL_DELIVERY_ENABLED=0`, no Stripe variables, billing → 404. No web test or metric alert. <br>• DNS on `ns07`/`ns08` matches the expected state. Staging app unchanged (`--0000020`). The only staging activity-log writes today (00:38–00:48) are Azure's own load-balancer maintenance in the platform-managed `ME_cae-mawica-stg…` group. |
| 12:40 | Step 6 prepared: ARM validation **passed**. What-If (`SITE_URL=https://www.mawica.com`, `OWNER_CIDR` = current IP, no `CERT_VALIDATION`): no create or delete. **Custom domain and certificate carried forward unchanged**: no delta on `customDomains`; after-state = `www.mawica.com` / `SniEnabled` / `mc-…-4297`. The managed certificate (an environment child, not in the template) is `Ignore`, so it is never removed. Real changes only: <br>• `certval-01…16` **deleted** (after-state rules = `owner` only); <br>• `NEXT_PUBLIC_SITE_URL` and `BETTER_AUTH_URL` → `https://www.mawica.com`; <br>• everything else is the known What-If artefacts. Image `48acd714f10d…` unchanged; `EMAIL_PROVIDER=resend`, `EMAIL_FROM_AUTH=no-reply@mail.mawica.com`, `EMAIL_DELIVERY_ENABLED=0`, `MAWICA_DEPLOY_ENV=production`. No web test (the rule list is not empty). | — |
| 12:41 | **Step 6 done (owner):** `SITE_URL=https://www.mawica.com OWNER_CIDR=… prod.sh web ce9f4ca7c0bd` from `e2e8769` (infra = main). Deployment `mawica-production-app` Succeeded at 12:41:21. | At 12:43, read-only: <br>• **New revision `ca-mawica-prd--0000001`** created at 12:41:07: Active, Healthy, Running, **100% traffic**, 1 replica (started 12:41:08, 0 restarts). `ulfh7cy` is inactive, 0 replicas, and still holds the old Azure-host env (the rollback reference). <br>• **Why `prod.sh` printed `ulfh7cy`:** it prints `latestReadyRevisionName` as soon as ARM returns (12:41:21), but the new container only started at 12:41:26, so the previous ready revision was printed. Not a failure (follow-up: print `latestRevisionName` and wait for it to be ready). <br>• The sequential name `--0000001` (versus the earlier random suffix) is Azure's own naming. The template sets no `revisionSuffix`. <br>• `NEXT_PUBLIC_SITE_URL` = `BETTER_AUTH_URL` = `https://www.mawica.com`. <br>• **1 rule** (`owner` = current IP), **0 `certval-*`**. `www.mawica.com` is `SniEnabled` with `mc-…-4297` (Succeeded). `external`, `allowInsecure: false`. Image `48acd714f10d…` unchanged. <br>• `https://www.mawica.com/api/health` → 200 (TLS verify 0/ok); `http://` → 301 https. Canonical, `og:url`, sitemap (5 URLs) and robots `Sitemap:` all www. <br>• Auth: a POST with a www Origin and a cookie → 200. With the Azure-host Origin and a cookie → **403 INVALID_ORIGIN**, as designed. `/api/auth/ok` 200. <br>• Email: `EMAIL_PROVIDER=resend`, `MAWICA_DISABLE_EXTERNAL_EMAIL=0`, `EMAIL_FROM_AUTH=no-reply@mail.mawica.com`, `RESEND_API_KEY` from Key Vault. **`EMAIL_DELIVERY_ENABLED=0`**. No Stripe variables. Checkout, subscription and portal → 404; webhook → 503 (not configured). <br>• Monitoring: only the restart and server-error alerts (enabled); no web test or metric alert. <br>• Logs: Next.js 16.4.5 ready at 12:41:26. The only error lines are Claude's own 12:43 probes (Invalid origin ×2, webhook refused ×1). The `ScaledObjectCheckFailed`/`ScaledObjectDeleted` warnings are the normal revision hand-over. <br>• Staging `--0000020` Running, with no staging writes since 01:00. DNS on `ns07`/`ns08` unchanged. CLI default is still staging. <br>• Share URL and QR: `src/lib/env.ts` parses `process.env` at runtime, and `api/cards` (`url`), `c/[slug]/qr.png` and the scheduling `link` use it, so they are www now. The build-time `NEXT_PUBLIC_SITE_URL` (`src/lib/site.ts`, SEO only) was built as www. No client component reads it. Both sources agree. |
| next | Step 6a: GitHub `PROD_SMOKE_TEST_URL` → www (owner). Then the private custom-domain acceptance (§6). Apex forwarding (D3) waits for separate approval. | — |

## 1. Why a validation mode is needed (verified 7 December 2026)

- **Microsoft Learn**, *Custom domain names and free managed certificates in Azure Container Apps* (updated September 2026):
  - The managed certificate requires the app to be "publicly accessible from the DigiCert IP addresses".
  - The requirement must be met "at all times when the managed certificate is assigned", so it covers renewals too.
  - It is not limited to apex/HTTP validation; it applies to the subdomain `--validation-method CNAME` flow as well.
  - The CNAME must point **directly** at the app's FQDN.
  - A CAA record, if one exists, must allow `digicert.com`. mawica.com has none.
- **DigiCert publishes two lists that differ.** Both were fetched raw and the IPv4 addresses extracted on 7 December 2026:

| Page | Last modified | Addresses |
|---|---|---|
| `knowledge.digicert.com/alerts/ip-address-domain-validation` (the one Microsoft links) | 05/06/2026 | 12 |
| `knowledge.digicert.com/solution/using-mpic-to-verify-domain-control` (multi-perspective agents) | 09/23/2026 | 15 |

  The union is **16 single addresses**, kept in `infra/production/cert-validation-cidrs.json`. They are all IPv4; DigiCert publishes no IPv6, and Container Apps rules are IPv4 only. With the owner rule that makes 17 rules.
- **Known limits:**
  - DigiCert adds addresses without stated notice, and recommends User-Agent allow-listing, which Container Apps can't do. Its multi-perspective check tolerates up to 2 non-corroborating perspectives.
  - So **re-check both pages immediately before use**. `prod.sh` refuses a list whose `retrieved` date is more than 30 days old.
  - Microsoft doesn't say exactly what the CNAME method does on the wire. Assume DigiCert makes an HTTP request through the app's ingress.

## 2. What changed in code (PR for review; not deployed)

| File | Change |
|---|---|
| `infra/production/prod.sh` | **`CERT_VALIDATION=yes`**: Allow rules = `owner` (from `OWNER_CIDR`) + `certval-01…16` (from the list). Guards: <br>• STOP without `OWNER_CIDR`. <br>• STOP with `LAUNCH=yes` (the two are exclusive). <br>• A run **without** `CERT_VALIDATION=yes` drops every `certval-*` rule (back to owner-only) and says so. <br>• After deploying, the live rule names must equal exactly those deployed, or STOP. This catches a rule added outside `prod.sh`, such as a rogue `0.0.0.0/0`. <br>• The existing "no rule before launch" STOP is unchanged. <br>• **New:** `SITE_URL=https://www.mawica.com` STOPs unless `www.mawica.com` is bound with a certificate. |
| `infra/production/cert_validation.py` | Builds and checks the list. Every entry must be a valid public IPv4 network of **/24 or narrower** (no `0.0.0.0/0`, private, IPv6 or host-bit errors), with no duplicates and at most 40 entries. The source must be a DigiCert page, and the list must be dated within 30 days (not in the future). The owner CIDR is re-checked: public, /28 or narrower. |
| `infra/production/cert-validation-cidrs.json` | The 16 DigiCert addresses, both source URLs, the pages' last-modified dates, and `retrieved: 2026-12-07`. |
| `infra/production/app.json` | Each IP rule carries its own description. The `certval-*` rules read "TEMPORARY: DigiCert domain validation…". Defaults are unchanged for the owner rule. Ingress stays `external`, `allowInsecure: false`. The public availability test and health-down alert are still created **only** when the rule list is empty, so validation mode never creates them. |
| `tests/fixtures/prod-az-stub/az` | The stub keeps the live rules, domain and certificate, and can inject a rogue rule. |
| `tests/production-readiness.test.ts` | 7 new tests (the list file; the refusal cases; validation mode; automatic removal; the rogue-rule STOP; the SITE_URL guard; app.json). |

**Validation evidence (7 December 2026):**
- **Tests:** `tests/production-readiness.test.ts` 42/42. The full suite, `tsc` and lint are in the PR description.
- **Bicep:** not applicable. The production templates are ARM JSON (`main.json`, `app.json`); there are no `.bicep` files.
- **ARM validation against production:** `CERT_VALIDATION=yes … prod.sh app-what-if ce9f4ca7c0bd` (read-only) → "ARM template validation: passed".
- **What-If (read-only)**, no Create and no Delete:
  - On `ca-mawica-prd`, the only real change is **16 added `certval-NN` Allow rules**. The `owner` rule (index 0) is unchanged. No image change.
  - The remaining lines are the known What-If artefacts confirmed before the deployment (probe order, unevaluated `reference()` for the site URL, read-only `runningStatus`/`traffic`/`exposedPort`, and role-assignment `principalId`).
- **Image reuse:** yes. `ce9f4ca7c0bd` (`sha256:48acd714f10d…`) is unchanged by these steps. The runtime URL switch is environment-only and canonical/sitemap/robots were built for www. **No rebuild.**

## 3. Certificate renewal

- **After public launch:** the app is public, so DigiCert can always reach it and renewal is automatic.
- **Before launch:** after the validation run, the next `prod.sh web` run without `CERT_VALIDATION` removes the DigiCert rules. A renewal attempted while private would then fail; Container Apps retries periodically.
  - Certificates now last at most 200 days (CA/B Forum, since 15 March 2026). The exact Container Apps renewal window is unpublished; the App Service equivalent is about 45 days before expiry.
  - With launch planned within days, no renewal happens while private.
- **If launch slips past about 3 months, or production is ever made private again for long:**
  1. Re-check the list.
  2. Run `CERT_VALIDATION=yes … prod.sh web` before the renewal window.
  3. Re-submit the binding (`az containerapp hostname bind …` again) to force the renewal.
  4. Then return to owner-only.
- **Check expiry any time (read-only):** `az containerapp env certificate list -g rg-mawica-prod-aue -n cae-mawica-prd --managed-certificates-only -o table`.
- **Future (not now):** Azure Front Door, or bring-your-own certificate with DNS-01 validation, would remove the IP dependency.

## 4. GoDaddy DNS records (OWNER applies; not changed)

**Current values (7 December):**
- `www` CNAME `mawica.com`.
- Apex A `3.33.130.190` and `15.197.148.33` (GoDaddy).
- No `asuid.www`, no CAA, no apex MX.

| # | Type | Name (GoDaddy "Host") | Value | TTL | When |
|---|---|---|---|---|---|
| D0 | (TTL only) | `www`, `@` | lower to 600 s (1/2 hour is fine if 600 isn't offered) | — | 24 h before D2 |
| D1 | **TXT** | `asuid.www` | `31D65807C27AC62888081781DC94546BA41FE35221E498162A75EA237E1FFD2E` (the app's `customDomainVerificationId`; public by design) | 600 | Any time before binding |
| D2 | **CNAME** | `www` | `ca-mawica-prd.orangeforest-78f987e0.australiaeast.azurecontainerapps.io` (edit the existing record) | 600 | After the validation-mode deploy (step 3) |
| D3 | Forwarding | `mawica.com` (Domain → Forwarding) | `https://www.mawica.com`, **Permanent (301)**, **Forward only (no masking)**, update DNS when asked | — | After www is verified (step 7) |
| — | CAA | — | **none needed.** If one is ever added, include `0 issue "digicert.com"` | — | — |

**TLS certificate:** issued by Azure (DigiCert) after D1, D2 and `hostname bind`. No GoDaddy record beyond D1 and D2.

**Pre-change snapshot for rollback** (authoritative, `@ns07.domaincontrol.com`, 7 December 2026, before any change):

| Name | TTL | Type | Value |
|---|---|---|---|
| `@` | 600 | A | `3.33.130.190` |
| `@` | 600 | A | `15.197.148.33` |
| `@` | 3600 | NS | `ns07.domaincontrol.com.`, `ns08.domaincontrol.com.` |
| `www` | 3600 | CNAME | `mawica.com.` |
| `staging` | 3600 | CNAME | `ca-mawica-stg.lemonmushroom-f91c9fdb.australiaeast.azurecontainerapps.io.` |
| `send.mail` | 3600 | CNAME | `send.forge.rmta.net.` (Resend) |
| `resend._domainkey.mail` | 3600 | TXT | Resend DKIM public key (`p=MIGfMA0GCSqGSIb3DQEBAQUA…`) |
| `_dmarc` | 3600 | TXT | `v=DMARC1; p=quarantine; adkim=r; aspf=r; rua=mailto:dmarc_rua@onsecureserver.net;` |
| `_domainconnect` | 3600 | CNAME | `_domainconnect.gd.domaincontrol.com.` |
| `asuid.www`, CAA, apex MX/TXT | — | — | none |

The apex A records are already at 600 s, so D0 only lowers `www`, from 3600 to 600.

**Do not touch:**
- `staging` CNAME (staging).
- `send.mail` MX and TXT (Resend SPF).
- `resend._domainkey.mail` TXT (Resend DKIM).
- `_dmarc` TXT (`p=quarantine`).
- `_domainconnect`, and any NS or SOA records.
- Mailbox MX, SPF and DKIM records when added later (B4).

GoDaddy forwarding locks the apex A record. It leaves MX and TXT alone.

## 5. Execution steps (each OWNER, each after approval)

**1. Re-verify the DigiCert list** (Claude, read-only, same day).
- Fetch both pages and compare them with `cert-validation-cidrs.json`.
- If anything differs, update the file through a PR first. Otherwise only `retrieved` changes.

**2. Merge the PR**, so `prod.sh` on `main` has validation mode.

**3. Validation-mode deploy**, same image, no migrations:
```bash
export AZURE_CONFIG_DIR=$HOME/.azure-mawica
PROD_SUBSCRIPTION=1b2de81e-beec-4c37-8d3e-8accaa5def36 CERT_VALIDATION=yes OWNER_CIDR="$(curl -s https://api.ipify.org)/32" infra/production/prod.sh app-what-if ce9f4ca7c0bd
APPROVED=yes PROD_SUBSCRIPTION=1b2de81e-beec-4c37-8d3e-8accaa5def36 CERT_VALIDATION=yes OWNER_CIDR="$(curl -s https://api.ipify.org)/32" infra/production/prod.sh web ce9f4ca7c0bd
```
Expect:
- "certificate-validation mode: owner + 16 DigiCert validation ranges; NOT public";
- 17 rules;
- from mobile data, still **403**.

**4. DNS:** D1 (if not already), then D2. Wait until `dig +short CNAME www.mawica.com` shows the Azure host and `dig +short TXT asuid.www.mawica.com` shows the ID.

**5. Bind and issue:**
```bash
az containerapp hostname add --hostname www.mawica.com -g rg-mawica-prod-aue -n ca-mawica-prd --subscription 1b2de81e-beec-4c37-8d3e-8accaa5def36
az containerapp hostname bind --hostname www.mawica.com -g rg-mawica-prod-aue -n ca-mawica-prd --environment cae-mawica-prd --validation-method CNAME --subscription 1b2de81e-beec-4c37-8d3e-8accaa5def36
```
- Wait for the certificate to show `Succeeded` (`az containerapp env certificate list … --managed-certificates-only`).
- If it stays Pending for more than about 30 minutes, re-check the DigiCert lists (step 1). Re-running `bind` resubmits.

**6. Back to owner-only and switch the runtime URL in one run.** The custom domain and certificate are carried forward from the live app (`prod.sh` reads `customDomains[0]` and refuses `SITE_URL=www` unless they are present):
```bash
cd ~/Projects/mawica-web && git rev-parse --short HEAD && git diff --quiet origin/main -- infra/ && echo "infra == main"
export AZURE_CONFIG_DIR=$HOME/.azure-mawica
APPROVED=yes PROD_SUBSCRIPTION=1b2de81e-beec-4c37-8d3e-8accaa5def36 SITE_URL=https://www.mawica.com OWNER_CIDR="$(curl -s https://api.ipify.org)/32" infra/production/prod.sh web ce9f4ca7c0bd
```
Do **not** set `CERT_VALIDATION`, `LAUNCH`, `ALERTS` or `EMAIL_DELIVERY`. The sender is carried forward and email delivery defaults to 0.

Expect:
- "note: removing the temporary certificate-validation rules (certval-*)…";
- `"state": "Succeeded"`, `"ipRules": 1`;
- `NEXT_PUBLIC_SITE_URL` and `BETTER_AUTH_URL` changed, which creates **a new revision** (environment variables are revision-scoped).

Then Claude verifies read-only: 1 rule (owner), domain and certificate still bound, new revision Healthy at 100%, the same image digest, env as above, and no web test.

**6a. GitHub variable (owner, after step 6 is verified).** `PROD_SMOKE_TEST_URL` is the Azure host today. Set it to `https://www.mawica.com`, or delete it so the workflow falls back to `PROD_URL=https://www.mawica.com`:
```bash
gh variable set PROD_SMOKE_TEST_URL --body "https://www.mawica.com" -R ThilanL/mawica
```
Keep `PROD_IP_RESTRICTED=1`: the workflow's smoke test then expects **403** from the GitHub runner, which is correct while private. Nothing triggers the workflow; this only affects the next manual run.

**After step 6, the Azure default host:**
- still serves the app (owner-only);
- sign-in and publishing from it are refused (its Origin is no longer trusted, so those requests get 403);
- sessions created there do not carry over. Test accounts simply sign in again on www.

**7. Private www testing** (§6). Then the apex forwarding (D3) and its checks.

**8. Later, separately approved:** go public (`LAUNCH=yes ALERTS=yes …`). This is not part of this runbook's approval.

## 6. Private custom-domain test checklist (from the allowed IP; phones on the same Wi-Fi)

Already verified by Claude (12:43): certificate chain and expiry, HTTPS, the http→https redirect, health, canonical, sitemap and robots, the origin check, billing 404, a single rule. The owner's tests below cover what needs a real browser, email or phone. **Test accounts must sign in again on www.** Sessions from the Azure address do not carry over, and sign-in there is now refused.

**HTTPS certificate**
- [ ] `https://www.mawica.com` loads; the padlock certificate is for `www.mawica.com`, issued by DigiCert (Azure managed), with a sensible expiry.
- [ ] `curl -vI https://www.mawica.com/api/health` → 200 and a TLS handshake with no warnings.
- [ ] `http://www.mawica.com` → 301 to https. HSTS is 1 year.

**Authentication and real email**
- [ ] Sign in on www with a new address. The code arrives from `no-reply@mail.mawica.com`, and the sign-in succeeds.
- [ ] Sign out, then sign in again with a fresh code.
- [ ] The existing test account signs in on www (sessions on the old host do not carry over; that is expected).

**Cookies and origin validation**
- [ ] DevTools → Application → Cookies: `__Secure-mawica.session_token`, host `www.mawica.com` (host-only), Secure, HttpOnly, SameSite=Lax.
- [ ] Claude runs (read-only): a cross-origin POST with a cookie from `https://ca-mawica-prd…` or `https://evil.example` → **403**, and the same request with `Origin: https://www.mawica.com` is accepted.

**Card creation and publishing**
- [ ] Create and publish one standard card. The share URL is `https://www.mawica.com/c/<slug>`.
- [ ] The wallet deducts 1 send. Billing endpoints still return 404.

**Existing card recipient links**
- [ ] Open a card made during acceptance via `https://www.mawica.com/c/<old-slug>`: it renders.
- [ ] Its share and copy link now shows www. The old Azure-host link still opens (owner-only).

**QR codes**
- [ ] `https://www.mawica.com/c/<slug>/qr.png` encodes the www URL.
- [ ] Scanning it with a phone on the same Wi-Fi opens the card.

**3D and AR**
- [ ] Snow Globe, Christmas Tree and Special Gift scenes play on www.
- [ ] "View in AR": Quick Look on iPhone, WebXR on Android, QR on desktop.
- [ ] Music works. No console CSP errors.

**Canonical URLs, sitemap, robots**
- [ ] View source on `/`: canonical and `og:url` are `https://www.mawica.com`.
- [ ] `/sitemap.xml` lists only www URLs.
- [ ] `/robots.txt` has `Sitemap: https://www.mawica.com/sitemap.xml`, and there is no `x-robots-tag: noindex`.

**Unauthorised external access**
- [ ] From mobile data (Wi-Fi off), `https://www.mawica.com` → **403**, and the Azure host → **403**.
- [ ] Claude confirms (read-only) exactly 1 rule, `owner`, and no `certval-*` rules.

**Apex (after D3)**
- [ ] `http://mawica.com/` → 301 → `https://www.mawica.com/`.
- [ ] `https://mawica.com/` → valid certificate, then 301 → `https://www.mawica.com/`.
- [ ] `http://mawica.com/about` → ends at `https://www.mawica.com/about`.
- [ ] Mail records are unchanged: `dig TXT resend._domainkey.mail.mawica.com`, `dig MX send.mail.mawica.com` and `dig TXT _dmarc.mawica.com` give the same answers as before.
- [ ] A sign-in code still arrives.
- **If the HTTPS or path checks fail:** keep the forwarding (http works), and decide on the fallback in the final launch report (§1.3, needs a code change). It doesn't block private testing of www.

## 7. Rollback plan

| Situation | Action | Effect |
|---|---|---|
| Validation mode must end now (any reason) | `APPROVED=yes … OWNER_CIDR=<ip>/32 prod.sh web ce9f4ca7c0bd` (no `CERT_VALIDATION`) | Back to the single owner rule in about 5 minutes. The certificate stays if already issued. |
| Certificate stuck Pending | Re-check the DigiCert lists; re-run `hostname bind`. To abandon: `az containerapp hostname delete --hostname www.mawica.com …`, then the line above. | No user impact (private). |
| www misbehaves after the URL switch | **Note:** `prod.sh` carries `SITE_URL` forward, so passing an empty value keeps www and does **not** revert. Revert the two runtime URLs directly (same image, new revision; ingress rules and the www binding untouched): `az containerapp update -g rg-mawica-prod-aue -n ca-mawica-prd --subscription 1b2de81e-beec-4c37-8d3e-8accaa5def36 --set-env-vars NEXT_PUBLIC_SITE_URL=https://ca-mawica-prd.orangeforest-78f987e0.australiaeast.azurecontainerapps.io BETTER_AUTH_URL=https://ca-mawica-prd.orangeforest-78f987e0.australiaeast.azurecontainerapps.io`. Later `prod.sh` runs then carry the Azure host forward, because a live Azure-host URL maps back to an empty `SITE_URL`. | Auth, links and QR codes back on the Azure host in about 2 minutes. |
| Undo the DNS | GoDaddy: `www` CNAME back to `mawica.com`. Delete `asuid.www` (optional). Remove the apex forwarding (GoDaddy restores its A records). | Propagation ≤ TTL (600 s once lowered). |
| Remove the binding completely | `az containerapp hostname delete --hostname www.mawica.com -g rg-mawica-prod-aue -n ca-mawica-prd`, then `prod.sh web` with `CUSTOM_DOMAIN=` and `SITE_URL=` empty. Optionally delete the managed certificate from the environment. | Back to today's state. |
| Image | Not changed by this plan (`ce9f4ca7c0bd`). | — |

Not touched by any step: staging, Stripe and payments, card-delivery email, database and migrations, credentials, Resend DNS records.
