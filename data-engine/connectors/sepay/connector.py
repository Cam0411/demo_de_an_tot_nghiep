"""SePay historical / gap-filling connector (API v2). Real-time data arrives via the webhook.

python -m connectors.sepay.connector --mode backfill --start-date 2026-11-01 --end-date 2026-11-20
python -m connectors.sepay.connector                 # incremental: since last watermark - overlap
python -m connectors.sepay.connector --test-connection
"""

from __future__ import annotations

import sys
from collections.abc import Iterator
from datetime import datetime, time, timedelta
from zoneinfo import ZoneInfo

from connectors.base.base_connector import BaseConnector, Batch, ConnectionCheck, RunContext, TransformedBatch
from connectors.base.cli import base_context, build_parser, run_cli
from connectors.base.exceptions import ConfigurationError
from connectors.sepay.models import (
    STAGING_MERGE,
    STAGING_UPDATE_COLS,
    SepayApiTransaction,
    normalize_api,
)


class SepayConnector(BaseConnector):
    source_name = "sepay"

    def __init__(self, settings=None, repository=None, tracker=None, client=None):
        super().__init__(settings, repository, tracker)
        self._client = client

    @property
    def client(self):
        if self._client is None:
            from connectors.sepay.client import SepayClient

            s = self.settings
            self._client = SepayClient(
                s.sepay_api_token.get_secret_value() if s.sepay_api_token else None,
                s.sepay_api_base_url,
                s.sepay_api_timeout,
                s.sepay_rate_limit_per_sec,
            )
        return self._client

    def validate_config(self) -> None:
        _ = self.client  # builds the API client; raises ConfigurationError when credentials are missing

    def test_connection(self) -> ConnectionCheck:
        try:
            info = self.client.ping()
            webhook_ready = bool(
                self.settings.sepay_webhook_secret
                if self.settings.sepay_webhook_auth_mode == "hmac"
                else self.settings.sepay_webhook_api_key
            )
            return ConnectionCheck(
                source="sepay",
                ok=True,
                detail=f"SePay API OK ({info.get('total')} transactions visible)",
                extra={
                    "webhook_auth_mode": self.settings.sepay_webhook_auth_mode,
                    "webhook_secret_configured": webhook_ready,
                },
            )
        except Exception as exc:  # noqa: BLE001
            return ConnectionCheck(source="sepay", ok=False, detail=f"{type(exc).__name__}: {exc}")

    def prepare(self, ctx: RunContext) -> RunContext:
        tz = ZoneInfo(self.settings.sepay_timezone)
        now = datetime.now(tz)
        ctx.options["advance_checkpoint"] = False  # explicit windows never move the watermark
        if ctx.start_date and ctx.end_date:
            lower = datetime.combine(ctx.start_date, time.min, tzinfo=tz)
            upper = datetime.combine(ctx.end_date, time(23, 59, 59), tzinfo=tz)
        elif ctx.mode == "full_refresh":
            raise ConfigurationError("SePay full refresh needs --start-date/--end-date (the API has no 'all' window)")
        else:
            watermark = self.safe_tracker(ctx).get_checkpoint("sepay", "transactions", ctx.tenant_id)
            base = datetime.fromisoformat(watermark).astimezone(tz) if watermark else now - timedelta(days=1)
            lower = base - timedelta(hours=self.settings.sepay_overlap_hours)
            upper = now
            ctx.options["advance_checkpoint"] = True
            ctx.start_date, ctx.end_date = lower.date(), upper.date()
        ctx.entity = "transactions"
        ctx.options.update(lower=lower, upper=upper)
        return ctx

    def extract(self, ctx: RunContext) -> Iterator[Batch]:
        lower, upper = ctx.options["lower"], ctx.options["upper"]
        # SePay datetimes are local (UTC+7): pass naive local wall-clock times.
        pages = self.client.iter_transactions(
            lower.replace(tzinfo=None),
            upper.replace(tzinfo=None),
            per_page=self.settings.sepay_page_size,
            account_number=self.settings.sepay_account_number,
        )
        for i, rows in enumerate(pages, start=1):
            if rows:
                yield Batch(entity="transactions", records=rows, partition=f"page{i}")

    def transform(self, batch: Batch, ctx: RunContext) -> TransformedBatch:
        s = self.settings
        staging, raw = {}, []
        latest = None
        for rec in batch.records:
            txn = SepayApiTransaction.model_validate(rec)
            row = normalize_api(
                txn, tenant_id=ctx.tenant_id, tz=s.sepay_timezone, code_pattern=s.sepay_order_code_pattern
            )
            staging[row["dedupe_key"]] = row  # dedupe within the page
            raw.append({"batch_id": ctx.batch_id, "tenant_id": ctx.tenant_id, "api_id": txn.id, "payload": rec})
            if latest is None or row["transaction_at"] > latest:
                latest = row["transaction_at"]
        return TransformedBatch(
            entity="transactions",
            raw_rows=raw,
            staging_rows=list(staging.values()),
            partition=batch.partition,
            checkpoint=latest.isoformat() if latest else None,
        )

    def load(self, batch: TransformedBatch, ctx: RunContext) -> int:
        repo = self.repository
        with repo.transaction() as conn:
            repo.insert(conn, "raw_sepay_api_transactions", batch.raw_rows)
            loaded = repo.upsert(
                conn,
                "stg_sepay_transactions",
                batch.staging_rows,
                ["dedupe_key"],
                update_cols=STAGING_UPDATE_COLS,
                merge=STAGING_MERGE,
            )
            if batch.checkpoint and ctx.options.get("advance_checkpoint"):
                self.tracker.set_checkpoint("sepay", "transactions", ctx.tenant_id, batch.checkpoint, conn=conn)
        return loaded


def main(argv: list[str] | None = None) -> int:
    parser = build_parser("Backfill / gap-fill SePay transactions from the API")
    return run_cli(parser, lambda _a: SepayConnector(), lambda a: [base_context(a, "sepay", "transactions")], argv)


if __name__ == "__main__":
    sys.exit(main())
