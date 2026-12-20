# Airflow DAG (the scheduler only parses files mentioning "airflow" and "dag")
"""Firestore → raw/staging. Hourly incremental per configured entity (watermark + overlap).

One task per entity in config/firebase_entities.yaml, so one failing collection does not block the others.
Run with params start_date/end_date for a backfill. Use the CLI with --full-refresh for delete detection.
"""

import sys  # noqa: I001
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))  # data-engine root
TZ = "Asia/Ho_Chi_Minh"
import pendulum  # noqa: E402

from orchestration.compat import Asset, Param, dag, get_current_context, task  # noqa: E402
from orchestration.task_helpers import DEFAULT_ARGS, WINDOW_PARAMS_DOC, check_connection, run_connector  # noqa: E402

FIREBASE_STAGING = Asset("warehouse://data_flow/stg_firebase")


def _entities() -> list[str]:
    try:
        from config.settings import get_settings
        from connectors.firebase.transformer import load_entities

        return list(load_entities(get_settings().firebase_entities_file))
    except Exception:  # noqa: BLE001 - never break DAG parsing
        return ["orders"]


@dag(
    dag_id="firebase_daily",
    schedule="5 * * * *",
    start_date=pendulum.datetime(2026, 11, 1, tz=TZ),
    catchup=False,
    max_active_runs=1,
    default_args=DEFAULT_ARGS,
    tags=["source", "firebase"],
    params={
        "start_date": Param(None, type=["null", "string"], description=WINDOW_PARAMS_DOC),
        "end_date": Param(None, type=["null", "string"], description=WINDOW_PARAMS_DOC),
    },
    doc_md=__doc__,
)
def firebase_daily():
    @task(retries=2)
    def verify_access():
        return check_connection("firebase")

    check = verify_access()
    for name in _entities():

        @task(task_id=f"extract_{name}", outlets=[FIREBASE_STAGING])
        def extract(entity: str = name):
            return run_connector("firebase", entity, get_current_context())

        check >> extract()


firebase_daily()
