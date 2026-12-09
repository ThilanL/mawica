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
| 8 Dec | PR #43 merged to main as `135a551` (PR CI #82 and main CI #83 green). `prod.sh web` now waits for the newest revision to be ready and prints that revision. Local checkout fast-forwarded to `135a551`, which has the same tree as the PR head `9550b9e`. The 10 untracked files are preserved. | **No deployment followed.** GitHub has only CI runs (push/pull_request) and no `deploy-production` run. The last production deployment is still `mawica-production-app` at 7 Dec 12:41:21, with no production write operations since 12:45 on 7 Dec. Staging has no writes since 01:00 on 7 Dec (`--0000020` Running). <br>• Production is Succeeded/Running. `latestRevision` = `latestReadyRevision` = **`ca-mawica-prd--0000001`**: Healthy, 1 replica, 0 restarts. Traffic is `latestRevision: true, weight 100`. <br>• Image `48acd714f10d…` unchanged. **1 rule** (`owner` = current IP). `www.mawica.com` is `SniEnabled` with `mc-…-4297`, which is still Succeeded (subject `www.mawica.com`, validation CNAME, no error). <br>• `NEXT_PUBLIC_SITE_URL` = `BETTER_AUTH_URL` = www. `EMAIL_DELIVERY_ENABLED=0`. No Stripe variables. `/api/health` 200. <br>• **TLS:** six handshakes all return serial `0FA8A436…1669`, GeoTrust TLS RSA CA G1, valid 7 Dec 2026 → 7 Jun 2027, SHA-256 `08:A0:AA:52:C0:13…`. This differs from the `B3:DA:82:34…` recorded at 12:35 on 7 Dec. The validity window and issuer are the same and Azure's certificate resource did not change, so the managed-certificate service most likely re-issued the leaf once during or after binding. It is served consistently now. Treat `08:A0…` as the current fingerprint. <br>• GitHub variables: `PROD_IP_RESTRICTED=1` ✅, `PROD_URL=https://www.mawica.com` ✅. **`PROD_SMOKE_TEST_URL` is still the Azure host** ❌, so step 6a is outstanding. |
| 8 Dec (13:20 UTC 7 Dec) | **Step 6a done (owner):** `PROD_SMOKE_TEST_URL`. The owner reports that `mawica.com` works in their browser. | **Final domain verification: D3 NOT confirmed.** <br>• GitHub: `PROD_SMOKE_TEST_URL=https://www.mawica.com` ✅ (exact), `PROD_IP_RESTRICTED=1` ✅, `PROD_URL=https://www.mawica.com` ✅. Only CI runs; no deploy. <br>• **Apex:** `ns07`/`ns08`, 8.8.8.8 and 1.1.1.1 all return A `3.33.130.190`, `15.197.148.33`. Both edge IPs, over http and https, still answer **200 with GoDaddy's parking lander** (`window.location.href="/lander?…"`, `ap:"parking"`). There is **no 301 and no Location header**. A2–A6 and A8 **fail**; A7 (no masking frame) passes. The apex certificate is valid (GoDaddy DV, `CN=mawica.com`, to 18 May 2027, verify 0). <br>• A9 ✅: www, `asuid.www`, `staging`, `send.mail`, DKIM hash `c3dfd8af9eb5`, `_dmarc`, `_domainconnect` and NS are unchanged, with no apex AAAA/MX/TXT/CAA. SOA `2026120702`. <br>• A10 ✅: `--0000001` Healthy, 100%, 1 replica (12:41:08, 0 restarts). 1 rule `owner` = current IP. www `SniEnabled` with `mc-…-4297` (Succeeded). Image `48acd714f10d…`. Site URLs www. `EMAIL_DELIVERY_ENABLED=0`. No Stripe variables. Checkout/portal/subscription → 404. No production writes since 7 Dec 12:45 (last deployment 12:41:21). Alerts: restarts and server-errors (enabled), plus App Insights' default Failure Anomalies detector. No web test or metric alert. <br>• A11 ✅: www `/api/health` 200 (verify 0). Certificate serial `0FA8A436…`, SHA-256 `08:A0:AA:52…`, to 7 Jun 2027. <br>• Staging `--0000020` Running, image `ea0bdad20f6f…`, no writes. CLI default still staging. |
| 7 Dec 20:42 UTC | **D3 corrected (owner, GoDaddy):** the forward destination was `http://www.mawica.com`; it is now `https://www.mawica.com`, Permanent (301), with no subdomain forwarding. | **Apex re-test: forward live for the root only; path and query NOT preserved.** <br>• A1: GoDaddy moved the apex to its forwarding IPs: `ns07`/`ns08`, 8.8.8.8 and 1.1.1.1 all return **`15.197.225.128`, `3.33.251.168`**, replacing the parked `3.33.130.190`/`15.197.148.33`. SOA `2026120706`. <br>• ✅ A2/A3/A8: on both IPs, `http://mawica.com/` and `https://mawica.com/` → **301** `https://www.mawica.com/`. The apex certificate verifies (GoDaddy DV, `CN=mawica.com`, to 18 May 2027). <br>• ❌ A4/A5: `/about?x=1&y=two`, `/c/test-slug?utm_source=qr` and `/c/a%20b/qr.png?a=1&a=2` all → **404** from GoDaddy's forwarder (`Server: ip-10-124-…us-west-2`, body "HTTP Status: 404"), over http and https and on both IPs. `/?x=1&y=two` → 301 to `https://www.mawica.com/`, so the **query is dropped**. <br>• ✅ A6: `https://mawica.com/` → 1 hop → www. No loop. ✅ A7: no frame. <br>• **Propagation or configuration?** Not DNS propagation: all resolvers return the new IPs, and both forwarding nodes answer the root with the new https 301. A forwarder sync delay after the edit is possible but unlikely, because the root already reflects the edit. The most likely cause is GoDaddy's forwarder behaviour for this forward (root only). Re-test after 60 minutes; if it still 404s, treat it as final. <br>• ✅ A9: www, `asuid.www`, `staging`, `send.mail`, DKIM hash `c3dfd8af9eb5`, `_dmarc`, `_domainconnect` and NS are unchanged. No apex AAAA/MX/TXT/CAA. <br>• ✅ A10: `--0000001` Healthy, 100%, same replica (12:41:08, 0 restarts). 1 rule `owner`. www `SniEnabled` with `mc-…-4297` (Succeeded). Image `48acd714f10d…`. Site URLs www. `EMAIL_DELIVERY_ENABLED=0`. 0 Stripe variables. Last deployment 12:41:21; no production or staging writes. GitHub `PROD_SMOKE_TEST_URL=https://www.mawica.com`. Staging `--0000020` Running. <br>• ⚠️ A11: www certificate valid (verify 0, serial `0FA8A436…`), but `/api/health` returns **403 to this computer**. Three IP services agree that the owner's current public IPv4 is **not** the address in the `owner` rule (not even the same /16), so the owner's ISP address changed. Production is still private, but the owner is locked out until the rule is updated (a production change; needs approval). |
| 7 Dec 20:48 UTC | **Owner accepted P1:** a root-only apex forward, as a documented deviation. **Domain configuration COMPLETE.** | Re-check: `https://mawica.com/` → 301 `https://www.mawica.com/` (verify 0). Deep paths still 404 at GoDaddy, and the query is dropped (accepted). Apex A = GoDaddy forwarding IPs. All app-generated links use www. |
| next | (1) **Owner IP (owner, approval):** the owner rule no longer matches the owner's address. Use the What-If and then `web` in §8.7. (2) **B4 support mailbox:** `MAWICA-SUPPORT-MAILBOX-PLAN.md`. | — |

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

**8. Later, separately approved:** go public (`PUBLIC=yes ALERTS=yes …`; `LAUNCH=yes` is retired). This is not part of this runbook's approval.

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

## 8. Apex forwarding (D3): `mawica.com` → `https://www.mawica.com` (prepared 8 December 2026; NOT applied)

### 8.1 Current apex state (read-only, 8 Dec 2026, `ns07` and `ns08` agree)

| Name | Type | Value | Notes |
|---|---|---|---|
| `@` | A | `3.33.130.190`, `15.197.148.33` (TTL 600) | GoDaddy edge. Today it serves a GoDaddy parked page. |
| `@` | AAAA, MX, TXT, CAA | none | No apex mail. A future mailbox MX and SPF go here (B4). |
| `https://mawica.com/` | — | 200, GoDaddy parked page | GoDaddy already has a valid certificate for the apex: `CN=mawica.com`, issuer GoDaddy TLS Intermediate CA DV - R1v1, valid to **18 May 2027**. |
| `www` | CNAME | `ca-mawica-prd.orangeforest-78f987e0…azurecontainerapps.io.` | Azure. Not a GoDaddy forward. |
| `http://www.mawica.com/` | — | 301 → `https://www.mawica.com/` | Azure ingress (`allowInsecure: false`). |
| `https://www.mawica.com/about?x=1` | — | 200 from the owner IP | The app has **no host-based redirect** (`src/proxy.ts`, `next.config.ts`). HSTS is `max-age=31536000` with **no `includeSubDomains`**, so it has no effect on the apex. |

### 8.2 Requirement check

| Requirement | How it is met | Confidence and test |
|---|---|---|
| Permanent 301 | Forward type **Permanent (301)**. | Certain if selected. Test A2 and A3. |
| HTTPS on the apex | GoDaddy forwarding answers on its own edge. The apex already has a valid GoDaddy certificate (to May 2027) on the same edge IPs. | **Likely, but GoDaddy doesn't document it.** Test A3 (certificate verified, no `-k`). |
| Path and query preserved | GoDaddy forwards the request path and query string in most cases, but doesn't document it consistently. | **Unconfirmed. Must test** (A4, A5). |
| No forwarding loop | Only the apex is forwarded. `www` stays a CNAME to Azure (do **not** add a `www` forward). Azure only upgrades http→https on www, and the app has no host redirect. | Certain by design. Test A6: at most 2 hops, ending at www. |
| No masking | Choose **Forward only**, not "Forward with masking" (masking serves a 200 page with an iframe). | Certain if selected. Test A7. |
| www, staging, Resend, DMARC unchanged | Forwarding edits only the apex A records (GoDaddy may lock them while the forward exists). Every other record is left alone. | Test A9 (same values and same DKIM hash `c3dfd8af9eb5`). |
| Future support mailbox | Forwarding doesn't block apex MX or TXT. A later mailbox (B4, e.g. Zoho) adds MX, SPF TXT and DKIM at `@` or under a selector name, next to the forward. | Certain: GoDaddy allows MX and TXT on a forwarded apex. Re-test mail when B4 is applied. |
| Production stays private | Forwarding only sends visitors to www, which still returns 403 except from the owner IP. No Azure change. | Test A10 (Claude, read-only). |

### 8.3 GoDaddy steps (OWNER, after GO)

1. Sign in to GoDaddy. Go to **Domain Portfolio** → **mawica.com** → **DNS** → the **Forwarding** tab.
2. Under **Domain**, choose **Add Forwarding**. Leave **Subdomain** forwarding empty and don't add `www`.
3. **Destination URL:** protocol **`https://`**, then `www.mawica.com`. Leave the path empty: no trailing path, no `/index`.
4. **Forward type:** **Permanent (301)**.
5. **Settings:** **Forward only**. Do **not** choose "Forward with masking", and leave the title and meta fields empty.
6. If GoDaddy offers "**Update my DNS settings to support this change**", keep it ticked. It points the apex A records at GoDaddy's forwarding IPs (probably the same `3.33.130.190` / `15.197.148.33`).
7. **Save.** Note the time. Don't edit any other record.

The change usually works within minutes. Allow up to the 600 s TTL, and up to an hour for GoDaddy to provision the forward's HTTPS.

### 8.4 Acceptance tests (Claude runs read-only after the owner saves)

```bash
# A1 apex records on both authoritative servers (note the values GoDaddy set)
for ns in ns07 ns08; do dig +short @$ns.domaincontrol.com mawica.com A; done
# A2 http apex → exactly 301 to https www
curl -sS -o /dev/null -w '%{http_code} %{redirect_url}\n' http://mawica.com/
# A3 https apex: certificate verifies (no -k) and 301 to https www
curl -sS -o /dev/null -w '%{http_code} %{redirect_url} ssl_verify=%{ssl_verify_result}\n' https://mawica.com/
# A4/A5 path and query preserved, over https and http
curl -sS -o /dev/null -w '%{http_code} %{redirect_url}\n' "https://mawica.com/about?x=1&y=two"
curl -sS -o /dev/null -w '%{http_code} %{redirect_url}\n' "http://mawica.com/c/test-slug?utm_source=qr"
# A6 no loop: follow at most 5 redirects; expect ≤2 hops ending on www (200 from the owner IP, 403 elsewhere)
curl -sSL --max-redirs 5 -o /dev/null -w '%{num_redirects} %{url_effective} %{http_code}\n' "http://mawica.com/about?x=1"
# A7 no masking: no 200 page with a frame at the apex
curl -sS https://mawica.com/ | grep -ciE '<i?frame' || true
```

Pass criteria:
- **A2/A3:** `301` with Location `https://www.mawica.com/`. A3 shows `ssl_verify=0`.
- **A4/A5:** Location equals `https://www.mawica.com/about?x=1&y=two` and `https://www.mawica.com/c/test-slug?utm_source=qr`.
- **A6:** `num_redirects` ≤ 2, and the effective URL is on www.
- **A7:** count `0`.
- **A8:** the status is `301`, not `302` or `307`.
- **A9:** On `ns07` and `ns08`, `www`, `asuid.www`, `staging`, `send.mail`, the Resend DKIM hash `c3dfd8af9eb5`, `_dmarc`, `_domainconnect` and NS match §8.1 / the 8 Dec log. There are no new apex MX or TXT records.
- **A10 (Claude, Azure read-only):** `ca-mawica-prd--0000001` at 100%, 1 rule (`owner`), image `48acd714f10d…`, www certificate unchanged, `EMAIL_DELIVERY_ENABLED=0`, no Stripe variables. No Azure write in the activity log.
- **A11:** `https://www.mawica.com/api/health` → 200 from the owner IP, and 403 from mobile data (owner, optional).

**If A3 fails** (no HTTPS on the apex), or **A4/A5 fail** (path or query dropped), the forward is still better than the parked page for `http://`. The owner decides whether to keep it while the fallback is prepared. The fallback is option (b) of the soft-launch report §4:
- apex A → `4.195.38.209` plus `asuid` TXT;
- an HTTP-validated managed certificate (needs the same temporary DigiCert window);
- an apex→www 301 in `src/proxy.ts`;
- `prod.sh`/`app.json` support for a second custom domain.

That means a code PR and a deployment, each with its own approval.

### 8.5 Exact rollback (OWNER, about 5 minutes plus ≤600 s propagation)

1. GoDaddy → **mawica.com** → **DNS** → **Forwarding** → the `mawica.com` domain forward → **Delete** (trash icon) → confirm.
2. **DNS Records:** check the apex A records. If GoDaddy didn't restore them, set `@` A `3.33.130.190` and `@` A `15.197.148.33`, TTL **600** (today's values; the GoDaddy parked page).
3. Claude re-runs A1 and A9. `https://mawica.com/` returns 200 (parked page) again. Nothing in Azure, staging, Resend, Stripe or the database is involved.

### 8.6 What D3 does not touch

- Azure (no deployment, no ingress change; production stays owner-only).
- The `www` CNAME and `asuid.www`.
- `staging`.
- `send.mail`, `resend._domainkey.mail` and `_dmarc`.
- `_domainconnect` and NS.
- Payments (stay disabled) and card-delivery email (`EMAIL_DELIVERY_ENABLED=0`).

### 8.7 Result of 7 Dec 20:42 UTC and decisions for the owner

**Root forward works; deep links do not.** `mawica.com` and `https://mawica.com` give a 301 to `https://www.mawica.com/`. Any path → 404 at GoDaddy, and the query string is dropped.

**Impact.** The app never generates apex links. Share URLs, QR codes, scheduling links, emails, canonical URLs and the sitemap all use `https://www.mawica.com` (runtime URL, verified 7 Dec). Only a deep link that someone types or copies by hand onto the bare apex would fail.

| Option | What | Cost and risk |
|---|---|---|
| **P1 (recommended now)** | Accept a root-only forward as a documented deviation. Re-test A4/A5 once after 60 minutes, in case GoDaddy's forwarder was still syncing. Also check whether GoDaddy's forwarding settings show any path option. If one exists, enable it and Claude re-tests. | No code, no Azure change. Apex deep links stay 404. |
| P2 | Fallback (b): apex A → `4.195.38.209`, `asuid` TXT at `@`, an apex managed certificate (needs the temporary DigiCert window again), an apex→www 301 that keeps path and query in `src/proxy.ts`, and `app.json`/`prod.sh` support for a second custom domain. | A code PR, CI, a deployment and DNS changes, each with its own approval. About 1 day. |
| P3 | Put the apex behind a redirect service that keeps the path (e.g. Cloudflare DNS with a redirect rule, or Azure Front Door). | Moves the nameservers or adds a paid resource. Not recommended for a free-only soft launch. |

**Owner IP rule update (production change; owner runs it, after approval).** This keeps the image, SITE_URL and the www binding (carried forward), replacing only the `owner` address:

```bash
PROD_SUBSCRIPTION=1b2de81e-beec-4c37-8d3e-8accaa5def36 SITE_URL=https://www.mawica.com OWNER_CIDR="$(curl -s https://api.ipify.org)/32" infra/production/prod.sh app-what-if ce9f4ca7c0bd
APPROVED=yes PROD_SUBSCRIPTION=1b2de81e-beec-4c37-8d3e-8accaa5def36 SITE_URL=https://www.mawica.com OWNER_CIDR="$(curl -s https://api.ipify.org)/32" infra/production/prod.sh web ce9f4ca7c0bd
```

The expected What-If is the `owner` rule's address change only. A new revision is possible because the template is re-applied, and `prod.sh` now waits for it (PR #43). Then Claude checks, read-only, for 1 rule = the current IP and `/api/health` 200.
