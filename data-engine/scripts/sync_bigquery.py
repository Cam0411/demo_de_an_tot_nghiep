"""Push the MySQL warehouse to BigQuery (GA4 + Firebase + SePay staging, facts, marts, ops).

    python -m scripts.sync_bigquery --test-connection          # key, project, dataset, permissions
    python -m scripts.sync_bigquery                            # normal run: last BQ_SYNC_LOOKBACK_DAYS days
    python -m scripts.sync_bigquery --full                     # copy everything (first load / repair)
    python -m scripts.sync_bigquery --start-date 2026-11-01 --end-date 2026-11-20
    python -m scripts.sync_bigquery --tables mart_daily_business,fact_orders
    python -m scripts.sync_bigquery --dry-run                  # count rows, write nothing

Tables without a date column are always copied completely (atomic WRITE_TRUNCATE).
Exit code 1 if any table failed.
"""

from __future__ import annotations

import argparse
import sys
from datetime import date

from config.settings import get_settings
from monitoring.logger import configure_logging


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--start-date", type=date.fromisoformat)
    p.add_argument("--end-date", type=date.fromisoformat)
    p.add_argument("--full", action="store_true", help="Copy every row of every selected table")
    p.add_argument("--tables", help="Comma-separated subset (default: BQ_SYNC_TABLES or all)")
    p.add_argument("--dry-run", action="store_true")
    p.add_argument("--test-connection", action="store_true")
    args = p.parse_args(argv)
    configure_logging(fmt="text", force=True)

    from monitoring.execution_tracker import ExecutionTracker
    from storage.bigquery_sync import BigQuerySync
    from storage.database import get_engine

    s = get_settings()
    if not s.bigquery_configured:
        print("BigQuery project unknown: no key file in data-engine/config/ (or set BQ_PROJECT_ID)")
        return 2
    engine = get_engine()
    sync = BigQuerySync(engine, tracker=ExecutionTracker(engine))
    if args.test_connection:
        ok, detail = sync.test_connection()
        print(f"[{'OK  ' if ok else 'FAIL'}] bigquery   {detail}")
        return 0 if ok else 1

    report = sync.run(
        args.start_date,
        args.end_date,
        tables=args.tables.split(",") if args.tables else None,
        full=args.full,
        dry_run=args.dry_run,
    )
    for t in report.tables:
        mark = "FAIL" if t.error else "OK  "
        extra = t.error or (t.window or "")
        print(f"[{mark}] {t.table:<32} {t.mode:<14} rows={t.rows:<8} {t.seconds:>7}s  {extra}")
    print(f"\nBigQuery dataset {s.bigquery_project}.{s.bq_dataset}: {report.rows} rows, run_id={report.run_id}")
    return 0 if report.ok else 1


if __name__ == "__main__":
    sys.exit(main())
