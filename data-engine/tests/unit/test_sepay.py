import json
import time
from datetime import datetime

import httpx
import pytest
from pydantic import ValidationError

from config.settings import get_settings
from connectors.base.exceptions import ConnectorAuthError, ExtractionError
from connectors.sepay import models as M
from connectors.sepay.client import SepayClient
from connectors.sepay.webhook import compute_signature, verify_api_key, verify_hmac

WEBHOOK = {
    "id": 92704,
    "gateway": "Vietcombank",
    "transactionDate": "2026-11-20 14:02:37",
    "accountNumber": "0123499999",
    "code": None,
    "content": "chuyen tien DH000123 thanh toan",
    "transferType": "in",
    "transferAmount": 250000,
    "accumulated": 19077000,
    "subAccount": None,
    "referenceCode": "MBVCB.3278907687",
    "description": "",
}
API_TXN = {
    "id": "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
    "transaction_date": "2026-11-20 14:02:37",
    "account_number": "0123499999",
    "transfer_type": "in",
    "amount_in": 250000,
    "amount_out": 0,
    "accumulated": 19077000,
    "transaction_content": "chuyen tien DH000123 thanh toan",
    "reference_number": "MBVCB.3278907687",
    "code": None,
    "bank_brand_name": "Vietcombank",
}


def test_valid_hmac_signature_passes():
    s = get_settings()
    body = json.dumps(WEBHOOK).encode()
    ts = str(int(time.time()))
    headers = {"x-sepay-signature": compute_signature("whsec_test", ts, body), "x-sepay-timestamp": ts}
    assert verify_hmac(s, headers, body) is None


@pytest.mark.parametrize(
    "mutate,reason",
    [
        (lambda h, b: ({**h, "x-sepay-signature": "sha256=deadbeef"}, b), "invalid signature"),
        (lambda h, b: (h, b + b" "), "invalid signature"),
        (lambda h, b: ({**h, "x-sepay-timestamp": str(int(time.time()) - 3600)}, b), "timestamp outside tolerance"),
        (lambda h, b: ({}, b), "missing signature headers"),
    ],
)
def test_bad_hmac_rejected(mutate, reason):
    s = get_settings()
    body = json.dumps(WEBHOOK).encode()
    ts = str(int(time.time()))
    headers, body2 = mutate(
        {"x-sepay-signature": compute_signature("whsec_test", ts, body), "x-sepay-timestamp": ts}, body
    )
    assert verify_hmac(s, headers, body2) == reason


def test_api_key_mode(monkeypatch):
    monkeypatch.setenv("SEPAY_WEBHOOK_API_KEY", "k-123")
    get_settings.cache_clear()
    s = get_settings()
    assert verify_api_key(s, {"authorization": "Apikey k-123"}) is None
    assert verify_api_key(s, {"authorization": "Apikey wrong"}) == "invalid api key"
    assert verify_api_key(s, {"authorization": "Bearer k-123"}) == "missing Apikey authorization"


def test_webhook_and_api_produce_same_dedupe_key():
    s = get_settings()
    # explicit pattern: the default follows the real shop (DTV-...), the fixtures use DH... codes
    kw = dict(tenant_id="t", tz=s.sepay_timezone, code_pattern=r"\b(DH\d{4,12})\b")
    w = M.normalize_webhook(M.SepayWebhookPayload.model_validate(WEBHOOK), **kw)
    a = M.normalize_api(M.SepayApiTransaction.model_validate(API_TXN), **kw)
    assert w["dedupe_key"] == a["dedupe_key"]
    assert w["payment_code"] == a["payment_code"] == "DH000123"
    assert w["transaction_at"].isoformat() == "2026-11-20T14:02:37+07:00"
    assert w["webhook_id"] == 92704 and a["api_id"] == API_TXN["id"]


def test_payload_validation():
    with pytest.raises(ValidationError):
        M.SepayWebhookPayload.model_validate({**WEBHOOK, "transferType": "sideways"})
    with pytest.raises(ValidationError):
        M.SepayWebhookPayload.model_validate({**WEBHOOK, "transferAmount": -5})
    with pytest.raises(ValidationError):
        M.SepayWebhookPayload.model_validate({**WEBHOOK, "transferAmount": 10.5})
    assert M.SepayWebhookPayload.model_validate({**WEBHOOK, "extraField": 1}).id == 92704  # unknown fields tolerated


def test_payment_code_prefers_sepay_code():
    assert M.extract_payment_code("dh999", "DH000123", r"\b(DH[0-9A-Z]{4,20})\b") == "DH999"
    assert M.extract_payment_code(None, "no code here", r"\b(DH[0-9A-Z]{4,20})\b") is None


def _client(handler):
    return SepayClient(
        "tok", "https://userapi.sepay.vn/v2", rate_limit_per_sec=1000, transport=httpx.MockTransport(handler)
    )


def test_client_paginates_until_has_more_false():
    seen = []

    def handler(req: httpx.Request):
        page = int(req.url.params["page"])
        seen.append(dict(req.url.params))
        assert req.headers["authorization"] == "Bearer tok"
        return httpx.Response(
            200,
            json={
                "status": "success",
                "data": [{**API_TXN, "id": f"id-{page}"}],
                "meta": {"pagination": {"has_more": page < 3, "current_page": page, "last_page": 3}},
            },
        )

    pages = list(_client(handler).iter_transactions(datetime(2026, 11, 1), datetime(2026, 11, 2, 23, 59, 59)))
    assert [p[0]["id"] for p in pages] == ["id-1", "id-2", "id-3"]
    assert seen[0]["transaction_date_sort"] == "asc" and seen[0]["transaction_date_from"] == "2026-11-01 00:00:00"


def test_client_retries_429_then_succeeds():
    calls = {"n": 0}

    def handler(req):
        calls["n"] += 1
        if calls["n"] == 1:
            return httpx.Response(429, headers={"Retry-After": "0"})
        return httpx.Response(200, json={"status": "success", "data": [], "meta": {"pagination": {"has_more": False}}})

    assert list(_client(handler).iter_transactions(datetime(2026, 11, 1), datetime(2026, 11, 2))) == [[]]
    assert calls["n"] == 2


def test_client_auth_and_client_errors():
    with pytest.raises(ConnectorAuthError):
        list(_client(lambda r: httpx.Response(401)).iter_transactions(datetime(2026, 11, 1), datetime(2026, 11, 2)))
    with pytest.raises(ExtractionError):
        list(
            _client(lambda r: httpx.Response(422, text="bad")).iter_transactions(
                datetime(2026, 11, 1), datetime(2026, 11, 2)
            )
        )
