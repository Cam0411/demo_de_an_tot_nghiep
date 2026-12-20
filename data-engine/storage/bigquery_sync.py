"""Copy the MySQL warehouse (stg_* / fact_* / mart_* / ops_*) to BigQuery.

MySQL stays the system of record: connectors, transformations, quality checks and the webhook
are unchanged. This module only *reads* MySQL and writes a mirror into one BigQuery dataset,
which the dashboard (Node API) and any BI tool (Looker Studio...) query.

How each table is synced (B6 "nạp tăng dần" + B7 "khóa merge" of the 7-step process)
------------------------------------------------------------------------------------
Rows are always loaded into a fresh ``<table>__sync_tmp`` first, then applied to the real table in
ONE BigQuery transaction: dashboards never see a half-written table, and re-running is idempotent.

* ``upsert``  - tables with a watermark column that changes on every write (``loaded_at`` /
  ``updated_at`` / ``ingested_at``) and whose rows are never hard-deleted: only rows with
  ``watermark >= last checkpoint - BQ_SYNC_WATERMARK_LAG_MINUTES`` are sent, then
  ``DELETE rows with the same primary key`` + ``INSERT`` (same effect as MERGE ON <primary key>).
  The checkpoint lives in ``ops_checkpoints`` (source='bigquery', entity=<table>) and only moves
  after the post-load checks pass. ``>=`` plus the key makes a row sent twice harmless.
* ``window``  - tables rebuilt per day (``stg_ga4_*``, ``fact_ga4_traffic_daily``, ``mart_*``):
  the date window (default: last BQ_SYNC_LOOKBACK_DAYS days) is deleted and re-inserted.
* ``full``    - everything else (small tables, or tables with hard deletes such as
  ``stg_firebase_order_items``): the whole table is replaced.
* The first sync of a table, or ``full=True``, always copies everything.

After every table the copy is checked (B7 "kiểm tra sau khi đẩy lên"): row count against MySQL and
no duplicate primary key in BigQuery. A failed check fails that table and keeps the checkpoint.

BigQuery schema is derived from MySQL ``information_schema`` (DATETIME = UTC -> TIMESTAMP,
TINYINT(1) -> BOOL, DECIMAL -> NUMERIC, JSON -> JSON). Columns added later in MySQL are added
to the BigQuery table automatically. Each row also gets ``_synced_at``.
"""

from __future__ import annotations

import base64
import json
import tempfile
import time
import uuid
from collections.abc import Iterable, Sequence
from dataclasses import dataclass, field
from datetime import UTC, date, datetime, timedelta
from decimal import Decimal
from typing import Any
from zoneinfo import ZoneInfo

from sqlalchemy import text
from sqlalchemy.engine import Engine

from config.settings import Settings, get_settings
from connectors.base.exceptions import ConfigurationError
from monitoring.logger import get_logger

log = get_logger("storage.bigquery_sync")

SYNCED_AT = "_synced_at"
TMP_SUFFIX = "__sync_tmp"


@dataclass(frozen=True)
class SyncTable:
    name: str
    date_column: str | None = None  # DATE column of a table rebuilt per day -> windowed sync
    cluster: tuple[str, ...] = ("tenant_id",)  # columns people filter / join on (max 4)
    partition: str | None = None  # DATE/TIMESTAMP column for daily partitions (default: date_column)
    watermark: str | None = None  # column set to "now" on every write -> incremental upsert


WATERMARK_SOURCE = "bigquery"  # ops_checkpoints.source for sync watermarks
WATERMARK_TENANT = "*"  # the sync covers every tenant


# Order matters only for readability of logs; ops_* last so they include this run's predecessors.
DEFAULT_TABLES: tuple[SyncTable, ...] = (
    # ---- GA4 ----
    SyncTable("stg_ga4_traffic", "report_date"),
    SyncTable("stg_ga4_events", "report_date"),
    SyncTable("stg_ga4_ecommerce", "report_date"),
    # ---- Firebase / Firestore (deleted documents are flagged is_deleted, never removed) ----
    SyncTable("stg_firebase_orders", partition="created_at", cluster=("tenant_id", "order_id"), watermark="loaded_at"),
    SyncTable("stg_firebase_order_items", cluster=("tenant_id", "order_id")),  # lines are hard-deleted: full
    SyncTable("stg_firebase_products", cluster=("tenant_id", "product_id"), watermark="loaded_at"),
    SyncTable(
        "stg_firebase_transactions", partition="created_at", cluster=("tenant_id", "order_id"), watermark="loaded_at"
    ),
    SyncTable("stg_firebase_customers", cluster=("tenant_id", "customer_id"), watermark="loaded_at"),
    SyncTable("stg_firebase_documents", cluster=("tenant_id", "collection"), watermark="loaded_at"),
    # ---- SePay (webhook + API merged on dedupe_key) ----
    SyncTable(
        "stg_sepay_transactions",
        partition="transaction_at",
        cluster=("tenant_id", "payment_code"),
        watermark="updated_at",
    ),
    # ---- warehouse (rebuilt by transformations, rows can disappear: full) ----
    SyncTable("fact_orders", partition="order_date", cluster=("tenant_id", "order_id")),
    SyncTable("fact_payments", partition="payment_date", cluster=("tenant_id", "match_status")),
    SyncTable("fact_ga4_traffic_daily", "report_date"),
    SyncTable("mart_daily_business", "business_date"),
    SyncTable("mart_marketing_channel_daily", "business_date"),
    SyncTable("mart_payment_daily", "business_date"),
    # ---- operations (pipeline monitoring in the dashboard) ----
    SyncTable("ops_pipeline_runs", cluster=("source",)),
    SyncTable("ops_data_quality_results", cluster=("source",)),
    SyncTable("ops_reconciliation_results"),
)

# raw_* are append-only (one row per ingestion), so they are copied incrementally on ingested_at.
RAW_TABLES: tuple[SyncTable, ...] = (
    SyncTable("raw_ga4_traffic", partition="report_date", watermark="ingested_at"),
    SyncTable("raw_ga4_events", partition="report_date", watermark="ingested_at"),
    SyncTable("raw_ga4_ecommerce", partition="report_date", watermark="ingested_at"),
    SyncTable(
        "raw_firebase_documents", partition="ingested_at", cluster=("tenant_id", "collection"), watermark="ingested_at"
    ),
    SyncTable("raw_sepay_api_transactions", partition="ingested_at", watermark="ingested_at"),
    SyncTable("raw_sepay_webhook_events", partition="received_at", watermark="received_at"),
)

# MySQL information_schema DATA_TYPE -> BigQuery type
_TYPE_MAP = {
    "tinyint": "INT64",
    "smallint": "INT64",
    "mediumint": "INT64",
    "int": "INT64",
    "integer": "INT64",
    "bigint": "INT64",
    "year": "INT64",
    "bit": "INT64",
    "float": "FLOAT64",
    "double": "FLOAT64",
    "real": "FLOAT64",
    "date": "DATE",
    "datetime": "TIMESTAMP",
    "timestamp": "TIMESTAMP",
    "time": "TIME",
    "json": "JSON",
    "binary": "BYTES",
    "varbinary": "BYTES",
    "blob": "BYTES",
    "tinyblob": "BYTES",
    "mediumblob": "BYTES",
    "longblob": "BYTES",
}


@dataclass
class Column:
    name: str
    bq_type: str
    description: str = ""


@dataclass
class TableSyncResult:
    table: str
    mode: str  # full | window | upsert | failed | dry_run:*
    rows: int = 0
    seconds: float = 0.0
    window: str | None = None
    error: str | None = None
    checks: dict[str, Any] | None = None  # post-load verification


class VerificationError(RuntimeError):
    """The BigQuery copy does not match MySQL after a load (count or duplicate keys)."""


class DmlNotAllowed(RuntimeError):
    """The project is a BigQuery sandbox (no billing): DELETE / INSERT / MERGE are refused."""


def _is_sandbox_error(exc: Exception) -> bool:
    msg = str(exc)
    return "DML queries are not allowed in the free tier" in msg or (
        "Billing has not been enabled" in msg and "DML" in msg
    )


@dataclass
class SyncReport:
    run_id: str
    started_at: datetime
    tables: list[TableSyncResult] = field(default_factory=list)

    @property
    def ok(self) -> bool:
        return all(t.error is None for t in self.tables)

    @property
    def rows(self) -> int:
        return sum(t.rows for t in self.tables)

    def to_dict(self) -> dict[str, Any]:
        return {
            "run_id": self.run_id,
            "ok": self.ok,
            "rows": self.rows,
            "tables": {t.table: {k: v for k, v in t.__dict__.items() if k != "table"} for t in self.tables},
        }


# --------------------------------------------------------------------------- schema
def mysql_columns(engine: Engine, table: str) -> list[Column]:
    sql = text(
        """SELECT column_name AS name, data_type AS dt, column_type AS ct,
                  numeric_precision AS np, numeric_scale AS ns, column_comment AS cm
             FROM information_schema.columns
            WHERE table_schema = DATABASE() AND table_name = :t
            ORDER BY ordinal_position"""
    )
    with engine.connect() as conn:
        rows = [dict(r._mapping) for r in conn.execute(sql, {"t": table})]
    if not rows:
        raise ConfigurationError(f"MySQL table {table} not found (run `python -m scripts.migrate`)")
    return [Column(r["name"], mysql_to_bq_type(r["dt"], r["ct"], r["np"], r["ns"]), r["cm"] or "") for r in rows]


def mysql_primary_key(engine: Engine, table: str) -> list[str]:
    sql = text(
        """SELECT column_name FROM information_schema.key_column_usage
            WHERE table_schema = DATABASE() AND table_name = :t AND constraint_name = 'PRIMARY'
            ORDER BY ordinal_position"""
    )
    with engine.connect() as conn:
        return [r[0] for r in conn.execute(sql, {"t": table})]


def mysql_to_bq_type(data_type: str, column_type: str = "", precision=None, scale=None) -> str:
    dt = (data_type or "").lower()
    if dt == "tinyint" and (column_type or "").lower().startswith("tinyint(1)"):
        return "BOOL"
    if dt in ("decimal", "numeric"):
        p, s = int(precision or 10), int(scale or 0)
        return "NUMERIC" if s <= 9 and (p - s) <= 29 else "BIGNUMERIC"
    return _TYPE_MAP.get(dt, "STRING")  # char, varchar, text, enum, set...


def bq_schema(columns: Sequence[Column]):
    from google.cloud import bigquery

    fields = [
        bigquery.SchemaField(c.name, c.bq_type, mode="NULLABLE", description=c.description[:1024]) for c in columns
    ]
    fields.append(bigquery.SchemaField(SYNCED_AT, "TIMESTAMP", mode="NULLABLE", description="Copied from MySQL at"))
    return fields


# --------------------------------------------------------------------------- values
def _ts(value: datetime) -> str:
    """MySQL DATETIME columns hold UTC wall-clock time (see storage/database.py)."""
    if value.tzinfo is not None:
        value = value.astimezone(UTC).replace(tzinfo=None)
    return value.strftime("%Y-%m-%d %H:%M:%S.%f")


def to_bq_value(value: Any, bq_type: str) -> Any:
    if value is None:
        return None
    if bq_type == "BOOL":
        return bool(value)
    if bq_type == "TIMESTAMP":
        return _ts(value) if isinstance(value, datetime) else str(value)
    if bq_type == "DATE":
        return value.isoformat() if isinstance(value, date) else str(value)
    if bq_type in ("NUMERIC", "BIGNUMERIC"):
        return str(value)  # exact: never through float
    if bq_type == "INT64":
        return int(value)
    if bq_type == "FLOAT64":
        return float(value)
    if bq_type == "JSON":
        if isinstance(value, (bytes, bytearray)):
            value = value.decode()
        return json.loads(value) if isinstance(value, str) else value
    if bq_type == "BYTES":
        return base64.b64encode(value).decode() if isinstance(value, (bytes, bytearray)) else value
    if bq_type == "TIME":
        return str(value)
    if isinstance(value, (bytes, bytearray)):
        return value.decode("utf-8", "replace")
    if isinstance(value, Decimal):
        return str(value)
    return value if isinstance(value, str) else str(value)


def _json_default(value):
    if isinstance(value, Decimal):
        return str(value)
    if isinstance(value, (datetime, date)):
        return value.isoformat()
    raise TypeError(type(value).__name__)


# --------------------------------------------------------------------------- client
def make_client(settings: Settings):
    from google.cloud import bigquery

    project = settings.bigquery_project
    if not project:
        raise ConfigurationError(
            "BigQuery project unknown: put the service-account key in data-engine/config/ga4-service-account.json "
            "(its project_id is used) or set BQ_PROJECT_ID"
        )
    kwargs: dict[str, Any] = {"project": project, "location": settings.bq_location}
    if settings.bq_api_endpoint:  # emulator / tests
        from google.api_core.client_options import ClientOptions
        from google.auth.credentials import AnonymousCredentials

        kwargs["client_options"] = ClientOptions(api_endpoint=settings.bq_api_endpoint)
        kwargs["credentials"] = AnonymousCredentials()
        return bigquery.Client(**kwargs)
    key = settings.bigquery_credentials_path
    if key:
        from pathlib import Path

        from google.oauth2 import service_account

        if not Path(key).exists():
            raise ConfigurationError(f"BigQuery key file not found: {key} (set BQ_CREDENTIALS)")
        kwargs["credentials"] = service_account.Credentials.from_service_account_file(
            key, scopes=["https://www.googleapis.com/auth/bigquery"]
        )
    return bigquery.Client(**kwargs)  # without a key: Application Default Credentials


# --------------------------------------------------------------------------- sync
class BigQuerySync:
    def __init__(self, engine: Engine, client=None, settings: Settings | None = None, tracker=None):
        self.engine = engine
        self.settings = settings or get_settings()
        self._client = client
        self.tracker = tracker
        # None = not known yet; False after BigQuery refused DML (sandbox project without billing).
        # BQ_WRITE_MODE=load forces the sandbox path from the start.
        self._dml_allowed: bool | None = False if self.settings.bq_write_mode == "load" else None

    @property
    def client(self):
        if self._client is None:
            self._client = make_client(self.settings)
        return self._client

    @property
    def dataset_ref(self) -> str:
        return f"{self.client.project}.{self.settings.bq_dataset}"

    def table_id(self, name: str) -> str:
        return f"{self.dataset_ref}.{name}"

    # ---- selection --------------------------------------------------------------
    def selected_tables(self, names: Iterable[str] | None = None) -> list[SyncTable]:
        catalog = {t.name: t for t in (*DEFAULT_TABLES, *RAW_TABLES)}
        wanted = [n.strip() for n in (names or []) if n.strip()]
        if not wanted and self.settings.bq_sync_tables:
            wanted = [n.strip() for n in self.settings.bq_sync_tables.split(",") if n.strip()]
        if wanted:
            unknown = [n for n in wanted if n not in catalog]
            if unknown:
                raise ConfigurationError(f"Unknown table(s) for BigQuery sync: {unknown}; choose from {list(catalog)}")
            return [catalog[n] for n in wanted]
        return list(DEFAULT_TABLES) + (list(RAW_TABLES) if self.settings.bq_sync_include_raw else [])

    def default_window(self) -> tuple[date, date]:
        today = datetime.now(ZoneInfo(self.settings.business_timezone)).date()
        return today - timedelta(days=self.settings.bq_sync_lookback_days - 1), today

    # ---- checks ---------------------------------------------------------------------
    def ensure_dataset(self) -> None:
        from google.api_core.exceptions import NotFound
        from google.cloud import bigquery

        try:
            self.client.get_dataset(self.dataset_ref)
        except NotFound:
            ds = bigquery.Dataset(self.dataset_ref)
            ds.location = self.settings.bq_location
            ds.description = "Mirror of the MySQL data_flow warehouse (GA4, Firebase, SePay). Managed by data-engine."
            self.client.create_dataset(ds, exists_ok=True)
            log.info("dataset created", extra={"dataset": self.dataset_ref, "location": self.settings.bq_location})

    def test_connection(self) -> tuple[bool, str]:
        try:
            self.ensure_dataset()
            list(self.client.query("SELECT 1").result())
            tables = [t.table_id for t in self.client.list_tables(self.dataset_ref)]
            return True, f"BigQuery {self.dataset_ref} OK ({len(tables)} tables)"
        except Exception as exc:  # noqa: BLE001
            return False, f"{type(exc).__name__}: {exc}"

    # ---- table management ------------------------------------------------------------
    def _table_exists(self, name: str) -> bool:
        from google.api_core.exceptions import NotFound

        try:
            self.client.get_table(self.table_id(name))
            return True
        except NotFound:
            return False

    def _ensure_table(self, spec: SyncTable, schema) -> None:
        """Create the table (partitioned/clustered) or add columns that appeared in MySQL."""
        from google.api_core.exceptions import NotFound
        from google.cloud import bigquery

        tid = self.table_id(spec.name)
        try:
            table = self.client.get_table(tid)
        except NotFound:
            table = bigquery.Table(tid, schema=schema)
            self._apply_layout(table, spec, schema)
            table.description = f"Copy of MySQL table {spec.name}"
            self.client.create_table(table, exists_ok=True)
            return
        existing = {f.name for f in table.schema}
        missing = [f for f in schema if f.name not in existing]
        if missing:
            table.schema = [*table.schema, *missing]
            self.client.update_table(table, ["schema"])
            log.info("bigquery columns added", extra={"table": spec.name, "columns": [f.name for f in missing]})

    @staticmethod
    def _apply_layout(target, spec: SyncTable, schema) -> None:
        from google.cloud import bigquery

        names = {f.name for f in schema}
        part = spec.partition or spec.date_column
        if part and part in names:
            target.time_partitioning = bigquery.TimePartitioning(type_=bigquery.TimePartitioningType.DAY, field=part)
        cluster = [c for c in spec.cluster if c in names][:4]
        if cluster:
            target.clustering_fields = cluster

    # ---- extraction --------------------------------------------------------------------
    def _scope(self, spec: SyncTable, mode: str, window, since: datetime | None) -> tuple[str, dict[str, Any]]:
        """MySQL WHERE clause for the rows a mode sends."""
        if mode == "window":
            return f" WHERE `{spec.date_column}` BETWEEN :s AND :e", {"s": window[0], "e": window[1]}
        if mode == "upsert":
            return f" WHERE `{spec.watermark}` >= :since", {"since": since}
        return "", {}

    def _mysql_count(self, spec: SyncTable, where: str = "", params: dict[str, Any] | None = None) -> int:
        with self.engine.connect() as conn:
            return int(conn.execute(text(f"SELECT COUNT(*) FROM `{spec.name}`{where}"), params or {}).scalar_one())

    def _dump(
        self, spec: SyncTable, columns: list[Column], where: str, params: dict[str, Any], synced_at: str, fh
    ) -> tuple[int, Any]:
        """Stream rows to NDJSON; returns (rows, max watermark seen)."""
        cols = ", ".join(f"`{c.name}`" for c in columns)
        sql = f"SELECT {cols} FROM `{spec.name}`{where}"
        wm_idx = next((i for i, c in enumerate(columns) if c.name == spec.watermark), None)
        max_wm = None
        n = 0
        with self.engine.connect().execution_options(stream_results=True) as conn:
            result = conn.execute(text(sql), params)
            while True:
                chunk = result.fetchmany(self.settings.bq_sync_fetch_size)
                if not chunk:
                    break
                for row in chunk:
                    if wm_idx is not None and row[wm_idx] is not None and (max_wm is None or row[wm_idx] > max_wm):
                        max_wm = row[wm_idx]
                    rec = {c.name: to_bq_value(v, c.bq_type) for c, v in zip(columns, row, strict=True)}
                    rec[SYNCED_AT] = synced_at
                    fh.write(json.dumps(rec, ensure_ascii=False, default=_json_default).encode())
                    fh.write(b"\n")
                    n += 1
        return n, max_wm

    def _load(self, fh, destination: str, schema, spec: SyncTable, truncate: bool) -> None:
        from google.cloud import bigquery

        cfg = bigquery.LoadJobConfig(
            schema=schema,
            source_format=bigquery.SourceFormat.NEWLINE_DELIMITED_JSON,
            write_disposition="WRITE_TRUNCATE" if truncate else "WRITE_APPEND",
            create_disposition="CREATE_IF_NEEDED",
        )
        if not destination.endswith(TMP_SUFFIX):
            self._apply_layout(cfg, spec, schema)
        fh.seek(0)
        self.client.load_table_from_file(fh, destination, job_config=cfg, rewind=True).result()

    # ---- watermarks (ops_checkpoints) ------------------------------------------------------
    def _get_watermark(self, spec: SyncTable) -> datetime | None:
        with self.engine.connect() as conn:
            value = conn.execute(
                text(
                    """SELECT value FROM ops_checkpoints WHERE source = :s AND entity = :e
                        AND tenant_id = :t AND checkpoint_key = 'watermark'"""
                ),
                {"s": WATERMARK_SOURCE, "e": spec.name, "t": WATERMARK_TENANT},
            ).scalar_one_or_none()
        return datetime.fromisoformat(value) if value else None

    def _set_watermark(self, spec: SyncTable, value: datetime) -> None:
        with self.engine.begin() as conn:
            conn.execute(
                text(
                    """INSERT INTO ops_checkpoints (source, entity, tenant_id, checkpoint_key, value, updated_at)
                       VALUES (:s, :e, :t, 'watermark', :v, UTC_TIMESTAMP(6)) AS new
                       ON DUPLICATE KEY UPDATE value = new.value, updated_at = new.updated_at"""
                ),
                {"s": WATERMARK_SOURCE, "e": spec.name, "t": WATERMARK_TENANT, "v": value.isoformat(sep=" ")},
            )

    def _choose_mode(self, spec: SyncTable, window, full: bool) -> tuple[str, datetime | None, datetime | None]:
        """Returns (mode, send rows with watermark >= this, previous checkpoint)."""
        prev = self._get_watermark(spec) if spec.watermark else None
        if full or self._dml_allowed is False or not self._table_exists(spec.name):
            # sandbox: no DML, so every table is reloaded whole with a (free) load job
            return "full", None, prev
        if spec.watermark:
            if prev is None:
                return "full", None, None
            lag = timedelta(minutes=self.settings.bq_sync_watermark_lag_minutes)
            return "upsert", prev - lag, prev  # >= and a safety lag: late commits are never skipped
        if spec.date_column and window:
            return "window", None, None
        return "full", None, None

    # ---- one table ------------------------------------------------------------------------
    def sync_table(self, spec: SyncTable, window: tuple[date, date] | None, full: bool, dry_run: bool = False):
        try:
            return self._sync_table(spec, window, full, dry_run)
        except DmlNotAllowed:
            # first DML refused: switch the whole run to load jobs and redo this table completely
            self._dml_allowed = False
            log.warning(
                "BigQuery sandbox (billing not enabled): DML refused, using WRITE_TRUNCATE load jobs. "
                "Enable billing to get incremental upserts and atomic window replaces."
            )
            return self._sync_table(spec, window, True, dry_run)

    def _sync_table(self, spec: SyncTable, window: tuple[date, date] | None, full: bool, dry_run: bool = False):
        t0 = time.monotonic()
        columns = mysql_columns(self.engine, spec.name)
        keys = mysql_primary_key(self.engine, spec.name)
        schema = bq_schema(columns)
        synced_at = _ts(datetime.now(UTC))
        mode, since, prev = self._choose_mode(spec, window, full)
        if mode == "upsert" and not keys:
            mode, since = "full", None
        res = TableSyncResult(spec.name, mode if self._dml_allowed is not False else "full(load)")
        if mode == "window":
            res.window = f"{window[0]}..{window[1]}"
        elif mode == "upsert":
            res.window = f"{spec.watermark} >= {since.isoformat(sep=' ', timespec='seconds')}"
        where, params = self._scope(spec, mode, window, since)
        verify_where, verify_params = self._scope(spec, mode if mode == "window" else "full", window, None)
        before = self._mysql_count(spec, verify_where, verify_params)
        with tempfile.TemporaryFile() as fh:
            res.rows, max_wm = self._dump(spec, columns, where, params, synced_at, fh)
            if dry_run:
                res.mode = f"dry_run:{res.mode}"
            else:
                if self._dml_allowed is False:
                    self._load_truncate(spec, schema, fh)
                else:
                    self._ensure_table(spec, schema)
                    self._replace(spec, schema, fh, mode, window, keys)
                res.checks = self._verify(spec, keys, mode, window, before)
                if spec.watermark and max_wm is not None:
                    # never move backwards: the rows re-sent inside the lag are older than the checkpoint
                    self._set_watermark(spec, max(max_wm, prev) if prev else max_wm)
        res.seconds = round(time.monotonic() - t0, 3)
        log.info("bigquery table synced", extra={k: v for k, v in res.__dict__.items() if v is not None})
        return res

    def _date_params(self, window) -> list:
        from google.cloud import bigquery

        return [
            bigquery.ScalarQueryParameter("s", "DATE", window[0]),
            bigquery.ScalarQueryParameter("e", "DATE", window[1]),
        ]

    def _load_truncate(self, spec: SyncTable, schema, fh) -> None:
        """Sandbox path: one load job with WRITE_TRUNCATE replaces the whole table atomically (no DML).

        Sandbox partitions expire after 60 days, which would silently drop history, so tables are
        created WITHOUT partitioning here (a partitioned table left by an earlier run is recreated).
        """
        from google.api_core.exceptions import NotFound
        from google.cloud import bigquery

        tid = self.table_id(spec.name)
        existing = None
        try:
            existing = self.client.get_table(tid)
            if existing.time_partitioning is not None or existing.range_partitioning is not None:
                self.client.delete_table(tid, not_found_ok=True)
                existing = None
        except NotFound:
            existing = None
        cfg = bigquery.LoadJobConfig(
            schema=schema,
            source_format=bigquery.SourceFormat.NEWLINE_DELIMITED_JSON,
            write_disposition="WRITE_TRUNCATE",
            create_disposition="CREATE_IF_NEEDED",
            schema_update_options=None,
        )
        names = {f.name for f in schema}
        cluster = [c for c in spec.cluster if c in names][:4]
        if existing is not None:
            # WRITE_TRUNCATE into an existing table must repeat ITS clustering exactly: BigQuery refuses
            # a different spec ("Incompatible table partitioning specification"), e.g. a table created by
            # an earlier version clustered on tenant_id only. Keep the table's own clustering.
            cluster = [c for c in (existing.clustering_fields or []) if c in names]
        if cluster:
            cfg.clustering_fields = cluster
        fh.seek(0)
        self.client.load_table_from_file(fh, tid, job_config=cfg, rewind=True).result()

    def _replace(self, spec: SyncTable, schema, fh, mode: str, window, keys: list[str]) -> None:
        """Load into a fresh temp table, then apply it in ONE BigQuery transaction.

        full: replace every row · window: replace the rows of the date window ·
        upsert: replace the rows whose primary key is in the batch (same effect as MERGE ON key).
        Readers never see an empty or half-written table, and a failed run changes nothing.
        """
        from google.cloud import bigquery

        target, tmp = self.table_id(spec.name), self.table_id(spec.name + TMP_SUFFIX)
        self.client.delete_table(tmp, not_found_ok=True)  # always start from an empty temp table
        try:
            self._load(fh, tmp, schema, spec, truncate=True)
            cols = ", ".join(f"`{f.name}`" for f in schema)
            params: list = []
            if mode == "window":
                where = f"`{spec.date_column}` BETWEEN @s AND @e"
                params = self._date_params(window)
            elif mode == "upsert":
                t_keys = ", ".join(f"T.`{k}`" for k in keys)
                s_keys = ", ".join(f"S.`{k}`" for k in keys)
                where = f"STRUCT({t_keys}) IN (SELECT AS STRUCT {s_keys} FROM `{tmp}` S)"
            else:
                where = "TRUE"
            script = f"""
                BEGIN TRANSACTION;
                DELETE FROM `{target}` T WHERE {where};
                INSERT INTO `{target}` ({cols}) SELECT {cols} FROM `{tmp}`;
                COMMIT TRANSACTION;
            """
            try:
                self.client.query(script, job_config=bigquery.QueryJobConfig(query_parameters=params)).result()
                self._dml_allowed = True
            except Exception as exc:  # noqa: BLE001
                if _is_sandbox_error(exc):
                    raise DmlNotAllowed(str(exc)) from exc
                raise
        finally:
            self.client.delete_table(tmp, not_found_ok=True)

    def _verify(self, spec: SyncTable, keys: list[str], mode: str, window, mysql_before: int) -> dict[str, Any]:
        """B7 checks: same number of rows as MySQL (rows may arrive while we copy, so BigQuery must lie
        between the MySQL count before and after) and no duplicate primary key in BigQuery."""
        from google.cloud import bigquery

        where_my, params_my = self._scope(spec, mode if mode == "window" else "full", window, None)
        after = self._mysql_count(spec, where_my, params_my)
        bq_where, bq_params = "", []
        if mode == "window":
            bq_where, bq_params = f" WHERE `{spec.date_column}` BETWEEN @s AND @e", self._date_params(window)
        cfg = bigquery.QueryJobConfig(query_parameters=bq_params)
        target = self.table_id(spec.name)
        bq_rows = int(
            next(iter(self.client.query(f"SELECT COUNT(*) FROM `{target}`{bq_where}", job_config=cfg).result()))[0]
        )
        dups = 0
        if keys:
            k = ", ".join(f"`{c}`" for c in keys)
            dup_sql = f"SELECT COUNT(*) FROM (SELECT {k} FROM `{target}`{bq_where} GROUP BY {k} HAVING COUNT(*) > 1)"
            dups = int(next(iter(self.client.query(dup_sql, job_config=cfg).result()))[0])
        checks = {
            "mysql_rows_before": mysql_before,
            "mysql_rows_after": after,
            "bigquery_rows": bq_rows,
            "duplicate_keys": dups,
        }
        low, high = min(mysql_before, after), max(mysql_before, after)
        problems = []
        if not low <= bq_rows <= high:
            problems.append(f"BigQuery has {bq_rows} rows, MySQL {low}..{high}")
        if dups:
            problems.append(f"{dups} duplicate primary keys ({', '.join(keys)})")
        if problems:
            raise VerificationError("; ".join(problems))
        return checks

    # ---- whole run --------------------------------------------------------------------------
    def run(
        self,
        start: date | None = None,
        end: date | None = None,
        tables: Iterable[str] | None = None,
        full: bool = False,
        dry_run: bool = False,
        triggered_by: str = "cli",
    ) -> SyncReport:
        if (start is None) != (end is None):
            raise ConfigurationError("Provide both start and end dates, or neither")
        if start and end and end < start:
            raise ConfigurationError("end date must be on or after start date")
        window = (start, end) if start else self.default_window()
        specs = self.selected_tables(tables)
        report = SyncReport(run_id=str(uuid.uuid4()), started_at=datetime.now(UTC))
        tracker = None if dry_run else self.tracker
        if tracker:
            tracker.start(
                run_id=report.run_id,
                source="bigquery",
                entity="sync",
                mode="full_refresh" if full else ("backfill" if start else "incremental"),
                tenant_id=self.settings.tenant_id,
                start_date=window[0],
                end_date=window[1],
                triggered_by=triggered_by,
            )
        if not dry_run:
            self.ensure_dataset()
        data_specs = [s for s in specs if not s.name.startswith("ops_")]
        ops_specs = [s for s in specs if s.name.startswith("ops_")]

        def _do(spec_list):
            for spec in spec_list:
                try:
                    report.tables.append(self.sync_table(spec, window, full, dry_run))
                except Exception as exc:  # noqa: BLE001 - one table must not stop the others
                    log.exception("bigquery table sync failed", extra={"table": spec.name})
                    report.tables.append(TableSyncResult(spec.name, "failed", error=f"{type(exc).__name__}: {exc}"))

        _do(data_specs)
        # Close the run BEFORE copying ops_* so the BigQuery copy shows it as finished.
        if tracker:
            details = report.to_dict()["tables"]
            failed = [t for t in report.tables if t.error]
            if failed:
                tracker.fail(
                    report.run_id,
                    extracted=report.rows,
                    loaded=report.rows,
                    error="; ".join(f"{t.table}: {t.error}" for t in failed),
                    details=details,
                )
            else:
                tracker.finish(report.run_id, extracted=report.rows, loaded=report.rows, details=details)
        if not dry_run:  # before copying ops_*, so BigQuery already holds this run's verdict
            self._record_quality(report, window)
        _do(ops_specs)
        return report

    def _record_quality(self, report: SyncReport, window) -> None:
        """One row in ops_data_quality_results (rule bigquery_copy_matches), next to the other quality rules."""
        failed = [t.table for t in report.tables if t.error]
        row = {
            "id": report.run_id,
            "rule": "bigquery_copy_matches",
            "passed": not failed,
            "observed": len(failed),
            "threshold": 0,
            "details": json.dumps(
                {
                    "failed": failed,
                    "tables": {t.table: {"mode": t.mode, "checks": t.checks, "error": t.error} for t in report.tables},
                },
                default=str,
            ),
            "ws": window[0],
            "we": window[1],
        }
        try:
            with self.engine.begin() as conn:
                conn.execute(
                    text(
                        """INSERT INTO ops_data_quality_results
                             (check_run_id, rule_name, source, severity, passed, observed, threshold, details,
                              window_start, window_end)
                           VALUES (:id, :rule, 'bigquery', 'error', :passed, :observed, :threshold, :details, :ws, :we)"""
                    ),
                    row,
                )
        except Exception:  # noqa: BLE001 - recording must never fail the sync itself
            log.exception("could not record bigquery checks")
