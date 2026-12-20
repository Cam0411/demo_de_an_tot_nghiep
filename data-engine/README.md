# data-engine

Python package for connectors, webhook, transformations, data quality and Airflow DAGs.
See the root `README.md` for setup and `docs/` for details.

```
config/            settings (env), firebase_entities.yaml, ga4-service-account.json (your key, git-ignored)
connectors/base/   BaseConnector lifecycle, shared CLI, exceptions
connectors/ga4/    reports.py (report specs) · client.py · transformer.py · connector.py (CLI)
connectors/firebase/ client.py · transformer.py · connector.py (CLI)
connectors/sepay/  models.py · client.py (API v2) · webhook.py (FastAPI) · connector.py (CLI)
storage/           MySQL engine, repository (insert / upsert / replace partition), get_mysql_connection()
transformations/   runner.py + sql/ (facts and marts)
quality/           rules.py (DQ) · reconciliation.py
orchestration/     Airflow compat + task helpers (no extraction logic in DAGs)
monitoring/        structured logging, execution tracker (ops_pipeline_runs, ops_checkpoints)
scripts/           migrate, check_connections, run_all
dags/              Airflow 3 DAGs
tests/             unit (no DB) + integration (TEST_WAREHOUSE_DSN)
```
