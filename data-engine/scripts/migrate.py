"""Apply SQL migrations from database/migrations in filename order (MySQL 8).

    python -m scripts.migrate            # apply pending
    python -m scripts.migrate --status   # list applied / pending

Each file is recorded in ops_schema_migrations with a checksum, so an edited migration is
detected instead of silently skipped. Note: MySQL commits DDL implicitly, so a failing file can
be partly applied; every statement uses IF NOT EXISTS so it can simply be re-run after fixing.
"""

from __future__ import annotations

import argparse
import hashlib
import sys
from pathlib import Path

from sqlalchemy import text

from monitoring.logger import configure_logging, get_logger
from storage.database import get_engine
from transformations.runner import split_statements

MIGRATIONS_DIR = Path(__file__).resolve().parents[2] / "database" / "migrations"
log = get_logger("migrate")

BOOTSTRAP = """
CREATE TABLE IF NOT EXISTS ops_schema_migrations (
    filename   VARCHAR(255) NOT NULL PRIMARY KEY,
    checksum   CHAR(64)     NOT NULL,
    applied_at DATETIME(6)  NOT NULL DEFAULT CURRENT_TIMESTAMP(6)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
"""


TRIGGER_WARNINGS: list[str] = []


def migrate(engine, migrations_dir: Path = MIGRATIONS_DIR, status_only: bool = False) -> list[str]:
    files = sorted(migrations_dir.glob("*.sql"))
    with engine.begin() as conn:
        conn.execute(text(BOOTSTRAP))
        applied = {
            r.filename: r.checksum for r in conn.execute(text("SELECT filename, checksum FROM ops_schema_migrations"))
        }
    newly_applied = []
    for path in files:
        sql = path.read_text(encoding="utf-8")
        checksum = hashlib.sha256(sql.encode()).hexdigest()
        if path.name in applied:
            if applied[path.name] != checksum:
                raise RuntimeError(
                    f"Migration {path.name} was modified after being applied. Create a new migration instead."
                )
            if status_only:
                print(f"applied  {path.name}")
            continue
        if status_only:
            print(f"pending  {path.name}")
            continue
        log.info("applying migration", extra={"file": path.name})
        skipped_triggers = 0
        with engine.begin() as conn:
            # Raw DB-API cursor without parameters: literal '%' in SQL is kept as-is.
            with conn.connection.cursor() as cur:
                for statement in split_statements(sql):
                    try:
                        cur.execute(statement)
                    except Exception as exc:  # noqa: BLE001
                        # 1419: binary log is on and this user lacks SUPER, so MySQL refuses CREATE TRIGGER.
                        # Everything else in the file still applies; only the CDC triggers wait.
                        if getattr(exc, "args", [None])[0] == 1419 and "CREATE TRIGGER" in statement.upper():
                            skipped_triggers += 1
                            continue
                        raise
            if not skipped_triggers:
                conn.execute(
                    text("INSERT INTO ops_schema_migrations (filename, checksum) VALUES (:f, :c)"),
                    {"f": path.name, "c": checksum},
                )
        if skipped_triggers:
            # Not recorded as applied: the next `migrate` run retries it (the file is idempotent).
            TRIGGER_WARNINGS.append(
                f"{path.name}: skipped {skipped_triggers} CREATE TRIGGER statement(s) (MySQL error 1419). "
                "Tables are created; the live change feed (CDC) stays off until a MySQL root user runs "
                "SET GLOBAL log_bin_trust_function_creators = 1;  (or adds log_bin_trust_function_creators=1 "
                "under [mysqld] in my.ini) and `python -m scripts.migrate` is run again."
            )
            continue
        newly_applied.append(path.name)
    return newly_applied


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--status", action="store_true")
    args = parser.parse_args(argv)
    configure_logging(fmt="text", force=True)
    done = migrate(get_engine(), status_only=args.status)
    if not args.status:
        print(f"Applied {len(done)} migration(s): {', '.join(done) or '-'}")
        for warning in TRIGGER_WARNINGS:
            print(f"[warn] {warning}")
        try:  # keep the log_type registry (ops_log_types) in step with the code
            from scripts.log_types import register

            print(f"Registered {register(get_engine())} log_type(s) in ops_log_types")
        except Exception as exc:  # noqa: BLE001 - the schema is migrated even if the registry cannot be built
            print(f"[warn] log_type registry not refreshed: {type(exc).__name__}: {exc}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
