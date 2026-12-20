from datetime import UTC, date, datetime, timedelta
from decimal import Decimal

import pytest

from config.settings import get_settings
from connectors.base.base_connector import RunContext
from connectors.base.exceptions import ConfigurationError, ExtractionError
from connectors.firebase import transformer as T
from connectors.firebase.connector import FirebaseConnector
from tests.fakes import FakeFirestoreClient, order_doc

UTC = UTC


class MemTracker:
    def __init__(self, watermark=None):
        self.watermark = watermark

    def get_checkpoint(self, *a, **k):
        return self.watermark


def connector(docs, tracker=None):
    entities = T.load_entities(get_settings().firebase_entities_file)
    return FirebaseConnector(
        client=FakeFirestoreClient({"orders": docs}), tracker=tracker or MemTracker(), entities=entities
    )


def test_entities_file_loads_orders_mapping():
    e = T.load_entities(get_settings().firebase_entities_file)["orders"]
    assert e.staging_table == "stg_firebase_orders" and e.staging_columns["order_id"] == "__id__"


def test_to_jsonable_converts_firestore_types():
    class Geo:
        latitude, longitude = 10.7, 106.6

    class Ref:
        path, id = "users/u1", "u1"

    out = T.to_jsonable({"t": datetime(2026, 1, 1), "g": Geo(), "r": Ref(), "b": b"\x00", "n": [Decimal("1.5")]})
    assert out["t"] == "2026-01-01T00:00:00+00:00"
    assert out["g"] == {"__geopoint__": {"lat": 10.7, "lng": 106.6}}
    assert out["r"] == {"__ref__": "users/u1"} and out["b"] == {"__bytes__": "AA=="} and out["n"] == ["1.5"]


def test_mask_pii_hashes_nested_fields_deterministically_case_insensitive():
    data = {"customer": {"email": "A@B.com", "name": "x"}}
    m1 = T.mask_pii(data, ["customer.email", "missing.path"], "salt")
    m2 = T.mask_pii({"customer": {"email": "a@b.com "}}, ["customer.email"], "salt")
    assert m1["customer"]["email"].startswith("h:") and m1["customer"]["email"] == m2["customer"]["email"]
    assert data["customer"]["email"] == "A@B.com"  # original untouched
    with pytest.raises(ConfigurationError):
        T.mask_pii(data, ["customer.email"], None)


@pytest.mark.parametrize(
    "value,kind,expected",
    [
        ("2026-11-01T10:00:00Z", "iso_string", datetime(2026, 11, 1, 10, tzinfo=UTC)),
        (1793527200000, "epoch_ms", datetime.fromtimestamp(1793527200, tz=UTC)),
        (1793527200, "epoch_s", datetime.fromtimestamp(1793527200, tz=UTC)),
        (datetime(2026, 11, 1), "timestamp", datetime(2026, 11, 1, tzinfo=UTC)),
    ],
)
def test_parse_timestamp(value, kind, expected):
    assert T.parse_timestamp(value, kind) == expected


def test_parse_timestamp_garbage():
    with pytest.raises(ExtractionError):
        T.parse_timestamp("not a date", "iso_string")


def test_map_staging_row_requires_key():
    e = T.load_entities(get_settings().firebase_entities_file)["orders"]
    row = T.map_staging_row(
        "o1", {"orderCode": "DH1", "totalAmount": "250,000", "createdAt": "2026-11-01T00:00:00+07:00"}, e
    )
    assert row["order_id"] == "o1" and row["total_amount"] == Decimal("250000")
    assert row["created_at"] == datetime(2026, 10, 31, 17, tzinfo=UTC)
    e.staging_columns["order_id"] = "missingField"
    with pytest.raises(ExtractionError):
        T.map_staging_row("o1", {}, e)


INCREMENTAL = T.EntityConfig(name="reviews", collection="reviews", sync="incremental", timestamp_field="updatedAt")


def incremental_connector(docs, tracker=None):
    return FirebaseConnector(
        client=FakeFirestoreClient({"reviews": docs}),
        tracker=tracker or MemTracker(),
        entities={"reviews": INCREMENTAL},
    )


def test_real_schema_entities_are_full_sync():
    entities = T.load_entities(get_settings().firebase_entities_file)
    assert set(entities) == {
        "orders",
        "products",
        "transactions",
        "customers",
        "users",
        "coupons",
        "promotions",
        "promotion_products",
        "catalogs",
    }
    assert all(e.sync == "full" for e in entities.values())
    assert entities["orders"].children[0].table == "stg_firebase_order_items"
    assert "customerEmail" in entities["orders"].pii_fields and "email" in entities["customers"].pii_fields


def test_full_sync_without_dates_reads_everything():
    ctx = connector([]).prepare(RunContext(source="firebase", entity="orders"))
    assert ctx.mode == "full_refresh" and ctx.options["lower"] is None and ctx.options["advance_checkpoint"]


def test_full_sync_with_date_window_filters_on_created_field_and_never_marks_deletes():
    docs = [
        order_doc("o1", "DTV-1", 100, datetime(2026, 10, 31, 12, tzinfo=UTC)),
        order_doc("o2", "DTV-2", 200, datetime(2026, 11, 1, 3, tzinfo=UTC)),
        order_doc("o3", "DTV-3", 300, datetime(2026, 11, 3, 1, tzinfo=UTC)),
    ]
    c = connector(docs)
    ctx = c.prepare(
        RunContext(source="firebase", entity="orders", start_date=date(2026, 11, 1), end_date=date(2026, 11, 2))
    )
    assert ctx.mode == "backfill" and ctx.options["filter_field"] == "createdAt"
    assert ctx.options["advance_checkpoint"] is False
    assert ctx.options["lower"].isoformat() == "2026-11-01T00:00:00+07:00"
    ids = [d["id"] for b in c.extract(ctx) for d in b.records]
    assert ids == ["o2"]

    class Result:
        details: dict = {}

    c.finalize(ctx, Result())  # partial read: returns before touching the repository
    assert Result.details == {}


def test_detect_timestamp_type():
    assert T.detect_timestamp_type("2026-11-01T00:00:00Z") == "iso_string"
    assert T.detect_timestamp_type(1_762_000_000_000) == "epoch_ms"
    assert T.detect_timestamp_type(1_762_000_000) == "epoch_s"
    assert T.detect_timestamp_type(datetime(2026, 1, 1, tzinfo=UTC)) == "timestamp"


def test_incremental_window_from_watermark_minus_overlap():
    wm = datetime(2026, 11, 20, 10, 0, tzinfo=UTC)
    c = incremental_connector([], MemTracker(wm.isoformat()))
    ctx = c.prepare(RunContext(source="firebase", entity="reviews", tenant_id="t"))
    assert ctx.options["lower"] == wm - timedelta(minutes=30)


def test_backfill_window_uses_business_timezone_days():
    c = incremental_connector([])
    ctx = c.prepare(
        RunContext(source="firebase", entity="reviews", start_date=date(2026, 11, 1), end_date=date(2026, 11, 1))
    )
    assert ctx.options["lower"].isoformat() == "2026-11-01T00:00:00+07:00"
    assert ctx.options["upper"].isoformat() == "2026-11-02T00:00:00+07:00"


def test_adhoc_collection_without_timestamp_is_full_scan():
    ctx = connector([]).prepare(RunContext(source="firebase", entity="reviews"))
    assert ctx.mode == "full_refresh"


def test_transform_orders_masks_pii_types_values_and_explodes_items():
    t0 = datetime(2026, 11, 20, 1, tzinfo=UTC)
    items = [
        {"productId": "P1", "name": "Quạt", "price": 74250, "quantity": 2, "image": "u1"},
        {"productId": "P2", "name": "Dây treo", "price": "101,500", "quantity": "1", "image": "u2"},
    ]
    docs = [order_doc("o1", "DTV-000001", 100000, t0, items=items), order_doc("o2", "DTV-000002", 200000, t0)]
    c = connector(docs)
    ctx = c.prepare(RunContext(source="firebase", entity="orders", tenant_id="t"))
    tb = c.transform(next(c.extract(ctx)), ctx)
    assert len(tb.raw_rows) == 2
    assert tb.raw_rows[0]["data"]["customerEmail"].startswith("h:")
    assert tb.raw_rows[0]["data"]["customerPhone"].startswith("h:")
    o1 = tb.meta["typed_rows"][0]
    assert o1["order_code"] == "DTV-000001" and o1["currency"] == "VND" and o1["total_amount"] == Decimal("100000")
    assert o1["customer_id"] == tb.raw_rows[0]["data"]["customerEmail"]
    lines = tb.meta["child_rows"]["stg_firebase_order_items"]
    assert [(r["order_id"], r["line_no"], r["product_id"], r["quantity"], r["price"]) for r in lines[:2]] == [
        ("o1", 0, "P1", 2, Decimal("74250")),
        ("o1", 1, "P2", 1, Decimal("101500")),
    ]


def test_typed_value_conventions():
    assert T.typed_value("is_popular", "true", "timestamp") is True
    assert T.typed_value("hide_price", False, "timestamp") is False
    assert T.typed_value("stock", "12", "timestamp") == 12
    assert T.typed_value("price", 51000, "timestamp") == Decimal("51000")
    assert T.typed_value("processed_at", "2026-11-15T06:39:21.370Z", "timestamp") == datetime(
        2026, 11, 15, 6, 39, 21, 370000, tzinfo=UTC
    )
    assert T.resolve("=VND", "id", {}) == "VND" and T.resolve("__id__", "abc", {}) == "abc"


def test_test_connection_reports_counts_and_missing_fields():
    t0 = datetime(2026, 11, 20, 1, tzinfo=UTC)
    c = connector([order_doc("o1", "DTV-1", 1, t0)])
    check = c.test_connection()
    assert check.extra["entities"]["orders"]["documents"] == 1
    assert check.extra["entities"]["orders"]["fields_missing_in_sample"] == []
    assert "ai-studio-test" in check.detail


def test_customers_typed_row_shares_hashed_key_with_orders():
    entities = T.load_entities(get_settings().firebase_entities_file)
    salt = "s"
    cust = T.mask_pii({"email": "A@x.vn", "phone": "090", "full_name": "An", "created_at": "2026-09-01T00:00:00Z"},
                      entities["customers"].pii_fields, salt)
    order = T.mask_pii({"customerEmail": "a@x.vn"}, entities["orders"].pii_fields, salt)
    row = T.map_staging_row("doc1", cust, entities["customers"])
    assert row["customer_id"] == order["customerEmail"] and row["customer_id"].startswith("h:")
    assert row["document_id"] == "doc1" and "full_name" not in row
