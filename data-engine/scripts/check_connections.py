"""Verify credentials and access for every source and the warehouse.

    python -m scripts.check_connections            # all
    python -m scripts.check_connections ga4 sepay  # subset

Exit code 0 only when every checked component is reachable.
"""

from __future__ import annotations

import json
import sys

from config.settings import get_settings
from connectors.base.base_connector import ConnectionCheck
from monitoring.logger import configure_logging

REQUIRED_TABLES = {
    "ops_pipeline_runs",
    "stg_ga4_traffic",
    "stg_firebase_orders",
    "stg_sepay_transactions",
    "mart_daily_business",
}


def check_warehouse() -> ConnectionCheck:
    try:
        from sqlalchemy import text

        from storage.database import get_engine, ping

        engine = get_engine()
        version = ping(engine)
        with engine.connect() as conn:
            database = conn.execute(text("SELECT DATABASE()")).scalar()
            tables = {
                r[0]
                for r in conn.execute(
                    text("SELECT table_name FROM information_schema.tables WHERE table_schema = DATABASE()")
                )
            }
        missing = REQUIRED_TABLES - tables
        detail = f"{version}, database `{database}`"
        if missing:
            detail += f"; tables missing {sorted(missing)} - run `python -m scripts.migrate`"
        return ConnectionCheck("warehouse", not missing, detail)
    except Exception as exc:  # noqa: BLE001
        return ConnectionCheck("warehouse", False, f"{type(exc).__name__}: {exc}")


def check_bigquery() -> ConnectionCheck:
    try:
        from storage.bigquery_sync import BigQuerySync
        from storage.database import get_engine

        if not get_settings().bigquery_configured:
            return ConnectionCheck("bigquery", False, "no BigQuery key/project found")
        ok, detail = BigQuerySync(get_engine()).test_connection()
        return ConnectionCheck("bigquery", ok, detail)
    except Exception as exc:  # noqa: BLE001
        return ConnectionCheck("bigquery", False, f"{type(exc).__name__}: {exc}")


def _connector_check(name: str) -> ConnectionCheck:
    try:
        if name == "ga4":
            from connectors.ga4.connector import GA4Connector as C
        elif name == "firebase":
            from connectors.firebase.connector import FirebaseConnector as C
        else:
            from connectors.sepay.connector import SepayConnector as C
        return C().test_connection()
    except Exception as exc:  # noqa: BLE001
        return ConnectionCheck(name, False, f"{type(exc).__name__}: {exc}")


def main(argv: list[str] | None = None) -> int:
    configure_logging(fmt="text", force=True)
    wanted = (argv if argv is not None else sys.argv[1:]) or ["warehouse", "ga4", "firebase", "sepay", "bigquery"]
    s = get_settings()
    results = []
    for name in wanted:
        if name == "warehouse":
            check = check_warehouse()
        elif name == "bigquery":
            check = check_bigquery()
        else:
            check = _connector_check(name)
        results.append(check)
        mark = "OK  " if check.ok else "FAIL"
        print(f"[{mark}] {check.source:<10} {check.detail}")
        if check.extra:
            print("        " + json.dumps(check.extra, default=str, ensure_ascii=False))
    print(f"\nenvironment={s.environment} tenant={s.tenant_id}")
    return 0 if all(c.ok for c in results) else 1


if __name__ == "__main__":
    sys.exit(main())
