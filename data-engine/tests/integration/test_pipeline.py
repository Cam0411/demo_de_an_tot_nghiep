"""End-to-end tests against a real MySQL 8 database (TEST_WAREHOUSE_DSN)."""

import json
import time
from datetime import UTC, date, datetime, timedelta, timezone

import httpx
import pytest
from fastapi.testclient import TestClient
from sqlalchemy import text

from config.settings import get_settings
from connectors.base.base_connector import RunContext
from connectors.firebase import transformer as FT
from connectors.firebase.connector import FirebaseConnector
from connectors.ga4.connector import GA4Connector
from connectors.sepay.client import SepayClient
from connectors.sepay.connector import SepayConnector
from connectors.sepay.webhook import compute_signature, create_app
from monitoring.execution_tracker import ExecutionTracker
from quality.reconciliation import run_reconciliation
from quality.rules import run_checks
from scripts.migrate import migrate
from tests.fakes import FakeFirestoreClient, FakeGA4Client, order_doc
from tests.unit.test_sepay import API_TXN, WEBHOOK
from transformations.runner import build_warehouse

pytestmark = pytest.mark.integration
UTC = UTC
VN = timezone(timedelta(hours=7))


def scalar(engine, sql, **p):
    with engine.connect() as c:
        return c.execute(text(sql), p).scalar()


def signed_post(client, payload, secret="whsec_test"):
    body = json.dumps(payload).encode()
    ts = str(int(time.time()))
    return client.post(
        "/webhooks/sepay",
        content=body,
        headers={
            "content-type": "application/json",
            "x-sepay-timestamp": ts,
            "x-sepay-signature": compute_signature(secret, ts, body),
        },
    )


def test_migrations_are_idempotent(engine):
    assert migrate(engine) == []


# ---------------------------------------------------------------- GA4
def test_ga4_load_is_idempotent_per_day(repo):
    tracker = ExecutionTracker(repo.engine)
    c = GA4Connector(repository=repo, tracker=tracker, client=FakeGA4Client(rows_per_day=2))

    def ctx():
        return RunContext(source="ga4", entity="all", start_date=date(2026, 11, 1), end_date=date(2026, 11, 2))

    r1 = c.run(ctx())
    assert r1.status == "success" and r1.batches == 6
    c2 = GA4Connector(repository=repo, tracker=tracker, client=FakeGA4Client(rows_per_day=2, sessions=150))
    c2.run(ctx())  # GA4 revised the numbers: rerun replaces, never duplicates
    e = repo.engine
    assert scalar(e, "select count(*) from stg_ga4_traffic") == 4
    assert scalar(e, "select sum(sessions) from stg_ga4_traffic") == 600
    assert scalar(e, "select count(*) from stg_ga4_ecommerce") == 16  # 4 events * 2 rows * 2 days
    assert scalar(e, "select count(*) from raw_ga4_traffic") == 8  # raw keeps every extraction
    assert scalar(e, "select count(*) from ops_pipeline_runs where source='ga4' and status='success'") == 2
    assert scalar(e, "select value from ops_checkpoints where source='ga4' and entity='traffic'") == "2026-11-02"


# ---------------------------------------------------------------- Firebase
def test_firebase_incremental_then_full_refresh_detects_deletes(repo):
    t0 = datetime(2026, 11, 20, 3, tzinfo=UTC)
    docs = [order_doc("o1", "DH000123", 250000, t0), order_doc("o2", "DH000124", 99000, t0 + timedelta(hours=1))]
    entities = FT.load_entities(get_settings().firebase_entities_file)
    tracker = ExecutionTracker(repo.engine)
    c = FirebaseConnector(
        repository=repo, tracker=tracker, client=FakeFirestoreClient({"orders": docs}), entities=entities
    )
    r = c.run(
        RunContext(source="firebase", entity="orders", start_date=date(2026, 11, 19), end_date=date(2026, 11, 21))
    )
    assert r.records_loaded == 2
    e = repo.engine
    assert scalar(e, "select total_amount from stg_firebase_orders where order_id='o1'") == 250000
    email = scalar(e, "select data->>'$.customerEmail' from raw_firebase_documents where document_id='o1'")
    assert email.startswith("h:"), "PII must be hashed before storage"
    # backfill must not move the incremental watermark
    assert scalar(e, "select count(*) from ops_checkpoints where source='firebase'") == 0

    c.run(RunContext(source="firebase", entity="orders", batch_size=1))  # scheduled run, sets watermark
    # orders are `sync: full` (the shop has no updatedAt): the watermark is the newest Firestore update_time
    # of the documents read (FakeFirestoreClient reports 2026-11-20 00:00 UTC for every document)
    assert (
        scalar(e, "select value from ops_checkpoints where source='firebase'")
        == datetime(2026, 11, 20, tzinfo=UTC).isoformat()
    )

    c._client = FakeFirestoreClient({"orders": docs[:1]})  # o2 deleted in Firestore
    r = c.run(RunContext(source="firebase", entity="orders", mode="full_refresh"))
    assert r.details["documents_marked_deleted"] == 1
    assert scalar(e, "select is_deleted from stg_firebase_orders where order_id='o2'") == 1
    assert scalar(e, "select is_deleted from stg_firebase_orders where order_id='o1'") == 0


# ---------------------------------------------------------------- SePay
def test_sepay_webhook_security_and_idempotency(repo):
    client = TestClient(create_app(get_settings(), repo))
    assert client.get("/healthz").json() == {"status": "ok"}
    assert signed_post(client, WEBHOOK).json() == {"success": True}
    assert signed_post(client, WEBHOOK).status_code == 200  # SePay retry: acknowledged, not duplicated
    assert signed_post(client, WEBHOOK, secret="wrong").status_code == 401
    assert signed_post(client, {**WEBHOOK, "id": 1, "transferType": "x"}).status_code == 400
    big = {**WEBHOOK, "id": 2, "content": "x" * 70_000}
    assert signed_post(client, big).status_code == 413
    e = repo.engine
    assert scalar(e, "select count(*) from raw_sepay_webhook_events") == 1
    assert scalar(e, "select count(*) from stg_sepay_transactions") == 1
    assert scalar(e, "select payment_code from stg_sepay_transactions") == "DH000123"


def test_sepay_api_merges_with_webhook_and_finds_gaps(repo):
    signed_post(TestClient(create_app(get_settings(), repo)), WEBHOOK)
    missed = {
        **API_TXN,
        "id": "uuid-2",
        "reference_number": "FT999",
        "amount_in": 120000,
        "transaction_content": "khach chuyen khoan",
        "transaction_date": "2026-11-20 15:00:00",
    }

    def handler(req):
        return httpx.Response(
            200, json={"status": "success", "data": [API_TXN, missed], "meta": {"pagination": {"has_more": False}}}
        )

    api = SepayClient("tok", rate_limit_per_sec=1000, transport=httpx.MockTransport(handler))
    c = SepayConnector(repository=repo, tracker=ExecutionTracker(repo.engine), client=api)
    c.run(
        RunContext(
            source="sepay",
            entity="transactions",
            mode="backfill",
            start_date=date(2026, 11, 20),
            end_date=date(2026, 11, 20),
        )
    )
    c.run(
        RunContext(
            source="sepay",
            entity="transactions",
            mode="backfill",
            start_date=date(2026, 11, 20),
            end_date=date(2026, 11, 20),
        )
    )  # rerun safe
    rows = repo.fetch_all("select * from stg_sepay_transactions order by amount desc")
    assert len(rows) == 2
    merged = rows[0]
    assert merged["webhook_id"] == 92704 and merged["api_id"] == API_TXN["id"]
    assert merged["seen_via_webhook"] and merged["seen_via_api"]
    assert rows[1]["seen_via_api"] and not rows[1]["seen_via_webhook"] and rows[1]["payment_code"] is None


# ---------------------------------------------------------------- Warehouse + quality + reconciliation
def test_end_to_end_warehouse_marts_quality_reconciliation(repo):
    e = repo.engine
    tracker = ExecutionTracker(e)
    day = date(2026, 11, 20)
    created = datetime(2026, 11, 20, 2, tzinfo=UTC)  # 09:00 in Vietnam
    docs = [
        order_doc("o1", "DH000123", 250000, created),
        order_doc("o2", "DH000124", 99000, created),
        order_doc("o3", "DH000125", 50000, created, status="cancelled"),
    ]
    FirebaseConnector(
        repository=repo,
        tracker=tracker,
        client=FakeFirestoreClient({"orders": docs}),
        entities=FT.load_entities(get_settings().firebase_entities_file),
    ).run(RunContext(source="firebase", entity="orders", start_date=day, end_date=day))
    GA4Connector(repository=repo, tracker=tracker, client=FakeGA4Client()).run(
        RunContext(source="ga4", entity="all", start_date=day - timedelta(days=1), end_date=day)
    )
    app = TestClient(create_app(get_settings(), repo))
    signed_post(app, WEBHOOK)  # DH000123, 250000 -> matched
    signed_post(
        app, {**WEBHOOK, "id": 2, "referenceCode": "R2", "content": "DH000124", "transferAmount": 90000}
    )  # mismatch
    signed_post(app, {**WEBHOOK, "id": 3, "referenceCode": "R3", "content": "tien nha"})  # no code
    signed_post(app, {**WEBHOOK, "id": 4, "referenceCode": "R4", "transferType": "out", "transferAmount": 10000})

    stats = build_warehouse(e, day - timedelta(days=1), day)
    assert stats["10_fact_orders"]["rows"] == 3
    statuses = {
        r["reference_number"]: r["match_status"]
        for r in repo.fetch_all("select reference_number, match_status from fact_payments")
    }
    assert statuses == {"MBVCB.3278907687": "matched", "R2": "amount_mismatch", "R3": "no_code", "R4": "outgoing"}

    m = repo.fetch_all("select * from mart_daily_business where business_date = :d", {"d": day})[0]
    assert m["orders_count"] == 3 and m["revenue_orders_count"] == 2 and m["order_revenue"] == 349000
    assert m["payments_in_count"] == 3 and m["payments_in_amount"] == 250000 + 90000 + 250000
    assert m["matched_payments"] == 1 and m["unmatched_payments"] == 2
    assert m["sessions"] == 200 and m["ga4_purchases"] == 4
    assert float(m["order_conversion_rate"]) == pytest.approx(0.01)
    assert scalar(e, "select count(*) from mart_marketing_channel_daily where business_date=:d", d=day) == 2
    assert scalar(e, "select count(*) from mart_payment_daily where business_date=:d", d=day) == 4

    # Rebuilding the same window is idempotent
    build_warehouse(e, day - timedelta(days=1), day)
    assert scalar(e, "select count(*) from mart_daily_business") == 2

    # A late order makes a previously unmatched payment match on the next build
    signed_post(app, {**WEBHOOK, "id": 5, "referenceCode": "R5", "content": "DH000999", "transferAmount": 77000})
    build_warehouse(e, day, day)
    assert scalar(e, "select match_status from fact_payments where reference_number='R5'") == "order_not_found"
    FirebaseConnector(
        repository=repo,
        tracker=tracker,
        client=FakeFirestoreClient({"orders": [order_doc("o9", "DH000999", 77000, created)]}),
        entities=FT.load_entities(get_settings().firebase_entities_file),
    ).run(RunContext(source="firebase", entity="orders", start_date=day, end_date=day))
    build_warehouse(e, day, day)
    assert scalar(e, "select match_status from fact_payments where reference_number='R5'") == "matched"

    results = {r["rule"]: r for r in run_checks(e, day - timedelta(days=1), day)}
    assert results["sepay_invalid_amounts"]["passed"]
    assert results["unmatched_incoming_payment_ratio"]["passed"] is False  # 2 of 4 unmatched > 20%
    assert results["ga4_days_missing"]["passed"]
    assert scalar(e, "select count(*) from ops_data_quality_results") >= 8

    recon = run_reconciliation(e, day, day)
    by_check = {r["check"]: r for r in recon}
    assert by_check["incoming_payment_match"]["expected"] == 4 and by_check["incoming_payment_match"]["actual"] == 2
    assert by_check["ga4_vs_orders"]["expected"] == 3 and by_check["ga4_vs_orders"]["actual"] == 4
    assert scalar(e, "select count(*) from ops_reconciliation_results") == len(recon)
