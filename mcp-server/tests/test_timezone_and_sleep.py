"""Day buckets follow HEALTH4AI_TZ, and sleep is taken from ONE best source per night.

Why (2026-09-14): the zone was hard-coded to the author's (America/New_York), so every
other user's daily totals split at the wrong midnight; and sleep accepted only Oura or
Apple Watch, so a Whoop / Garmin / Withings / iPhone-only user had null sleep everywhere.

No database is touched: _fetch_metrics is replaced with an in-memory stub.
"""
import importlib
import os
import pathlib
import sys
from datetime import datetime, timedelta, timezone

import pytest

os.environ.setdefault("DATABASE_URL", "postgresql://unused:unused@localhost:1/unused")
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent.parent))

import tools  # noqa: E402


# --- time zone --------------------------------------------------------------------

@pytest.fixture
def reload_tools(monkeypatch):
    """Reload tools with a patched environment, then restore the module for other tests."""
    def _reload(tz_name: str):
        monkeypatch.setenv("HEALTH4AI_TZ", tz_name)
        importlib.reload(tools)
        return tools
    yield _reload
    monkeypatch.undo()
    importlib.reload(tools)


SAMPLE = "2026-03-10T23:30:00+00:00"


@pytest.mark.parametrize("zone, expected_day", [
    ("UTC", "2026-03-10"),
    ("America/New_York", "2026-03-10"),   # 18:30 EST
    ("Asia/Tokyo", "2026-03-11"),         # 08:30 next morning
])
def test_daily_bucket_follows_the_variable(reload_tools, zone, expected_day):
    t = reload_tools(zone)
    assert t.TZ_NAME == zone
    assert t._local_date(SAMPLE) == expected_day
    daily = t._daily_from_raw([{"started_at": SAMPLE, "value": 1.0}])
    assert [d["date"] for d in daily] == [expected_day]
    start_iso, _ = t._local_day_bounds_utc(expected_day, expected_day)
    assert start_iso <= SAMPLE, "the local-day window must contain the sample"


def test_early_morning_sample_moves_to_previous_day_west_of_utc(reload_tools):
    t = reload_tools("America/New_York")
    assert t._local_date("2026-03-10T03:30:00+00:00") == "2026-03-09"


@pytest.mark.parametrize("bad", ["Not/AZone", "", "new york"])
def test_invalid_zone_fails_naming_the_variable(bad):
    with pytest.raises(RuntimeError, match="HEALTH4AI_TZ"):
        tools._load_timezone(bad)


def test_invalid_zone_in_environment_fails_at_import(reload_tools):
    with pytest.raises(RuntimeError, match="HEALTH4AI_TZ='Mars/Olympus'"):
        reload_tools("Mars/Olympus")


# --- sleep source selection -------------------------------------------------------

def _stage(device: str, start: datetime, minutes: int, value: float = 3.0) -> dict:
    return {
        "metric_type": tools.SLEEP, "value": value, "source_device": device, "metadata": {},
        "started_at": start.isoformat(), "ended_at": (start + timedelta(minutes=minutes)).isoformat(),
    }


NIGHT = datetime(2026, 3, 10, 23, 0, tzinfo=timezone.utc)
# get_sleep keeps only nights that end inside its window, so these tests run on a fixed clock in
# UTC with "now" 2 days after NIGHT, whenever the suite runs and whatever HEALTH4AI_TZ is.
NOW_FOR_NIGHT = NIGHT + timedelta(days=2, hours=4)


def _sleep_with(monkeypatch, rows, pin_clock: bool = True):
    """get_sleep(7) over `rows`. pin_clock=False keeps a clock and zone the test set itself."""
    if pin_clock:
        monkeypatch.setattr(tools, "_now", lambda: NOW_FOR_NIGHT)
        monkeypatch.setattr(tools, "TZ", timezone.utc)
    monkeypatch.setattr(tools, "_fetch_metrics", lambda *a, **k: list(rows))
    return tools.get_sleep(7)


def test_iphone_only_night_produces_a_sleep_total(monkeypatch):
    out = _sleep_with(monkeypatch, [
        _stage("iPhone", NIGHT, 90, value=3.0),
        _stage("iPhone", NIGHT + timedelta(minutes=90), 60, value=4.0),
        _stage("iPhone", NIGHT + timedelta(minutes=150), 30, value=0.0),  # InBed: not sleep
    ])
    assert len(out["nights"]) == 1
    night = out["nights"][0]
    assert night["source"] == "iPhone"
    assert night["total_minutes"] == 150
    assert night["stages"] == {"core": 90, "deep": 60}
    assert out["avg_sleep_hours"] == 2.5


def test_oura_and_apple_watch_same_night_uses_oura_only(monkeypatch):
    out = _sleep_with(monkeypatch, [
        _stage("Apple Watch", NIGHT, 400),
        _stage("Oura", NIGHT + timedelta(minutes=5), 300),
    ])
    assert len(out["nights"]) == 1
    assert out["nights"][0]["source"] == "Oura"
    assert out["nights"][0]["total_minutes"] == 300


def test_named_source_beats_unnamed_even_with_fewer_records(monkeypatch):
    out = _sleep_with(monkeypatch, [
        _stage("Whoop 4.0", NIGHT, 420),
        _stage("iPhone", NIGHT, 100), _stage("iPhone", NIGHT + timedelta(minutes=100), 100),
    ])
    assert out["nights"][0]["source"] == "Whoop 4.0"
    assert out["nights"][0]["total_minutes"] == 420


def test_unnamed_sources_pick_the_one_with_most_records(monkeypatch):
    out = _sleep_with(monkeypatch, [
        _stage("Polar", NIGHT, 500),
        _stage("Fitbit", NIGHT, 10), _stage("Fitbit", NIGHT + timedelta(minutes=10), 10),
        _stage("Fitbit", NIGHT + timedelta(minutes=20), 10),
    ])
    assert out["nights"][0]["source"] == "Fitbit"
    assert out["nights"][0]["total_minutes"] == 30


def test_selection_is_per_night(monkeypatch):
    out = _sleep_with(monkeypatch, [
        _stage("Oura", NIGHT, 300),
        _stage("Garmin", NIGHT + timedelta(days=1), 350),
    ])
    assert {n["source"] for n in out["nights"]} == {"Oura", "Garmin"}


def test_coaching_brief_sleep_no_longer_requires_oura(monkeypatch):
    # 01:00 UTC two days ago: the 150 minutes stay clear of the noon boundary between night dates.
    recent = (datetime.now(timezone.utc) - timedelta(days=2)).replace(hour=1, minute=0, second=0, microsecond=0)
    rows = {tools.SLEEP: [_stage("iPhone", recent, 90), _stage("iPhone", recent + timedelta(minutes=90), 60)]}
    def fake_fetch(metric_type, user_id, since, limit=500, source_filter=None):
        # Honour the filter: the old brief passed source_filter="Oura", which must now be gone.
        return [r for r in rows.get(metric_type, [])
                if not source_filter or source_filter.lower() in r["source_device"].lower()]

    monkeypatch.setattr(tools, "_fetch_metrics", fake_fetch)
    monkeypatch.setattr(tools, "_get_tiered_daily", lambda *a, **k: [])
    monkeypatch.setattr(tools, "_fetch_raw_daily_aggregates", lambda *a, **k: [])
    brief = tools.get_coaching_brief()
    assert brief["sleep"]["nights_tracked"] == 1
    assert brief["sleep"]["avg_hours_last_7_nights"] == 2.5


def _at(monkeypatch, t, iso: str):
    """Fix the tools' clock at an instant."""
    monkeypatch.setattr(t, "_now", lambda: datetime.fromisoformat(iso))


def _oct24(h: int, m: int) -> datetime:
    return datetime(2026, 10, 24, h, m, tzinfo=timezone.utc)


# America/Toronto (EDT, UTC-4): asleep 01:12-08:35 on 2026-10-24, which the noon rule dates to the
# 23rd: 108 + 60 + 144 + 131 = 443 minutes (core 239, deep 60, REM 144).
LAST_NIGHT = [
    _stage("Apple Watch", _oct24(5, 12), 108, value=3.0),   # core 01:12-03:00
    _stage("Apple Watch", _oct24(7, 0), 60, value=4.0),     # deep
    _stage("Apple Watch", _oct24(8, 0), 144, value=5.0),    # REM to 06:24
    _stage("Apple Watch", _oct24(10, 24), 131, value=3.0),  # core 06:24-08:35
]


def test_a_night_runs_noon_to_noon(reload_tools, monkeypatch):
    # The next day at noon: a 15:00 nap on the 24th belongs to the (now finished) night of the 24th.
    t = reload_tools("America/Toronto")
    _at(monkeypatch, t, "2026-10-25T16:00:00+00:00")
    out = _sleep_with(monkeypatch, LAST_NIGHT + [_stage("Apple Watch", _oct24(19, 0), 30, value=3.0)],
                      pin_clock=False)
    assert [(n["date"], n["total_minutes"], n["stages"]) for n in out["nights"]] == [
        ("2026-10-24", 30, {"core": 30}),
        ("2026-10-23", 443, {"core": 239, "deep": 60, "rem": 144}),
    ]


def test_todays_night_is_left_out_until_it_has_happened(reload_tools, monkeypatch):
    t = reload_tools("America/Toronto")
    nap = _stage("Apple Watch", _oct24(17, 0), 30, value=3.0)  # 13:00-13:30 on the 24th
    # 16:00 on the 24th: the nap is in the night of the 24th, which has not happened yet.
    _at(monkeypatch, t, "2026-10-24T20:00:00+00:00")
    out = _sleep_with(monkeypatch, LAST_NIGHT + [nap], pin_clock=False)
    assert [(n["date"], n["total_minutes"]) for n in out["nights"]] == [("2026-10-23", 443)]
    assert out["avg_sleep_hours"] == 7.4  # 443 / 60 = 7.38
    # 09:00 on the 24th: last night, dated the 23rd, is listed.
    _at(monkeypatch, t, "2026-10-24T13:00:00+00:00")
    out = _sleep_with(monkeypatch, LAST_NIGHT, pin_clock=False)
    assert [(n["date"], n["total_minutes"]) for n in out["nights"]] == [("2026-10-23", 443)]


def test_coaching_brief_leaves_todays_night_out(reload_tools, monkeypatch):
    t = reload_tools("America/Toronto")
    _at(monkeypatch, t, "2026-10-24T20:00:00+00:00")  # 16:00, after a 13:00 nap
    sleep = LAST_NIGHT + [_stage("Apple Watch", _oct24(17, 0), 30, value=3.0)]
    monkeypatch.setattr(t, "_fetch_metrics", lambda metric, *a, **k: list(sleep) if metric == t.SLEEP else [])
    monkeypatch.setattr(t, "_get_tiered_daily", lambda *a, **k: [])
    monkeypatch.setattr(t, "_fetch_raw_daily_aggregates", lambda *a, **k: [])
    monkeypatch.setattr(t, "_absence_note", lambda *a, **k: None)
    out = t.get_coaching_brief()
    assert out["sleep"]["nights_tracked"] == 1
    assert out["sleep"]["avg_hours_last_7_nights"] == 7.4


# --- overlapping rows from one source -----------------------------------------------

def _row(value: float, start: str, end: str) -> dict:
    day = "2026-10-24T"
    return {"metric_type": tools.SLEEP, "value": value, "source_device": "Apple Watch", "metadata": {},
            "started_at": f"{day}{start}+00:00", "ended_at": f"{day}{end}+00:00"}


# A Watch can store a coarse stage and later a finer version of the same span. Core 05:12-06:00,
# then a coarse core 06:00-07:00 beside the finer core 06:00:30-06:30, awake 06:30-06:40 and core
# 06:40-07:00. The shorter row wins each overlap, so the coarse core keeps only 06:00-06:00:30:
# 48 + 0.5 + 29.5 + 20 = 98 minutes asleep. Counting every row gives 157.5.
OVERLAPPING = [  # newest first, as _fetch_metrics returns rows
    _row(3.0, "06:40:00", "07:00:00"),
    _row(2.0, "06:30:00", "06:40:00"),
    _row(3.0, "06:00:30", "06:30:00"),
    _row(3.0, "06:00:00", "07:00:00"),
    _row(3.0, "05:12:00", "06:00:00"),
]


def _spans(night: dict) -> list[tuple[str, str]]:
    return [(s["started_at"][11:19], s["ended_at"][11:19]) for s in night["segments"]]


def test_overlapping_rows_from_one_source_are_counted_once(reload_tools, monkeypatch):
    t = reload_tools("America/Toronto")
    _at(monkeypatch, t, "2026-10-25T16:00:00+00:00")
    [night] = _sleep_with(monkeypatch, OVERLAPPING, pin_clock=False)["nights"]
    assert (night["date"], night["total_minutes"], night["stages"]) == ("2026-10-23", 98, {"core": 98})
    assert _spans(night) == [("06:40:00", "07:00:00"), ("06:00:30", "06:30:00"),
                             ("06:00:00", "06:00:30"), ("05:12:00", "06:00:00")]


def test_coaching_brief_counts_overlapping_rows_once(reload_tools, monkeypatch):
    t = reload_tools("America/Toronto")
    _at(monkeypatch, t, "2026-10-25T16:00:00+00:00")
    monkeypatch.setattr(t, "_fetch_metrics", lambda metric, *a, **k: list(OVERLAPPING) if metric == t.SLEEP else [])
    monkeypatch.setattr(t, "_get_tiered_daily", lambda *a, **k: [])
    monkeypatch.setattr(t, "_fetch_raw_daily_aggregates", lambda *a, **k: [])
    monkeypatch.setattr(t, "_absence_note", lambda *a, **k: None)
    assert t.get_coaching_brief()["sleep"]["avg_hours_last_7_nights"] == 1.6  # 98 / 60 = 1.63


def test_an_awake_row_inside_a_stage_splits_it(reload_tools, monkeypatch):
    # Core 05:12-06:12 with awake 05:32-05:42 inside it: 20 + 30 = 50 minutes asleep.
    t = reload_tools("America/Toronto")
    _at(monkeypatch, t, "2026-10-25T16:00:00+00:00")
    [night] = _sleep_with(monkeypatch, [_row(2.0, "05:32:00", "05:42:00"), _row(3.0, "05:12:00", "06:12:00")],
                          pin_clock=False)["nights"]
    assert night["total_minutes"] == 50
    assert _spans(night) == [("05:42:00", "06:12:00"), ("05:12:00", "05:32:00")]


def test_a_source_whose_stages_are_all_awake_gives_way_to_the_next(reload_tools, monkeypatch):
    # Two shorter awake rows cover the Watch's only stage, 06:00-06:10. Alone, that is no night of
    # sleep; beside an iPhone's 30 minutes, the iPhone's night is used.
    t = reload_tools("America/Toronto")
    _at(monkeypatch, t, "2026-10-25T16:00:00+00:00")
    covered = [_row(2.0, "06:05:00", "06:11:00"), _row(3.0, "06:00:00", "06:10:00"), _row(2.0, "05:59:00", "06:05:00")]
    assert _sleep_with(monkeypatch, covered, pin_clock=False)["nights"] == []
    phone = {**_row(3.0, "06:00:00", "06:30:00"), "source_device": "iPhone"}
    [night] = _sleep_with(monkeypatch, covered + [phone], pin_clock=False)["nights"]
    assert (night["source"], night["total_minutes"]) == ("iPhone", 30)


def test_another_sources_awake_rows_do_not_cut_the_chosen_source(reload_tools, monkeypatch):
    t = reload_tools("America/Toronto")
    _at(monkeypatch, t, "2026-10-25T16:00:00+00:00")
    phone_awake = {**_row(2.0, "05:32:00", "05:42:00"), "source_device": "iPhone"}
    [night] = _sleep_with(monkeypatch, [phone_awake, _row(3.0, "05:12:00", "06:12:00")], pin_clock=False)["nights"]
    assert night["total_minutes"] == 60
