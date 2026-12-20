"""Functions executed by Airflow tasks. They only translate the Airflow context into
connector calls — no extraction logic lives in DAG files.

Kept free of Airflow imports so they are unit-testable.
"""

from __future__ import annotations

from datetime import date, datetime, timedelta
from typing import Any
from zoneinfo import ZoneInfo

from config.settings import get_settings
from connectors.base.base_connector import RunContext
from connectors.base.exceptions import ConnectorAuthError, SourceUnavailableError
from monitoring.logger import configure_logging

DEFAULT_ARGS = {
    "owner": "data-platform",
    "retries": 3,
    "retry_delay": timedelta(minutes=5),
    "retry_exponential_backoff": True,
    "max_retry_delay": timedelta(minutes=30),
    "execution_timeout": timedelta(hours=2),
}

WINDOW_PARAMS_DOC = "Leave empty for the normal schedule. Fill both (YYYY-MM-DD) for a manual backfill / rebuild."


def _parse(value: Any) -> date | None:
    if not value:
        return None
    return value if isinstance(value, date) else date.fromisoformat(str(value))


def manual_window(context: dict) -> tuple[date | None, date | None]:
    params = context.get("params") or {}
    start, end = _parse(params.get("start_date")), _parse(params.get("end_date"))
    if (start is None) != (end is None):
        raise ValueError("Provide both start_date and end_date, or neither")
    if start and end and end < start:
        raise ValueError("end_date must be on or after start_date")
    return start, end


def reference_date(context: dict) -> date:
    """Business-timezone date of the run (data interval end, logical date, or now for manual runs)."""
    tz = ZoneInfo(get_settings().business_timezone)
    ref = context.get("data_interval_end") or context.get("logical_date") or datetime.now(tz)
    return ref.astimezone(tz).date()


def run_connector(source: str, entity: str, context: dict, options: dict | None = None) -> dict:
    configure_logging()
    start, end = manual_window(context)
    mode = "backfill" if start else "incremental"
    if source == "ga4":
        from connectors.ga4.connector import GA4Connector as C

        if start is None:  # scheduled: lookback window relative to the run date, so reruns are reproducible
            end = reference_date(context) - timedelta(days=1)
            start = end - timedelta(days=get_settings().ga4_lookback_days - 1)
    elif source == "firebase":
        from connectors.firebase.connector import FirebaseConnector as C
    elif source == "sepay":
        from connectors.sepay.connector import SepayConnector as C
    else:
        raise ValueError(f"Unknown source {source}")
    ctx = RunContext(
        source=source,
        entity=entity,
        mode=mode,
        start_date=start,
        end_date=end,
        triggered_by=f"airflow:{context.get('dag').dag_id if context.get('dag') else 'unknown'}",
        options=dict(options or {}),
    )
    result = C().run(ctx)
    return {k: v for k, v in result.to_dict().items() if k != "details"}  # small XCom


def check_connection(source: str) -> dict:
    configure_logging()
    if source == "ga4":
        from connectors.ga4.connector import GA4Connector as C
    elif source == "firebase":
        from connectors.firebase.connector import FirebaseConnector as C
    else:
        from connectors.sepay.connector import SepayConnector as C
    check = C().test_connection()
    if not check.ok:
        # Auth problems will not fix themselves on retry, but outages might.
        exc_type = (
            ConnectorAuthError if "Auth" in check.detail or "denied" in check.detail.lower() else SourceUnavailableError
        )
        raise exc_type(check.detail)
    return {"source": check.source, "detail": check.detail}


def build_warehouse(context: dict, days: int = 3) -> dict:
    configure_logging()
    from storage.database import get_engine
    from transformations.runner import build_warehouse as build

    start, end = manual_window(context)
    if start is None:
        end = reference_date(context)
        start = end - timedelta(days=days - 1)
    return build(get_engine(), start, end)


def run_quality(context: dict, days: int = 3) -> list[dict]:
    configure_logging()
    from quality.rules import assert_no_errors, run_checks
    from storage.database import get_engine

    start, end = manual_window(context)
    if start is None:
        end = reference_date(context)
        start = end - timedelta(days=days - 1)
    results = run_checks(get_engine(), start, end)
    assert_no_errors(results)
    return results


def run_reconciliation(context: dict, days: int = 7) -> dict:
    configure_logging()
    from quality.reconciliation import run_reconciliation as recon
    from storage.database import get_engine

    start, end = manual_window(context)
    if start is None:
        end = reference_date(context) - timedelta(days=1)
        start = end - timedelta(days=days - 1)
    rows = recon(get_engine(), start, end)
    return {"rows": len(rows), "mismatches": sum(1 for r in rows if r["status"] == "mismatch")}


def sync_bigquery(context: dict) -> dict:
    """Copy MySQL staging/facts/marts/ops to BigQuery (window = manual dates or BQ_SYNC_LOOKBACK_DAYS)."""
    configure_logging()
    from monitoring.execution_tracker import ExecutionTracker
    from storage.bigquery_sync import BigQuerySync
    from storage.database import get_engine

    settings = get_settings()
    if not settings.bigquery_configured:
        return {"skipped": "no BigQuery key/project found"}
    start, end = manual_window(context)
    if start is None:
        end = reference_date(context)
        start = end - timedelta(days=settings.bq_sync_lookback_days - 1)
    engine = get_engine()
    report = BigQuerySync(engine, tracker=ExecutionTracker(engine)).run(
        start, end, triggered_by=f"airflow:{context.get('dag').dag_id if context.get('dag') else 'unknown'}"
    )
    if not report.ok:
        failed = {t.table: t.error for t in report.tables if t.error}
        raise RuntimeError(f"BigQuery sync failed for {failed}")
    return {"rows": report.rows, "tables": len(report.tables)}
