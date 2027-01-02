"""D1396 drift check: the repo's migrations must rebuild v_healthkit_sleep_nightly exactly.

Uses only a disposable database inside the local jgle-test-db container (never prod).
The migration chain through 016 (what is applied to live) must equal the live snapshot
(v_healthkit_sleep_nightly.live.txt). The full chain, including 017 which is not applied live
yet, must equal v_healthkit_sleep_nightly.017.txt. Any difference exits 1.

Refresh the live snapshot only from a fresh live read (last: 2027-01-02, after migration 016):
  SELECT pg_get_viewdef('public.v_healthkit_sleep_nightly'::regclass, true)

A later migration that changes the view fails here until it is applied to live. To merge it
first, add its own expected snapshot and an explicit chain cap rather than altering live.txt.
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
PENDING_SNAPSHOT = ROOT / "supabase/tests/snapshots/v_healthkit_sleep_nightly.017.txt"
LAST_LIVE_MIGRATION = "016"
SCHEMA = ROOT /"docs/destructive-paths-review-2026-09-13-schema.sql"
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
    print("chain:", ", ".join(p.name for p in chain))
    live_chain = [p for p in chain if p.name.split("_")[0] <= LAST_LIVE_MIGRATION]
    failed = _check_chain(live_chain, LIVE_SNAPSHOT, "live")
    return _check_chain(chain, PENDING_SNAPSHOT, "017 pending") or failed


if __name__ == "__main__":
    sys.exit(main())
