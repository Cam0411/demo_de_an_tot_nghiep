# Airflow DAG (the scheduler only parses files mentioning "airflow" and "dag")
"""GA4 → raw/staging. Daily, reprocessing the last GA4_LOOKBACK_DAYS days (GA4 data settles late)."""

import sys  # noqa: I001
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))  # data-engine root
TZ = "Asia/Ho_Chi_Minh"
import pendulum  # noqa: E402

from orchestration.compat import Asset, Param, dag, get_current_context, task  # noqa: E402
from orchestration.task_helpers import DEFAULT_ARGS, WINDOW_PARAMS_DOC, check_connection, run_connector  # noqa: E402

GA4_STAGING = Asset("warehouse://data_flow/stg_ga4")


@dag(
    dag_id="ga4_daily",
    schedule="15 6 * * *",
    start_date=pendulum.datetime(2026, 11, 1, tz=TZ),
    catchup=False,
    max_active_runs=1,
    default_args=DEFAULT_ARGS,
    tags=["source", "ga4"],
    params={
        "start_date": Param(None, type=["null", "string"], description=WINDOW_PARAMS_DOC),
        "end_date": Param(None, type=["null", "string"], description=WINDOW_PARAMS_DOC),
    },
    doc_md=__doc__,
)
def ga4_daily():
    @task(retries=2)
    def verify_access():
        return check_connection("ga4")

    @task(outlets=[GA4_STAGING])
    def extract_reports():
        # one isolated run per report (log_type ga4_traffic / ga4_events / ga4_ecommerce)
        from connectors.ga4.reports import REPORTS

        context, results, errors = get_current_context(), {}, {}
        for report in REPORTS:
            try:
                results[report] = run_connector("ga4", report, context)
            except Exception as exc:  # noqa: BLE001 - the other reports still run
                errors[report] = f"{type(exc).__name__}: {exc}"
        if errors:
            raise RuntimeError(f"GA4 reports failed: {errors}")
        return results

    verify_access() >> extract_reports()


ga4_daily()
