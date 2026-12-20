"""Shared command-line interface so every connector exposes the same flags.

python -m connectors.<source>.connector --start-date 2026-11-01 --end-date 2026-11-20 [--dry-run]
"""

from __future__ import annotations

import argparse
import json
import sys
from collections.abc import Callable
from datetime import date

from connectors.base.base_connector import BaseConnector, RunContext
from connectors.base.exceptions import ConfigurationError, DataEngineError
from monitoring.logger import configure_logging


def _date(value: str) -> date:
    try:
        return date.fromisoformat(value)
    except ValueError as exc:
        raise argparse.ArgumentTypeError(f"invalid date '{value}', expected YYYY-MM-DD") from exc


def build_parser(description: str) -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description=description)
    p.add_argument("--start-date", type=_date, help="Inclusive start date (YYYY-MM-DD)")
    p.add_argument("--end-date", type=_date, help="Inclusive end date (YYYY-MM-DD)")
    p.add_argument("--mode", choices=["incremental", "full_refresh", "backfill"], default=None)
    p.add_argument("--incremental", dest="mode", action="store_const", const="incremental")
    p.add_argument("--full-refresh", dest="mode", action="store_const", const="full_refresh")
    p.add_argument("--tenant", dest="tenant_id", help="Shop / tenant identifier (defaults to TENANT_ID)")
    p.add_argument("--batch-size", type=int, default=500)
    p.add_argument("--dry-run", action="store_true", help="Extract and transform, but write nothing")
    p.add_argument("--test-connection", action="store_true", help="Only verify credentials and access")
    p.add_argument("--log-level", default=None)
    p.add_argument("--log-format", choices=["json", "text"], default=None)
    return p


def run_cli(
    parser: argparse.ArgumentParser,
    connector_factory: Callable[[argparse.Namespace], BaseConnector],
    contexts_factory: Callable[[argparse.Namespace], list[RunContext]],
    argv: list[str] | None = None,
) -> int:
    args = parser.parse_args(argv)
    configure_logging(args.log_level, args.log_format or "text", force=True)
    if args.start_date and args.end_date and args.end_date < args.start_date:
        parser.error("--end-date must be on or after --start-date")
    if (args.start_date is None) != (args.end_date is None) and args.mode == "backfill":
        parser.error("backfill requires both --start-date and --end-date")
    try:
        connector = connector_factory(args)
        if args.test_connection:
            check = connector.test_connection()
            print(json.dumps(check.__dict__, default=str, indent=2, ensure_ascii=False))
            return 0 if check.ok else 1
        results = [connector.run(ctx).to_dict() for ctx in contexts_factory(args)]
        print(json.dumps(results, default=str, indent=2, ensure_ascii=False))
        return 0
    except ConfigurationError as exc:
        print(f"Configuration error: {exc}", file=sys.stderr)
        return 2
    except DataEngineError as exc:
        print(f"Run failed: {exc}", file=sys.stderr)
        return 1


def base_context(args: argparse.Namespace, source: str, entity: str, default_mode: str = "incremental") -> RunContext:
    mode = args.mode or ("backfill" if args.start_date else default_mode)
    ctx = RunContext(
        source=source,
        entity=entity,
        mode=mode,
        start_date=args.start_date,
        end_date=args.end_date,
        batch_size=args.batch_size,
        dry_run=args.dry_run,
        triggered_by="cli",
    )
    if args.tenant_id:
        ctx.tenant_id = args.tenant_id
    return ctx
