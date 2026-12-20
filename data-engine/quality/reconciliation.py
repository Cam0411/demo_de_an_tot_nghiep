"""Cross-source reconciliation, stored per business day in ops_reconciliation_results.

Checks:
  * webhook_coverage     – every SePay transaction seen by the API poll was also delivered by webhook
  * incoming_payment_match – incoming transfers that could not be matched to an order (count & amount)
  * ga4_vs_orders        – GA4 purchase events vs revenue orders in Firebase (tracking loss indicator)

    python -m quality.reconciliation --start-date 2026-11-01 --end-date 2026-11-20
"""

from __future__ import annotations

import argparse
import json
import sys
import uuid
from datetime import date, timedelta

from sqlalchemy import text

from config.settings import get_settings
from monitoring.logger import configure_logging, get_logger
from storage.database import dumps, utc_offset

log = get_logger("reconciliation")

LOCAL_DATE = "DATE(CONVERT_TZ(transaction_at, '+00:00', :tz_offset))"

CHECKS: dict[str, str] = {
    "webhook_coverage": f"""
        SELECT {LOCAL_DATE} AS business_date,
               SUM(seen_via_api = 1) AS expected,
               SUM(seen_via_api = 1 AND seen_via_webhook = 1) AS actual,
               JSON_OBJECT('webhook_only', SUM(seen_via_webhook = 1 AND seen_via_api = 0)) AS details
          FROM stg_sepay_transactions
         WHERE tenant_id = :tenant_id AND {LOCAL_DATE} BETWEEN :start_date AND :end_date
         GROUP BY {LOCAL_DATE}""",
    "incoming_payment_match": """
        SELECT payment_date AS business_date,
               COUNT(*) AS expected,
               SUM(match_status = 'matched') AS actual,
               JSON_OBJECT(
                   'unmatched_amount', COALESCE(SUM(CASE WHEN match_status <> 'matched' THEN amount END), 0),
                   'no_code', SUM(match_status = 'no_code'),
                   'order_not_found', SUM(match_status = 'order_not_found'),
                   'amount_mismatch', SUM(match_status = 'amount_mismatch')) AS details
          FROM fact_payments
         WHERE tenant_id = :tenant_id AND transfer_type = 'in' AND payment_date BETWEEN :start_date AND :end_date
         GROUP BY payment_date""",
    "ga4_vs_orders": """
        SELECT business_date, revenue_orders_count AS expected, COALESCE(ga4_purchases, 0) AS actual,
               JSON_OBJECT('order_revenue', order_revenue, 'ga4_purchase_revenue', ga4_purchase_revenue) AS details
          FROM mart_daily_business
         WHERE tenant_id = :tenant_id AND business_date BETWEEN :start_date AND :end_date
           AND (revenue_orders_count > 0 OR COALESCE(ga4_purchases, 0) > 0)""",
}

# Tolerated relative difference before a check is flagged.
TOLERANCE = {"webhook_coverage": 0.0, "incoming_payment_match": 0.1, "ga4_vs_orders": 0.2}


def classify(check: str, expected: float, actual: float) -> str:
    if expected == actual:
        return "ok"
    base = max(expected, 1)
    ratio = abs(expected - actual) / base
    if ratio <= TOLERANCE[check]:
        return "warn"
    return "mismatch"


def run_reconciliation(engine, start: date, end: date, tenant_id: str | None = None) -> list[dict]:
    s = get_settings()
    params = {
        "tenant_id": tenant_id or s.tenant_id,
        "start_date": start,
        "end_date": end,
        "tz_offset": utc_offset(s.business_timezone),
    }
    run_id = str(uuid.uuid4())
    out = []
    with engine.begin() as conn:
        for name, sql in CHECKS.items():
            for r in conn.execute(text(sql), {k: v for k, v in params.items() if f":{k}" in sql}).mappings():
                expected, actual = float(r["expected"] or 0), float(r["actual"] or 0)
                status = classify(name, expected, actual)
                row = {
                    "check": name,
                    "business_date": r["business_date"],
                    "expected": expected,
                    "actual": actual,
                    "difference": actual - expected,
                    "status": status,
                    "details": json.loads(r["details"]) if isinstance(r["details"], str) else r["details"],
                }
                out.append(row)
                conn.execute(
                    text(
                        """INSERT INTO ops_reconciliation_results
                             (recon_run_id, check_name, tenant_id, business_date, expected, actual, difference, status, details)
                           VALUES (:id, :c, :t, :d, :e, :a, :diff, :s, :details)"""
                    ),
                    dict(
                        id=run_id,
                        c=name,
                        t=params["tenant_id"],
                        d=r["business_date"],
                        e=expected,
                        a=actual,
                        diff=actual - expected,
                        s=status,
                        details=r["details"] if isinstance(r["details"], str) else dumps(r["details"]),
                    ),
                )
    mismatches = [r for r in out if r["status"] == "mismatch"]
    log.info("reconciliation finished", extra={"rows": len(out), "mismatches": len(mismatches)})
    return out


def main(argv: list[str] | None = None) -> int:
    from storage.database import get_engine

    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--start-date", type=date.fromisoformat)
    p.add_argument("--end-date", type=date.fromisoformat)
    p.add_argument("--tenant")
    args = p.parse_args(argv)
    configure_logging(fmt="text", force=True)
    end = args.end_date or date.today() - timedelta(days=1)
    start = args.start_date or end - timedelta(days=6)
    print(json.dumps(run_reconciliation(get_engine(), start, end, args.tenant), indent=2, default=str))
    return 0


if __name__ == "__main__":
    sys.exit(main())
