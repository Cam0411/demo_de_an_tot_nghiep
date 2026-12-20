"""SePay webhook receiver (FastAPI).

    uvicorn connectors.sepay.webhook:app --host 0.0.0.0 --port 8090

Security:
  * HMAC-SHA256 (default): X-Sepay-Signature = "sha256=" + hex(HMAC(secret, f"{timestamp}.{raw_body}")),
    X-Sepay-Timestamp must be within SEPAY_WEBHOOK_TOLERANCE_SECONDS (replay protection).
  * or API key: "Authorization: Apikey <SEPAY_WEBHOOK_API_KEY>".
  * Constant-time comparisons, body size limit, strict payload validation.

Idempotency: the SePay ``id`` is unique in raw.sepay_webhook_events; a retried delivery
returns {"success": true} without writing again, so SePay stops retrying.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import time

from fastapi import FastAPI, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import JSONResponse
from pydantic import ValidationError

from config.settings import Settings, get_settings
from connectors.sepay.models import STAGING_MERGE, STAGING_UPDATE_COLS, SepayWebhookPayload, normalize_webhook
from monitoring.logger import configure_logging, get_logger

log = get_logger("connectors.sepay.webhook")


def compute_signature(secret: str, timestamp: str, body: bytes) -> str:
    digest = hmac.new(secret.encode(), timestamp.encode() + b"." + body, hashlib.sha256).hexdigest()
    return f"sha256={digest}"


def verify_hmac(settings: Settings, headers, body: bytes, now: float | None = None) -> str | None:
    """Return None when valid, otherwise the rejection reason."""
    if not settings.sepay_webhook_secret:
        return "webhook secret not configured"
    signature = headers.get("x-sepay-signature", "")
    timestamp = headers.get("x-sepay-timestamp", "")
    if not signature or not timestamp.isdigit():
        return "missing signature headers"
    if abs((now or time.time()) - int(timestamp)) > settings.sepay_webhook_tolerance_seconds:
        return "timestamp outside tolerance"
    expected = compute_signature(settings.sepay_webhook_secret.get_secret_value(), timestamp, body)
    provided = signature if signature.startswith("sha256=") else f"sha256={signature}"
    return None if hmac.compare_digest(expected, provided.lower()) else "invalid signature"


def verify_api_key(settings: Settings, headers) -> str | None:
    if not settings.sepay_webhook_api_key:
        return "webhook api key not configured"
    auth = headers.get("authorization", "")
    scheme, _, key = auth.partition(" ")
    if scheme.lower() != "apikey" or not key:
        return "missing Apikey authorization"
    expected = settings.sepay_webhook_api_key.get_secret_value()
    return None if hmac.compare_digest(key.strip().encode(), expected.encode()) else "invalid api key"


def _store(repository, settings: Settings, payload: SepayWebhookPayload, raw: dict, remote: str | None) -> bool:
    row = normalize_webhook(
        payload,
        tenant_id=settings.tenant_id,
        tz=settings.sepay_timezone,
        code_pattern=settings.sepay_order_code_pattern,
    )
    with repository.transaction() as conn:
        inserted = repository.insert_ignore(
            conn,
            "raw_sepay_webhook_events",
            [{"tenant_id": settings.tenant_id, "sepay_id": payload.id, "payload": raw, "remote_addr": remote}],
        )
        if inserted:
            repository.upsert(
                conn,
                "stg_sepay_transactions",
                [row],
                ["dedupe_key"],
                update_cols=STAGING_UPDATE_COLS,
                merge=STAGING_MERGE,
            )
    return bool(inserted)


def create_app(settings: Settings | None = None, repository=None) -> FastAPI:
    settings = settings or get_settings()
    configure_logging()
    app = FastAPI(title="SePay webhook receiver", docs_url=None, redoc_url=None, openapi_url=None)
    state: dict = {"repository": repository}

    def repo():
        if state["repository"] is None:
            from storage.database import get_engine
            from storage.repository import WarehouseRepository

            state["repository"] = WarehouseRepository(get_engine())
        return state["repository"]

    def reject(status: int, message: str) -> JSONResponse:
        return JSONResponse({"success": False, "message": message}, status_code=status)

    @app.get("/healthz")
    async def healthz():
        return {"status": "ok"}

    @app.post("/webhooks/sepay")
    async def sepay_webhook(request: Request):
        declared = request.headers.get("content-length")
        if declared and declared.isdigit() and int(declared) > settings.sepay_webhook_max_body_bytes:
            return reject(413, "payload too large")
        body = await request.body()
        if len(body) > settings.sepay_webhook_max_body_bytes:
            return reject(413, "payload too large")

        if settings.sepay_webhook_auth_mode == "hmac":
            problem = verify_hmac(settings, request.headers, body)
        else:
            problem = verify_api_key(settings, request.headers)
        client_ip = request.client.host if request.client else None
        if problem:
            log.warning("sepay webhook rejected", extra={"reason": problem, "remote": client_ip})
            return reject(401, "unauthorized")

        try:
            raw = json.loads(body)
            payload = SepayWebhookPayload.model_validate(raw)
        except (ValueError, ValidationError) as exc:
            log.warning("sepay webhook invalid payload", extra={"error": str(exc)[:500]})
            return reject(400, "invalid payload")

        try:
            created = await run_in_threadpool(_store, repo(), settings, payload, raw, client_ip)
        except Exception:  # noqa: BLE001 - SePay retries on non-2xx, which is what we want
            log.exception("sepay webhook storage failed", extra={"sepay_id": payload.id})
            return reject(500, "temporary error")

        log.info(
            "sepay webhook stored" if created else "sepay webhook duplicate",
            extra={"sepay_id": payload.id, "transfer_type": payload.transferType, "amount": payload.transferAmount},
        )
        return JSONResponse({"success": True}, status_code=200)

    return app


def __getattr__(name: str):
    # Lazily build the module-level ``app`` for uvicorn so importing this module in tests has no side effects.
    if name == "app":
        return create_app()
    raise AttributeError(name)
