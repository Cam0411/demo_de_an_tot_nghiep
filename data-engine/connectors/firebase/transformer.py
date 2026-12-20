"""Firestore document serialization, PII hashing and typed mapping. Pure functions."""

from __future__ import annotations

import base64
import hashlib
import hmac
from dataclasses import dataclass, field
from datetime import UTC, date, datetime
from decimal import Decimal, InvalidOperation
from pathlib import Path
from typing import Any

import yaml

from connectors.base.exceptions import ConfigurationError, ExtractionError

TIMESTAMP_TYPES = {"timestamp", "iso_string", "epoch_ms", "epoch_s"}
SYNC_MODES = {"full", "incremental"}

# Column-name conventions used to type values coming from Firestore (see typed_value).
DECIMAL_COLUMNS = {"amount", "price", "subtotal", "total_amount", "discount_amount", "combo_discount", "gift_wrap_fee"}
INT_COLUMNS = {"quantity", "stock", "line_no"}


@dataclass
class ChildConfig:
    """Explode an array field into its own table, one row per element (e.g. order items)."""

    table: str
    array: str
    parent_key: str
    columns: dict[str, str] = field(default_factory=dict)


@dataclass
class EntityConfig:
    name: str
    collection: str
    sync: str = "incremental"  # full = read the whole collection every run (no reliable update timestamp)
    timestamp_field: str | None = None
    timestamp_type: str = "timestamp"
    created_field: str | None = None
    created_type: str | None = None  # representation of created_field; None = detect from a sample doc
    pii_fields: list[str] = field(default_factory=list)
    staging_table: str | None = None
    staging_key: str | None = None
    staging_columns: dict[str, str] = field(default_factory=dict)
    children: list[ChildConfig] = field(default_factory=list)


def load_entities(path: str | Path) -> dict[str, EntityConfig]:
    p = Path(path)
    if not p.exists():
        raise ConfigurationError(f"Firebase entities file not found: {p}")
    doc = yaml.safe_load(p.read_text(encoding="utf-8")) or {}
    out = {}
    for name, cfg in (doc.get("entities") or {}).items():
        staging = cfg.get("staging") or {}
        ts_type = cfg.get("timestamp_type", "timestamp")
        if ts_type not in TIMESTAMP_TYPES:
            raise ConfigurationError(f"Entity {name}: timestamp_type must be one of {sorted(TIMESTAMP_TYPES)}")
        sync = cfg.get("sync") or ("incremental" if cfg.get("timestamp_field") else "full")
        if sync not in SYNC_MODES:
            raise ConfigurationError(f"Entity {name}: sync must be one of {sorted(SYNC_MODES)}")
        if sync == "incremental" and not cfg.get("timestamp_field"):
            raise ConfigurationError(f"Entity {name}: sync=incremental needs a timestamp_field")
        children = [
            ChildConfig(
                table=c["table"],
                array=c["array"],
                parent_key=c.get("parent_key", staging.get("key", "document_id")),
                columns=dict(c.get("columns") or {}),
            )
            for c in (cfg.get("children") or [])
        ]
        out[name] = EntityConfig(
            name=name,
            collection=cfg.get("collection", name),
            sync=sync,
            timestamp_field=cfg.get("timestamp_field"),
            timestamp_type=ts_type,
            created_field=cfg.get("created_field"),
            created_type=cfg.get("created_type"),
            pii_fields=list(cfg.get("pii_fields") or []),
            staging_table=staging.get("table"),
            staging_key=staging.get("key"),
            staging_columns=dict(staging.get("columns") or {}),
            children=children,
        )
    return out


# ---- serialization ------------------------------------------------------------------
def to_jsonable(value: Any) -> Any:
    """Convert Firestore types (Timestamp, GeoPoint, DocumentReference, bytes) to JSON values."""
    if value is None or isinstance(value, (str, bool, int, float)):
        return value
    if isinstance(value, datetime):
        if value.tzinfo is None:
            value = value.replace(tzinfo=UTC)
        return value.isoformat()
    if isinstance(value, date):
        return value.isoformat()
    if isinstance(value, Decimal):
        return str(value)
    if isinstance(value, (bytes, bytearray)):
        return {"__bytes__": base64.b64encode(value).decode()}
    if isinstance(value, dict):
        return {str(k): to_jsonable(v) for k, v in value.items()}
    if isinstance(value, (list, tuple, set)):
        return [to_jsonable(v) for v in value]
    if hasattr(value, "latitude") and hasattr(value, "longitude"):  # GeoPoint
        return {"__geopoint__": {"lat": value.latitude, "lng": value.longitude}}
    if hasattr(value, "path") and hasattr(value, "id"):  # DocumentReference
        return {"__ref__": value.path}
    return str(value)


def get_path(data: dict, dotted: str) -> Any:
    cur: Any = data
    for part in dotted.split("."):
        if not isinstance(cur, dict) or part not in cur:
            return None
        cur = cur[part]
    return cur


def hash_pii(value: Any, salt: str) -> str | None:
    if value in (None, ""):
        return None
    normalized = str(value).strip().lower()
    return "h:" + hmac.new(salt.encode(), normalized.encode(), hashlib.sha256).hexdigest()


def mask_pii(data: dict, pii_fields: list[str], salt: str | None) -> dict:
    """Return a copy with every configured PII path replaced by its keyed hash."""
    if not pii_fields:
        return data
    if not salt:
        raise ConfigurationError("PII_HASH_SALT must be set when pii_fields are configured")
    out = _deepcopy(data)
    for dotted in pii_fields:
        parts = dotted.split(".")
        cur = out
        for part in parts[:-1]:
            cur = cur.get(part) if isinstance(cur, dict) else None
            if cur is None:
                break
        if isinstance(cur, dict) and parts[-1] in cur:
            cur[parts[-1]] = hash_pii(cur[parts[-1]], salt)
    return out


def _deepcopy(v):
    if isinstance(v, dict):
        return {k: _deepcopy(x) for k, x in v.items()}
    if isinstance(v, list):
        return [_deepcopy(x) for x in v]
    return v


# ---- typed values ---------------------------------------------------------------------
def parse_timestamp(value: Any, ts_type: str = "timestamp") -> datetime | None:
    if value in (None, ""):
        return None
    try:
        if isinstance(value, datetime):
            return value if value.tzinfo else value.replace(tzinfo=UTC)
        if ts_type == "epoch_ms" or (isinstance(value, (int, float)) and value > 10_000_000_000):
            return datetime.fromtimestamp(float(value) / 1000, tz=UTC)
        if ts_type == "epoch_s" or isinstance(value, (int, float)):
            return datetime.fromtimestamp(float(value), tz=UTC)
        parsed = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
        return parsed if parsed.tzinfo else parsed.replace(tzinfo=UTC)
    except (ValueError, OSError, OverflowError) as exc:
        raise ExtractionError(f"Cannot parse timestamp {value!r} as {ts_type}") from exc


def detect_timestamp_type(value: Any) -> str:
    """Guess how a Firestore field stores time: ISO string, epoch number or native Timestamp."""
    if isinstance(value, str):
        return "iso_string"
    if isinstance(value, bool):
        return "timestamp"
    if isinstance(value, (int, float)):
        return "epoch_ms" if value > 10_000_000_000 else "epoch_s"
    return "timestamp"


def to_firestore_bound(dt: datetime, ts_type: str) -> Any:
    """Convert a datetime boundary to the representation stored in Firestore."""
    if ts_type == "epoch_ms":
        return int(dt.timestamp() * 1000)
    if ts_type == "epoch_s":
        return int(dt.timestamp())
    if ts_type == "iso_string":
        return dt.astimezone(UTC).isoformat().replace("+00:00", "Z")
    return dt


def parse_amount(value: Any) -> Decimal | None:
    if value in (None, ""):
        return None
    try:
        return Decimal(str(value).replace(",", ""))
    except InvalidOperation as exc:
        raise ExtractionError(f"Cannot parse amount {value!r}") from exc


def parse_bool(value: Any) -> bool | None:
    if value in (None, ""):
        return None
    if isinstance(value, bool):
        return value
    return str(value).strip().lower() in {"1", "true", "yes", "y"}


def parse_int(value: Any) -> int | None:
    if value in (None, ""):
        return None
    try:
        return int(Decimal(str(value).replace(",", "")))
    except InvalidOperation as exc:
        raise ExtractionError(f"Cannot parse integer {value!r}") from exc


def typed_value(column: str, value: Any, ts_type: str) -> Any:
    """Type a Firestore value from the target column name:
    *_at -> timestamp | amounts/prices -> Decimal | quantity/stock -> int | is_*/hide_* -> bool | else text.
    """
    if column.endswith("_at"):
        return parse_timestamp(value, ts_type)
    if column in DECIMAL_COLUMNS or column.endswith("_amount"):
        return parse_amount(value)
    if column in INT_COLUMNS or column.endswith("_count"):
        return parse_int(value)
    if column.startswith(("is_", "hide_")):
        return parse_bool(value)
    if value is None:
        return None
    if isinstance(value, (dict, list)):
        import json

        return json.dumps(value, ensure_ascii=False)
    return str(value) if not isinstance(value, str) else value


def resolve(path: str, doc_id: str, data: dict) -> Any:
    """'__id__' = document id, '=TEXT' = constant, otherwise a dotted path in the document."""
    if path == "__id__":
        return doc_id
    if path.startswith("="):
        return path[1:]
    return get_path(data, path)


def map_staging_row(doc_id: str, data: dict, entity: EntityConfig) -> dict:
    row = {}
    for column, path in entity.staging_columns.items():
        row[column] = typed_value(column, resolve(path, doc_id, data), entity.timestamp_type)
    if entity.staging_key and not row.get(entity.staging_key):
        raise ExtractionError(f"Document {doc_id} in {entity.collection} has no value for key {entity.staging_key}")
    return row


def map_child_rows(doc_id: str, data: dict, child: ChildConfig, ts_type: str = "timestamp") -> list[dict]:
    items = get_path(data, child.array) or []
    if not isinstance(items, list):
        raise ExtractionError(f"Document {doc_id}: field {child.array} is not an array")
    rows = []
    for i, item in enumerate(items):
        element = item if isinstance(item, dict) else {"value": item}
        row = {child.parent_key: doc_id, "line_no": i}
        for column, path in child.columns.items():
            row[column] = typed_value(column, resolve(path, doc_id, element), ts_type)
        rows.append(row)
    return rows
