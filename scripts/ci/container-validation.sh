#!/usr/bin/env bash
# PG2D container validation (CI only; owner-approved 17 Dec 2026). Builds the shipped images (runner, jobs, migrate) and the previous
# release's images, then proves on the CI service database (isolated, throwaway):
#   - target identity: each tag is the image its scanner and tests think it is;
#   - migration in containers: previous migrate image → schema at the previous release; new migrate image applies exactly the new
#     migration(s), or reports a no-op when this commit adds none (migration-outcome.sh); re-running it is a no-op;
#   - the minimised jobs image: every scheduled job entry point, the operator CLI, Prisma Client, financial audit, refund and dispute
#     processing from fake Stripe objects (tests/container/jobs-smoke.mts), fail-closed configuration, payment gates;
#   - the web image starts and its health endpoint reports the database;
#   - the previous web and jobs images still work on the migrated schema (image rollback without a database rollback);
#   - before/after sizes, dependency counts and timings (printed and written to the run summary; no values that are secrets).
# No Stripe call (no Stripe key is ever given), no cloud access.
#   usage: scripts/ci/container-validation.sh <previous-release-commit>
set -euo pipefail
PREV="${1:?previous release commit}"
PGURL_BASE="postgresql://mawica_app:ci_only_password@127.0.0.1:5433"
DB=mawica_container_ci
URL="$PGURL_BASE/$DB?schema=public"
export PGPASSWORD=ci_only_password
SITE=http://localhost:3000
SUMMARY="${GITHUB_STEP_SUMMARY:-/dev/stdout}"
fail() { echo "CONTAINER VALIDATION FAILED: $*"; exit 1; }
t0() { date +%s; }
psqlq() { psql -h 127.0.0.1 -p 5433 -U mawica_app -d "$DB" -Atc "$1"; }
run() { docker run --rm --network host "$@"; }

# ------------------------------------------------------------------ build
declare -A BUILD_S
build() { local tag=$1; shift; local s; s=$(t0); docker build -q "$@" -t "$tag" >/dev/null; BUILD_S[$tag]=$(( $(t0) - s )); }
build mawica-new-runner --target runner --build-arg NEXT_PUBLIC_SITE_URL=$SITE .
build mawica-new-jobs --target jobs .
build mawica-new-migrate --target migrate .
git fetch -q --depth=1 origin "$PREV"
git worktree add -q --detach /tmp/prev FETCH_HEAD
( cd /tmp/prev && git lfs pull ) # the previous Dockerfile also refuses pointer files
build mawica-prev-runner --target runner --build-arg NEXT_PUBLIC_SITE_URL=$SITE /tmp/prev
build mawica-prev-jobs --target jobs /tmp/prev
build mawica-prev-migrate --target migrate /tmp/prev

# ------------------------------------------------------------------ target identity
in_img() { docker run --rm --entrypoint sh "$1" -c "$2"; }
in_img mawica-new-runner 'test -f /app/server.js && test ! -d /app/node_modules/prisma && test ! -e /app/node_modules/.bin/tsx' || fail "runner identity"
in_img mawica-new-jobs 'test -x /app/node_modules/.bin/tsx && test -f /app/scripts/billing-job.mts && test -d /app/src/generated/prisma && test ! -d /app/node_modules/prisma && test ! -d /app/node_modules/next && test ! -d /app/node_modules/vitest && test ! -d /app/node_modules/typescript && test ! -f /app/server.js' || fail "jobs identity / dependency tree"
in_img mawica-new-migrate 'test -e /app/node_modules/.bin/prisma && test -d /app/prisma/migrations && test ! -e /app/node_modules/.bin/tsx && test ! -d /app/node_modules/next && test ! -d /app/node_modules/stripe && test ! -d /app/src/modules' || fail "migrate identity / dependency tree"
echo "target identity: ok"

# ------------------------------------------------------------------ migration in containers (previous → new)
psql -h 127.0.0.1 -p 5433 -U mawica_app -d postgres -qc "DROP DATABASE IF EXISTS $DB" -c "CREATE DATABASE $DB"
run -e DATABASE_URL="$URL" mawica-prev-migrate >/tmp/prev-migrate.log 2>&1 || { cat /tmp/prev-migrate.log; fail "previous migrate image"; }
APPLIED='select migration_name from "_prisma_migrations" where finished_at is not null and rolled_back_at is null'
psqlq "$APPLIED" >/tmp/prev-applied.txt
PREV_N=$(psqlq 'select count(*) from "_prisma_migrations" where finished_at is not null')
# the previous jobs image writes real rows on the previous schema
run -e DATABASE_URL="$URL" -e NODE_ENV=test -e RATE_LIMIT_SALT=container-ci-only-salt-000000 mawica-prev-jobs \
  node_modules/.bin/tsx --conditions=react-server scripts/billing-job.mts deletion-resume >/tmp/prev-job.log 2>&1 || { cat /tmp/prev-job.log; fail "previous jobs image on the previous schema"; }
BEFORE=$(psqlq 'select count(*) from "BillingJobRun"')
s=$(t0); run -e DATABASE_URL="$URL" mawica-new-migrate >/tmp/new-migrate.log 2>&1 || { cat /tmp/new-migrate.log; fail "new migrate image"; }; MIGRATE_S=$(( $(t0) - s ))
psqlq "$APPLIED" >/tmp/new-applied.txt
ADDED=$(bash scripts/ci/migration-outcome.sh /tmp/prev/prisma/migrations prisma/migrations /tmp/prev-applied.txt /tmp/new-applied.txt /tmp/new-migrate.log) || { cat /tmp/new-migrate.log; fail "migration outcome"; }
NEW_N=$(psqlq 'select count(*) from "_prisma_migrations" where finished_at is not null')
AFTER=$(psqlq 'select count(*) from "BillingJobRun"')
[ "$AFTER" = "$BEFORE" ] || fail "existing rows changed by the migration ($BEFORE → $AFTER)"
run -e DATABASE_URL="$URL" mawica-new-migrate >/tmp/new-migrate2.log 2>&1 || fail "migrate re-run"
grep -qi "no pending migrations" /tmp/new-migrate2.log || { cat /tmp/new-migrate2.log; fail "migrate re-run is not a no-op"; }
echo "migration: previous image → $PREV_N migrations; new image → $NEW_N ($ADDED new; rows kept: $AFTER); re-run no-op"

# ------------------------------------------------------------------ new jobs image
JOBENV=(-e DATABASE_URL="$URL" -e NODE_ENV=test -e RATE_LIMIT_SALT=container-ci-only-salt-000000)
TSX=(node_modules/.bin/tsx --conditions=react-server)
s=$(t0); out=$(run "${JOBENV[@]}" mawica-new-jobs "${TSX[@]}" scripts/billing-job.mts deletion-resume); JOB_S=$(( $(t0) - s ))
echo "$out" | grep -q '"event":"billing_job".*"status":"SUCCEEDED"' || { echo "$out"; fail "deletion-resume"; }
echo "$out" | grep -q '"event":"billing_monitor"' || fail "deletion-resume monitor line"
for args in "scripts/billing-reconcile.mts --scheduled" "scripts/billing-job.mts finance-report"; do
  set +e; out=$(run "${JOBENV[@]}" mawica-new-jobs "${TSX[@]}" $args); rc=$?; set -e
  [ "$rc" = 2 ] && echo "$out" | grep -q '"status":"REFUSED","errorCode":"LOCAL_KEY"' || { echo "$out"; fail "$args must fail closed without a sandbox key (rc=$rc)"; }
done
set +e; out=$(run -e DATABASE_URL="$URL" -e RATE_LIMIT_SALT=x-container-ci-only-salt mawica-new-jobs "${TSX[@]}" scripts/billing-job.mts deletion-resume); rc=$?; set -e
[ "$rc" = 2 ] && echo "$out" | grep -q '"errorCode":"PRODUCTION_BUILD"' || { echo "$out"; fail "the image's production NODE_ENV without a deploy environment must refuse (rc=$rc)"; }
out=$(run "${JOBENV[@]}" mawica-new-jobs "${TSX[@]}" scripts/ops.mts help) || fail "operator CLI"
echo "$out" | grep -q "Mawica operator CLI" || fail "operator CLI help"
run "${JOBENV[@]}" -v "$PWD/tests/container:/app/tests-container:ro" mawica-new-jobs "${TSX[@]}" tests-container/jobs-smoke.mts | tee /tmp/smoke.log | grep container_smoke_summary
grep -q '"failed":0' /tmp/smoke.log || { cat /tmp/smoke.log; fail "jobs smoke"; }
echo "jobs image: entry points, operator CLI and smoke checks ok"

# ------------------------------------------------------------------ web images (new, then previous on the migrated schema)
web_check() { # $1 image, $2 port → seconds to healthy
  local cid s; s=$(t0)
  cid=$(docker run -d --network host -e PORT="$2" -e DATABASE_URL="$URL" -e BETTER_AUTH_SECRET=ci-only-dummy-secret-ci-only-dummy-secret-0000 \
    -e WELCOME_PEPPER=ci-only-dummy-pepper-ci-only-dummy-pepper-00 -e RATE_LIMIT_SALT=ci-only-dummy-salt-ci-only -e NEXT_PUBLIC_SITE_URL=$SITE \
    -e BETTER_AUTH_URL=$SITE -e TRUSTED_PROXY_HOPS=1 -e EMAIL_DELIVERY_ENABLED=0 -e MAWICA_ENV=local "$1")
  for _ in $(seq 1 60); do
    if curl -fsS "http://127.0.0.1:$2/api/health" 2>/dev/null | grep -q '"status":"ok"'; then docker rm -f "$cid" >/dev/null; echo $(( $(t0) - s )); return 0; fi
    sleep 1
  done
  docker logs "$cid" 2>&1 | tail -20; docker rm -f "$cid" >/dev/null; return 1
}
WEB_S=$(web_check mawica-new-runner 8080) || fail "new web image health"
PREV_WEB_S=$(web_check mawica-prev-runner 8081) || fail "previous web image on the migrated schema"
out=$(run "${JOBENV[@]}" mawica-prev-jobs "${TSX[@]}" scripts/billing-job.mts deletion-resume) || fail "previous jobs image on the migrated schema"
echo "$out" | grep -q '"status":"SUCCEEDED"' || fail "previous jobs image result"
echo "web: new healthy in ${WEB_S}s; previous image healthy on the migrated schema in ${PREV_WEB_S}s; previous jobs image ok"

# ------------------------------------------------------------------ sizes, dependency counts, timings
size() { docker image inspect --format '{{.Size}}' "$1"; }
gz() { docker save "$1" | gzip -1 | wc -c; }
pkgs() { docker run --rm --entrypoint node -v "$PWD/tests/container:/c:ro" "$1" /c/count-packages.mjs /app/node_modules 2>/dev/null || echo 0; }
mb() { awk -v b="$1" 'BEGIN { printf "%.0f MB", b / 1000000 }'; }
{
  echo "### Container images: previous release ($PREV) → this commit"
  echo "| Image | Uncompressed | Compressed (gzip -1) | npm packages | Build (s) |"
  echo "|---|---|---|---|---|"
  for t in runner jobs migrate; do
    echo "| $t (previous) | $(mb "$(size mawica-prev-$t)") | $(mb "$(gz mawica-prev-$t)") | $(pkgs mawica-prev-$t) | ${BUILD_S[mawica-prev-$t]} |"
    echo "| $t (this commit) | $(mb "$(size mawica-new-$t)") | $(mb "$(gz mawica-new-$t)") | $(pkgs mawica-new-$t) | ${BUILD_S[mawica-new-$t]} |"
  done
  echo ""
  echo "Timings: migration ${MIGRATE_S}s; deletion-resume run ${JOB_S}s (container start included); web healthy ${WEB_S}s (previous image ${PREV_WEB_S}s)."
  echo "Migrations: previous image $PREV_N, this commit $NEW_N; existing rows kept; re-run is a no-op."
} | tee -a "$SUMMARY"
echo "CONTAINER VALIDATION PASSED"
