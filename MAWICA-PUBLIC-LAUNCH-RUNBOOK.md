# Mawica: public launch runbook (free-only)

Prepared 8 December 2026. **Every step marked OWNER is run by the owner, in their own terminal, after explicit approval of that step.** Claude verifies read-only after each step. Readiness, blockers and the approval checklist are in `MAWICA-PUBLIC-LAUNCH-READINESS-REPORT.md`. Rollback is in `MAWICA-PUBLIC-LAUNCH-ROLLBACK-PLAN.md`.

**Common prefix.** Run from the repo root, with `AZURE_CONFIG_DIR=$HOME/.azure-mawica`:

```bash
export PROD_SUBSCRIPTION=1b2de81e-beec-4c37-8d3e-8accaa5def36
```

**Never set** `STRIPE_*`, `EMAIL_DELIVERY=1`, `CERT_VALIDATION` or `run_migrations=true` in any step below.

## Reference values

| Item | Value |
|---|---|
| Current known-good image | tag `ce9f4ca7c0bd`, digest `sha256:48acd714f10d…` |
| Current revision | `ca-mawica-prd--0000001` (www runtime URL). The older `--ulfh7cy` (same digest) has the Azure-host URL. |
| Custom domain | `www.mawica.com`, managed certificate `mc-cae-mawica-prd-www-mawica-com-4297` (to 7 Jun 2027) |
| Database | `psql-mawica-prd-kg2gr` (PG 17, B1ms, PITR 35 days, private) |
| Content-release image | `<new-tag>`: filled in at step L7-1b |

## L7-0: restore owner access (any time; also part of L5)

1. Preview (read-only):

   ```bash
   SITE_URL=https://www.mawica.com OWNER_CIDR="$(curl -s https://api.ipify.org)/32" infra/production/prod.sh app-what-if ce9f4ca7c0bd
   ```

   Expected: ARM validation passed. Only the `owner` rule's address changes, plus the known artefacts. No create or delete.
2. Apply (OWNER):

   ```bash
   APPROVED=yes SITE_URL=https://www.mawica.com OWNER_CIDR="$(curl -s https://api.ipify.org)/32" infra/production/prod.sh web ce9f4ca7c0bd
   ```

3. Claude verifies: 1 rule = the current IP, `/api/health` 200, same digest and binding.

## L7-1: content release (after the owner's inputs; see the readiness report §2.5)

- **a.** Claude opens one PR (B3a–f, B7a–c, B9, B10). No migrations, no new features. CI must be green. **The owner reviews and merges.**
- **b. Build (OWNER approves the run):** GitHub → Actions → `deploy-production` → Run workflow on `main`, `mode=build-only`, `run_migrations=false`. Record the new tag (short SHA).
- **c. Private deploy (OWNER):**

  ```bash
  SITE_URL=https://www.mawica.com OWNER_CIDR="$(curl -s https://api.ipify.org)/32" infra/production/prod.sh app-what-if <new-tag>
  ```

  Expected: image digest change only, plus the known artefacts. Then:

  ```bash
  APPROVED=yes SITE_URL=https://www.mawica.com OWNER_CIDR="$(curl -s https://api.ipify.org)/32" infra/production/prod.sh web <new-tag>
  ```

  `prod.sh` waits for the new revision to be ready and prints it (PR #43).
- **d. Schedules cleanup, if B9 found any:** a separate approval for the exact data change. Claude prepares and the owner runs it.
- **e. L6 acceptance** (readiness report §4): Claude's automated checks plus the owner's manual checks. Any failure → back to (a).

## L7-2: pre-launch gate (all must be true)

- [ ] Readiness report §6 items 1–7 are ticked. The owner gives the **final GO** in writing.
- [ ] Claude confirms read-only:
  - 1 owner rule;
  - the content-release digest is running Healthy;
  - `EMAIL_DELIVERY_ENABLED=0`, no `STRIPE_*`, billing → 404;
  - the www certificate valid for more than 30 days;
  - the budget alert is active;
  - Log Analytics daily cap headroom.
- [ ] The rollback plan is open. The previous tag and revision are written down. The alert address is decided (O-9).
- [ ] Launch time chosen: someone can watch for the first 4 hours (monitoring plan T+0…T+4h).

## L7-3: go public (OWNER; the only step that removes the IP restriction)

1. **Preview (read-only).** It prompts for the alert address; enter the same address as today (or the decided one):

   ```bash
   SITE_URL=https://www.mawica.com PUBLIC=yes ALERTS=yes REGISTRATION=public infra/production/prod.sh app-what-if <new-tag>
   ```

   **Expected changes.** Verified on today's image, 7 Dec 22:28 UTC, with a placeholder address:
   - `ca-mawica-prd`: `ipSecurityRestrictions` removed (public), plus the known artefacts. Image, env and www binding unchanged.
   - **Create** `webtest-mawica-prd-health`: GET `https://www.mawica.com/api/health`, every 900 s, from Sydney and Singapore.
   - **Create** `alert-mawica-prd-health-down`: fires when 2 locations fail, then notifies `ag-mawica-prd`.
   - `ag-mawica-prd` `emailReceivers`: no change if the same address is entered.
   - No deletes. The database and Key Vault are Ignore.
2. **Apply:**

   ```bash
   APPROVED=yes SITE_URL=https://www.mawica.com PUBLIC=yes ALERTS=yes REGISTRATION=public infra/production/prod.sh web <new-tag>
   ```

   `PUBLIC=yes` (9 December 2026; replaces the retired `LAUNCH=yes`) needs `ALERTS=yes` and is exclusive with `BETA` and `CERT_VALIDATION`. It deploys no rule, removes any rule left in place once the new revision is ready, sets the release setting to `public` (`MAWICA_RELEASE`: indexable marketing pages, sitemap, no Beta label) and is the only mode that accepts `REGISTRATION=public`. The What-If additionally shows `MAWICA_RELEASE` `beta` → `public` and `MAWICA_REGISTRATION_MODE` `invite` → `public` on the container.
3. **GitHub variable (OWNER):**

   ```bash
   gh variable set PROD_IP_RESTRICTED --body "0" -R ThilanL/mawica
   ```

   `PROD_SMOKE_TEST_URL` stays `https://www.mawica.com`.
4. **Immediate checks (T+0 to T+15 min; Claude unless noted):**
   - `az containerapp show` reports 0 ingress rules, the same digest, Healthy, 0 restarts.
   - From the owner network: `/api/health` 200.
   - **From mobile data (owner):** `https://www.mawica.com` → **200**; `https://mawica.com` → 301 → www.
   - The `webtest-mawica-prd-health` results are green in both locations within 30 min. `alert-mawica-prd-health-down` is not fired.
   - Billing → 404, `/api/schedules` → 404 (B9), CSRF 403, headers present.
   - Rate-limit isolation: a sign-in from Wi-Fi and one from mobile data each work. Two different client IPs, separate buckets.
   - Owner: one fresh sign-in and one card publish on the public site. Share URL and QR code work.
5. Start `MAWICA-48-HOUR-MONITORING-PLAN.md`. Only then post the announcement (readiness report history §5.6, with claims adjusted per O-1).

## What stays off throughout

- Stripe, subscriptions, membership, Premium Pass purchases and Mawica Plus;
- automated card-delivery email (`EMAIL_DELIVERY_ENABLED=0`);
- self-service deletion (manual procedure only);
- migrations;
- staging changes;
- credential rotation.

## Update, 8 December 2026
- **L7-0 was executed by the owner at 22:27 UTC on 7 Dec** and verified (readiness report update).
- The content release is `release/public-launch-free-v1` (local). Before L7-1c can run:
  - the owner's decisions in `MAWICA-FINAL-OWNER-APPROVAL-CHECKLIST.md`;
  - **B12**: the production operator path. If option 1 is chosen, the build step must also build the `jobs` image, and the What-If will show one new **Manual** job.
