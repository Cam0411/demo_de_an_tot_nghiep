"""Common connector contract.

Every connector runs the same lifecycle regardless of who calls it (CLI, Airflow, tests):

    prepare(ctx) -> for batch in extract(ctx): transform(batch) -> load(...) -> finalize(ctx)

Connectors yield *batches* so memory stays bounded and each batch is committed atomically.
The ``run`` method records every execution in ``ops_pipeline_runs``.
"""

from __future__ import annotations

import time
import uuid
from abc import ABC, abstractmethod
from collections.abc import Iterator
from dataclasses import asdict, dataclass, field
from datetime import UTC, date, datetime
from typing import Any, ClassVar, Literal

from config.settings import Settings, get_settings
from monitoring.execution_tracker import ExecutionTracker, NullTracker
from monitoring.logger import get_logger

RunMode = Literal["incremental", "full_refresh", "backfill"]


@dataclass
class RunContext:
    source: str
    entity: str
    mode: RunMode = "incremental"
    start_date: date | None = None
    end_date: date | None = None
    batch_size: int = 500
    dry_run: bool = False
    tenant_id: str = ""  # empty -> TENANT_ID from settings
    triggered_by: str = "cli"
    batch_id: str = field(default_factory=lambda: str(uuid.uuid4()))
    options: dict[str, Any] = field(default_factory=dict)


@dataclass
class Batch:
    """A unit of extracted source records, committed atomically."""

    entity: str
    records: list[dict[str, Any]]
    partition: str | None = None
    meta: dict[str, Any] = field(default_factory=dict)


@dataclass
class TransformedBatch:
    entity: str
    raw_rows: list[dict[str, Any]]
    staging_rows: list[dict[str, Any]]
    partition: str | None = None
    meta: dict[str, Any] = field(default_factory=dict)
    checkpoint: str | None = None  # new watermark to persist after a successful load


@dataclass
class ConnectionCheck:
    source: str
    ok: bool
    detail: str
    extra: dict[str, Any] = field(default_factory=dict)


@dataclass
class RunResult:
    source: str
    entity: str
    batch_id: str
    mode: str
    status: Literal["success", "failed", "dry_run"]
    start_date: str | None
    end_date: str | None
    records_extracted: int = 0
    records_loaded: int = 0
    batches: int = 0
    duration_seconds: float = 0.0
    details: dict[str, Any] = field(default_factory=dict)
    error: str | None = None

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


class BaseConnector(ABC):
    source_name: ClassVar[str]

    def __init__(self, settings: Settings | None = None, repository=None, tracker=None):
        self.settings = settings or get_settings()
        self._repository = repository
        self._tracker = tracker
        self.log = get_logger(f"connectors.{self.source_name}")

    # ---- lazily created dependencies --------------------------------------
    @property
    def repository(self):
        if self._repository is None:
            from storage.database import get_engine
            from storage.repository import WarehouseRepository

            self._repository = WarehouseRepository(get_engine())
        return self._repository

    @property
    def tracker(self):
        if self._tracker is None:
            self._tracker = ExecutionTracker(self.repository.engine)
        return self._tracker

    def safe_tracker(self, ctx: RunContext):
        """Dry runs never write; if no warehouse is configured they still work."""
        if ctx.dry_run:
            try:
                return self.tracker if self.settings.warehouse_configured else NullTracker()
            except Exception:  # noqa: BLE001
                return NullTracker()
        return self.tracker

    # ---- contract -------------------------------------------------------------
    @abstractmethod
    def test_connection(self) -> ConnectionCheck: ...

    @abstractmethod
    def extract(self, ctx: RunContext) -> Iterator[Batch]: ...

    @abstractmethod
    def transform(self, batch: Batch, ctx: RunContext) -> TransformedBatch: ...

    @abstractmethod
    def load(self, batch: TransformedBatch, ctx: RunContext) -> int: ...

    def validate_config(self) -> None:
        """Fail fast on missing configuration, before a run is recorded. Override per source."""
        return None

    def prepare(self, ctx: RunContext) -> RunContext:
        """Resolve the extraction window (lookbacks, checkpoints). Override per source."""
        return ctx

    def finalize(self, ctx: RunContext, result: RunResult) -> None:
        """Hook executed after all batches loaded successfully (e.g. soft-delete detection)."""
        return None

    # ---- orchestration ----------------------------------------------------------
    def run(self, ctx: RunContext) -> RunResult:
        started = time.monotonic()
        ctx.tenant_id = ctx.tenant_id or self.settings.tenant_id
        self.validate_config()
        ctx = self.prepare(ctx)
        tracker = NullTracker() if ctx.dry_run else self.tracker
        result = RunResult(
            source=self.source_name,
            entity=ctx.entity,
            batch_id=ctx.batch_id,
            mode=ctx.mode,
            status="dry_run" if ctx.dry_run else "success",
            start_date=str(ctx.start_date) if ctx.start_date else None,
            end_date=str(ctx.end_date) if ctx.end_date else None,
        )
        log_ctx = {"source": self.source_name, "entity": ctx.entity, "batch_id": ctx.batch_id, "mode": ctx.mode}
        self.log.info(
            "run started",
            extra={**log_ctx, "start_date": result.start_date, "end_date": result.end_date, "dry_run": ctx.dry_run},
        )
        tracker.start(
            run_id=ctx.batch_id,
            source=self.source_name,
            entity=ctx.entity,
            mode=ctx.mode,
            tenant_id=ctx.tenant_id,
            start_date=ctx.start_date,
            end_date=ctx.end_date,
            triggered_by=ctx.triggered_by,
        )
        try:
            for batch in self.extract(ctx):
                result.batches += 1
                result.records_extracted += len(batch.records)
                transformed = self.transform(batch, ctx)
                if ctx.dry_run:
                    sample = transformed.staging_rows[:1] or transformed.raw_rows[:1]
                    self.log.info(
                        "dry-run batch",
                        extra={**log_ctx, "partition": batch.partition, "rows": len(batch.records), "sample": sample},
                    )
                    continue
                loaded = self.load(transformed, ctx)
                result.records_loaded += loaded
                self.log.info(
                    "batch loaded",
                    extra={**log_ctx, "partition": batch.partition, "extracted": len(batch.records), "loaded": loaded},
                )
            if not ctx.dry_run:
                self.finalize(ctx, result)
        except Exception as exc:
            result.status = "failed"
            result.error = f"{type(exc).__name__}: {exc}"
            result.duration_seconds = round(time.monotonic() - started, 3)
            self.log.exception("run failed", extra={**log_ctx, "error": result.error})
            try:
                tracker.fail(
                    ctx.batch_id,
                    extracted=result.records_extracted,
                    loaded=result.records_loaded,
                    error=result.error,
                    details=result.details,
                )
            except Exception:  # noqa: BLE001 - never mask the original error
                self.log.exception("could not record failure", extra=log_ctx)
            raise
        result.duration_seconds = round(time.monotonic() - started, 3)
        tracker.finish(
            ctx.batch_id, extracted=result.records_extracted, loaded=result.records_loaded, details=result.details
        )
        self.log.info(
            "run finished", extra={**log_ctx, **{k: v for k, v in result.to_dict().items() if k != "details"}}
        )
        return result


def utcnow() -> datetime:
    return datetime.now(UTC)
