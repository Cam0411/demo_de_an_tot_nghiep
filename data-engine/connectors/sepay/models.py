"""SePay payload models and normalization to one canonical transaction shape.

Webhook payload (developer.sepay.vn, "Tích hợp webhook"):
    id, gateway, transactionDate "YYYY-MM-DD HH:MM:SS" (UTC+7), accountNumber, subAccount, code,
    content, transferType in|out, transferAmount, accumulated, referenceCode, description

API v2 transaction (GET https://userapi.sepay.vn/v2/transactions):
    id (UUID), transaction_date, account_number, va, transfer_type, amount_in, amount_out,
    accumulated, transaction_content, reference_number, code, bank_brand_name, bank_account_id, va_id

The webhook ``id`` (integer) and the API v2 ``id`` (UUID) are different identifiers, so both
sources are merged on ``dedupe_key`` built from account, reference code, direction and amount,
the combination SePay recommends for duplicate detection.
"""

from __future__ import annotations

import hashlib
import re
from datetime import datetime
from typing import Literal
from zoneinfo import ZoneInfo

from pydantic import BaseModel, ConfigDict, Field, field_validator


class SepayWebhookPayload(BaseModel):
    model_config = ConfigDict(extra="allow", populate_by_name=True)

    id: int
    gateway: str | None = None
    transactionDate: str
    accountNumber: str | None = None
    subAccount: str | None = None
    code: str | None = None
    content: str | None = None
    transferType: Literal["in", "out"]
    transferAmount: int = Field(ge=0)
    accumulated: int | None = None
    referenceCode: str | None = None
    description: str | None = None

    @field_validator("transferAmount", "accumulated", mode="before")
    @classmethod
    def _int_amount(cls, v):
        if v is None or v == "":
            return None
        f = float(v)
        if f != int(f):
            raise ValueError("VND amounts must be whole numbers")
        return int(f)


class SepayApiTransaction(BaseModel):
    model_config = ConfigDict(extra="allow")

    id: str
    transaction_date: str
    account_number: str | None = None
    va: str | None = None
    transfer_type: Literal["in", "out"] | None = None
    amount_in: float = 0
    amount_out: float = 0
    accumulated: float | None = None
    transaction_content: str | None = None
    reference_number: str | None = None
    code: str | None = None
    bank_brand_name: str | None = None
    bank_account_id: str | None = None

    @field_validator("id", mode="before")
    @classmethod
    def _str_id(cls, v):
        return str(v)


def parse_sepay_datetime(value: str, tz_name: str) -> datetime:
    value = value.strip()
    for fmt in ("%Y-%m-%d %H:%M:%S", "%Y-%m-%dT%H:%M:%S", "%Y-%m-%d %H:%M"):
        try:
            return datetime.strptime(value, fmt).replace(tzinfo=ZoneInfo(tz_name))
        except ValueError:
            continue
    parsed = datetime.fromisoformat(value)
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=ZoneInfo(tz_name))


def make_dedupe_key(
    account_number: str | None, reference: str | None, transfer_type: str, amount: int, fallback: str
) -> str:
    if reference:
        basis = f"{account_number or ''}|{reference.strip()}|{transfer_type}|{amount}"
    else:  # no bank reference: fall back to time + content, still deterministic across sources
        basis = f"{account_number or ''}|noref|{transfer_type}|{amount}|{fallback}"
    return hashlib.sha256(basis.encode("utf-8")).hexdigest()


def extract_payment_code(code: str | None, content: str | None, pattern: str) -> str | None:
    if code:
        return code.strip().upper()
    if not content:
        return None
    m = re.search(pattern, content.upper())
    return m.group(1) if m else None


def normalize_webhook(p: SepayWebhookPayload, *, tenant_id: str, tz: str, code_pattern: str) -> dict:
    at = parse_sepay_datetime(p.transactionDate, tz)
    return {
        "dedupe_key": make_dedupe_key(
            p.accountNumber, p.referenceCode, p.transferType, p.transferAmount, f"{at.isoformat()}|{p.content or ''}"
        ),
        "tenant_id": tenant_id,
        "webhook_id": p.id,
        "api_id": None,
        "transaction_at": at,
        "account_number": p.accountNumber,
        "sub_account": p.subAccount or None,
        "bank_brand_name": p.gateway,
        "transfer_type": p.transferType,
        "amount": p.transferAmount,
        "accumulated": p.accumulated,
        "content": p.content,
        "reference_number": p.referenceCode or None,
        "payment_code": extract_payment_code(p.code, p.content, code_pattern),
        "seen_via_webhook": True,
        "seen_via_api": False,
    }


def normalize_api(t: SepayApiTransaction, *, tenant_id: str, tz: str, code_pattern: str) -> dict:
    transfer_type = t.transfer_type or ("in" if (t.amount_in or 0) > 0 else "out")
    amount = int(t.amount_in if transfer_type == "in" else t.amount_out)
    at = parse_sepay_datetime(t.transaction_date, tz)
    return {
        "dedupe_key": make_dedupe_key(
            t.account_number,
            t.reference_number,
            transfer_type,
            amount,
            f"{at.isoformat()}|{t.transaction_content or ''}",
        ),
        "tenant_id": tenant_id,
        "webhook_id": None,
        "api_id": t.id,
        "transaction_at": at,
        "account_number": t.account_number,
        "sub_account": t.va or None,
        "bank_brand_name": t.bank_brand_name,
        "transfer_type": transfer_type,
        "amount": amount,
        "accumulated": int(t.accumulated) if t.accumulated is not None else None,
        "content": t.transaction_content,
        "reference_number": t.reference_number or None,
        "payment_code": extract_payment_code(t.code, t.transaction_content, code_pattern),
        "seen_via_webhook": False,
        "seen_via_api": True,
    }


# Merge rule used by both webhook and API loads: never lose an id or a "seen via" flag.
STAGING_MERGE = {
    "webhook_id": "keep_existing",
    "api_id": "keep_existing",
    "seen_via_webhook": "or",
    "seen_via_api": "or",
    "payment_code": "keep_existing",
    "sub_account": "keep_existing",
    "bank_brand_name": "keep_existing",
    "accumulated": "keep_existing",
    "updated_at": "now",
}
STAGING_UPDATE_COLS = ["transaction_at", "content"]
