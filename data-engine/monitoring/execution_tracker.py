"""Records pipeline runs and checkpoints in the ``ops`` schema.

The tracker is optional: a dry run or a run without a warehouse uses ``NullTracker``.
"""

from __future__ import annotations

from typing import Any

from sqlalchemy import text
from sqlalchemy.engine import Engine

from storage.database import dumps


class NullTracker:
    def start(self, **_: Any) -> None:  # noqa: D401
        return None

    def finish(self, *_: Any, **__: Any) -> None:
        return None

    def fail(self, *_: Any, **__: Any) -> None:
        return None

    def get_checkpoint(self, *_: Any, **__: Any) -> str | None:
        return None

    def set_checkpoint(self, *_: Any, **__: Any) -> None:
        return None


class ExecutionTracker:
    def __init__(self, engine: Engine):
        self.engine = engine

    def start(
        self,
        *,
        run_id: str,
        source: str,
        entity: str,
        mode: str,
        tenant_id: str,
        start_date: Any = None,
        end_date: Any = None,
        triggered_by: str = "cli",
    ) -> None:
        with self.engine.begin() as conn:
            conn.execute(
                text(
                    """
                    INSERT INTO ops_pipeline_runs
                        (run_id, source, entity, mode, tenant_id, start_date, end_date, status, triggered_by, started_at)
                    VALUES (:run_id, :source, :entity, :mode, :tenant_id, :start_date, :end_date, 'running', :triggered_by,
                            UTC_TIMESTAMP(6))
                    """
                ),
                dict(
                    run_id=run_id,
                    source=source,
                    entity=entity,
                    mode=mode,
                    tenant_id=tenant_id,
                    start_date=start_date,
                    end_date=end_date,
                    triggered_by=triggered_by,
                ),
            )

    def finish(self, run_id: str, *, extracted: int, loaded: int, details: dict | None = None) -> None:
        self._close(run_id, "success", extracted, loaded, None, details)

    def fail(self, run_id: str, *, extracted: int, loaded: int, error: str, details: dict | None = None) -> None:
        self._close(run_id, "failed", extracted, loaded, error[:4000], details)

    def _close(self, run_id, status, extracted, loaded, error, details) -> None:
        with self.engine.begin() as conn:
            conn.execute(
                text(
                    """
                    UPDATE ops_pipeline_runs
                       SET status = :status, records_extracted = :extracted, records_loaded = :loaded,
                           error_message = :error, details = :details, finished_at = UTC_TIMESTAMP(6)
                     WHERE run_id = :run_id
                    """
                ),
                dict(
                    run_id=run_id,
                    status=status,
                    extracted=extracted,
                    loaded=loaded,
                    error=error,
                    details=dumps(details or {}),
                ),
            )

    # ---- checkpoints --------------------------------------------------------
    def get_checkpoint(self, source: str, entity: str, tenant_id: str, key: str = "watermark") -> str | None:
        with self.engine.connect() as conn:
            return conn.execute(
                text(
                    """SELECT value FROM ops_checkpoints
                        WHERE source=:s AND entity=:e AND tenant_id=:t AND checkpoint_key=:k"""
                ),
                dict(s=source, e=entity, t=tenant_id, k=key),
            ).scalar_one_or_none()

    def set_checkpoint(
        self, source: str, entity: str, tenant_id: str, value: str, key: str = "watermark", conn=None
    ) -> None:
        sql = text(
            """
            INSERT INTO ops_checkpoints (source, entity, tenant_id, checkpoint_key, value, updated_at)
            VALUES (:s, :e, :t, :k, :v, UTC_TIMESTAMP(6)) AS new
            ON DUPLICATE KEY UPDATE value = new.value, updated_at = new.updated_at
            """
        )
        params = dict(s=source, e=entity, t=tenant_id, k=key, v=value)
        if conn is not None:
            conn.execute(sql, params)
        else:
            with self.engine.begin() as c:
                c.execute(sql, params)
