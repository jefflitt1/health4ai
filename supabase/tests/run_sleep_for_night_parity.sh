#!/usr/bin/env bash
# Runs the sleep_for_night parity test against the LOCAL jgle-test-db only (never prod).
# Splices migration 016 (both view and function) into the test with public.* rewritten to the
# scratch schema and role GRANT/REVOKE lines stripped.
set -euo pipefail
cd "$(dirname "$0")/../.."
mig=supabase/migrations/016_sleep_noon_cutoff.sql
out=$(mktemp -t sleep_parity.XXXXXX).sql
fnf=$(mktemp -t sleep_parity_fn.XXXXXX)
trap 'rm -f "$out" "$fnf"' EXIT
sed -e 's/public\.healthkit_metrics/h4ai_parity.healthkit_metrics/g' \
    -e 's/public\.v_healthkit_sleep_nightly/h4ai_parity.v_healthkit_sleep_nightly/g' \
    -e 's/public\.healthkit_sleep_for_night/h4ai_parity.healthkit_sleep_for_night/g' \
    -e 's/SET search_path = public, pg_temp/SET search_path = h4ai_parity, pg_temp/' \
    -e '/^REVOKE /d' -e '/^GRANT /d' "$mig" > "$fnf"
sed -e "/^-- @@MIGRATION016@@/{r $fnf" -e 'd' -e '}' supabase/tests/sleep_for_night_parity.test.sql > "$out"
JGLE_DB_PURPOSE=test ~/jgle-systems/bin/jgle-test-db query -f "$out"
