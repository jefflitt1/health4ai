"""PostgreSQL + MCP parity tests for migration 016_sleep_noon_cutoff.sql on local jgle-test-db.

Never connects to any live or remote database. All dates are clearly synthetic (2099).
In CI (env CI=true), a missing jgle-test-db container FAILS. Locally without the container,
the DB tests skip with a clear message.
"""
from __future__ import annotations

import os
import subprocess
import sys
import uuid
from datetime import datetime, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

import pytest

ROOT = Path(__file__).resolve().parents[2]
MCP_DIR = ROOT / "mcp-server"
if str(MCP_DIR) not in sys.path:
    sys.path.insert(0, str(MCP_DIR))

os.environ.setdefault("DATABASE_URL", "postgresql://unused:unused@127.0.0.1:54329/postgres")
from health4ai import tools as h4a_tools  # noqa: E402

MIGRATIONS = ROOT / "supabase" / "migrations"
SCHEMA = ROOT / "docs" / "destructive-paths-review-2026-09-13-schema.sql"
DOCKER = ["docker", "exec", "-i", "jgle-test-db"]
ET = ZoneInfo("America/New_York")
UID = "00000000-0000-0000-0000-000000000001"


def _require_test_db() -> None:
    try:
        res = subprocess.run(DOCKER + ["pg_isready", "-h", "127.0.0.1", "-U", "postgres"], capture_output=True, text=True)
        if res.returncode == 0:
            return
        msg = "local jgle-test-db container is not running (run: JGLE_DB_PURPOSE=test ~/jgle-systems/bin/jgle-test-db up)"
    except FileNotFoundError:
        msg = "docker is not installed; cannot start local jgle-test-db container"
    if os.environ.get("CI"):
        pytest.fail(msg)
    pytest.skip(msg)


def _run(args: list[str], sql: str | None = None) -> str:
    res = subprocess.run(args, input=sql, text=True, capture_output=True)
    if res.returncode != 0:
        raise RuntimeError(res.stderr.strip())
    return res.stdout


# Clearly made-up 2099 synthetic rows covering every review scenario:
# (night_label, value, source_device, started_at, ended_at)
SYNTHETIC_EVENTS = [
    # 1. Awake (2.0) inside longer Core (3.0) on Oura => splits Core into 2 pieces (20m + 20m = 40m, 0.67h)
    ("awake-in-core", 3.0, "Oura Ring", "2099-06-15 23:00:00-04", "2099-06-16 00:00:00-04"),
    ("awake-in-core", 2.0, "Oura Ring", "2099-06-15 23:20:00-04", "2099-06-15 23:40:00-04"),
    # 2. Morning sleep after 06:00 ET stays on 2099-06-15
    ("morning-tail", 3.0, "Oura Ring", "2099-06-16 06:00:00-04", "2099-06-16 08:00:00-04"),
    # 3. Deep (4.0, 20m shorter) overlapping REM (5.0, 60m longer) => shorter Deep wins (20m deep, 40m REM, 1.00h)
    ("deep-over-rem", 5.0, "Oura Ring", "2099-07-11 01:00:00-04", "2099-07-11 02:00:00-04"),
    ("deep-over-rem", 4.0, "Oura Ring", "2099-07-11 01:20:00-04", "2099-07-11 01:40:00-04"),
    # 4. Two equal-priority Apple Watches overlapping => Watch B has 2 stage rows vs Watch A's 1, so Watch B wins alone
    ("two-watches", 3.0, "Apple Watch A", "2099-08-06 00:00:00-04", "2099-08-06 04:00:00-04"),
    ("two-watches", 3.0, "Apple Watch B", "2099-08-06 00:00:00-04", "2099-08-06 01:00:00-04"),
    ("two-watches", 4.0, "Apple Watch B", "2099-08-06 01:00:00-04", "2099-08-06 02:00:00-04"),
    # 5. Afternoon nap (14:00 EDT) belongs to 2099-09-01; morning nap (10:00 EDT) belongs to 2099-08-31
    ("morning-nap", 3.0, "Apple Watch", "2099-09-01 10:00:00-04", "2099-09-01 10:45:00-04"),
    ("afternoon-nap", 3.0, "Apple Watch", "2099-09-01 14:00:00-04", "2099-09-01 14:30:00-04"),
    # 6. Exact noon edge: 11:59:59 stays on 2099-09-10; 12:00:00 starts 2099-09-11
    ("noon-before", 4.0, "Oura Ring", "2099-09-11 11:59:59-04", "2099-09-11 12:29:59-04"),
    ("noon-at", 5.0, "Oura Ring", "2099-09-11 12:00:00-04", "2099-09-11 12:30:00-04"),
    # 7. Spring-forward DST (2099-03-07 -> 2099-03-08): 23:00 EST -> 08:00 EDT = 8.00h actual
    ("spring-dst", 3.0, "Oura Ring", "2099-03-07 23:00:00-05", "2099-03-08 02:00:00-05"),
    ("spring-dst", 3.0, "Oura Ring", "2099-03-08 03:00:00-04", "2099-03-08 08:00:00-04"),
    # 8. Fall-back DST (2099-10-31 -> 2099-11-01): repeated 01:00-02:00 + morning 06:00-07:30 = 3.50h
    ("fall-dst", 3.0, "Oura Ring", "2099-11-01 01:00:00-04", "2099-11-01 01:00:00-05"),
    ("fall-dst", 3.0, "Oura Ring", "2099-11-01 01:00:00-05", "2099-11-01 02:00:00-05"),
    ("fall-dst", 3.0, "Oura Ring", "2099-11-01 06:00:00-05", "2099-11-01 07:30:00-05"),
    # 9. Oura with ONLY a zero-length row vs Apple Watch with 7 hours => Watch must win (not Oura!)
    ("zero-oura-vs-watch", 3.0, "Oura Ring", "2099-10-02 01:00:00-04", "2099-10-02 01:00:00-04"),
    ("zero-oura-vs-watch", 3.0, "Apple Watch", "2099-10-02 00:00:00-04", "2099-10-02 07:00:00-04"),
    # 10. Night with ONLY zero-length/negative-length rows => absent from both view, RPC, and MCP
    ("only-zero", 3.0, "Oura Ring", "2099-12-01 23:00:00-05", "2099-12-01 23:00:00-05"),
    ("only-neg", 4.0, "Apple Watch", "2099-12-02 01:00:00-05", "2099-12-02 00:30:00-05"),
    # 11. Mixed-case equal-priority, equal-count tie-break: COLLATE "C" picks 'Apple Watch Z' < 'Apple Watch b' (like Python)
    ("mixed-case-tie", 3.0, "Apple Watch b", "2099-11-15 23:00:00-05", "2099-11-16 00:00:00-05"),
    ("mixed-case-tie", 3.0, "Apple Watch Z", "2099-11-15 23:00:00-05", "2099-11-16 01:00:00-05"),
]

CHECK_NIGHTS = ["2099-06-15", "2099-07-10", "2099-08-05", "2099-08-31", "2099-09-01", "2099-09-10", "2099-09-11", "2099-03-07", "2099-10-31", "2099-10-01", "2099-11-15", "2099-12-01"]


def _insert_sql() -> str:
    vals = ",\n".join(
        f"('{UID}', 'HKCategoryTypeIdentifierSleepAnalysis', {v}, '{dev}', '{st}', '{en}')"
        for _, v, dev, st, en in SYNTHETIC_EVENTS
    )
    return "INSERT INTO public.healthkit_metrics (user_id, metric_type, value, source_device, started_at, ended_at) VALUES\n" + vals + ";"


def _mcp_expected() -> dict[str, tuple[float, float, float, int, str]]:
    old_tz = h4a_tools.TZ
    try:
        h4a_tools.TZ = ET
        rows = [
            {
                "value": v,
                "source_device": dev,
                "started_at": datetime.fromisoformat(st).astimezone(timezone.utc).isoformat(),
                "ended_at": datetime.fromisoformat(en).astimezone(timezone.utc).isoformat(),
            }
            for _, v, dev, st, en in SYNTHETIC_EVENTS
        ]
        by_night = h4a_tools._sleep_stage_rows_by_night(rows)
        out = {}
        for night in CHECK_NIGHTS:
            if night not in by_night:
                continue
            dev, stages = by_night[night]
            mins = lambda pred: sum((h4a_tools._parse_ts(r["ended_at"]) - h4a_tools._parse_ts(r["started_at"])).total_seconds() / 60.0 for r in stages if pred(r))
            total_h = round(mins(lambda r: True) / 60.0, 2)
            deep_m = round(mins(lambda r: r["value"] == 4.0), 1)
            rem_m = round(mins(lambda r: r["value"] == 5.0), 1)
            out[night] = (total_h, deep_m, rem_m, len(stages), dev)
        return out
    finally:
        h4a_tools.TZ = old_tz


def _with_temp_db(migration_files: list[str], *, check_grants: bool = False):
    db = "h4a_sleep_test_" + uuid.uuid4().hex[:12]
    _run(DOCKER + ["createdb", "-U", "postgres", db])
    psql = DOCKER + ["psql", "-U", "postgres", "-d", db, "-XAtq", "-F", "|", "-v", "ON_ERROR_STOP=1"]
    try:
        _run(psql, SCHEMA.read_text(encoding="utf-8"))
        for fname in migration_files:
            _run(psql, (MIGRATIONS / fname).read_text(encoding="utf-8"))
        _run(psql, _insert_sql())
        view_rows, rpc_rows = {}, {}
        for night in CHECK_NIGHTS:
            vr = _run(psql, f"SELECT sleep_hours, deep_minutes, rem_minutes, segment_count, sleep_source FROM public.v_healthkit_sleep_nightly WHERE user_id='{UID}' AND night_date='{night}';").strip()
            rr = _run(psql, f"SELECT sleep_hours, deep_minutes, rem_minutes, sleep_source FROM public.healthkit_sleep_for_night('{UID}', '{night}');").strip()
            if vr:
                h, d, r, cnt, src = vr.split("|")
                view_rows[night] = (float(h), float(d), float(r), int(cnt), src)
            if rr:
                h, d, r, src = rr.split("|")
                rpc_rows[night] = (float(h), float(d), float(r), src)
        grant_ok = None
        if check_grants:
            sr_v = _run(psql, "SELECT has_table_privilege('service_role', 'public.v_healthkit_sleep_nightly', 'SELECT');").strip()
            sr_f = _run(psql, "SELECT has_function_privilege('service_role', 'public.healthkit_sleep_for_night(uuid,date)', 'EXECUTE');").strip()
            an_v = _run(psql, "SELECT has_table_privilege('anon', 'public.v_healthkit_sleep_nightly', 'SELECT');").strip()
            an_f = _run(psql, "SELECT has_function_privilege('anon', 'public.healthkit_sleep_for_night(uuid,date)', 'EXECUTE');").strip()
            au_v = _run(psql, "SELECT has_table_privilege('authenticated', 'public.v_healthkit_sleep_nightly', 'SELECT');").strip()
            au_f = _run(psql, "SELECT has_function_privilege('authenticated', 'public.healthkit_sleep_for_night(uuid,date)', 'EXECUTE');").strip()
            # In prod Supabase, service_role already holds SELECT on healthkit_metrics (SECURITY INVOKER RPC).
            _run(psql, "GRANT SELECT ON public.healthkit_metrics TO service_role;")
            sr_call = _run(psql, f"BEGIN; SET LOCAL ROLE service_role; SELECT sleep_hours FROM public.healthkit_sleep_for_night('{UID}', '2099-10-01'); COMMIT;").strip()
            grant_ok = (sr_v, sr_f, an_v, an_f, au_v, au_f, sr_call)
        return view_rows, rpc_rows, grant_ok
    finally:
        _run(DOCKER + ["dropdb", "-U", "postgres", "--if-exists", db])


def test_old_014_and_015_diverge_from_get_sleep():
    _require_test_db()
    expected = _mcp_expected()
    view_rows, rpc_rows, _ = _with_temp_db([
        "014_healthkit_sleep_for_night.sql",
        "015_sleep_nightly_view_live_definition.sql",
    ])
    assert view_rows != expected
    assert {k: v[:3] + (v[4],) for k, v in expected.items()} != rpc_rows
    # Confirm specific old defects: awake not subtracted, deep+REM both counted, two watches summed.
    assert view_rows["2099-06-15"][0] == 1.00   # awake not subtracted AND morning tail lost
    assert view_rows["2099-07-10"][1] == 20.0 and view_rows["2099-07-10"][2] == 60.0  # deep+REM double-counted
    assert view_rows["2099-08-05"][0] == 6.00   # two equal-priority watches summed (4h + 1h + 1h)


def test_migration_016_matches_real_get_sleep_and_grants():
    _require_test_db()
    expected = _mcp_expected()
    view_rows, rpc_rows, grants = _with_temp_db([
        "014_healthkit_sleep_for_night.sql",
        "015_sleep_nightly_view_live_definition.sql",
        "016_sleep_noon_cutoff.sql",
    ], check_grants=True)
    assert view_rows == expected
    assert rpc_rows == {k: (v[0], v[1], v[2], v[4]) for k, v in expected.items()}
    assert view_rows["2099-08-05"][4] == "Apple Watch B"   # two-watch count tie-break
    assert view_rows["2099-10-01"][0] == 7.00 and view_rows["2099-10-01"][4] == "Apple Watch"  # zero-length Oura ignored
    assert view_rows["2099-11-15"][4] == "Apple Watch Z" and view_rows["2099-11-15"][0] == 2.00  # COLLATE "C" tie-break
    assert "2099-12-01" not in view_rows and "2099-12-01" not in rpc_rows  # only zero/neg rows => no row
    assert grants == ("t", "t", "f", "f", "f", "f", "7.00")  # service_role executes; anon + authenticated denied


def test_fractional_minute_rounding_tolerance(monkeypatch):
    _require_test_db()
    # Three 10m 02.4s (10.04m) Deep segments: MCP get_sleep() rounds each segment to 0.1m (10.0 * 3 = 30.0m),
    # whereas SQL sums exact durations (30.12m) and rounds the total to 30.1m (tolerance <= 0.1m/segment).
    segs = [
        ("2099-12-10 23:00:00-05", "2099-12-10 23:10:02.4-05"),
        ("2099-12-10 23:20:00-05", "2099-12-10 23:30:02.4-05"),
        ("2099-12-10 23:40:00-05", "2099-12-10 23:50:02.4-05"),
    ]
    mcp_rows = [
        {"value": 4.0, "source_device": "Oura Ring",
         "started_at": datetime.fromisoformat(s).astimezone(timezone.utc).isoformat(),
         "ended_at": datetime.fromisoformat(e).astimezone(timezone.utc).isoformat()}
        for s, e in segs
    ]
    monkeypatch.setattr(h4a_tools, "TZ", ET)
    monkeypatch.setattr(h4a_tools, "_fetch_metrics", lambda *a, **kw: mcp_rows)
    monkeypatch.setattr(h4a_tools, "_today_local", lambda: datetime(2099, 12, 12, tzinfo=ET).date())
    monkeypatch.setattr(h4a_tools, "_since", lambda days: datetime(2099, 12, 1, tzinfo=ET).isoformat())
    tok = h4a_tools.current_user_id.set(UID)
    try:
        sleep_res = h4a_tools.get_sleep(days=7)
    finally:
        h4a_tools.current_user_id.reset(tok)
    night = next(n for n in sleep_res["nights"] if n["date"] == "2099-12-10")
    mcp_deep = night["stages"]["deep"]

    db = "h4a_frac_" + uuid.uuid4().hex[:12]
    _run(DOCKER + ["createdb", "-U", "postgres", db])
    psql = DOCKER + ["psql", "-U", "postgres", "-d", db, "-XAtq", "-F", "|", "-v", "ON_ERROR_STOP=1"]
    try:
        _run(psql, SCHEMA.read_text(encoding="utf-8"))
        for fname in ("014_healthkit_sleep_for_night.sql", "015_sleep_nightly_view_live_definition.sql", "016_sleep_noon_cutoff.sql"):
            _run(psql, (MIGRATIONS / fname).read_text(encoding="utf-8"))
        vals = ",\n".join(f"('{UID}', 'HKCategoryTypeIdentifierSleepAnalysis', 4.0, 'Oura Ring', '{s}', '{e}')" for s, e in segs)
        _run(psql, "INSERT INTO public.healthkit_metrics (user_id, metric_type, value, source_device, started_at, ended_at) VALUES\n" + vals + ";")
        sql_deep = float(_run(psql, f"SELECT deep_minutes FROM public.healthkit_sleep_for_night('{UID}', '2099-12-10');").strip())
    finally:
        _run(DOCKER + ["dropdb", "-U", "postgres", "--if-exists", db])
    assert mcp_deep == 30.0
    assert sql_deep == 30.1
    assert abs(sql_deep - mcp_deep) <= 0.1 * len(segs)
