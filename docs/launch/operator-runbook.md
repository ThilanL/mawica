# Production operator runbook (closed beta)

The production database is private. Account deletion and reported-card removal run as one manual job, `caj-mawica-prd-ops`, started by `infra/production/prod.sh ops`. The job was deployed on 9 December 2026 (`ops-deploy 51be59343695`, owner-run) after the reviewed `ops-what-if`.

Every command is a dry run until `--execute --confirm <token>`. The dry run prints the token. Output redacts email addresses. Do not pass a raw email in production; look the account up from the deletion reference the user was given, or from the operator's own record of the request sent to hello@mawica.com.

```bash
# prod.sh adds --env production and --operator itself (passing either is refused). Without a <tag> the job's deployed image is used.
# Needs the Azure CLI extension once: az extension add -n log-analytics
PROD_SUBSCRIPTION=<id> infra/production/prod.sh ops -- help
PROD_SUBSCRIPTION=<id> infra/production/prod.sh ops -- reports list --status open
PROD_SUBSCRIPTION=<id> infra/production/prod.sh ops -- reports show --card <slug>
PROD_SUBSCRIPTION=<id> infra/production/prod.sh ops -- account lookup --email-prompt        # hidden prompt; only a hash reaches Azure
PROD_SUBSCRIPTION=<id> infra/production/prod.sh ops -- card remove --card <slug> --reason "<short reason>"
PROD_SUBSCRIPTION=<id> infra/production/prod.sh ops -- account delete --user <id> --verified-by email-reply
PROD_SUBSCRIPTION=<id> infra/production/prod.sh ops -- retention report
```

`OPERATOR=<handle>` (letters, digits, `.`, `_`, `-`; never an email) names the operator in the audit log; the default is `owner`.

## Complimentary monthly allowance

One account, bound to its user id ([wallet.md](../wallet.md)). Needs the release that contains it, migration included. Each command is a dry run until repeated with the printed `--execute --confirm <token>`. Owner approval is needed for every grant.

```bash
PROD_SUBSCRIPTION=<id> infra/production/prod.sh ops -- account lookup --email-prompt
PROD_SUBSCRIPTION=<id> infra/production/prod.sh ops -- allowance grant --user <user id> --cards 50 --holowish yes --reason "owner allowance"
PROD_SUBSCRIPTION=<id> infra/production/prod.sh ops -- allowance show --user <user id>
PROD_SUBSCRIPTION=<id> infra/production/prod.sh ops -- allowance revoke --user <user id> --reason "no longer needed"
```

## Weekly retention run

The privacy periods assume an operator runs every retention category once a week; nothing is scheduled. For each category, run the dry run, check the counts, then execute the printed command within 24 hours:

```bash
for c in EXPIRED_SESSION EXPIRED_VERIFICATION UNCLAIMED_MEDIA RETIRED_CARD_MEDIA CONTENT_REPORT RATE_LIMIT AUTH_RATE_LIMIT APPLICATION_LOG; do
  PROD_SUBSCRIPTION=<id> infra/production/prod.sh ops -- retention plan --category "$c"
done
# then, per category, the line the dry run printed:
PROD_SUBSCRIPTION=<id> infra/production/prod.sh ops -- retention execute --run <runId> --execute --confirm <planHash>
```

- `AUTH_RATE_LIMIT`: Better Auth's sign-in limiter rows (`authRateLimit`, raw IP address and sign-in step in `key`) whose last request is more than 7 days old.
- `APPLICATION_LOG`: `AuditLog` rows older than 90 days, except `account.*` actions (kept) and rows of an account under a legal hold.
- A dry run above the per-run cap (500 rows) prints `BLOCKED` and exits 4; that needs engineering review, it does not delete anything.

`prod.sh ops` starts each execution with the job's full container definition (command, environment with Key Vault references, resources) and replaces only the arguments; Azure replaces the whole container on an execution override. Before this fix only image and arguments were sent, and the first run on 9 December 2026 failed with `Cannot find module '/app/@b64:…'`. On the jobs image deployed on 9 December (`51be59343695`), `help` prints no `OPS_DONE` line, so `prod.sh` waits about 10 minutes for the log and then reports from the execution status. Later jobs images print `OPS_DONE exit=0` after help.

Repeat the printed command with `--execute --confirm <token>` only after the dry run matches the request. A report about a child, a threat, or intimate imagery is removed the same day it is seen. Other reports are reviewed on the next business day. hello@mawica.com is checked every day during the beta.

Self-service deletion stays off. A tester emails hello@mawica.com from the account address and asks for the account to be deleted. The operator runs the dry run, then the confirmed delete, and replies when it has finished.

Rollback of the website, if the beta image misbehaves, is a new `web` deployment of the previous image tag with `OWNER_CIDR` set to the owner's current public address and `BETA` unset. That puts the owner rule back. It does not delete tester accounts or published cards.

## Tester addresses

The allowlist is a Key Vault secret, `beta-tester-allowlist`. It is not in git. The running app reads it when a revision starts, so changing the list does not need a new image build, but it does need a new revision **that receives traffic**.

Keep the addresses in a local file that is not committed. Include the owner's address. To add or remove someone, edit that file and replace the secret:

```bash
BETA_ALLOWLIST_FILE=/path/to/testers.txt PROD_SUBSCRIPTION=<id> infra/production/prod.sh beta-allowlist
```

Nothing changes for users yet. The app runs in **Multiple** revision mode with 100% of traffic pinned to a named revision (9 December 2026: `ca-mawica-prd--media51be`). A new revision, for example from `az containerapp revision copy`, starts with **0%** traffic, so the serving revision keeps the old list. Do not use `revision copy` for this.

The change takes effect with the **next approved `prod.sh web` run** (same image tag and the same mode flags as the live app, for example `BETA=yes`). That run creates a new revision, which reads the new secret, and `prod.sh` waits until it is the ready revision before it reports. Check before and after with read-only commands:

```bash
az containerapp show -g rg-mawica-prod-aue -n ca-mawica-prd --query "{mode:properties.configuration.activeRevisionsMode, traffic:properties.configuration.ingress.traffic}" -o json
az containerapp revision list -g rg-mawica-prod-aue -n ca-mawica-prd -o table
```

Moving traffic to another revision by hand (`az containerapp ingress traffic set`) is a production change: only after an owner-reviewed plan, never as a shortcut for the allowlist.

An address removed from the list can no longer send or use a sign-in code once the new revision serves, and an existing session for that address can no longer publish or upload a photograph. Cards that are already public stay available to anyone with the link.

## Restore procedure (database restore; OL-30)

A database restored from a backup can still hold accounts, cards and photos that were deleted after the backup was taken. Only the deletion registry (the WORM blob the operator job writes) knows about them. So a restored database must never get traffic before the registry has been replayed onto it. The restore lock (`MAWICA_RESTORE_LOCK=1`) keeps the web app safe while that happens: every session counts as signed out, no scheduled card is dispatched, and card pages (`/c/<slug>`), QR codes and photos (`/api/media/<id>`) answer a neutral 503 (noindex, not cached).

The owner runs every command. The restore itself and the decision to cut over are in `MAWICA-PUBLIC-LAUNCH-ROLLBACK-PLAN.md` R4. Do not run `account delete` while this procedure is in progress (step 5 catches one anyway). Set these first:

```bash
export AZURE_CONFIG_DIR=$HOME/.azure-mawica PROD_SUBSCRIPTION=<id>
RG=rg-mawica-prod-aue KV=kv-mawica-prd-kg2gr OLD=psql-mawica-prd-kg2gr NEW=psql-mawica-prd-r<yymmddhhmm>   # NEW: the restored server (R4)
```

**1. A connection URL for the restored server, readable only by the operator job.** It is the app URL with the host swapped. The value never reaches the screen, the shell history or a command line. Reading the secret needs Key Vault Secrets User (or Officer) on the vault for the owner.

```bash
umask 077; f="$(mktemp)"
az keyvault secret show --vault-name "$KV" -n database-app-url --query value -o tsv --subscription "$PROD_SUBSCRIPTION" \
  | python3 -I -c 'import sys; u=sys.stdin.read().strip(); o,n=sys.argv[1:]; h="@%s.postgres.database.azure.com" % o; assert h in u, "unexpected host"; print(u.replace(h, "@%s.postgres.database.azure.com" % n, 1), end="")' "$OLD" "$NEW" > "$f" \
  && az keyvault secret set --vault-name "$KV" -n database-restore-url --file "$f" --query name -o tsv --subscription "$PROD_SUBSCRIPTION"
rm -f "$f"
OPS_PRINCIPAL="$(az identity show -g "$RG" -n id-mawica-prd-ops --query principalId -o tsv --subscription "$PROD_SUBSCRIPTION")"
OPS_ID="$(az identity show -g "$RG" -n id-mawica-prd-ops --query id -o tsv --subscription "$PROD_SUBSCRIPTION")"
az role assignment create --assignee-object-id "$OPS_PRINCIPAL" --assignee-principal-type ServicePrincipal --role "Key Vault Secrets User" \
  --scope "$(az keyvault show -n "$KV" --query id -o tsv --subscription "$PROD_SUBSCRIPTION")/secrets/database-restore-url" --subscription "$PROD_SUBSCRIPTION" -o none
az containerapp job secret set -g "$RG" -n caj-mawica-prd-ops --subscription "$PROD_SUBSCRIPTION" \
  --secrets "database-restore-url=keyvaultref:https://$KV.vault.azure.net/secrets/database-restore-url,identityref:$OPS_ID" -o none
```

The web app is not touched. The role assignment can take a few minutes to apply; if step 2 fails to start the execution, wait and retry.

**2. Check, then replay, on the restored server only.** `RESTORE_LOCK=1` adds the lock to this one execution, and `RESTORE_DB_SECRET=database-restore-url` points this one execution at the restored server. `prod.sh` refuses the second without the first, and the CLI refuses `restore replay` without the lock. Every output starts with `database: psql-mawica-prd-r…`: stop if it names the old server.

```bash
RESTORE_LOCK=1 RESTORE_DB_SECRET=database-restore-url infra/production/prod.sh ops -- restore check     # read-only; exit 4 = NOT CLEAN
RESTORE_LOCK=1 RESTORE_DB_SECRET=database-restore-url infra/production/prod.sh ops -- restore replay    # dry run: prints the token
RESTORE_LOCK=1 RESTORE_DB_SECRET=database-restore-url infra/production/prod.sh ops -- restore replay --execute --confirm <token>
RESTORE_LOCK=1 RESTORE_DB_SECRET=database-restore-url infra/production/prod.sh ops -- restore check     # must print CLEAN, exit 0
```

`restore check` verifies every registry line's integrity hash and compares the registry with the database. It prints counts and deletion references only: recorded deletions whose user row exists again (`userRowsPresent`), whose wallet is open again, or whose deletion marker is missing (`needsReplay`), and deletions the database records as registered that the registry does not hold (`registeredButMissingFromRegistry`, which means the wrong or an incomplete registry). The replay is idempotent. It fails safe: if the registry cannot be read or fails its integrity check, it changes nothing and exits 4 (`BLOCKED`). Keep the lock on and escalate to engineering. Write down the `subscriptionsToReconcile` it prints.

**3. Do not continue until step 2 ends with `CLEAN` (exit 0).**

**4. Repoint the web app, with the lock on.** Give the app's own secrets the restored host (Key Vault keeps the previous versions), then deploy a new revision with `RESTORE_LOCK=1`. Use the current tag and the access settings of the R1 state (owner-only):

```bash
for s in database-app-url database-migrate-url; do
  umask 077; f="$(mktemp)"
  az keyvault secret show --vault-name "$KV" -n "$s" --query value -o tsv --subscription "$PROD_SUBSCRIPTION" \
    | python3 -I -c 'import sys; u=sys.stdin.read().strip(); o,n=sys.argv[1:]; h="@%s.postgres.database.azure.com" % o; assert h in u, "unexpected host"; print(u.replace(h, "@%s.postgres.database.azure.com" % n, 1), end="")' "$OLD" "$NEW" > "$f" \
    && az keyvault secret set --vault-name "$KV" -n "$s" --file "$f" --query name -o tsv --subscription "$PROD_SUBSCRIPTION"
  rm -f "$f"
done
RESTORE_LOCK=1 APPROVED=yes SITE_URL=https://www.mawica.com OWNER_CIDR="$(curl -s https://api.ipify.org)/32" infra/production/prod.sh web <tag>
```

`prod.sh` prints `restore lock ON`. Verify read-only that the app now uses the restored server: `az monitor metrics list --resource "$(az postgres flexible-server show -g "$RG" -n "$OLD" --query id -o tsv)" --metric active_connections --interval PT1M -o table` falls to 0 on the old server, and is above 0 on the new one. If not, restart the revision (`az containerapp revision restart -g "$RG" -n ca-mawica-prd --revision <revision>`) and check again. Check that `https://www.mawica.com/c/<any slug>` answers 503.

**5. Check again through the app's own secret.** The operator job's default database secret is now the restored server too. This also catches a deletion that happened on the old server during the procedure. If it is not `CLEAN`, run the replay again (without `RESTORE_DB_SECRET`, with `RESTORE_LOCK=1`).

```bash
RESTORE_LOCK=1 infra/production/prod.sh ops -- restore check
```

**6. Reconcile.** Payments are off, so `subscriptionsToReconcile` is normally empty. If it is not, those subscriptions must be reconciled with the payment provider (engineering) before the lock is cleared.

**7. Clear the lock.** Only an explicit `RESTORE_LOCK=0` clears it. A `web` run without `RESTORE_LOCK` keeps the live value.

```bash
RESTORE_LOCK=0 APPROVED=yes SITE_URL=https://www.mawica.com OWNER_CIDR="$(curl -s https://api.ipify.org)/32" infra/production/prod.sh web <tag>
```

Check a card page and sign-in from the owner network, then return to public access as in the launch runbook.

**8. Clean up (approval).** `az containerapp job secret remove -g "$RG" -n caj-mawica-prd-ops --secret-names database-restore-url`, delete the `database-restore-url` role assignment and Key Vault secret, and delete the old server only once nothing depends on it.
