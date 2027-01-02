"""D1396 drift check: the repo's migrations must rebuild v_healthkit_sleep_nightly exactly.

Uses only a disposable database inside the local jgle-test-db container (never prod).
For pending migration 016 (not yet applied to live), this checks TWO contracts:
  1. Chain through 015 equals the untouched live snapshot (v_healthkit_sleep_nightly.live.txt).
  2. Chain through 016 (capped at 016 by name) equals v_healthkit_sleep_nightly.016.expected.txt.
Real drift at either stage exits 1.

Refresh the live snapshot only from a fresh live read:
  SELECT pg_get_viewdef('public.v_healthkit_sleep_nightly'::regclass, true)

After 016 is applied to the live database:
  1. Refresh v_healthkit_sleep_nightly.live.txt from live pg_get_viewdef().
  2. Remove the pending<=016 snapshot/branch so the full chain is compared to live.txt.
For a later migration 017 added before 016 is applied:
  1. Add its own expected snapshot and explicit chain cap rather than altering live.txt.
"""
import argparse
import difflib
from pathlib import Path
import re
import subprocess
import sys
import uuid

ROOT = Path(__file__).resolve().parents[2]
LIVE_SNAPSHOT = ROOT / "supabase/tests/snapshots/v_healthkit_sleep_nightly.live.txt"
PENDING_016_SNAPSHOT = ROOT / "supabase/tests/snapshots/v_healthkit_sleep_nightly.016.expected.txt"
SCHEMA = ROOT / "docs/destructive-paths-review-2026-09-13-schema.sql"
VIEW_DDL = re.compile(
    r"^\s*(CREATE\s+(OR\s+REPLACE\s+)?|ALTER\s+|DROP\s+)VIEW\s+(IF\s+EXISTS\s+)?public\.v_healthkit_sleep_nightly\b",
    re.I | re.M)
DOCKER = ["docker", "exec", "-i", "jgle-test-db"]


def run(args, sql=None):
    result = subprocess.run(args, input=sql, text=True, capture_output=True)
    if result.returncode:
        raise RuntimeError(result.stderr)
    return result.stdout


def _check_chain(chain, snapshot_path, label):
    database = "h4a_sleepview_" + uuid.uuid4().hex[:12]
    run(DOCKER + ["createdb", "-U", "postgres", database])
    psql = DOCKER + ["psql", "-U", "postgres", "-d", database, "-XAtq", "-v", "ON_ERROR_STOP=1"]
    try:
        run(psql, SCHEMA.read_text())
        for path in chain:
            run(psql, path.read_text())
        built = run(psql, "SELECT pg_get_viewdef('public.v_healthkit_sleep_nightly'::regclass, true);")
        columns = run(psql, "SELECT string_agg(attname||':'||format_type(atttypid,atttypmod), ',' ORDER BY attnum) "
                            "FROM pg_attribute WHERE attrelid='public.v_healthkit_sleep_nightly'::regclass AND attnum>0;")
    finally:
        run(DOCKER + ["dropdb", "-U", "postgres", "--if-exists", database])
    expected = snapshot_path.read_text()
    if built.rstrip("\n") != expected.rstrip("\n"):
        sys.stdout.writelines(difflib.unified_diff(
            expected.splitlines(True), built.splitlines(True), f"{label} snapshot", "repo rebuild"))
        print(f"FAIL [{label}]: repo rebuild differs from snapshot (columns: {columns.strip()})")
        return 1
    print(f"PASS [{label}]: repo rebuild equals snapshot byte-for-byte (columns: {columns.strip()})")
    return 0


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--migrations-dir", type=Path, default=ROOT / "supabase/migrations")
    args = parser.parse_args()
    chain = sorted(p for p in args.migrations_dir.glob("*.sql") if VIEW_DDL.search(p.read_text()))
    assert chain, "no migration defines v_healthkit_sleep_nightly"
    live_chain = [p for p in chain if p.name < "016_"]
    pending_chain = [p for p in chain if p.name <= "016_sleep_noon_cutoff.sql"]
    later = [p for p in chain if p.name > "016_sleep_noon_cutoff.sql"]
    if later:
        names = ", ".join(p.name for p in later)
        print(f"FAIL: migrations newer than 016 touch v_healthkit_sleep_nightly with no expected snapshot: {names}")
        return 1
    print("live chain (<=015):", ", ".join(p.name for p in live_chain))
    print("pending chain (<=016):", ", ".join(p.name for p in pending_chain))
    rc1 = _check_chain(live_chain, LIVE_SNAPSHOT, "live<=015")
    rc2 = _check_chain(pending_chain, PENDING_016_SNAPSHOT, "pending<=016")
    return 1 if (rc1 or rc2) else 0


if __name__ == "__main__":
    sys.exit(main())
