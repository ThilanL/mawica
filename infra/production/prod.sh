#!/usr/bin/env bash
# Mawica PRODUCTION (free-only soft launch). Every mode that changes Azure is run by the OWNER, after explicit approval, in their own terminal.
# Nothing here touches staging, DNS or Stripe. Production secrets are NEW (generated here or typed at hidden prompts), never copied from staging.
#
#   PROD_SUBSCRIPTION=<id> infra/production/prod.sh preflight             read-only: subscription is pay-as-you-go (not the Free Trial, not
#                                                                          staging's), region SKUs, what exists already
#   PROD_SUBSCRIPTION=<id> infra/production/prod.sh what-if               preview of the foundation (main.json; placeholder secrets; no changes)
#   PROD_SUBSCRIPTION=<id> infra/production/prod.sh create                CHARGEABLE: resource group + foundation (refuses once PostgreSQL exists)
#   PROD_SUBSCRIPTION=<id> infra/production/prod.sh email-secret          OWNER: Resend production API key (hidden prompt) -> Key Vault
#   PROD_SUBSCRIPTION=<id> infra/production/prod.sh app-what-if <tag>     ARM validation + preview of the workload (app.json) for images <tag>
#   PROD_SUBSCRIPTION=<id> infra/production/prod.sh roles <tag>           ONCE: new database role passwords -> Key Vault; jobs; run the role job
#   PROD_SUBSCRIPTION=<id> infra/production/prod.sh roles-resume <tag>    after a failed `roles` whose passwords ARE in Key Vault: jobs + role job,
#                                                                          NO new passwords (idempotent; Key Vault stays the source of truth)
#   PROD_SUBSCRIPTION=<id> infra/production/prod.sh migrate <tag>         run `prisma migrate deploy` (migration job inside the VNet), then the
#                                                                          role job (re-applies grants; read-only schema inventory in its log)
#   PROD_SUBSCRIPTION=<id> infra/production/prod.sh web <tag>             create/update the web app (owner-only ingress until BETA=yes or PUBLIC=yes)
#   BETA_ALLOWLIST_FILE=<path> infra/production/prod.sh beta-allowlist   store the approved tester emails in Key Vault (values are not printed)
#   PROD_SUBSCRIPTION=<id> infra/production/prod.sh turnstile-secret      OWNER: Cloudflare Turnstile SECRET key (hidden prompt) -> Key Vault
#     web/app-what-if also take TURNSTILE_SITE_KEY=<public site key>|none and REGISTRATION=invite|public (both carried forward from the
#     live app when unset; TURNSTILE_SITE_KEY=none removes the key, and with it both Turnstile variables). REGISTRATION=public needs the
#     Turnstile secret + site key and is allowed only with PUBLIC=yes, unless Turnstile is deferred: TURNSTILE=off sets
#     TURNSTILE_ENABLED=0 (no widget, no siteverify; owner decision 10 Dec 2026, docs/launch/turnstile-deferral.md) and TURNSTILE=on sets
#     it back to 1. Carried forward from the live app when unset (default on).
#     EMAIL=off is the emergency stop for ALL outbound email, sign-in codes included (MAWICA_DISABLE_EXTERNAL_EMAIL=1: no code is sent,
#     every code request answers 503); EMAIL=on restores it. Carried forward from the live app when unset (default on). Takes effect when
#     the new revision is promoted (docs/launch/turnstile-deferral.md, "Emergency stop").
#   P3 live billing secrets (PREPARED; owner only, after the P3 approval; docs/launch/commercial/RC-INFRA-COMMANDS.md):
#   PROD_SUBSCRIPTION=<id> infra/production/prod.sh stripe-secret          OWNER: live restricted key rk_live_... (hidden prompt) -> Key Vault
#   PROD_SUBSCRIPTION=<id> infra/production/prod.sh stripe-webhook-secret  OWNER: live webhook signing secret whsec_... (hidden prompt)
#   PURCHASE_ALLOWLIST_FILE=<path> infra/production/prod.sh purchase-allowlist   controlled live acceptance addresses (not printed)
#     web/app-what-if also take STRIPE_LIVE_ACCOUNT=acct_...|none, STRIPE_LIVE_PRICE_IDS=premium_card=price_...[,plus_month=...,plus_year=...]|none,
#     STRIPE_PORTAL_CONFIGURATION_ID=bpc_...|none (Plus only) and PURCHASES=open|closed (MAWICA_NEW_PURCHASES; default closed). All are
#     carried forward from the live app; never given = the free-only app exactly as before. PURCHASES=open needs live billing and either
#     the purchase-allowlist secret (allowlisted buyers only) or PURCHASE_AUDIENCE=everyone (public activation).
#   APPROVED=yes ... prod.sh retire <revision>       after a verified promote: the previous web revision inactive (0 replicas; connection
#                                                     budget, P2D §1.3). Refuses the revision that serves traffic.
#   APPROVED=yes ... prod.sh reactivate <revision>   rollback step 1: reactivate a retired revision and wait until Healthy (then promote it
#                                                     and retire the faulty one). docs/launch/commercial/RC-INFRA-COMMANDS.md §7
#   PROD_SUBSCRIPTION=<id> infra/production/prod.sh status                app revision, URL, ingress rule count, custom domain
#   PROD_SUBSCRIPTION=<id> infra/production/prod.sh ops-what-if <tag>     B12 operator path: ARM validation + preview with deployAdminJob=true
#                                                                          (operator identity, caj-mawica-prd-ops, deletion-registry storage);
#                                                                          the web app is NOT part of it (deployWebApp=false)
#   PROD_SUBSCRIPTION=<id> infra/production/prod.sh ops-deploy <tag>      CHARGEABLE (cents): deploys that operator path (APPROVED=yes required)
#   PROD_SUBSCRIPTION=<id> infra/production/prod.sh ops [<tag>] -- <args> starts ONE execution of the operator CLI (scripts/ops.mts) with
#                                                                          <args> (--env production and --operator added here), waits for it and
#                                                                          prints its log from Log Analytics. <tag>: run that jobs image instead
#                                                                          of the deployed one. --email-prompt asks for an address at a hidden
#                                                                          prompt and sends only its sha256 (a raw --email is refused).
#                                                                          OPERATOR=<handle> names the operator in the audit log (default: owner).
#                                                                          RESTORE_LOCK=1 runs it with MAWICA_RESTORE_LOCK=1; with
#                                                                          RESTORE_DB_SECRET=database-restore-url against a restored server
#                                                                          (restore procedure: docs/launch/operator-runbook.md)
#   Runbook: docs/launch/operator-runbook.md
#   P2D billing operations (PREPARED; run only after P2B is merged and P3 put the live key in Key Vault; infra/production/BILLING-WHAT-IF.md):
#   PROD_SUBSCRIPTION=<id> infra/production/prod.sh billing-what-if <tag>  ARM validation + preview of billing.json (jobs, billing operator
#                                                                          job, identity, alerts); read-only
#   PROD_SUBSCRIPTION=<id> infra/production/prod.sh billing-deploy <tag>   CHARGEABLE: deploys billing.json (APPROVED=yes required;
#                                                                          SCHEDULES=yes turns the job schedules on; OPERATOR_REGISTRY=<json>)
#                                                                          Both need the live account: STRIPE_LIVE_ACCOUNT=acct_..., or the
#                                                                          web app's live billing account (carried; must be equal if both)
#   PROD_SUBSCRIPTION=<id> infra/production/prod.sh billing [<tag>] -- <args>  ONE execution of the operator CLI on caj-mawica-prd-billing-ops
#                                                                          with your own Entra access token (az login with MFA first), which
#                                                                          the CLI verifies: e.g. -- billing refund list
#
# Settings for app-what-if / web (environment variables; carried forward from the live app when unset):
#   SITE_URL=https://www.mawica.com (only once the domain is bound)   EMAIL_FROM_AUTH=<sender@mail.mawica.com>   EMAIL_DELIVERY=0|1
#   RESTORE_LOCK=0|1 (OL-30: carried forward from the live app; 1 = no sessions, dispatch or public card content; restore procedure)
#   SHARE_PREVIEWS=0|1 (personalised sharing previews, MAWICA_SHARE_PREVIEWS; ON in production since 25 December 2026. Carried forward from the
#     revision that serves visitors. Turning it off, by `web` or by promoting a revision without it, needs SHARE_PREVIEWS_OFF_APPROVED=yes)
#   HOLOWISH_PILOT=on|off|absent HOLOWISH_PILOT_UNTIL=<YYYY-MM-DD> HOLOWISH_PILOT_SHARING=on|off (HoloWish private pilot, one account;
#     HOLOWISH_CAMERA_VIEW=on|off (HW9, iPhone camera view; first "on" needs HOLOWISH_CAMERA_APPROVED=yes)
#     carried forward from the live app; docs/holowish/HW8-C-PRODUCTION-PILOT.md). Emergency stop: prod.sh holowish-kill
#   MODERATION_NOTIFY_EMAIL=<address> (OL-06 new-report notice, e.g. hello@mawica.com; not a secret; =none turns it off)
#   OWNER_CIDR=<a.b.c.d/32> (pre-launch access; never committed)   BETA=yes (closed beta: worldwide site, not the official launch; needs the allowlist secret)
#   PUBLIC=yes is the official launch run (and every web run after it): removes all IP rules (as BETA), needs ALERTS=yes, sets the release
#   setting to public (MAWICA_RELEASE: indexable marketing pages, sitemap, no Beta label; src/modules/release) and is the only mode that
#   accepts REGISTRATION=public. Any run without PUBLIC=yes deploys the beta release (rollback). LAUNCH=yes is retired (use PUBLIC=yes).
#   BETA, PUBLIC and CERT_VALIDATION are mutually exclusive.   ALERTS=yes (prompt for
#   the alert address and create the health/error alerts)   CUSTOM_DOMAIN / CUSTOM_DOMAIN_CERT_ID (bind www after `az containerapp hostname`).
#   CERT_VALIDATION=yes (with OWNER_CIDR; never with BETA or PUBLIC): TEMPORARY extra Allow rules for DigiCert's published domain-validation
#   ranges (cert-validation-cidrs.json) so the www managed certificate can be issued while the site stays private; the next run
#   without it removes them. The list must have been re-checked against DigiCert's page within 30 days (CERT_VALIDATION_TODAY: tests only).
set -euo pipefail

STAGING_SUBSCRIPTION="d5b6244c-44ac-49fb-9e93-a628acfea802"
TENANT="82fd894e-62c7-4fc9-9773-4dc2ae8b2ee8"
RG="rg-mawica-prod-aue"; LOCATION="australiaeast"; APP="ca-mawica-prd"; ENVN="cae-mawica-prd"
# PG2B (N-2): the one Stripe account id rule, equal to the app (src/modules/billing/account-id.ts STRIPE_ACCOUNT_ID_RE) and to the ARM
# length bounds of stripeLiveAccount in app.json and billing.json; tests/pg2b-billing-config-guards.test.ts keeps them equal.
ACCT_RE='^acct_[A-Za-z0-9]{16,32}$'
HERE="$(cd "$(dirname "$0")" && pwd)"; STG="$HERE/../staging"
export AZURE_CONFIG_DIR="${AZURE_CONFIG_DIR:-$HOME/.azure-mawica}" AZURE_CORE_ONLY_SHOW_ERRORS=true
MODE="${1:-status}"; TAG="${2:-}"

# ---------------------------------------------------------------- guards (every mode)
[[ -n "${PROD_SUBSCRIPTION:-}" ]] || { echo "STOP: set PROD_SUBSCRIPTION to the production (pay-as-you-go) subscription id" >&2; exit 1; }
[[ "$PROD_SUBSCRIPTION" != "$STAGING_SUBSCRIPTION" ]] || { echo "STOP: that is the staging Free Trial subscription; production needs its own pay-as-you-go subscription" >&2; exit 1; }
# `az account set` changes the CLI default for every later command (staging's app.sh relies on it): restore it however this script exits.
PREV_SUBSCRIPTION="$(az account show --query id -o tsv 2>/dev/null || true)"
trap '[[ -n "$PREV_SUBSCRIPTION" ]] && az account set --subscription "$PREV_SUBSCRIPTION" >/dev/null 2>&1' EXIT
az account set --subscription "$PROD_SUBSCRIPTION" >/dev/null
read -r sub ten < <(az account show --query "[id, tenantId]" -o tsv | paste -sd' ' -)
[[ "$sub" == "$PROD_SUBSCRIPTION" && "$ten" == "$TENANT" ]] || { echo "STOP: not the Mawica tenant / production subscription" >&2; exit 1; }
quota="$(az rest --method get --url "https://management.azure.com/subscriptions/$sub?api-version=2022-12-01" --query subscriptionPolicies.quotaId -o tsv)"
case "$quota" in FreeTrial*|*Trial*) echo "STOP: subscription offer is $quota; a trial is disabled when its credit ends (not for production)" >&2; exit 1 ;; esac

need_tag() { [[ -n "$TAG" ]] || { echo "usage: $0 $MODE <image tag>" >&2; exit 2; }; }
rg_exists() { [[ "$(az group exists -n "$RG")" == true ]]; }
pg_exists() { rg_exists && [[ -n "$(az postgres flexible-server list -g "$RG" --query '[].name' -o tsv 2>/dev/null || true)" ]]; }
acr() { az acr list -g "$RG" --query "[0].name" -o tsv; }
kv() { az keyvault list -g "$RG" --query "[0].name" -o tsv; }
digest_ref() { local a d; a="$(acr)"; d="$(az acr repository show -n "$a" --image "$1:$2" --query digest -o tsv)"
  [[ "$d" == sha256:* ]] || { echo "STOP: $1:$2 not found in $a" >&2; exit 1; }; echo "$a.azurecr.io/$1@$d"; }
ask_email() { # personal data: prompted, never on a command line, in files or in history
  [[ -t 0 ]] || { echo "STOP: run interactively (an alert address is asked for)" >&2; exit 1; }
  read -r -p "$1: " ALERT_EMAIL
  [[ "$ALERT_EMAIL" =~ ^[^[:space:]@\<\>,\;]+@[^[:space:]@\<\>,\;]+\.[A-Za-z]{2,}$ ]] || { echo "STOP: not an email address" >&2; exit 1; }
}
foundation_params() { # NEW secrets, generated here, piped to ARM (never on disk or argv); placeholder values for what-if only
  local pw ba pe rl
  if [[ "${1:-}" == placeholder ]]; then pw="Mw0000000000000000000000000000000Zq9"; ba="$(printf '0%.0s' {1..64})"; pe="$ba"; rl="$(printf '0%.0s' {1..48})"
  else pw="Mw$(openssl rand -hex 16)Zq9"; ba="$(openssl rand -hex 32)"; pe="$(openssl rand -hex 32)"; rl="$(openssl rand -hex 24)"; fi
  printf '%s\n%s\n%s\n%s\n%s\n' "$pw" "$ba" "$pe" "$rl" "$ALERT_EMAIL" | python3 -I -c 'import json,sys
pw,ba,pe,rl,mail=sys.stdin.read().split("\n")[:5]
print(json.dumps({"parameters":{"pgAdminPassword":{"value":pw},"betterAuthSecret":{"value":ba},"welcomePepper":{"value":pe},"rateLimitSalt":{"value":rl},"alertEmail":{"value":mail}}}))'
}
# Secret NAMES through the management API (complete, paged, fail-closed: staging's kv_secrets.py). The owner has no Key Vault data-plane
# role (RBAC vault), so the data-plane secret listing is forbidden; values are never read either way.
secrets_json() { local v; v="$(kv)"; [[ -n "$v" ]] || { echo "STOP: no Key Vault in $RG" >&2; exit 1; }
  python3 -I "$STG/kv_secrets.py" list "https://management.azure.com/subscriptions/$PROD_SUBSCRIPTION/resourceGroups/$RG/providers/Microsoft.KeyVault/vaults/$v/secrets?api-version=2023-07-01" \
    || { echo "STOP: cannot list Key Vault secret names" >&2; exit 1; }; }
holowish_until() { # the pilot's last day: a real date, today or later, at most 90 days ahead (as src/modules/holowish/pilot-config.ts)
  python3 -I -c 'import datetime as d,sys
try: n=(d.date.fromisoformat(sys.argv[1])-d.datetime.now(d.timezone.utc).date()).days
except ValueError: n=-1
sys.exit(0 if len(sys.argv[1])==10 and 0<=n<=90 else 1)' "$1" || { echo "STOP: HOLOWISH_PILOT_UNTIL must be a date YYYY-MM-DD from today to 90 days ahead" >&2; exit 1; }
}
# The revision serving visitors. NOT the newest one: with pinned traffic an unpromoted revision may be newer, with other settings.
serving_revision() { az containerapp show -g "$RG" -n "$APP" --query "(properties.configuration.ingress.traffic[?weight==\`100\`] | [0].revisionName) || properties.latestReadyRevisionName" -o tsv 2>/dev/null | tr -d '\r'; }
# 1 or 0: whether personalised sharing previews are on in ONE revision. Fails when the revision cannot be read, so that is never taken for "off".
previews_in() { local j
  [[ "$1" =~ ^${APP}--[a-z0-9-]{1,40}$ ]] || return 1
  j="$(az containerapp revision show -g "$RG" -n "$APP" --revision "$1" --query "properties.template.containers[0].env[].{name: name, value: value}" -o json 2>/dev/null)" || return 1
  printf '%s' "$j" | python3 -I -c 'import json,sys
e=json.load(sys.stdin)
if not isinstance(e,list) or not e: sys.exit(1)
print("1" if any(x["name"]=="MAWICA_SHARE_PREVIEWS" and x.get("value")=="1" for x in e) else "0")' 2>/dev/null; }
app_params() { # Sets APP_ARGS, $from, $beta_ready and $rel. Carries the live custom domain, sender and ingress forward unless explicitly changed. Never includes passwords (see deploy_jobs).
  local live dom cert web mig pgi secrets ready tsk ts_ready tsw eoff apps rlock notify   # cidrs, rel and reg stay global: deploy_web checks and reports them
  from=""
  web="$(digest_ref mawica/web "$TAG")"; mig="$(digest_ref mawica/migrate "$TAG")"
  pgi="$(digest_ref mirror/postgres 17)"
  live="$(az containerapp show -g "$RG" -n "$APP" --query "{d: properties.configuration.ingress.customDomains[0].name, c: properties.configuration.ingress.customDomains[0].certificateId, r: properties.configuration.ingress.ipSecurityRestrictions, s: properties.template.containers[0].env[?name=='BETTER_AUTH_URL'].value | [0], f: properties.template.containers[0].env[?name=='EMAIL_FROM_AUTH'].value | [0], t: properties.template.containers[0].env[?name=='TURNSTILE_SITE_KEY'].value | [0], m: properties.template.containers[0].env[?name=='MAWICA_REGISTRATION_MODE'].value | [0], rel: properties.template.containers[0].env[?name=='MAWICA_RELEASE'].value | [0], n: properties.template.containers[0].env[?name=='MODERATION_NOTIFY_EMAIL'].value | [0], l: properties.template.containers[0].env[?name=='MAWICA_RESTORE_LOCK'].value | [0], sp: properties.template.containers[0].env[?name=='MAWICA_SHARE_PREVIEWS'].value | [0], hwp: properties.template.containers[0].env[?name=='MAWICA_HOLOWISH_PILOT'].value | [0], hwu: properties.template.containers[0].env[?name=='MAWICA_HOLOWISH_PILOT_UNTIL'].value | [0], hws: properties.template.containers[0].env[?name=='MAWICA_HOLOWISH_PILOT_SHARING'].value | [0], hwc: properties.template.containers[0].env[?name=='MAWICA_HOLOWISH_CAMERA_VIEW'].value | [0], te: properties.template.containers[0].env[?name=='TURNSTILE_ENABLED'].value | [0], x: properties.template.containers[0].env[?name=='MAWICA_DISABLE_EXTERNAL_EMAIL'].value | [0], sa: properties.template.containers[0].env[?name=='MAWICA_STRIPE_LIVE_ACCOUNT'].value | [0], lpi: properties.template.containers[0].env[?name=='MAWICA_STRIPE_LIVE_PRICE_IDS'].value | [0], spc: properties.template.containers[0].env[?name=='STRIPE_PORTAL_CONFIGURATION_ID'].value | [0], np: properties.template.containers[0].env[?name=='MAWICA_NEW_PURCHASES'].value | [0]}" -o json 2>/dev/null || echo '{}')"
  # OL-30 restore lock (MAWICA_RESTORE_LOCK=1: no sessions, no dispatch, no public card content). Carried forward from the live app unless
  # RESTORE_LOCK=0|1 is set, so no later run can clear it by omission; an unreadable live app needs an explicit value.
  if [[ -z "${RESTORE_LOCK:-}" && "$live" == '{}' ]]; then   # no live settings: fine before the first web deployment, never otherwise
    apps="$(az containerapp list -g "$RG" --query "[].name" -o tsv)" || { echo "STOP: could not list the container apps; set RESTORE_LOCK=0 or RESTORE_LOCK=1 explicitly" >&2; exit 1; }
    ! grep -qx "$APP" <<<"$(tr -d '\r' <<<"$apps")" || { echo "STOP: could not read the live app; set RESTORE_LOCK=0 or RESTORE_LOCK=1 explicitly" >&2; exit 1; }
  fi
  rlock="${RESTORE_LOCK:-$(printf '%s' "$live" | python3 -I -c 'import json,sys; print(json.load(sys.stdin).get("l") or "0")')}"
  [[ "$rlock" == 0 || "$rlock" == 1 ]] || { echo "STOP: RESTORE_LOCK must be 0 or 1" >&2; exit 1; }
  [[ "$rlock" == 0 ]] || echo "restore lock ON: sessions, dispatch and public card content stay off (clear it only as the restore procedure says: RESTORE_LOCK=0)"
  # Personalised sharing previews: carried forward from the revision serving visitors unless SHARE_PREVIEWS=0|1 is set. An unreadable
  # setting stops the run (it used to mean off), and switching off what visitors have needs its own approval.
  local srev slive=0
  srev="$(serving_revision || true)"
  if [[ -n "$srev" ]]; then slive="$(previews_in "$srev")" || slive=unknown
  elif [[ "$live" != '{}' ]] || az containerapp list -g "$RG" --query "[].name" -o tsv | tr -d '\r' | grep -qx "$APP"; then slive=unknown; fi
  [[ "$slive" != unknown || -n "${SHARE_PREVIEWS:-}" ]] || { echo "STOP: could not read whether sharing previews are on for visitors; set SHARE_PREVIEWS=1 (or 0) explicitly" >&2; exit 1; }
  share="${SHARE_PREVIEWS:-$slive}"
  [[ "$share" == 0 || "$share" == 1 ]] || { echo "STOP: SHARE_PREVIEWS must be 0 or 1" >&2; exit 1; }
  [[ "$share" == 1 || "$slive" == 0 || "${SHARE_PREVIEWS_OFF_APPROVED:-}" == yes ]] || { echo "STOP: this would turn personalised sharing previews OFF for visitors; that needs the owner's approval (SHARE_PREVIEWS_OFF_APPROVED=yes)" >&2; exit 1; }
  echo "personalised sharing previews: $([[ "$share" == 1 ]] && echo on || echo off) (for visitors now: $slive)"
  # Runtime site URL (auth base URL, cookies, CSRF origins, share links, QR codes). Carried forward from the live app unless SITE_URL is
  # set, so a later `web` run can never silently move a launched site back to the Azure default host. The Azure default host is
  # represented by an empty value (app.json derives it). SEO URLs are fixed at build time from PROD_URL (src/lib/site.ts).
  site="${SITE_URL:-$(printf '%s' "$live" | python3 -I -c 'import json,sys; s=json.load(sys.stdin).get("s") or ""; print("" if s.endswith(".azurecontainerapps.io") else s)')}"
  [[ -z "$site" || "$site" == https://www.mawica.com ]] || { echo "STOP: SITE_URL must be empty (Azure default host) or https://www.mawica.com" >&2; exit 1; }
  # Sign-in code sender: carried forward from the live app unless EMAIL_FROM_AUTH is set; checked by `web` (resend needs a sender on the
  # verified Resend domain mail.mawica.com, or every sign-in email fails).
  from="${EMAIL_FROM_AUTH:-$(printf '%s' "$live" | python3 -I -c 'import json,sys; print(json.load(sys.stdin).get("f") or "")')}"
  # OL-06 new-report notice address: carried forward from the live app unless MODERATION_NOTIFY_EMAIL is set; "none" turns it off.
  # One plain address (configuration, not a secret). Sent through the same Resend sender as sign-in codes.
  notify="${MODERATION_NOTIFY_EMAIL:-$(printf '%s' "$live" | python3 -I -c 'import json,sys; print(json.load(sys.stdin).get("n") or "")')}"
  [[ "$notify" != none ]] || notify=""
  [[ -z "$notify" || "$notify" =~ ^[a-z0-9][a-z0-9._+-]*@[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$ ]] \
    || { echo "STOP: MODERATION_NOTIFY_EMAIL must be one plain lowercase address (e.g. hello@mawica.com), or none" >&2; exit 1; }
  dom="${CUSTOM_DOMAIN:-$(printf '%s' "$live" | python3 -I -c 'import json,sys; print(json.load(sys.stdin).get("d") or "")')}"
  cert="${CUSTOM_DOMAIN_CERT_ID:-$(printf '%s' "$live" | python3 -I -c 'import json,sys; print(json.load(sys.stdin).get("c") or "")')}"
  # Temporary certificate-validation mode (Option A, owner decision 7 December 2026): the Container Apps managed certificate is issued
  # only if DigiCert's validation servers can reach the app, so CERT_VALIDATION=yes adds their published ranges (cert-validation-cidrs.json)
  # as extra Allow rules NEXT TO the owner rule. It needs an explicit OWNER_CIDR, can never be combined with BETA=yes or PUBLIC=yes, and any
  # later run without CERT_VALIDATION=yes drops the certval-* rules again (back to owner-only). Every range is checked (public IPv4, narrow).
  # LAUNCH=yes (the old launch switch) emptied the rule list but, ARM being incremental, could leave the owner rule in place; PUBLIC=yes
  # replaces it (removes the rules after the new revision is ready, as BETA=yes does, and sets the public release).
  [[ "${LAUNCH:-}" != yes ]] || { echo "STOP: LAUNCH=yes is retired; the official launch is PUBLIC=yes ALERTS=yes (see docs/launch/MAWICA-OFFICIAL-LAUNCH-MASTER-PLAN.md)" >&2; exit 1; }
  [[ "${CERT_VALIDATION:-}" != yes || "${PUBLIC:-}" != yes ]] || { echo "STOP: CERT_VALIDATION=yes and PUBLIC=yes are exclusive (validation mode keeps the app private)" >&2; exit 1; }
  # Closed beta (not the official launch). BETA=yes opens the website worldwide. Registration still requires MAWICA_BETA_ALLOWLIST.
  [[ "${BETA:-}" != yes || "${PUBLIC:-}" != yes ]] || { echo "STOP: BETA=yes and PUBLIC=yes are exclusive. BETA is the closed beta, PUBLIC the official launch." >&2; exit 1; }
  [[ "${CERT_VALIDATION:-}" != yes || "${BETA:-}" != yes ]] || { echo "STOP: CERT_VALIDATION=yes and BETA=yes are exclusive" >&2; exit 1; }
  [[ "${CERT_VALIDATION:-}" != yes || -n "${OWNER_CIDR:-}" ]] || { echo "STOP: CERT_VALIDATION=yes needs OWNER_CIDR (the owner's current public address)" >&2; exit 1; }
  # The official launch: public ingress with the availability test and health/error alerts (they exist only with an alert address).
  [[ "${PUBLIC:-}" != yes || "${ALERTS:-}" == yes ]] || { echo "STOP: PUBLIC=yes needs ALERTS=yes (the public site must have its availability test and health/error alerts)" >&2; exit 1; }
  # The release setting (MAWICA_RELEASE) is never carried forward: public only in a PUBLIC=yes run, so any other run is a rollback to beta.
  rel=beta; [[ "${PUBLIC:-}" != yes ]] || rel=public
  if [[ "$rel" == beta && "$(printf '%s' "$live" | python3 -I -c 'import json,sys; print(json.load(sys.stdin).get("rel") or "")')" == public ]]; then
    echo "note: the live app is publicly released; this run returns it to the beta release (noindex, Beta label). Re-run with PUBLIC=yes ALERTS=yes to stay public."
  fi
  # The runtime URL may move to www only once www.mawica.com is bound with a certificate (sign-in, cookies and links would break otherwise).
  [[ "$site" != https://www.mawica.com || ( "$dom" == www.mawica.com && -n "$cert" ) ]] || { echo "STOP: SITE_URL=https://www.mawica.com needs www.mawica.com bound with its managed certificate first (az containerapp hostname bind)" >&2; exit 1; }
  if [[ "${PUBLIC:-}" == yes || "${BETA:-}" == yes ]]; then
    [[ "${BETA:-}" != yes ]] || echo "closed beta: the website will be reachable worldwide. This is not the official launch (PUBLIC stays unset)."
    [[ "${PUBLIC:-}" != yes ]] || echo "OFFICIAL LAUNCH (PUBLIC=yes): the website will be reachable worldwide and publicly released (indexable marketing pages, sitemap, no Beta label)."
    cidrs='[]'
  elif [[ -n "${OWNER_CIDR:-}" ]]; then
    [[ "$OWNER_CIDR" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}/(32|31|30|29|28)$ ]] || { echo "STOP: OWNER_CIDR must be a.b.c.d/32 (narrow)" >&2; exit 1; }
    # A real public address: valid octets, not private, loopback, link-local, reserved or 0.0.0.0 (e.g. an empty curl result).
    python3 -I -c 'import ipaddress,sys; n=ipaddress.ip_network(sys.argv[1], strict=False); sys.exit(0 if n.version == 4 and n.is_global and n.prefixlen >= 28 else 1)' "$OWNER_CIDR" 2>/dev/null \
      || { echo "STOP: OWNER_CIDR is not a public IPv4 address (got an empty or private address?)" >&2; exit 1; }
    if [[ "${CERT_VALIDATION:-}" == yes ]]; then
      cidrs="$(python3 -I "$HERE/cert_validation.py" "$HERE/cert-validation-cidrs.json" "$OWNER_CIDR" ${CERT_VALIDATION_TODAY:+"$CERT_VALIDATION_TODAY"})" || { echo "STOP: cert-validation-cidrs.json failed its checks" >&2; exit 1; }
    else
      cidrs="$(python3 -I -c 'import json,sys; print(json.dumps([{"name":"owner","cidr":sys.argv[1]}]))' "$OWNER_CIDR")"
    fi
  else
    [[ "${CERT_VALIDATION:-}" != yes ]] || { echo "STOP: CERT_VALIDATION=yes needs OWNER_CIDR" >&2; exit 1; }
    # Carry the live rules forward, except temporary certificate-validation rules (certval-*): a run without CERT_VALIDATION=yes
    # always ends validation mode.
    cidrs="$(printf '%s' "$live" | python3 -I -c 'import json,sys; r=json.load(sys.stdin).get("r") or []; print(json.dumps([{"name":x["name"],"cidr":x["ipAddressRange"]} for x in r if not x["name"].startswith("certval-")]))')"
    [[ "$(printf '%s' "$live" | python3 -I -c 'import json,sys; print(sum(1 for x in (json.load(sys.stdin).get("r") or []) if x["name"].startswith("certval-")))')" == 0 ]] \
      || echo "note: removing the temporary certificate-validation rules (certval-*); the app goes back to owner-only access"
    [[ "$cidrs" != '[]' ]] || { echo "STOP: no ingress restriction would apply (set OWNER_CIDR, BETA=yes for the closed beta, or PUBLIC=yes ALERTS=yes for the official launch)" >&2; exit 1; }
  fi
  secrets="$(secrets_json)"
  ready="$(printf '%s' "$secrets" | python3 -I -c 'import json,sys; print("true" if "beta-tester-allowlist" in json.load(sys.stdin) else "false")')"
  beta_ready="$ready"
  # Registration (WP-3/WP-4). Carried forward from the live app unless set, so an unrelated `web` run never opens or closes registration.
  # Public registration is an explicit REGISTRATION=public in the official launch run (PUBLIC=yes): it needs the Turnstile secret in Key
  # Vault and a site key (the app itself also refuses to send codes in public mode without Turnstile). Once registration is public, every
  # later run must be PUBLIC=yes too, or set REGISTRATION=invite (rollback).
  reg="${REGISTRATION:-$(printf '%s' "$live" | python3 -I -c 'import json,sys; print(json.load(sys.stdin).get("m") or "invite")')}"
  # TURNSTILE_SITE_KEY=none clears the key: an empty value would carry the live key forward. Without a key app.json wires neither
  # TURNSTILE_SITE_KEY nor TURNSTILE_SECRET_KEY.
  if [[ "${TURNSTILE_SITE_KEY:-}" == none ]]; then tsk=""
  else tsk="${TURNSTILE_SITE_KEY:-$(printf '%s' "$live" | python3 -I -c 'import json,sys; print(json.load(sys.stdin).get("t") or "")')}"; fi
  [[ "$reg" == invite || "$reg" == public ]] || { echo "STOP: REGISTRATION must be invite or public" >&2; exit 1; }
  [[ -z "$tsk" || "$tsk" =~ ^[0-9]x[A-Za-z0-9_-]{10,64}$ ]] || { echo "STOP: TURNSTILE_SITE_KEY does not look like a Turnstile site key (or none to remove it)" >&2; exit 1; }
  ts_ready="$(printf '%s' "$secrets" | python3 -I -c 'import json,sys; print("true" if "turnstile-secret-key" in json.load(sys.stdin) else "false")')"
  # Turnstile switch (TURNSTILE_ENABLED): TURNSTILE=on|off, else the live value, else on. Only an explicit "0" in the live app means off.
  case "${TURNSTILE:-}" in
    on) tsw=1 ;; off) tsw=0 ;;
    "") tsw="$(printf '%s' "$live" | python3 -I -c 'import json,sys; print("0" if (json.load(sys.stdin).get("te") or "").strip() == "0" else "1")')" ;;
    *) echo "STOP: TURNSTILE must be on or off" >&2; exit 1 ;;
  esac
  if [[ "$tsw" == 0 ]]; then echo "Turnstile: OFF (TURNSTILE_ENABLED=0, deferred by owner decision; TURNSTILE=on turns it back on). All other sign-in limits stay."
  else echo "Turnstile: on (TURNSTILE_ENABLED=1)."; fi
  # Emergency email stop (MAWICA_DISABLE_EXTERNAL_EMAIL): EMAIL=off|on, else the live value, else on.
  case "${EMAIL:-}" in
    on) eoff=0 ;; off) eoff=1 ;;
    "") eoff="$(printf '%s' "$live" | python3 -I -c 'import json,sys; print("1" if (json.load(sys.stdin).get("x") or "").strip() == "1" else "0")')" ;;
    *) echo "STOP: EMAIL must be on or off" >&2; exit 1 ;;
  esac
  # P2B/P3 live billing (OPTIONAL, PREPARED: needs the P3 owner approval, the live secrets in Key Vault and PAYMENT_GATES.livePayments in
  # the image). Each setting is carried forward from the live app; when none was ever given the web app is free-only exactly as before
  # (no Stripe setting, secret or grant). STRIPE_LIVE_ACCOUNT=none removes live billing (and with it the purchase switch).
  livejs() { printf '%s' "$live" | python3 -I -c 'import json,sys; print(json.load(sys.stdin).get(sys.argv[1]) or "")' "$1"; }
  if [[ "${STRIPE_LIVE_ACCOUNT:-}" == none ]]; then sacct=""; else sacct="${STRIPE_LIVE_ACCOUNT:-$(livejs sa)}"; fi
  if [[ "${STRIPE_LIVE_PRICE_IDS:-}" == none ]]; then sprices=""; else sprices="${STRIPE_LIVE_PRICE_IDS:-$(livejs lpi)}"; fi
  if [[ "${STRIPE_PORTAL_CONFIGURATION_ID:-}" == none ]]; then sportal=""; else sportal="${STRIPE_PORTAL_CONFIGURATION_ID:-$(livejs spc)}"; fi
  # Emergency purchase switch (MAWICA_NEW_PURCHASES): PURCHASES=open|closed, else the live value, else closed. Only an explicit "open"
  # in the live app carries forward as open.
  case "${PURCHASES:-}" in
    open|closed) npur="$PURCHASES" ;;
    "") if [[ "$(livejs np)" == open ]]; then npur=open; else npur=closed; fi ;;
    *) echo "STOP: PURCHASES must be open or closed" >&2; exit 1 ;;
  esac
  has_secret() { printf '%s' "$secrets" | python3 -I -c 'import json,sys; sys.exit(0 if sys.argv[1] in json.load(sys.stdin) else 1)' "$1"; }
  # HoloWish private pilot (TEMPORARY): carried forward from the live app unless set, and "absent" (no HoloWish setting at all) before the
  # first run that sets it. Turning it on needs the one-account secret and an end date; sharing with other people is its own switch.
  hwp="${HOLOWISH_PILOT:-$(livejs hwp)}"; hwp="${hwp:-absent}"
  hwu="${HOLOWISH_PILOT_UNTIL:-$(livejs hwu)}"; [[ "$hwu" != none ]] || hwu=""
  hws="${HOLOWISH_PILOT_SHARING:-$(livejs hws)}"; hws="${hws:-off}"
  [[ "$hwp" == on || "$hwp" == off || "$hwp" == absent ]] || { echo "STOP: HOLOWISH_PILOT must be on, off or absent" >&2; exit 1; }
  [[ "$hws" == on || "$hws" == off ]] || { echo "STOP: HOLOWISH_PILOT_SHARING must be on or off" >&2; exit 1; }
  [[ "$hws" == off || "$(livejs hws)" == on || "${HOLOWISH_SHARING_APPROVED:-}" == yes ]] || { echo "STOP: HOLOWISH_PILOT_SHARING=on lets other people watch pilot cards and needs its own owner approval (HOLOWISH_SHARING_APPROVED=yes)" >&2; exit 1; }
  # HW9: the iPhone camera view changes the Permissions-Policy header on HoloWish card pages (camera allowed there only), so it has its own approval.
  hwc="${HOLOWISH_CAMERA_VIEW:-$(livejs hwc)}"; hwc="${hwc:-off}"
  [[ "$hwc" == on || "$hwc" == off ]] || { echo "STOP: HOLOWISH_CAMERA_VIEW must be on or off" >&2; exit 1; }
  [[ "$hwc" == off || "$(livejs hwc)" == on || "${HOLOWISH_CAMERA_APPROVED:-}" == yes ]] || { echo "STOP: HOLOWISH_CAMERA_VIEW=on allows the browser camera on HoloWish card pages and needs its own owner approval (HOLOWISH_CAMERA_APPROVED=yes)" >&2; exit 1; }
  if [[ "$hwp" != absent ]]; then
    has_secret holowish-pilot-account || { echo "STOP: HOLOWISH_PILOT=$hwp needs the one-account secret first ($0 holowish-pilot-account)" >&2; exit 1; }
    [[ "$hwp" == off ]] || holowish_until "$hwu"
    echo "HoloWish private pilot: $hwp (ends ${hwu:-never set}; playback by other people: $hws; camera view: $hwc)."
  fi
  if [[ -n "$sacct" ]]; then
    [[ "$sacct" =~ $ACCT_RE ]] || { echo "STOP: STRIPE_LIVE_ACCOUNT must be the live account id acct_... (16-32 letters or digits), or none" >&2; exit 1; }
    printf '%s' "$sprices" | python3 -I -c '
import re, sys
raw = sys.stdin.read().strip()
parts = [p for p in raw.split(",")] if raw else []
codes = []
for p in parts:
    m = re.fullmatch(r"(premium_card|plus_month|plus_year)=price_[A-Za-z0-9]{8,64}", p)
    if not m: sys.exit("STOP: STRIPE_LIVE_PRICE_IDS must be code=price_... pairs (premium_card, plus_month, plus_year)")
    codes.append(m.group(1))
if len(set(codes)) != len(codes): sys.exit("STOP: STRIPE_LIVE_PRICE_IDS repeats a price code")
if "premium_card" not in codes: sys.exit("STOP: STRIPE_LIVE_PRICE_IDS needs premium_card (the Premium Pass is released first)")
if ("plus_month" in codes) != ("plus_year" in codes): sys.exit("STOP: Plus needs both plus_month and plus_year, or neither")
' || exit 1
    [[ -z "$sportal" || "$sportal" =~ ^bpc_[A-Za-z0-9]{8,64}$ ]] || { echo "STOP: STRIPE_PORTAL_CONFIGURATION_ID must be bpc_... (or none)" >&2; exit 1; }
    [[ -z "$sportal" || "$sprices" == *plus_month=* ]] || { echo "STOP: STRIPE_PORTAL_CONFIGURATION_ID is for Plus: give the plus prices too, or none" >&2; exit 1; }
    for sname in stripe-secret-key stripe-webhook-secret; do
      has_secret "$sname" || { echo "STOP: live billing needs $sname in Key Vault ($0 stripe-secret / stripe-webhook-secret)" >&2; exit 1; }
    done
    if [[ "$sprices" == *plus_month=* ]]; then echo "live billing: account $sacct; products: Premium Pass and Plus."
    else echo "live billing: account $sacct; products: Premium Pass only (Plus stays unavailable)."; fi
    if [[ "$npur" == open ]]; then
      if has_secret purchase-allowlist; then
        [[ "${PURCHASE_AUDIENCE:-allowlist}" == allowlist ]] || { echo "STOP: PURCHASE_AUDIENCE=everyone needs the purchase-allowlist secret removed first (the allowlist would still apply)" >&2; exit 1; }
        echo "PURCHASES: OPEN for the addresses in purchase-allowlist only (controlled live acceptance)."
      else
        [[ "${PURCHASE_AUDIENCE:-}" == everyone ]] || { echo "STOP: PURCHASES=open without the purchase-allowlist secret opens purchases to EVERYONE: store the allowlist ($0 purchase-allowlist) or confirm with PURCHASE_AUDIENCE=everyone" >&2; exit 1; }
        echo "PURCHASES: OPEN to everyone (public commercial activation)."
      fi
    else
      echo "PURCHASES: closed (MAWICA_NEW_PURCHASES=closed): no new checkout; existing customers keep access and management. PURCHASES=open opens it."
    fi
  else
    [[ -z "$sprices" && -z "$sportal" ]] || { echo "STOP: STRIPE_LIVE_PRICE_IDS / STRIPE_PORTAL_CONFIGURATION_ID need STRIPE_LIVE_ACCOUNT" >&2; exit 1; }
    [[ "$npur" == closed ]] || { echo "STOP: PURCHASES=open needs live billing (STRIPE_LIVE_ACCOUNT)" >&2; exit 1; }
  fi
  [[ "$eoff" == 0 ]] || echo "EMAIL: OFF (MAWICA_DISABLE_EXTERNAL_EMAIL=1): no sign-in codes or other email are sent once this revision serves; EMAIL=on restores it."
  if [[ "$reg" == public ]]; then
    if [[ "${PUBLIC:-}" != yes ]]; then
      [[ -n "${REGISTRATION:-}" ]] || echo "the live app has public registration: re-run with PUBLIC=yes ALERTS=yes, or REGISTRATION=invite to close it" >&2
      echo "STOP: REGISTRATION=public is allowed only with PUBLIC=yes (the official launch)" >&2; exit 1
    fi
    if [[ "$tsw" == 1 ]]; then
      [[ "$ts_ready" == true && -n "$tsk" ]] || { echo "STOP: REGISTRATION=public needs the Turnstile secret ($0 turnstile-secret) and TURNSTILE_SITE_KEY, or TURNSTILE=off (owner-approved deferral)" >&2; exit 1; }
      echo "public registration: anyone may register (Turnstile bot check on)."
    else
      echo "public registration: anyone may register. Turnstile is DEFERRED (off); rate limits, 18+ and the other sign-in controls apply."
    fi
  elif [[ "${PUBLIC:-}" == yes ]]; then
    echo "note: PUBLIC=yes with REGISTRATION=invite: the site is publicly released, but only allowlisted addresses can register."
  fi
  APP_ARGS=(--template-file "$HERE/app.json" --parameters webImage="$web" migrateImage="$mig" rolesImage="$pgi"
    rolesSqlB64="$(base64 < "$STG/sql/roles.sql" | tr -d '\n')" pgRootCasB64="$(base64 < "$STG/sql/azure-pg-roots.crt" | tr -d '\n')"
    siteUrl="$site" emailFromAuth="$from" emailDeliveryEnabled="${EMAIL_DELIVERY:-0}" moderationNotifyEmail="$notify"
    customDomainName="$dom" customDomainCertificateId="$cert" existingSecrets="$secrets" ingressAllowCidrs="$cidrs"
    betaAllowlistReady="$ready" registrationMode="$reg" releaseMode="$rel" turnstileSiteKey="$tsk" turnstileEnabled="$tsw" disableExternalEmail="$eoff" restoreLock="$rlock" sharePreviews="$share" alertEmail="${ALERT_EMAIL:-}"
    stripeLiveAccount="$sacct" stripeLivePriceIds="$sprices" stripePortalConfigurationId="$sportal" newPurchases="$npur"
    holowishPilot="$hwp" holowishPilotUntil="$hwu" holowishPilotSharing="$hws" holowishCameraView="$hwc")
  # Revision safety (9 Dec 2026): the app runs in Multiple revision mode with 100% pinned to a named revision. A deployment keeps that
  # revision at 100% and every earlier revision active (rollback); the new revision starts at 0% until `promote`. Without this the
  # template's Single mode deactivated every other revision. Empty only before the first web deployment.
  liverev="$(az containerapp show -g "$RG" -n "$APP" --query "(properties.configuration.ingress.traffic[?weight==\`100\`] | [0].revisionName) || properties.latestReadyRevisionName" -o tsv 2>/dev/null | tr -d '\r' || true)"
  [[ -z "$liverev" || "$liverev" =~ ^${APP}--[a-z0-9-]{1,40}$ ]] || { echo "STOP: could not identify the live revision ($liverev)" >&2; exit 1; }
  [[ -z "$liverev" ]] || echo "live revision $liverev keeps 100% of traffic; the new revision starts at 0% (move it with: APPROVED=yes $0 promote <revision>)"
  APP_ARGS+=(liveRevision="$liverev")
}
# The four database secrets written by `roles` (new passwords and the connection URLs built from them).
DB_SECRETS=(pg-app-password pg-migrate-password database-app-url database-migrate-url)
kv_url() { echo "https://management.azure.com/subscriptions/$PROD_SUBSCRIPTION/resourceGroups/$RG/providers/Microsoft.KeyVault/vaults/$(kv)/secrets?api-version=2023-07-01"; }
pw_params() { # new random passwords (URL-safe; 3 character classes); only ever read by az through a pipe
  printf '{"parameters":{"appDbPassword":{"value":"Ma%sQ7x"},"migrateDbPassword":{"value":"Mm%sR4y"}}}' "$(openssl rand -hex 20)" "$(openssl rand -hex 20)"; }
# Deploys the jobs (deployWebApp=false). $1 = passwords: yes generates NEW passwords. The <(pw_params) pipe MUST be created in the same
# command as az: a process substitution stored in an array (as app_params once did) is closed when that assignment ends, so az got an
# unreadable /dev/fd path and deployed WITHOUT passwords (roles, 7 December 2026: no secrets written, every job deployment failed).
# The ARM error is kept (it never contains secureString values) instead of being discarded.
deploy_jobs() { local rc=0
  if [[ "$1" == yes ]]; then
    DEPLOY_ERR="$(az deployment group create -g "$RG" -n mawica-production-app "${APP_ARGS[@]}" deployWebApp=false --parameters "@"<(pw_params) -o none 2>&1 >/dev/null)" || rc=$?
  else
    DEPLOY_ERR="$(az deployment group create -g "$RG" -n mawica-production-app "${APP_ARGS[@]}" deployWebApp=false -o none 2>&1 >/dev/null)" || rc=$?
  fi
  return "$rc"; }
# Web deployment, safe to re-run after a partial failure (ARM is incremental: existing identities, secrets, grants and jobs are reused;
# a Failed container app is updated in place). The only retried error is the registry pull permission not yet being effective for
# the app's identity (its AcrPull grant is created in the same deployment, before the app). Anything else stops with Azure's message.
deploy_web() { local i ok=0 rules names want live_rel  # plus latest/ready/n below
  for i in 1 2 3 4 5 6; do
    if DEPLOY_ERR="$(az deployment group create -g "$RG" -n mawica-production-app "${APP_ARGS[@]}" deployWebApp=true -o none 2>&1 >/dev/null)"; then ok=1; break; fi
    if [[ "$DEPLOY_ERR" == *"unable to pull image using Managed identity"* && "$i" -lt 6 ]]; then
      echo "registry pull permission not effective yet for the app identity; retrying in 60 s ($i/5)"; sleep 60; continue
    fi
    break
  done
  if [[ "$ok" != 1 ]]; then
    echo "STOP: the web deployment failed. Azure said:" >&2; printf '%s\n' "$DEPLOY_ERR" | tail -c 2500 >&2
    echo "Partial state: resources that succeeded are kept (identities, secrets, grants, jobs; possibly the app in a Failed state with no" >&2
    echo "revision, which runs nothing). After fixing the cause, re-running this same command is safe; no password is generated by web." >&2
    exit 1
  fi
  # Never leave a pre-launch app public by accident. BETA=yes and PUBLIC=yes check the rules only after the new revision is ready.
  if [[ "${BETA:-}" != yes && "${PUBLIC:-}" != yes ]]; then
    rules="$(az containerapp show -g "$RG" -n "$APP" --query "length(properties.configuration.ingress.ipSecurityRestrictions || \`[]\`)" -o tsv)"
    [[ "${rules:-0}" -ge 1 ]] || { echo "STOP: the app has NO ingress restriction and this is neither BETA=yes nor PUBLIC=yes; investigate now" >&2; exit 1; }
    # The live rule names must be exactly what was deployed: validation rules only in validation mode, and always next to the owner rule.
    names="$(az containerapp show -g "$RG" -n "$APP" --query "properties.configuration.ingress.ipSecurityRestrictions[].name" -o tsv | tr -d '\r' | sort | tr '\n' ' ')"
    want="$(printf '%s' "$cidrs" | python3 -I -c 'import json,sys; print(" ".join(sorted(x["name"] for x in json.load(sys.stdin))))')"
    [[ "${names% }" == "$want" ]] || { echo "STOP: the live ingress rules ($names) differ from those deployed ($want); investigate now" >&2; exit 1; }
    if [[ "${CERT_VALIDATION:-}" == yes ]]; then
      echo "certificate-validation mode: owner + $(( rules - 1 )) DigiCert validation ranges; NOT public. Bind www.mawica.com now, then re-run web without CERT_VALIDATION."
    fi
  fi
  # ARM returns before a NEW revision (e.g. after an environment variable change) is ready; reporting latestReadyRevisionName right
  # away showed the previous revision (step 6, 7 December 2026). Wait (bounded) until the newest revision is the ready one.
  local latest="" ready="" n revs
  for n in $(seq 1 30); do
    revs="$(az containerapp show -g "$RG" -n "$APP" --query "[properties.latestRevisionName, properties.latestReadyRevisionName]" -o tsv | tr -d '\r' | tr '\n\t' '  ')"
    read -r latest ready _ <<< "$revs"   # one line or two, tab- or newline-separated: both forms read the same
    [[ -n "$latest" && "$latest" == "$ready" ]] && break
    echo "waiting for revision ${latest:-?} to become ready (ready: ${ready:-none}) ($n/30)"; sleep 10
  done
  if [[ -z "$latest" || "$latest" != "$ready" ]]; then
    echo "STOP: the newest revision ${latest:-?} is not ready after 5 minutes; the previous ready revision (${ready:-none}) may still be serving." >&2
    echo "Check: az containerapp revision list -g $RG -n $APP --all -o table (and its system logs). Nothing was rolled back." >&2
    exit 1
  fi
  # The sharing-previews setting the new revision actually runs with: exactly what this run deployed (it is still at 0% traffic here).
  [[ "$(previews_in "$latest" || echo unreadable)" == "$share" ]] || { echo "STOP: $latest does not have the deployed sharing-previews setting (MAWICA_SHARE_PREVIEWS=$share); do not promote it" >&2; exit 1; }
  # The release setting the new revision actually runs with (MAWICA_RELEASE): exactly what this run deployed, never left over.
  live_rel="$(az containerapp show -g "$RG" -n "$APP" --query "properties.template.containers[0].env[?name=='MAWICA_RELEASE'].value | [0]" -o tsv | tr -d '\r')"
  [[ "$live_rel" == "$rel" ]] || { echo "STOP: the app runs release '${live_rel:-unset}', not the deployed '$rel'; investigate now" >&2; exit 1; }
  # An empty ingressAllowCidrs omits the property, so ARM incremental mode can leave the owner rule in place. Remove it only after
  # this revision is the one serving, and only for the closed beta or the official launch.
  if [[ "${BETA:-}" == yes || "${PUBLIC:-}" == yes ]]; then
    local label="closed beta"; [[ "${PUBLIC:-}" != yes ]] || label="official launch"
    echo "$label: revision $latest is ready; removing the remaining ingress allow rules"
    while read -r name; do
      [[ -n "$name" ]] || continue
      az containerapp ingress access-restriction remove -g "$RG" -n "$APP" --rule-name "$name" -o none \
        || { echo "STOP: could not remove ingress rule $name. The site is still restricted; nothing else was opened." >&2; exit 1; }
    done < <(az containerapp show -g "$RG" -n "$APP" --query "properties.configuration.ingress.ipSecurityRestrictions[].name" -o tsv | tr -d '\r')
    rules="$(az containerapp show -g "$RG" -n "$APP" --query "length(properties.configuration.ingress.ipSecurityRestrictions || \`[]\`)" -o tsv)"
    [[ "${rules:-0}" == 0 ]] || { echo "STOP: ingress rules remain after the $label open ($rules)" >&2; exit 1; }
    if [[ "${PUBLIC:-}" == yes ]]; then
      if [[ -n "${liverev:-}" && "$latest" != "$liverev" ]]; then   # pinned traffic: the public release serves only after promote
        echo "official launch prepared: the website is reachable worldwide; revision $latest (release=public; registration=$reg) is at 0% until promoted"
      else
        echo "official launch: the website is reachable worldwide and publicly released (release=public; registration=$reg)."
      fi
    else
      echo "closed beta: the website is reachable worldwide. Registration uses the approved email allowlist. This is not the official launch."
    fi
  fi
  if [[ -n "${liverev:-}" && "$latest" != "$liverev" ]]; then
    echo "new revision $latest is ready at 0% traffic; $liverev still serves 100%. Validate it at https://$(az containerapp revision show -g "$RG" -n "$APP" --revision "$latest" --query properties.fqdn -o tsv | tr -d '\r')"
    echo "then: APPROVED=yes $0 promote $latest      (roll back afterwards with: APPROVED=yes $0 promote $liverev)"
  fi
  az containerapp show -g "$RG" -n "$APP" --query "{state:properties.provisioningState, running:properties.runningStatus, traffic:properties.configuration.ingress.traffic, revision:properties.latestRevisionName, readyRevision:properties.latestReadyRevisionName, siteUrl:properties.template.containers[0].env[?name=='BETTER_AUTH_URL'].value | [0], release:properties.template.containers[0].env[?name=='MAWICA_RELEASE'].value | [0], url:properties.configuration.ingress.fqdn, domain:properties.configuration.ingress.customDomains[0].name, ipRules:length(properties.configuration.ingress.ipSecurityRestrictions || \`[]\`)}" -o json; }
mirror_postgres() { local a; a="$(acr)"; az acr repository show -n "$a" --image mirror/postgres:17 -o none 2>/dev/null || az acr import -n "$a" --source docker.io/library/postgres:17 --image mirror/postgres:17 -o none; }
# After the passwords are in Key Vault: re-deploy the jobs WITHOUT new passwords until the new secret grants are effective (up to ~10
# minutes), then run the role job, which sets the PostgreSQL passwords from Key Vault. Safe to repeat.
jobs_then_role_job() { local ok=0 i ex st
  deploy_jobs no && ok=1
  for i in 1 2 3 4 5 6 7 8 9 10; do
    [[ "$ok" == 1 ]] && break
    sleep 60; deploy_jobs no && ok=1 && echo "jobs deployed (retry $i)"
  done
  [[ "$ok" == 1 ]] || { echo "STOP: jobs still not deployable after ~10 minutes. Last Azure error:" >&2; printf '%s\n' "$DEPLOY_ERR" | tail -c 2000 >&2
    echo "The passwords are unchanged in Key Vault; after investigating, re-run: $0 roles-resume $TAG (never ROTATE=yes for this)" >&2; exit 1; }
  run_role_job; }
# The role job (roles.sql): idempotent; sets the passwords FROM Key Vault (no rotation), re-applies grants (after a migration this
# revokes the app's writes on _prisma_migrations, which the default privileges grant when Prisma creates it), asserts least privilege
# and prints a read-only schema inventory (names and counts only).
run_role_job() { local ex st
  ex="$(az containerapp job start -g "$RG" -n caj-mawica-prd-dbroles --query name -o tsv)"; echo "role job started: $ex"
  for _ in $(seq 1 60); do st="$(az containerapp job execution show -g "$RG" -n caj-mawica-prd-dbroles --job-execution-name "$ex" --query properties.status -o tsv || true)"; [[ "$st" == Succeeded || "$st" == Failed ]] && break; sleep 10; done
  echo "role job: ${st:-unknown} (logs: Log Analytics log-mawica-prd, ContainerAppConsoleLogs_CL, job caj-mawica-prd-dbroles)"; [[ "$st" == Succeeded ]]; }

# ---------------------------------------------------------------- B12 operator path (deployAdminJob=true only in the ops-* modes)
OPS_JOB="caj-mawica-prd-ops"
# The operator path re-deploys app.json with the SAME release images for the role and migration jobs (they are always part of it), the
# operator job's jobs image, and deployWebApp=false: the web app, its ingress and its alerts are not touched. No password parameter.
ops_params() { local mig pgi jobs
  mig="$(digest_ref mawica/migrate "$TAG")"; pgi="$(digest_ref mirror/postgres 17)"; jobs="$(digest_ref mawica/jobs "$TAG")"
  APP_ARGS=(--template-file "$HERE/app.json" --parameters migrateImage="$mig" rolesImage="$pgi" jobsImage="$jobs"
    rolesSqlB64="$(base64 < "$STG/sql/roles.sql" | tr -d '\n')" pgRootCasB64="$(base64 < "$STG/sql/azure-pg-roots.crt" | tr -d '\n')"
    existingSecrets="$(secrets_json)" deployAdminJob=true deployWebApp=false)
}
# Arguments for ONE operator CLI execution: --env production and --operator are added here; --email-prompt becomes --email-sha256 of the
# address typed at a hidden prompt (the address never reaches Azure, the shell history or the job execution record). Encoded as one
# @b64:<base64url JSON> argument so that `az containerapp job start --args` passes values starting with "--" through intact.
ops_args_b64() { local op="${OPERATOR:-owner}" a out=() addr
  [[ "$op" =~ ^[A-Za-z0-9._-]{2,40}$ ]] || { echo "STOP: OPERATOR must be a short handle (letters, digits, . _ -), never an email" >&2; exit 1; }
  for a in "$@"; do
    case "$a" in
      --email) echo "STOP: a raw --email is refused (it would be stored in the job execution); use --email-prompt" >&2; exit 1 ;;
      --env|--operator) echo "STOP: $a is set by prod.sh" >&2; exit 1 ;;
      --email-prompt)
        [[ -t 0 ]] || { echo "STOP: run interactively (--email-prompt asks for the address)" >&2; exit 1; }
        read -r -s -p "Customer email address (hidden): " addr; echo >&2
        out+=(--email-sha256 "$(printf '%s' "$addr" | python3 -I -c 'import hashlib,sys,unicodedata; e=unicodedata.normalize("NFKC", sys.stdin.read()).strip().lower(); sys.exit(1) if "@" not in e else print(hashlib.sha256(e.encode()).hexdigest())')") \
          || { unset addr; echo "STOP: not an email address" >&2; exit 1; }
        unset addr ;;
      *) out+=("$a") ;;
    esac
  done
  printf '%s\0' --env production --operator "$op" ${out[@]+"${out[@]}"} | python3 -I -c 'import base64,json,sys; a=sys.stdin.buffer.read().split(b"\0")[:-1]; print("@b64:" + base64.urlsafe_b64encode(json.dumps([x.decode() for x in a]).encode()).decode().rstrip("="))'
}
# Starts one execution, waits (bounded by the job's 30-minute replica timeout) and prints its console log from Log Analytics. Exit code:
# the CLI's own (OPS_DONE exit=N), or 1 when the execution failed or its log could not be read.
run_ops() { local b64 img ex st ws log code cur ovr
  b64="$(ops_args_b64 "$@")" || exit 1
  [[ "$b64" == @b64:* ]] || exit 1
  # The job's own container definition (command, env with Key Vault secretRefs, resources). An execution override REPLACES the whole
  # container: `az containerapp job start --image/--args` sends only image and args, which drops the command (the image's node entrypoint
  # then ran `node @b64:...`, MODULE_NOT_FOUND, 9 Dec 2026) and the environment. So the override is the full definition with only the image
  # (when a tag is given) and the args replaced. It holds no secret values (secrets are secretRef names).
  cur="$(az containerapp job show -g "$RG" -n "$OPS_JOB" --query "properties.template.containers[0]" -o json 2>/dev/null || true)"
  if [[ -n "$TAG" ]]; then img="$(digest_ref mawica/jobs "$TAG")"; else img=""; fi
  az extension show -n log-analytics -o none 2>/dev/null || { echo "STOP: the Azure CLI extension log-analytics is needed to read the job log: az extension add -n log-analytics" >&2; exit 1; }
  ovr="$(mktemp)"
  # OL-30 restore procedure: RESTORE_LOCK=1 adds MAWICA_RESTORE_LOCK=1 to this execution; RESTORE_DB_SECRET=<job secret> points this
  # execution's DATABASE_URL at a restored server (a job secret the owner added; operator-runbook.md, restore procedure; needs RESTORE_LOCK=1).
  python3 -I "$HERE/ops_override.py" "$b64" "$img" "${RESTORE_LOCK:-0}" "${RESTORE_DB_SECRET:-}" > "$ovr" <<<"${cur:-null}" || { rm -f "$ovr"; echo "STOP: $OPS_JOB not found or not the operator CLI on a mawica/jobs image (run ops-deploy first)" >&2; exit 1; }
  ex="$(az containerapp job start -g "$RG" -n "$OPS_JOB" --yaml "$ovr" --query name -o tsv)"; rm -f "$ovr"
  [[ -n "$ex" ]] || { echo "STOP: the execution did not start" >&2; exit 1; }
  echo "operator execution started: $ex"
  for _ in $(seq 1 190); do st="$(az containerapp job execution show -g "$RG" -n "$OPS_JOB" --job-execution-name "$ex" --query properties.status -o tsv || true)"; [[ "$st" == Succeeded || "$st" == Failed ]] && break; sleep 10; done
  echo "execution $ex: ${st:-unknown}"
  ws="$(az monitor log-analytics workspace show -g "$RG" -n log-mawica-prd --query customerId -o tsv)"
  [[ "$ws" =~ ^[0-9a-f-]{36}$ ]] || { echo "STOP: Log Analytics workspace log-mawica-prd not found; read the log in the portal (execution $ex)" >&2; return 1; }
  # Console logs arrive in Log Analytics a few minutes after the execution; wait (bounded) for the CLI's final OPS_DONE line.
  for _ in $(seq 1 40); do
    log="$(az monitor log-analytics query -w "$ws" -t PT6H --analytics-query "ContainerAppConsoleLogs_CL | where ContainerJobName_s == '$OPS_JOB' and ContainerGroupName_s startswith '$ex' | order by TimeGenerated asc, _timestamp_d asc | project Log_s" --query "[].Log_s" -o tsv 2>/dev/null || true)"
    [[ "$log" == *"OPS_DONE exit="* ]] && break; sleep 15
  done
  [[ -n "$log" ]] && printf '%s\n' "$log" || echo "(no log yet: query Log Analytics log-mawica-prd, ContainerAppConsoleLogs_CL, ContainerGroupName_s startswith '$ex')"
  code="$(printf '%s\n' "$log" | sed -nE 's/.*OPS_DONE exit=([0-9]+).*/\1/p' | tail -1)"
  [[ -n "$code" ]] || { [[ "$st" == Succeeded ]] && code=0 || code=1; }
  return "$code"
}

case "$MODE" in
  preflight)
    echo "subscription offer: $quota (ok)"
    echo "resource group $RG exists: $(az group exists -n "$RG")"
    az postgres flexible-server list-skus -l "$LOCATION" -o json 2>/dev/null | python3 -I -c 'import json,sys
d=json.load(sys.stdin); ok=any(s["name"]=="Standard_B1ms" for c in d for e in (c.get("supportedServerEditions") or []) if e["name"]=="Burstable" for s in e.get("supportedServerSkus",[]))
print("PostgreSQL B1ms available in australiaeast:", "yes" if ok else "NO")'
    for p in Microsoft.App Microsoft.DBforPostgreSQL Microsoft.KeyVault Microsoft.OperationalInsights Microsoft.Insights Microsoft.ContainerRegistry Microsoft.Network Microsoft.ManagedIdentity; do
      printf '%-32s %s\n' "$p" "$(az provider show -n "$p" --query registrationState -o tsv)"; done ;;
  what-if)
    ALERT_EMAIL="owner@example.invalid"
    az deployment group what-if -g "$RG" -n mawica-production --template-file "$HERE/main.json" --parameters "@"<(foundation_params placeholder) \
      pgZone="${PG_ZONE:-}" --no-pretty-print -o json 2>/dev/null | python3 -I "$STG/whatif-summary.py" \
      || echo "(resource group $RG does not exist yet: what-if needs it; run 'create' only after approval, or create the empty group first)" ;;
  create)
    pg_exists && { echo "STOP: PostgreSQL already exists in $RG; re-running would rotate secrets (the welcome pepper must never rotate)" >&2; exit 1; }
    [[ "${APPROVED:-}" == yes ]] || { echo "STOP: chargeable. Re-run with APPROVED=yes once the owner has approved the production cost" >&2; exit 1; }
    ask_email "Budget alert email address"
    az group create -n "$RG" -l "$LOCATION" --tags app=mawica env=production -o none
    az deployment group create -g "$RG" -n mawica-production --template-file "$HERE/main.json" --parameters "@"<(foundation_params) \
      pgZone="${PG_ZONE:-}" --query "properties.{state:provisioningState, outputs:outputs}" -o json
    unset ALERT_EMAIL ;;
  email-secret)
    v="$(kv)"; [[ -n "$v" ]] || { echo "STOP: no Key Vault in $RG (create first)" >&2; exit 1; }
    if secrets_json | grep -q '"resend-api-key"' && [[ "${ROTATE_EMAIL:-}" != yes ]]; then echo "STOP: resend-api-key exists (ROTATE_EMAIL=yes to replace)" >&2; exit 1; fi
    [[ -t 0 ]] || { echo "STOP: run interactively" >&2; exit 1; }
    read -r -s -p "Resend PRODUCTION API key (hidden): " k; echo
    printf '%s' "$k" | python3 -I -c 'import re,sys; sys.exit(0 if re.fullmatch(r"re_[A-Za-z0-9_-]{16,}", sys.stdin.read()) else 1)' || { unset k; echo "STOP: not a Resend key; nothing stored" >&2; exit 1; }
    az deployment group create -g "$RG" -n mawica-production-email --template-file "$HERE/email-secret.json" \
      --parameters "@"<(printf '%s' "$k" | python3 -I -c 'import json,sys; print(json.dumps({"parameters":{"resendApiKey":{"value":sys.stdin.read()}}}))') \
      --query properties.provisioningState -o tsv
    unset k ;;
  turnstile-secret)
    v="$(kv)"; [[ -n "$v" ]] || { echo "STOP: no Key Vault in $RG (create first)" >&2; exit 1; }
    if secrets_json | grep -q '"turnstile-secret-key"' && [[ "${ROTATE_TURNSTILE:-}" != yes ]]; then echo "STOP: turnstile-secret-key exists (ROTATE_TURNSTILE=yes to replace)" >&2; exit 1; fi
    [[ -t 0 ]] || { echo "STOP: run interactively" >&2; exit 1; }
    read -r -s -p "Cloudflare Turnstile SECRET key (hidden): " k; echo
    printf '%s' "$k" | python3 -I -c 'import re,sys; sys.exit(0 if re.fullmatch(r"[0-9]x[A-Za-z0-9_-]{20,64}", sys.stdin.read()) else 1)' || { unset k; echo "STOP: not a Turnstile secret key; nothing stored" >&2; exit 1; }
    az deployment group create -g "$RG" -n mawica-production-turnstile --template-file "$HERE/turnstile-secret.json" \
      --parameters "@"<(printf '%s' "$k" | python3 -I -c 'import json,sys; print(json.dumps({"parameters":{"turnstileSecretKey":{"value":sys.stdin.read()}}}))') \
      --query properties.provisioningState -o tsv
    unset k
    echo "stored turnstile-secret-key (not printed). The next APPROVED web deployment wires it (with TURNSTILE_SITE_KEY)." ;;
  stripe-secret|stripe-webhook-secret)
    # P3 (PREPARED; owner only, after the P3 approval): the live restricted key / webhook signing secret at a hidden prompt -> Key Vault.
    v="$(kv)"; [[ -n "$v" ]] || { echo "STOP: no Key Vault in $RG (create first)" >&2; exit 1; }
    if [[ "$MODE" == stripe-secret ]]; then name=stripe-secret-key; label="Stripe LIVE restricted key (rk_live_..., hidden)"; re='rk_live_[A-Za-z0-9]{20,255}'
    else name=stripe-webhook-secret; label="Stripe LIVE webhook signing secret (whsec_..., hidden)"; re='whsec_[A-Za-z0-9+/=_-]{16,255}'; fi
    if secrets_json | grep -q "\"$name\"" && [[ "${ROTATE_STRIPE:-}" != yes ]]; then echo "STOP: $name exists (ROTATE_STRIPE=yes to replace)" >&2; exit 1; fi
    [[ -t 0 ]] || { echo "STOP: run interactively" >&2; exit 1; }
    read -r -s -p "$label: " k; echo
    printf '%s' "$k" | python3 -I -c 'import re,sys; sys.exit(0 if re.fullmatch(sys.argv[1], sys.stdin.read()) else 1)' "$re" \
      || { unset k; echo "STOP: not a $name of the expected form (a secret key sk_..., a test key or a publishable key is refused); nothing stored" >&2; exit 1; }
    az deployment group create -g "$RG" -n "mawica-production-$name" --template-file "$HERE/billing-secret.json" \
      --parameters "@"<(printf '%s' "$k" | python3 -I -c 'import json,sys; print(json.dumps({"parameters":{"secretName":{"value":sys.argv[1]},"secretValue":{"value":sys.stdin.read()}}}))' "$name") \
      --query properties.provisioningState -o tsv
    unset k
    echo "stored $name (not printed). Live billing is wired only by an APPROVED web run with STRIPE_LIVE_ACCOUNT (and billing-deploy for the jobs)." ;;
  purchase-allowlist)
    # Controlled live acceptance: only these addresses may purchase while PURCHASES=open (MAWICA_PURCHASE_ALLOWLIST). Values never printed.
    v="$(kv)"; [[ -n "$v" ]] || { echo "STOP: no Key Vault in $RG (create first)" >&2; exit 1; }
    [[ -n "${PURCHASE_ALLOWLIST_FILE:-}" && -f "$PURCHASE_ALLOWLIST_FILE" ]] || { echo "STOP: set PURCHASE_ALLOWLIST_FILE to a local file of comma-separated email addresses. Do not commit that file." >&2; exit 1; }
    k="$(python3 -I -c '
import re, sys
parts = [p.strip().lower() for p in open(sys.argv[1], encoding="utf-8").read().replace("\n", ",").split(",")]
parts = list(dict.fromkeys(p for p in parts if p))
ok = re.compile(r"^[a-z0-9.!#$%&\x27*+/=?^_`{|}~-]{1,64}@[a-z0-9.-]{1,190}\.[a-z]{2,24}$")
if not parts or len(parts) > 50 or any(not ok.fullmatch(p) for p in parts):
    sys.exit("STOP: the allowlist file is empty, has more than 50 addresses, or contains an address that is not a plain email. Nothing was stored.")
print(",".join(parts))' "$PURCHASE_ALLOWLIST_FILE")" || exit 1
    az deployment group create -g "$RG" -n mawica-production-purchase-allowlist --template-file "$HERE/billing-secret.json" \
      --parameters "@"<(printf '%s' "$k" | python3 -I -c 'import json,sys; print(json.dumps({"parameters":{"secretName":{"value":"purchase-allowlist"},"secretValue":{"value":sys.stdin.read()}}}))') \
      --query properties.provisioningState -o tsv
    unset k
    echo "stored purchase-allowlist (the addresses were not printed). The next APPROVED web run with live billing wires it." ;;
  beta-allowlist)
    v="$(kv)"; [[ -n "$v" ]] || { echo "STOP: no Key Vault in $RG (create first)" >&2; exit 1; }
    [[ -n "${BETA_ALLOWLIST_FILE:-}" && -f "$BETA_ALLOWLIST_FILE" ]] || { echo "STOP: set BETA_ALLOWLIST_FILE to a local file of comma-separated email addresses. Do not commit that file." >&2; exit 1; }
    tmp="$(mktemp)"
    python3 -I - "$BETA_ALLOWLIST_FILE" "$tmp" <<'PY' || { rm -f "$tmp"; exit 1; }
import re, sys
src, dest = sys.argv[1], sys.argv[2]
parts = [p.strip().lower() for p in open(src, encoding="utf-8").read().replace("\n", ",").split(",")]
parts = [p for p in parts if p]
ok = re.compile(r"^[a-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[a-z0-9.-]{1,190}\.[a-z]{2,24}$")
if not parts or any(not ok.fullmatch(p) or len(p) > 254 for p in parts):
    print("STOP: the allowlist file is empty or contains an address that is not a plain email. Nothing was stored.", file=sys.stderr)
    sys.exit(1)
open(dest, "w", encoding="utf-8").write(",".join(dict.fromkeys(parts)))
print(f"checked {len(dict.fromkeys(parts))} addresses")
PY
    az deployment group create -g "$RG" -n mawica-production-beta-allowlist --template-file "$HERE/beta-allowlist.json" \
      --parameters "@"<(python3 -I -c 'import json,sys; print(json.dumps({"parameters":{"betaAllowlist":{"value":sys.stdin.read().strip()}}}))' < "$tmp") \
      --query properties.provisioningState -o tsv || { rm -f "$tmp"; exit 1; }
    rm -f "$tmp"
    echo "stored beta-tester-allowlist (the addresses were not printed). The next APPROVED web deployment wires it. BETA=yes is a separate later run." ;;
  holowish-pilot-account)
    # HoloWish private pilot (TEMPORARY): stores the ONE account, "<user id>:<email>". Personal data: hidden prompts, never printed, never on
    # a command line or in a file. The user id comes from the read-only lookup: prod.sh ops -- account lookup --email-prompt.
    [[ -t 0 || "${HOLOWISH_PILOT_STDIN:-}" == yes ]] || { echo "STOP: run interactively (the account is asked for)" >&2; exit 1; }
    [[ -n "$(kv)" ]] || { echo "STOP: no Key Vault in $RG (create first)" >&2; exit 1; }
    read -r -s -p "Pilot account email (hidden): " pe; echo; read -r -s -p "Pilot account user id (hidden): " pi; echo
    k="$(printf '%s\n%s\n' "$pi" "$pe" | python3 -I -c '
import re, sys
i, e = (x.strip().lower() for x in sys.stdin.read().split("\n")[:2])
if not re.fullmatch(r"[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}", i) or not re.fullmatch(r"[a-z0-9._+-]{1,64}@[a-z0-9.-]{1,190}\.[a-z]{2,24}", e):
    sys.exit("STOP: that is not one user id and one plain email address. Nothing was stored.")
print(f"{i}:{e}", end="")')" || exit 1
    unset pe pi
    az deployment group create -g "$RG" -n mawica-production-holowish-pilot-account --template-file "$HERE/holowish-pilot-account.json" \
      --parameters "@"<(printf '%s' "$k" | python3 -I -c 'import json,sys; print(json.dumps({"parameters":{"pilotAccount":{"value":sys.stdin.read()}}}))') \
      --query properties.provisioningState -o tsv
    unset k
    echo "stored holowish-pilot-account (not printed). Nothing is open until an APPROVED web run with HOLOWISH_PILOT=on." ;;
  holowish-worker-what-if|holowish-worker-deploy)
    # The isolated HoloWish worker and private video storage (infra/holowish/worker.json with the production parameters). Defaults: processing
    # off, no schedules. PILOT=on PROCESSING=on SCHEDULES=yes HOLOWISH_PILOT_UNTIL=<date> start it for the pilot account.
    need_tag
    hsub="$(az network vnet subnet show -g "$RG" --vnet-name vnet-mawica-prd -n snet-aca --query id -o tsv | tr -d '\r')"
    hweb="$(az identity show -g "$RG" -n id-mawica-prd-app --query principalId -o tsv | tr -d '\r')"
    [[ "$hsub" == */subnets/snet-aca && "$hweb" =~ ^[0-9a-f-]{36}$ ]] || { echo "STOP: could not read the web app's subnet or identity" >&2; exit 1; }
    [[ "$(az network vnet subnet show -g "$RG" --vnet-name vnet-mawica-prd -n snet-aca --query "length(serviceEndpoints[?service=='Microsoft.Storage'] || \`[]\`)" -o tsv | tr -d '\r')" -ge 1 ]] \
      || { echo "STOP: snet-aca has no Microsoft.Storage service endpoint, so the web app could not reach the private video storage (ops-deploy adds it)" >&2; exit 1; }
    hp="${PILOT:-off}"; hx="${PROCESSING:-off}"; hu="none"
    [[ "$hp" =~ ^(on|off)$ && "$hx" =~ ^(on|off)$ ]] || { echo "STOP: PILOT and PROCESSING must be on or off" >&2; exit 1; }
    if [[ "$hp" == on ]]; then
      holowish_until "${HOLOWISH_PILOT_UNTIL:-}"; hu="$HOLOWISH_PILOT_UNTIL"
      printf '%s' "$(secrets_json)" | python3 -I -c 'import json,sys; sys.exit(0 if "holowish-pilot-account" in json.load(sys.stdin) else 1)' || { echo "STOP: PILOT=on needs the one-account secret first ($0 holowish-pilot-account)" >&2; exit 1; }
    fi
    HOLO_ARGS=(--template-file "$HERE/../holowish/worker.json" --parameters "@$HERE/../holowish/worker.production.parameters.json"
      --parameters workerImage="$(digest_ref mawica/holowish-worker "$TAG")" webPrincipalId="$hweb" webSubnetId="$hsub" pilot="$hp" pilotUntil="$hu" processing="$hx"
      enableSchedules="$([[ "${SCHEDULES:-}" == yes ]] && echo true || echo false)")
    if [[ "$MODE" == holowish-worker-what-if ]]; then
      az deployment group validate -g "$RG" -n mawica-production-holowish "${HOLO_ARGS[@]}" -o none || { echo "STOP: ARM template validation failed" >&2; exit 1; }
      echo "ARM template validation: passed (worker.json, production; pilot=$hp processing=$hx schedules=${SCHEDULES:-no})"
      az deployment group what-if -g "$RG" -n mawica-production-holowish "${HOLO_ARGS[@]}" --no-pretty-print -o json | python3 -I "$STG/whatif-summary.py"
    else
      [[ "${APPROVED:-}" == yes ]] || { echo "STOP: re-run with APPROVED=yes once the owner has approved the HoloWish resources (holowish-worker-what-if reviewed)" >&2; exit 1; }
      rc=0; DEPLOY_ERR="$(az deployment group create -g "$RG" -n mawica-production-holowish "${HOLO_ARGS[@]}" -o none 2>&1 >/dev/null)" || rc=$?
      [[ "$rc" == 0 ]] || { echo "STOP: the HoloWish deployment failed. Azure said:" >&2; printf '%s\n' "$DEPLOY_ERR" | tail -c 2000 >&2
        echo "On the first run new role assignments can take a few minutes to apply (image pull or secret access denied); re-running the same command is safe." >&2; exit 1; }
      echo "HoloWish worker deployed (pilot=$hp processing=$hx schedules=${SCHEDULES:-no})."
    fi ;;
  holowish-monitoring-what-if|holowish-monitoring-deploy)
    # Failure and rejection alerts plus the monthly HoloWish cost budget (infra/holowish/monitoring.json). Needs the worker resources first.
    ask_email "Alert email address"
    [[ "${BUDGET_AUD:-50}" =~ ^[1-9][0-9]{0,3}$ ]] || { echo "STOP: BUDGET_AUD must be a whole number of AUD per month" >&2; exit 1; }
    MON_ARGS=(--template-file "$HERE/../holowish/monitoring.json" --parameters environmentName=production alertEmail="$ALERT_EMAIL" budgetAmountAud="${BUDGET_AUD:-50}" budgetStartDate="$(date -u +%Y-%m-01)")
    if [[ "$MODE" == holowish-monitoring-what-if ]]; then
      az deployment group what-if -g "$RG" -n mawica-production-holowish-monitoring "${MON_ARGS[@]}" --no-pretty-print -o json | python3 -I "$STG/whatif-summary.py"
    else
      [[ "${APPROVED:-}" == yes ]] || { echo "STOP: re-run with APPROVED=yes once the owner has approved the HoloWish alerts and budget" >&2; exit 1; }
      az deployment group create -g "$RG" -n mawica-production-holowish-monitoring "${MON_ARGS[@]}" --query properties.provisioningState -o tsv
    fi
    unset ALERT_EMAIL ;;
  holowish-kill)
    # EMERGENCY: closes the HoloWish pilot (creation, upload, processing). No image change, no other setting change; every other card and page
    # keeps working. Worker first (seconds), then the web switch: a new revision of the SAME image, given traffic once it is ready.
    failed=0; HJOB=caj-mawica-prd-holo-worker
    if az containerapp job show -g "$RG" -n "$HJOB" -o none 2>/dev/null; then
      az containerapp job update -g "$RG" -n "$HJOB" --set-env-vars MAWICA_HOLOWISH_PROCESSING=off MAWICA_HOLOWISH_PILOT=off -o none && echo "worker: processing off" || { failed=1; echo "worker: could NOT switch processing off" >&2; }
      az containerapp job stop -g "$RG" -n "$HJOB" -o none && echo "worker: running jobs stopped" || { failed=1; echo "worker: could NOT stop the running jobs" >&2; }
    else echo "worker: not found or not readable (nothing to stop if it was never deployed)"; fi
    cur="$(az containerapp show -g "$RG" -n "$APP" --query "(properties.configuration.ingress.traffic[?weight==\`100\`] | [0].revisionName) || properties.latestReadyRevisionName" -o tsv | tr -d '\r')"
    [[ "$cur" =~ ^${APP}--[a-z0-9-]{1,40}$ ]] || { echo "STOP: could not identify the live web revision; the web switch was NOT changed" >&2; exit 1; }
    # Copied from the LIVE revision, so an unpromoted newer revision can never be released by the kill switch, and every other setting
    # (personalised sharing previews included) stays. Not `az containerapp revision copy`: see revision_copy.py.
    sfx="hwoff$(date -u +%m%d%H%M%S)"; kdir="$(mktemp -d)"; KSET=(MAWICA_HOLOWISH_PILOT=off MAWICA_HOLOWISH_UPLOADS=off)
    az containerapp revision show -g "$RG" -n "$APP" --revision "$cur" --query properties.template -o json > "$kdir/from.json" \
      && python3 -I "$HERE/revision_copy.py" body "$kdir/from.json" "$sfx" "${KSET[@]}" > "$kdir/body.json" \
      && az rest --method patch --url "https://management.azure.com/subscriptions/$PROD_SUBSCRIPTION/resourceGroups/$RG/providers/Microsoft.App/containerApps/$APP?api-version=2025-01-01" --body "@$kdir/body.json" -o none \
      || { rm -rf "$kdir"; echo "STOP: could not create the pilot-off revision; $cur still serves WITH the pilot open" >&2; exit 1; }
    new="$APP--$sfx"; state=""
    for _ in $(seq 1 60); do
      state="$(az containerapp revision show -g "$RG" -n "$APP" --revision "$new" --query properties.healthState -o tsv 2>/dev/null | tr -d '\r' || true)"
      [[ "$state" == Healthy ]] && break; sleep 5
    done
    [[ "$state" == Healthy ]] || { rm -rf "$kdir"; echo "STOP: $new is not healthy after 5 minutes; $cur still serves WITH the pilot open" >&2; exit 1; }
    az containerapp revision show -g "$RG" -n "$APP" --revision "$new" --query properties.template -o json > "$kdir/new.json" && python3 -I "$HERE/revision_copy.py" check "$kdir/from.json" "$kdir/new.json" "${KSET[@]}" \
      || { rm -rf "$kdir"; echo "STOP: $new is not an exact copy of $cur with the pilot off, so it gets no traffic; $cur still serves WITH the pilot open" >&2; exit 1; }
    rm -rf "$kdir"
    az containerapp ingress traffic set -g "$RG" -n "$APP" --revision-weight "$new=100" -o none
    now="$(az containerapp show -g "$RG" -n "$APP" --query "properties.configuration.ingress.traffic[?weight==\`100\`] | [0].revisionName" -o tsv | tr -d '\r')"
    [[ "$now" == "$new" ]] || { echo "STOP: traffic did not move to $new (now: ${now:-?})" >&2; exit 1; }
    echo "web: HoloWish pilot OFF on $new, serving 100% (previous: $cur)."
    echo "next, to stop the worker's schedule and its error alerts (clean-up keeps running): APPROVED=yes PILOT=off PROCESSING=off SCHEDULES=yes $0 holowish-worker-deploy <tag>"
    [[ "$failed" == 0 ]] || { echo "STOP: the worker step above failed; run this again" >&2; exit 1; } ;;
  promote)
    # Moves 100% of traffic to ONE ready, healthy revision (the new one after `web`, or the previous one to roll back). Every other
    # revision stays active at 0% (deactivating one is a separate, approved step).
    [[ "${APPROVED:-}" == yes ]] || { echo "STOP: re-run with APPROVED=yes once the owner has approved moving production traffic" >&2; exit 1; }
    [[ "$TAG" =~ ^${APP}--[a-z0-9-]{1,40}$ ]] || { echo "usage: APPROVED=yes $0 promote ${APP}--<suffix>" >&2; exit 2; }
    s="$(az containerapp revision show -g "$RG" -n "$APP" --revision "$TAG" --query "[properties.active, properties.healthState, properties.runningState]" -o tsv 2>/dev/null | tr -d '\r' | tr '\n\t' '  ')"
    read -r act health run _ <<< "$s"
    [[ "$act" == true && "$health" == Healthy && "$run" == Running* ]] || { echo "STOP: $TAG is not active, Healthy and Running (active=${act:-?} health=${health:-?} running=${run:-?}); traffic unchanged" >&2; exit 1; }
    prev="$(az containerapp show -g "$RG" -n "$APP" --query "(properties.configuration.ingress.traffic[?weight==\`100\`] | [0].revisionName) || properties.latestReadyRevisionName" -o tsv | tr -d '\r')"
    # Never lose personalised sharing previews by accident: a revision built before they were on (or a rollback to one) needs an approval.
    if [[ "$TAG" != "$prev" && "${SHARE_PREVIEWS_OFF_APPROVED:-}" != yes ]]; then
      was="$(previews_in "$prev")" && will="$(previews_in "$TAG")" || { echo "STOP: could not compare the sharing-previews setting of ${prev:-?} and $TAG; traffic unchanged. To move anyway (e.g. an urgent rollback): SHARE_PREVIEWS_OFF_APPROVED=yes" >&2; exit 1; }
      [[ "$was" == 0 || "$will" == 1 ]] || { echo "STOP: $TAG has personalised sharing previews OFF, but visitors have them on ($prev); traffic unchanged. Deploy it again with \`web\`, or, if the owner accepts losing previews (e.g. an urgent rollback): SHARE_PREVIEWS_OFF_APPROVED=yes" >&2; exit 1; }
    fi
    az containerapp ingress traffic set -g "$RG" -n "$APP" --revision-weight "$TAG=100" -o none
    now="$(az containerapp show -g "$RG" -n "$APP" --query "properties.configuration.ingress.traffic[?weight==\`100\`] | [0].revisionName" -o tsv | tr -d '\r')"
    [[ "$now" == "$TAG" ]] || { echo "STOP: traffic did not move to $TAG (now: ${now:-?}); check: az containerapp ingress traffic show -g $RG -n $APP" >&2; exit 1; }
    echo "promoted: $TAG serves 100% (previous: ${prev:-?}, still active at 0%). Roll back: APPROVED=yes $0 promote ${prev:-<revision>}"
    echo "once $TAG is verified, retire the previous revision (connection budget): APPROVED=yes $0 retire ${prev:-<revision>}" ;;
  retire|reactivate)
    # Connection budget (P2D §1.3, rule 1): after a verified cut-over the previous web revision is retired (inactive, 0 replicas), so at
    # most two web revisions ever hold database connections. A rollback reactivates it, waits until it is Healthy, promotes it, then
    # retires the faulty revision. Never retires the revision serving traffic.
    [[ "${APPROVED:-}" == yes ]] || { echo "STOP: re-run with APPROVED=yes once the owner has approved this revision change" >&2; exit 1; }
    [[ "$TAG" =~ ^${APP}--[a-z0-9-]{1,40}$ ]] || { echo "usage: APPROVED=yes $0 $MODE ${APP}--<suffix>" >&2; exit 2; }
    serving="$(az containerapp show -g "$RG" -n "$APP" --query "(properties.configuration.ingress.traffic[?weight==\`100\`] | [0].revisionName) || properties.latestReadyRevisionName" -o tsv | tr -d '\r')"
    if [[ "$MODE" == retire ]]; then
      [[ -n "$serving" && "$TAG" != "$serving" ]] || { echo "STOP: $TAG serves traffic (or the serving revision is unknown); promote another revision first" >&2; exit 1; }
      az containerapp revision deactivate -g "$RG" -n "$APP" --revision "$TAG" -o none
      echo "retired: $TAG is inactive (0 replicas, no database connections). $serving keeps 100%. Roll back to it: APPROVED=yes $0 reactivate $TAG"
    else
      az containerapp revision activate -g "$RG" -n "$APP" --revision "$TAG" -o none
      for _ in $(seq 1 30); do
        s="$(az containerapp revision show -g "$RG" -n "$APP" --revision "$TAG" --query "[properties.active, properties.healthState, properties.runningState]" -o tsv 2>/dev/null | tr -d '\r' | tr '\n\t' '  ')"
        read -r act health run _ <<< "$s"
        [[ "$act" == true && "$health" == Healthy && "$run" == Running* ]] && break
        sleep 10
      done
      [[ "$act" == true && "$health" == Healthy && "$run" == Running* ]] || { echo "STOP: $TAG did not become Healthy (active=${act:-?} health=${health:-?}); traffic unchanged on $serving" >&2; exit 1; }
      echo "reactivated: $TAG is Healthy at 0%. Next (approved): APPROVED=yes $0 promote $TAG, then APPROVED=yes $0 retire $serving"
    fi ;;
  app-what-if)
    need_tag; [[ "${ALERTS:-}" == yes ]] && ask_email "Alert email address"; app_params
    # Full ARM template validation first (what-if alone does not reject e.g. a dependsOn on a resource outside the template; PR #38).
    az deployment group validate -g "$RG" -n mawica-production-app "${APP_ARGS[@]}" deployWebApp=true -o none || { echo "STOP: ARM template validation failed" >&2; exit 1; }
    echo "ARM template validation: passed"
    az deployment group what-if -g "$RG" -n mawica-production-app "${APP_ARGS[@]}" deployWebApp=true --no-pretty-print -o json | python3 -I "$STG/whatif-summary.py" ;;
  roles)
    need_tag
    # Fail closed on the inventory: 0 = none of the four exist (first run), 4 = some exist (a rotation), anything else = unverifiable.
    rc=0; python3 -I "$STG/kv_secrets.py" guard-absent "$(kv_url)" "${DB_SECRETS[@]}" >/dev/null || rc=$?
    case "$rc" in
      0) ;;
      4) [[ "${ROTATE:-}" == yes ]] || { echo "STOP: database role secrets exist; re-running would rotate them. After a failed first run use: $0 roles-resume $TAG" >&2; exit 1; } ;;
      *) echo "STOP: could not verify the Key Vault secret inventory; nothing was changed" >&2; exit 1 ;;
    esac
    mirror_postgres; app_params
    # 1) new passwords, connection URLs and grants. The jobs may fail in this same deployment until the new grants are effective.
    deploy_jobs yes || true
    # Never announce (or continue) on the deployment's word: the four secrets must now exist.
    python3 -I "$STG/kv_secrets.py" require "$(kv_url)" "${DB_SECRETS[@]}" >/dev/null || {
      echo "STOP: the database secrets were NOT written; nothing was rotated and no database change was made. Azure said:" >&2
      printf '%s\n' "$DEPLOY_ERR" | tail -c 2000 >&2; exit 1; }
    echo "role passwords, connection URLs and grants written (values never shown)"
    # 2) jobs without new passwords, then the role job.
    jobs_then_role_job ;;
  roles-resume)
    need_tag
    rc=0; python3 -I "$STG/kv_secrets.py" require "$(kv_url)" "${DB_SECRETS[@]}" >/dev/null || rc=$?
    case "$rc" in
      0) ;;
      5) echo "STOP: the database secrets are not all in Key Vault, so there is nothing to resume; run: $0 roles $TAG" >&2; exit 1 ;;
      *) echo "STOP: could not verify the Key Vault secret inventory; nothing was changed" >&2; exit 1 ;;
    esac
    mirror_postgres; app_params; jobs_then_role_job ;;
  migrate)
    need_tag; img="$(digest_ref mawica/migrate "$TAG")"
    az containerapp job update -g "$RG" -n caj-mawica-prd-migrate --image "$img" -o none
    ex="$(az containerapp job start -g "$RG" -n caj-mawica-prd-migrate --query name -o tsv)"
    for _ in $(seq 1 60); do st="$(az containerapp job execution show -g "$RG" -n caj-mawica-prd-migrate --job-execution-name "$ex" --query properties.status -o tsv || true)"; [[ "$st" == Succeeded || "$st" == Failed ]] && break; sleep 10; done
    echo "migration: ${st:-unknown}"; [[ "$st" == Succeeded ]]
    run_role_job ;;   # re-apply grants after the schema changed (as staging's app.sh migrate does)
  web)
    need_tag; [[ "${APPROVED:-}" == yes ]] || { echo "STOP: re-run with APPROVED=yes once the owner has approved this production deployment" >&2; exit 1; }
    [[ "${ALERTS:-}" == yes ]] && ask_email "Alert email address"; app_params
    [[ "${BETA:-}" != yes || "$beta_ready" == true ]] || { echo "STOP: BETA=yes needs the beta-tester-allowlist secret first ($0 beta-allowlist)" >&2; exit 1; }
    [[ "$from" =~ ^[a-z0-9][a-z0-9._+-]*@mail\.mawica\.com$ ]] || { echo "STOP: set EMAIL_FROM_AUTH to a sender on the verified Resend domain (e.g. no-reply@mail.mawica.com)" >&2; exit 1; }
    deploy_web
    unset ALERT_EMAIL ;;
  ops-what-if)
    need_tag; ops_params
    az deployment group validate -g "$RG" -n mawica-production-app "${APP_ARGS[@]}" -o none || { echo "STOP: ARM template validation failed" >&2; exit 1; }
    echo "ARM template validation: passed (deployAdminJob=true, deployWebApp=false)"
    az deployment group what-if -g "$RG" -n mawica-production-app "${APP_ARGS[@]}" --no-pretty-print -o json | python3 -I "$STG/whatif-summary.py" ;;
  ops-deploy)
    need_tag; [[ "${APPROVED:-}" == yes ]] || { echo "STOP: re-run with APPROVED=yes once the owner has approved the operator path (ops-what-if reviewed)" >&2; exit 1; }
    ops_params
    rc=0; DEPLOY_ERR="$(az deployment group create -g "$RG" -n mawica-production-app "${APP_ARGS[@]}" -o none 2>&1 >/dev/null)" || rc=$?
    [[ "$rc" == 0 ]] || { echo "STOP: the operator-path deployment failed. Azure said:" >&2; printf '%s\n' "$DEPLOY_ERR" | tail -c 2000 >&2
      echo "Resources that succeeded are kept; after fixing the cause, re-running this command is safe (no secret is generated)." >&2; exit 1; }
    echo "operator path deployed: job $OPS_JOB (first check: $0 ops -- help)" ;;
  billing-what-if|billing-deploy)
    need_tag
    # PG2A (B3): every billing job and the billing operator job verify the configured live account (MAWICA_STRIPE_LIVE_ACCOUNT) and refuse
    # without it, so billing.json requires it. One value for the whole deployment: STRIPE_LIVE_ACCOUNT if given, else the web app's live
    # billing account; both given and different = STOP. No default and no "none": a billing deployment without the live account is refused.
    web_acct="$(az containerapp show -g "$RG" -n "$APP" --query "properties.template.containers[0].env[?name=='MAWICA_STRIPE_LIVE_ACCOUNT'].value | [0]" -o tsv 2>/dev/null)" \
      || { echo "STOP: could not read the web app's live billing account (az containerapp show $APP)" >&2; exit 1; }
    web_acct="$(tr -d '\r' <<<"$web_acct")"
    bacct="${STRIPE_LIVE_ACCOUNT:-$web_acct}"
    [[ -n "$bacct" && "$bacct" != none ]] || { echo "STOP: billing operations need the live Stripe account id: STRIPE_LIVE_ACCOUNT=acct_... (the web app has none yet)" >&2; exit 1; }
    [[ "$bacct" =~ $ACCT_RE ]] || { echo "STOP: STRIPE_LIVE_ACCOUNT must be the live account id acct_... (16-32 letters or digits)" >&2; exit 1; }
    [[ -z "$web_acct" || "$web_acct" == "$bacct" ]] || { echo "STOP: STRIPE_LIVE_ACCOUNT differs from the web app's live billing account; billing jobs and the web app must verify the same account" >&2; exit 1; }
    echo "billing operations: live account $bacct ($([[ -n "${STRIPE_LIVE_ACCOUNT:-}" ]] && echo given || echo "carried from the web app"))."
    # PG2B (N-1): every billing job references each Key Vault secret in billing.json variables('secretNames') (stripe-secret-key among
    # them), so a missing one would fail at job creation. Fail closed BEFORE validate/what-if/create: the names come from the template
    # itself, and the check lists secret NAMES and ATTRIBUTES (enabled, nbf, exp) through the management API (kv_secrets.py
    # require-usable): a secret that is missing, disabled, expired, not yet valid or has unreadable attributes stops the run. No secret
    # value is ever read (the control plane does not return values).
    breq="$(python3 -I -c 'import json,sys; n=json.load(open(sys.argv[1]))["variables"]["secretNames"]; assert n and all(isinstance(x,str) and x for x in n); print(" ".join(n))' "$HERE/billing.json")" \
      || { echo "STOP: could not read the required secret names from billing.json" >&2; exit 1; }
    [[ -n "$(kv)" ]] || { echo "STOP: no Key Vault in $RG" >&2; exit 1; }
    rc=0; kvout="$(python3 -I "$STG/kv_secrets.py" require-usable "$(kv_url)" $breq 2>&1 >/dev/null)" || rc=$?
    case "$rc" in
      0) echo "Key Vault: the billing jobs' secrets exist and are usable ($breq; names and attributes only, no value read)."
         [[ -z "$kvout" ]] || echo "$kvout" ;;
      5) echo "STOP: billing operations need these Key Vault secrets first: $(tr '\n' ' ' <<<"$kvout")-- store the live key with $0 stripe-secret" >&2; exit 1 ;;
      6) echo "STOP: Key Vault secrets the billing jobs use are not usable: ${kvout#unusable: } -- fix or replace them in Key Vault first; nothing was deployed" >&2; exit 1 ;;
      *) echo "STOP: could not list the Key Vault secrets; nothing was deployed (${kvout:-no detail})" >&2; exit 1 ;;
    esac
    BILLING_ARGS=(--template-file "$HERE/billing.json" --parameters jobsImage="$(digest_ref mawica/jobs "$TAG")" existingSecrets="$(secrets_json)"
      enableSchedules="$([[ "${SCHEDULES:-}" == yes ]] && echo true || echo false)" operatorRegistry="${OPERATOR_REGISTRY:-[]}" stripeLiveAccount="$bacct")
    if [[ "$MODE" == billing-what-if ]]; then
      az deployment group validate -g "$RG" -n mawica-production-billing "${BILLING_ARGS[@]}" -o none || { echo "STOP: ARM template validation failed" >&2; exit 1; }
      echo "ARM template validation: passed (billing.json)"
      az deployment group what-if -g "$RG" -n mawica-production-billing "${BILLING_ARGS[@]}" --no-pretty-print -o json | python3 -I "$STG/whatif-summary.py"
    else
      [[ "${APPROVED:-}" == yes ]] || { echo "STOP: re-run with APPROVED=yes once the owner has approved the billing operations deployment (billing-what-if reviewed)" >&2; exit 1; }
      rc=0; DEPLOY_ERR="$(az deployment group create -g "$RG" -n mawica-production-billing "${BILLING_ARGS[@]}" -o none 2>&1 >/dev/null)" || rc=$?
      [[ "$rc" == 0 ]] || { echo "STOP: the billing deployment failed. Azure said:" >&2; printf '%s\n' "$DEPLOY_ERR" | tail -c 2000 >&2; exit 1; }
      echo "billing operations deployed (schedules: ${SCHEDULES:-no}); first check: $0 billing -- billing refund list"
    fi ;;
  billing)
    set -- "${@:2}"
    if [[ "${1:-}" != "--" ]]; then set -- "${@:2}"; else TAG=""; fi
    [[ "${1:-}" == "--" && $# -gt 1 ]] || { echo "usage: $0 billing [<tag>] -- <operator CLI arguments>" >&2; exit 2; }
    set -- "${@:2}"
    OPS_JOB="caj-mawica-prd-billing-ops"
    # The operator's OWN Entra token (never the job's identity): the CLI verifies signature, tenant, audience, MFA and the registry.
    OPS_OPERATOR_TOKEN="$(az account get-access-token --tenant "$TENANT" --resource "${OPERATOR_TOKEN_AUDIENCE:-https://ossrdbms-aad.database.windows.net}" --query accessToken -o tsv)" \
      || { echo "STOP: could not get your access token (az login --tenant $TENANT, with MFA)" >&2; exit 1; }
    export OPS_OPERATOR_TOKEN
    rc=0; run_ops "$@" || rc=$?; unset OPS_OPERATOR_TOKEN; exit "$rc" ;;
  ops)
    set -- "${@:2}"                                                  # drop the mode
    if [[ "${1:-}" != "--" ]]; then set -- "${@:2}"; else TAG=""; fi # optional image tag
    [[ "${1:-}" == "--" && $# -gt 1 ]] || { echo "usage: $0 ops [<tag>] -- <operator CLI arguments> (see docs/launch/operator-runbook.md)" >&2; exit 2; }
    set -- "${@:2}"
    rc=0; run_ops "$@" || rc=$?; exit "$rc" ;;
  status)
    az containerapp show -g "$RG" -n "$APP" --query "{revision:properties.latestRevisionName, release:properties.template.containers[0].env[?name=='MAWICA_RELEASE'].value | [0], url:properties.configuration.ingress.fqdn, ipRules:length(properties.configuration.ingress.ipSecurityRestrictions || \`[]\`), domain:properties.configuration.ingress.customDomains[0].name}" -o table ;;
  *) echo "usage: $0 preflight|what-if|create|email-secret|turnstile-secret|stripe-secret|stripe-webhook-secret|purchase-allowlist|beta-allowlist|holowish-pilot-account|holowish-worker-what-if|holowish-worker-deploy|holowish-monitoring-what-if|holowish-monitoring-deploy|holowish-kill|app-what-if|promote <revision>|retire <revision>|reactivate <revision>|roles|roles-resume|migrate|web|status|ops-what-if|ops-deploy|billing-what-if|billing-deploy [tag] | ops|billing [tag] -- <args>" >&2; exit 2 ;;
esac
