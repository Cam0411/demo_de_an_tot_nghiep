# Airflow DAG (the scheduler only parses files mentioning "airflow" and "dag")
"""Data quality rules, triggered every time the marts are rebuilt. Fails on any 'error' rule."""

import sys  # noqa: I001
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))  # data-engine root
TZ = "Asia/Ho_Chi_Minh"
import pendulum  # noqa: E402

from orchestration.compat import Asset, dag, get_current_context, task  # noqa: E402
from orchestration.task_helpers import DEFAULT_ARGS, run_quality  # noqa: E402


@dag(
    dag_id="data_quality",
    schedule=[Asset("warehouse://data_flow/marts")],
    start_date=pendulum.datetime(2026, 11, 1, tz=TZ),
    catchup=False,
    max_active_runs=1,
    default_args={**DEFAULT_ARGS, "retries": 0},
    tags=["quality"],
    doc_md=__doc__,
)
def data_quality():
    @task
    def check_rules():
        return run_quality(get_current_context())

    check_rules()


data_quality()
