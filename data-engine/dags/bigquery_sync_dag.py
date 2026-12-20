# Airflow DAG (the scheduler only parses files mentioning "airflow" and "dag")
"""MySQL warehouse → BigQuery. Runs every time warehouse_build refreshes the marts (Asset trigger).

Manual trigger with start_date/end_date re-sends that window; tables without a date column are always
copied completely. Skipped (no-op) when no key file / project is found.
"""

import sys  # noqa: I001
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))  # data-engine root
TZ = "Asia/Ho_Chi_Minh"
import pendulum  # noqa: E402

from orchestration.compat import Asset, Param, dag, get_current_context, task  # noqa: E402
from orchestration.task_helpers import DEFAULT_ARGS, WINDOW_PARAMS_DOC, sync_bigquery  # noqa: E402


@dag(
    dag_id="bigquery_sync",
    schedule=[Asset("warehouse://data_flow/marts")],
    start_date=pendulum.datetime(2026, 11, 1, tz=TZ),
    catchup=False,
    max_active_runs=1,
    default_args=DEFAULT_ARGS,
    tags=["warehouse", "bigquery"],
    params={
        "start_date": Param(None, type=["null", "string"], description=WINDOW_PARAMS_DOC),
        "end_date": Param(None, type=["null", "string"], description=WINDOW_PARAMS_DOC),
    },
    doc_md=__doc__,
)
def bigquery_sync():
    @task
    def sync():
        return sync_bigquery(get_current_context())

    sync()


bigquery_sync()
