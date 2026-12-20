"""Thin wrapper around the official Google Analytics Data API (v1beta).

It converts protobuf responses to plain Python structures so the rest of the
connector (and the tests) never touch protobuf types.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import date
from typing import Any

from tenacity import retry, retry_if_exception_type, stop_after_attempt, wait_exponential

from connectors.base.exceptions import (
    ConfigurationError,
    ConnectorAuthError,
    SchemaCompatibilityError,
    SourceUnavailableError,
)
from monitoring.logger import get_logger

SCOPES = ["https://www.googleapis.com/auth/analytics.readonly"]
log = get_logger("connectors.ga4.client")


@dataclass
class ReportResult:
    dimension_headers: list[str]
    metric_headers: list[tuple[str, str]]  # (name, GA4 metric type)
    rows: list[tuple[list[str], list[str]]]
    row_count: int
    metadata: dict[str, Any] = field(default_factory=dict)


class _Transient(Exception):
    pass
def incompatible_requested(resp, dimensions, metrics, incompatible_value) -> tuple[set[str], set[str]]:
    wanted_d, wanted_m = set(dimensions), set(metrics)
    bad_d = {
        c.dimension_metadata.api_name
        for c in resp.dimension_compatibilities
        if c.compatibility == incompatible_value and c.dimension_metadata.api_name in wanted_d
    }
    bad_m = {
        c.metric_metadata.api_name
        for c in resp.metric_compatibilities
        if c.compatibility == incompatible_value and c.metric_metadata.api_name in wanted_m
    }
    return bad_d, bad_m

def explain_auth_error(message: str, prop: str, sa_email: str | None) -> str:
    """Turn Google's permission errors into the concrete fix."""
    lower = message.lower()
    if "has not been used" in lower or "service_disabled" in lower or "is disabled" in lower:
        return (
            "The Google Analytics Data API is not enabled in the service account's Google Cloud project. "
            "Enable it: https://console.cloud.google.com/apis/library/analyticsdata.googleapis.com "
            f"(wait 1-2 minutes, then retry). ({message})"
        )
    if any(k in lower for k in ("invalid_grant", "invalid jwt", "account not found", "unauthenticated")):
        return (
            "Google rejected the service-account key (deleted/disabled key, or wrong clock on this machine). "
            f"Create a new JSON key and check the system time. ({message})"
        )
    return (
        f"GA4 denied access to {prop}. In GA4: Admin > Property access management > add "
        f"{sa_email or 'the service account email'} with role Viewer. Check the property id is the "
        f"numeric Property ID, not the G-XXXX measurement id. ({message})"
    )


class GA4Client:
    def __init__(self, property_id: str, credentials_path: str | None, timeout: int = 60):
        if not property_id:
            raise ConfigurationError("Missing required configuration: GA4_PROPERTY_ID")
        from google.analytics.data_v1beta import BetaAnalyticsDataClient

        self.property_id = str(property_id).removeprefix("properties/")
        self.property = f"properties/{self.property_id}"
        self.timeout = timeout
        if credentials_path:
            from google.oauth2 import service_account

            creds = service_account.Credentials.from_service_account_file(credentials_path, scopes=SCOPES)
            self._client = BetaAnalyticsDataClient(credentials=creds)
            self.service_account_email = creds.service_account_email
        else:  # Application Default Credentials (workload identity, gcloud auth, ...)
            self._client = BetaAnalyticsDataClient()
            self.service_account_email = None

    # ---- error mapping ---------------------------------------------------------
    def _call(self, fn, *args, **kwargs):
        from google.api_core import exceptions as gexc
        from google.auth.exceptions import RefreshError

        try:
            return fn(*args, timeout=self.timeout, **kwargs)
        except gexc.Unauthenticated as exc:  # the key itself was not accepted
            raise ConnectorAuthError(
                explain_auth_error(f"unauthenticated: {exc.message}", self.property, self.service_account_email)
            ) from exc
        except gexc.PermissionDenied as exc:  # key OK, but no access to the property / API disabled
            raise ConnectorAuthError(
                explain_auth_error(str(exc.message), self.property, self.service_account_email)
            ) from exc
        except RefreshError as exc:  # token exchange failed: key deleted/disabled, clock skew
            raise ConnectorAuthError(
                explain_auth_error(f"invalid_grant: {exc}", self.property, self.service_account_email)
            ) from exc
        except gexc.InvalidArgument as exc:
            raise SchemaCompatibilityError(f"GA4 rejected the request: {exc.message}") from exc
        except (
            gexc.ServiceUnavailable,
            gexc.DeadlineExceeded,
            gexc.InternalServerError,
            gexc.ResourceExhausted,
            gexc.TooManyRequests,
        ) as exc:
            raise _Transient(str(exc)) from exc

    @retry(
        retry=retry_if_exception_type(_Transient),
        stop=stop_after_attempt(5),
        wait=wait_exponential(multiplier=2, min=2, max=60),
        reraise=True,
    )
    def _call_with_retry(self, fn, *args, **kwargs):
        return self._call(fn, *args, **kwargs)

    def _invoke(self, fn, *args, **kwargs):
        try:
            return self._call_with_retry(fn, *args, **kwargs)
        except _Transient as exc:
            raise SourceUnavailableError(f"GA4 unavailable after retries: {exc}") from exc

    # ---- API ------------------------------------------------------------------------
    def get_available_fields(self) -> tuple[set[str], set[str]]:
        md = self._invoke(self._client.get_metadata, name=f"{self.property}/metadata")
        return {d.api_name for d in md.dimensions}, {m.api_name for m in md.metrics}

    def check_compatibility(self, dimensions: list[str], metrics: list[str]) -> tuple[set[str], set[str]]:
        """Return the REQUESTED dimensions / metrics that GA4 marks incompatible with this combination.

        The API answers for every field of the property ("could I add X to this request?"), so
        fields outside the request are ignored.
        """
        from google.analytics.data_v1beta.types import CheckCompatibilityRequest, Compatibility, Dimension, Metric

        resp = self._invoke(
            self._client.check_compatibility,
            CheckCompatibilityRequest(
                property=self.property,
                dimensions=[Dimension(name=d) for d in dimensions],
                metrics=[Metric(name=m) for m in metrics],
            ),
        )
        return incompatible_requested(resp, dimensions, metrics, Compatibility.INCOMPATIBLE)
        """Return (incompatible_dimensions, incompatible_metrics) for this combination."""
        from google.analytics.data_v1beta.types import CheckCompatibilityRequest, Compatibility, Dimension, Metric

        resp = self._invoke(
            self._client.check_compatibility,
            CheckCompatibilityRequest(
                property=self.property,
                dimensions=[Dimension(name=d) for d in dimensions],
                metrics=[Metric(name=m) for m in metrics],
            ),
        )
        bad_d = {
            c.dimension_metadata.api_name
            for c in resp.dimension_compatibilities
            if c.compatibility == Compatibility.INCOMPATIBLE
        }
        bad_m = {
            c.metric_metadata.api_name
            for c in resp.metric_compatibilities
            if c.compatibility == Compatibility.INCOMPATIBLE
        }
        return bad_d, bad_m

    def run_report(
        self,
        dimensions: list[str],
        metrics: list[str],
        start: date,
        end: date,
        event_filter: list[str] | None = None,
        limit: int = 100_000,
        offset: int = 0,
    ) -> ReportResult:
        from google.analytics.data_v1beta.types import (
            DateRange,
            Dimension,
            Filter,
            FilterExpression,
            Metric,
            RunReportRequest,
        )

        request = RunReportRequest(
            property=self.property,
            dimensions=[Dimension(name=d) for d in dimensions],
            metrics=[Metric(name=m) for m in metrics],
            date_ranges=[DateRange(start_date=start.isoformat(), end_date=end.isoformat())],
            limit=limit,
            offset=offset,
            return_property_quota=True,
        )
        if event_filter:
            request.dimension_filter = FilterExpression(
                filter=Filter(field_name="eventName", in_list_filter=Filter.InListFilter(values=list(event_filter)))
            )
        resp = self._invoke(self._client.run_report, request)
        quota = resp.property_quota
        return ReportResult(
            dimension_headers=[h.name for h in resp.dimension_headers],
            metric_headers=[(h.name, h.type_.name) for h in resp.metric_headers],
            rows=[([v.value for v in r.dimension_values], [v.value for v in r.metric_values]) for r in resp.rows],
            row_count=resp.row_count,
            metadata={
                "currency_code": resp.metadata.currency_code,
                "time_zone": resp.metadata.time_zone,
                "tokens_per_day_remaining": quota.tokens_per_day.remaining if quota else None,
            },
        )
