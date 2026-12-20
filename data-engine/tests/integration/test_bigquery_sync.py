"""MySQL (TEST_WAREHOUSE_DSN) -> BigQuery, against the BigQuery emulator.

    ./bigquery-emulator --project=test-project --port=9050   # github.com/goccy/bigquery-emulator
    export BQ_TEST_ENDPOINT=http://127.0.0.1:9050
    pytest tests/integration/test_bigquery_sync.py

Against a real (throwaway) project instead: BQ_TEST_REAL=1 BQ_TEST_PROJECT=<project> BQ_CREDENTIALS=<key>.
Each test uses its own dataset it_<random>; delete them afterwards.
"""

import os
import uuid
from datetime import date, datetime

import pytest
from sqlalchemy import text

from config.settings import get_settings
from storage.bigquery_sync import BigQuerySync

pytestmark = pytest.mark.integration
ENDPOINT = os.environ.get("BQ_TEST_ENDPOINT")


@pytest.fixture
def bq_sync(clean_db, monkeypatch):
    if not ENDPOINT and os.environ.get("BQ_TEST_REAL") != "1":
        pytest.skip("BQ_TEST_ENDPOINT (emulator) or BQ_TEST_REAL=1 + BQ_TEST_PROJECT (real project) not set")
    monkeypatch.setenv("BQ_PROJECT_ID", os.environ.get("BQ_TEST_PROJECT", "test-project"))
    if ENDPOINT:
        monkeypatch.setenv("BQ_API_ENDPOINT", ENDPOINT)
    monkeypatch.setenv("BQ_DATASET", "it_" + uuid.uuid4().hex[:8])  # isolated dataset per test
    get_settings.cache_clear()
    from monitoring.execution_tracker import ExecutionTracker

    return BigQuerySync(clean_db, tracker=ExecutionTracker(clean_db))


def mart_row(day, revenue):
    return dict(t="shop_test", d=day, oc=3, roc=2, rev=revenue, pc=1, pa=500000, mp=1, up=0, s=100, es=60)


INSERT_MART = """INSERT INTO mart_daily_business (tenant_id, business_date, orders_count, revenue_orders_count,
    order_revenue, payments_in_count, payments_in_amount, matched_payments, unmatched_payments, sessions, engaged_sessions)
    VALUES (:t, :d, :oc, :roc, :rev, :pc, :pa, :mp, :up, :s, :es)"""

INSERT_ORDER = """INSERT INTO stg_firebase_orders (tenant_id, order_id, order_code, status, total_amount, currency,
    created_at, is_deleted, last_seen_batch_id) VALUES ('shop_test', :id, :code, 'delivered', :amt, 'VND', :at, 0, 'b1')"""


def bq_rows(sync, sql):
    return [tuple(r) for r in sync.client.query(sql.replace("{ds}", sync.dataset_ref)).result()]


def test_full_then_window_then_changes_propagate(bq_sync, clean_db):
    with clean_db.begin() as c:
        for i, d in enumerate([date(2026, 11, 1), date(2026, 11, 2), date(2026, 11, 3)]):
            c.execute(text(INSERT_MART), mart_row(d, 1_000_000 * (i + 1)))
        c.execute(text(INSERT_ORDER), dict(id="o1", code="DTV-1", amt="1250000.50", at=datetime(2026, 11, 1, 3)))
        c.execute(text(INSERT_ORDER), dict(id="o2", code="DTV-2", amt="99000", at=datetime(2026, 11, 2, 3)))

    tables = ["mart_daily_business", "stg_firebase_orders", "ops_pipeline_runs"]
    first = bq_sync.run(date(2026, 11, 2), date(2026, 11, 3), tables=tables)
    assert first.ok
    # first sync of a table copies everything even with a window
    assert {t.table: t.mode for t in first.tables}["mart_daily_business"] == "full"
    assert bq_rows(bq_sync, "SELECT COUNT(*), SUM(order_revenue) FROM `{ds}.mart_daily_business`") == [(3, 6_000_000)]
    assert bq_rows(
        bq_sync, "SELECT order_id, CAST(total_amount AS STRING) FROM `{ds}.stg_firebase_orders` ORDER BY 1"
    ) == [
        ("o1", "1250000.5"),
        ("o2", "99000"),
    ]

    # MySQL changes: a day in the window is rebuilt, a day outside the window changes,
    # an order is deleted in Firestore (the connector flags it is_deleted and bumps loaded_at)
    with clean_db.begin() as c:
        c.execute(text("UPDATE mart_daily_business SET order_revenue = 7000000 WHERE business_date = '2026-11-03'"))
        c.execute(text("UPDATE mart_daily_business SET order_revenue = 1 WHERE business_date = '2026-11-01'"))
        c.execute(
            text("UPDATE stg_firebase_orders SET is_deleted = 1, loaded_at = UTC_TIMESTAMP(6) WHERE order_id = 'o2'")
        )
    second = bq_sync.run(date(2026, 11, 2), date(2026, 11, 3), tables=tables)
    assert second.ok
    by = {t.table: t for t in second.tables}
    assert by["mart_daily_business"].mode == "window" and by["mart_daily_business"].rows == 2
    assert by["stg_firebase_orders"].mode == "upsert"
    assert bq_rows(
        bq_sync, "SELECT CAST(business_date AS STRING), order_revenue FROM `{ds}.mart_daily_business` ORDER BY 1"
    ) == [
        ("2026-11-01", 1_000_000),  # outside the window: untouched
        ("2026-11-02", 2_000_000),
        ("2026-11-03", 7_000_000),
    ]
    assert bq_rows(bq_sync, "SELECT order_id, is_deleted FROM `{ds}.stg_firebase_orders` ORDER BY 1") == [
        ("o1", False),
        ("o2", True),
    ]

    # a row removed with DELETE cannot be seen by an incremental copy: the post-load check catches it,
    # the table is reported as failed, and --full repairs it
    with clean_db.begin() as c:
        c.execute(text("DELETE FROM stg_firebase_orders WHERE order_id = 'o2'"))
    caught = bq_sync.run(tables=["stg_firebase_orders"])
    assert not caught.ok and "BigQuery has 2 rows, MySQL 1..1" in caught.tables[0].error
    repaired = bq_sync.run(tables=["stg_firebase_orders"], full=True)
    assert repaired.ok and bq_rows(bq_sync, "SELECT order_id FROM `{ds}.stg_firebase_orders`") == [("o1",)]

    # re-running is idempotent
    assert bq_sync.run(date(2026, 11, 2), date(2026, 11, 3), tables=tables).ok  # (run 3)
    assert bq_rows(bq_sync, "SELECT COUNT(*) FROM `{ds}.mart_daily_business`") == [(3,)]

    # the runs are tracked in MySQL and copied to BigQuery
    with clean_db.connect() as c:
        runs = c.execute(text("SELECT status FROM ops_pipeline_runs WHERE source = 'bigquery'")).scalars().all()
    assert sorted(runs) == ["failed"] + ["success"] * 4
    assert bq_rows(bq_sync, "SELECT COUNT(*) FROM `{ds}.ops_pipeline_runs` WHERE source = 'bigquery'")[0][0] >= 2


@pytest.mark.skipif(
    os.environ.get("BQ_TEST_REAL") != "1",
    reason="goccy/bigquery-emulator cannot update table schemas; run with a real test project and BQ_TEST_REAL=1",
)
def test_new_mysql_column_is_added_to_bigquery(bq_sync, clean_db):
    with clean_db.begin() as c:
        c.execute(text(INSERT_ORDER), dict(id="o1", code="DTV-1", amt="10", at=datetime(2026, 11, 1)))
    assert bq_sync.run(tables=["stg_firebase_orders"]).ok
    with clean_db.begin() as c:
        c.execute(text("ALTER TABLE stg_firebase_orders ADD COLUMN sales_channel VARCHAR(30) NULL"))
        c.execute(text("UPDATE stg_firebase_orders SET sales_channel = 'web'"))
    try:
        assert bq_sync.run(tables=["stg_firebase_orders"]).ok
        assert bq_rows(bq_sync, "SELECT sales_channel FROM `{ds}.stg_firebase_orders`") == [("web",)]
    finally:
        with clean_db.begin() as c:
            c.execute(text("ALTER TABLE stg_firebase_orders DROP COLUMN sales_channel"))


def test_upsert_sends_only_changed_rows_and_never_duplicates(bq_sync, clean_db):
    with clean_db.begin() as c:
        for i in range(5):
            c.execute(text(INSERT_ORDER), dict(id=f"o{i}", code=f"DTV-{i}", amt="100", at=datetime(2026, 11, 1, 3)))
        for i in range(5):  # loaded on 1..5 October: the checkpoint becomes 5 October (o4)
            c.execute(
                text(f"UPDATE stg_firebase_orders SET loaded_at = '2026-10-0{i + 1} 08:00:00' WHERE order_id = 'o{i}'")
            )
    first = bq_sync.run(tables=["stg_firebase_orders"])
    assert first.ok and first.tables[0].mode == "full" and first.tables[0].rows == 5
    assert first.tables[0].checks["duplicate_keys"] == 0

    with clean_db.begin() as c:  # one order changes, one is deleted in Firestore (flag), one is new
        c.execute(
            text("UPDATE stg_firebase_orders SET status='refunded', loaded_at=UTC_TIMESTAMP(6) WHERE order_id='o1'")
        )
        c.execute(text("UPDATE stg_firebase_orders SET is_deleted=1, loaded_at=UTC_TIMESTAMP(6) WHERE order_id='o2'"))
        c.execute(text(INSERT_ORDER), dict(id="o9", code="DTV-9", amt="900", at=datetime(2026, 11, 2, 3)))
    second = bq_sync.run(tables=["stg_firebase_orders"])
    t = second.tables[0]
    # sent: the 3 changed rows + o4, whose loaded_at equals the checkpoint (>= never misses a boundary row)
    assert second.ok and t.mode == "upsert" and t.rows == 4
    assert bq_rows(
        bq_sync, "SELECT order_id, status, is_deleted FROM `{ds}.stg_firebase_orders` ORDER BY order_id"
    ) == [
        ("o0", "delivered", False),
        ("o1", "refunded", False),
        ("o2", "delivered", True),
        ("o3", "delivered", False),
        ("o4", "delivered", False),
        ("o9", "delivered", False),
    ]
    # re-running sends the same rows again (>= watermark) without creating duplicates
    third = bq_sync.run(tables=["stg_firebase_orders"])
    assert third.ok and third.tables[0].checks == {**third.tables[0].checks, "duplicate_keys": 0, "bigquery_rows": 6}
    with clean_db.connect() as c:
        wm = c.execute(
            text("SELECT value FROM ops_checkpoints WHERE source='bigquery' AND entity='stg_firebase_orders'")
        ).scalar_one()
        verdict = c.execute(
            text(
                "SELECT passed FROM ops_data_quality_results WHERE rule_name='bigquery_copy_matches' ORDER BY id DESC LIMIT 1"
            )
        ).scalar_one()
    assert wm > "2026-11-01" and verdict == 1
