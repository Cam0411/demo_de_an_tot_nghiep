"""Run the whole daily pipeline without Airflow (cron, local development, emergency rerun).

    python -m scripts.run_all
    python -m scripts.run_all --start-date 2026-11-01 --end-date 2026-11-20 --skip ga4

Order: sources (each isolated: one failing source does not stop the others) -> warehouse -> quality
-> reconciliation -> BigQuery copy (skipped when no BigQuery key/project is found).
"""

from __future__ import annotations

import argparse
import sys
from datetime import date

from connectors.base.base_connector import RunContext
from monitoring.logger import configure_logging, get_logger

log = get_logger("run_all")


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--start-date", type=date.fromisoformat)
    p.add_argument("--end-date", type=date.fromisoformat)
    p.add_argument(
        "--skip", nargs="*", default=[], choices=["ga4", "firebase", "sepay", "warehouse", "quality", "reconciliation", "bigquery"]
    )
    args = p.parse_args(argv)
    configure_logging(fmt="text", force=True)

    from connectors.firebase.connector import FirebaseConnector
    from connectors.ga4.connector import GA4Connector
    from connectors.sepay.connector import SepayConnector
    from quality.reconciliation import run_reconciliation
    from quality.rules import assert_no_errors, run_checks
    from storage.database import get_engine
    from transformations.runner import build_warehouse, default_window

    mode = "backfill" if args.start_date else "incremental"
    failures = []

    def ctx(source, entity):
        return RunContext(source=source, entity=entity, mode=mode, start_date=args.start_date, end_date=args.end_date)

    jobs = []
    if "ga4" not in args.skip:
        from connectors.ga4.reports import REPORTS

        for report in REPORTS:  # one isolated run per GA4 report (log_type ga4_<report>)
            jobs.append((f"ga4:{report}", lambda r=report: GA4Connector().run(ctx("ga4", r))))
    if "firebase" not in args.skip:
        fb = FirebaseConnector()
        for name in fb.entities:
            jobs.append((f"firebase:{name}", lambda n=name: fb.run(ctx("firebase", n))))
    if "sepay" not in args.skip:
        jobs.append(("sepay", lambda: SepayConnector().run(ctx("sepay", "transactions"))))
    for name, job in jobs:
        try:
            r = job()
            print(f"[OK]   {name:<20} extracted={r.records_extracted} loaded={r.records_loaded}")
        except Exception as exc:  # noqa: BLE001
            failures.append(name)
            print(f"[FAIL] {name:<20} {type(exc).__name__}: {exc}")

    start, end = default_window()
    start, end = args.start_date or start, args.end_date or end
    engine = get_engine()
    if "warehouse" not in args.skip:
        build_warehouse(engine, start, end)
        print(f"[OK]   warehouse            {start}..{end}")
    if "quality" not in args.skip:
        try:
            assert_no_errors(run_checks(engine, start, end))
            print("[OK]   quality")
        except Exception as exc:  # noqa: BLE001
            failures.append("quality")
            print(f"[FAIL] quality              {exc}")
    if "reconciliation" not in args.skip:
        mism = [r for r in run_reconciliation(engine, start, end) if r["status"] == "mismatch"]
        print(f"[OK]   reconciliation       mismatches={len(mism)}")
    if "bigquery" not in args.skip:
        from config.settings import get_settings
        from monitoring.execution_tracker import ExecutionTracker
        from storage.bigquery_sync import BigQuerySync

        if not get_settings().bigquery_configured:
            print("[SKIP] bigquery             no BigQuery key/project found")
        else:
            try:
                report = BigQuerySync(engine, tracker=ExecutionTracker(engine)).run(start, end)
                bad = [t.table for t in report.tables if t.error]
                if bad:
                    failures.append("bigquery")
                    print(f"[FAIL] bigquery             failed tables: {bad}")
                else:
                    print(f"[OK]   bigquery             rows={report.rows} tables={len(report.tables)}")
            except Exception as exc:  # noqa: BLE001
                failures.append("bigquery")
                print(f"[FAIL] bigquery             {type(exc).__name__}: {exc}")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
