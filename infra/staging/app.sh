#!/usr/bin/env bash
# Mawica STAGING workload (infra/staging/app.json). Run ONLY with the owner's approval. Images must already exist in the private ACR
# (built and pushed by the deploy-staging workflow, build-only mode). Every image is deployed by DIGEST, resolved here from the commit tag.
#   infra/staging/app.sh identities         bootstrap the role/migration identities, AcrPull and secret-scoped grants (no jobs, no secrets)
#   infra/staging/app.sh what-if <tag>      preview of exactly what `web <tag>` deploys (no changes; uses tag references if the registry does not exist yet)
#   infra/staging/app.sh roles   <tag>      import postgres:17 into ACR (pinned digest); NEW passwords for mawica_app/mawica_migrator -> Key Vault; create/update jobs; run the role job
#   infra/staging/app.sh roles-resume <tag> after a failed roles run: jobs + role job again, NO new passwords
#   infra/staging/app.sh pepper             DISABLED: welcome-pepper exists and must never be rotated (always refuses)
#   infra/staging/app.sh job-log <job> <execution>   the job's marker lines from Log Analytics
#   infra/staging/app.sh email-secrets      OWNER ONLY, interactive: store the Resend API key + recipient allowlist in Key Vault (hidden prompts)
#   infra/staging/app.sh migrate            run `prisma migrate deploy` (migration job, inside the VNet), then re-apply grants
#   infra/staging/app.sh web     <tag>      create/update the web container app (scale 0-1) and smoke-test it
#   infra/staging/app.sh status             show jobs, app revision and URL
#   infra/staging/app.sh stripe-secrets     OWNER ONLY, interactive: store the staging Stripe sandbox key (Key S), webhook signing secret and
#                                           purchase test-user allowlist in Key Vault (hidden prompts; staging readiness I-2)
#   infra/staging/app.sh purchase-allowlist OWNER ONLY, interactive: replace ONLY the purchase test-user allowlist (hidden prompt; the Stripe
#                                           key and webhook secret are untouched), then restart the web app's active revision to load it
#   infra/staging/app.sh jobs-what-if <tag> preview of the scheduled billing jobs (infra/staging/jobs.json; no changes)
#   infra/staging/app.sh jobs    <tag>      create/update the scheduled billing jobs and their alerts (I-5; asks for the alert address)
# Billing settings for `web` / `what-if` (carried forward from the live app unless set; web_params.py): STRIPE_SANDBOX=yes|no,
# STAGING_SANDBOX_PAYMENTS=0|1, STAGING_GATES=<list>|none, STRIPE_PORTAL_CONFIGURATION_ID=bpc_...|none, NEW_PURCHASES=open|closed
# (P2C purchase switch, default closed; open needs STAGING_SANDBOX_PAYMENTS=1),
# INGRESS_RULES="$(python3 -I infra/staging/ingress_rules.py people.txt stripe-webhook-ips.txt)" | public.
# SHARE_PREVIEWS=0|1: personalised sharing previews (MAWICA_SHARE_PREVIEWS), carried forward from the live app, else 0.
# Passwords are generated here and passed to ARM through a pipe (never on disk, never on a command line, never printed).
set -euo pipefail

SUBSCRIPTION="d5b6244c-44ac-49fb-9e93-a628acfea802"; TENANT="82fd894e-62c7-4fc9-9773-4dc2ae8b2ee8"
RG="rg-mawica-staging-aue"; ACR="acrmawicastgurw2b"; LOGIN="$ACR.azurecr.io"; KV="kv-mawica-stg-urw2b"
HERE="$(cd "$(dirname "$0")" && pwd)"
TMPERR="$(mktemp)"; trap 'rm -f "$TMPERR"' EXIT
export AZURE_CONFIG_DIR="${AZURE_CONFIG_DIR:-$HOME/.azure-mawica}" AZURE_CORE_ONLY_SHOW_ERRORS=true
MODE="${1:-status}"; TAG="${2:-}"

read -r sub ten < <(az account show --query "[id, tenantId]" -o tsv | paste -sd' ' -)
[[ "$sub" == "$SUBSCRIPTION" && "$ten" == "$TENANT" ]] || { echo "STOP: not the Mawica subscription/tenant" >&2; exit 1; }

need_tag() { [[ -n "$TAG" ]] || { echo "usage: $0 $MODE <image tag>" >&2; exit 2; }; }
acr_exists() { [[ -n "$(az acr show -n "$ACR" -g "$RG" --query id -o tsv 2>/dev/null || true)" ]]; }
digest_ref() { # $1 = repository, $2 = tag -> LOGIN/repo@sha256:... (fails if the image is missing)
  local d; d="$(az acr repository show -n "$ACR" --image "$1:$2" --query digest -o tsv)"
  [[ "$d" == sha256:* ]] || { echo "STOP: $1:$2 not found in $ACR" >&2; exit 1; }; echo "$LOGIN/$1@$d"
}
mirror_postgres() { # database-role job image: postgres:17 copied into ACR once, then pinned by digest (no Docker Hub pulls at run time)
  az acr repository show -n "$ACR" --image mirror/postgres:17 -o none 2>/dev/null || az acr import -n "$ACR" --source docker.io/library/postgres:17 --image mirror/postgres:17 -o none
}
images() { # sets WEB, MIG, PGI
  if [[ "${1:-}" == preview ]] && ! acr_exists; then WEB="$LOGIN/mawica/web:$TAG"; MIG="$LOGIN/mawica/migrate:$TAG"; PGI="$LOGIN/mirror/postgres:17"; echo "(registry not created yet: preview uses tag references)" >&2; return; fi
  WEB="$(digest_ref mawica/web "$TAG")"; MIG="$(digest_ref mawica/migrate "$TAG")"; PGI="$(digest_ref mirror/postgres 17)"
}
roles_b64() { base64 < "$HERE/sql/roles.sql" | tr -d '\n'; }
cas_b64() { base64 < "$HERE/sql/azure-pg-roots.crt" | tr -d '\n'; }   # public root CAs for verify-full (postgres image has none)
pw_params() { # new random passwords (URL-safe; 3 character classes)
  printf '{"$schema":"https://schema.management.azure.com/schemas/2019-04-01/deploymentParameters.json#","contentVersion":"1.0.0.0","parameters":{"appDbPassword":{"value":"Ma%sQ7x"},"migrateDbPassword":{"value":"Mm%sR4y"}}}' "$(openssl rand -hex 20)" "$(openssl rand -hex 20)"
}
KV_SECRETS_URL="https://management.azure.com/subscriptions/$SUBSCRIPTION/resourceGroups/$RG/providers/Microsoft.KeyVault/vaults/$KV/secrets?api-version=2023-07-01"
kv_list() { python3 -I "$HERE/kv_secrets.py" list "$KV_SECRETS_URL"; }
kv_guard_absent() { python3 -I "$HERE/kv_secrets.py" guard-absent "$KV_SECRETS_URL" "$@"; }
kv_require() { python3 -I "$HERE/kv_secrets.py" require "$KV_SECRETS_URL" "$@"; }
has_secret() { python3 -I -c 'import json,sys; sys.exit(0 if sys.argv[2] in json.loads(sys.argv[1]) else 1)' "$SECRETS_JSON" "$1"; }
# The COMPLETE secret inventory (names only, every page; kv_secrets.py). Fails closed: if it cannot be verified, the script stops.
# Loaded into a variable first: a failing $(...) inside a command's arguments would NOT stop the script under set -e.
load_secrets() { SECRETS_JSON="$(kv_list)" || { echo "STOP: Key Vault secret inventory could not be verified; nothing was changed" >&2; exit 1; }; }
# Web URL + custom domain parameters (web_params.py). A full deployment REPLACES the app's ingress and environment, so the live
# custom domain/certificate, site URL and extra trusted origins are carried forward unless explicitly changed through
# SITE_URL / AUTH_TRUSTED_ORIGINS (none = clear) / CUSTOM_DOMAIN / CUSTOM_DOMAIN_CERT_ID (/ REPLACE_DOMAIN=yes). Fails closed.
load_web_params() {
  local env_id dom live
  env_id="/subscriptions/$SUBSCRIPTION/resourceGroups/$RG/providers/Microsoft.App/managedEnvironments/cae-mawica-stg"
  dom="$(az containerapp env show -g "$RG" -n cae-mawica-stg --query properties.defaultDomain -o tsv)" || { echo "STOP: cannot read the environment" >&2; exit 1; }
  if [[ -n "$(az containerapp list -g "$RG" --query "[?name=='ca-mawica-stg'].name" -o tsv)" ]]; then
    live="$(az containerapp show -g "$RG" -n ca-mawica-stg --query "{exists: \`true\`, customDomains: properties.configuration.ingress.customDomains, env: {NEXT_PUBLIC_SITE_URL: properties.template.containers[0].env[?name=='NEXT_PUBLIC_SITE_URL'].value | [0], AUTH_TRUSTED_ORIGINS: properties.template.containers[0].env[?name=='AUTH_TRUSTED_ORIGINS'].value | [0], MAWICA_SHARE_PREVIEWS: properties.template.containers[0].env[?name=='MAWICA_SHARE_PREVIEWS'].value | [0], EMAIL_PROVIDER: properties.template.containers[0].env[?name=='EMAIL_PROVIDER'].value | [0], EMAIL_FROM_AUTH: properties.template.containers[0].env[?name=='EMAIL_FROM_AUTH'].value | [0], MAWICA_DISABLE_EXTERNAL_EMAIL: properties.template.containers[0].env[?name=='MAWICA_DISABLE_EXTERNAL_EMAIL'].value | [0], MAWICA_EMAIL_ALLOWLIST_REQUIRED: properties.template.containers[0].env[?name=='MAWICA_EMAIL_ALLOWLIST_REQUIRED'].value | [0], STRIPE_SECRET_KEY: properties.template.containers[0].env[?name=='STRIPE_SECRET_KEY'].secretRef | [0], MAWICA_STAGING_SANDBOX_PAYMENTS: properties.template.containers[0].env[?name=='MAWICA_STAGING_SANDBOX_PAYMENTS'].value | [0], MAWICA_STAGING_GATES: properties.template.containers[0].env[?name=='MAWICA_STAGING_GATES'].value | [0], STRIPE_PORTAL_CONFIGURATION_ID: properties.template.containers[0].env[?name=='STRIPE_PORTAL_CONFIGURATION_ID'].value | [0], MAWICA_NEW_PURCHASES: properties.template.containers[0].env[?name=='MAWICA_NEW_PURCHASES'].value | [0]}, ipSecurityRestrictions: properties.configuration.ingress.ipSecurityRestrictions}" -o json)" \
      || { echo "STOP: cannot read the live web app" >&2; exit 1; }
  else
    live='{"exists": false}'
  fi
  [[ -n "${SECRETS_JSON:-}" ]] || load_secrets
  WEB_PARAMS="$(python3 -I -c 'import json,os,sys; print(json.dumps({"envId": sys.argv[1], "azureDefaultUrl": sys.argv[2], "live": json.loads(sys.argv[3]), "secrets": json.loads(sys.argv[4]),
      "request": {k: os.environ.get(k, "") for k in ("SITE_URL", "AUTH_TRUSTED_ORIGINS", "CUSTOM_DOMAIN", "CUSTOM_DOMAIN_CERT_ID", "REPLACE_DOMAIN",
                                                     "EMAIL_PROVIDER", "EMAIL_FROM_AUTH", "MAWICA_DISABLE_EXTERNAL_EMAIL", "MAWICA_EMAIL_ALLOWLIST_REQUIRED",
                                                     "STRIPE_SANDBOX", "STAGING_SANDBOX_PAYMENTS", "STAGING_GATES", "STRIPE_PORTAL_CONFIGURATION_ID", "NEW_PURCHASES", "INGRESS_RULES", "SHARE_PREVIEWS")}}))' \
      "$env_id" "https://ca-mawica-stg.$dom" "$live" "$SECRETS_JSON" | python3 -I "$HERE/web_params.py")" || exit 1
}
web_params_file() { python3 -I -c 'import json,sys; print(json.dumps({"parameters": {k: {"value": v} for k, v in json.loads(sys.argv[1]).items()}}))' "$WEB_PARAMS"; }
jobs_params_file() { # $1 = jobs image ref; the alert address is asked for (personal data: never on a command line, in files or history)
  local mail; [[ -t 0 ]] || { echo "STOP: run this interactively (the alert address is asked for)" >&2; exit 1; }
  read -r -p "Alert email address for job failures: " mail
  [[ "$mail" =~ ^[^[:space:]@\<\>,\;]+@[^[:space:]@\<\>,\;]+\.[A-Za-z]{2,}$ ]] || { echo "STOP: not an email address" >&2; exit 1; }
  JOBS_PARAMS="$(printf '%s\n%s\n' "$1" "$mail" | python3 -I -c 'import json,sys
img,mail=sys.stdin.read().split("\n")[:2]
print(json.dumps({"parameters": {"jobsImage": {"value": img}, "alertEmail": {"value": mail}}}))')"; unset mail
}
jobs_preconditions() { # the jobs read these secrets through id-mawica-stg-jobs (grants in app.json: run `web` or `identities` first)
  load_secrets
  local rc=0; kv_require database-app-url rate-limit-salt stripe-secret-key || rc=$?
  case "$rc" in 0) ;; 5) echo "STOP: Key Vault secrets for the jobs are missing (stripe-secrets first)" >&2; exit 1 ;;
    *) echo "STOP: could not verify the Key Vault secret inventory; nothing was changed" >&2; exit 1 ;; esac
  [[ -n "$(az identity show -g "$RG" -n id-mawica-stg-jobs --query principalId -o tsv 2>/dev/null || true)" ]] || { echo "STOP: id-mawica-stg-jobs does not exist yet: run $0 identities" >&2; exit 1; }
}

deploy() { # $1 = deployWebApp, $2 = deployJobs, $3 = rotate (yes/no)
  load_secrets; load_web_params
  local extra=(); [[ "$3" == yes ]] && extra=(--parameters "@"<(pw_params))
  az deployment group create -g "$RG" -n mawica-staging-app --template-file "$HERE/app.json" \
    --parameters webImage="${WEB:-}" migrateImage="${MIG:-}" rolesImage="${PGI:-}" rolesSqlB64="$(roles_b64)" pgRootCasB64="$(cas_b64)" \
      deployWebApp="$1" deployJobs="$2" existingSecrets="$SECRETS_JSON" --parameters "@"<(web_params_file) ${extra[@]+"${extra[@]}"} \
    --query "properties.{state:provisioningState, outputs:outputs}" -o json
}
deploy_jobs() { # create/update the jobs (no password change). New secret grants can take minutes to become effective; Container Apps
  # resolves Key Vault references when it creates a job, so retry instead of guessing a fixed wait (up to ~10 minutes).
  local i
  for i in 1 2 3 4 5 6 7 8 9 10; do
    if deploy false true no >/dev/null 2>"$TMPERR"; then echo "jobs deployed (attempt $i)"; return 0; fi
    echo "jobs not deployable yet (attempt $i): $(grep -oE 'Code: [A-Za-z]+|"code": ?"[A-Za-z]+"' "$TMPERR" | sort -u | tr '\n' ' ')"; sleep 60
  done
  echo "STOP: jobs still not deployable; recover with: $0 roles-resume <tag>" >&2; return 1
}
job_log() { # $1 = job, $2 = execution: print only the job's marker lines (never raw logs). Console logs reach Log Analytics after a delay.
  local ws q out i; ws="$(az monitor log-analytics workspace show -g "$RG" -n log-mawica-stg --query customerId -o tsv)"
  q="ContainerAppConsoleLogs_CL | where ContainerJobName_s == '$1' and ContainerGroupName_s startswith '$2' | where Log_s matches regex @'^(ROLES_OK|APP_CHECK_OK|MIGRATOR_CHECK_OK|CHECKS_OK)$' or Log_s has_any ('ERROR', 'FATAL', 'failed', 'unexpected database host') | project TimeGenerated, Log_s | order by TimeGenerated asc"
  for i in $(seq 1 20); do
    out="$(az rest --method post --resource https://api.loganalytics.io --url "https://api.loganalytics.io/v1/workspaces/$ws/query" \
      --body "$(python3 -I -c 'import json,sys; print(json.dumps({"query": sys.argv[1], "timespan": "PT6H"}))' "$q")" --query "tables[0].rows[*][1]" -o tsv 2>/dev/null || true)"
    [[ -n "$out" ]] && { echo "$out" | cut -c1-200; return 0; }; sleep 15
  done
  echo "(no log lines yet; Log Analytics can lag several minutes: $0 job-log $1 $2)"
}
run_job() { # $1 = job name; waits, then prints only the lines the job marks as results
  local ex st; ex="$(az containerapp job start -g "$RG" -n "$1" --query name -o tsv)"; echo "started $1 (execution $ex)"
  for _ in $(seq 1 90); do st="$(az containerapp job execution show -g "$RG" -n "$1" --job-execution-name "$ex" --query properties.status -o tsv 2>/dev/null || true)"; [[ "$st" == Succeeded || "$st" == Failed ]] && break; sleep 10; done
  echo "$1: ${st:-unknown}"; job_log "$1" "$ex"; [[ "$st" == Succeeded ]]
}

case "$MODE" in
  what-if)
    # Preview of EXACTLY what `web <tag>` would deploy (no password rotation), including the carried-forward URL/domain parameters.
    need_tag; images preview; load_secrets; load_web_params
    echo "web parameters: $WEB_PARAMS" >&2
    az deployment group what-if -g "$RG" -n mawica-staging-app --template-file "$HERE/app.json" \
      --parameters webImage="$WEB" migrateImage="$MIG" rolesImage="$PGI" rolesSqlB64="$(roles_b64)" pgRootCasB64="$(cas_b64)" deployWebApp=true deployJobs=true \
        existingSecrets="$SECRETS_JSON" --parameters "@"<(web_params_file) \
      --no-pretty-print -o json | python3 -I "$HERE/whatif-summary.py" ;;
  identities)  # bootstrap: the role-job and migration-job identities, their ACR pulls, and secret-scoped grants for secrets that exist
    deploy false false no ;;
  roles)
    need_tag
    # Run ONCE: it generates new database passwords. A second run would rotate them and break a running web app until it restarts.
    if [[ "${ROTATE:-}" != yes ]]; then
      rc=0; kv_guard_absent pg-app-password pg-migrate-password database-app-url database-migrate-url || rc=$?
      case "$rc" in
        0) ;;
        4) echo "STOP: database role secrets already exist; re-running would rotate them (ROTATE=yes only as a deliberate, approved rotation). To re-apply grants use: $0 migrate" >&2; exit 1 ;;
        *) echo "STOP: could not verify the Key Vault secret inventory; nothing was changed" >&2; exit 1 ;;
      esac
    fi
    mirror_postgres; images
    deploy false false yes >/dev/null && echo "passwords, connection URLs and their grants written (values never shown)"   # 1) no jobs yet
    deploy_jobs                   # 2) the jobs, with their own identities, once the new grants are effective (passwords unchanged)
    run_job caj-mawica-stg-dbroles ;;
  roles-resume)
    # After a failed first attempt: NO new passwords. Re-creates the jobs and re-runs the role job, which sets the PostgreSQL passwords
    # from Key Vault again, so Key Vault stays the single source of truth. If step 1 itself failed part-way, use ROTATE=yes roles instead.
    need_tag
    rc=0; kv_require pg-app-password pg-migrate-password database-app-url database-migrate-url || rc=$?
    case "$rc" in 0) ;; 5) echo "STOP: role secrets are incomplete; this needs an approved ROTATE=yes $0 roles $TAG" >&2; exit 1 ;;
      *) echo "STOP: could not verify the Key Vault secret inventory; nothing was changed" >&2; exit 1 ;; esac
    mirror_postgres; images; deploy_jobs; run_job caj-mawica-stg-dbroles ;;
  email-secrets)
    # One-time (or deliberate rotation with ROTATE_EMAIL=yes): store the Resend API key and the recipient allowlist in Key Vault.
    # Run by the OWNER in their own terminal: values are typed at hidden prompts, piped to ARM as secureString parameters (never on a
    # command line, in files, history, output or deployment history). The owner has no Key Vault data access; ARM writes them.
    load_secrets
    for n in resend-api-key email-recipient-allowlist; do
      if has_secret "$n" && [[ "${ROTATE_EMAIL:-}" != yes ]]; then echo "STOP: $n already exists (ROTATE_EMAIL=yes to replace it deliberately)" >&2; exit 1; fi
    done
    [[ -t 0 ]] || { echo "STOP: run this interactively in your own terminal" >&2; exit 1; }
    read -r -s -p "Resend API key (hidden): " k; echo
    read -r -s -p "Allowed recipient addresses, comma-separated (hidden): " a; echo
    # Values go through stdin from printf (a shell builtin: never in the process list), not argv.
    printf '%s\n%s\n' "$k" "$a" | python3 -I -c 'import re,sys
k,a=sys.stdin.read().split("\n")[:2]
ok=re.fullmatch(r"re_[A-Za-z0-9_-]{16,}",k) and any(x.strip() for x in a.split(",")) and all(re.fullmatch(r"[^\s@<>,;\"]+@[^\s@<>,;\"]+\.[^\s@<>,;\"]+",x.strip().lower()) for x in a.split(",") if x.strip())
sys.exit(0 if ok else 1)' || { unset k a; echo "STOP: key or allowlist malformed; nothing was stored" >&2; exit 1; }
    az deployment group create -g "$RG" -n mawica-staging-email-secrets --template-file "$HERE/email-secrets.json" \
      --parameters "@"<(printf '%s\n%s\n' "$k" "$a" | python3 -I -c 'import json,sys
k,a=sys.stdin.read().split("\n")[:2]
print(json.dumps({"parameters": {"resendApiKey": {"value": k}, "recipientAllowlist": {"value": ",".join(x.strip().lower() for x in a.split(",") if x.strip())}}}))') \
      --query properties.provisioningState -o tsv
    unset k a
    echo "stored; now grant them to the web identity: $0 identities" ;;
  stripe-secrets)
    # Staging readiness I-2. OWNER ONLY, in their own terminal; refuses to overwrite unless ROTATE_STRIPE=yes. The key must be the
    # restricted SANDBOX key of the authoritative sandbox (Key S); the app refuses anything else anyway (staging-sandbox.ts).
    load_secrets
    for n in stripe-secret-key stripe-webhook-secret staging-purchase-allowlist; do
      if has_secret "$n" && [[ "${ROTATE_STRIPE:-}" != yes ]]; then echo "STOP: $n already exists (ROTATE_STRIPE=yes to replace it deliberately)" >&2; exit 1; fi
    done
    [[ -t 0 ]] || { echo "STOP: run this interactively in your own terminal" >&2; exit 1; }
    read -r -s -p "Stripe restricted sandbox key, Key S (hidden): " k; echo
    read -r -s -p "Stripe webhook signing secret for the staging endpoint (hidden): " w; echo
    read -r -s -p "Purchase test-user addresses, comma-separated (hidden): " a; echo
    printf '%s\n%s\n%s\n' "$k" "$w" "$a" | python3 -I -c 'import re,sys
k,w,a=sys.stdin.read().split("\n")[:3]
mails=[x.strip().lower() for x in a.split(",") if x.strip()]
ok=re.fullmatch(r"rk_test_51UenarLaifZsdpf9[A-Za-z0-9]{8,255}",k) and re.fullmatch(r"whsec_[A-Za-z0-9+/=_-]{16,255}",w) and mails and all(re.fullmatch(r"[^\s@,]{1,64}@[^\s@,]{1,190}\.[a-z]{2,24}",x) for x in mails)
sys.exit(0 if ok else 1)' || { unset k w a; echo "STOP: key (restricted sandbox key of the authoritative sandbox), webhook secret or addresses malformed; nothing was stored" >&2; exit 1; }
    az deployment group create -g "$RG" -n mawica-staging-stripe-secrets --template-file "$HERE/stripe-secrets.json" \
      --parameters "@"<(printf '%s\n%s\n%s\n' "$k" "$w" "$a" | python3 -I -c 'import json,sys
k,w,a=sys.stdin.read().split("\n")[:3]
print(json.dumps({"parameters": {"stripeSecretKey": {"value": k}, "stripeWebhookSecret": {"value": w}, "purchaseAllowlist": {"value": ",".join(x.strip().lower() for x in a.split(",") if x.strip())}}}))') \
      --query properties.provisioningState -o tsv
    unset k w a
    echo "stored; grant them with: $0 identities (then STRIPE_SANDBOX=yes $0 web <tag>)" ;;
  purchase-allowlist)
    # Replaces ONLY staging-purchase-allowlist (the addresses allowed to buy in the staging sandbox window). Same validation as the app
    # (staging-sandbox.ts EMAIL_RE after trim + lowercase). Addresses are personal data: hidden prompt, never printed, never on a command line.
    load_secrets
    has_secret staging-purchase-allowlist || { echo "STOP: staging-purchase-allowlist does not exist yet: run $0 stripe-secrets first" >&2; exit 1; }
    [[ -t 0 ]] || { echo "STOP: run this interactively in your own terminal" >&2; exit 1; }
    read -r -s -p "Purchase test-user addresses, comma-separated (hidden): " a; echo
    n="$(printf '%s' "$a" | python3 -I -c 'import re,sys
mails=[x.strip().lower() for x in sys.stdin.read().split(",") if x.strip()]
ok=mails and len(mails)<=20 and all(re.fullmatch(r"[^\s@,]{1,64}@[^\s@,]{1,190}\.[a-z]{2,24}",x) for x in mails)
print(len(set(mails)) if ok else 0)')" || n=0
    [[ "$n" -gt 0 ]] || { unset a; echo "STOP: addresses malformed (comma-separated email addresses, at most 20); nothing was stored" >&2; exit 1; }
    az deployment group create -g "$RG" -n mawica-staging-purchase-allowlist --template-file "$HERE/purchase-allowlist.json" \
      --parameters "@"<(printf '%s' "$a" | python3 -I -c 'import json,sys
print(json.dumps({"parameters": {"purchaseAllowlist": {"value": ",".join(dict.fromkeys(x.strip().lower() for x in sys.stdin.read().split(",") if x.strip()))}}}))') \
      --query properties.provisioningState -o tsv
    unset a
    # Container Apps caches Key Vault secret values at the app level: a revision restart alone kept serving the OLD list (3 Dec 2026).
    # Re-apply the same versionless reference (forces a fresh read), then roll a new revision (same image, env, ingress and IP rules).
    sid="$(az containerapp secret show -g "$RG" -n ca-mawica-stg --secret-name staging-purchase-allowlist --query identity -o tsv)"
    kvu="$(az containerapp secret show -g "$RG" -n ca-mawica-stg --secret-name staging-purchase-allowlist --query keyVaultUrl -o tsv)"
    [[ -n "$sid" && "$kvu" == https://kv-mawica-stg-*.vault.azure.net/secrets/staging-purchase-allowlist ]] || { echo "STOP: unexpected secret reference on ca-mawica-stg" >&2; exit 1; }
    az containerapp secret set -g "$RG" -n ca-mawica-stg --secrets "staging-purchase-allowlist=keyvaultref:$kvu,identityref:$sid" -o none 2>/dev/null
    rev="al$(date -u +%m%d%H%M)"
    az containerapp update -g "$RG" -n ca-mawica-stg --revision-suffix "$rev" -o none
    echo "stored $n address(es); new revision ca-mawica-stg--$rev (check: diagnostic shows the new entry count)" ;;
  jobs-what-if)
    need_tag; jobs_preconditions; jobs_params_file "$(digest_ref mawica/jobs "$TAG")"
    az deployment group what-if -g "$RG" -n mawica-staging-jobs --template-file "$HERE/jobs.json" --parameters "@"<(printf '%s' "$JOBS_PARAMS") \
      --no-pretty-print -o json | python3 -I "$HERE/whatif-summary.py" ;;
  jobs)
    need_tag; jobs_preconditions; jobs_params_file "$(digest_ref mawica/jobs "$TAG")"
    az deployment group create -g "$RG" -n mawica-staging-jobs --template-file "$HERE/jobs.json" --parameters "@"<(printf '%s' "$JOBS_PARAMS") \
      --query "properties.{state:provisioningState, outputs:outputs}" -o json
    unset JOBS_PARAMS ;;
  job-log) job_log "$TAG" "${3:?usage: $0 job-log <job> <execution>}" ;;
  pepper)
    # DISABLED: welcome-pepper exists (created with the infrastructure on 2026-11-18) and must NEVER be rotated: rotating it unlinks
    # welcome-credit tombstones. There is deliberately no command here that writes it. Grant access with: $0 identities
    rc=0; kv_require welcome-pepper || rc=$?
    case "$rc" in
      0) echo "STOP: welcome-pepper already exists; creation is disabled and it must never be rotated. To grant it: $0 identities" >&2 ;;
      5) echo "STOP: welcome-pepper is missing. Creating it is a deliberate, reviewed one-time action; this script no longer does it." >&2 ;;
      *) echo "STOP: could not verify the Key Vault secret inventory; nothing was changed" >&2 ;;
    esac
    exit 1 ;;
  migrate) run_job caj-mawica-stg-migrate && run_job caj-mawica-stg-dbroles ;;   # re-apply grants (revokes app writes on _prisma_migrations)
  web)
    need_tag; images; deploy true true no
    url="$(az containerapp show -g "$RG" -n ca-mawica-stg --query properties.configuration.ingress.fqdn -o tsv)"
    for _ in $(seq 1 30); do code="$(curl -s -o /dev/null -w '%{http_code}' "https://$url/api/health" || true)"; [[ "$code" == 200 ]] && break; sleep 10; done
    echo "health: $code"; echo "home: $(curl -s -o /dev/null -w '%{http_code}' "https://$url/")"; echo "unknown card: $(curl -s -o /dev/null -w '%{http_code}' "https://$url/c/doesnotexist1")"
    echo "url: https://$url" ;;
  status)
    az containerapp job list -g "$RG" --query "[].{job:name, image:properties.template.containers[0].image}" -o table
    az containerapp list -g "$RG" --query "[].{app:name, image:properties.template.containers[0].image, revision:properties.latestRevisionName, url:properties.configuration.ingress.fqdn}" -o table ;;
  *) echo "usage: $0 what-if|identities|roles|roles-resume|migrate|web|status|pepper|email-secrets|stripe-secrets|purchase-allowlist|jobs-what-if|jobs|job-log [tag]" >&2; exit 2 ;;
esac
