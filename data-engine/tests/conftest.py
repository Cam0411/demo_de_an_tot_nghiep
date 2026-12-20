"""Test configuration.

Unit tests need nothing external. Integration tests need an EMPTY MySQL 8 database:

    mysql -uroot -e "CREATE DATABASE data_flow_test CHARACTER SET utf8mb4"
    export TEST_WAREHOUSE_DSN='mysql+pymysql://user:password@127.0.0.1:3306/data_flow_test'
    pytest tests/integration

The integration fixture DROPS EVERY TABLE in that database, so never point it at real data.
The database name must contain "test" as a safety check.
"""

from __future__ import annotations

import os
import sys
from pathlib import Path

import pytest

ENGINE_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ENGINE_ROOT))

TEST_DSN = os.environ.get("TEST_WAREHOUSE_DSN")

os.environ.update(
    {
        "ENVIRONMENT": "test",
        "TENANT_ID": "shop_test",
        "LOG_FORMAT": "text",
        "PII_HASH_SALT": "test-salt",
        "SEPAY_WEBHOOK_AUTH_MODE": "hmac",
        "SEPAY_WEBHOOK_SECRET": "whsec_test",
        "SEPAY_API_TOKEN": "token_test",
        "SEPAY_RATE_LIMIT_PER_SEC": "1000",
        "GA4_PROPERTY_ID": "123456789",
        "FIREBASE_PROJECT_ID": "demo-project",
        "BUSINESS_TIMEZONE": "Asia/Ho_Chi_Minh",
        # fixtures use DH000123-style codes; the production default follows the real shop (DTV-...)
        "SEPAY_ORDER_CODE_PATTERN": r"\b(DH\d{4,12})\b",
    }
)
if TEST_DSN:
    os.environ["WAREHOUSE_DSN"] = TEST_DSN
else:
    os.environ.pop("WAREHOUSE_DSN", None)


@pytest.fixture(autouse=True)
def _fresh_settings():
    from config.settings import get_settings

    get_settings.cache_clear()
    yield
    get_settings.cache_clear()


@pytest.fixture(scope="session")
def engine():
    if not TEST_DSN:
        pytest.skip("TEST_WAREHOUSE_DSN not set")
    from sqlalchemy import text
    from sqlalchemy.engine import make_url

    from scripts.migrate import migrate
    from storage.database import build_engine

    url = make_url(TEST_DSN)
    assert "test" in (url.database or ""), "TEST_WAREHOUSE_DSN database name must contain 'test'"
    eng = build_engine(url)
    with eng.begin() as conn:
        tables = (
            conn.execute(text("SELECT table_name FROM information_schema.tables WHERE table_schema = DATABASE()"))
            .scalars()
            .all()
        )
        conn.execute(text("SET FOREIGN_KEY_CHECKS = 0"))
        for t in tables:
            conn.execute(text(f"DROP TABLE `{t}`"))
    migrate(eng)
    yield eng
    eng.dispose()


@pytest.fixture
def clean_db(engine):
    from sqlalchemy import text

    with engine.begin() as conn:
        tables = (
            conn.execute(
                text(
                    """SELECT table_name FROM information_schema.tables
                    WHERE table_schema = DATABASE() AND table_name <> 'ops_schema_migrations'"""
                )
            )
            .scalars()
            .all()
        )
        for t in tables:
            conn.execute(text(f"TRUNCATE TABLE `{t}`"))
    return engine


@pytest.fixture
def repo(clean_db):
    from storage.repository import WarehouseRepository

    return WarehouseRepository(clean_db)
