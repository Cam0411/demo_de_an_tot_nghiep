"""GA4 connector: daily partitions, configurable lookback, metadata-validated reports.

python -m connectors.ga4.connector --start-date 2026-11-01 --end-date 2026-11-20
python -m connectors.ga4.connector                       # incremental: last GA4_LOOKBACK_DAYS days
python -m connectors.ga4.connector --reports traffic --dry-run
python -m connectors.ga4.connector --test-connection
"""

from __future__ import annotations

import sys
from collections.abc import Iterator
from datetime import date, datetime, timedelta
from zoneinfo import ZoneInfo

from connectors.base.base_connector import (
    BaseConnector,
    Batch,
    ConnectionCheck,
    RunContext,
    TransformedBatch,
)
from connectors.base.cli import base_context, build_parser, run_cli
from connectors.base.exceptions import ConfigurationError, SchemaCompatibilityError
from connectors.ga4 import transformer as T
from connectors.ga4.reports import ECOMMERCE_EVENTS, REPORTS, ReportPlan, ReportSpec
from storage.repository import date_range


class GA4Connector(BaseConnector):
    source_name = "ga4"

    def __init__(self, settings=None, repository=None, tracker=None, client=None):
        super().__init__(settings, repository, tracker)
        self._client = client
        self._plans: dict[str, ReportPlan] = {}

    @property
    def client(self):
        if self._client is None:
            from connectors.ga4.client import GA4Client

            self.settings.require("ga4_property_id")
            self._client = GA4Client(
                self.settings.ga4_property_id,
                self.settings.ga4_credentials_path,
                self.settings.ga4_api_timeout,
            )
        return self._client

    @property
    def property_id(self) -> str:
        return str(self.settings.ga4_property_id).removeprefix("properties/")

    def validate_config(self) -> None:
        _ = self.client  # builds the API client; raises ConfigurationError when credentials are missing

    # ---- connection ------------------------------------------------------------
    def test_connection(self) -> ConnectionCheck:
        try:
            dims, metrics = self.client.get_available_fields()
            yesterday = self._today() - timedelta(days=1)
            events = self.list_events(yesterday - timedelta(days=27), yesterday)
            missing_ecom = [e for e in ECOMMERCE_EVENTS if e not in events]
            return ConnectionCheck(
                source="ga4",
                ok=True,
                detail=f"Access to property {self.property_id} OK",
                extra={
                    "dimensions_available": len(dims),
                    "metrics_available": len(metrics),
                    "events_last_28d": len(events),
                    "missing_ecommerce_events": missing_ecom,
                },
            )
        except Exception as exc:  # noqa: BLE001
            return ConnectionCheck(source="ga4", ok=False, detail=f"{type(exc).__name__}: {exc}")

    def list_events(self, start: date, end: date) -> dict[str, int]:
        result = self.client.run_report(["eventName"], ["eventCount"], start, end, limit=10_000)
        return {d[0]: int(m[0]) for d, m in result.rows}

    # ---- planning ---------------------------------------------------------------
    def plan_reports(self, names: list[str]) -> dict[str, ReportPlan]:
        """Validate every report against the property's metadata and compatibility rules."""
        available_dims, available_metrics = self.client.get_available_fields()
        plans = {}
        for name in names:
            spec = REPORTS[name]
            missing_dims = [d for d in spec.dimensions if d not in available_dims]
            if missing_dims:
                raise SchemaCompatibilityError(f"GA4 report '{name}': dimensions not available: {missing_dims}")
            dropped: dict[str, str] = {}
            metrics = []
            for m in spec.metrics:
                if m not in available_metrics:
                    dropped[m] = "not available in property"
                else:
                    metrics.append(m)
            bad_dims, bad_metrics = self.client.check_compatibility(list(spec.dimensions), metrics)
            if bad_dims:
                raise SchemaCompatibilityError(f"GA4 report '{name}': incompatible dimensions {sorted(bad_dims)}")
            for m in bad_metrics:
                dropped[m] = "incompatible with report dimensions"
            metrics = [m for m in metrics if m not in bad_metrics]
            missing_required = [m for m in spec.required_metrics if m in dropped]
            if missing_required:
                raise SchemaCompatibilityError(
                    f"GA4 report '{name}': required metrics unusable: "
                    + ", ".join(f"{m} ({dropped[m]})" for m in missing_required)
                )
            if dropped:
                self.log.warning("optional GA4 metrics dropped", extra={"report": name, "dropped": dropped})
            plans[name] = ReportPlan(spec=spec, metrics=tuple(metrics), dropped_metrics=dropped)
        return plans

    # ---- lifecycle ------------------------------------------------------------------
    def _today(self) -> date:
        return datetime.now(ZoneInfo(self.settings.ga4_default_timezone)).date()

    def prepare(self, ctx: RunContext) -> RunContext:
        # entity = one report name -> that report alone (one log_type per report: ga4_traffic, ga4_events...)
        names = ctx.options.get("reports") or ([ctx.entity] if ctx.entity in REPORTS else list(REPORTS))
        unknown = [n for n in names if n not in REPORTS]
        if unknown:
            raise ConfigurationError(f"Unknown GA4 report(s) {unknown}; choose from {list(REPORTS)}")
        ctx.options["reports"] = names
        ctx.entity = ",".join(names)
        if ctx.start_date is None or ctx.end_date is None:
            if ctx.mode == "full_refresh":
                raise ConfigurationError("GA4 full refresh requires --start-date and --end-date")
            # GA4 data for recent days keeps changing: always reprocess a lookback window.
            end = self._today() - timedelta(days=1)
            ctx.end_date = ctx.end_date or end
            ctx.start_date = ctx.start_date or (ctx.end_date - timedelta(days=self.settings.ga4_lookback_days - 1))
        if ctx.end_date >= self._today():
            self.log.warning(
                "end_date includes today; GA4 data for today is incomplete", extra={"end": str(ctx.end_date)}
            )
        self._plans = self.plan_reports(names)
        return ctx

    def extract(self, ctx: RunContext) -> Iterator[Batch]:
        page = self.settings.ga4_page_size
        for name, plan in self._plans.items():
            for day in date_range(ctx.start_date, ctx.end_date):
                records, offset, meta = [], 0, {}
                while True:
                    result = self.client.run_report(
                        list(plan.spec.dimensions),
                        list(plan.metrics),
                        day,
                        day,
                        event_filter=list(plan.spec.event_filter) if plan.spec.event_filter else None,
                        limit=page,
                        offset=offset,
                    )
                    meta = result.metadata
                    records.extend(T.rows_to_records(result))
                    offset += len(result.rows)
                    if not result.rows or offset >= result.row_count:
                        break
                yield Batch(
                    entity=name,
                    records=records,
                    partition=f"{name}:{day.isoformat()}",
                    meta={**meta, "report_date": day, "dropped_metrics": plan.dropped_metrics},
                )

    def transform(self, batch: Batch, ctx: RunContext) -> TransformedBatch:
        spec: ReportSpec = REPORTS[batch.entity]
        common = dict(property_id=self.property_id, tenant_id=ctx.tenant_id, batch_id=ctx.batch_id)
        metadata = {k: v for k, v in batch.meta.items() if k != "report_date"}
        raw = [T.to_raw_row(r, spec, metadata=metadata, **common) for r in batch.records]
        staging = [T.to_staging_row(r, spec, **common) for r in batch.records]
        for row in staging:
            if row["report_date"] != batch.meta["report_date"]:
                raise SchemaCompatibilityError(f"GA4 returned a row for {row['report_date']} in {batch.partition}")
        T.check_unique_keys(staging)
        return TransformedBatch(
            entity=batch.entity,
            raw_rows=raw,
            staging_rows=staging,
            partition=batch.partition,
            meta=batch.meta,
            checkpoint=batch.meta["report_date"].isoformat(),
        )

    def load(self, batch: TransformedBatch, ctx: RunContext) -> int:
        spec = REPORTS[batch.entity]
        repo = self.repository
        with repo.transaction() as conn:
            repo.insert(conn, spec.raw_table, batch.raw_rows)
            loaded = repo.replace_partition(
                conn,
                spec.staging_table,
                batch.staging_rows,
                {"source_property_id": self.property_id, "report_date": batch.meta["report_date"]},
            )
            self.tracker.set_checkpoint(
                "ga4", spec.name, ctx.tenant_id, batch.checkpoint, key="last_loaded_date", conn=conn
            )
        return loaded


# ---- CLI -----------------------------------------------------------------------------
def main(argv: list[str] | None = None) -> int:
    parser = build_parser("Extract GA4 reports into the warehouse")
    parser.add_argument("--reports", help=f"Comma-separated subset of {','.join(REPORTS)}")

    def contexts(args):
        # One run per report: each log_type (ga4_traffic, ga4_events, ga4_ecommerce) succeeds, fails
        # and is re-run on its own, with its own row in ops_pipeline_runs.
        names = [r.strip() for r in args.reports.split(",") if r.strip()] if args.reports else list(REPORTS)
        out = []
        for name in names:
            ctx = base_context(args, "ga4", name)
            ctx.options["reports"] = [name]
            out.append(ctx)
        return out

    return run_cli(parser, lambda _a: GA4Connector(), contexts, argv)


if __name__ == "__main__":
    sys.exit(main())
