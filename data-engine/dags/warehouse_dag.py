# Airflow DAG (the scheduler only parses files mentioning "airflow" and "dag")
"""Staging → warehouse facts → marts. Hourly over a rolling 3-day window (one transaction)."""

import sys  # noqa: I001
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))  # data-engine root
TZ = "Asia/Ho_Chi_Minh"
import pendulum  # noqa: E402

from orchestration.compat import Asset, Param, dag, get_current_context, task  # noqa: E402
from orchestration.task_helpers import DEFAULT_ARGS, WINDOW_PARAMS_DOC, build_warehouse  # noqa: E402

MARTS = Asset("warehouse://data_flow/marts")


@dag(
    dag_id="warehouse_build",
    schedule="45 * * * *",
    start_date=pendulum.datetime(2026, 11, 1, tz=TZ),
    catchup=False,
    max_active_runs=1,
    default_args=DEFAULT_ARGS,
    tags=["warehouse"],
    params={
        "start_date": Param(None, type=["null", "string"], description=WINDOW_PARAMS_DOC),
        "end_date": Param(None, type=["null", "string"], description=WINDOW_PARAMS_DOC),
    },
    doc_md=__doc__,
)
def warehouse_build():
    @task(outlets=[MARTS])
    def build():
        return build_warehouse(get_current_context())

    build()


warehouse_build()
