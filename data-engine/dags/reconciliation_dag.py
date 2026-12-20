# Airflow DAG (the scheduler only parses files mentioning "airflow" and "dag")
"""Daily cross-source reconciliation for the previous 7 days (SePay webhook vs API, payments vs orders, GA4 vs orders)."""

import sys  # noqa: I001
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))  # data-engine root
TZ = "Asia/Ho_Chi_Minh"
import pendulum  # noqa: E402

from orchestration.compat import Param, dag, get_current_context, task  # noqa: E402
from orchestration.task_helpers import DEFAULT_ARGS, WINDOW_PARAMS_DOC, run_reconciliation  # noqa: E402


@dag(
    dag_id="reconciliation",
    schedule="30 7 * * *",
    start_date=pendulum.datetime(2026, 11, 1, tz=TZ),
    catchup=False,
    max_active_runs=1,
    default_args=DEFAULT_ARGS,
    tags=["quality", "reconciliation"],
    params={
        "start_date": Param(None, type=["null", "string"], description=WINDOW_PARAMS_DOC),
        "end_date": Param(None, type=["null", "string"], description=WINDOW_PARAMS_DOC),
    },
    doc_md=__doc__,
)
def reconciliation():
    @task
    def reconcile():
        return run_reconciliation(get_current_context())

    reconcile()


reconciliation()
