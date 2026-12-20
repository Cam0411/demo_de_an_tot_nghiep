"""In-memory fakes for source APIs, shared by unit and integration tests."""

from __future__ import annotations

from datetime import UTC, date, datetime

from connectors.firebase.client import FirestoreDoc
from connectors.ga4.client import ReportResult

GA4_DIMS = {
    "date",
    "sessionSource",
    "sessionMedium",
    "sessionCampaignName",
    "deviceCategory",
    "country",
    "eventName",
}
GA4_METRICS = {
    "sessions",
    "totalUsers",
    "newUsers",
    "engagedSessions",
    "engagementRate",
    "eventCount",
    "ecommercePurchases",
    "purchaseRevenue",
}
METRIC_TYPES = {
    "sessions": "TYPE_INTEGER",
    "totalUsers": "TYPE_INTEGER",
    "newUsers": "TYPE_INTEGER",
    "engagedSessions": "TYPE_INTEGER",
    "engagementRate": "TYPE_FLOAT",
    "eventCount": "TYPE_INTEGER",
    "ecommercePurchases": "TYPE_INTEGER",
    "purchaseRevenue": "TYPE_CURRENCY",
}


class FakeGA4Client:
    def __init__(self, available_metrics=None, incompatible=None, rows_per_day=2, sessions=100):
        self.available_metrics = set(available_metrics or GA4_METRICS)
        self.incompatible = set(incompatible or [])
        self.rows_per_day = rows_per_day
        self.sessions = sessions
        self.calls = []

    def get_available_fields(self):
        return set(GA4_DIMS), set(self.available_metrics)

    def check_compatibility(self, dimensions, metrics):
        return set(), {m for m in metrics if m in self.incompatible}

    def _row(self, dim, metric, day: date, i: int, event: str | None):
        values = {
            "date": day.strftime("%Y%m%d"),
            "sessionSource": ["google", "facebook"][i % 2],
            "sessionMedium": ["organic", "cpc"][i % 2],
            "sessionCampaignName": "(not set)",
            "deviceCategory": "mobile",
            "country": "Vietnam",
            "eventName": event or "page_view",
        }
        mvals = {
            "sessions": str(self.sessions),
            "totalUsers": "80",
            "newUsers": "30",
            "engagedSessions": "60",
            "engagementRate": "0.6",
            "eventCount": "5",
            "ecommercePurchases": "2",
            "purchaseRevenue": "500000.5",
        }
        return [values[d] for d in dim], [mvals[m] for m in metric]

    def run_report(self, dimensions, metrics, start, end, event_filter=None, limit=100_000, offset=0):
        self.calls.append((tuple(dimensions), tuple(metrics), start, end, offset))
        if dimensions == ["eventName"]:
            return ReportResult(
                ["eventName"], [("eventCount", "TYPE_INTEGER")], [(["page_view"], ["10"]), (["purchase"], ["2"])], 2
            )
        events = list(event_filter) if event_filter else [None]
        all_rows = []
        for ev in events:
            for i in range(self.rows_per_day):
                all_rows.append(self._row(dimensions, metrics, start, i, ev))
        page = all_rows[offset : offset + limit]
        return ReportResult(
            dimension_headers=list(dimensions),
            metric_headers=[(m, METRIC_TYPES[m]) for m in metrics],
            rows=page,
            row_count=len(all_rows),
            metadata={"currency_code": "VND", "time_zone": "Asia/Ho_Chi_Minh"},
        )


class FakeFirestoreClient:
    project_id = "demo-project"
    database = "ai-studio-test"

    def __init__(self, collections: dict[str, list[dict]]):
        self.collections = collections  # name -> list of {"id":..., "data":...}

    def list_collections(self, limit=50):
        return list(self.collections)

    def count(self, collection):
        return len(self.collections.get(collection) or [])

    def sample(self, collection):
        docs = self.collections.get(collection) or []
        return self._doc(collection, docs[0]) if docs else None

    def _doc(self, collection, d):
        return FirestoreDoc(
            id=d["id"],
            path=f"{collection}/{d['id']}",
            data=d["data"],
            update_time=datetime(2026, 11, 20, tzinfo=UTC),
            create_time=None,
        )

    def iter_documents(self, collection, timestamp_field, lower=None, upper=None, batch_size=500):
        docs = self.collections.get(collection, [])
        if timestamp_field:
            docs = [
                d
                for d in docs
                if (lower is None or d["data"][timestamp_field] >= lower)
                and (upper is None or d["data"][timestamp_field] < upper)
            ]
            docs = sorted(docs, key=lambda d: (d["data"][timestamp_field], d["id"]))
        else:
            docs = sorted(docs, key=lambda d: d["id"])
        for i in range(0, len(docs), batch_size):
            yield [self._doc(collection, d) for d in docs[i : i + batch_size]]


def order_doc(
    order_id: str,
    code: str,
    total,
    created: datetime,
    updated: datetime | None = None,
    status="paid",
    items: list | None = None,
):
    """An order shaped like the real shop's Firestore documents (see config/firebase_entities.yaml)."""
    return {
        "id": order_id,
        "data": {
            "orderCode": code,
            "userId": "u1",
            "status": status,
            "paymentStatus": "paid" if status == "paid" else "unpaid",
            "paymentMethod": "bank_transfer",
            "totalAmount": total,
            "subtotal": total,
            "discountAmount": 0,
            "comboDiscount": 0,
            "giftWrapFee": 0,
            "couponCode": "",
            "shippingCarrier": "ghn",
            "currency": "VND",
            "createdAt": created,
            "updatedAt": updated or created,
            "customerEmail": "Buyer@Example.com",
            "customerPhone": "0901234567",
            "customerName": "Nguyen Van A",
            "items": items
            if items is not None
            else [{"productId": "P1", "name": "SP", "price": total, "quantity": 1, "image": ""}],
        },
    }
