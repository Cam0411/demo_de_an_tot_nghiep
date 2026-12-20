"""Builds warehouse facts and marts from staging for a date window.

    python -m transformations.runner                       # last 3 days
    python -m transformations.runner --start-date 2026-11-01 --end-date 2026-11-20

All SQL files run in one transaction: dashboards never see a half-built window.
"""

from __future__ import annotations

import argparse
import re
import sys
import time
from datetime import date, datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

from sqlalchemy import bindparam, text

from config.settings import get_settings
from monitoring.logger import configure_logging, get_logger
from storage.database import utc_offset

SQL_DIR = Path(__file__).resolve().parent / "sql"
log = get_logger("transformations")


def split_statements(sql: str) -> list[str]:
    """Split on semicolons that end a line (our SQL files never put ';' inside literals at line end)."""
    without_comments = "\n".join(line for line in sql.splitlines() if not line.strip().startswith("--"))
    return [s.strip() for s in re.split(r";\s*(?:\n|$)", without_comments) if s.strip()]


def default_window(days: int = 3) -> tuple[date, date]:
    today = datetime.now(ZoneInfo(get_settings().business_timezone)).date()
    return today - timedelta(days=days - 1), today


def build_warehouse(
    engine, start: date, end: date, tenant_id: str | None = None, files: list[str] | None = None
) -> dict:
    settings = get_settings()
    params = {
        "tenant_id": tenant_id or settings.tenant_id,
        "start_date": start,
        "end_date": end,
        "tz_offset": utc_offset(settings.business_timezone),
        "excluded_statuses": settings.excluded_statuses or ["__none__"],
    }
    stats = {}
    paths = sorted(SQL_DIR.glob("*.sql"))
    if files:
        paths = [p for p in paths if p.stem in files or p.name in files]
    with engine.begin() as conn:
        for path in paths:
            t0 = time.monotonic()
            affected = 0
            for stmt in split_statements(path.read_text(encoding="utf-8")):
                clause = text(stmt)
                if ":excluded_statuses" in stmt:
                    clause = clause.bindparams(bindparam("excluded_statuses", expanding=True))
                used = {k: v for k, v in params.items() if f":{k}" in stmt}
                res = conn.execute(clause, used)
                affected += max(res.rowcount or 0, 0)
            stats[path.stem] = {"rows": affected, "seconds": round(time.monotonic() - t0, 3)}
            log.info("built", extra={"step": path.stem, **stats[path.stem]})
    return stats


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--start-date", type=date.fromisoformat)
    p.add_argument("--end-date", type=date.fromisoformat)
    p.add_argument("--tenant")
    p.add_argument("--only", help="Comma-separated SQL file stems to run")
    args = p.parse_args(argv)
    configure_logging(fmt="text", force=True)
    from storage.database import get_engine

    start, end = default_window()
    stats = build_warehouse(
        get_engine(),
        args.start_date or start,
        args.end_date or end,
        args.tenant,
        args.only.split(",") if args.only else None,
    )
    for step, s in stats.items():
        print(f"{step:<32} rows={s['rows']:<8} {s['seconds']}s")
    return 0


if __name__ == "__main__":
    sys.exit(main())
