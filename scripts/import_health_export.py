#!/usr/bin/env python3
"""
Import Apple Health export.xml into Supabase healthkit_metrics.

USAGE:
  1. On iPhone: Health app → profile pic (top-right) → Export All Health Data → AirDrop to Mac
  2. Unzip: unzip apple_health_export.zip -d ~/Desktop/health_export
  3. Run: python import_health_export.py ~/Desktop/health_export/apple_health_export/export.xml

Inserts directly via Supabase Management API — no Edge Function, no batch-size limit.
Safe to re-run: a row that is already there is left alone, unless its value is missing and the
export has it. Re-run once to fill in sleep stages imported before 2026-12-27.
"""

import argparse
import hashlib
import json
import os
import sys
import time
import xml.etree.ElementTree as ET
from datetime import datetime, timezone
from dotenv import load_dotenv
import httpx

load_dotenv(dotenv_path=os.path.join(os.path.dirname(__file__), "../mcp-server/.env"))

SUPABASE_URL   = os.environ["SUPABASE_URL"]
SUPABASE_PAT   = os.environ["SUPABASE_PAT"]
USER_ID        = os.environ["HEALTHKIT_USER_ID"]
PROJECT_REF    = SUPABASE_URL.replace("https://", "").replace(".supabase.co", "")
MGMT_QUERY_URL = f"https://api.supabase.com/v1/projects/{PROJECT_REF}/database/query"

MGMT_HEADERS = {
    "Authorization": f"Bearer {SUPABASE_PAT}",
    "Content-Type": "application/json",
}

BATCH_SIZE = 2000  # rows per SQL INSERT — Management API has no PostgREST timeout
# Versioned: a different name means a checkpoint with another meaning is never read. v2 stopped
# counting refused activity records; v3 also names the import its row number belongs to.
CHECKPOINT_FILE = os.path.join(os.path.dirname(__file__), ".import_checkpoint.v3")

# Activity types that several devices record at the same moment. An iPhone in the pocket and
# a Watch on the wrist both count the same steps; Apple Health shows one figure only because
# its statistics queries take one source per stretch of time, and export.xml carries every
# source's raw records with no way to redo that merge. Summing them overstated steps by 67%
# across 2021 on real data. The app syncs these as HealthKit's merged hourly totals instead,
# so this importer refuses them rather than writing per-device rows beside those totals.
# Keep in step with HealthKitManager.doubleCountedActivityIdentifiers. Register D361.
DOUBLE_COUNTED_ACTIVITY_TYPES = frozenset({
    "HKQuantityTypeIdentifierStepCount",
    "HKQuantityTypeIdentifierDistanceWalkingRunning",
    "HKQuantityTypeIdentifierDistanceCycling",
    "HKQuantityTypeIdentifierDistanceSwimming",
    "HKQuantityTypeIdentifierDistanceWheelchair",
    "HKQuantityTypeIdentifierDistanceDownhillSnowSports",
    "HKQuantityTypeIdentifierPushCount",
    "HKQuantityTypeIdentifierSwimmingStrokeCount",
    "HKQuantityTypeIdentifierFlightsClimbed",
    "HKQuantityTypeIdentifierActiveEnergyBurned",
    "HKQuantityTypeIdentifierBasalEnergyBurned",
    "HKQuantityTypeIdentifierAppleExerciseTime",
    "HKQuantityTypeIdentifierAppleMoveTime",
    "HKQuantityTypeIdentifierAppleStandTime",
})

# Only HKRecord types we care about (skip clinical, ECG, audiogram, etc.)
# Keeps "HKQuantity..." and "HKCategory..." types; skips workouts (different schema)
SKIP_PREFIXES = (
    "HKWorkoutTypeIdentifier",
    "HKDataTypeSleepDurationGoal",
    "HKClinical",
)

# export.xml spells sleep stages as names where HealthKit and the app use numbers. Every sleep
# reader filters on the number, so a stage stored without one is never counted as sleep.
# "Asleep" is the name AsleepUnspecified had before iOS 16.
SLEEP_VALUES = {
    "HKCategoryValueSleepAnalysisInBed": 0.0,
    "HKCategoryValueSleepAnalysisAsleepUnspecified": 1.0,
    "HKCategoryValueSleepAnalysisAsleep": 1.0,
    "HKCategoryValueSleepAnalysisAwake": 2.0,
    "HKCategoryValueSleepAnalysisAsleepCore": 3.0,
    "HKCategoryValueSleepAnalysisAsleepDeep": 4.0,
    "HKCategoryValueSleepAnalysisAsleepREM": 5.0,
}


def import_id(xml_path: str) -> str:
    """Which import a checkpoint's row number belongs to: this export, into this project, for this
    user. The start of the file holds ExportDate, so two exports differ there; the path is left out
    because the same path is reused for every new export."""
    with open(xml_path, "rb") as f:
        head = f.read(64 * 1024)
    target = f"{PROJECT_REF}\n{USER_ID}\n{os.path.getsize(xml_path)}\n".encode()
    return hashlib.sha256(target + head).hexdigest()


def read_checkpoint(current_import: str) -> int:
    """Rows already inserted by an interrupted run of this same import, else 0. Starting over is
    always safe: rows that are already there are left alone."""
    try:
        with open(CHECKPOINT_FILE) as f:
            saved = json.load(f)
        rows, saved_import = int(saved["rows"]), saved["import"]
    except FileNotFoundError:
        return 0
    except (ValueError, KeyError, TypeError) as e:
        print(f"The checkpoint could not be read ({e}). Starting from the first row.\n")
        return 0
    if saved_import != current_import:
        print("The checkpoint belongs to a different import. Starting from the first row.\n")
        return 0
    print(f"Resuming from row {rows:,}\n")
    return rows


def write_checkpoint(current_import: str, rows: int) -> None:
    # Replaced in one step, so an interruption cannot leave half a checkpoint.
    partial = CHECKPOINT_FILE + ".tmp"
    with open(partial, "w") as f:
        json.dump({"import": current_import, "rows": rows}, f)
    os.replace(partial, CHECKPOINT_FILE)


def parse_hk_date(s: str) -> str | None:
    """Convert 'YYYY-MM-DD HH:MM:SS ±HHMM' to ISO8601 with timezone for Postgres."""
    # Apple exports dates like "2013-06-25 19:45:12 -0400"
    try:
        dt = datetime.strptime(s, "%Y-%m-%d %H:%M:%S %z")
        return dt.isoformat()
    except ValueError:
        # None, never the raw string. Returning the unparsed attribute fed arbitrary text
        # straight into the generated SQL (see _dq below). The caller skips the row.
        return None


import math
import re as _re
import secrets

# Letters AND digits: real identifiers include HKQuantityTypeIdentifierDietaryVitaminB12 and ...B6.
# The letters-only pattern raised on them, uncaught, and killed the whole import. The value is
# dollar-quoted regardless, so this is a defense-in-depth allowlist, not the injection control.
_HK_TYPE_RE = _re.compile(r'^HK[A-Za-z0-9]+$')


def _dq(tag: str, s: str) -> str:
    """Dollar-quote a string value.

    Dollar quoting is only safe if the delimiter never appears inside the value. The tag used to
    be the caller's predictable f"s{i}" / f"u{i}", with no check, so a HealthKit sourceName or
    unit containing e.g. "$s0$" closed the quote early and the rest of the value ran as SQL —
    through the Management API, with a token that has full project power. The tag is now random
    per value and re-drawn until it does not occur in the content. `tag` is kept for call-site
    compatibility and is no longer used.
    """
    s = "" if s is None else str(s)
    while True:
        t = "q" + secrets.token_hex(8)
        if f"${t}$" not in s:
            return f"${t}${s}${t}$"


def build_insert_sql(rows: list[dict]) -> str:
    """Adds what is missing: new rows, and the value of a stored row that has none (this script
    used to store every sleep stage that way) from a row for the same interval. A stored value is
    never changed."""
    # The same rule within the batch: Postgres refuses a DO UPDATE that meets one key twice, and
    # with it the whole batch.
    unique: dict[tuple, dict] = {}
    for r in rows:
        key = (r["metric_type"], r.get("source_device") or "", datetime.fromisoformat(r["started_at"]))
        first = unique.setdefault(key, r)
        if first["value"] is None and first.get("ended_at") == r.get("ended_at"):
            unique[key] = r

    values = []
    for i, r in enumerate(unique.values()):
        mt = r["metric_type"]
        if not _HK_TYPE_RE.match(mt):
            raise ValueError(f"Unexpected metric_type at row {i}: {mt!r}")
        val     = r["value"] if r["value"] is not None else "NULL"
        unit    = _dq(f"u{i}", r.get("unit", ""))
        # `or ""`, not a .get default: a present-but-null source_device must still become ''
        # because it is part of the unique key, and NULL <> NULL defeats ON CONFLICT.
        src     = _dq(f"s{i}", r.get("source_device") or "")
        started = _dq(f"st{i}", r["started_at"])
        ended   = _dq(f"e{i}", r["ended_at"]) if r.get("ended_at") else "NULL"
        uid     = _dq(f"id{i}", USER_ID)
        mtq     = _dq(f"m{i}", mt)
        values.append(
            f"({uid},{mtq},{val},{unit},{src},{started},{ended},NULL,now())"
        )
    vals_str = ",\n".join(values)
    return f"""
INSERT INTO public.healthkit_metrics
    (user_id, metric_type, value, unit, source_device, started_at, ended_at, metadata, synced_at)
VALUES
{vals_str}
ON CONFLICT (user_id, metric_type, source_device, started_at) DO UPDATE SET value = EXCLUDED.value
WHERE healthkit_metrics.value IS NULL AND EXCLUDED.value IS NOT NULL
  AND healthkit_metrics.ended_at IS NOT DISTINCT FROM EXCLUDED.ended_at;
"""


def run_sql(sql: str, client: httpx.Client) -> int:
    for attempt in range(5):
        try:
            resp = client.post(MGMT_QUERY_URL, headers=MGMT_HEADERS, json={"query": sql}, timeout=120)
            if resp.status_code in (502, 503, 504):
                wait = 2 ** attempt
                print(f"\n  [{resp.status_code}] retrying in {wait}s (attempt {attempt+1}/5)...")
                time.sleep(wait)
                continue
            resp.raise_for_status()
            result = resp.json()
            if isinstance(result, list) and result and "count" in result[0]:
                return result[0]["count"]
            return 0
        except httpx.TimeoutException:
            wait = 2 ** attempt
            print(f"\n  [timeout] retrying in {wait}s (attempt {attempt+1}/5)...")
            time.sleep(wait)
    raise RuntimeError("Failed after 5 retries")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("export_xml", help="Path to export.xml from Apple Health export")
    parser.add_argument("--dry-run", action="store_true", help="Parse only, no inserts")
    args = parser.parse_args()

    xml_path = os.path.expanduser(args.export_xml)
    if not os.path.exists(xml_path):
        print(f"ERROR: File not found: {xml_path}")
        sys.exit(1)

    file_size_mb = os.path.getsize(xml_path) / 1024 / 1024
    print(f"Parsing: {xml_path} ({file_size_mb:.0f} MB)")
    print(f"Mode: {'DRY RUN' if args.dry_run else 'LIVE INSERT'}")
    print(f"Batch size: {BATCH_SIZE} rows\n")

    # Resume support: skip rows already inserted in a previous run
    current_import = import_id(xml_path)
    resume_from = 0 if args.dry_run else read_checkpoint(current_import)

    batch: list[dict] = []
    total_parsed = 0
    total_skipped = 0
    total_refused_activity = 0
    total_inserted = 0
    start_time = time.time()

    # Track per-type stats for the summary
    type_counts: dict[str, int] = {}

    with httpx.Client() as client:
        # iterparse streams the XML — handles multi-GB files without loading into RAM
        context = ET.iterparse(xml_path, events=("end",))

        for event, elem in context:
            if elem.tag != "Record":
                elem.clear()
                continue

            metric_type = elem.attrib.get("type", "")

            # Skip non-quantity/category types
            if any(metric_type.startswith(p) for p in SKIP_PREFIXES):
                total_skipped += 1
                elem.clear()
                continue

            # Refused before total_parsed moves. That changes what a checkpoint's row number
            # means, which is why CHECKPOINT_FILE carries a version: resuming from a count
            # written by the old script would skip records that run never inserted.
            if metric_type in DOUBLE_COUNTED_ACTIVITY_TYPES:
                total_refused_activity += 1
                elem.clear()
                continue

            raw_value = elem.attrib.get("value")
            try:
                value = float(raw_value) if raw_value is not None else None
            except (ValueError, TypeError):
                value = SLEEP_VALUES.get(raw_value)
            # float("nan") / float("inf") parse fine and then render as bare nan / inf, which are
            # not SQL literals and failed the whole 2,000-row batch. Store them as NULL.
            if value is not None and not math.isfinite(value):
                value = None

            started_at_raw = elem.attrib.get("startDate", "")
            ended_at_raw   = elem.attrib.get("endDate", "")

            row = {
                "metric_type":   metric_type,
                "value":         value,
                "unit":          elem.attrib.get("unit", "")[:256],
                "source_device": elem.attrib.get("sourceName", "")[:256],
                "started_at":    parse_hk_date(started_at_raw),
                "ended_at":      parse_hk_date(ended_at_raw) if ended_at_raw else None,
            }
            # started_at is NOT NULL and part of the unique key; an unparseable one is skipped,
            # not guessed at and not passed through as raw text.
            if row["started_at"] is None:
                total_skipped += 1
                elem.clear()
                continue

            total_parsed += 1

            # Skip rows already inserted in a previous run
            if total_parsed <= resume_from:
                elem.clear()
                continue

            batch.append(row)
            type_counts[metric_type] = type_counts.get(metric_type, 0) + 1

            if len(batch) >= BATCH_SIZE:
                if not args.dry_run:
                    sql = build_insert_sql(batch)
                    run_sql(sql, client)
                    write_checkpoint(current_import, total_parsed)
                total_inserted += len(batch)
                elapsed = time.time() - start_time
                rate = total_parsed / elapsed
                print(
                    f"  Inserted {total_inserted:,} rows | parsed {total_parsed:,} | "
                    f"{rate:.0f} rows/s | elapsed {elapsed:.0f}s",
                    end="\r",
                )
                batch.clear()
                elem.clear()
                continue

            elem.clear()

        # Final partial batch
        if batch:
            if not args.dry_run:
                sql = build_insert_sql(batch)
                run_sql(sql, client)
                write_checkpoint(current_import, total_parsed)
            total_inserted += len(batch)

    # Clear checkpoint on clean finish
    if not args.dry_run and os.path.exists(CHECKPOINT_FILE):
        os.remove(CHECKPOINT_FILE)

    elapsed = time.time() - start_time
    print(f"\n\nDone in {elapsed:.0f}s ({elapsed/60:.1f} min)")
    print(f"  Parsed:  {total_parsed:,} records")
    print(f"  Skipped: {total_skipped:,} (workouts/clinical)")
    print(f"  Refused: {total_refused_activity:,} activity records (steps, distance, energy, exercise, stand)")
    if total_refused_activity:
        print("           These are counted by several devices at once and cannot be merged from an")
        print("           export. Sync them from the Health4AI app, which sends HealthKit's merged totals.")
    print(f"  Batched: {total_inserted:,} rows {'(dry run — not inserted)' if args.dry_run else 'inserted'}")
    print(f"\nTop metric types:")
    for mt, cnt in sorted(type_counts.items(), key=lambda x: -x[1])[:15]:
        short = mt.replace("HKQuantityTypeIdentifier", "").replace("HKCategoryTypeIdentifier", "Cat:")
        print(f"  {short}: {cnt:,}")


if __name__ == "__main__":
    main()
