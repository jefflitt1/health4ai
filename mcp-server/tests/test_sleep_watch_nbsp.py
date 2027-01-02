"""Apple Watch names carry a no-break space (U+00A0): migration 017 and the MCP must match them.

Same disposable local jgle-test-db and helpers as test_sleep_noon_cutoff.py; synthetic 2099 data only.
"""
from __future__ import annotations

import uuid

import test_sleep_noon_cutoff as base

NBSP_WATCH = "Synthetic Apple\u00a0Watch"
PLAIN_WATCH = "Synthetic Apple Watch"

MIGRATION_CHAIN = [
    "014_healthkit_sleep_for_night.sql",
    "015_sleep_nightly_view_live_definition.sql",
    "016_sleep_noon_cutoff.sql",
    "017_sleep_watch_nbsp.sql",
]

EVENTS = [
    # Watch-only night, with an Awake inside the Core block.
    ("nbsp-only", 3.0, NBSP_WATCH, "2099-05-01 23:00:00-04", "2099-05-02 01:00:00-04"),
    ("nbsp-only", 2.0, NBSP_WATCH, "2099-05-01 23:30:00-04", "2099-05-01 23:50:00-04"),
    ("nbsp-only", 4.0, NBSP_WATCH, "2099-05-02 01:00:00-04", "2099-05-02 02:00:00-04"),
    # Oura still outranks a Watch that has more sleep.
    ("oura-and-nbsp", 3.0, "Oura Ring", "2099-05-03 23:00:00-04", "2099-05-04 00:00:00-04"),
    ("oura-and-nbsp", 3.0, NBSP_WATCH, "2099-05-03 22:00:00-04", "2099-05-04 05:00:00-04"),
    # Plain-space names keep working.
    ("plain", 5.0, PLAIN_WATCH, "2099-05-05 23:00:00-04", "2099-05-06 00:30:00-04"),
]
NIGHTS = ["2099-05-01", "2099-05-03", "2099-05-05"]


def test_view_and_function_match_watch_names_with_a_no_break_space(monkeypatch):
    base._require_test_db()
    monkeypatch.setattr(base, "SYNTHETIC_EVENTS", EVENTS)
    monkeypatch.setattr(base, "CHECK_NIGHTS", NIGHTS)
    view_rows, rpc_rows, _ = base._with_temp_db(MIGRATION_CHAIN)
    assert view_rows == {
        "2099-05-01": (2.67, 60.0, 0.0, 3, NBSP_WATCH),  # raw name returned unchanged
        "2099-05-03": (1.00, 0.0, 0.0, 1, "Oura Ring"),
        "2099-05-05": (1.50, 0.0, 90.0, 1, PLAIN_WATCH),
    }
    assert rpc_rows == {night: (v[0], v[1], v[2], v[4]) for night, v in view_rows.items()}
    assert view_rows == base._mcp_expected()


def test_017_keeps_grants(monkeypatch):
    base._require_test_db()
    # _with_temp_db's grant probe reads the night of 2099-10-01.
    monkeypatch.setattr(base, "SYNTHETIC_EVENTS", [
        ("grant", 3.0, NBSP_WATCH, "2099-10-02 00:00:00-04", "2099-10-02 07:00:00-04"),
    ])
    monkeypatch.setattr(base, "CHECK_NIGHTS", ["2099-10-01"])
    _, _, grants = base._with_temp_db(MIGRATION_CHAIN, check_grants=True)
    assert grants == ("t", "t", "f", "f", "f", "f", "7.00")


def test_mcp_ranks_a_no_break_space_watch_as_apple_watch():
    rank = base.h4a_tools._sleep_source_rank
    assert rank(NBSP_WATCH) == rank(PLAIN_WATCH) == rank("Apple Watch")
    assert rank(NBSP_WATCH) < rank("Garmin")


def test_mcp_source_filter_matches_a_no_break_space_watch(monkeypatch):
    """Runs the query _fetch_metrics builds against a real PostgreSQL table."""
    base._require_test_db()
    db = "h4a_filter_" + uuid.uuid4().hex[:12]
    base._run(base.DOCKER + ["createdb", "-U", "postgres", db])
    psql = base.DOCKER + ["psql", "-U", "postgres", "-d", db, "-XAtq", "-v", "ON_ERROR_STOP=1"]
    found: list[dict] = []

    class Cursor:
        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

        def execute(self, sql, params):
            literals = tuple("'" + str(p).replace("'", "''") + "'" for p in params)
            out = base._run(psql, f"SELECT source_device FROM ({sql % literals}) q;")
            found[:] = [{"source_device": line} for line in out.split("\n") if line]

        def fetchall(self):
            return found

    class Connection:
        def cursor(self, **_):
            return Cursor()

        def close(self):
            pass

    try:
        base._run(psql, base.SCHEMA.read_text(encoding="utf-8"))
        base._run(psql, "INSERT INTO public.healthkit_metrics (user_id, metric_type, value, source_device, started_at) "
                        f"VALUES ('{base.UID}', 'HKQuantityTypeIdentifierHeartRate', 60, '{NBSP_WATCH}', '2099-05-01Z'), "
                        f"('{base.UID}', 'HKQuantityTypeIdentifierHeartRate', 60, 'Oura Ring', '2099-05-01Z');")
        monkeypatch.setattr(base.h4a_tools, "_connect", lambda: Connection())
        for wanted in ("Apple Watch", "apple\u00a0watch"):
            rows = base.h4a_tools._fetch_metrics(
                "HKQuantityTypeIdentifierHeartRate", base.UID, "2099-01-01T00:00:00Z", source_filter=wanted)
            assert [r["source_device"] for r in rows] == [NBSP_WATCH]
    finally:
        base._run(base.DOCKER + ["dropdb", "-U", "postgres", "--if-exists", db])
