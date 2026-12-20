"""Central configuration loaded from environment variables (and an optional .env file).

Nothing in this module contains secrets. Every credential is read from the
environment so that the same code runs locally, in Airflow and in tests.
"""

from __future__ import annotations

import os
from functools import lru_cache
from pathlib import Path
from typing import Literal

from pydantic import Field, SecretStr, field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

ENGINE_ROOT = Path(__file__).resolve().parents[1]
# Env files, lowest to highest priority. Real environment variables always win over files.
# DATA_PLATFORM_ENV_FILE lets cron/systemd point at e.g. /etc/data-platform/data-platform.env.
DEFAULT_GA4_KEY = ENGINE_ROOT / "config" / "ga4-service-account.json"
DEFAULT_FIREBASE_KEY = ENGINE_ROOT / "config" / "firebase-service-account.json"
ENV_FILES = tuple(f for f in (str(ENGINE_ROOT.parent / ".env"), ".env", os.environ.get("DATA_PLATFORM_ENV_FILE")) if f)


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=ENV_FILES,
        env_file_encoding="utf-8",
        extra="ignore",
        case_sensitive=False,
    )

    # ---- General -------------------------------------------------------
    environment: Literal["local", "dev", "staging", "production", "test"] = "local"
    tenant_id: str = Field("default", description="Shop / tenant identifier stored on every row")
    shop_id: str | None = Field(None, description="Shop id for ops_log_types; empty = TENANT_ID (one shop per tenant)")
    shop_name: str | None = Field(None, description="Readable shop name for ops_log_types")
    log_level: str = "INFO"
    log_format: Literal["json", "text"] = "json"
    business_timezone: str = "Asia/Ho_Chi_Minh"

    # ---- Warehouse (MySQL 8) --------------------------------------------
    # Same variable names as the existing project's get_mysql_connection().
    mysql_host: str = "127.0.0.1"
    mysql_port: int = 3306
    mysql_user: str | None = None
    mysql_password: SecretStr | None = None
    mysql_database: str = "data_flow"
    warehouse_dsn: SecretStr | None = Field(
        None, description="Optional full SQLAlchemy URL (mysql+pymysql://...) overriding MYSQL_*; used by tests"
    )
    warehouse_pool_size: int = 5
    warehouse_statement_timeout_ms: int = 300_000

    # ---- Privacy -------------------------------------------------------
    pii_hash_salt: SecretStr | None = Field(
        None, description="Secret used to HMAC-hash PII fields (emails, phones) before storage"
    )

    # ---- GA4 (unchanged) -------------------------------------------------
    ga4_property_id: str | None = None
    google_application_credentials: str | None = None
    ga4_api_timeout: int = 60
    ga4_default_timezone: str = "Asia/Ho_Chi_Minh"
    ga4_lookback_days: int = Field(3, ge=1, le=60)
    ga4_page_size: int = Field(100_000, ge=1, le=250_000)

    # ---- Firebase / Firestore -------------------------------------------
    firebase_project_id: str | None = Field(None, description="Defaults to project_id inside the key file")
    firebase_database_id: str = Field(
        "(default)", description="Firestore database id; AI Studio apps use e.g. 'ai-studio-<name>-<uuid>'"
    )
    firebase_credentials: str | None = Field(
        None, description="Service-account JSON path; default data-engine/config/firebase-service-account.json"
    )
    firebase_entities_file: str = str(ENGINE_ROOT / "config" / "firebase_entities.yaml")
    firebase_overlap_minutes: int = Field(30, ge=0)
    firebase_initial_lookback_days: int = Field(7, ge=1)

    # ---- SePay ---------------------------------------------------------
    sepay_api_base_url: str = "https://userapi.sepay.vn/v2"
    sepay_api_token: SecretStr | None = None
    sepay_api_timeout: int = 30
    sepay_rate_limit_per_sec: float = Field(2.0, gt=0)
    sepay_page_size: int = Field(100, ge=1, le=100)
    sepay_overlap_hours: int = Field(24, ge=0)
    sepay_account_number: str | None = None
    sepay_webhook_auth_mode: Literal["hmac", "apikey"] = "hmac"
    sepay_webhook_secret: SecretStr | None = None
    sepay_webhook_api_key: SecretStr | None = None
    sepay_webhook_tolerance_seconds: int = 300
    sepay_webhook_max_body_bytes: int = 64 * 1024
    sepay_timezone: str = "Asia/Ho_Chi_Minh"
    sepay_order_code_pattern: str = Field(
        r"\b(DTV-?\d{4,12})\b",
        description="Regex with one capture group extracting the order code from transfer content",
    )

    # ---- BigQuery (copy of the MySQL warehouse for analytics / dashboard) ----
    bq_project_id: str | None = Field(None, description="GCP project for BigQuery; empty = project_id of the key file")
    bq_dataset: str = Field("data_flow", description="Dataset name; created on first sync if missing")
    bq_location: str = Field("asia-southeast1", description="Dataset location (Singapore by default)")
    bq_credentials: str | None = Field(
        None, description="Service-account JSON with BigQuery Data Editor + Job User; empty = GA4 key"
    )
    bq_api_endpoint: str | None = Field(None, description="Only for tests/emulator, e.g. http://127.0.0.1:9050")
    bq_sync_lookback_days: int = Field(3, ge=1, le=400, description="Window re-synced for date-based tables")
    bq_sync_tables: str = Field("", description="Comma-separated subset of tables to sync; empty = all")
    bq_sync_include_raw: bool = Field(False, description="Also copy raw_* tables (large, append-only)")
    bq_sync_fetch_size: int = Field(20_000, ge=100, description="Rows read from MySQL per round trip")
    bq_write_mode: str = Field(
        "auto",
        description="auto = DML transactions, falls back to load jobs on a sandbox project; load = always load jobs",
    )
    bq_sync_watermark_lag_minutes: int = Field(
        10, ge=0, le=1440, description="Re-send rows this much older than the last watermark (late commits)"
    )

    # ---- Business rules ------------------------------------------------
    order_excluded_statuses: str = "cancelled,canceled,refunded,failed"

    @field_validator("log_level")
    @classmethod
    def _upper(cls, v: str) -> str:
        return v.upper()

    @property
    def excluded_statuses(self) -> list[str]:
        return [s.strip().lower() for s in self.order_excluded_statuses.split(",") if s.strip()]

    @property
    def warehouse_configured(self) -> bool:
        return bool(self.warehouse_dsn or self.mysql_user)

    @property
    def ga4_credentials_path(self) -> str | None:
        """GOOGLE_APPLICATION_CREDENTIALS, else data-engine/config/ga4-service-account.json if present.

        Relative paths are resolved against the current directory, then data-engine/, then the project root.
        """
        return resolve_path(self.google_application_credentials) or (
            str(DEFAULT_GA4_KEY) if DEFAULT_GA4_KEY.exists() else None
        )

    @property
    def firebase_credentials_path(self) -> str | None:
        """FIREBASE_CREDENTIALS, else config/firebase-service-account.json, else the GA4 key."""
        return (
            resolve_path(self.firebase_credentials)
            or (str(DEFAULT_FIREBASE_KEY) if DEFAULT_FIREBASE_KEY.exists() else None)
            or self.ga4_credentials_path
        )

    @property
    def bigquery_credentials_path(self) -> str | None:
        """BQ_CREDENTIALS, else the GA4 key (same Google Cloud service account is fine if it has BigQuery roles)."""
        return resolve_path(self.bq_credentials) or self.ga4_credentials_path

    @property
    def shop(self) -> str:
        return self.shop_id or self.tenant_id

    @property
    def bigquery_project(self) -> str | None:
        """BQ_PROJECT_ID, else the project_id inside the BigQuery key (by default the GA4 key)."""
        if self.bq_project_id:
            return self.bq_project_id
        key = self.bigquery_credentials_path
        if key and Path(key).exists():
            import json

            try:
                return json.loads(Path(key).read_text(encoding="utf-8")).get("project_id")
            except (OSError, ValueError):
                return None
        return None

    @property
    def bigquery_configured(self) -> bool:
        return bool(self.bigquery_project)

    def require(self, *names: str) -> None:
        """Raise a clear error when required settings for a component are missing."""
        from connectors.base.exceptions import ConfigurationError

        missing = []
        for name in names:
            value = getattr(self, name)
            if isinstance(value, SecretStr):
                value = value.get_secret_value()
            if value in (None, ""):
                missing.append(name.upper())
        if missing:
            raise ConfigurationError(f"Missing required configuration: {', '.join(missing)}")


def resolve_path(value: str | None) -> str | None:
    if not value:
        return None
    p = Path(value).expanduser()
    if p.is_absolute():
        return str(p)
    for base in (Path.cwd(), ENGINE_ROOT, ENGINE_ROOT.parent):
        if (base / p).exists():
            return str((base / p).resolve())
    return str(p)


@lru_cache(maxsize=1)
def get_settings() -> Settings:
    return Settings()
