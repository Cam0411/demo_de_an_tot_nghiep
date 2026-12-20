"""Pure functions turning GA4 report rows into raw and staging rows."""

from __future__ import annotations

import hashlib
from datetime import date, datetime
from decimal import Decimal, InvalidOperation
from typing import Any

from connectors.base.exceptions import ExtractionError
from connectors.ga4.reports import ReportSpec

INTEGER_TYPES = {"TYPE_INTEGER"}


def parse_ga4_date(value: str) -> date:
    try:
        return datetime.strptime(value, "%Y%m%d").date()
    except ValueError as exc:
        raise ExtractionError(f"Unexpected GA4 date value '{value}'") from exc


def parse_metric(value: str, metric_type: str) -> int | Decimal | None:
    if value in (None, ""):
        return None
    try:
        if metric_type in INTEGER_TYPES:
            return int(Decimal(value))
        return Decimal(value)
    except (InvalidOperation, ValueError) as exc:
        raise ExtractionError(f"Cannot parse metric value '{value}' as {metric_type}") from exc


def dimension_key(dimensions: dict[str, str], ordered_names: tuple[str, ...]) -> str:
    joined = "\x1f".join(dimensions.get(n, "") for n in ordered_names if n != "date")
    return hashlib.md5(joined.encode("utf-8")).hexdigest()


def rows_to_records(result) -> list[dict[str, Any]]:
    """Convert a ReportResult to records keeping the original string values."""
    metric_types = {name: mtype for name, mtype in result.metric_headers}
    records = []
    for dim_values, metric_values in result.rows:
        records.append(
            {
                "dimensions": dict(zip(result.dimension_headers, dim_values, strict=True)),
                "metrics": dict(zip([m for m, _ in result.metric_headers], metric_values, strict=True)),
                "metric_types": metric_types,
            }
        )
    return records


def to_raw_row(
    record: dict, spec: ReportSpec, *, property_id: str, tenant_id: str, batch_id: str, metadata: dict
) -> dict:
    return {
        "batch_id": batch_id,
        "tenant_id": tenant_id,
        "source_property_id": property_id,
        "report_date": parse_ga4_date(record["dimensions"]["date"]),
        "dimensions": record["dimensions"],
        "metrics": record["metrics"],  # original strings: source values preserved
        "source_metadata": {**metadata, "report": spec.name, "metric_types": record["metric_types"]},
    }


def to_staging_row(record: dict, spec: ReportSpec, *, property_id: str, tenant_id: str, batch_id: str) -> dict:
    dims = record["dimensions"]
    row: dict[str, Any] = {
        "tenant_id": tenant_id,
        "source_property_id": property_id,
        "report_date": parse_ga4_date(dims["date"]),
        "dimension_key": dimension_key(dims, spec.dimensions),
        "batch_id": batch_id,
    }
    for api_name, column in spec.column_map.items():
        if api_name in dims:
            row[column] = dims[api_name]
        elif api_name in record["metrics"]:
            row[column] = parse_metric(record["metrics"][api_name], record["metric_types"][api_name])
        else:
            row[column] = None  # optional metric dropped for this property
    return row


def check_unique_keys(rows: list[dict]) -> None:
    seen = set()
    for r in rows:
        key = (r["report_date"], r["dimension_key"])
        if key in seen:
            raise ExtractionError(f"Duplicate GA4 dimension combination on {r['report_date']}: {r['dimension_key']}")
        seen.add(key)
