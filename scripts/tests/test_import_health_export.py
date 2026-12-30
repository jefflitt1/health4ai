"""scripts/import_health_export.py: what an interrupted import skips, and what sleep rows carry.

Runs the script's own main() on small export files. The only thing replaced is run_sql, so nothing
leaves the machine; dotenv and httpx are stubbed because CI installs neither.
"""

import contextlib
import importlib.util
import io
import os
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest.mock import patch

SCRIPT = Path(__file__).resolve().parents[1] / "import_health_export.py"
USER_A = "00000000-0000-4000-8000-00000000000a"
USER_B = "00000000-0000-4000-8000-00000000000b"
HEART_RATE = "HKQuantityTypeIdentifierHeartRate"
SLEEP = "HKCategoryTypeIdentifierSleepAnalysis"


def record(minute, value, metric=HEART_RATE):
    stamp = f"2026-12-20 {10 + minute // 60}:{minute % 60:02}:00 +0000"
    return f'<Record type="{metric}" sourceName="Watch" unit="count/min" startDate="{stamp}" endDate="{stamp}" value="{value}"/>'


class ImportTests(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        self.checkpoint = os.path.join(self.folder.name, "checkpoint")
        self.sent = []

    def export(self, name, records, exported="2026-12-20 12:00:00 +0000"):
        path = os.path.join(self.folder.name, name)
        Path(path).write_text(
            f'<?xml version="1.0"?>\n<HealthData locale="en_US">\n<ExportDate value="{exported}"/>\n'
            + "\n".join(records) + "\n</HealthData>\n")
        return path

    def load(self, user=USER_A, project="project-a"):
        dotenv = types.ModuleType("dotenv")
        dotenv.load_dotenv = lambda **_kwargs: None
        httpx = types.ModuleType("httpx")
        httpx.Client = contextlib.nullcontext
        env = {"SUPABASE_URL": f"https://{project}.supabase.co", "SUPABASE_PAT": "test-only", "HEALTHKIT_USER_ID": user}
        with patch.dict(os.environ, env), patch.dict(sys.modules, {"dotenv": dotenv, "httpx": httpx}):
            spec = importlib.util.spec_from_file_location("import_under_test", SCRIPT)
            module = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(module)
        module.CHECKPOINT_FILE = self.checkpoint
        module.BATCH_SIZE = 2
        return module

    def run_import(self, path, stop_after=None, **target):
        """Rows of each INSERT that succeeded, as the script built them. `stop_after` batches, the
        connection drops, as it would mid-import."""
        module = self.load(**target)
        batches = []
        build = module.build_insert_sql

        def run_sql(_sql, _client):
            if stop_after is not None and len(batches) > stop_after:
                batches.pop()
                raise ConnectionError("dropped")

        def build_insert_sql(rows):
            batches.append([dict(r) for r in rows])
            return build(rows)

        output = io.StringIO()
        with patch.object(module, "run_sql", run_sql), patch.object(module, "build_insert_sql", build_insert_sql), \
                patch.object(sys, "argv", ["import", path]), contextlib.redirect_stdout(output):
            if stop_after is None:
                module.main()
            else:
                with self.assertRaises(ConnectionError):
                    module.main()
        self.output = output.getvalue()
        return [r for batch in batches for r in batch]

    def values(self, rows):
        return [r["value"] for r in rows]

    def test_the_same_import_resumes_where_it_stopped(self):
        path = self.export("export.xml", [record(m, m) for m in range(6)])
        self.assertEqual(self.values(self.run_import(path, stop_after=1)), [0, 1])
        self.assertEqual(self.values(self.run_import(path)), [2, 3, 4, 5])

    def test_the_same_export_moved_elsewhere_still_resumes(self):
        records = [record(m, m) for m in range(6)]
        self.run_import(self.export("export.xml", records), stop_after=1)
        self.assertEqual(self.values(self.run_import(self.export("moved.xml", records))), [2, 3, 4, 5])

    def test_a_newer_export_is_read_from_its_first_row(self):
        # Apple lists the newest export's records in its own order, so row numbers do not carry over.
        self.run_import(self.export("export.xml", [record(m, m) for m in range(6)]), stop_after=1)
        newer = self.export("export.xml", [record(m, 100 + m) for m in range(6)], exported="2026-12-21 12:00:00 +0000")
        self.assertEqual(self.values(self.run_import(newer)), [100, 101, 102, 103, 104, 105])
        self.assertIn("different import", self.output)

    def test_another_account_or_project_is_sent_every_row(self):
        path = self.export("export.xml", [record(m, m) for m in range(6)])
        for target in ({"user": USER_B}, {"project": "project-b"}):
            with self.subTest(target):
                self.run_import(path, stop_after=1)
                self.assertEqual(self.values(self.run_import(path, **target)), [0, 1, 2, 3, 4, 5])

    def test_an_unreadable_checkpoint_says_so_and_starts_over(self):
        path = self.export("export.xml", [record(m, m) for m in range(4)])
        Path(self.checkpoint).write_text('{"rows": 2, "impo')
        self.assertEqual(self.values(self.run_import(path)), [0, 1, 2, 3])
        self.assertIn("could not be read", self.output)

    def test_a_finished_import_leaves_no_checkpoint(self):
        self.run_import(self.export("export.xml", [record(m, m) for m in range(3)]))
        self.assertFalse(os.path.exists(self.checkpoint))

    def test_sleep_stages_keep_the_value_the_app_sends(self):
        # HKCategoryValueSleepAnalysis raw values; every sleep reader filters on them.
        stages = {"InBed": 0, "AsleepUnspecified": 1, "Asleep": 1, "Awake": 2, "AsleepCore": 3, "AsleepDeep": 4,
                  "AsleepREM": 5}
        path = self.export("export.xml", [record(m, f"HKCategoryValueSleepAnalysis{name}", SLEEP)
                                          for m, name in enumerate(stages)])
        self.assertEqual(self.values(self.run_import(path)), list(stages.values()))

    def test_a_rerun_fills_a_missing_value_and_changes_no_other(self):
        # Earlier versions stored every sleep stage without its value.
        sql = " ".join(self.load().build_insert_sql([self.row()]).split())
        self.assertIn("DO UPDATE SET value = EXCLUDED.value "
                      "WHERE healthkit_metrics.value IS NULL AND EXCLUDED.value IS NOT NULL "
                      # InBed and a stage can start together; the stage's value is not InBed's.
                      "AND healthkit_metrics.ended_at IS NOT DISTINCT FROM EXCLUDED.ended_at;", sql)

    def test_a_missing_value_is_filled_within_one_insert_too(self):
        end, later = "2026-12-20T10:30:00+00:00", "2026-12-20T18:00:00+00:00"
        rows = [self.row(value=None, ended_at=end), self.row(value=70, ended_at=later), self.row(value=80, ended_at=end)]
        sql = self.load().build_insert_sql(rows)
        self.assertEqual([value for value in ("NULL", 70, 80) if f"$,{value},$" in sql], [80])

    def test_one_insert_never_names_a_key_twice(self):
        # Postgres refuses a DO UPDATE that meets the same row twice, and the whole batch with it.
        rows = [self.row(value=60), self.row(value=70), self.row(value=80, started_at="2026-12-20T05:00:00-05:00"),
                self.row(value=90, source_device="iPhone")]
        sql = self.load().build_insert_sql(rows)
        self.assertEqual([value for value in (60, 70, 80, 90) if f",{value}," in sql], [60, 90])

    def row(self, **changes):
        return {"metric_type": HEART_RATE, "value": 60, "unit": "count/min", "source_device": "Watch",
                "started_at": "2026-12-20T10:00:00+00:00", "ended_at": None, **changes}

    def test_values_that_are_not_numbers_stay_null(self):
        path = self.export("export.xml", [record(0, "nan"), record(1, "HKCategoryValueNotApplicable", "HKCategoryTypeIdentifierMindfulSession")])
        self.assertEqual(self.values(self.run_import(path)), [None, None])


if __name__ == "__main__":
    unittest.main()
