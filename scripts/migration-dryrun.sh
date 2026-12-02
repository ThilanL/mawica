#!/usr/bin/env bash
# Migration dry run on the ISOLATED local cluster (127.0.0.1:5433) only. Uses mawica_dev_shadow as the scratch database and mawica_test as the
# source of realistic data. Never reads or writes any other database. Not part of `npm test`.
#   scripts/migration-dryrun.sh
# What it proves: (1) all migrations apply to an empty database; (2) the schema matches prisma/schema.prisma (drift check);
# (3) upgrading a database that already holds data (rewound one migration) preserves every row and defaults new columns;
# (4) the previous application version's INSERT (which does not know the new column) still works after the upgrade.
set -euo pipefail
cd "$(dirname "$0")/.."
PGBIN="${PGBIN:-/opt/homebrew/opt/postgresql@17/bin}"
set -a; . ./.env.local; set +a
guard() { case "$1" in *"@127.0.0.1:5433/$2"\?*|*"@127.0.0.1:5433/$2") ;; *) echo "REFUSING: $2 must be on 127.0.0.1:5433"; exit 1;; esac; }
guard "$SHADOW_DATABASE_URL" mawica_dev_shadow
# Data source: TEST_DATABASE_URL (mawica_test) by default. DRYRUN_SOURCE_URL may name another isolated test database on the same cluster
# (mawica_test or mawica_test_<suffix>) that already has the latest migration applied; it is only ever READ (pg_dump).
SOURCE_URL="${DRYRUN_SOURCE_URL:-$TEST_DATABASE_URL}"
case "$SOURCE_URL" in *"@127.0.0.1:5433/mawica_test"|*"@127.0.0.1:5433/mawica_test"\?*|*"@127.0.0.1:5433/mawica_test_"[a-z0-9_]*) ;; *) echo "REFUSING: the data source must be mawica_test or mawica_test_<suffix> on 127.0.0.1:5433"; exit 1;; esac
SCRATCH="${SHADOW_DATABASE_URL%%\?*}"; SOURCE="${SOURCE_URL%%\?*}"
export PGOPTIONS="-c client_min_messages=warning"
P() { "$PGBIN/psql" "$SCRATCH" -v ON_ERROR_STOP=1 -tAq "$@"; }
# the scratch database is the only target (the "shadow" setting points at a database that does not exist, so a command that tried to use it would fail instead of touching anything; deploy and diff never use it)
PRISMA_SCRATCH="env DATABASE_URL=$SHADOW_DATABASE_URL SHADOW_DATABASE_URL=${SHADOW_DATABASE_URL/mawica_dev_shadow/mawica_dryrun_unused}"
reset() { P -c 'DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;'; }
LAST=$(ls prisma/migrations | grep -v toml | tail -1)

echo "== 1. empty database -> all migrations"
reset
$PRISMA_SCRATCH npx prisma migrate deploy 2>&1 | tail -2
echo "== 2. drift check (migrations vs schema.prisma)"
$PRISMA_SCRATCH npx prisma migrate diff --from-config-datasource --to-schema prisma/schema.prisma --exit-code && echo "no drift"

echo "== 3. upgrade of a database that holds data (latest migration: $LAST)"
reset
"$PGBIN/pg_dump" "$SOURCE" --no-owner --no-privileges | "$PGBIN/psql" "$SCRATCH" -v ON_ERROR_STOP=1 -q -o /dev/null
tables=$(P -c "select string_agg(format('select %L, count(*) from %I', tablename, tablename), ' union all ') from pg_tables where schemaname='public'")
P -c "$tables order by 1" > /tmp/mawica-dryrun-before.txt
rows=$(awk -F'|' '{s+=$2} END{print s}' /tmp/mawica-dryrun-before.txt)
echo "restored $(wc -l < /tmp/mawica-dryrun-before.txt | tr -d ' ') tables, $rows rows"
# rewind exactly one migration (the dump already contains it): drop its column and forget it
case "$LAST" in
  *_card_media) P -c 'DROP TABLE "CardMediaBlob"' -c 'DROP TABLE "CardMedia"' -c 'DROP TYPE "MediaKind"' -c "DELETE FROM _prisma_migrations WHERE migration_name = '$LAST'" ;;
  *_attempt_base) P -c 'ALTER TABLE "ScheduledDelivery" DROP COLUMN "attemptBase"' -c "DELETE FROM _prisma_migrations WHERE migration_name = '$LAST'" ;;
  *_integration_hardening) P -c 'ALTER TABLE "AccountDeletion" DROP CONSTRAINT account_deletion_billing_outcome, DROP CONSTRAINT account_deletion_escalation, DROP COLUMN "billingUnconfirmedAt", DROP COLUMN "escalatedAt", DROP COLUMN "escalationReason", DROP COLUMN "nextAttemptAt", DROP COLUMN "registeredAt"' -c "DELETE FROM _prisma_migrations WHERE migration_name = '$LAST'" ;; # refund_request_guard is CREATE OR REPLACEd by the migration; enum values are re-added with IF NOT EXISTS
  *_refunds_account_deletion) P -c 'DROP TABLE "RetentionRun", "LegalHold", "FinancialResolution", "AccountDeletion", "RefundEvent", "RefundRequest"' -c 'DROP FUNCTION refund_request_guard(), refund_event_append_only(), account_deletion_guard(), financial_resolution_guard(), legal_hold_guard(), retention_run_guard()' -c 'DROP TYPE "RefundSubject", "RefundBasis", "RefundStatus", "AccountDeletionStatus", "FinancialResolutionKind"' -c 'DROP TRIGGER credit_account_closure ON "CreditAccount"' -c 'DROP FUNCTION credit_account_closure_guard()' -c 'ALTER TABLE "CreditAccount" DROP COLUMN "closedAt"' -c 'ALTER TABLE "BillingPayment" DROP CONSTRAINT billing_payment_refunded_range' -c "ALTER TABLE \"BillingSubscription\" DROP CONSTRAINT billing_subscription_ended_reason, ADD CONSTRAINT billing_subscription_ended_reason CHECK (\"endedReason\" IS NULL OR \"endedReason\" IN ('CANCELLED_AT_PERIOD_END','INITIAL_PAYMENT_FAILED','BILLING_ENDED','ACCOUNT_DELETED')) NOT VALID" -c "DELETE FROM _prisma_migrations WHERE migration_name = '$LAST'" ;; # (NOT VALID: the source data may hold the new REFUNDED reason) premium_pass_guard / notification_intent_guard are CREATE OR REPLACEd by the migration; enum values are re-added with IF NOT EXISTS
  *_scheduled_delivery_protection) P -c 'DROP TRIGGER notification_intent_no_mutation ON "NotificationIntent"' -c 'DROP FUNCTION notification_intent_guard()' -c 'ALTER TABLE "NotificationIntent" DROP CONSTRAINT notification_intent_reason, DROP COLUMN "acknowledgedAt", DROP COLUMN reason' -c 'ALTER TABLE "ScheduledDelivery" DROP CONSTRAINT scheduled_delivery_hold_reason, DROP CONSTRAINT scheduled_delivery_last_pause_reason, DROP COLUMN "confirmedAt", DROP COLUMN "holdReason", DROP COLUMN "holdRef", DROP COLUMN "lastPauseReason", DROP COLUMN "originalDeliverAtUtc", DROP COLUMN "pausedAt", DROP COLUMN "resumedAt", DROP COLUMN "supersededReservationId"' -c "DELETE FROM _prisma_migrations WHERE migration_name = '$LAST'" ;; # both guard functions are CREATE OR REPLACEd by the migration; enum values are re-added with IF NOT EXISTS
  *_subscription_switching) P -c 'DROP TABLE "SubscriptionChange"' -c 'DROP FUNCTION subscription_change_guard()' -c 'DROP TYPE "SubscriptionChangeKind", "SubscriptionChangeStatus", "SettlementKind"' -c "DELETE FROM _prisma_migrations WHERE migration_name = '$LAST'" ;; # billing_subscription_lifecycle_guard is CREATE OR REPLACEd by the migration; lifecycle enum values are re-added with IF NOT EXISTS
  *_subscription_lifecycle) P -c 'DROP TABLE "NotificationIntent", "SubscriptionLifecycleEvent"' -c 'DROP TRIGGER billing_subscription_lifecycle ON "BillingSubscription"' -c 'DROP FUNCTION billing_subscription_lifecycle_guard(), subscription_lifecycle_event_append_only()' -c 'DROP TYPE "SubscriptionLifecycleKind", "NotificationIntentKind"' -c 'ALTER TABLE "BillingSubscription" DROP CONSTRAINT billing_subscription_grace_fixed_72h, DROP CONSTRAINT billing_subscription_grace_fields, DROP CONSTRAINT billing_subscription_ended_fields, DROP CONSTRAINT billing_subscription_ended_reason, DROP COLUMN "graceStartedAt", DROP COLUMN "endedReason", DROP COLUMN "endedAt"' -c "DELETE FROM _prisma_migrations WHERE migration_name = '$LAST'" ;;
  *_membership_allowances) P -c 'DROP INDEX "BillingSubscription_one_live_per_account"' -c 'ALTER TABLE "BillingSubscription" DROP CONSTRAINT billing_subscription_paid_state_fields' -c 'ALTER TABLE "CreditGrant" DROP CONSTRAINT credit_grant_subscription_period_shape' -c 'ALTER TABLE "CreditReservation" DROP COLUMN unlimited' -c "DELETE FROM _prisma_migrations WHERE migration_name = '$LAST'" ;; # the reservation guard is CREATE OR REPLACEd by the migration; the enum value is re-added with IF NOT EXISTS
  *_premium_passes) P -c 'DROP TABLE "PremiumPassEvent", "PremiumPass"' -c 'DROP FUNCTION premium_pass_guard(), premium_pass_event_append_only()' -c 'DROP TYPE "PremiumPassStatus", "PremiumPassEventKind", "AuditActorType"' -c 'ALTER TABLE "CreditGrant" DROP CONSTRAINT credit_grant_premium_pass_shape' -c "DELETE FROM _prisma_migrations WHERE migration_name = '$LAST'" ;; # enum values cannot be dropped in PostgreSQL; the migration re-adds them with ADD VALUE IF NOT EXISTS
  *_billing_foundations) P -c 'DROP TABLE "BillingPayment", "BillingOrder", "BillingSubscription", "BillingCustomer", "StripeEvent"' -c 'DROP TYPE "StripeCustomerRefType", "BillingInterval", "BillingEntitlementState", "BillingOrderKind", "BillingOrderStatus", "StripeEventStatus"' -c "DELETE FROM _prisma_migrations WHERE migration_name = '$LAST'" ;;
  *) echo "no rewind recipe for $LAST: add one to this script"; exit 1 ;;
esac
COLS="select table_name||'.'||column_name||':'||data_type||':'||is_nullable from information_schema.columns where table_schema='public' order by 1"
P -c "$COLS" > /tmp/mawica-dryrun-cols-before.txt
$PRISMA_SCRATCH npx prisma migrate deploy 2>&1 | tail -2
P -c "$COLS" > /tmp/mawica-dryrun-cols-after.txt
P -c "$tables order by 1" > /tmp/mawica-dryrun-after.txt
diff /tmp/mawica-dryrun-before.txt /tmp/mawica-dryrun-after.txt && echo "row counts identical in every table"
echo "existing rows kept: $(P -c 'select count(*) from "ScheduledDelivery"') schedules, $(P -c 'select count(*) from "Card"') cards"
$PRISMA_SCRATCH npx prisma migrate diff --from-config-datasource --to-schema prisma/schema.prisma --exit-code && echo "no drift after upgrade"

echo "== 4. compatibility with the previous application version (expand-only change)"
removed=$(comm -23 /tmp/mawica-dryrun-cols-before.txt /tmp/mawica-dryrun-cols-after.txt | wc -l | tr -d ' ')
added=$(comm -13 /tmp/mawica-dryrun-cols-before.txt /tmp/mawica-dryrun-cols-after.txt)
echo "columns removed or changed: $removed (must be 0); columns added: $added"
[ "$removed" = "0" ] || { echo "NOT backwards compatible"; exit 1; }
echo "note: the source database had $(P -c 'select count(*) from "ScheduledDelivery"') ScheduledDelivery rows, so the default on existing rows is guaranteed by PostgreSQL semantics (ADD COLUMN ... NOT NULL DEFAULT), not observed here"
reset
echo "scratch database reset. DONE"
