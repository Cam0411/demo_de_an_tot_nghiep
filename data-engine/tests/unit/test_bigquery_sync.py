"""BigQuery sync: type mapping, value conversion, table selection and run orchestration (no network)."""

from datetime import UTC, date, datetime, timedelta, timezone
from decimal import Decimal

import pytest

from config.settings import get_settings
from connectors.base.exceptions import ConfigurationError
from storage import bigquery_sync as B


@pytest.mark.parametrize(
    "dt,ct,p,s,expected",
    [
        ("tinyint", "tinyint(1)", None, None, "BOOL"),
        ("tinyint", "tinyint(4)", None, None, "INT64"),
        ("bigint", "bigint", None, None, "INT64"),
        ("decimal", "decimal(18,2)", 18, 2, "NUMERIC"),
        ("decimal", "decimal(40,2)", 40, 2, "BIGNUMERIC"),
        ("datetime", "datetime(6)", None, None, "TIMESTAMP"),
        ("date", "date", None, None, "DATE"),
        ("json", "json", None, None, "JSON"),
        ("varchar", "varchar(255)", None, None, "STRING"),
        ("text", "text", None, None, "STRING"),
        ("double", "double", None, None, "FLOAT64"),
    ],
)
def test_mysql_to_bigquery_types(dt, ct, p, s, expected):
    assert B.mysql_to_bq_type(dt, ct, p, s) == expected


def test_values_are_converted_without_losing_precision_or_time_zone():
    assert B.to_bq_value(Decimal("1234567890123.45"), "NUMERIC") == "1234567890123.45"
    assert B.to_bq_value(1, "BOOL") is True
    assert B.to_bq_value(datetime(2026, 11, 20, 2, 0, 0, 5), "TIMESTAMP") == "2026-11-20 02:00:00.000005"
    vn = timezone(timedelta(hours=7))
    assert B.to_bq_value(datetime(2026, 11, 20, 9, 0, tzinfo=vn), "TIMESTAMP") == "2026-11-20 02:00:00.000000"
    assert B.to_bq_value(date(2026, 11, 20), "DATE") == "2026-11-20"
    assert B.to_bq_value('{"a": [1, "x"]}', "JSON") == {"a": [1, "x"]}
    assert B.to_bq_value(b"\x00\x01", "BYTES") == "AAE="
    assert B.to_bq_value(None, "STRING") is None


def test_schema_adds_synced_at_column():
    schema = B.bq_schema([B.Column("tenant_id", "STRING"), B.Column("amount", "NUMERIC")])
    assert [f.name for f in schema] == ["tenant_id", "amount", B.SYNCED_AT]
    assert all(f.mode == "NULLABLE" for f in schema)


def test_table_selection(monkeypatch):
    sync = B.BigQuerySync(engine=None, client=object())
    names = [t.name for t in sync.selected_tables()]
    assert "mart_daily_business" in names and "stg_sepay_transactions" in names
    assert not any(n.startswith("raw_") for n in names)
    assert [t.name for t in sync.selected_tables(["fact_orders"])] == ["fact_orders"]
    with pytest.raises(ConfigurationError, match="Unknown table"):
        sync.selected_tables(["nope"])

    monkeypatch.setenv("BQ_SYNC_INCLUDE_RAW", "true")
    get_settings.cache_clear()
    assert any(t.name.startswith("raw_") for t in B.BigQuerySync(None, client=object()).selected_tables())


def test_project_defaults_to_key_file(monkeypatch, tmp_path):
    key = tmp_path / "key.json"
    key.write_text('{"type": "service_account", "project_id": "alert-nimbus-484012-j6"}')
    monkeypatch.delenv("BQ_PROJECT_ID", raising=False)
    monkeypatch.setenv("BQ_CREDENTIALS", str(key))
    get_settings.cache_clear()
    assert get_settings().bigquery_project == "alert-nimbus-484012-j6"
    monkeypatch.setenv("BQ_PROJECT_ID", "other-project")
    get_settings.cache_clear()
    assert get_settings().bigquery_project == "other-project"


def test_missing_project_is_a_clear_error(monkeypatch, tmp_path):
    monkeypatch.delenv("BQ_PROJECT_ID", raising=False)
    monkeypatch.setenv("BQ_CREDENTIALS", str(tmp_path / "absent.json"))
    monkeypatch.setenv("GOOGLE_APPLICATION_CREDENTIALS", str(tmp_path / "absent.json"))
    get_settings.cache_clear()
    with pytest.raises(ConfigurationError, match="project unknown"):
        B.make_client(get_settings())


class RecordingTracker:
    def __init__(self):
        self.calls = []

    def start(self, **kw):
        self.calls.append(("start", kw))

    def finish(self, run_id, **kw):
        self.calls.append(("finish", kw))

    def fail(self, run_id, **kw):
        self.calls.append(("fail", kw))


class StubSync(B.BigQuerySync):
    """Replaces the per-table work so run() orchestration can be tested alone."""

    def __init__(self, fail_on=(), **kw):
        super().__init__(engine=None, client=object(), **kw)
        self.fail_on = set(fail_on)
        self.seen = []

    def ensure_dataset(self):
        return None

    def sync_table(self, spec, window, full, dry_run=False):
        self.seen.append((spec.name, window, full))
        if spec.name in self.fail_on:
            raise RuntimeError("boom")
        return B.TableSyncResult(spec.name, "full", rows=2)


def test_run_continues_after_a_failed_table_and_records_failure():
    tracker = RecordingTracker()
    sync = StubSync(fail_on={"fact_orders"}, tracker=tracker)
    report = sync.run(date(2026, 11, 1), date(2026, 11, 3))
    assert not report.ok
    assert len(report.tables) == len(B.DEFAULT_TABLES)  # the other tables still ran
    assert [c[0] for c in tracker.calls] == ["start", "fail"]
    assert "fact_orders: RuntimeError: boom" in tracker.calls[1][1]["error"]
    # ops_* tables are copied after the run is closed, so BigQuery shows it finished
    assert [n for n, *_ in sync.seen][-3:] == [
        "ops_pipeline_runs",
        "ops_data_quality_results",
        "ops_reconciliation_results",
    ]
    assert all(w == (date(2026, 11, 1), date(2026, 11, 3)) for _, w, _ in sync.seen)


def test_run_default_window_and_validation():
    tracker = RecordingTracker()
    report = StubSync(tracker=tracker).run()
    assert report.ok and report.rows == 2 * len(B.DEFAULT_TABLES)
    start = tracker.calls[0][1]
    assert (start["end_date"] - start["start_date"]).days == get_settings().bq_sync_lookback_days - 1
    assert start["source"] == "bigquery" and start["mode"] == "incremental"
    with pytest.raises(ConfigurationError):
        StubSync().run(date(2026, 11, 3), None)
    with pytest.raises(ConfigurationError):
        StubSync().run(date(2026, 11, 3), date(2026, 11, 1))


def test_dry_run_writes_nothing():
    tracker = RecordingTracker()
    StubSync(tracker=tracker).run(dry_run=True)
    assert tracker.calls == []


def test_ts_is_utc_wall_clock():
    assert B._ts(datetime(2026, 1, 1, 7, 0, tzinfo=timezone(timedelta(hours=7)))) == "2026-01-01 00:00:00.000000"
    assert B._ts(datetime(2026, 1, 1, tzinfo=UTC)) == "2026-01-01 00:00:00.000000"


# ---- incremental upsert (B6) and post-load checks (B7) ------------------------------------------------
class ModeSync(B.BigQuerySync):
    def __init__(self, exists=True, watermark=None, **kw):
        super().__init__(engine=None, client=object(), **kw)
        self._exists, self._wm, self.saved = exists, watermark, []

    def _table_exists(self, name):
        return self._exists

    def _get_watermark(self, spec):
        return self._wm


WM = datetime(2026, 11, 23, 6, 0, 0)
ORDERS = B.SyncTable("stg_firebase_orders", watermark="loaded_at")
MART = B.SyncTable("mart_daily_business", "business_date")
WINDOW = (date(2026, 11, 21), date(2026, 11, 23))


def test_mode_choice():
    lag = timedelta(minutes=get_settings().bq_sync_watermark_lag_minutes)
    assert ModeSync(watermark=WM)._choose_mode(ORDERS, WINDOW, full=False) == ("upsert", WM - lag, WM)
    assert ModeSync(watermark=None)._choose_mode(ORDERS, WINDOW, full=False)[0] == "full"  # no checkpoint yet
    assert ModeSync(exists=False, watermark=WM)._choose_mode(ORDERS, WINDOW, full=False)[0] == "full"
    assert ModeSync(watermark=WM)._choose_mode(ORDERS, WINDOW, full=True)[0] == "full"
    assert ModeSync()._choose_mode(MART, WINDOW, full=False)[0] == "window"
    assert ModeSync()._choose_mode(B.SyncTable("fact_orders"), WINDOW, full=False)[0] == "full"


def test_upsert_tables_are_the_ones_without_hard_deletes():
    by = {t.name: t for t in B.DEFAULT_TABLES}
    assert by["stg_sepay_transactions"].watermark == "updated_at"
    assert by["stg_firebase_orders"].watermark == "loaded_at"
    assert by["stg_firebase_order_items"].watermark is None  # lines are deleted -> full copy
    assert by["fact_orders"].watermark is None  # rebuilt by transformations -> full copy
    assert by["stg_firebase_orders"].partition == "created_at"
    assert all(t.watermark for t in B.RAW_TABLES)  # raw is append-only: ingested_at


class FakeBQ:
    def __init__(self, answers):
        self.answers, self.sql = list(answers), []

    def query(self, sql, job_config=None):
        self.sql.append(sql)
        value = self.answers.pop(0)

        class Job:
            def result(self_inner):
                return iter([(value,)])

        return Job()


class VerifySync(B.BigQuerySync):
    def __init__(self, client, mysql_after):
        super().__init__(engine=None, client=client, settings=get_settings())
        self.mysql_after = mysql_after

    @property
    def dataset_ref(self):
        return "p.d"

    def _mysql_count(self, spec, where="", params=None):
        return self.mysql_after


def test_verify_passes_when_copy_matches():
    client = FakeBQ([870, 0])
    checks = VerifySync(client, 870)._verify(ORDERS, ["tenant_id", "order_id"], "upsert", None, 870)
    assert checks == {"mysql_rows_before": 870, "mysql_rows_after": 870, "bigquery_rows": 870, "duplicate_keys": 0}
    assert "GROUP BY `tenant_id`, `order_id` HAVING COUNT(*) > 1" in client.sql[1]


def test_verify_allows_rows_arriving_during_the_copy():
    # MySQL had 478 rows when we read, 480 now (webhook): BigQuery 478 or 479 or 480 are all fine
    VerifySync(FakeBQ([479, 0]), 480)._verify(ORDERS, ["dedupe_key"], "upsert", None, 478)


def test_verify_fails_on_missing_rows_or_duplicates():
    with pytest.raises(B.VerificationError, match="BigQuery has 860 rows, MySQL 870..870"):
        VerifySync(FakeBQ([860, 0]), 870)._verify(ORDERS, ["order_id"], "upsert", None, 870)
    with pytest.raises(B.VerificationError, match="3 duplicate primary keys"):
        VerifySync(FakeBQ([870, 3]), 870)._verify(ORDERS, ["order_id"], "upsert", None, 870)


def test_load_truncate_keeps_the_existing_table_clustering():
    """Sandbox reload of a table created earlier with other clustering: BigQuery refuses a different spec."""
    import io
    from types import SimpleNamespace

    from google.cloud import bigquery

    calls = {}

    class Client:
        project = "p"

        def get_table(self, tid):
            return SimpleNamespace(time_partitioning=None, range_partitioning=None, clustering_fields=["tenant_id"])

        def delete_table(self, *a, **k):
            calls["deleted"] = True

        def load_table_from_file(self, fh, tid, job_config, rewind):
            calls["cluster"] = job_config.clustering_fields
            return SimpleNamespace(result=lambda: None)

    sync = B.BigQuerySync(engine=None, client=Client())
    spec = B.SyncTable("stg_firebase_orders", cluster=("tenant_id", "order_id"), watermark="loaded_at")
    schema = [bigquery.SchemaField("tenant_id", "STRING"), bigquery.SchemaField("order_id", "STRING")]
    sync._load_truncate(spec, schema, io.BytesIO(b"{}"))
    assert calls == {"cluster": ["tenant_id"]}
