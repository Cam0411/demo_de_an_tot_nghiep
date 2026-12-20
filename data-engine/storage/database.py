"""SQLAlchemy engine for the MySQL 8 warehouse.

Connection settings come from the same MYSQL_* variables as the existing project
(see storage/mysql_connection.py). The URL is built with ``URL.create`` so passwords
containing @ : / & % ... need no escaping.

Every session runs with ``time_zone = '+00:00'``: all DATETIME columns hold UTC.
Business dates are derived in SQL with CONVERT_TZ(..., '+00:00', <business offset>).
"""

from __future__ import annotations

import base64
import json
from datetime import UTC, date, datetime
from decimal import Decimal
from functools import lru_cache
from uuid import UUID
from zoneinfo import ZoneInfo

from sqlalchemy import URL, create_engine, event, text
from sqlalchemy.engine import Engine, make_url

from config.settings import Settings, get_settings
from connectors.base.exceptions import ConfigurationError


def json_default(value):
    if isinstance(value, (datetime, date)):
        return value.isoformat()
    if isinstance(value, Decimal):
        return str(value)
    if isinstance(value, UUID):
        return str(value)
    if isinstance(value, (bytes, bytearray)):
        return base64.b64encode(value).decode()
    if isinstance(value, set):
        return sorted(value)
    raise TypeError(f"Object of type {type(value).__name__} is not JSON serializable")


def dumps(value) -> str:
    return json.dumps(value, default=json_default, ensure_ascii=False)


def to_utc_naive(value: datetime) -> datetime:
    """MySQL DATETIME has no time zone: store UTC wall-clock time."""
    if value.tzinfo is None:
        return value
    return value.astimezone(UTC).replace(tzinfo=None)


def utc_offset(tz_name: str) -> str:
    """'+07:00' for Asia/Ho_Chi_Minh. Used with CONVERT_TZ, which then needs no MySQL tz tables."""
    offset = datetime.now(ZoneInfo(tz_name)).utcoffset()
    total = int(offset.total_seconds()) if offset else 0
    sign = "+" if total >= 0 else "-"
    total = abs(total)
    return f"{sign}{total // 3600:02d}:{(total % 3600) // 60:02d}"


def build_url(settings: Settings) -> URL:
    if settings.warehouse_dsn is not None:
        return make_url(settings.warehouse_dsn.get_secret_value())
    if not settings.mysql_user:
        raise ConfigurationError("Missing required configuration: MYSQL_USER (and MYSQL_PASSWORD, MYSQL_DATABASE)")
    return URL.create(
        "mysql+pymysql",
        username=settings.mysql_user,
        password=settings.mysql_password.get_secret_value() if settings.mysql_password else None,
        host=settings.mysql_host,
        port=settings.mysql_port,
        database=settings.mysql_database,
        query={"charset": "utf8mb4"},
    )


def build_engine(url: URL | str, pool_size: int = 5) -> Engine:
    engine = create_engine(
        url,
        pool_size=pool_size,
        max_overflow=pool_size,
        pool_pre_ping=True,
        pool_recycle=1800,  # below MySQL's default wait_timeout
        json_serializer=dumps,
    )

    @event.listens_for(engine, "connect")
    def _session_setup(dbapi_conn, _record):  # pragma: no cover - trivial
        with dbapi_conn.cursor() as cur:
            cur.execute("SET time_zone = '+00:00'")
            cur.execute("SET SESSION cte_max_recursion_depth = 100000")

    return engine


@lru_cache(maxsize=4)
def _cached_engine(url: str, pool_size: int) -> Engine:
    return build_engine(make_url(url), pool_size)


def get_engine() -> Engine:
    settings = get_settings()
    url = build_url(settings)
    return _cached_engine(url.render_as_string(hide_password=False), settings.warehouse_pool_size)


def ping(engine: Engine) -> str:
    with engine.connect() as conn:
        return "MySQL " + conn.execute(text("SELECT VERSION()")).scalar_one()
