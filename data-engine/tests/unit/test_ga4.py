from datetime import date, timedelta
from decimal import Decimal

import pytest

from connectors.base.base_connector import RunContext
from connectors.base.exceptions import ConfigurationError, SchemaCompatibilityError
from connectors.ga4 import transformer as T
from connectors.ga4.connector import GA4Connector
from monitoring.execution_tracker import NullTracker
from tests.fakes import FakeGA4Client


def make(client=None):
    return GA4Connector(client=client or FakeGA4Client(), tracker=NullTracker())


def test_plan_drops_incompatible_optional_metric_and_records_reason():
    c = make(FakeGA4Client(incompatible={"ecommercePurchases"}))
    plans = c.plan_reports(["ecommerce"])
    assert "ecommercePurchases" not in plans["ecommerce"].metrics
    assert plans["ecommerce"].dropped_metrics == {"ecommercePurchases": "incompatible with report dimensions"}


def test_plan_fails_when_required_metric_unavailable():
    c = make(FakeGA4Client(available_metrics={"sessions"}))
    with pytest.raises(SchemaCompatibilityError, match="required metrics unusable"):
        c.plan_reports(["traffic"])


def test_incremental_window_uses_lookback(monkeypatch):
    c = make()
    monkeypatch.setattr(c, "_today", lambda: date(2026, 11, 21))
    ctx = c.prepare(RunContext(source="ga4", entity="all", tenant_id="t"))
    assert (ctx.start_date, ctx.end_date) == (date(2026, 11, 18), date(2026, 11, 20))  # lookback 3


def test_full_refresh_requires_dates():
    with pytest.raises(ConfigurationError):
        make().prepare(RunContext(source="ga4", entity="all", mode="full_refresh"))


def test_unknown_report_rejected():
    with pytest.raises(ConfigurationError, match="Unknown GA4 report"):
        make().prepare(RunContext(source="ga4", entity="x", options={"reports": ["nope"]}))


def test_extract_paginates_and_yields_one_batch_per_report_day():
    client = FakeGA4Client(rows_per_day=5)
    c = make(client)
    c.settings.ga4_page_size = 2
    ctx = c.prepare(
        RunContext(
            source="ga4",
            entity="all",
            start_date=date(2026, 11, 1),
            end_date=date(2026, 11, 2),
            options={"reports": ["traffic"]},
        )
    )
    batches = list(c.extract(ctx))
    assert [b.partition for b in batches] == ["traffic:2026-11-01", "traffic:2026-11-02"]
    assert all(len(b.records) == 5 for b in batches)
    offsets = [call[4] for call in client.calls if call[0][0] == "date"]
    assert offsets == [0, 2, 4, 0, 2, 4]


def test_transform_types_and_preserves_raw_strings():
    c = make()
    ctx = c.prepare(
        RunContext(
            source="ga4",
            entity="all",
            start_date=date(2026, 11, 1),
            end_date=date(2026, 11, 1),
            tenant_id="t",
            options={"reports": ["traffic"]},
        )
    )
    batch = next(c.extract(ctx))
    tb = c.transform(batch, ctx)
    s = tb.staging_rows[0]
    assert s["sessions"] == 100 and isinstance(s["sessions"], int)
    assert s["engagement_rate"] == Decimal("0.6")
    assert s["report_date"] == date(2026, 11, 1)
    assert tb.raw_rows[0]["metrics"]["sessions"] == "100"  # untouched source value
    assert tb.raw_rows[0]["source_metadata"]["metric_types"]["engagementRate"] == "TYPE_FLOAT"


def test_optional_metric_missing_becomes_null():
    c = make(
        FakeGA4Client(
            available_metrics={"eventCount", "sessions", "totalUsers", "newUsers", "engagedSessions", "engagementRate"}
        )
    )
    ctx = c.prepare(
        RunContext(
            source="ga4",
            entity="all",
            start_date=date(2026, 11, 1),
            end_date=date(2026, 11, 1),
            tenant_id="t",
            options={"reports": ["ecommerce"]},
        )
    )
    tb = c.transform(next(c.extract(ctx)), ctx)
    assert tb.staging_rows[0]["purchase_revenue"] is None
    assert tb.staging_rows[0]["event_count"] == 5


def test_duplicate_dimension_rows_are_rejected():
    rows = [{"report_date": date(2026, 11, 1), "dimension_key": "a"}] * 2
    with pytest.raises(Exception, match="Duplicate"):
        T.check_unique_keys(rows)


def test_dry_run_writes_nothing():
    c = make()
    result = c.run(
        RunContext(source="ga4", entity="all", start_date=date(2026, 11, 1), end_date=date(2026, 11, 2), dry_run=True)
    )
    assert result.status == "dry_run" and result.records_loaded == 0 and result.batches == 6


def test_parse_metric_handles_types():
    assert T.parse_metric("12", "TYPE_INTEGER") == 12
    assert T.parse_metric("1.5", "TYPE_CURRENCY") == Decimal("1.5")
    assert T.parse_metric("", "TYPE_INTEGER") is None
    assert T.dimension_key({"date": "x", "a": "1"}, ("date", "a")) == T.dimension_key(
        {"date": "y", "a": "1"}, ("date", "a")
    )
    assert date(2026, 1, 2) == T.parse_ga4_date("20260102")
    assert timedelta  # keep import used
