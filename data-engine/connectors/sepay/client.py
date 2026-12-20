"""SePay API v2 client with rate limiting and retries.

Token: SEPAY_API_TOKEN in .env (only the token, without "Bearer").
Sent as header  Authorization: Bearer <token>
"""

from __future__ import annotations

import threading
import time
from collections.abc import Iterator
from datetime import datetime
from typing import Any

import httpx
from tenacity import retry, retry_if_exception_type, stop_after_attempt, wait_exponential

from connectors.base.exceptions import ConfigurationError, ConnectorAuthError, ExtractionError, SourceUnavailableError


class _Transient(Exception):
    pass


def normalize_token(token: str | None) -> str | None:
    """Clean common copy/paste mistakes: spaces, quotes, a leading 'Bearer '."""
    if token is None:
        return None
    t = token.strip().strip('"').strip("'").strip()
    if t.lower().startswith("bearer "):
        t = t[7:].strip()
    return t or None


def token_from_settings() -> str | None:
    from config.settings import get_settings

    secret = get_settings().sepay_api_token
    return secret.get_secret_value() if secret else None


class RateLimiter:
    def __init__(self, per_second: float):
        self.interval = 1.0 / per_second
        self._next = 0.0
        self._lock = threading.Lock()

    def wait(self) -> None:
        with self._lock:
            now = time.monotonic()
            if now < self._next:
                time.sleep(self._next - now)
            self._next = max(now, self._next) + self.interval


class SepayClient:
    def __init__(
        self,
        token: str | None = None,
        base_url: str = "https://userapi.sepay.vn/v2",
        timeout: int = 30,
        rate_limit_per_sec: float = 2.0,
        transport: httpx.BaseTransport | None = None,
    ):
        token = normalize_token(token) or normalize_token(token_from_settings())
        if not token:
            raise ConfigurationError("Missing required configuration: SEPAY_API_TOKEN (add it to .env)")
        self._token_length = len(token)
        self._http = httpx.Client(
            base_url=base_url.rstrip("/"),
            timeout=timeout,
            headers={"Authorization": f"Bearer {token}", "Accept": "application/json"},
            transport=transport,
        )
        self._limiter = RateLimiter(rate_limit_per_sec)

    def close(self) -> None:
        self._http.close()

    @retry(
        retry=retry_if_exception_type(_Transient),
        stop=stop_after_attempt(6),
        wait=wait_exponential(multiplier=1, min=1, max=60),
        reraise=True,
    )
    def _get_retry(self, path: str, params: dict[str, Any]) -> dict:
        self._limiter.wait()
        try:
            resp = self._http.get(path, params={k: v for k, v in params.items() if v is not None})
        except (httpx.TimeoutException, httpx.TransportError) as exc:
            raise _Transient(str(exc)) from exc
        if resp.status_code in (401, 403):
            raise ConnectorAuthError(
                f"SePay rejected the API token (HTTP {resp.status_code}, token length {self._token_length}). "
                f"SePay says: {resp.text[:200]!r}. Check SEPAY_API_TOKEN in .env "
                "(token only, no 'Bearer', no quotes, on its own line) or create a new token on my.sepay.vn."
            )
        if resp.status_code == 429 or resp.status_code >= 500:
            retry_after = resp.headers.get("Retry-After")
            if retry_after and retry_after.isdigit():
                time.sleep(min(int(retry_after), 60))
            raise _Transient(f"HTTP {resp.status_code}")
        if resp.status_code >= 400:
            raise ExtractionError(f"SePay HTTP {resp.status_code}: {resp.text[:300]}")
        try:
            return resp.json()
        except ValueError as exc:
            raise ExtractionError("SePay returned a non-JSON response") from exc

    def get(self, path: str, params: dict[str, Any]) -> dict:
        try:
            return self._get_retry(path, params)
        except _Transient as exc:
            raise SourceUnavailableError(f"SePay unavailable after retries: {exc}") from exc

    def iter_transactions(
        self,
        date_from: datetime,
        date_to: datetime,
        per_page: int = 100,
        account_number: str | None = None,
    ) -> Iterator[list[dict]]:
        """Yield pages ordered by transaction_date ascending (as SePay recommends for polling)."""
        page = 1
        while True:
            body = self.get(
                "/transactions",
                {
                    "transaction_date_from": date_from.strftime("%Y-%m-%d %H:%M:%S"),
                    "transaction_date_to": date_to.strftime("%Y-%m-%d %H:%M:%S"),
                    "transaction_date_sort": "asc",
                    "per_page": per_page,
                    "page": page,
                },
            )
            if body.get("status") not in ("success", 200, "200"):
                raise ExtractionError(f"SePay returned status={body.get('status')!r}")
            rows = body.get("data") or []
            if account_number:
                rows = [r for r in rows if r.get("account_number") == account_number]
            pagination = (body.get("meta") or {}).get("pagination") or {}
            yield rows
            has_more = pagination.get("has_more")
            if has_more is None:
                has_more = pagination.get("current_page", page) < pagination.get("last_page", page)
            if not has_more or not body.get("data"):
                return
            page += 1

    def ping(self) -> dict:
        body = self.get("/transactions", {"per_page": 1, "page": 1})
        return {"status": body.get("status"), "total": ((body.get("meta") or {}).get("pagination") or {}).get("total")}