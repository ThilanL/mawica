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

`prod.sh ops` starts each execution with the job's full container definition (command, environment with Key Vault references, resources) and replaces only the arguments; Azure replaces the whole container on an execution override. Before this fix only image and arguments were sent, and the first run on 9 December 2026 failed with `Cannot find module '/app/@b64:…'`. On the jobs image deployed on 9 December (`51be59343695`), `help` prints no `OPS_DONE` line, so `prod.sh` waits about 10 minutes for the log and then reports from the execution status. Later jobs images print `OPS_DONE exit=0` after help.

Repeat the printed command with `--execute --confirm <token>` only after the dry run matches the request. A report about a child, a threat, or intimate imagery is removed the same day it is seen. Other reports are reviewed on the next business day. hello@mawica.com is checked every day during the beta.

Self-service deletion stays off. A tester emails hello@mawica.com from the account address and asks for the account to be deleted. The operator runs the dry run, then the confirmed delete, and replies when it has finished.

Rollback of the website, if the beta image misbehaves, is a new `web` deployment of the previous image tag with `OWNER_CIDR` set to the owner's current public address and `BETA` unset. That puts the owner rule back. It does not delete tester accounts or published cards.

## Tester addresses

The allowlist is a Key Vault secret, `beta-tester-allowlist`. It is not in git. The running app reads it when a revision starts, so changing the list does not need a new image build.

Keep the addresses in a local file that is not committed. Include the owner's address. To add or remove someone, edit that file and replace the secret, then start a new revision of the image that is already deployed:

```bash
BETA_ALLOWLIST_FILE=/path/to/testers.txt PROD_SUBSCRIPTION=<id> infra/production/prod.sh beta-allowlist
REV="$(az containerapp show -g rg-mawica-prod-aue -n ca-mawica-prd --query properties.latestReadyRevisionName -o tsv)"
az containerapp revision copy -g rg-mawica-prod-aue -n ca-mawica-prd --revision "$REV"
```

The copy keeps the current ingress rules. An address removed from the list can no longer send or use a sign-in code, and an existing session for that address can no longer publish or upload a photograph. Cards that are already public stay available to anyone with the link.
