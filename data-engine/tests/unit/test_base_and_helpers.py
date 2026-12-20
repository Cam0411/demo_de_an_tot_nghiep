from datetime import UTC, date, datetime

import pytest

from connectors.base.base_connector import BaseConnector, Batch, ConnectionCheck, RunContext, TransformedBatch
from connectors.base.cli import base_context, build_parser, run_cli
from orchestration.task_helpers import manual_window, reference_date
from transformations.runner import split_statements


class RecordingTracker:
    def __init__(self):
        self.events = []

    def start(self, **kw):
        self.events.append(("start", kw["run_id"]))

    def finish(self, run_id, **kw):
        self.events.append(("finish", kw["loaded"]))

    def fail(self, run_id, **kw):
        self.events.append(("fail", kw["error"]))


class Dummy(BaseConnector):
    source_name = "dummy"

    def __init__(self, fail_on=None, **kw):
        super().__init__(**kw)
        self.fail_on = fail_on
        self.loaded = []

    def test_connection(self):
        return ConnectionCheck("dummy", True, "ok")

    def extract(self, ctx):
        for i in range(3):
            if i == self.fail_on:
                raise RuntimeError("boom")
            yield Batch(entity="x", records=[{"i": i}], partition=str(i))

    def transform(self, batch, ctx):
        return TransformedBatch(entity="x", raw_rows=batch.records, staging_rows=batch.records)

    def load(self, batch, ctx):
        self.loaded.append(batch)
        return len(batch.staging_rows)


def test_run_success_tracks_and_counts():
    t = RecordingTracker()
    r = Dummy(tracker=t).run(RunContext(source="dummy", entity="x"))
    assert (r.status, r.records_extracted, r.records_loaded, r.batches) == ("success", 3, 3, 3)
    assert t.events[0][0] == "start" and t.events[-1] == ("finish", 3)
    assert r.batch_id == t.events[0][1]


def test_run_failure_is_recorded_and_reraised():
    t = RecordingTracker()
    c = Dummy(fail_on=1, tracker=t)
    with pytest.raises(RuntimeError):
        c.run(RunContext(source="dummy", entity="x"))
    assert t.events[-1][0] == "fail" and "boom" in t.events[-1][1]
    assert len(c.loaded) == 1  # first batch committed, nothing after the failure


def test_dry_run_never_loads():
    c = Dummy(tracker=RecordingTracker())
    r = c.run(RunContext(source="dummy", entity="x", dry_run=True))
    assert r.status == "dry_run" and c.loaded == []


def test_cli_exit_codes(capsys):
    parser = build_parser("x")
    assert (
        run_cli(parser, lambda a: Dummy(tracker=RecordingTracker()), lambda a: [base_context(a, "dummy", "x")], []) == 0
    )
    assert run_cli(build_parser("x"), lambda a: Dummy(), lambda a: [], ["--test-connection"]) == 0
    with pytest.raises(SystemExit):
        run_cli(
            build_parser("x"),
            lambda a: Dummy(),
            lambda a: [],
            ["--start-date", "2026-11-05", "--end-date", "2026-11-01"],
        )


def test_cli_infers_backfill_mode_from_dates():
    args = build_parser("x").parse_args(["--start-date", "2026-11-01", "--end-date", "2026-11-02"])
    assert base_context(args, "s", "e").mode == "backfill"
    args = build_parser("x").parse_args(["--full-refresh"])
    assert base_context(args, "s", "e").mode == "full_refresh"


def test_manual_window_validation():
    assert manual_window({"params": {"start_date": "2026-11-01", "end_date": "2026-11-02"}}) == (
        date(2026, 11, 1),
        date(2026, 11, 2),
    )
    assert manual_window({"params": {"start_date": None, "end_date": None}}) == (None, None)
    with pytest.raises(ValueError):
        manual_window({"params": {"start_date": "2026-11-01"}})
    with pytest.raises(ValueError):
        manual_window({"params": {"start_date": "2026-11-05", "end_date": "2026-11-01"}})


def test_reference_date_uses_business_timezone():
    # 2026-11-20 20:00 UTC is already 2026-11-21 in Vietnam
    assert reference_date({"data_interval_end": datetime(2026, 11, 20, 20, tzinfo=UTC)}) == date(2026, 11, 21)


def test_split_statements_ignores_comments():
    sql = "-- a; comment\nDELETE FROM x;\nINSERT INTO x\nSELECT 1;\n"
    assert split_statements(sql) == ["DELETE FROM x", "INSERT INTO x\nSELECT 1"]
