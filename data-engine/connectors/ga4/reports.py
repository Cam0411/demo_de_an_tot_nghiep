"""GA4 report definitions.

Each report is a fixed, compatible set of dimensions and metrics mapped to a staging table.
Metrics listed as ``optional`` are dropped (and the drop recorded in source_metadata) when the
property does not expose them or when GA4 reports them incompatible with the dimensions.
Required metrics that are unavailable make the run fail instead of silently changing semantics.
"""

from __future__ import annotations

from dataclasses import dataclass, field

ECOMMERCE_EVENTS = ("view_item", "add_to_cart", "begin_checkout", "purchase")


@dataclass(frozen=True)
class ReportSpec:
    name: str
    dimensions: tuple[str, ...]
    required_metrics: tuple[str, ...]
    raw_table: str
    staging_table: str
    column_map: dict[str, str]  # GA4 api name -> staging column
    optional_metrics: tuple[str, ...] = ()
    event_filter: tuple[str, ...] | None = None

    @property
    def metrics(self) -> tuple[str, ...]:
        return self.required_metrics + self.optional_metrics


@dataclass
class ReportPlan:
    """A report after validation against the property's metadata."""

    spec: ReportSpec
    metrics: tuple[str, ...]
    dropped_metrics: dict[str, str] = field(default_factory=dict)  # name -> reason


TRAFFIC = ReportSpec(
    name="traffic",
    dimensions=("date", "sessionSource", "sessionMedium", "sessionCampaignName", "deviceCategory", "country"),
    required_metrics=("sessions", "totalUsers", "newUsers", "engagedSessions", "engagementRate"),
    raw_table="raw_ga4_traffic",
    staging_table="stg_ga4_traffic",
    column_map={
        "sessionSource": "session_source",
        "sessionMedium": "session_medium",
        "sessionCampaignName": "session_campaign_name",
        "deviceCategory": "device_category",
        "country": "country",
        "sessions": "sessions",
        "totalUsers": "total_users",
        "newUsers": "new_users",
        "engagedSessions": "engaged_sessions",
        "engagementRate": "engagement_rate",
    },
)

EVENTS = ReportSpec(
    name="events",
    dimensions=("date", "eventName", "deviceCategory", "sessionSource", "sessionMedium"),
    required_metrics=("eventCount", "totalUsers"),
    raw_table="raw_ga4_events",
    staging_table="stg_ga4_events",
    column_map={
        "eventName": "event_name",
        "deviceCategory": "device_category",
        "sessionSource": "session_source",
        "sessionMedium": "session_medium",
        "eventCount": "event_count",
        "totalUsers": "total_users",
    },
)

ECOMMERCE = ReportSpec(
    name="ecommerce",
    dimensions=("date", "eventName", "sessionSource", "sessionMedium"),
    required_metrics=("eventCount",),
    optional_metrics=("ecommercePurchases", "purchaseRevenue"),
    raw_table="raw_ga4_ecommerce",
    staging_table="stg_ga4_ecommerce",
    event_filter=ECOMMERCE_EVENTS,
    column_map={
        "eventName": "event_name",
        "sessionSource": "session_source",
        "sessionMedium": "session_medium",
        "eventCount": "event_count",
        "ecommercePurchases": "ecommerce_purchases",
        "purchaseRevenue": "purchase_revenue",
    },
)

REPORTS: dict[str, ReportSpec] = {r.name: r for r in (TRAFFIC, EVENTS, ECOMMERCE)}
