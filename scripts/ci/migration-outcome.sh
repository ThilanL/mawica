#!/usr/bin/env bash
# Decides whether the migrate images did exactly what the two releases' migration folders say (used by container-validation.sh; tested in
# tests/pg2d-container-images.test.ts). A release may add no migration: then the new image must report a no-op. A release that adds some
# must really apply them. Either way the database must hold exactly each release's migrations, by name.
#   usage: migration-outcome.sh <previous migrations dir> <new migrations dir> <names applied by the previous image> <names applied now> <new image's log>
#   The two name files hold one finished migration per line. Prints the number of new migrations; exit 1 with the reason otherwise.
set -euo pipefail
export LC_ALL=C
bad() { echo "$*" >&2; exit 1; }
[ $# = 5 ] || bad "usage: migration-outcome.sh <previous dir> <new dir> <previous names> <new names> <new log>"
in_dir() { local f; for f in "$1"/*/migration.sql; do [ -f "$f" ] || bad "no migrations in $1"; basename "$(dirname "$f")"; done | sort; }
prev="$(in_dir "$1")"; new="$(in_dir "$2")"
[ "$(sort "$3")" = "$prev" ] || bad "the previous image did not apply exactly the previous release's migrations"
gone="$(comm -23 <(echo "$prev") <(echo "$new"))"
[ -z "$gone" ] || bad "a migration of the previous release is missing: $gone"
[ "$(sort "$4")" = "$new" ] || bad "the new image did not apply exactly this commit's migrations"
added="$(comm -13 <(echo "$prev") <(echo "$new") | grep -c . || true)"
if [ "$added" -gt 0 ]; then
  grep -q "successfully applied" "$5" || bad "no migration applied, but this commit adds $added"
else
  grep -qi "no pending migrations" "$5" || bad "this commit adds no migration, but the new image did not report a no-op"
fi
echo "$added"
