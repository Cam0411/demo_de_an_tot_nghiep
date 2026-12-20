"""Registry of data streams (log_type) - steps 3 and 4 of the 7-step process.

Every branch that lands data is one log_type with its own row in ``ops_log_types`` and its own runs
in ``ops_pipeline_runs`` (source + entity), so it can fail, be monitored and be re-run on its own:

    ga4_traffic · ga4_events · ga4_ecommerce              (GA4 Data API, one run per report)
    firebase_<entity>                                      (one per collection in firebase_entities.yaml)
    sepay_transactions (API pull) · sepay_webhook (push)

    python -m scripts.log_types --register    # create / refresh the rows (idempotent; scripts.migrate runs it)
    python -m scripts.log_types --list        # show the registry with the last run of each log_type
    python -m scripts.log_types --json        # same, machine-readable (used by the admin API)

The registry is derived from the code (connectors, YAML), never typed by hand, so it cannot drift.
`enabled`, `schedule`, `owner` and `notes` are the operators' columns: --register fills them only for
new rows and never overwrites what someone changed.
"""

from __future__ import annotations

import argparse
import json
import sys
from dataclasses import asdict, dataclass, field

from sqlalchemy import text

from config.settings import get_settings


@dataclass
class LogType:
    log_type: str
    source: str
    entity: str
    main_stream: str
    ingestion: str  # pull | push
    raw_table: str | None
    target_tables: list[str] = field(default_factory=list)
    grain: str | None = None
    incremental: str | None = None
    schedule: str | None = None


def discover() -> list[LogType]:
    """Every log_type the code can produce, in pipeline order."""
    from connectors.firebase import transformer as fbt
    from connectors.ga4.reports import REPORTS

    s = get_settings()
    out: list[LogType] = []
    for name in REPORTS:
        out.append(
            LogType(
                log_type=f"ga4_{name}",
                source="ga4",
                entity=name,
                main_stream="connectors.ga4.connector",
                ingestion="pull",
                raw_table=f"raw_ga4_{name}",
                target_tables=[f"stg_ga4_{name}"],
                grain="one GA4 report row: day x dimensions (dimension_key)",
                incremental=f"re-pull the last GA4_LOOKBACK_DAYS={s.ga4_lookback_days} days (GA4 data settles late)",
                schedule="daily 06:15",
            )
        )
    for name, e in fbt.load_entities(s.firebase_entities_file).items():
        targets = ["stg_firebase_documents"]
        if e.staging_table:
            targets.append(e.staging_table)
        targets += [c.table for c in e.children]
        if e.sync == "full" or not e.timestamp_field:
            inc = "full read every run; missing documents flagged is_deleted"
        else:
            inc = f"{e.timestamp_field} >= checkpoint (ops_checkpoints)"
        out.append(
            LogType(
                log_type=f"firebase_{name}",
                source="firebase",
                entity=name,
                main_stream="connectors.firebase.connector",
                ingestion="pull",
                raw_table="raw_firebase_documents",
                target_tables=targets,
                grain=f"one Firestore document of '{e.collection}'"
                + (
                    f"; {', '.join(c.table for c in e.children)}: one element of '{e.children[0].array}'"
                    if e.children
                    else ""
                ),
                incremental=inc,
                schedule="hourly",
            )
        )
    out.append(
        LogType(
            log_type="sepay_transactions",
            source="sepay",
            entity="transactions",
            main_stream="connectors.sepay.connector",
            ingestion="pull",
            raw_table="raw_sepay_api_transactions",
            target_tables=["stg_sepay_transactions"],
            grain="one bank transaction (dedupe_key = account|reference|type|amount)",
            incremental="transaction_date >= checkpoint - 24h, upsert on dedupe_key",
            schedule="every 30 minutes",
        )
    )
    out.append(
        LogType(
            log_type="sepay_webhook",
            source="sepay",
            entity="webhook",
            main_stream="connectors.sepay.webhook (FastAPI)",
            ingestion="push",
            raw_table="raw_sepay_webhook_events",
            target_tables=["stg_sepay_transactions"],
            grain="one bank transaction (same dedupe_key as the API branch)",
            incremental="real time; SePay retries until the receiver answers success",
            schedule="real time",
        )
    )
    return out


UPSERT = text(
    """INSERT INTO ops_log_types
         (tenant_id, shop_id, log_type, shop_name, source, entity, main_stream, ingestion, raw_table,
          target_tables, grain, incremental, schedule, enabled)
       VALUES (:tenant_id, :shop_id, :log_type, :shop_name, :source, :entity, :main_stream, :ingestion,
               :raw_table, :target_tables, :grain, :incremental, :schedule, 1) AS new
       ON DUPLICATE KEY UPDATE
         shop_name = COALESCE(new.shop_name, ops_log_types.shop_name),
         source = new.source, entity = new.entity, main_stream = new.main_stream, ingestion = new.ingestion,
         raw_table = new.raw_table, target_tables = new.target_tables, grain = new.grain,
         incremental = new.incremental, updated_at = UTC_TIMESTAMP(6)"""
)  # schedule / enabled / owner / notes keep the operators' values


def register(engine) -> int:
    s = get_settings()
    rows = [
        {
            **asdict(lt),
            "target_tables": json.dumps(lt.target_tables),
            "tenant_id": s.tenant_id,
            "shop_id": s.shop,
            "shop_name": s.shop_name,
        }
        for lt in discover()
    ]
    with engine.begin() as conn:
        conn.execute(UPSERT, rows)
    return len(rows)


LIST_SQL = text(
    """SELECT l.log_type, l.tenant_id, l.shop_id, l.shop_name, l.source, l.entity, l.main_stream, l.ingestion,
              l.raw_table, l.target_tables, l.grain, l.incremental, l.schedule, l.enabled, l.owner,
              r.status AS last_status, r.started_at AS last_started_at, r.finished_at AS last_finished_at,
              r.records_loaded AS last_records, r.error_message AS last_error,
              (SELECT MAX(COALESCE(x.finished_at, x.started_at)) FROM ops_pipeline_runs x
                WHERE x.source = l.source AND x.entity = l.entity AND x.tenant_id = l.tenant_id
                  AND x.status = 'success') AS last_success_at
         FROM ops_log_types l
         LEFT JOIN (SELECT p.*, ROW_NUMBER() OVER (PARTITION BY source, entity, tenant_id ORDER BY started_at DESC) rn
                      FROM ops_pipeline_runs p) r
           ON r.source = l.source AND r.entity = l.entity AND r.tenant_id = l.tenant_id AND r.rn = 1
        ORDER BY FIELD(l.source, 'ga4', 'firebase', 'sepay'), l.log_type"""
)


def list_rows(engine) -> list[dict]:
    with engine.connect() as conn:
        return [dict(r._mapping) for r in conn.execute(LIST_SQL)]


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    g = p.add_mutually_exclusive_group(required=True)
    g.add_argument("--register", action="store_true")
    g.add_argument("--list", action="store_true")
    g.add_argument("--json", action="store_true")
    args = p.parse_args(argv)
    from storage.database import get_engine

    engine = get_engine()
    if args.register:
        print(f"registered {register(engine)} log_types in ops_log_types")
        return 0
    rows = list_rows(engine)
    if args.json:
        print(json.dumps(rows, default=str, ensure_ascii=False))
        return 0
    for r in rows:
        status = r["last_status"] or "never run"
        print(
            f"{r['log_type']:<28} {r['ingestion']:<5} {status:<8} {str(r['last_finished_at'] or ''):<26} -> {r['target_tables']}"
        )
    return 0


if __name__ == "__main__":
    sys.exit(main())
