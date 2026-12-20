# Everything runs from Python virtualenvs (no Docker). Production: infrastructure/systemd/*.service
SHELL := /bin/bash
ENGINE := data-engine
PY := $(ENGINE)/.venv/bin/python
AIRFLOW_VENV := .venv-airflow
AIRFLOW_VERSION := 3.3.1
PY_MINOR := $(shell python3 -c 'import sys; print(f"{sys.version_info.major}.{sys.version_info.minor}")')
export AIRFLOW_HOME := $(CURDIR)/airflow-home
export AIRFLOW__CORE__DAGS_FOLDER := $(CURDIR)/$(ENGINE)/dags
export AIRFLOW__CORE__LOAD_EXAMPLES := False

.PHONY: bigquery bigquery-full dashboard-dev help venv migrate check test test-unit test-integration lint ga4 firebase sepay-backfill warehouse quality recon run-all webhook airflow-venv airflow backend-test

help:
	@grep -E '^[a-z0-9-]+:.*?## ' $(MAKEFILE_LIST) | awk -F':.*?## ' '{printf "  %-18s %s\n", $$1, $$2}'

venv: ## Create data-engine/.venv and install dependencies
	cd $(ENGINE) && python3 -m venv .venv && .venv/bin/pip install -U pip && .venv/bin/pip install -r requirements-dev.txt

migrate: ## Create/upgrade the warehouse tables in MYSQL_DATABASE
	cd $(ENGINE) && .venv/bin/python -m scripts.migrate

check: ## Verify warehouse + GA4 + Firebase + SePay access
	cd $(ENGINE) && .venv/bin/python -m scripts.check_connections

test: ## Unit + integration tests (integration needs TEST_WAREHOUSE_DSN, a MySQL *_test database)
	cd $(ENGINE) && .venv/bin/pytest

test-unit: ## Unit tests only (no database needed)
	cd $(ENGINE) && .venv/bin/pytest tests/unit

test-integration: ## Integration tests against TEST_WAREHOUSE_DSN (ALL its tables are DROPPED)
	cd $(ENGINE) && .venv/bin/pytest tests/integration

lint: ## Ruff lint + format check
	cd $(ENGINE) && .venv/bin/ruff check . --exclude .venv && .venv/bin/ruff format --check . --exclude .venv

ga4: ## GA4 incremental (or START=2026-11-01 END=2026-11-20)
	cd $(ENGINE) && .venv/bin/python -m connectors.ga4.connector $(if $(START),--start-date $(START) --end-date $(END))

firebase: ## Firestore incremental for every configured collection
	cd $(ENGINE) && .venv/bin/python -m connectors.firebase.connector --all $(if $(START),--start-date $(START) --end-date $(END))

sepay-backfill: ## SePay API backfill: make sepay-backfill START=2026-11-01 END=2026-11-20
	cd $(ENGINE) && .venv/bin/python -m connectors.sepay.connector --mode backfill --start-date $(START) --end-date $(END)

warehouse: ## Rebuild facts + marts (last 3 days, or START/END)
	cd $(ENGINE) && .venv/bin/python -m transformations.runner $(if $(START),--start-date $(START) --end-date $(END))

quality: ## Run data quality rules
	cd $(ENGINE) && .venv/bin/python -m quality.rules

recon: ## Run reconciliation (previous 7 days)
	cd $(ENGINE) && .venv/bin/python -m quality.reconciliation

bigquery: ## Copy MySQL warehouse to BigQuery (last BQ_SYNC_LOOKBACK_DAYS days, or START/END)
	cd $(ENGINE) && .venv/bin/python -m scripts.sync_bigquery $(if $(START),--start-date $(START) --end-date $(END))

bigquery-full: ## Copy EVERY row of the warehouse to BigQuery (first load / repair)
	cd $(ENGINE) && .venv/bin/python -m scripts.sync_bigquery --full

dashboard-dev: ## API (BigQuery) on :4100 + React dashboard on :5173
	cd backend && npm install --no-audit --no-fund && (npm start &) && cd ../frontend && npm install --no-audit --no-fund && npm run dev

run-all: ## Whole pipeline without Airflow
	cd $(ENGINE) && .venv/bin/python -m scripts.run_all

webhook: ## SePay webhook receiver on :8090
	cd $(ENGINE) && .venv/bin/uvicorn connectors.sepay.webhook:app --host 0.0.0.0 --port 8090 --proxy-headers

airflow-venv: ## Separate venv for Airflow (official constraints, MySQL extra) + engine deps
	python3 -m venv $(AIRFLOW_VENV)
	$(AIRFLOW_VENV)/bin/pip install -U pip
	$(AIRFLOW_VENV)/bin/pip install "apache-airflow[mysql]==$(AIRFLOW_VERSION)" \
	  --constraint "https://raw.githubusercontent.com/apache/airflow/constraints-$(AIRFLOW_VERSION)/constraints-$(PY_MINOR).txt"
	$(AIRFLOW_VENV)/bin/pip install -r $(ENGINE)/requirements.txt

airflow: ## Run Airflow locally (standalone: api-server + scheduler + dag-processor)
	$(AIRFLOW_VENV)/bin/airflow standalone  # tasks read ./.env themselves

backend-test: ## Tests of the Node analytics module
	cd backend && npm install --no-audit --no-fund && npm test
