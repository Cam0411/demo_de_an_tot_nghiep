"""Data quality rules. Each rule is a SQL query returning one number compared to a threshold.

    python -m quality.rules                         # check last 3 days, exit 1 on any failed 'error' rule
    python -m quality.rules --start-date 2026-11-01 --end-date 2026-11-20

Results are stored in ops_data_quality_results for the operations dashboard.
"""

from __future__ import annotations

import argparse
import json
import operator
import sys
import uuid
from dataclasses import dataclass
from datetime import date
from typing import Literal

from sqlalchemy import text

from config.settings import get_settings
from connectors.base.exceptions import DataQualityError
from monitoring.logger import configure_logging, get_logger
from storage.database import dumps, utc_offset

log = get_logger("quality")
OPS = {"<=": operator.le, ">=": operator.ge, "==": operator.eq, "<": operator.lt}


@dataclass(frozen=True)
class Rule:
    name: str
    source: str
    severity: Literal["error", "warn"]
    sql: str
    op: str
    threshold: float
    description: str
    requires_source: str | None = None  # skip unless this staging table has rows (source not connected yet)


LOCAL_DATE = "DATE(CONVERT_TZ({col}, '+00:00', :tz_offset))"  # UTC DATETIME -> business date

RULES: list[Rule] = [
    Rule(
        "ga4_days_missing",
        "ga4",
        "error",
        """WITH RECURSIVE days (d) AS (
               SELECT CAST(:start_date AS DATE)
               UNION ALL SELECT d + INTERVAL 1 DAY FROM days WHERE d < CAST(:end_date AS DATE) - INTERVAL 1 DAY)
           SELECT COUNT(*) FROM days
            WHERE d < CAST(:end_date AS DATE)
              AND NOT EXISTS (SELECT 1 FROM stg_ga4_traffic t WHERE t.tenant_id = :tenant_id AND t.report_date = days.d)""",
        "<=",
        0,
        "Every day before today has GA4 traffic rows",
        "stg_ga4_traffic",
    ),
    Rule(
        "ga4_negative_metrics",
        "ga4",
        "error",
        """SELECT COUNT(*) FROM stg_ga4_traffic
            WHERE tenant_id = :tenant_id AND report_date BETWEEN :start_date AND :end_date
              AND (sessions < 0 OR total_users < 0 OR engaged_sessions > sessions)""",
        "<=",
        0,
        "No negative GA4 metrics; engaged sessions <= sessions",
    ),
    Rule(
        "sepay_invalid_amounts",
        "sepay",
        "error",
        f"""SELECT COUNT(*) FROM stg_sepay_transactions
            WHERE tenant_id = :tenant_id AND {LOCAL_DATE.format(col="transaction_at")} BETWEEN :start_date AND :end_date
              AND (amount IS NULL OR amount <= 0)""",
        "<=",
        0,
        "Bank transactions have a positive amount",
    ),
    Rule(
        "sepay_possible_duplicates",
        "sepay",
        "warn",
        f"""SELECT COUNT(*) FROM (
               SELECT 1 FROM stg_sepay_transactions
                WHERE tenant_id = :tenant_id AND {LOCAL_DATE.format(col="transaction_at")} BETWEEN :start_date AND :end_date
                GROUP BY account_number, transfer_type, amount, content, DATE_FORMAT(transaction_at, '%Y-%m-%d %H:%i')
               HAVING COUNT(*) > 1) x""",
        "<=",
        0,
        "Same amount + content in the same minute under different reference codes",
    ),
    Rule(
        "sepay_webhook_gaps",
        "sepay",
        "warn",
        f"""SELECT COUNT(*) FROM stg_sepay_transactions
            WHERE tenant_id = :tenant_id AND seen_via_api = 1 AND seen_via_webhook = 0
              AND {LOCAL_DATE.format(col="transaction_at")} BETWEEN :start_date AND :end_date""",
        "<=",
        0,
        "Transactions found by the API poll but never delivered by webhook",
    ),
    Rule(
        "firebase_orders_missing_amount",
        "firebase",
        "warn",
        f"""SELECT COUNT(*) FROM stg_firebase_orders
            WHERE tenant_id = :tenant_id AND is_deleted = 0 AND (total_amount IS NULL OR total_amount < 0)
              AND {LOCAL_DATE.format(col="created_at")} BETWEEN :start_date AND :end_date""",
        "<=",
        0,
        "Orders have a non-negative total amount",
    ),
    Rule(
        "firebase_orders_missing_created_at",
        "firebase",
        "error",
        """SELECT COUNT(*) FROM stg_firebase_orders
            WHERE tenant_id = :tenant_id AND is_deleted = 0 AND created_at IS NULL""",
        "<=",
        0,
        "Orders have a creation timestamp (needed for daily reporting)",
    ),
    Rule(
        "unmatched_incoming_payment_ratio",
        "reconciliation",
        "warn",
        """SELECT COALESCE(AVG(CASE WHEN match_status = 'matched' THEN 0 ELSE 1 END), 0)
             FROM fact_payments
            WHERE tenant_id = :tenant_id AND transfer_type = 'in' AND payment_date BETWEEN :start_date AND :end_date""",
        "<=",
        0.2,
        "At most 20% of incoming transfers cannot be matched to an order",
        "fact_payments",
    ),
    Rule(
        "pipeline_failures_24h",
        "ops",
        "warn",
        """SELECT COUNT(*) FROM ops_pipeline_runs
            WHERE status = 'failed' AND started_at > UTC_TIMESTAMP(6) - INTERVAL 24 HOUR""",
        "<=",
        0,
        "No failed pipeline runs in the last 24 hours",
    ),
    Rule(
        "sepay_freshness_hours",
        "sepay",
        "warn",
        """SELECT COALESCE(TIMESTAMPDIFF(SECOND, MAX(first_seen_at), UTC_TIMESTAMP(6)) / 3600, 0)
             FROM stg_sepay_transactions WHERE tenant_id = :tenant_id""",
        "<=",
        48,
        "A SePay transaction was received in the last 48 hours",
        "stg_sepay_transactions",
    ),
]


def run_checks(
    engine, start: date, end: date, tenant_id: str | None = None, rules: list[Rule] | None = None
) -> list[dict]:
    settings = get_settings()
    params = {
        "tenant_id": tenant_id or settings.tenant_id,
        "start_date": start,
        "end_date": end,
        "tz_offset": utc_offset(settings.business_timezone),
    }
    check_run_id = str(uuid.uuid4())
    results = []
    with engine.begin() as conn:
        for rule in rules or RULES:
            if rule.requires_source:
                has_rows = conn.execute(
                    text(f"SELECT EXISTS (SELECT 1 FROM {rule.requires_source} WHERE tenant_id = :tenant_id)"),
                    {"tenant_id": params["tenant_id"]},
                ).scalar()
                if not has_rows:
                    results.append({"rule": rule.name, "skipped": True, "reason": f"{rule.requires_source} is empty"})
                    continue
            observed = conn.execute(text(rule.sql), {k: v for k, v in params.items() if f":{k}" in rule.sql}).scalar()
            observed = float(observed or 0)
            passed = OPS[rule.op](observed, rule.threshold)
            result = {
                "rule": rule.name,
                "source": rule.source,
                "severity": rule.severity,
                "passed": passed,
                "observed": observed,
                "threshold": rule.threshold,
                "description": rule.description,
            }
            results.append(result)
            conn.execute(
                text(
                    """INSERT INTO ops_data_quality_results
                         (check_run_id, rule_name, source, severity, passed, observed, threshold, details, window_start, window_end)
                       VALUES (:id, :rule, :source, :severity, :passed, :observed, :threshold, :details, :ws, :we)"""
                ),
                dict(
                    id=check_run_id,
                    rule=rule.name,
                    source=rule.source,
                    severity=rule.severity,
                    passed=passed,
                    observed=observed,
                    threshold=rule.threshold,
                    details=dumps({"description": rule.description}),
                    ws=start,
                    we=end,
                ),
            )
            level = log.info if passed else (log.error if rule.severity == "error" else log.warning)
            level("dq rule", extra={k: v for k, v in result.items() if k != "description"})
    return results


def assert_no_errors(results: list[dict]) -> None:
    failed = [r["rule"] for r in results if not r.get("skipped") and not r["passed"] and r["severity"] == "error"]
    if failed:
        raise DataQualityError(f"Blocking data quality rules failed: {failed}")


def main(argv: list[str] | None = None) -> int:
    from storage.database import get_engine
    from transformations.runner import default_window

    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--start-date", type=date.fromisoformat)
    p.add_argument("--end-date", type=date.fromisoformat)
    p.add_argument("--tenant")
    args = p.parse_args(argv)
    configure_logging(fmt="text", force=True)
    start, end = default_window()
    results = run_checks(get_engine(), args.start_date or start, args.end_date or end, args.tenant)
    print(json.dumps(results, indent=2, default=str))
    try:
        assert_no_errors(results)
    except DataQualityError as exc:
        print(str(exc), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
