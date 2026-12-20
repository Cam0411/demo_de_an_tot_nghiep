"""Generic warehouse write operations (MySQL 8) used by every connector.

All writes for one batch go through a single transaction (``with repo.transaction() as conn``)
so raw and staging data are committed together or not at all.
"""

from __future__ import annotations

from collections.abc import Iterable, Iterator, Mapping, Sequence
from contextlib import contextmanager
from datetime import date, datetime, timedelta
from typing import Any, Literal

from sqlalchemy import MetaData, Table, and_, func, literal_column, or_, text
from sqlalchemy.dialects.mysql import insert as mysql_insert
from sqlalchemy.engine import Connection, Engine
from sqlalchemy.exc import IntegrityError

from connectors.base.exceptions import LoadError
from storage.database import to_utc_naive

MergeRule = Literal["keep_existing", "or", "now"]
DUPLICATE_KEY = 1062


class WarehouseRepository:
    def __init__(self, engine: Engine):
        self.engine = engine
        self._tables: dict[str, Table] = {}

    # ---- metadata --------------------------------------------------------
    def table(self, name: str) -> Table:
        """Reflect a table once and cache it. The SQL migrations are the single schema source."""
        if name not in self._tables:
            try:
                self._tables[name] = Table(name, MetaData(), autoload_with=self.engine)
            except Exception as exc:  # noqa: BLE001
                raise LoadError(f"Table {name} not found. Did you run `python -m scripts.migrate`?") from exc
        return self._tables[name]

    @contextmanager
    def transaction(self) -> Iterator[Connection]:
        with self.engine.begin() as conn:
            yield conn

    # ---- writes ------------------------------------------------------------
    def insert(self, conn: Connection, table: str, rows: Sequence[Mapping[str, Any]]) -> int:
        if not rows:
            return 0
        conn.execute(self.table(table).insert(), [self._clean(table, r) for r in rows])
        return len(rows)

    def insert_ignore(self, conn: Connection, table: str, rows: Sequence[Mapping[str, Any]]) -> int:
        """Insert rows one by one, skipping duplicates of a unique key. Returns rows actually inserted.

        Uses a savepoint per row instead of INSERT IGNORE, which would also silence other errors.
        """
        inserted = 0
        tbl = self.table(table)
        for row in rows:
            try:
                with conn.begin_nested():
                    conn.execute(tbl.insert(), self._clean(table, row))
                inserted += 1
            except IntegrityError as exc:
                if getattr(exc.orig, "args", [None])[0] != DUPLICATE_KEY:
                    raise
        return inserted

    def upsert(
        self,
        conn: Connection,
        table: str,
        rows: Sequence[Mapping[str, Any]],
        key_cols: Sequence[str],
        update_cols: Iterable[str] | None = None,
        merge: Mapping[str, MergeRule] | None = None,
    ) -> int:
        """INSERT ... ON DUPLICATE KEY UPDATE.

        ``merge`` lets a caller merge instead of overwrite:
          keep_existing -> COALESCE(current, new)   (never lose an id)
          or            -> current OR new           (sticky flags)
          now           -> UTC_TIMESTAMP(6)
        """
        if not rows:
            return 0
        tbl = self.table(table)
        clean = [self._clean(table, r) for r in rows]
        stmt = mysql_insert(tbl).values(clean)
        cols = set(update_cols) if update_cols is not None else set(clean[0]) - set(key_cols)
        set_: dict[str, Any] = {c: stmt.inserted[c] for c in sorted(cols) if c in tbl.c}
        for col, rule in (merge or {}).items():
            if rule == "keep_existing":
                set_[col] = func.coalesce(tbl.c[col], stmt.inserted[col])
            elif rule == "or":
                set_[col] = or_(tbl.c[col], stmt.inserted[col])
            elif rule == "now":
                set_[col] = literal_column("UTC_TIMESTAMP(6)")
            else:
                raise ValueError(f"Unknown merge rule {rule}")
        conn.execute(stmt.on_duplicate_key_update(set_))
        return len(clean)

    def replace_partition(
        self,
        conn: Connection,
        table: str,
        rows: Sequence[Mapping[str, Any]],
        partition: Mapping[str, Any],
    ) -> int:
        """Delete every row matching ``partition`` then insert ``rows``. Idempotent re-processing."""
        tbl = self.table(table)
        conn.execute(tbl.delete().where(and_(*[tbl.c[k] == v for k, v in partition.items()])))
        return self.insert(conn, table, rows)

    def execute(self, conn: Connection, sql: str, params: Mapping[str, Any] | None = None):
        return conn.execute(text(sql), dict(params or {}))

    def fetch_all(self, sql: str, params: Mapping[str, Any] | None = None) -> list[dict]:
        with self.engine.connect() as conn:
            return [dict(r._mapping) for r in conn.execute(text(sql), dict(params or {}))]

    # ---- helpers -----------------------------------------------------------
    def _clean(self, table: str, row: Mapping[str, Any]) -> dict[str, Any]:
        cols = self.table(table).c
        unknown = set(row) - set(cols.keys())
        if unknown:
            raise LoadError(f"Columns {sorted(unknown)} do not exist in {table}")
        return {k: (to_utc_naive(v) if isinstance(v, datetime) else v) for k, v in row.items()}


def date_range(start: date, end: date) -> list[date]:
    if end < start:
        raise ValueError(f"end_date {end} is before start_date {start}")
    return [start + timedelta(days=i) for i in range((end - start).days + 1)]
