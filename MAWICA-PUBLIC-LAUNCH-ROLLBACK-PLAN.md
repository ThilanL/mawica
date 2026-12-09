# Mawica: public launch rollback plan

Prepared 8 December 2026. The OWNER runs every command (production change). Claude verifies read-only afterwards.

Use the common prefix from the runbook (`AZURE_CONFIG_DIR=$HOME/.azure-mawica`, `PROD_SUBSCRIPTION=1b2de81e-beec-4c37-8d3e-8accaa5def36`).

## References (write the content-release values in at launch)

| | Previous (known good) | Launch |
|---|---|---|
| Image tag / digest | `ce9f4ca7c0bd` / `sha256:48acd714f10d…` | `<new-tag>` / `<digest>` |
| Revision | `ca-mawica-prd--0000001` (www URL) | `<revision printed by prod.sh>` |
| Ingress | 1 rule `owner` | none (public) |
| Database | PITR 35 days; note the **launch time (UTC)** as the restore reference | — |

## Decision guide

| Trigger | Action | Time |
|---|---|---|
| Abuse, a security issue, legal or content problem, or unexpected cost: **must stop public access** | **R1:** back to owner-only | ~5 min |
| Bug in the new image while public (errors, broken pages) | **R2:** previous image, still public | ~5 min |
| Bug in the new image and public access must stop | **R1** with the previous tag | ~5 min |
| Wrong data written / data corruption | **R4:** PITR to a new server, investigate; R1 first; a cut-over only through the restore procedure (lock, replay, check) | 30–60 min plus investigation |
| Alert noise after R1 | **R3:** disable the availability alert | 1 min |
| The www URL itself misbehaves | **R5:** runtime URL rollback (domain runbook §7) | ~2 min |
| Mail problem | **R6** | 10–60 min |

## R1: restore owner-only access (removes public access)

```bash
APPROVED=yes SITE_URL=https://www.mawica.com OWNER_CIDR="$(curl -s https://api.ipify.org)/32" infra/production/prod.sh web <tag>
```

- `<tag>`: the launch tag, or `ce9f4ca7c0bd` to also roll back the image.
- The www binding and certificate are carried forward. Environment variables are unchanged.
- `prod.sh` refuses to finish if no ingress restriction would apply without `BETA=yes` or `PUBLIC=yes`. This run returns the release setting to `beta` (noindex, Beta label). If registration is public, add `REGISTRATION=invite` (prod.sh stops otherwise).
- Then run R3, and set the GitHub variable back:

  ```bash
  gh variable set PROD_IP_RESTRICTED --body "1" -R ThilanL/mawica
  ```

- **Verify (Claude):** 1 rule = the owner IP. From mobile data, www → 403 (owner checks). The owner network gets 200.

## R2: previous image, staying public

```bash
APPROVED=yes SITE_URL=https://www.mawica.com PUBLIC=yes ALERTS=yes infra/production/prod.sh web <previous-tag>
```

- `PUBLIC=yes` needs `ALERTS=yes` (enter the same alert address); the release stays `public`. `<previous-tag>` must be an image with the release setting (built from 9 December 2026 or later): an older image ignores `MAWICA_RELEASE` and serves the beta noindex.
- Note: `ce9f4ca7c0bd` has the **draft legal pages and scheduling** and predates the release setting, so it is not a public-release rollback target. Prefer R1 if no newer good image exists.
- No migration is involved, so there is no database rollback.

## R3: silence the availability alert while private

The web test gets 403 once the IP rule is back, so `alert-mawica-prd-health-down` would fire.

```bash
az monitor metrics alert update -g rg-mawica-prod-aue -n alert-mawica-prd-health-down --enabled false --subscription "$PROD_SUBSCRIPTION"
```

Re-enable it with `--enabled true` when public again (the next `PUBLIC=yes ALERTS=yes` run also re-applies it). Leave the web test resource in place (about AUD 10/month); deleting it needs separate approval.

## R4: data (never down-migrate, never restore in place)

1. Run R1 first to stop writes from the public.
2. Point-in-time restore to a **new** server (time = just before the incident, within 35 days). The name must match
   `psql-mawica-prd-<1-13 lowercase letters/digits>` (the operator CLI refuses any other server), e.g. `psql-mawica-prd-r<yymmddhhmm>`:

   ```bash
   az postgres flexible-server restore -g rg-mawica-prod-aue --name psql-mawica-prd-r<yymmddhhmm> --source-server psql-mawica-prd-kg2gr --restore-time <UTC ISO time> --subscription "$PROD_SUBSCRIPTION"
   ```

   This is **chargeable** (a second B1ms) and needs owner approval. It inherits the private network. Nothing points at it yet.
3. Compare the data, then decide on a targeted repair or a cut-over. A targeted repair never needs the steps below.
4. **Cut-over (OL-30): a restored database never serves traffic before the deletion registry is replayed.** The snapshot can hold
   accounts, cards and photos that were deleted after it was taken; only the WORM deletion registry knows. Follow the
   **restore procedure** in `docs/launch/operator-runbook.md` exactly, in this order:
   1. the operator job, pointed at the restored server with `RESTORE_LOCK=1`, runs `restore replay` and `restore check` must print
      `CLEAN` (exit 0);
   2. only then the web app is repointed (Key Vault `database-*-url`), with `RESTORE_LOCK=1` (no sessions, no scheduled dispatch, and
      card pages, QR codes and photos answer a neutral 503);
   3. `restore check` again (now through the app's own secret), reconcile anything the replay listed, then clear the lock with an
      explicit `RESTORE_LOCK=0`.

   `prod.sh web` carries the live lock forward, so no unrelated run can clear it. Delete the old or the restore server afterwards only
   with approval.

## R5: runtime URL (unlikely after launch)

As in `MAWICA-CUSTOM-DOMAIN-RUNBOOK.md` §7: `az containerapp update … --set-env-vars NEXT_PUBLIC_SITE_URL=<azure host> BETTER_AUTH_URL=<azure host>`. An empty `SITE_URL` does **not** revert.

## R6: mail

- **Support mailbox:** remove the Zoho MX, SPF and `zmail` DKIM records at GoDaddy. Resend is unaffected.
- **Sign-in codes** failing at Resend: check the Resend dashboard (domain `mail.mawica.com` status, sending limits). No Azure change is needed unless the `resend-api-key` secret is at fault. Rotating it requires approval (`prod.sh email-secret`).

## Never part of a rollback

- Deleting production resources, data or the www binding;
- changing staging;
- enabling Stripe or `EMAIL_DELIVERY_ENABLED`;
- running migrations or `migrate` down;
- DNS changes other than R6.

## Update, 8 December 2026
The content release (`release/public-launch-free-v1`) has no migrations, so R2 back to `ce9f4ca7c0bd` stays data-safe.
- That image has the **old draft legal pages, scheduling enabled (no worker), music and hero videos**.
- Prefer R1 (private) over R2 if the content release must be withdrawn after launch.
