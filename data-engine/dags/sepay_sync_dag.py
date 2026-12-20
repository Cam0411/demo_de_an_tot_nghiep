# Airflow DAG (the scheduler only parses files mentioning "airflow" and "dag")
"""SePay API → staging every 30 minutes. Fills gaps if a webhook delivery was missed.

Real-time payments arrive through the webhook service (connectors/sepay/webhook.py); this DAG only
re-reads a recent window (SEPAY_OVERLAP_HOURS) and merges on dedupe_key, so it is safe to rerun.
"""

import sys  # noqa: I001
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))  # data-engine root
TZ = "Asia/Ho_Chi_Minh"
import pendulum  # noqa: E402

from orchestration.compat import Asset, Param, dag, get_current_context, task  # noqa: E402
from orchestration.task_helpers import DEFAULT_ARGS, WINDOW_PARAMS_DOC, run_connector  # noqa: E402

SEPAY_STAGING = Asset("warehouse://data_flow/stg_sepay")


@dag(
    dag_id="sepay_sync",
    schedule="*/30 * * * *",
    start_date=pendulum.datetime(2026, 11, 1, tz=TZ),
    catchup=False,
    max_active_runs=1,
    default_args={**DEFAULT_ARGS, "retries": 2},
    tags=["source", "sepay"],
    params={
        "start_date": Param(None, type=["null", "string"], description=WINDOW_PARAMS_DOC),
        "end_date": Param(None, type=["null", "string"], description=WINDOW_PARAMS_DOC),
    },
    doc_md=__doc__,
)
def sepay_sync():
    @task(outlets=[SEPAY_STAGING])
    def sync_transactions():
        return run_connector("sepay", "transactions", get_current_context())

    sync_transactions()


sepay_sync()
