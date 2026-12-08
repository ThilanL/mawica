# Mawica: 48-hour post-launch monitoring plan

Prepared 8 December 2026. Starts at the moment of runbook step L7-3. All checks are read-only (Claude through `az` and HTTP, or the owner in the portal). Any threshold breach → the decision guide in `MAWICA-PUBLIC-LAUNCH-ROLLBACK-PLAN.md`.

## Schedule

| When | Who | Checks |
|---|---|---|
| T+0, +15 min, +30 min, +1 h | Claude + owner | All of §1. The web test is green, no alert fired, and one owner sign-in and publish work. |
| +2 h, +4 h | Claude | §1, §2, §3 |
| +8 h, +12 h | Claude (owner on alert) | §1, §2, §3, §5 |
| +24 h | Claude + owner | Everything, plus a written summary. Owner: Resend and Zoho dashboards, reports review (O-3). |
| +36 h, +48 h | Claude | Everything; final summary and a recommendation to end intensive monitoring |
| Daily, then weekly | Owner | Reports review (O-3). Until a job exists, a weekly manual purge (`npm run admin -- purge` / `purge-media`, approved procedure, B3e). |

## 1. Availability and health

- **Web test** `webtest-mawica-prd-health` (Sydney and Singapore, every 15 min): 100% success expected. Alert `alert-mawica-prd-health-down` = 2 failed locations.
- `curl https://www.mawica.com/api/health` → 200; the apex → 301 www; the certificate is valid (expires 7 Jun 2027).
- Revision is Healthy and Running. Replicas 1–3 (the http scale rule). Restart count 0. Alert `alert-mawica-prd-restarts` fires at 3 or more in 15 min.

```bash
az containerapp revision list -g rg-mawica-prod-aue -n ca-mawica-prd --subscription "$PROD_SUBSCRIPTION" --query "[?properties.active].{n:name,h:properties.healthState,r:properties.replicas,w:properties.trafficWeight}" -o table
```

## 2. Errors and application behaviour (Log Analytics `log-mawica-prd`, App Insights `appi-mawica-prd`)

Alert `alert-mawica-prd-server-errors` fires at 10 or more server errors in 15 min.

Counts of `ContainerAppConsoleLogs_CL` error lines per hour:

```kusto
ContainerAppConsoleLogs_CL | where TimeGenerated > ago(4h) | where Log_s has_any ("error","Error","ERR") | summarize n=count() by bin(TimeGenerated, 1h)
```

Thresholds:
- **more than 20 errors/hour** sustained → investigate;
- **5xx above 2%** of requests → R2 or R1.

App Insights: the Failures blade (server exceptions, dependency failures) and Failure Anomalies (the smart detector) notifications. System events: `ContainerAppSystemLogs_CL` for probe failures and OOM.

## 3. Database (`psql-mawica-prd-kg2gr`, B1ms Burstable)

```bash
az monitor metrics list --resource <server id> --metric cpu_percent active_connections storage_percent memory_percent --interval PT15M --aggregation Maximum --offset 4h
```

Baseline (pre-launch, 24 h max): CPU 18.6%, 18 connections, storage 13%.

| Metric | Investigate if |
|---|---|
| CPU | sustained above 70% for 15 min (the burst credits drain) |
| Connections | above 40 |
| Storage | above 60% (auto-grow is on) |
| Memory | above 85% |

Scaling up the SKU is a chargeable change and needs approval.

## 4. Cost and budget

- `budget-mawica-prd`: AUD 150/month, with alerts at 75% actual, 100% actual and 100% forecast. Check Cost Management at +24 h and +48 h (billing lags 8–24 h).
- Expected new cost: the web test, about AUD 10/month.
- Log Analytics ingestion: **daily cap 1 GB**. When it's reached, logs stop until the reset, so check usage at +12 h and +24 h:

  ```kusto
  Usage | where TimeGenerated > ago(1d) | summarize GB=sum(Quantity)/1024
  ```

  If above 0.7 GB/day, raise the cap (a config change; approval).

## 5. Security and abuse

- **Sign-in rate limiting:** a rise in 429 responses is expected under abuse. Count by hour in the console logs, or the rate-limit rows (admin CLI).
- **Sign-up volume:** new users per hour (admin CLI read-only inventory). A sudden spike → review.
- **Resend:** daily volume against the plan limit; bounces and complaints (owner, Resend dashboard). A spike in codes to one domain suggests abuse; R1 if uncontrolled.
- **Card reports:** new reports reviewed daily (O-3). Remove harmful cards with the admin CLI (an approved procedure).
- **Photo uploads:** watch storage growth (database `storage_percent`) and report volume.
- **Origins and CSRF:** occasional 403 `INVALID_ORIGIN` is fine; a flood suggests scripted attacks.
- **Security headers:** check once at +24 h (CSP, HSTS, `X-Frame-Options`).
- **Disabled features stay disabled:** billing → 404; `/api/schedules` → 404; `EMAIL_DELIVERY_ENABLED=0`; no `STRIPE_*`. Checked at +1 h, +24 h and +48 h.

## 6. Mail

- **Zoho hello@:** customer mail arrives; replies land in the inbox, not spam. DMARC aggregate reports (`rua` at GoDaddy's onsecureserver) show no failures for `mawica.com`.
- **Resend:** sign-in codes are delivered (owner test at +1 h and +24 h).

## 7. Exit criteria (+48 h)

These all hold:
- no rollback was needed;
- web test success ≥ 99%;
- no unexplained 5xx bursts;
- DB CPU below 70%;
- budget forecast within AUD 150;
- no unresolved abuse.

Then: switch to the weekly checks in §Schedule and record the summary in `MAWICA-PUBLIC-LAUNCH-READINESS-REPORT.md`.

## Update, 8 December 2026
The daily report review and the weekly `purge` / `purge-media` depend on blocker **B12** (a production operator path). Until it exists, these checks cannot be run in production.
- New sign-in failures: `400 ELIGIBILITY_REQUIRED` (age checkbox not ticked) is expected occasionally. A high rate means a client problem.
